import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { canonicalAgentMcpProfileJson } from './agent-mcp-profile-claims.mjs';
import { awaitCohortRequest, readCohortJsonResponse } from './cohort-responses-http.mjs';

export const LOCAL_DISCOVERY_MODEL = 'qwen3:1.7b';
export const LOCAL_DISCOVERY_TOOLS = Object.freeze([
  'bangumi.query_subjects',
  'bangumi.render_query_subjects',
]);
export const LOCAL_DISCOVERY_ARGS = Object.freeze({
  keyword: 'fixture orbit',
  media: 'anime',
  sort: 'score',
  tieBreak: Object.freeze({ field: 'ratingCount', order: 'asc' }),
  collectionCompletionRate: Object.freeze({ min: 0.65 }),
  limit: 4,
});
const aliases = ['bangumi_query_subjects', 'bangumi_render_query_subjects'];
const expectedQuery = {
  rows: [
    { id: 9628002, votes: 8, rate: 0.7 },
    { id: 9628001, votes: 120, rate: 0.8 },
  ],
  coverage: { state: 'partial', scanned: 4, matched: 2, unresolved: 1, excluded: 1 },
};

const object = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const hash = (value) => createHash('sha256').update(value).digest('hex');
const digest = (value) => hash(canonicalAgentMcpProfileJson(value));
const requireFact = (condition, stage) => {
  if (!condition) throw new Error(`LOCAL_DISCOVERY_${stage}`);
};

export function localDiscoveryDescriptorsSha256(tools) {
  return digest(
    tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
  );
}

async function dispatch(client, name, signal) {
  let result;
  try {
    result = await client.callTool({ name, arguments: LOCAL_DISCOVERY_ARGS }, undefined, {
      signal,
      timeout: 25_000,
    });
  } catch {
    throw new Error('LOCAL_DISCOVERY_MCP_CALL_FAILED');
  }
  requireFact(
    !result.isError && result.content?.length === 1 && result.content[0]?.type === 'text',
    'MCP_RESULT_INVALID',
  );
  return result;
}

function queryFacts(result) {
  const data = result.structuredContent;
  requireFact(
    object(data) && Array.isArray(data.items) && object(data.coverage),
    'QUERY_FACTS_INVALID',
  );
  const facts = {
    rows: data.items.map((item) => ({
      id: item.id,
      votes: item.ratingCount,
      rate: item.collectionCompletionRate,
    })),
    coverage: {
      state: data.coverage.state,
      scanned: data.coverage.scanned,
      matched: data.coverage.matched,
      unresolved: data.coverage.unresolvedCandidates,
      excluded: data.coverage.postFilterCount,
    },
  };
  requireFact(
    data.state === 'partial' && isDeepStrictEqual(facts, expectedQuery),
    'QUERY_FACTS_INVALID',
  );
  return facts;
}

function pngFacts(result) {
  let artifact;
  try {
    artifact = JSON.parse(result.content[0].text).artifact;
  } catch {
    throw new Error('LOCAL_DISCOVERY_PNG_FACTS_INVALID');
  }
  requireFact(
    typeof artifact?.id === 'string' &&
      /^[A-Za-z0-9_-]{1,128}$/u.test(artifact.id) &&
      artifact.mimeType === 'image/png' &&
      artifact.width === 720 &&
      Number.isInteger(artifact.height) &&
      artifact.height > 0 &&
      artifact.height <= 4096,
    'PNG_FACTS_INVALID',
  );
  return { id: artifact.id, png: { width: artifact.width, height: artifact.height } };
}

const system = [
  'Use the tools in order: query first, render second, with these exact arguments:',
  JSON.stringify(LOCAL_DISCOVERY_ARGS),
  'After receiving both results, return exactly one JSON object with rows, coverage and png.',
  'Rows have id, votes, rate in tool-result order. Coverage has state, scanned, matched, unresolved, excluded.',
  'PNG has width and height. Copy facts only from tool results; keep unresolved distinct from excluded.',
].join('\n');

function toolDescriptor(name, index) {
  return {
    type: 'function',
    function: {
      name: aliases[index],
      description: name.description,
      parameters: {
        type: 'object',
        properties: Object.fromEntries(
          Object.entries(LOCAL_DISCOVERY_ARGS).map(([key, value]) => [key, { const: value }]),
        ),
        required: Object.keys(LOCAL_DISCOVERY_ARGS),
        additionalProperties: false,
      },
    },
  };
}

