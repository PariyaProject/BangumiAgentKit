import {
  agentMcpProfileArgumentsSha256,
  agentMcpProfileRegistrySha256,
  agentMcpProfileTerminalLabelDescription,
  agentMcpProfileTerminalLabelName,
} from '../../scripts/lib/agent-mcp-profile-claims.mjs';
import { COHORT_RESPONSES_PROFILE as P } from '../../scripts/lib/cohort-responses-profile.mjs';
import { cohortBytesSha256 as sha } from '../../scripts/lib/cohort-responses-http.mjs';
import { P06_REQUIRED_CI_CHECKS } from '../../scripts/lib/p06-ci-run-evidence.mjs';
import { cohortClaimDigest } from '../../scripts/acceptance/cohort-responses-live-report.mjs';

export function cohortClaimFixture(gate = {}) {
  gate = {
    prNumber: 42,
    candidateSha: 'a'.repeat(40),
    baseSha: 'b'.repeat(40),
    bundleSha256: sha('synthetic bundle'),
    reviewerId: '/root/synthetic_review',
    ...gate,
  };
  const { prNumber, candidateSha, baseSha, bundleSha256, reviewerId } = gate;
  const ciRunId = '12345';
  const ciChecks = P06_REQUIRED_CI_CHECKS.map((name) => ({
    name,
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
  }));
  const summary = {
    run: 95,
    pr: prNumber,
    profile_id: P.id,
    epoch_id: P.epochId,
    issue_state: 'EPOCH_ACTIVE',
    review_gate: { eligible: true },
    state: 'UNCLAIMED',
    claim_label_present: false,
    terminal_label_present: false,
    disposition: null,
  };
  const events = [];
  const control = {
    readStatus() {
      events.push('read');
      return structuredClone(summary);
    },
    dispatchCheck(claim) {
      events.push('dispatch-check');
      return { state: 'COHORT_LIVE_DISPATCH_CURRENT', claimSha256: cohortClaimDigest(claim) };
    },
    claim(publicKey) {
      events.push('claim');
      const claimId = `profile-run-95-pr-${prNumber}-${candidateSha.slice(0, 12)}-123456`;
      summary.state = 'CLAIMED';
      summary.claim_label_present = true;
      summary.disposition = {
        schemaVersion: 1,
        claimId,
        state: 'CLAIMED',
        runNumber: 95,
        prNumber,
        profileId: P.id,
        epochId: P.epochId,
        frontierId: P.frontierId,
        toolName: P.toolName,
        argumentProfile: P.argumentProfile,
        expectedArguments: P.calls.map((call) => call.arguments),
        expectedArgumentsSha256: agentMcpProfileArgumentsSha256(P),
        registrySha256: agentMcpProfileRegistrySha256(P.id),
        sourceCandidateSha: candidateSha,
        baseSha,
        bundleSha256,
        reviewerId,
        ciSha: candidateSha,
        ciStatus: 'SUCCESS',
        ciRunId,
        ciChecks,
        runnerReceiptPublicKey: publicKey,
        runnerReceiptPublicKeySha256: sha(Buffer.from(publicKey, 'base64')),
        claimedAt: '2026-11-30T00:00:00Z',
        retryAllowed: false,
        reportWritten: false,
      };
      return {
        state: 'AGENT_MCP_PROFILE_CLAIMED',
        claimId,
        run: 95,
        pr: prNumber,
        profileId: P.id,
        candidateSha,
        baseSha,
        bundleSha256,
        reviewerId,
        ciRunId,
        ciChecks,
        retryAllowed: false,
      };
    },
    acknowledge(claim, state, digest) {
      events.push('ack:' + state);
      const terminalLabelDescription = agentMcpProfileTerminalLabelDescription(P, state, digest);
      if (
        summary.terminal_label_present &&
        summary.terminal_label_description !== terminalLabelDescription
      )
        throw new Error('conflicting permanent terminal');
      summary.state = state;
      summary.terminal_label_present = true;
      summary.terminal_label_description = terminalLabelDescription;
      summary.disposition = {
        ...claim,
        state,
        reportWritten: state === 'REPORT_WRITTEN',
        terminalLabelDescription,
        terminalLabel: agentMcpProfileTerminalLabelName(P),
        ...(state === 'REPORT_WRITTEN'
          ? { reportSha256: digest, reportPath: P.reportPath }
          : digest
            ? { unacceptedReportSha256: digest }
            : {}),
      };
    },
  };
  return { gate, events, control, summary };
}
