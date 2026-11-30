import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import test from 'node:test';
import {
  LOCAL_DISCOVERY_ARGS,
  LOCAL_DISCOVERY_MODEL,
  LOCAL_DISCOVERY_TOOLS,
  localDiscoveryDescriptorsSha256,
  runLocalDiscoveryChat,
} from '../../scripts/lib/local-discovery-chat.mjs';
import { runLocalDiscoveryNative } from '../../scripts/acceptance/local-discovery-native.mjs';
import { runConfinedDiscovery } from '../../scripts/acceptance/local-discovery-worker.mjs';

const catalog = JSON.parse(readFileSync(new URL('../../docs/tool-catalog.json', import.meta.url)));
const tools = LOCAL_DISCOVERY_TOOLS.map((name) => catalog.find((entry) => entry.name === name));
const descriptorsSha256 = localDiscoveryDescriptorsSha256(tools);
const aliases = LOCAL_DISCOVERY_TOOLS.map((name) => name.replace('.', '_'));
const reply = (message) => ({
  model: LOCAL_DISCOVERY_MODEL,
  done: true,
  done_reason: 'stop',
  eval_count: 50,
  message: { role: 'assistant', content: '', ...message },
});
const toolReply = (name, args = LOCAL_DISCOVERY_ARGS) =>
  reply({ tool_calls: [{ function: { name, arguments: args } }] });

test(
  'scripted loopback tool calls reach the compiled MCP registry and decoded native PNG',
  { timeout: 45_000 },
  async () => {
    let turn = 0;
    let fault;
    const server = createServer(async (request, response) => {
      try {
        assert.equal(request.url, '/api/chat');
        assert.equal(request.method, 'POST');
        assert.equal(request.headers.authorization, undefined);
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks));
        assert.equal(body.model, LOCAL_DISCOVERY_MODEL);
        assert.equal(body.stream, false);
        assert.equal(body.think, false);
        assert.equal(body.keep_alive, 0);
        assert.equal(body.messages.length, 2 + turn * 2);
        let result;
        if (turn < 2) {
          assert.deepEqual(
            body.tools.map(({ function: spec }) => spec.name),
            [aliases[turn]],
          );
          assert.equal(body.tools[0].function.parameters.additionalProperties, false);
          for (const [name, expected] of Object.entries(LOCAL_DISCOVERY_ARGS)) {
            assert.deepEqual(body.tools[0].function.parameters.properties[name].const, expected);
          }
          result = toolReply(aliases[turn]);
        } else {
          assert.equal(turn, 2);
          assert.equal(body.tools, undefined);
          assert.equal(body.format, 'json');
          const facts = JSON.parse(body.messages[3].content);
          const image = JSON.parse(body.messages[5].content);
          assert.deepEqual(facts, {
            rows: [
              { id: 9628002, votes: 8, rate: 0.7 },
              { id: 9628001, votes: 120, rate: 0.8 },
            ],
            coverage: { state: 'partial', scanned: 4, matched: 2, unresolved: 1, excluded: 1 },
          });
          assert.deepEqual(Object.keys(image.png).sort(), ['height', 'width']);
          result = reply({ content: JSON.stringify({ ...facts, ...image }) });
        }
        turn += 1;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(result));
      } catch (error) {
        fault = error;
        response.writeHead(500);
        response.end();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const url = `http://127.0.0.1:${server.address().port}/api/chat`;
      const runNative =
        process.platform === 'darwin' ? runConfinedDiscovery : runLocalDiscoveryNative;
      const result = await runNative({
        descriptorsSha256,
        post: (body, signal) => fetch(url, { method: 'POST', body, signal, redirect: 'error' }),
      });
      assert.equal(fault, undefined);
      assert.equal(turn, 3);
      assert.equal(result.proof.exchanges.length, 3);
      assert.equal(result.native.attempts, 2);
      assert.equal(result.native.reads, 2);
      assert.equal(result.native.rendered, 1);
      assert.equal(result.native.denied, 0);
      assert.equal(result.native.png.decoded, true);
      assert.equal(result.native.png.width, 720);
      assert.match(result.native.png.sha256, /^[0-9a-f]{64}$/u);
      assert.deepEqual(result.proof.facts.png, {
        width: result.native.png.width,
        height: result.native.png.height,
      });
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  },
);

test('descriptor drift rejects before contacting the model', async () => {
  let posted = false;
  const client = { listTools: async () => ({ tools: [...tools].reverse() }) };
  await assert.rejects(
    runLocalDiscoveryChat({
      client,
      descriptorsSha256,
      post: () => {
        posted = true;
      },
    }),
    /LOCAL_DISCOVERY_DESCRIPTORS_INVALID/u,
  );
  assert.equal(posted, false);
});

test('extra calls, unsolicited text, wrong tool, and changed arguments dispatch nothing', async () => {
  const valid = toolReply(aliases[0]);
  const alternatives = [
    toolReply(aliases[1]),
    toolReply(aliases[0], { ...LOCAL_DISCOVERY_ARGS, limit: 5 }),
    reply({ content: 'premature', tool_calls: valid.message.tool_calls }),
    reply({ tool_calls: [...valid.message.tool_calls, ...valid.message.tool_calls] }),
  ];
  for (const result of alternatives) {
    let posts = 0,
      dispatches = 0;
    const client = {
      listTools: async () => ({ tools }),
      callTool: () => {
        dispatches += 1;
      },
    };
    await assert.rejects(
      runLocalDiscoveryChat({
        client,
        descriptorsSha256,
        post: () => {
          posts += 1;
          return Response.json(result);
        },
      }),
      /LOCAL_DISCOVERY_TOOL_CALL_INVALID/u,
    );
    assert.equal(posts, 1);
    assert.equal(dispatches, 0);
  }
});

test('a final answer that treats the unknown as excluded is rejected', async () => {
  let posted = 0;
  let sent = 0;
  const client = {
    listTools: async () => ({ tools }),
    callTool: async ({ name, arguments: args }) => {
      assert.equal(name, LOCAL_DISCOVERY_TOOLS[sent]);
      assert.deepEqual(args, LOCAL_DISCOVERY_ARGS);
      sent += 1;
      return sent === 1
        ? {
            content: [{ type: 'text', text: '{}' }],
            structuredContent: {
              state: 'partial',
              items: [
                { id: 9628002, ratingCount: 8, collectionCompletionRate: 0.7 },
                { id: 9628001, ratingCount: 120, collectionCompletionRate: 0.8 },
              ],
              coverage: {
                state: 'partial',
                scanned: 4,
                matched: 2,
                unresolvedCandidates: 1,
                postFilterCount: 1,
              },
            },
          }
        : {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  artifact: {
                    id: 'owned_fixture',
                    mimeType: 'image/png',
                    width: 720,
                    height: 1000,
                  },
                }),
              },
            ],
          };
    },
  };
  const post = (request) => {
    const step = posted++;
    if (step < 2) return Response.json(toolReply(aliases[step]));
    const { messages } = JSON.parse(request);
    const facts = JSON.parse(messages[3].content);
    const png = JSON.parse(messages[5].content).png;
    return Response.json(
      reply({
        content: JSON.stringify({
          ...facts,
          coverage: { ...facts.coverage, unresolved: 0, excluded: 2 },
          png,
        }),
      }),
    );
  };
  await assert.rejects(
    runLocalDiscoveryChat({ client, descriptorsSha256, post }),
    /LOCAL_DISCOVERY_ANSWER_INVALID/u,
  );
  assert.equal(posted, 3);
  assert.equal(sent, 2);
});
