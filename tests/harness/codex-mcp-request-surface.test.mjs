import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectCodexMcpRequestSurface } from '../../scripts/lib/codex-mcp-request-surface.mjs';

const expected = {
  model: 'gpt-6.1-sol',
  server: 'bgk_test',
  names: ['bangumi.compare_subject_cohorts', 'bangumi.render_subject_cohort_comparison'],
};
const namespace = 'mcp__bgk_test';
const request = { model: expected.model, parallel_tool_calls: false, input: [{ type: 'message' }] };
const tools = expected.names.map((name) => ({ type: 'function', name: name.replace('.', '_') }));
const inline = (...entries) => ({
  ...request,
  input: [...request.input, { type: 'additional_tools', role: 'developer', tools: entries }],
});
const cohortTools = { type: 'namespace', name: namespace, tools };
const inspect = (payload) => inspectCodexMcpRequestSurface(payload, expected);
const exact = {
  reason: 'TOOL_SURFACE_EXACT',
  matched: 2,
  missing: 0,
  unexpected: 0,
  duplicates: 0,
};

test('reads effective tool declarations from both supported request shapes', () => {
  assert.deepEqual(inspect(inline(cohortTools)), exact);
  const flat = tools.map((tool) => ({ ...tool, name: `${namespace}__${tool.name}` }));
  assert.deepEqual(inspect({ ...request, tools: flat }), exact);
  assert.deepEqual(inspect(inline()), {
    ...exact,
    reason: 'TOOL_SURFACE_MISMATCH',
    matched: 0,
    missing: 2,
  });
});

test('refuses extra functions, hosted tools, wrong namespaces and cross-carrier duplicates', () => {
  const sensitive = 'private-declaration-must-not-be-retained';
  const wrong = { type: 'namespace', name: sensitive, tools };
  const hosted = { type: 'web_search' };
  const foreign = { type: 'function', name: 'exec' };
  const result = inspect({
    ...inline(cohortTools, wrong, hosted, foreign),
    tools: [{ ...tools[0], name: `${namespace}__${tools[0].name}` }],
  });
  assert.deepEqual(result, {
    ...exact,
    reason: 'TOOL_SURFACE_MISMATCH',
    unexpected: 4,
    duplicates: 1,
  });
  assert(!JSON.stringify(result).includes(sensitive));
});

test('refuses malformed, modified-model, or late stateful declarations', () => {
  const common = { reason: 'REQUEST_SHAPE_UNRECOGNIZED' };
  for (const malformed of [
    null,
    { ...request, model: 'other-model' },
    { ...request, parallel_tool_calls: true },
    { ...request, tools: {} },
    inline({ ...cohortTools, tools: [] }),
    inline({ ...cohortTools, tools: [{ type: 'function', name: [] }] }),
    inline({ type: 'function', name: null }),
    { ...request, input: [{ type: 'removed_tools', role: 'developer', tools: [] }] },
    { ...request, input: [{ type: 'additional_tools', role: 'user', tools: [cohortTools] }] },
  ])
    assert.deepEqual(inspect(malformed), common);
});
