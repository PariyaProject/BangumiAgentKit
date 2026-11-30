import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  agentMcpProfileArgumentsSha256,
  agentMcpProfileRegistrySha256,
  agentMcpProfileTerminalLabelDescription,
  agentMcpProfileTerminalLabelName,
  canonicalAgentMcpProfileJson as canonical,
  getAgentMcpProfileById,
} from '../../scripts/lib/agent-mcp-profile-claims.mjs';
import { profileExecutionModelMatches } from '../../scripts/lib/agent-mcp-execution-model.mjs';
import { profileRequiresExactCiRunEvidence } from '../../scripts/lib/agent-mcp-profile-ci-evidence.mjs';
import {
  LOCAL_DISCOVERY_ATTESTATION,
  LOCAL_DISCOVERY_PROFILE as P,
} from '../../scripts/lib/local-discovery-profile.mjs';
import { P06_REQUIRED_CI_CHECKS } from '../../scripts/lib/p06-ci-run-evidence.mjs';
import {
  createLocalDiscoveryReport,
  isLocalDiscoveryClaim,
  localDiscoveryClaimDigest,
  publishLocalDiscoveryReport,
  readLocalDiscoverySource,
  validateLocalDiscoveryReportFile,
} from '../../scripts/acceptance/local-discovery-report.mjs';
import { executeLocalDiscoveryOnce } from '../../scripts/acceptance/run-local-discovery.mjs';
import { localDiscoveryExactCiMatches } from '../../scripts/acceptance/admit-local-discovery.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');
const candidate = 'a'.repeat(40);
const base = 'b'.repeat(40);
const bundle = 'c'.repeat(64);

function createClaim(publicKey, overrides = {}) {
  const bytes = Buffer.from(publicKey, 'base64');
  const source = overrides.sourceCandidateSha ?? candidate;
  return {
    schemaVersion: 1,
    state: 'CLAIMED',
    reportWritten: false,
    retryAllowed: false,
    runNumber: 95,
    prNumber: 310,
    claimId: `profile-run-95-pr-310-${source.slice(0, 12)}-1234`,
    claimedAt: '2026-11-30T00:00:00Z',
    epochId: P.epochId,
    profileId: P.id,
    frontierId: P.frontierId,
    toolName: P.toolName,
    argumentProfile: P.argumentProfile,
    registrySha256: agentMcpProfileRegistrySha256(P.id),
    expectedArgumentsSha256: agentMcpProfileArgumentsSha256(P),
    expectedArguments: P.calls.map((call) => call.arguments),
    runnerReceiptPublicKey: publicKey,
    runnerReceiptPublicKeySha256: sha(bytes),
    sourceCandidateSha: source,
    baseSha: base,
    bundleSha256: bundle,
    ciSha: source,
    ciStatus: 'SUCCESS',
    ciRunId: '123456789',
    ciChecks: P06_REQUIRED_CI_CHECKS.map((name) => ({
      name,
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
    })),
    reviewerId: 'sol-xhigh-pr310-r1',
    ...overrides,
  };
}

function publicDerBase64(key) {
  return key.export({ type: 'spki', format: 'der' }).toString('base64');
}

test('the newly registered profile has exact model and CI dispatch', () => {
  const registered = getAgentMcpProfileById(P.id);
  assert.deepEqual(registered, P);
  assert.equal(profileExecutionModelMatches(registered), true);
  assert.equal(profileExecutionModelMatches({ ...registered, model: 'another-model' }), false);
  assert.equal(profileRequiresExactCiRunEvidence(P.id), true);
});

