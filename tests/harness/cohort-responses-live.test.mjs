import assert from 'node:assert/strict';
import test from 'node:test';
import {
  executeCohortOnce,
  reconcileCohortOnce,
} from '../../scripts/acceptance/run-cohort-responses-live.mjs';
import {
  cohortExactCiMatches,
  cohortTerminalMatches,
} from '../../scripts/acceptance/admit-cohort-responses-live.mjs';
import { COHORT_RESPONSES_PROFILE as P } from '../../scripts/lib/cohort-responses-profile.mjs';
import { getAgentMcpProfileById } from '../../scripts/lib/agent-mcp-profile-claims.mjs';
import { profileRequiresExactCiRunEvidence } from '../../scripts/lib/agent-mcp-profile-ci-evidence.mjs';
import { profileExecutionModelMatches } from '../../scripts/lib/agent-mcp-execution-model.mjs';
import { cohortBytesSha256 as sha } from '../../scripts/lib/cohort-responses-http.mjs';
import { cohortClaimFixture } from '../fixtures/cohort-responses-claim.mjs';

const visible = { state: 'model_visible', model: P.model };
const reportDigest = sha('signed receipt');

test('cohort registration requires exact Sol xhigh, calls, source mode and CI', () => {
  const registered = getAgentMcpProfileById(P.id);
  assert(profileExecutionModelMatches(registered));
  assert(profileRequiresExactCiRunEvidence(P.id));
  for (const changed of [
    { model: 'gpt-6-luna' },
    { reasoningEffort: 'max' },
    { calls: P.calls.slice(0, 1) },
    { networkMode: 'unbounded' },
  ]) {
    assert(!profileExecutionModelMatches({ ...registered, ...changed }));
  }
});

function attempt() {
  const { gate, control, events, summary } = cohortClaimFixture();
  const controller = new AbortController();
  const options = {
    gate,
    control,
    signal: controller.signal,
    preflight() {
      events.push('preflight');
      return visible;
    },
    execute() {
      events.push('execute');
      return { marker: 'synthetic' };
    },
    publish() {
      events.push('publish');
      return reportDigest;
    },
  };
  return { options, events, summary, controller };
}

test('absent credential, preclaim cancellation, wrong Epoch and existing latch do not claim', async () => {
  for (const [alter, expected] of [
    [
      (value) => {
        value.options.preflight = () => ({ state: 'credential_missing' });
      },
      'PREFLIGHT_NOT_READY',
    ],
    [
      (value) => {
        value.controller.abort();
      },
      'CANCELLED_BEFORE_CLAIM',
    ],
  ]) {
    const value = attempt();
    alter(value);
    assert.equal((await executeCohortOnce(value.options)).state, expected);
    assert.deepEqual(value.events, ['read']);
  }
  for (const changes of [
    { epoch_id: 'other' },
    { terminal_label_present: true },
    { claim_label_present: true },
  ]) {
    const value = attempt();
    Object.assign(value.summary, changes);
    await assert.rejects(executeCohortOnce(value.options), {
      message: 'COHORT_LIVE_UNSPENT_GATE_REQUIRED',
    });
    assert.deepEqual(value.events, ['read']);
  }
});

test('claim response loss or readback mismatch never authorizes dispatch or a second claim', async () => {
  for (const altered of ['lost', 'key', 'latch', 'ci']) {
    const { options, events, summary } = attempt();
    const create = options.control.claim;
    options.control.claim = (key) => {
      const response = create(key);
      if (altered === 'lost') throw new Error('synthetic lost control acknowledgement');
      if (altered === 'key') summary.disposition.runnerReceiptPublicKey = 'invalid';
      if (altered === 'latch') summary.claim_label_present = false;
      if (altered === 'ci') summary.disposition.ciRunId = '98765';
      return response;
    };
    assert.equal((await executeCohortOnce(options)).state, 'CLAIM_AUTHORITY_UNCONFIRMED');
    assert.equal(events.filter((event) => event === 'claim').length, 1);
    assert(!events.includes('execute'));
    await assert.rejects(executeCohortOnce(options), {
      message: 'COHORT_LIVE_UNSPENT_GATE_REQUIRED',
    });
    assert.equal(events.filter((event) => event === 'claim').length, 1);
  }
});

