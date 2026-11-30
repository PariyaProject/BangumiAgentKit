import { generateKeyPairSync } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setImmediate as yieldToSignals } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  agentMcpProfileTerminalLabelDescription,
  agentMcpProfileTerminalLabelName,
} from '../lib/agent-mcp-profile-claims.mjs';
import {
  cohortBytesSha256 as sha,
  preflightCohortProvider,
} from '../lib/cohort-responses-http.mjs';
import { COHORT_RESPONSES_PROFILE as P } from '../lib/cohort-responses-profile.mjs';
import { computeMcpBundleSha256, gitRepositoryText } from '../lib/g26-mcp-bundle.mjs';
import { relationModelHarness } from '../lib/native-relation-model-gates.mjs';
import {
  COHORT_ROOT as ROOT,
  cohortClaimDigest,
  cohortProviderDescriptors,
  discardOwnedCohortLiveReport,
  isCohortLiveClaim,
  readCohortSource,
  validateCohortLiveReportFile,
  writeCohortLiveReport,
} from './cohort-responses-live-report.mjs';

const providerUrl = 'https://api.openai.com/v1/responses';
const claimIdArgs = (pr) => ['--run', '95', '--pr', String(pr), '--profile-id', P.id];
const result = (state, reportSha256 = null) => ({
  state,
  profileId: P.id,
  reportSha256,
  retryAllowed: false,
});

function exactReadback(status, claim) {
  return (
    status?.state === 'CLAIMED' &&
    status.issue_state === 'EPOCH_ACTIVE' &&
    status.run === 95 &&
    status.pr === claim.prNumber &&
    status.epoch_id === P.epochId &&
    status.profile_id === P.id &&
    status.claim_label_present === true &&
    status.terminal_label_present === false &&
    isCohortLiveClaim(status.disposition) &&
    isDeepStrictEqual(status.disposition, claim)
  );
}

function terminalReadback(status, claim, state, digest) {
  return (
    status?.state === state &&
    status.run === 95 &&
    status.pr === claim.prNumber &&
    status.epoch_id === P.epochId &&
    status.profile_id === P.id &&
    status.claim_label_present === true &&
    status.terminal_label_present === true &&
    status.terminal_label_description ===
      agentMcpProfileTerminalLabelDescription(P, state, digest) &&
    isCohortLiveClaim(status.disposition) &&
    cohortClaimDigest(status.disposition) === cohortClaimDigest(claim) &&
    status.disposition.state === state &&
    status.disposition.terminalLabel === agentMcpProfileTerminalLabelName(P) &&
    status.disposition.terminalLabelDescription === status.terminal_label_description &&
    (state !== 'REPORT_WRITTEN' || status.disposition.reportPath === P.reportPath) &&
    (status.disposition.reportSha256 ?? status.disposition.unacceptedReportSha256 ?? null) ===
      digest
  );
}

async function confirmTerminal(
  control,
  claim,
  state,
  digest,
  { reconcileStale = false, discardReport } = {},
) {
  let stale = false;
  try {
    await control.acknowledge(claim, state, digest);
  } catch (error) {
    stale = error?.controlCode === 'AGENT_MCP_PROFILE_CLAIM_STALE';
    // A lost response may follow a durable result. Read once without dispatch.
  }
  try {
    const status = await control.readStatus();
    if (terminalReadback(status, claim, state, digest)) return result(state, digest);
    if (
      state === 'REPORT_WRITTEN' &&
      discardReport &&
      terminalReadback(status, claim, 'INCONCLUSIVE', null) &&
      (await discardReport(digest))
    )
      return result('INCONCLUSIVE');
    if (reconcileStale && state === 'REPORT_WRITTEN' && stale && exactReadback(status, claim))
      return confirmTerminal(control, claim, 'INCONCLUSIVE', digest);
  } catch {
    // Keep the existing claim and any canonical report for read-only reconciliation.
  }
  return result(
    state === 'REPORT_WRITTEN' ? 'REPORT_ACK_PENDING' : 'INCONCLUSIVE_ACK_PENDING',
    digest,
  );
}