test('signed receipt binds exact claim, semantic observations, native decode, CI and privacy shape', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'discovery-report-test-'));
  t.after(() => rmSync(root, { recursive: true }));
  const src = new URL('../../', import.meta.url);
  mkdirSync(join(root, 'docs', 'product'), { recursive: true });
  mkdirSync(join(root, 'docs', 'live-probes'));
  for (const path of [LOCAL_DISCOVERY_ATTESTATION, 'docs/tool-catalog.json'])
    copyFileSync(new URL(path, src), join(root, path));
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  git('init');
  git('add', 'docs');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--no-verify',
    '-m',
    'fixture',
  );
  const revision = git('rev-parse', 'HEAD');
  const source = readLocalDiscoverySource(root, revision);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const claim = createClaim(publicDerBase64(publicKey), {
    sourceCandidateSha: revision,
    bundleSha256: source.bundleSha256,
  });
  assert.equal(isLocalDiscoveryClaim(claim), true);
  const png = { width: 720, height: 950 };
  const facts = {
    rows: [
      { id: 9628002, votes: 8, rate: 0.7 },
      { id: 9628001, votes: 120, rate: 0.8 },
    ],
    coverage: { state: 'partial', scanned: 4, matched: 2, unresolved: 1, excluded: 1 },
    png,
  };
  const native = {
    attempts: 2,
    reads: 2,
    rendered: 1,
    denied: 0,
    png: { ...png, sha256: sha('fixture png'), bytes: 110_000, decoded: true },
  };
  const proof = {
    facts,
    exchanges: [0, 1, 2].map((index) => ({
      requestSha256: sha(`request ${index}`),
      responseSha256: sha(`response ${index}`),
      evaluatedTokens: 50,
    })),
    artifactIdSha256: sha('fixture artifact id'),
    descriptorsSha256: source.descriptorsSha256,
    answerSha256: sha(canonical(facts)),
  };
  const observed = { proof, native };
  const signed = createLocalDiscoveryReport(root, claim, observed, privateKey);
  const stage = join(root, '.git');
  const resultSha = publishLocalDiscoveryReport(root, stage, signed);
  assert.throws(() => publishLocalDiscoveryReport(root, stage, signed), { code: 'EEXIST' });
  const path = join(root, P.reportPath);
  assert.equal(sha(readFileSync(path)), resultSha);
  assert.equal(validateLocalDiscoveryReportFile(claim, root).passed, true);
  assert.equal(
    validateLocalDiscoveryReportFile(
      { ...claim, state: 'REPORT_WRITTEN', reportWritten: true },
      root,
    ).passed,
    true,
  );
  assert.equal(
    validateLocalDiscoveryReportFile({ ...claim, reviewerId: 'different' }, root).passed,
    false,
  );
  assert.equal(
    validateLocalDiscoveryReportFile(claim, root, join(root, 'wrong.json')).passed,
    false,
  );
  assert.throws(
    () =>
      createLocalDiscoveryReport(
        root,
        claim,
        {
          proof: { ...proof, rawResponse: 'unapproved field' },
          native,
        },
        privateKey,
      ),
    /LOCAL_DISCOVERY_OBSERVATION_INVALID/u,
  );
  assert.throws(
    () =>
      createLocalDiscoveryReport(
        root,
        claim,
        {
          proof,
          native: { ...native, png: { ...native.png, decoded: false } },
        },
        privateKey,
      ),
    /LOCAL_DISCOVERY_OBSERVATION_INVALID/u,
  );
  assert.throws(
    () =>
      createLocalDiscoveryReport(root, claim, observed, generateKeyPairSync('ed25519').privateKey),
    /LOCAL_DISCOVERY_SIGNATURE_INVALID/u,
  );
  const unsigned = structuredClone(signed);
  unsigned.receipt.payload.proof.facts.coverage.unresolved = 0;
  writeFileSync(path, JSON.stringify(unsigned));
  assert.equal(validateLocalDiscoveryReportFile(claim, root).passed, false);
  const run = {
    id: claim.ciRunId,
    head_sha: revision,
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
  };
  const jobs = claim.ciChecks.map(({ name }) => ({
    name,
    status: 'completed',
    conclusion: 'success',
  }));
  assert.equal(localDiscoveryExactCiMatches(claim, run, { jobs, total_count: jobs.length }), true);
  assert.equal(
    localDiscoveryExactCiMatches(
      claim,
      { ...run, head_sha: base },
      { jobs, total_count: jobs.length },
    ),
    false,
  );
});