test('only the exact claim reaches execution and failed or cancelled observations produce no report', async () => {
  const success = attempt();
  assert.equal((await executeCohortOnce(success.options)).state, 'REPORT_WRITTEN');
  assert.deepEqual(success.events, [
    'read',
    'preflight',
    'claim',
    'read',
    'dispatch-check',
    'execute',
    'read',
    'publish',
    'ack:REPORT_WRITTEN',
    'read',
  ]);
  for (const mode of ['failure', 'cancel', 'claim-change']) {
    const { options, events, summary, controller } = attempt();
    options.execute = () => {
      events.push('execute');
      if (mode === 'failure') throw new Error('raw provider output');
      if (mode === 'cancel') controller.abort();
      if (mode === 'claim-change') summary.terminal_label_present = true;
      return {};
    };
    assert.equal(
      (await executeCohortOnce(options)).state,
      mode === 'claim-change' ? 'INCONCLUSIVE_ACK_PENDING' : 'INCONCLUSIVE',
    );
    assert(!events.includes('publish'));
    if (mode === 'claim-change') assert(!events.some((entry) => entry.startsWith('ack:')));
    assert.equal(events.filter((entry) => entry === 'execute').length, 1);
  }
});

test('a stale current-claim gate permits zero dispatch, including drift before a provider POST', async () => {
  for (const stage of ['before-native', 'before-post']) {
    const { options, events } = attempt();
    const current = options.control.dispatchCheck;
    let checks = 0;
    options.control.dispatchCheck = (claim) => {
      if (++checks === (stage === 'before-native' ? 1 : 2))
        throw Object.assign(new Error('synthetic Base drift'), {
          controlCode: 'AGENT_MCP_PROFILE_CLAIM_STALE',
        });
      return current(claim);
    };
    options.execute = async (_claim, signal, requireCurrentDispatch) => {
      events.push('native-start');
      await requireCurrentDispatch(signal);
      events.push('POST');
    };
    assert.equal((await executeCohortOnce(options)).state, 'INCONCLUSIVE');
    assert.equal(events.includes('native-start'), stage === 'before-post');
    assert(!events.includes('POST') && !events.includes('publish'));
    assert.equal(events.filter((entry) => entry === 'claim').length, 1);
  }
});

test('after losing terminal arbitration the publisher removes only its own digest', async () => {
  for (const removed of [true, false]) {
    const { options, summary, events } = attempt();
    options.publish = (claim) => {
      options.control.acknowledge(claim, 'INCONCLUSIVE', null);
      return reportDigest;
    };
    options.discardReport = (digest) => {
      events.push('discard');
      assert.equal(digest, reportDigest);
      return removed;
    };
    const terminal = await executeCohortOnce(options);
    assert.equal(terminal.state, removed ? 'INCONCLUSIVE' : 'REPORT_ACK_PENDING');
    assert.equal(summary.state, 'INCONCLUSIVE');
    assert.equal(events.filter((entry) => entry === 'discard').length, 1);
    if (removed) {
      assert.equal(
        (
          await reconcileCohortOnce(summary, options.control, () => ({
            passed: false,
            digest: null,
          }))
        ).state,
        'INCONCLUSIVE',
      );
    }
  }
});

test('lost terminal acknowledgement reconciles the same receipt without execution', async () => {
  const { options, events, summary } = attempt();
  const acknowledge = options.control.acknowledge;
  options.control.acknowledge = () => {
    throw new Error('before write');
  };
  assert.equal((await executeCohortOnce(options)).state, 'REPORT_ACK_PENDING');
  options.control.acknowledge = (...args) => {
    acknowledge(...args);
    throw new Error('after write');
  };
  const inspection = () => ({ passed: true, digest: reportDigest });
  assert.equal(
    (await reconcileCohortOnce(summary, options.control, inspection)).state,
    'REPORT_WRITTEN',
  );
  assert.equal(
    (await reconcileCohortOnce(summary, options.control, inspection)).state,
    'REPORT_WRITTEN',
  );
  assert.equal(events.filter((event) => event === 'execute').length, 1);
  assert.equal(events.filter((event) => event === 'claim').length, 1);
  await assert.rejects(
    reconcileCohortOnce(summary, options.control, () => ({ passed: true, digest: sha('other') })),
    { message: 'COHORT_LIVE_TERMINAL_CONFLICT' },
  );
});

