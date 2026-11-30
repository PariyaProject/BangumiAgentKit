import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { codexMcpExactToolAccessConfig } from '../lib/codex-mcp-approval-config.mjs';
import { inspectCodexMcpRequestSurface } from '../lib/codex-mcp-request-surface.mjs';
import {
  codexMcpToolLimitsOverride,
  runBoundedCodex,
} from '../lib/codex-mcp-startup-preflight.mjs';

const names = ['bangumi.compare_subject_cohorts', 'bangumi.render_subject_cohort_comparison'];
const server = 'bgk_cohort_preflight';
const model = 'gpt-6.1-sol';
const token = 'synthetic-no-credentials';
const endpointRefusal = 'BGK_LOOPBACK_REFUSAL';
const fixturePrefix = 'bgk-codex-loopback-';
const disabled = [
  'apps',
  'browser_use',
  'computer_use',
  'goals',
  'multi_agent',
  'multi_agent_v2',
  'hooks',
  'shell_tool',
  'shell_snapshot',
  'unified_exec',
  'skill_search',
  'plugin_discovery_prefetch',
  'memories',
  'external_agent_memory_import',
  'sleep_tool',
];

async function serveMcp() {
  if (!basename(process.cwd()).startsWith(fixturePrefix))
    throw new Error('MCP_FIXTURE_DIRECTORY_REQUIRED');
  const fixture = new Server({ name: server, version: '1.0.0' }, { capabilities: { tools: {} } });
  fixture.setRequestHandler(ListToolsRequestSchema, async () => {
    await writeFile('discovery', names.join('\n'), { mode: 0o600 });
    return {
      tools: names.map((name) => ({
        name,
        description: 'Synthetic descriptor for the startup probe.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      })),
    };
  });
  fixture.setRequestHandler(CallToolRequestSchema, async () => {
    await writeFile('unexpected-call', '1', { mode: 0o600 });
    throw new Error('MCP_FIXTURE_EXECUTION_DENIED');
  });
  await fixture.connect(new StdioServerTransport());
}

function config(directory, port, direct) {
  const provider = 'model_providers.bgk_loopback';
  const mcp = `mcp_servers.${server}`;
  return [
    'model_reasoning_effort="xhigh"',
    'history.persistence="none"',
    'web_search="disabled"',
    'check_for_update_on_startup=false',
    'project_doc_max_bytes=0',
    'approval_policy="never"',
    'otel.exporter="none"',
    `log_dir=${JSON.stringify(directory)}`,
    ...disabled.map((feature) => `features.${feature}=false`),
    'agents.enabled=false',
    'features.skip_host_skill_discovery=true',
    'suppress_unstable_features_warning=true',
    'model_provider="bgk_loopback"',
    `${provider}.name="BGK loopback probe"`,
    `${provider}.base_url="http://127.0.0.1:${port}/v1"`,
    `${provider}.env_key="BGK_SYNTHETIC_MODEL_TOKEN"`,
    `${provider}.wire_api="responses"`,
    `${provider}.requires_openai_auth=false`,
    `${provider}.supports_websockets=false`,
    `${provider}.request_max_retries=0`,
    `${provider}.stream_max_retries=0`,
    `${mcp}.command=${JSON.stringify(process.execPath)}`,
    `${mcp}.args=${JSON.stringify([fileURLToPath(import.meta.url), '--mcp-fixture'])}`,
    `${mcp}.enabled=true`,
    `${mcp}.required=true`,
    ...codexMcpExactToolAccessConfig(server, names),
    `${mcp}.startup_readiness="connection"`,
    `${mcp}.supports_parallel_tool_calls=false`,
    `${mcp}.startup_timeout_sec=5`,
    `${mcp}.tool_timeout_sec=5`,
    codexMcpToolLimitsOverride(server, names, 20000),
    ...(direct ? [`features.code_mode.direct_only_tool_namespaces=["mcp__${server}"]`] : []),
  ];
}

async function inspectRequest(req) {
  if (
    req.method !== 'POST' ||
    req.url !== '/v1/responses' ||
    req.headers.authorization !== `Bearer ${token}`
  )
    return { reason: 'LOOPBACK_REQUEST_REJECTED' };
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 262144) return { reason: 'LOOPBACK_REQUEST_TOO_LARGE' };
    chunks.push(chunk);
  }
  return inspectCodexMcpRequestSurface(JSON.parse(Buffer.concat(chunks)), { model, server, names });
}

async function readMarker(directory, name) {
  try {
    return await readFile(join(directory, name), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function endedOnRefusal(result) {
  if (result?.status !== 1) return false;
  try {
    const events = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const terminal = events.at(-1);
    return (
      terminal?.type === 'turn.failed' &&
      terminal.error?.message?.includes(endpointRefusal) === true &&
      !events.some((event) => event.type === 'turn.completed' || event.type.startsWith('item.'))
    );
  } catch {
    return false;
  }
}

async function probe(direct, signal) {
  const directory = await mkdtemp(join(tmpdir(), fixturePrefix));
  let seen = 0;
  let surface = null;
  const http = createServer(async (req, res) => {
    const first = ++seen === 1;
    try {
      if (first) surface = await inspectRequest(req);
    } catch {
      surface = { reason: 'LOOPBACK_REQUEST_REJECTED' };
    }
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: endpointRefusal, type: 'invalid_request_error' } }));
  });
  try {
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const overrides = config(directory, http.address().port, direct);
    const result = await runBoundedCodex(
      [
        'exec',
        '--ignore-user-config',
        '--strict-config',
        '--ephemeral',
        '--json',
        '--skip-git-repo-check',
        '--model',
        model,
        '--sandbox',
        'read-only',
        '--cd',
        directory,
        ...overrides.flatMap((entry) => ['--config', entry]),
        'Synthetic tool surface probe. The local endpoint rejects all generation requests.',
      ],
      { cwd: directory, env: { PATH: process.env.PATH, BGK_SYNTHETIC_MODEL_TOKEN: token }, signal },
    );
    const discovered = await readMarker(directory, 'discovery');
    const attemptedCall = await readMarker(directory, 'unexpected-call');
    const verified =
      !signal.aborted &&
      endedOnRefusal(result) &&
      seen === 1 &&
      discovered === names.join('\n') &&
      attemptedCall === null &&
      surface !== null;
    return {
      reason: 'PROBE_UNVERIFIED',
      mode: direct ? 'direct' : 'default',
      observedRequests: seen,
      discoveredExactPair: discovered === names.join('\n'),
      verified,
      ...(verified ? surface : {}),
    };
  } finally {
    await new Promise((resolve) => {
      http.close(resolve);
      http.closeAllConnections();
    });
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv.length === 3 && process.argv[2] === '--mcp-fixture') await serveMcp();
else {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || !['default', 'direct'].includes(mode))
    throw new Error('USAGE: verify-codex-mcp-request-surface.mjs default|direct');
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    const result = await probe(mode === 'direct', abort.signal);
    console.log(JSON.stringify(result));
    process.exitCode = result.reason === 'TOOL_SURFACE_EXACT' ? 0 : 2;
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}
