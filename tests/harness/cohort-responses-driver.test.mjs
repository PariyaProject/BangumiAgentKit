import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COHORT_MODEL,
  COHORT_TOOL_NAMES,
  cohortToolArguments,
  runCohortResponses,
} from '../../scripts/lib/cohort-responses-driver.mjs';

const expected = {
  ratingState: 'partial',
  leftValid: 1,
  rightValid: 2,
  leftPartialMean: 0,
  rightPartialMean: 1,
  sharedSubjectSd: 0,
  leftOnlySubjectSd: null,
  overlapCount: 1,
  delta: null,
  png: { mimeType: 'image/png', width: 720, height: 1338 },
};
const args = cohortToolArguments();
const comparison = () => ({
  content: [{ type: 'text', text: '{}' }],
  structuredContent: {
    state: 'partial',
    cohorts: [
      { subjects: [{ id: 1, ratingStandardDeviation: 0 }, { id: 2 }] },
      {
        subjects: [
          { id: 1, ratingStandardDeviation: 0 },
          { id: 3, ratingStandardDeviation: 2 },
        ],
      },
    ],
    coverage: { overlap: { count: 1, subjectIds: [1] } },
    metrics: [
      {
        key: 'ratingStandardDeviation',
        state: 'partial',
        validCounts: [1, 2],
        partialCounts: [1, 0],
        partialAverages: [0, 1],
        formula: { id: 'bangumi.rating.population_sd.v1', version: 1 },
      },
    ],
  },
});

function envelope(index) {
  const item =
    index < 2
      ? {
          type: 'function_call',
          id: `fc_${index}`,
          call_id: `call_${index}`,
          name: COHORT_TOOL_NAMES[index].replace('.', '_'),
          arguments: JSON.stringify(args),
        }
      : {
          type: 'message',
          id: 'msg_final',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: JSON.stringify(expected) }],
        };
  return {
    object: 'response',
    id: `resp_${index}`,
    model: COHORT_MODEL,
    status: 'completed',
    output: [item],
  };
}

function fixture({
  mutate = () => {},
  extraTool,
  override,
  toolResult,
  renderText = JSON.stringify({ artifact: { id: 'png-fixture', ...expected.png } }),
  listFailure,
  beforeTool = () => {},
  signal,
} = {}) {
  const calls = [],
    requests = [];
  const client = {
    async listTools() {
      if (listFailure) throw listFailure;
      const tools = COHORT_TOOL_NAMES.map((name) => ({
        name,
        description: name,
        inputSchema: { type: 'object', properties: {} },
      }));
      if (extraTool) tools.push(extraTool);
      return { tools };
    },
    async callTool(request) {
      assert.deepEqual(request, { name: COHORT_TOOL_NAMES[calls.length], arguments: args });
      calls.push(request.name);
      beforeTool();
      return (
        toolResult ??
        (calls.length === 1
          ? comparison()
          : {
              content: [{ type: 'text', text: renderText }],
            })
      );
    },
  };
  const post = async (body) => {
    const index = requests.length;
    requests.push(JSON.parse(body));
    if (override) return override();
    const response = envelope(index);
    mutate(response, index);
    return Response.json(response);
  };
  return { calls, requests, run: () => runCohortResponses({ client, post, signal }) };
}

test('requires exact catalog and no requests occur if the caller is already cancelled', async () => {
  for (const options of [
    { extraTool: { name: 'bangumi.unexpected' } },
    { signal: AbortSignal.abort() },
  ]) {
    const proof = fixture(options);
    await assert.rejects(proof.run(), /COHORT_(MCP_CATALOG_MISMATCH|RESPONSES_CANCELLED)/u);
    assert.equal(proof.requests.length, 0);
    assert.equal(proof.calls.length, 0);
  }
});

test('wrong tool, wrong arguments, ambiguous output and substituted model stop before MCP dispatch', async () => {
  for (const mutate of [
    (response) => {
      response.output[0].name = 'bangumi_render_subject_cohort_comparison';
    },
    (response) => {
      response.output[0].arguments = JSON.stringify({ ...args, maxSubjects: 3 });
    },
    (response) => {
      response.output.unshift(structuredClone(response.output[0]));
    },
    (response) => {
      response.output.unshift({ type: 'reasoning', id: 'rs_without_ciphertext' });
    },
    (response) => {
      response.model = 'other-model';
    },
    (response) => {
      response.status = 'incomplete';
    },
  ]) {
    const proof = fixture({ mutate });
    await assert.rejects(proof.run(), /COHORT_PROVIDER_/u);
    assert.equal(proof.requests.length, 1);
    assert.equal(proof.calls.length, 0);
  }
});

test('a reused provider response or call ID cannot dispatch a second tool', async () => {
  for (const mutate of [
    (response, index) => {
      if (index === 1) response.id = 'resp_0';
    },
    (response, index) => {
      if (index === 1) response.output[0].call_id = 'call_0';
    },
    (response, index) => {
      if (index === 1) response.output[0].id = 'fc_0';
    },
  ]) {
    const proof = fixture({ mutate });
    await assert.rejects(proof.run(), /COHORT_PROVIDER_/u);
    assert.equal(proof.requests.length, 2);
    assert.deepEqual(proof.calls, [COHORT_TOOL_NAMES[0]]);
  }
});