test('explicit reconciliation can record a stale source as no-credit without losing its receipt digest', async () => {
  const { options, summary, events } = attempt();
  const acknowledge = options.control.acknowledge;
  options.control.acknowledge = (claim, state, digest) => {
    if (state === 'REPORT_WRITTEN')
      throw Object.assign(new Error('synthetic stale source'), {
        controlCode: 'AGENT_MCP_PROFILE_CLAIM_STALE',
      });
    return acknowledge(claim, state, digest);
  };
  assert.equal((await executeCohortOnce(options)).state, 'REPORT_ACK_PENDING');
  const resolved = await reconcileCohortOnce(summary, options.control, () => ({
    passed: true,
    digest: reportDigest,
  }));
  assert.equal(resolved.state, 'INCONCLUSIVE');
  assert.equal(summary.disposition.unacceptedReportSha256, reportDigest);
  assert.equal(summary.disposition.reportWritten, false);
  assert.equal(events.filter((event) => event === 'execute').length, 1);
});

test('matrix admission requires current matching terminal claim, exact source verdict and all seven CI jobs', async () => {
  const { options, summary } = attempt();
  await executeCohortOnce(options);
  const claim = summary.disposition;
  claim.runnerReceiptSha256 = sha('receipt');
  const report = {
    passed: true,
    reportSha256: reportDigest,
    runnerReceiptSha256: claim.runnerReceiptSha256,
  };
  const snapshot = {
    run: { number: 95, state: { state: 'EPOCH_ACTIVE', active_epoch_pr: claim.prNumber } },
    epoch: {
      number: claim.prNumber,
      github_state: 'OPEN',
      pr_is_draft: false,
      pr_head_ref_name: 'codex/live',
      pr_base_ref_name: 'master',
      pr_base_sha: claim.baseSha,
      state: {
        epoch_id: P.epochId,
        pr_number: claim.prNumber,
        branch: 'codex/live',
        base_sha: claim.baseSha,
        base_branch: 'master',
        advances_frontier_ids: [P.frontierId],
        adversarial_preflight: {
          agent_mcp_profile_dispositions: { [P.id]: structuredClone(claim) },
        },
        review_history: [
          {
            verdict: 'PASS',
            candidate_sha: claim.sourceCandidateSha,
            reviewed_base_sha: claim.baseSha,
            reviewer_id: claim.reviewerId,
          },
        ],
      },
    },
  };
  assert(cohortTerminalMatches(claim.prNumber, summary, snapshot, report));
  assert(
    !cohortTerminalMatches(
      claim.prNumber,
      { ...summary, terminal_label_present: false },
      snapshot,
      report,
    ),
  );
  assert(!cohortTerminalMatches(claim.prNumber, summary, snapshot, { ...report, passed: false }));
  snapshot.epoch.state.review_history[0].reviewer_id = 'different';
  assert(!cohortTerminalMatches(claim.prNumber, summary, snapshot, report));
  const run = {
    id: Number(claim.ciRunId),
    head_sha: claim.sourceCandidateSha,
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
  };
  const jobs = {
    total_count: 7,
    jobs: claim.ciChecks.map(({ name }) => ({
      name,
      status: 'completed',
      conclusion: 'success',
    })),
  };
  assert(cohortExactCiMatches(claim, run, jobs));
  assert(!cohortExactCiMatches(claim, { ...run, head_sha: 'c'.repeat(40) }, jobs));
  jobs.jobs[6] = jobs.jobs[0];
  assert(!cohortExactCiMatches(claim, run, jobs));
});