/** Runs one attempt with an already selected, exact review gate supplied by the caller. */
export async function executeCohortOnce({
  gate,
  control,
  preflight,
  execute,
  publish,
  discardReport,
  signal,
}) {
  const status = await control.readStatus();
  if (
    status?.state !== 'UNCLAIMED' ||
    status.review_gate?.eligible !== true ||
    status.run !== 95 ||
    status.pr !== gate.prNumber ||
    status.profile_id !== P.id ||
    status.epoch_id !== P.epochId ||
    status.claim_label_present !== false ||
    status.terminal_label_present !== false
  )
    throw new Error('COHORT_LIVE_UNSPENT_GATE_REQUIRED');
  await yieldToSignals();
  if (signal?.aborted) return result('CANCELLED_BEFORE_CLAIM');
  const ready = await preflight(signal);
  if (ready.state !== 'model_visible' || ready.model !== P.model) {
    const reason = [
      'credential_missing',
      'credential_invalid',
      'cancelled',
      'http_rejected',
      'transport_failed',
      'model_unverified',
    ].includes(ready.state)
      ? ready.state
      : 'model_unverified';
    return { ...result('PREFLIGHT_NOT_READY'), reason };
  }
  await yieldToSignals();
  if (signal?.aborted) return result('CANCELLED_BEFORE_CLAIM');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  let claim;
  try {
    const created = await control.claim(publicKeyBase64);
    if (
      created?.state !== 'AGENT_MCP_PROFILE_CLAIMED' ||
      created.profileId !== P.id ||
      created.pr !== gate.prNumber ||
      created.run !== 95 ||
      created.candidateSha !== gate.candidateSha ||
      created.baseSha !== gate.baseSha ||
      created.bundleSha256 !== gate.bundleSha256 ||
      created.reviewerId !== gate.reviewerId ||
      created.retryAllowed !== false
    )
      return result('CLAIM_AUTHORITY_UNCONFIRMED');
    const readback = await control.readStatus();
    claim = readback?.disposition;
    if (
      !claim ||
      claim.claimId !== created.claimId ||
      claim.runnerReceiptPublicKey !== publicKeyBase64 ||
      claim.sourceCandidateSha !== gate.candidateSha ||
      claim.baseSha !== gate.baseSha ||
      claim.bundleSha256 !== gate.bundleSha256 ||
      claim.reviewerId !== gate.reviewerId ||
      claim.ciRunId !== created.ciRunId ||
      !isDeepStrictEqual(claim.ciChecks, created.ciChecks) ||
      !exactReadback(readback, claim)
    )
      return result('CLAIM_AUTHORITY_UNCONFIRMED');
  } catch {
    return result('CLAIM_AUTHORITY_UNCONFIRMED');
  }
  let proof;
  const requireCurrentDispatch = async (dispatchSignal = signal) => {
    if (dispatchSignal?.aborted) throw new Error('COHORT_LIVE_DISPATCH_CANCELLED');
    const authorization = await control.dispatchCheck(claim);
    await yieldToSignals();
    if (
      dispatchSignal?.aborted ||
      authorization?.state !== 'COHORT_LIVE_DISPATCH_CURRENT' ||
      authorization.claimSha256 !== cohortClaimDigest(claim)
    )
      throw new Error('COHORT_LIVE_DISPATCH_NOT_CURRENT');
  };
  try {
    await requireCurrentDispatch();
    proof = await execute(claim, signal, requireCurrentDispatch);
    if (signal?.aborted || !exactReadback(await control.readStatus(), claim)) throw new Error();
    if (signal?.aborted) throw new Error();
  } catch {
    try {
      if (exactReadback(await control.readStatus(), claim))
        return confirmTerminal(control, claim, 'INCONCLUSIVE', null);
    } catch {
      // Reconciliation will check the original claim, report and permanent latches.
    }
    return result('INCONCLUSIVE_ACK_PENDING');
  }
  let digest;
  try {
    digest = await publish(claim, proof, privateKey);
  } catch {
    // A partial/ambiguous publication must inspect the exact existing artifact before settling.
    return result('REPORT_PUBLICATION_UNCONFIRMED');
  }
  return confirmTerminal(control, claim, 'REPORT_WRITTEN', digest, { discardReport });
}