test('caller cancellation ends an in-flight provider wait before any tool dispatch', async () => {
  const controller = new AbortController();
  const proof = fixture({
    signal: controller.signal,
    override: () => {
      controller.abort();
      return new Promise(() => {});
    },
  });
  await assert.rejects(proof.run(), /COHORT_RESPONSES_CANCELLED/u);
  assert.equal(proof.requests.length, 1);
  assert.equal(proof.calls.length, 0);
});

test('rejects HTTP failures, malformed JSON, oversized streams and MCP errors without retry', async () => {
  let cancelled = false;
  for (const override of [
    () => new Response('unretained error', { status: 429 }),
    () => new Response('unexpected non-JSON'),
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(270000));
          },
          cancel() {
            cancelled = true;
          },
        }),
      ),
  ]) {
    const provider = fixture({ override });
    await assert.rejects(provider.run(), /COHORT_PROVIDER_RESPONSE_/u);
    assert.equal(provider.requests.length, 1);
    assert.equal(provider.calls.length, 0);
  }
  assert.equal(cancelled, true);
  const mcp = fixture({ toolResult: { isError: true, content: [] } });
  await assert.rejects(mcp.run(), /COHORT_MCP_RESULT_INVALID/u);
  assert.equal(mcp.requests.length, 1);
  assert.equal(mcp.calls.length, 1);
});

test('checks answered facts against MCP and keeps reasoning and raw results out of the receipt', async () => {
  const proof = fixture({
    mutate: (response, index) => {
      if (index === 0)
        response.output.unshift({
          type: 'reasoning',
          id: 'rs_test',
          encrypted_content: 'opaque-synthetic-ciphertext',
          summary: [{ type: 'summary_text', text: 'unretained-summary' }],
        });
    },
  });
  const receipt = await proof.run();
  assert.deepEqual(receipt.facts, expected);
  assert.equal(receipt.providerResponses, 3);
  assert.deepEqual(proof.calls, COHORT_TOOL_NAMES);
  assert.deepEqual(proof.requests[1].input[1], {
    type: 'reasoning',
    id: 'rs_test',
    encrypted_content: 'opaque-synthetic-ciphertext',
    summary: [],
  });
  assert(!JSON.stringify(receipt).includes('opaque-synthetic-ciphertext'));
  assert(!JSON.stringify(receipt).includes('png-fixture'));
  const forged = fixture({
    mutate: (response, index) => {
      if (index === 2)
        response.output[0].content[0].text = JSON.stringify({ ...expected, leftOnlySubjectSd: 0 });
    },
  });
  await assert.rejects(forged.run(), /COHORT_PROVIDER_ANSWER_MISMATCH/u);
  assert.equal(forged.requests.length, 3);
  assert.deepEqual(forged.calls, COHORT_TOOL_NAMES);
});

test('malformed answer and artifact JSON produce only fixed errors at the correct phase', async () => {
  const sentinel = 'synthetic-raw-json-marker';
  for (const [options, message, requests] of [
    [
      {
        mutate(response, index) {
          if (index === 2) response.output[0].content[0].text = sentinel;
        },
      },
      'COHORT_PROVIDER_ANSWER_INVALID',
      3,
    ],
    [{ renderText: sentinel }, 'COHORT_ARTIFACT_PROOF_INVALID', 2],
    [{ renderText: 'null' }, 'COHORT_ARTIFACT_PROOF_INVALID', 2],
    [{ renderText: '{"artifact":{}}' }, 'COHORT_ARTIFACT_PROOF_INVALID', 2],
  ]) {
    const proof = fixture(options);
    await assert.rejects(proof.run(), (error) => {
      assert.equal(error.message, message);
      assert.equal(Object.hasOwn(error, 'cause'), false);
      assert(!error.stack.includes(sentinel));
      return true;
    });
    assert.deepEqual(proof.calls, COHORT_TOOL_NAMES);
    assert.equal(proof.requests.length, requests);
  }
});

test('MCP SDK failures do not expose messages or causes or trigger further requests', async () => {
  const failure = new Error('synthetic-sdk-message', { cause: new Error('synthetic-sdk-cause') });
  const failedCall = {
    beforeTool() {
      throw failure;
    },
  };
  for (const [options, message, requests, calls] of [
    [{ listFailure: failure }, 'COHORT_MCP_CATALOG_FAILED', 0, []],
    [failedCall, 'COHORT_MCP_CALL_FAILED', 1, [COHORT_TOOL_NAMES[0]]],
  ]) {
    const proof = fixture(options);
    await assert.rejects(proof.run(), (error) => {
      assert.equal(error.message, message);
      assert.equal(Object.hasOwn(error, 'cause'), false);
      return true;
    });
    assert.equal(proof.requests.length, requests);
    assert.deepEqual(proof.calls, calls);
  }
});

test('MCP cancellation keeps the workflow cancellation classification', async () => {
  const controller = new AbortController();
  const proof = fixture({
    signal: controller.signal,
    beforeTool() {
      controller.abort();
      throw new Error('synthetic-sdk-cancelled');
    },
  });
  await assert.rejects(proof.run(), { message: 'COHORT_RESPONSES_CANCELLED' });
  assert.equal(proof.requests.length, 1);
  assert.deepEqual(proof.calls, [COHORT_TOOL_NAMES[0]]);
});
