import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setImmediate as yieldToSignals } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  agentMcpProfileTerminalLabelDescription,
  agentMcpProfileTerminalLabelName,
} from '../lib/agent-mcp-profile-claims.mjs';
import { computeMcpBundleSha256, gitRepositoryText } from '../lib/g26-mcp-bundle.mjs';
import { LOCAL_DISCOVERY_PROFILE as P } from '../lib/local-discovery-profile.mjs';
import { localDiscoveryDiagnostic } from '../lib/local-discovery-diagnostics.mjs';
import { relationModelHarness } from '../lib/native-relation-model-gates.mjs';
import {
  createLocalDiscoveryReport,
  discardUnacceptedLocalDiscoveryReport,
  isLocalDiscoveryClaim,
  localDiscoveryClaimDigest,
  publishLocalDiscoveryReport,
  readLocalDiscoverySource,
  validateLocalDiscoveryReportFile,
} from './local-discovery-report.mjs';
import { openLocalDiscoveryOllama } from './local-discovery-ollama.mjs';
import { runConfinedDiscovery } from './local-discovery-worker.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const target = join(ROOT, P.reportPath);
const argsFor = (pr) => ['--run', '95', '--pr', String(pr), '--profile-id', P.id];
const state = (name, reportSha256 = null) => ({
  state: name,
  profileId: P.id,
  reportSha256,
  retryAllowed: false,
});
const statusMatches = (status, pr) =>
  status.run === 95 &&
  status.pr === pr &&
  status.epoch_id === P.epochId &&
  status.profile_id === P.id &&
  status.issue_state === 'EPOCH_ACTIVE';

export function localDiscoveryTerminalMatches(status, claim, result, digest) {
  return (
    statusMatches(status, claim.prNumber) &&
    status.state === result &&
    status.claim_label_present === true &&
    status.terminal_label_present === true &&
    isLocalDiscoveryClaim(status.disposition) &&
    status.disposition.state === result &&
    localDiscoveryClaimDigest(status.disposition) === localDiscoveryClaimDigest(claim) &&
    status.terminal_label_description ===
      agentMcpProfileTerminalLabelDescription(P, result, digest) &&
    status.disposition.terminalLabel === agentMcpProfileTerminalLabelName(P) &&
    status.disposition.terminalLabelDescription === status.terminal_label_description &&
    (result !== 'REPORT_WRITTEN' || status.disposition.reportPath === P.reportPath) &&
    (status.disposition.reportSha256 ?? status.disposition.unacceptedReportSha256 ?? null) ===
      digest
  );
}

