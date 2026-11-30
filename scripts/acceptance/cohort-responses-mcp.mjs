import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { MemoryStorage } from '../../packages/db/dist/index.js';
import { HttpClient } from '../../packages/bangumi-transport/dist/index.js';
import { LocalArtifactStore, RenderService } from '../../packages/renderer/dist/index.js';
import {
  ToolRegistry,
  createRuntimeDependenciesWithStorage,
} from '../../packages/tools/dist/index.js';
import { toMcpTool } from '../../apps/mcp/dist/catalog.js';
import { presentMcpToolResult } from '../../apps/mcp/dist/result-presenter.js';
import { COHORT_TOOL_NAMES, cohortToolArguments } from '../lib/cohort-responses-driver.mjs';

const shared = 9713301;
const missing = 9713302;
const spread = 9713303;
const searchPath = '/v0/search/subjects?limit=20&offset=0';
const subject = (id) => ({
  id,
  type: 2,
  name: `Test work ${id}`,
  name_cn: `虚构测试作品 ${id}`,
  date: '2026-04-02',
});

function detail(id) {
  const count = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [index + 1, 0]));
  if (id === missing) delete count[4];
  if (id === spread) {
    count[6] = 50;
    count[10] = 50;
  } else count[8] = 100;
  return {
    ...subject(id),
    eps: 12,
    total_episodes: 12,
    summary: '',
    nsfw: false,
    locked: false,
    platform: 'TV',
    images: {},
    rating: { rank: 123, total: 100, count, score: id === missing ? 6 : 8 },
    collection: { wish: 2, collect: 3, doing: 5, on_hold: 0, dropped: 0 },
  };
}

const fixture = Object.entries({ left: [shared, missing], right: [shared, spread] }).flatMap(
  ([keyword, ids]) => [
    {
      method: 'POST',
      path: searchPath,
      arguments: { keyword, sort: 'match', filter: { type: [2] } },
      body: { total: 2, limit: 20, offset: 0, data: ids.map(subject) },
    },
    ...ids.map((id) => ({ method: 'GET', path: `/v0/subjects/${id}`, body: detail(id) })),
  ],
);

async function serve(directory) {
  if (directory !== process.cwd() || !basename(directory).startsWith('bgk-cohort-responses-'))
    throw new Error('COHORT_FIXTURE_DIRECTORY_INVALID');
  const storage = new MemoryStorage();
  const store = new LocalArtifactStore({ artifactDir: directory, ttlMinutes: 10 });
  let attempt = 0,
    reads = 0,
    denied = 0,
    renders = 0;
  let pending = null;
  const fail = () => {
    denied++;
    throw new Error('COHORT_NATIVE_FIXTURE_DENIED');
  };
  const renderer = new RenderService(undefined, undefined, { resolveAsset: fail });
  const renderCard = renderer.renderCard.bind(renderer);
  renderer.renderCard = async (view, options) => {
    if (
      attempt !== 1 ||
      reads !== 2 * fixture.length ||
      renders ||
      denied ||
      view.template !== 'subject-cohort-comparison'
    )
      return fail();
    renders++;
    return renderCard(view, {
      ...options,
      theme: 'light',
      designPack: 'anime-magazine',
      cache: false,
    });
  };
  const fetchFn = async (input, init) => {
    const url = new URL(input);
    const entry = fixture[reads - attempt * fixture.length];
    if (
      !pending ||
      !entry ||
      denied ||
      url.origin !== 'https://api.bgm.tv' ||
      url.username ||
      url.password ||
      url.hash ||
      url.pathname + url.search !== entry.path ||
      init.method !== entry.method ||
      init.signal?.aborted ||
      [...new Headers(init.headers).keys()].some(
        (key) => !['accept', 'content-type', 'user-agent'].includes(key),
      ) ||
      !isDeepStrictEqual(init.body == null ? undefined : JSON.parse(init.body), entry.arguments)
    )
      return fail();
    reads++;
    return Response.json(entry.body);
  };
  const registry = new ToolRegistry(
    createRuntimeDependenciesWithStorage(storage, {
      publicHttpClient: new HttpClient({ fetchFn }),
      clientId: 'cohort-fixture.invalid',
      clientSecret: 'cohort-fixture.invalid',
      redirectUri: 'http://127.0.0.1/cohort-fixture-only',
      secretKey: 'cohort-fixture-unused-encryption-key',
      artifactStore: store,
      renderService: renderer,
    }),
    { profile: 'full', renderTarget: 'chat' },
  );
  const tools = COHORT_TOOL_NAMES.map((name) => {
    const tool = registry.getTool(name);
    if (!tool || tool.auth !== 'none' || tool.risk !== 'read') return fail();
    return toMcpTool(tool);
  });
  const server = new Server(
    { name: 'native-cohort-responses-fixture', version: '1.0.0' },
    {
      capabilities: { tools: {} },
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    try {
      if (
        pending ||
        denied ||
        extra.signal.aborted ||
        request.params.name !== COHORT_TOOL_NAMES[attempt] ||
        !isDeepStrictEqual(request.params.arguments, cohortToolArguments())
      )
        return fail();
      const work = Promise.resolve().then(() =>
        registry.executeTool(COHORT_TOOL_NAMES[attempt], cohortToolArguments(), {
          principalId: 'cohort-responses-fixture',
          botInstanceId: 'cohort-responses-fixture',
          conversationId: 'cohort-responses-fixture',
        }),
      );
      pending = work;
      try {
        const data = await work;
        if (denied || extra.signal.aborted || reads !== (attempt + 1) * fixture.length)
          return fail();
        const result = presentMcpToolResult(COHORT_TOOL_NAMES[attempt], data);
        attempt++;
        return {
          content: [{ type: 'text', text: result.text }],
          ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
        };
      } finally {
        pending = null;
      }
    } catch {
      denied++;
      return { isError: true, content: [{ type: 'text', text: 'COHORT_NATIVE_FIXTURE_DENIED' }] };
    }
  });
  const ended = once(process.stdin, 'end');
  let cleanup;
  try {
    await server.connect(new StdioServerTransport());
    await ended;
    await pending?.catch(() => {});
  } finally {
    cleanup = await Promise.allSettled([server.close(), registry.close(), storage.close()]);
  }
  if (cleanup.some((result) => result.status === 'rejected'))
    throw new Error('COHORT_NATIVE_CLOSE_FAILED');
  await writeFile(
    join(directory, 'complete.json'),
    JSON.stringify({ attempt, reads, renders, denied }),
    {
      flag: 'wx',
      mode: 0o600,
    },
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) throw new Error('COHORT_FIXTURE_DIRECTORY_INVALID');
  await serve(process.argv[2]);
}
