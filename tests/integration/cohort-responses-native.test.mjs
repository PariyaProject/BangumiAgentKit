import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  inspectCohortNativeOutput,
  signCohortResponsesReceipt,
  verifyCohortResponsesReceipt,
} from '../../scripts/acceptance/cohort-responses-receipt.mjs';
import {
  COHORT_MODEL,
  COHORT_TOOL_NAMES,
  cohortToolArguments,
  runCohortResponses,
} from '../../scripts/lib/cohort-responses-driver.mjs';

import { runOwnedCohortNative } from '../../scripts/acceptance/cohort-responses-native-run.mjs';
import {
  cohortProviderDescriptors,
  discardOwnedCohortLiveReport,
  readCohortLiveBinding,
  validateCohortLiveReportFile,
  writeCohortLiveReport,
} from '../../scripts/acceptance/cohort-responses-live-report.mjs';
import {
  executeCohortOnce,
  reconcileCohortOnce,
} from '../../scripts/acceptance/run-cohort-responses-live.mjs';
import {
  COHORT_ATTESTATION_PATH,
  COHORT_RESPONSES_PROFILE as PROFILE,
} from '../../scripts/lib/cohort-responses-profile.mjs';
import { cohortClaimFixture } from '../fixtures/cohort-responses-claim.mjs';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const toolNames = COHORT_TOOL_NAMES.map((name) => name.replace('.', '_'));
const args = cohortToolArguments();

function scriptedProvider() {
  let requests = 0,
    fixtureError,
    artifact,
    providerTools;
  const exchanges = [];
  const toolResultHashes = [];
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
        toolResultHashes.push(sha256(previous[2].output));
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
      const sent = JSON.stringify(envelope);
      const requestId = `req_fixture_${requests}`;
      exchanges.push({
        requestBytes: bytes,
        requestSha256: sha256(Buffer.concat(chunks)),
        responseBytes: Buffer.byteLength(sent),
        responseSha256: sha256(sent),
        responseIdSha256: sha256(envelope.id),
        requestIdSha256: sha256(requestId),
      });
      requests++;
      res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': requestId });
      res.end(sent);
    } catch (error) {
      fixtureError ??= error;
      res.writeHead(400).end();
    }
  });
  return {
    http,
    observation: () => ({
      requests,
      fixtureError,
      artifact,
      providerTools,
      exchanges,
      toolResultHashes,
    }),
  };
}

