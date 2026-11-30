function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Inspect the first model request. Responses Lite places its effective tool
 * declarations inside input instead of the top-level tools array.
 */
export function inspectCodexMcpRequestSurface(payload, { model, server, names }) {
  if (
    typeof model !== 'string' ||
    !model ||
    typeof server !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,64}$/u.test(server) ||
    !Array.isArray(names) ||
    names.length < 1 ||
    names.length > 8 ||
    Array.from(names).some(
      (name) => typeof name !== 'string' || !/^bangumi\.[a-z][a-z0-9_]{0,63}$/u.test(name),
    ) ||
    new Set(names).size !== names.length
  )
    throw new TypeError('MCP_EXPECTED_SURFACE_INVALID');

  const invalid = { reason: 'REQUEST_SHAPE_UNRECOGNIZED' };
  if (
    !isRecord(payload) ||
    payload.model !== model ||
    !Array.isArray(payload.input) ||
    payload.parallel_tool_calls !== false ||
    (payload.tools !== undefined && !Array.isArray(payload.tools))
  )
    return invalid;

  const declarations = [...(payload.tools ?? [])];
  for (const item of payload.input) {
    if (!isRecord(item)) return invalid;
    if (item.type === 'message') continue;
    if (item.type !== 'additional_tools' || item.role !== 'developer' || !Array.isArray(item.tools))
      return invalid;
    declarations.push(...item.tools);
  }

  const namespace = `mcp__${server}`;
  const expected = new Set(names.map((name) => name.replace('.', '_')));
  const seen = new Set();
  let unexpected = 0;
  let duplicates = 0;
  const observe = (tool, prefix) => {
    if (tool.type !== 'function' || !tool.name?.startsWith(prefix)) {
      unexpected++;
      return;
    }
    const local = tool.name.slice(prefix.length);
    if (!expected.has(local)) unexpected++;
    else if (seen.has(local)) duplicates++;
    else seen.add(local);
  };
  for (const tool of declarations) {
    if (!isRecord(tool) || typeof tool.type !== 'string') return invalid;
    if (tool.type !== 'namespace') {
      if (tool.type === 'function' && typeof tool.name !== 'string') return invalid;
      observe(tool, `${namespace}__`);
      continue;
    }
    if (typeof tool.name !== 'string' || !Array.isArray(tool.tools) || !tool.tools.length)
      return invalid;
    for (const member of tool.tools) {
      if (!isRecord(member) || typeof member.name !== 'string' || typeof member.type !== 'string')
        return invalid;
      if (tool.name === namespace) observe(member, '');
      else unexpected++;
    }
  }

  const missing = expected.size - seen.size;
  return {
    reason: missing || unexpected || duplicates ? 'TOOL_SURFACE_MISMATCH' : 'TOOL_SURFACE_EXACT',
    matched: seen.size,
    missing,
    unexpected,
    duplicates,
  };
}