function runFixture() {
  const gate = {
    prNumber: 310,
    candidateSha: candidate,
    baseSha: base,
    bundleSha256: bundle,
    reviewerId: 'sol-xhigh-pr310-r1',
  };
  const log = [];
  const controller = new AbortController();
  const status = {
    state: 'UNCLAIMED',
    run: 95,
    pr: 310,
    epoch_id: P.epochId,
    profile_id: P.id,
    issue_state: 'EPOCH_ACTIVE',
    review_gate: { eligible: true },
    claim_label_present: false,
    terminal_label_present: false,
  };
  const control = {
    status: () => status,
    claim(key) {
      log.push('claim');
      status.state = 'CLAIMED';
      status.claim_label_present = true;
      status.disposition = createClaim(key);
      return { state: 'AGENT_MCP_PROFILE_CLAIMED', claimId: status.disposition.claimId };
    },
    check(claim) {
      log.push('fresh gate');
      return {
        state: 'LOCAL_DISCOVERY_DISPATCH_CURRENT',
        claimSha256: localDiscoveryClaimDigest(claim),
      };
    },
    ack(claim, result, digest) {
      log.push(result);
      const description = agentMcpProfileTerminalLabelDescription(P, result, digest);
      status.state = result;
      status.terminal_label_present = true;
      status.terminal_label_description = description;
      status.disposition = {
        ...claim,
        state: result,
        reportWritten: result === 'REPORT_WRITTEN',
        ...(result === 'REPORT_WRITTEN' ? { reportPath: P.reportPath, reportSha256: digest } : {}),
        terminalLabel: agentMcpProfileTerminalLabelName(P),
        terminalLabelDescription: description,
      };
    },
  };
  const input = {
    gate,
    control,
    signal: controller.signal,
    preflight: async () => {
      log.push('metadata');
      return {
        stop: async () => {
          log.push('closed');
          return true;
        },
        post: () => log.push('inference'),
      };
    },
    execute: async (post) => {
      for (const turn of [1, 2, 3]) await post(String(turn), controller.signal);
      return {};
    },
    publish: () => {
      log.push('published');
      return sha('fixture report');
    },
  };
  return { input, log, status, control, controller };
}

test('all three turns and post-cleanup publication use fresh claim gates', async () => {
  const { input, log } = runFixture();
  assert.equal((await executeLocalDiscoveryOnce(input)).state, 'REPORT_WRITTEN');
  assert.deepEqual(log, [
    'metadata',
    'claim',
    'fresh gate',
    'inference',
    'fresh gate',
    'inference',
    'fresh gate',
    'inference',
    'closed',
    'fresh gate',
    'published',
    'REPORT_WRITTEN',
  ]);
});

test('spent, ambiguous, stale and cancelled claim paths do not dispatch an extra turn', async () => {
  const spent = runFixture();
  spent.status.claim_label_present = true;
  await assert.rejects(executeLocalDiscoveryOnce(spent.input), /UNSPENT_GATE_REQUIRED/u);
  assert.deepEqual(spent.log, []);

  const ambiguous = runFixture();
  const claim = ambiguous.control.claim.bind(ambiguous.control);
  ambiguous.control.claim = (key) => {
    claim(key);
    throw new Error('confirmation lost');
  };
  assert.equal((await executeLocalDiscoveryOnce(ambiguous.input)).state, 'CLAIM_READBACK_PENDING');
  assert.deepEqual(ambiguous.log, ['metadata', 'claim', 'closed']);

  const stale = runFixture();
  const check = stale.control.check.bind(stale.control);
  stale.control.check = (claim) =>
    stale.log.includes('inference') ? { state: 'STALE' } : check(claim);
  assert.equal((await executeLocalDiscoveryOnce(stale.input)).state, 'INCONCLUSIVE');
  assert.deepEqual(stale.log, [
    'metadata',
    'claim',
    'fresh gate',
    'inference',
    'closed',
    'INCONCLUSIVE',
  ]);

  const cancelled = runFixture();
  const previousCheck = cancelled.control.check.bind(cancelled.control);
  cancelled.control.check = (claim) => {
    cancelled.controller.abort();
    return previousCheck(claim);
  };
  assert.equal((await executeLocalDiscoveryOnce(cancelled.input)).state, 'INCONCLUSIVE');
  assert.deepEqual(cancelled.log, ['metadata', 'claim', 'fresh gate', 'closed', 'INCONCLUSIVE']);
});