/** Retains the existing claim and never invokes provider/native execution. */
export async function reconcileCohortOnce(status, control, inspectReport) {
  const claim = status?.disposition;
  if (
    !isCohortLiveClaim(claim) ||
    status.profile_id !== P.id ||
    status.pr !== claim.prNumber ||
    status.run !== 95 ||
    status.epoch_id !== P.epochId ||
    status.claim_label_present !== true
  )
    throw new Error('COHORT_LIVE_EXISTING_CLAIM_REQUIRED');
  const report = inspectReport(claim);
  if (status.state === 'REPORT_WRITTEN' || status.state === 'INCONCLUSIVE') {
    if (
      (status.state === 'REPORT_WRITTEN' && !report.passed) ||
      !terminalReadback(status, claim, status.state, report.digest)
    )
      throw new Error('COHORT_LIVE_TERMINAL_CONFLICT');
    return result(status.state, report.digest);
  }
  if (!['CLAIMED', 'AMBIGUOUS_TERMINAL_LATCH'].includes(status.state) || claim.state !== 'CLAIMED')
    throw new Error('COHORT_LIVE_EXISTING_CLAIM_REQUIRED');
  let state = report.passed ? 'REPORT_WRITTEN' : 'INCONCLUSIVE';
  if (status.terminal_label_present === true) {
    state = [state, 'INCONCLUSIVE'].find(
      (candidate) =>
        status.terminal_label_description ===
        agentMcpProfileTerminalLabelDescription(P, candidate, report.digest),
    );
    if (!state) throw new Error('COHORT_LIVE_TERMINAL_CONFLICT');
  }
  return confirmTerminal(control, claim, state, report.digest, { reconcileStale: true });
}

function controlFor(pr, gate) {
  const args = claimIdArgs(pr);
  return {
    readStatus: () => relationModelHarness(['epoch:agent-mcp-profile-status', ...args]),
    dispatchCheck: (claim) =>
      relationModelHarness([
        'epoch:cohort-responses-dispatch-check',
        '--run',
        '95',
        '--pr',
        String(pr),
        '--claim-id',
        claim.claimId,
      ]),
    claim: (key) =>
      relationModelHarness([
        'epoch:agent-mcp-profile-claim',
        ...args,
        '--bundle-sha256',
        gate.bundleSha256,
        '--reviewer-id',
        gate.reviewerId,
        '--runner-public-key',
        key,
      ]),
    acknowledge: (claim, state, digest) =>
      relationModelHarness([
        'epoch:agent-mcp-profile-result',
        ...args,
        '--claim-id',
        claim.claimId,
        '--state',
        state,
        ...(digest ? ['--report-sha256', digest] : []),
      ]),
  };
}

function readGate(view) {
  const epoch = view?.state;
  const review = epoch?.review_history?.at(-1);
  const candidateSha = gitRepositoryText(ROOT, ['rev-parse', 'HEAD']);
  const baseSha = gitRepositoryText(ROOT, ['rev-parse', 'origin/master']);
  if (
    epoch?.state !== 'REVIEW_PASSED' ||
    epoch.epoch_id !== P.epochId ||
    view.github_state !== 'OPEN' ||
    view.pr_is_draft !== false ||
    view.pr_head_sha !== candidateSha ||
    view.pr_base_ref_name !== 'master' ||
    view.pr_base_sha !== baseSha ||
    epoch.candidate_sha !== candidateSha ||
    epoch.base_sha !== baseSha ||
    review?.verdict !== 'PASS' ||
    review.candidate_sha !== candidateSha ||
    review.reviewed_base_sha !== baseSha ||
    epoch.review_pass_sha !== candidateSha ||
    !isDeepStrictEqual(epoch.advances_frontier_ids, [P.frontierId]) ||
    gitRepositoryText(ROOT, ['status', '--porcelain', '--untracked-files=all']) !== ''
  )
    throw new Error('COHORT_LIVE_EXACT_REVIEW_REQUIRED');
  const source = readCohortSource(ROOT, candidateSha);
  if (computeMcpBundleSha256(ROOT) !== source.bundleSha256)
    throw new Error('COHORT_LIVE_BUNDLE_MISMATCH');
  return {
    prNumber: view.number,
    reviewerId: review.reviewer_id,
    candidateSha,
    baseSha,
    ...source,
  };
}