/** Protocol bridge only. Its owning, reviewed caller chooses and attests the transport. */
export async function runLocalDiscoveryChat({ client, post, descriptorsSha256, signal }) {
  const deadline = AbortSignal.any([AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]);
  requireFact(!deadline.aborted, 'REQUEST_REJECTED');
  const catalog = await client.listTools(undefined, { signal: deadline, timeout: 5_000 });
  const { tools } = catalog;
  requireFact(
    !catalog.nextCursor &&
      tools?.length === 2 &&
      isDeepStrictEqual(
        tools.map((entry) => entry.name),
        LOCAL_DISCOVERY_TOOLS,
      ) &&
      tools.every(
        (entry) => typeof entry.description === 'string' && entry.inputSchema?.type === 'object',
      ) &&
      localDiscoveryDescriptorsSha256(tools) === descriptorsSha256,
    'DESCRIPTORS_INVALID',
  );
  const messages = [
    { role: 'system', content: system },
    {
      role: 'user',
      content:
        'Rank the synthetic shortlist by score and voting tie-break, then produce its PNG. Preserve known and unresolved completion-proxy coverage.',
    },
  ];
  const exchanges = [];
  let facts;
  let artifactIdSha256;
  for (let index = 0; index < 3; index += 1) {
    const descriptor = index < 2 ? toolDescriptor(tools[index], index) : null;
    const request = JSON.stringify({
      model: LOCAL_DISCOVERY_MODEL,
      messages,
      stream: false,
      think: false,
      keep_alive: 0,
      options: { temperature: 0, num_ctx: 4096, num_predict: 512 },
      ...(descriptor ? { tools: [descriptor] } : { format: 'json' }),
    });
    requireFact(!deadline.aborted && Buffer.byteLength(request) <= 64 * 1024, 'REQUEST_REJECTED');
    let response;
    try {
      const raw = await awaitCohortRequest(() => post(request, deadline), deadline);
      response = await readCohortJsonResponse(raw, deadline, 64 * 1024);
    } catch {
      throw new Error('LOCAL_DISCOVERY_TRANSPORT_FAILED');
    }
    const { value } = response;
    const message = value?.message;
    requireFact(
      value?.model === LOCAL_DISCOVERY_MODEL &&
        value.done === true &&
        value.done_reason === 'stop' &&
        Number.isSafeInteger(value.eval_count) &&
        value.eval_count > 0 &&
        value.eval_count <= 512 &&
        message?.role === 'assistant' &&
        typeof message.content === 'string' &&
        !message.thinking,
      'CHAT_RESPONSE_INVALID',
    );
    exchanges.push({
      requestSha256: hash(request),
      responseSha256: response.sha256,
      evaluatedTokens: value.eval_count,
    });
    if (!descriptor) {
      let answer;
      try {
        answer = JSON.parse(message.content);
      } catch {
        throw new Error('LOCAL_DISCOVERY_ANSWER_INVALID');
      }
      requireFact(
        (message.tool_calls === undefined ||
          (Array.isArray(message.tool_calls) && message.tool_calls.length === 0)) &&
          isDeepStrictEqual(answer, facts),
        'ANSWER_INVALID',
      );
      return {
        facts,
        exchanges,
        artifactIdSha256,
        descriptorsSha256,
        answerSha256: digest(answer),
      };
    }
    const calls = message.tool_calls;
    requireFact(
      message.content === '' &&
        Array.isArray(calls) &&
        calls.length === 1 &&
        calls[0]?.function?.name === aliases[index] &&
        isDeepStrictEqual(calls[0].function.arguments, LOCAL_DISCOVERY_ARGS),
      'TOOL_CALL_INVALID',
    );
    const result = await dispatch(client, LOCAL_DISCOVERY_TOOLS[index], deadline);
    const projected = index === 0 ? queryFacts(result) : pngFacts(result);
    if (index === 0) facts = projected;
    else {
      artifactIdSha256 = hash(projected.id);
      facts = { ...facts, png: projected.png };
    }
    messages.push(
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ function: { name: aliases[index], arguments: LOCAL_DISCOVERY_ARGS } }],
      },
      {
        role: 'tool',
        tool_name: aliases[index],
        content: JSON.stringify(index === 0 ? facts : { png: facts.png }),
      },
    );
  }
  throw new Error('LOCAL_DISCOVERY_WORKFLOW_INCOMPLETE');
}
