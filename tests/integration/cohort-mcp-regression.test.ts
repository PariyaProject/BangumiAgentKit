import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { HttpClient } from '@bangumi-agent-kit/bangumi-transport';
import { MemoryStorage } from '@bangumi-agent-kit/db';
import type { SubjectCohortComparisonResult } from '@bangumi-agent-kit/discovery';
import { expect, it } from 'vitest';
import { MCP_TOOL_TEXT_MAX_UTF8_BYTES } from '../../apps/mcp/src/result-presenter.js';
import { BangumiMcpServer } from '../../apps/mcp/src/server.js';

const shared = 9713301;
const incompleteHistogram = 9713302;
const spread = 9713303;
const groups = { left: [shared, incompleteHistogram], right: [shared, spread] };

function basicSubject(id: number) {
  return {
    id,
    type: 2,
    name: `Test work ${id}`,
    name_cn: `虚构测试作品 ${id}`,
    date: '2026-04-02',
  };
}

function subjectDetail(id: number) {
  const count = Object.fromEntries(Array.from({ length: 10 }, (_, bucket) => [bucket + 1, 0]));
  if (id === incompleteHistogram) delete count[4];
  if (id === spread) {
    count[6] = 50;
    count[10] = 50;
  } else {
    count[8] = 100;
  }
  return {
    ...basicSubject(id),
    summary: '',
    nsfw: false,
    locked: false,
    platform: 'TV',
    images: {},
    eps: 12,
    total_episodes: 12,
    rating: {
      rank: 123,
      total: 100,
      count,
      score: id === incompleteHistogram ? 6 : 8,
    },
    collection: { wish: 2, collect: 3, doing: 5, on_hold: 0, dropped: 0 },
  };
}

it.each([
  { name: 'one-cohort aggregation', compare: false, wide: false },
  { name: 'two-cohort comparison', compare: true, wide: false },
  {
    name: 'comparison with JSON-escaped labels and search terms',
    compare: true,
    wide: true,
  },
])(
  'returns bounded MCP text and complete structured results for $name',
  async ({ compare, wide }) => {
    const keys = compare ? (['left', 'right'] as const) : (['left'] as const);
    const label = (key: string) => (wide ? key + '\u0001'.repeat(50) : key);
    const cohorts = keys.map((key) => ({
      label: label(key),
      query: {
        keyword: label(key),
        media: 'anime',
        resultMode: 'all',
        limit: 2,
        budget: {
          maxPages: 1,
          maxCandidates: 2,
          maxHydrations: 2,
          concurrency: 1,
          maxConceptProbes: 1,
          maxReturnedItems: 2,
        },
      },
    }));
    const scripts = keys.flatMap((key) => [
      {
        path: '/v0/search/subjects?limit=20&offset=0',
        method: 'POST',
        body: { keyword: label(key), sort: 'match', filter: { type: [2] } },
        response: {
          total: 2,
          limit: 20,
          offset: 0,
          data: groups[key].map(basicSubject),
        },
      },
      ...groups[key].map((id) => ({
        path: `/v0/subjects/${id}`,
        method: 'GET',
        body: undefined,
        response: subjectDetail(id),
      })),
    ]);
    const calls: unknown[] = [];
    const storage = new MemoryStorage();
    const app = new BangumiMcpServer({
      profile: 'full',
      storage,
      httpClient: new HttpClient({
        fetchFn: async (input, init) => {
          const expected = scripts[calls.length];
          const url = new URL(String(input));
          const actual = {
            path: url.pathname + url.search,
            method: init?.method,
            body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
            origin: url.origin,
            authenticated: new Headers(init?.headers).has('authorization'),
          };
          calls.push(actual);
          if (
            actual.origin !== 'https://api.bgm.tv' ||
            actual.authenticated ||
            expected?.path !== actual.path ||
            expected.method !== actual.method ||
            JSON.stringify(expected.body) !== JSON.stringify(actual.body)
          )
            return new Response(null, { status: 400 });
          return Response.json(expected.response);
        },
      }),
      identityProvider: {
        resolveContext: async () => ({
          principalId: 'offline-cohort-fixture',
          botInstanceId: 'offline-cohort-fixture',
          conversationId: 'offline-cohort-fixture',
        }),
      },
    });
    const client = new Client({
      name: 'offline-cohort-test',
      version: '1.0.0',
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await app.mcpServer.connect(serverTransport);
      await client.connect(clientTransport);
      const response = await client.callTool({
        name: compare ? 'bangumi.compare_subject_cohorts' : 'bangumi.aggregate_subject_cohort',
        arguments: compare ? { cohorts, maxSubjects: 2 } : { cohort: cohorts[0], maxSubjects: 2 },
      });
      expect(calls).toEqual(
        scripts.map(({ path, method, body }) => ({
          path,
          method,
          body,
          origin: 'https://api.bgm.tv',
          authenticated: false,
        })),
      );
      expect(response.isError).not.toBe(true);
      const result = response.structuredContent as unknown as SubjectCohortComparisonResult;
      const content = response.content as Array<{ type: string; text: string }>;
      expect(content).toHaveLength(1);
      const text = content[0]!.text;
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MCP_TOOL_TEXT_MAX_UTF8_BYTES);
      expect(result.state).toBe('partial');
      expect(result.cohorts.map(({ subjects }) => subjects.map(({ id }) => id))).toEqual(
        keys.map((key) => groups[key]),
      );
      expect(result.cohorts[0]?.subjects[0]?.ratingStandardDeviation).toBe(0);
      expect(result.cohorts[0]?.subjects[1]?.ratingStandardDeviation).toBeUndefined();
      const expectedSd = {
        key: 'ratingStandardDeviation',
        state: 'partial',
        validCounts: compare ? [1, 2] : [1],
        partialCounts: compare ? [1, 0] : [1],
        partialAverages: compare ? [0, 1] : [0],
        formula: { id: 'bangumi.rating.population_sd.v1', version: 1 },
      };
      expect(result.metrics.find(({ key }) => key === expectedSd.key)).toMatchObject(expectedSd);
      expect(result.metrics.find(({ key }) => key === expectedSd.key)?.delta).toBeUndefined();
      const projection = JSON.parse(text);
      expect(
        projection.metrics.find(({ key }: { key: string }) => key === expectedSd.key),
      ).toMatchObject(expectedSd);
      expect(projection.coverage.overlap.count).toBe(compare ? 1 : 0);
      expect(result.coverage.overlap.subjectIds).toEqual(compare ? [shared] : []);
      if (compare) {
        expect(projection.mcpTextProjection.cohortRowsOmittedFromText).toEqual([2, 2]);
        expect(projection.mcpTextProjection.structuredContentHasFullResult).toBe(true);
      }
      if (wide) expect(projection.mcpTextProjection.queryDetailsOmittedFromText).toBe(true);
    } finally {
      await client.close();
      await app.mcpServer.close();
      await app.close();
    }
  },
);