async function liveMain(argv, signal) {
  if (
    process.env.HARNESS_MOCK_STATE !== undefined ||
    process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0'
  )
    throw new Error('COHORT_LIVE_CONTROL_FORBIDDEN');
  if (
    !['--execute-authorized', '--reconcile'].some((mode) =>
      isDeepStrictEqual(argv, ['--run', '95', mode]),
    )
  )
    throw new Error('COHORT_LIVE_ARGS_INVALID');
  const snapshot = relationModelHarness(['status', '--run', '95']);
  const pr = snapshot.run?.state?.active_epoch_pr;
  if (!Number.isSafeInteger(pr) || snapshot.epoch?.state?.epoch_id !== P.epochId)
    throw new Error('COHORT_LIVE_ACTIVE_EPOCH_REQUIRED');
  const target = join(ROOT, P.reportPath);
  if (argv[2] === '--reconcile') {
    const control = controlFor(pr);
    const status = control.readStatus();
    if (status.state === 'AMBIGUOUS' && !status.disposition)
      return relationModelHarness([
        'epoch:agent-mcp-profile-reconcile-ambiguous',
        ...claimIdArgs(pr),
      ]);
    if (
      status.state === 'INCONCLUSIVE' &&
      status.profile_id === P.id &&
      status.epoch_id === P.epochId &&
      status.pr === pr &&
      status.run === 95 &&
      status.claim_label_present === true &&
      status.terminal_label_present === true &&
      status.terminal_label_description ===
        agentMcpProfileTerminalLabelDescription(P, 'INCONCLUSIVE') &&
      status.disposition?.claimId === null &&
      status.disposition.ambiguousLatchReconciled === true &&
      status.disposition.claimIdentityRecovered === false &&
      status.disposition.retryAllowed === false &&
      status.disposition.failureDiagnostics?.reasonCode ===
        'COHORT_LIVE_AMBIGUOUS_LATCH_RECONCILED' &&
      !existsSync(target)
    )
      return result('INCONCLUSIVE');
    return reconcileCohortOnce(status, control, (claim) => {
      const report = validateCohortLiveReportFile(
        claim.state === 'INCONCLUSIVE'
          ? { ...claim, state: 'CLAIMED', reportWritten: false }
          : claim,
      );
      if (!report.passed && existsSync(target))
        throw new Error('COHORT_LIVE_RETAINED_REPORT_REQUIRES_INSPECTION');
      return { passed: report.passed, digest: report.reportSha256 ?? null };
    });
  }
  const gate = readGate(snapshot.epoch);
  if (existsSync(target)) throw new Error('COHORT_LIVE_REPORT_ALREADY_EXISTS');
  const apiKey = process.env.OPENAI_API_KEY;
  let runOwnedCohortNative;
  const preflight = async (signal) => {
    if (!apiKey) return { state: 'credential_missing' };
    const [{ createFullMcpCatalog }, nativeRuntime] = await Promise.all([
      import('../../apps/mcp/dist/catalog.js'),
      import('./cohort-responses-native-run.mjs'),
    ]);
    const descriptors = cohortProviderDescriptors(await createFullMcpCatalog());
    if (sha(JSON.stringify(descriptors)) !== gate.descriptorsSha256)
      throw new Error('COHORT_LIVE_RUNTIME_CATALOG_MISMATCH');
    runOwnedCohortNative = nativeRuntime.runOwnedCohortNative;
    return preflightCohortProvider({ apiKey, signal });
  };
  return executeCohortOnce({
    gate,
    signal,
    control: controlFor(pr, gate),
    preflight,
    execute: (_claim, signal, requireCurrentDispatch) =>
      runOwnedCohortNative({
        expectedDescriptorsSha256: gate.descriptorsSha256,
        signal,
        post: async (body, { signal }) => {
          await requireCurrentDispatch(signal);
          const response = await fetch(providerUrl, {
            method: 'POST',
            redirect: 'error',
            signal,
            body,
            headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          });
          if (response.url !== providerUrl || response.status !== 200 || response.redirected) {
            void response.body?.cancel().catch(() => {});
            throw new Error('COHORT_LIVE_PROVIDER_REJECTED');
          }
          return response;
        },
      }),
    publish: (claim, evidence, key) => {
      if (
        signal.aborted ||
        !isDeepStrictEqual(readGate(relationModelHarness(['status', '--run', '95']).epoch), gate)
      )
        throw new Error('COHORT_LIVE_POSTRUN_GATE_CHANGED');
      return writeCohortLiveReport(claim, evidence, key);
    },
    discardReport: discardOwnedCohortLiveReport,
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    console.log(JSON.stringify(await liveMain(process.argv.slice(2), controller.signal)));
  } catch {
    console.error('COHORT_LIVE_RUN_UNAVAILABLE');
    process.exitCode = 2;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
