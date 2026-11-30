import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, lstat, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  COHORT_MODEL,
  COHORT_TOOL_NAMES,
  cohortToolArguments,
  runCohortResponses,
} from '../../scripts/lib/cohort-responses-driver.mjs';

const loadRenderer = createRequire(
  new URL('../../packages/renderer/dist/index.js', import.meta.url),
);
const sharp = loadRenderer('sharp');
const toolNames = COHORT_TOOL_NAMES.map((name) => name.replace('.', '_'));
const args = cohortToolArguments();

test('exact Responses contract drives real stdio comparison and decoded Chromium PNG', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'bgk-cohort-responses-')));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      fileURLToPath(new URL('../../scripts/acceptance/cohort-responses-mcp.mjs', import.meta.url)),
      directory,
    ],
    cwd: directory,
    stderr: 'inherit',
    env: { TMPDIR: directory },
  });
  const client = new Client({ name: 'cohort-closed-responses-proof', version: '1.0.0' });
  let requests = 0,
    fixtureError,
    artifact,
    providerTools;
  const http = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/responses');
      assert.equal(req.headers.authorization, undefined);
      assert(requests < 3);
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        assert(bytes <= 512 * 1024);
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks));
      assert.equal(body.model, COHORT_MODEL);
      assert.deepEqual(body.reasoning, { effort: 'xhigh' });
      assert.equal(body.store, false);
      assert.equal(body.stream, false);
      assert.equal(body.parallel_tool_calls, false);
      assert.equal(body.max_output_tokens, 4096);
      assert.equal(body.previous_response_id, undefined);
      assert.equal(body.tool_choice, requests === 2 ? 'none' : 'required');
      if (requests === 0) {
        assert.deepEqual(
          body.tools.map(({ type, name }) => [type, name]),
          toolNames.map((name) => ['function', name]),
        );
        assert(body.tools.every((tool) => tool.parameters?.type === 'object'));
        providerTools = body.tools;
      } else {
        assert.deepEqual(body.tools, providerTools);
        assert.equal(body.input.length, 1 + 3 * requests);
        const previous = body.input.slice(-3);
        assert.deepEqual(previous[0], {
          type: 'reasoning',
          id: `rs_${requests - 1}`,
          encrypted_content: `synthetic-reasoning-${requests - 1}`,
          summary: [],
        });
        assert.equal(previous[1].name, toolNames[requests - 1]);
        assert.deepEqual(JSON.parse(previous[1].arguments), args);
        assert.equal(previous[2].type, 'function_call_output');
        assert.equal(previous[2].call_id, `call_${requests - 1}`);
        const result = JSON.parse(previous[2].output);
        if (requests === 1) {
          assert.equal(result.structuredContent.coverage.overlap.count, 1);
          assert(Buffer.byteLength(result.content[0].text) <= 3600);
        } else {
          artifact = JSON.parse(result.content[0].text).artifact;
          assert.equal(artifact.mimeType, 'image/png');
          assert.equal(body.text.format.strict, true);
        }
      }
      const output =
        requests < 2
          ? [
              {
                type: 'reasoning',
                id: `rs_${requests}`,
                encrypted_content: `synthetic-reasoning-${requests}`,
                summary: [],
              },
              {
                type: 'function_call',
                id: `fc_${requests}`,
                call_id: `call_${requests}`,
                name: toolNames[requests],
                arguments: JSON.stringify(args),
                status: 'completed',
              },
            ]
          : [
              {
                type: 'message',
                role: 'assistant',
                id: 'msg_final',
                status: 'completed',
                content: [
                  {
                    type: 'output_text',
                    text: JSON.stringify({
                      ratingState: 'partial',
                      leftValid: 1,
                      rightValid: 2,
                      leftPartialMean: 0,
                      rightPartialMean: 1,
                      sharedSubjectSd: 0,
                      leftOnlySubjectSd: null,
                      overlapCount: 1,
                      delta: null,
                      png: {
                        mimeType: 'image/png',
                        width: artifact.width,
                        height: artifact.height,
                      },
                    }),
                  },
                ],
              },
            ];
      const envelope = {
        object: 'response',
        id: `resp_${requests}`,
        model: COHORT_MODEL,
        status: 'completed',
        output,
      };
      requests++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(envelope));
    } catch (error) {
      fixtureError ??= error;
      res.writeHead(400).end();
    }
  });
  try {
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const endpoint = `http://127.0.0.1:${http.address().port}/v1/responses`;
    await client.connect(transport, { timeout: 5000 });
    let proof;
    try {
      proof = await runCohortResponses({
        client,
        post: (body, { signal }) =>
          fetch(endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
            redirect: 'error',
            signal,
          }),
      });
    } catch (error) {
      throw fixtureError ?? error;
    }
    assert.equal(requests, 3);
    assert.equal(proof.providerResponses, 3);
    assert.equal(proof.facts.sharedSubjectSd, 0);
    assert.equal(proof.facts.leftOnlySubjectSd, null);
    assert.equal(proof.facts.delta, null);
    assert.equal(proof.toolsSha256.length, 2);
    assert.match(proof.answerSha256, /^[a-f0-9]{64}$/u);
    assert.match(artifact.id, /^[a-zA-Z0-9_-]{1,128}$/u);
    const pngPath = join(directory, artifact.id + '.png');
    const stat = await lstat(pngPath);
    assert(stat.isFile() && stat.nlink === 1 && stat.size <= 5_000_000);
    const image = sharp(await readFile(pngPath));
    const { width, height, format } = await image.metadata();
    await image.stats();
    assert.equal(format, 'png');
    assert.deepEqual(proof.facts.png, { mimeType: 'image/png', width, height });
    await client.close();
    assert.deepEqual(JSON.parse(await readFile(join(directory, 'complete.json'), 'utf8')), {
      attempt: 2,
      reads: 12,
      renders: 1,
      denied: 0,
    });
  } finally {
    await Promise.allSettled([
      client.close(),
      new Promise((resolve) => {
        http.close(resolve);
        http.closeAllConnections();
      }),
    ]);
    await rm(directory, { recursive: true, force: true });
  }
});