function controlFor(pr, gate) {
  const args = argsFor(pr);
  return {
    status: () => relationModelHarness(['epoch:agent-mcp-profile-status', ...args]),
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
    check: (claim) =>
      relationModelHarness([
        'epoch:local-discovery-dispatch-check',
        '--run',
        '95',
        '--pr',
        String(pr),
        '--claim-id',
        claim.claimId,
      ]),
    ack: (claim, result, digest, attempted, reasonCode) =>
      relationModelHarness([
        'epoch:agent-mcp-profile-result',
        ...args,
        '--claim-id',
        claim.claimId,
        '--state',
        result,
        ...(digest ? ['--report-sha256', digest] : []),
        ...(result === 'INCONCLUSIVE'
          ? [
              '--diagnostics-json',
              JSON.stringify({
                schemaVersion: 1,
                reasonCode,
                checks:
                  attempted === null
                    ? { invocationStateUnknown: true }
                    : { invocationAttempted: attempted },
                counters: {},
              }),
            ]
          : []),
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
    throw new Error('LOCAL_DISCOVERY_EXACT_REVIEW_REQUIRED');
  const source = readLocalDiscoverySource(ROOT, candidateSha);
  if (computeMcpBundleSha256(ROOT) !== source.bundleSha256)
    throw new Error('LOCAL_DISCOVERY_BUNDLE_MISMATCH');
  return {
    prNumber: view.number,
    candidateSha,
    baseSha,
    reviewerId: review.reviewer_id,
    ...source,
  };
}

function acknowledge(
  control,
  claim,
  result,
  digest,
  attempted,
  reasonCode = 'LOCAL_DISCOVERY_EXECUTION_INCOMPLETE',
) {
  let stale = false;
  try {
    control.ack(claim, result, digest, attempted, reasonCode);
  } catch (error) {
    stale = error?.controlCode === 'AGENT_MCP_PROFILE_CLAIM_STALE';
  }
  try {
    const latest = control.status();
    if (localDiscoveryTerminalMatches(latest, claim, result, digest)) {
      if (
        result === 'INCONCLUSIVE' &&
        digest &&
        !discardUnacceptedLocalDiscoveryReport(ROOT, digest)
      )
        return state('INCONCLUSIVE_REPORT_CLEANUP_PENDING', digest);
      return state(result, digest);
    }
    if (
      stale &&
      result === 'REPORT_WRITTEN' &&
      latest.state === 'CLAIMED' &&
      isDeepStrictEqual(latest.disposition, claim)
    )
      return acknowledge(
        control,
        claim,
        'INCONCLUSIVE',
        digest,
        attempted,
        'LOCAL_DISCOVERY_DISPATCH_STALE',
      );
  } catch {
    // The durable claim and any canonical signed file remain available to reconciliation.
  }
  return state(`${result}_ACK_PENDING`, digest);
}

export async function executeLocalDiscoveryOnce({
  gate,
  control,
  preflight,
  execute,
  publish,
  signal,
}) {
  const status = control.status();
  if (
    !statusMatches(status, gate.prNumber) ||
    status.state !== 'UNCLAIMED' ||
    status.review_gate?.eligible !== true ||
    status.claim_label_present !== false ||
    status.terminal_label_present !== false
  )
    throw new Error('LOCAL_DISCOVERY_UNSPENT_GATE_REQUIRED');
  const endpoint = await preflight(signal);
  let claim,
    attempted = false,
    evidence,
    stopped = false;
  const closeEndpoint = async () => {
    if (stopped) return;
    if (!(await endpoint.stop())) throw new Error('LOCAL_DISCOVERY_CLEANUP_UNCONFIRMED');
    stopped = true;
  };
  try {
    await yieldToSignals();
    if (signal.aborted) return state('CANCELLED_BEFORE_CLAIM');
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    let receipt;
    try {
      receipt = control.claim(key);
    } catch {
      return state('CLAIM_READBACK_PENDING');
    }
    let latest;
    try {
      latest = control.status();
    } catch {
      return state('CLAIM_READBACK_PENDING');
    }
    const owned = latest.disposition;
    if (
      !statusMatches(latest, gate.prNumber) ||
      latest.state !== 'CLAIMED' ||
      latest.claim_label_present !== true ||
      latest.terminal_label_present !== false ||
      !isLocalDiscoveryClaim(owned) ||
      owned.state !== 'CLAIMED' ||
      receipt?.state !== 'AGENT_MCP_PROFILE_CLAIMED' ||
      receipt.claimId !== owned.claimId ||
      owned.runnerReceiptPublicKey !== key ||
      owned.sourceCandidateSha !== gate.candidateSha ||
      owned.baseSha !== gate.baseSha ||
      owned.bundleSha256 !== gate.bundleSha256 ||
      owned.reviewerId !== gate.reviewerId
    )
      return state('CLAIM_READBACK_PENDING');
    claim = owned;
    const check = async (deadline) => {
      await yieldToSignals();
      if (deadline.aborted || signal.aborted) throw new Error('LOCAL_DISCOVERY_CANCELLED');
      const current = control.check(claim);
      if (
        current.state !== 'LOCAL_DISCOVERY_DISPATCH_CURRENT' ||
        current.claimSha256 !== localDiscoveryClaimDigest(claim)
      )
        throw new Error('LOCAL_DISCOVERY_DISPATCH_STALE');
      await yieldToSignals();
      if (deadline.aborted || signal.aborted) throw new Error('LOCAL_DISCOVERY_CANCELLED');
    };
    try {
      evidence = await execute(async (body, deadline) => {
        await check(deadline);
        attempted = true;
        return endpoint.post(body, deadline);
      });
      await closeEndpoint();
      await check(signal);
      const digest = await publish(claim, evidence, privateKey, signal);
      return acknowledge(control, claim, 'REPORT_WRITTEN', digest, attempted);
    } catch (error) {
      await closeEndpoint();
      return acknowledge(
        control,
        claim,
        'INCONCLUSIVE',
        null,
        attempted,
        localDiscoveryDiagnostic(error),
      );
    }
  } finally {
    await closeEndpoint();
  }
}

function reconcile(pr) {
  const control = controlFor(pr);
  const status = control.status();
  if (!statusMatches(status, pr)) throw new Error('LOCAL_DISCOVERY_ACTIVE_EPOCH_REQUIRED');
  const claim = status.disposition;
  if (
    !claim &&
    ['AMBIGUOUS', 'AMBIGUOUS_TERMINAL_LATCH'].includes(status.state) &&
    status.claim_label_present &&
    !existsSync(target)
  ) {
    relationModelHarness(['epoch:agent-mcp-profile-reconcile-ambiguous', ...argsFor(pr)]);
    return reconcileTerminalAmbiguity(control.status(), pr);
  }
  if (claim?.claimId === null) return reconcileTerminalAmbiguity(status, pr);
  if (!isLocalDiscoveryClaim(claim)) throw new Error('LOCAL_DISCOVERY_NO_RECOVERABLE_CLAIM');
  const observed = validateLocalDiscoveryReportFile(
    claim.state === 'INCONCLUSIVE' ? { ...claim, state: 'CLAIMED', reportWritten: false } : claim,
    ROOT,
  );
  if (!observed.passed && existsSync(target))
    throw new Error('LOCAL_DISCOVERY_REPORT_RETAINED_FOR_INSPECTION');
  const digest = observed.reportSha256 ?? null;
  if (['REPORT_WRITTEN', 'INCONCLUSIVE'].includes(claim.state)) {
    // A previous reconciliation may already have discarded the exact unaccepted file.
    const terminalDigest =
      digest ?? (claim.state === 'INCONCLUSIVE' ? (claim.unacceptedReportSha256 ?? null) : null);
    if (!localDiscoveryTerminalMatches(status, claim, claim.state, terminalDigest))
      throw new Error('LOCAL_DISCOVERY_TERMINAL_READBACK_MISMATCH');
    if (
      claim.state === 'INCONCLUSIVE' &&
      digest &&
      !discardUnacceptedLocalDiscoveryReport(ROOT, digest)
    )
      return state('INCONCLUSIVE_REPORT_CLEANUP_PENDING', digest);
    return state(claim.state, terminalDigest);
  }
  if (
    !['CLAIMED', 'AMBIGUOUS_TERMINAL_LATCH'].includes(status.state) ||
    !status.claim_label_present
  )
    throw new Error('LOCAL_DISCOVERY_NO_RECOVERABLE_CLAIM');
  const inconclusiveLatch =
    digest &&
    status.terminal_label_description ===
      agentMcpProfileTerminalLabelDescription(P, 'INCONCLUSIVE', digest);
  return acknowledge(
    control,
    claim,
    digest && !inconclusiveLatch ? 'REPORT_WRITTEN' : 'INCONCLUSIVE',
    digest,
    null,
  );
}

function reconcileTerminalAmbiguity(status, pr) {
  if (
    !statusMatches(status, pr) ||
    status.state !== 'INCONCLUSIVE' ||
    !status.claim_label_present ||
    !status.terminal_label_present ||
    status.disposition?.claimId !== null ||
    status.disposition.ambiguousLatchReconciled !== true ||
    status.disposition.claimIdentityRecovered !== false ||
    status.disposition.retryAllowed !== false ||
    status.disposition.failureDiagnostics?.reasonCode !==
      'LOCAL_DISCOVERY_AMBIGUOUS_LATCH_RECONCILED' ||
    existsSync(target) ||
    status.terminal_label_description !== agentMcpProfileTerminalLabelDescription(P, 'INCONCLUSIVE')
  )
    throw new Error('LOCAL_DISCOVERY_TERMINAL_READBACK_MISMATCH');
  return state('INCONCLUSIVE');
}

async function main(argv, signal) {
  if (
    process.env.HARNESS_MOCK_STATE !== undefined ||
    process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' ||
    !['--execute-authorized', '--reconcile'].some((mode) =>
      isDeepStrictEqual(argv, ['--run', '95', mode]),
    )
  )
    throw new Error('LOCAL_DISCOVERY_CONTROL_FORBIDDEN');
  const snapshot = relationModelHarness(['status', '--run', '95']);
  const pr = snapshot.run?.state?.active_epoch_pr;
  if (!Number.isSafeInteger(pr) || snapshot.epoch?.state?.epoch_id !== P.epochId)
    throw new Error('LOCAL_DISCOVERY_ACTIVE_EPOCH_REQUIRED');
  const gitDirectory = gitRepositoryText(ROOT, ['rev-parse', '--absolute-git-dir']);
  const lock = join(gitDirectory, 'run95-local-discovery-v1.lock');
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch {
    throw new Error('LOCAL_DISCOVERY_LOCAL_LEASE_UNAVAILABLE');
  }
  try {
    if (argv[2] === '--reconcile') return reconcile(pr);
    if (existsSync(target)) throw new Error('LOCAL_DISCOVERY_REPORT_ALREADY_EXISTS');
    const gate = readGate(snapshot.epoch);
    return await executeLocalDiscoveryOnce({
      gate,
      control: controlFor(pr, gate),
      preflight: openLocalDiscoveryOllama,
      signal,
      execute: (post) =>
        runConfinedDiscovery({ post, signal, descriptorsSha256: gate.descriptorsSha256 }),
      publish: (claim, evidence, key) => {
        if (signal.aborted) throw new Error('LOCAL_DISCOVERY_CANCELLED');
        const directory = mkdtempSync(join(gitDirectory, 'local-discovery-report-'));
        try {
          const report = createLocalDiscoveryReport(ROOT, claim, evidence, key);
          return publishLocalDiscoveryReport(ROOT, directory, report);
        } finally {
          rmSync(directory, { recursive: true });
        }
      },
    });
  } finally {
    rmdirSync(lock);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2), stop.signal)));
  } catch (error) {
    const diagnostic = error?.controlCode ?? error?.message;
    console.error(
      /^LOCAL_DISCOVERY_[A-Z0-9_]+$/u.test(diagnostic) ? diagnostic : 'LOCAL_DISCOVERY_UNAVAILABLE',
    );
    process.exitCode = 2;
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}