test('exact Responses contract signs the real stdio comparison and decoded Chromium PNG', async () => {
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
  const provider = scriptedProvider();
  const { http } = provider;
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
      throw provider.observation().fixtureError ?? error;
    }
    const { requests, artifact, providerTools, exchanges, toolResultHashes } =
      provider.observation();
    assert.equal(requests, 3);
    assert.equal(proof.providerResponses, 3);
    assert.equal(proof.facts.sharedSubjectSd, 0);
    assert.equal(proof.facts.leftOnlySubjectSd, null);
    assert.equal(proof.facts.delta, null);
    assert.deepEqual(proof.toolsSha256, toolResultHashes);
    assert.deepEqual(proof.exchanges, exchanges);
    assert.match(proof.answerSha256, /^[a-f0-9]{64}$/u);
    assert.match(artifact.id, /^[a-zA-Z0-9_-]{1,128}$/u);
    assert.equal(proof.artifactIdSha256, sha256(artifact.id));
    const pngPath = join(directory, artifact.id + '.png');
    await client.close();
    const native = await inspectCohortNativeOutput(directory, proof);
    const pngBytes = await readFile(pngPath);
    assert.equal(native.image.sha256, sha256(pngBytes));
    assert.equal(native.image.bytes, pngBytes.length);
    assert.deepEqual(native.counts, {
      attempt: 2,
      reads: 12,
      renders: 1,
      denied: 0,
    });
    const binding = {
      transport: 'fixture',
      candidateSha: 'a'.repeat(40),
      baseSha: 'b'.repeat(40),
      bundleSha256: sha256('synthetic bundle'),
      catalogSha256: sha256('synthetic catalog'),
      descriptorsSha256: sha256(JSON.stringify(providerTools)),
      claimSha256: sha256('synthetic receipt authority'),
      ciRunId: '1',
    };
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const signed = JSON.stringify(
      signCohortResponsesReceipt({ binding, proof, native }, privateKey),
    );
    assert(verifyCohortResponsesReceipt(JSON.parse(signed), binding, publicKey));
    for (const rawValue of [artifact.id, 'synthetic-reasoning-0', 'req_fixture_0', 'Test work']) {
      assert(!signed.includes(rawValue));
    }

    const rejected = { message: 'COHORT_NATIVE_RECEIPT_INVALID' };
    await assert.rejects(
      inspectCohortNativeOutput(directory, {
        ...proof,
        artifactIdSha256: sha256('other artifact'),
      }),
      rejected,
    );
    const linked = join(directory, 'hardlink');
    await link(pngPath, linked);
    await assert.rejects(inspectCohortNativeOutput(directory, proof), rejected);
    await unlink(pngPath);
    await symlink(linked, pngPath);
    await assert.rejects(inspectCohortNativeOutput(directory, proof), rejected);
    await unlink(pngPath);
    await writeFile(pngPath, 'corrupt image');
    await assert.rejects(inspectCohortNativeOutput(directory, proof), rejected);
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

test('synthetic control drives the owned native one-shot and verifies the canonical terminal report', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bgk-cohort-live-control-')));
  const { http, observation } = scriptedProvider();
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    git('init', '-q');
    const catalog = JSON.parse(
      await readFile(new URL('../../docs/tool-catalog.json', import.meta.url)),
    );
    const descriptorsSha256 = sha256(JSON.stringify(cohortProviderDescriptors(catalog)));
    const bundleSha256 = sha256('test-only bundle');
    await mkdir(join(root, 'docs/product'), { recursive: true });
    await mkdir(join(root, 'docs/live-probes'));
    await writeFile(join(root, 'docs/tool-catalog.json'), JSON.stringify(catalog));
    await writeFile(
      join(root, COHORT_ATTESTATION_PATH),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'cohort-responses-live-bundle-v1',
        bundleSha256,
      }),
    );
    git('add', '--', 'docs');
    git(
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'user.name=Fixture',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--no-verify',
      '-qm',
      'synthetic source seal',
    );
    const candidateSha = git('rev-parse', 'HEAD');
    const { gate, control, summary, events } = cohortClaimFixture({ candidateSha, bundleSha256 });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const endpoint = `http://127.0.0.1:${http.address().port}/v1/responses`;
    const nativeRun = (expectedDescriptorsSha256, beforePost) =>
      runOwnedCohortNative({
        expectedDescriptorsSha256,
        post: async (body, { signal }) => {
          await beforePost?.(signal);
          return fetch(endpoint, { method: 'POST', body, signal, redirect: 'error' });
        },
      });
    await assert.rejects(nativeRun('a'.repeat(64)), { message: 'COHORT_MCP_DESCRIPTORS_MISMATCH' });
    assert.equal(observation().requests, 0);
    let fixtureReceipt;
    const finished = await executeCohortOnce({
      gate,
      control,
      preflight: () => ({ state: 'model_visible', model: PROFILE.model }),
      execute: async (_claim, _signal, beforePost) => {
        try {
          return await nativeRun(descriptorsSha256, beforePost);
        } catch (error) {
          throw observation().fixtureError ?? error;
        }
      },
      publish: (claim, evidence, key) => {
        const binding = { ...readCohortLiveBinding(claim, root), transport: 'fixture' };
        fixtureReceipt = signCohortResponsesReceipt({ binding, ...evidence }, key);
        return writeCohortLiveReport(claim, evidence, key, root);
      },
    });
    assert.equal(finished.state, 'REPORT_WRITTEN', observation().fixtureError?.message);
    const validation = validateCohortLiveReportFile(summary.disposition, root);
    assert(validation.passed);
    assert.equal(finished.reportSha256, validation.reportSha256);
    assert.deepEqual(validation.report.receipt.proof.exchanges, observation().exchanges);
    assert.equal(validation.report.receipt.native.counts.renders, 1);
    assert.equal(
      (
        await reconcileCohortOnce(summary, control, () => ({
          passed: true,
          digest: validation.reportSha256,
        }))
      ).state,
      'REPORT_WRITTEN',
    );
    assert.equal(events.filter((entry) => entry === 'claim').length, 1);
    assert.equal(events.filter((entry) => entry === 'dispatch-check').length, 4);
    assert.equal(observation().requests, 3);
    const target = join(root, PROFILE.reportPath);
    const owned = await readFile(target);
    await writeFile(
      target,
      JSON.stringify({
        ...validation.report,
        receipt: fixtureReceipt,
      }),
    );
    assert.equal(validateCohortLiveReportFile(summary.disposition, root).passed, false);
    assert.equal(discardOwnedCohortLiveReport(finished.reportSha256, root), false);
    await writeFile(target, owned);
    assert.equal(discardOwnedCohortLiveReport(finished.reportSha256, root), true);
    await assert.rejects(readFile(target), { code: 'ENOENT' });
  } finally {
    await new Promise((resolve) => {
      http.close(resolve);
      http.closeAllConnections();
    });
    await rm(root, { recursive: true });
  }
});
