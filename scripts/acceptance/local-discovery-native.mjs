import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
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
import { inspectC07PngArtifact } from '../lib/c07-png-artifact-validation.mjs';
import {
  LOCAL_DISCOVERY_ARGS,
  LOCAL_DISCOVERY_TOOLS,
  runLocalDiscoveryChat,
} from '../lib/local-discovery-chat.mjs';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const rows = [
  [9628001, 'Orbit Broad Sample', 120, 8, 2],
  [9628002, 'Orbit Narrow Sample', 8, 7, 3],
  [9628003, 'Orbit Below Threshold', 80, 3, 7],
  [9628004, 'Orbit Zero Denominator', 40, 0, 0],
].map(([id, name, votes, collect, doing]) => ({
  id,
  type: 2,
  name,
  name_cn: name,
  date: '2024-09-01',
  platform: 'TV',
  summary: '',
  nsfw: false,
  locked: false,
  eps: 12,
  total_episodes: 12,
  images: {},
  tags: [],
  meta_tags: [],
  rating: { rank: 123, score: 8.5, total: votes, count: { 8: votes } },
  collection: { wish: 0, collect, doing, on_hold: 0, dropped: 0 },
}));
const search = { keyword: LOCAL_DISCOVERY_ARGS.keyword, sort: 'score', filter: { type: [2] } };

async function storedPng(directory, proof) {
  const names = (await readdir(directory)).filter((path) => path.endsWith('.png'));
  if (
    names.length !== 1 ||
    !/^[A-Za-z0-9_-]{1,128}\.png$/u.test(names[0]) ||
    sha256(names[0].slice(0, -4)) !== proof.artifactIdSha256
  )
    throw new Error('LOCAL_DISCOVERY_NATIVE_ARTIFACT_INVALID');
  const handle = await open(
    join(directory, names[0]),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size <= 0 || info.size > 5_000_000)
      throw new Error('LOCAL_DISCOVERY_NATIVE_ARTIFACT_INVALID');
    const body = Buffer.alloc(info.size + 1);
    let received = 0;
    while (received < body.length) {
      const { bytesRead } = await handle.read(body, received, body.length - received, received);
      if (!bytesRead) break;
      received += bytesRead;
    }
    if (received !== info.size) throw new Error('LOCAL_DISCOVERY_NATIVE_ARTIFACT_INVALID');
    const png = body.subarray(0, received);
    const decoded = inspectC07PngArtifact(png, proof.facts.png.width, proof.facts.png.height);
    if (!decoded.decoded || !decoded.dimensionsMatch || !decoded.nonblankPixelSignalVerified)
      throw new Error('LOCAL_DISCOVERY_NATIVE_ARTIFACT_INVALID');
    return { sha256: sha256(png), bytes: received, ...proof.facts.png, decoded: true };
  } finally {
    await handle.close();
  }
}

/** A closed fixture using compiled production tools and the actual MCP SDK.
 * No provider endpoint, credentials, review claims, or evidence admission. */
export async function runLocalDiscoveryNative({ post, descriptorsSha256, signal }) {
  if (signal?.aborted) throw new Error('LOCAL_DISCOVERY_CANCELLED');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'bgk-local-discovery-')));
  let registry, storage, server, client, pending;
  let attempts = 0,
    reads = 0,
    denied = 0,
    rendered = 0;
  const fail = () => {
    denied += 1;
    throw new Error('LOCAL_DISCOVERY_FIXTURE_DENIED');
  };
  async function closeFixture() {
    try {
      const closed = await Promise.allSettled([client?.close(), server?.close()]);
      await pending?.catch(() => {});
      const resources = await Promise.allSettled([registry?.close(), storage?.close()]);
      if ([...closed, ...resources].some((state) => state.status === 'rejected'))
        throw new Error('LOCAL_DISCOVERY_NATIVE_CLOSE_FAILED');
    } finally {
      await rm(directory, { recursive: true });
    }
  }
  try {
    storage = new MemoryStorage();
    const renderer = new RenderService(undefined, undefined, { resolveAsset: fail });
    const draw = renderer.renderCard.bind(renderer);
    renderer.renderCard = (view, options) => {
      if (
        !pending ||
        denied ||
        attempts !== 1 ||
        reads !== 2 ||
        rendered ||
        view.template !== 'discovery-results'
      )
        return fail();
      rendered += 1;
      return draw(view, { ...options, cache: false });
    };
    const fetchFn = async (input, init) => {
      try {
        const url = new URL(input);
        if (
          !pending ||
          denied ||
          attempts >= 2 ||
          reads !== attempts ||
          url.href !== 'https://api.bgm.tv/v0/search/subjects?limit=20&offset=0' ||
          init?.method !== 'POST' ||
          init.signal?.aborted ||
          [...new Headers(init.headers).keys()].some(
            (key) => !['accept', 'content-type', 'user-agent'].includes(key),
          ) ||
          !isDeepStrictEqual(JSON.parse(init.body), search)
        )
          return fail();
        reads += 1;
        return Response.json({ data: rows, total: 4, limit: 20, offset: 0 });
      } catch {
        if (denied) throw new Error('LOCAL_DISCOVERY_FIXTURE_DENIED');
        return fail();
      }
    };
    registry = new ToolRegistry(
      createRuntimeDependenciesWithStorage(storage, {
        publicHttpClient: new HttpClient({ fetchFn }),
        artifactStore: new LocalArtifactStore({ artifactDir: directory, ttlMinutes: 2 }),
        renderService: renderer,
        clientId: 'local-discovery.invalid',
        clientSecret: 'local-discovery.invalid',
        redirectUri: 'http://127.0.0.1/local-discovery-fixture',
        secretKey: 'local-discovery-unused-fixture-key',
      }),
      { profile: 'full', renderTarget: 'chat' },
    );
    const tools = LOCAL_DISCOVERY_TOOLS.map((name) => {
      const tool = registry.getTool(name);
      if (!tool || tool.auth !== 'none' || tool.risk !== 'read') return fail();
      return toMcpTool(tool);
    });
    server = new Server(
      { name: 'local-discovery-fixture', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      if (
        pending ||
        denied ||
        extra.signal.aborted ||
        request.params.name !== LOCAL_DISCOVERY_TOOLS[attempts] ||
        !isDeepStrictEqual(request.params.arguments, LOCAL_DISCOVERY_ARGS)
      )
        return fail();
      const name = request.params.name;
      pending = Promise.resolve().then(() =>
        registry.executeTool(name, LOCAL_DISCOVERY_ARGS, {
          principalId: 'local-discovery-fixture',
          botInstanceId: 'local-discovery-fixture',
          conversationId: 'local-discovery-fixture',
        }),
      );
      try {
        const data = await pending;
        if (extra.signal.aborted || denied || reads !== attempts + 1) return fail();
        attempts += 1;
        const result = presentMcpToolResult(name, data);
        return {
          content: [{ type: 'text', text: result.text }],
          ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
        };
      } finally {
        pending = undefined;
      }
    });
    client = new Client({ name: 'local-discovery-bridge', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    const proof = await runLocalDiscoveryChat({ client, post, descriptorsSha256, signal });
    if (attempts !== 2 || reads !== 2 || rendered !== 1 || denied || pending)
      throw new Error('LOCAL_DISCOVERY_NATIVE_INCOMPLETE');
    return {
      proof,
      native: { attempts, reads, rendered, denied, png: await storedPng(directory, proof) },
    };
  } finally {
    await closeFixture();
  }
}
