import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  agentMcpProfileTerminalLabelDescription,
  agentMcpProfileTerminalLabelName,
} from '../lib/agent-mcp-profile-claims.mjs';
import { LOCAL_DISCOVERY_PROFILE as P } from '../lib/local-discovery-profile.mjs';
import { gitRepositoryText } from '../lib/g26-mcp-bundle.mjs';
import {
  relationModelEnvironment,
  relationModelHarness,
} from '../lib/native-relation-model-gates.mjs';
import { readToolCatalogAtSourceRevision } from '../lib/source-revision-tool-catalog.mjs';
import {
  isLocalDiscoveryClaim,
  readLocalDiscoveryReportPr,
  validateLocalDiscoveryReportFile,
} from './local-discovery-report.mjs';
import { localDiscoveryDescriptorsSha256 } from '../lib/local-discovery-chat.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

const commit = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/u.test(value);
const repo = 'PariyaProject/BangumiAgentKit';

export function localDiscoveryAdmissionMatches(pr, status, snapshot, report) {
  const claim = status?.disposition;
  const epoch = snapshot?.epoch?.state;
  const view = snapshot?.epoch;
  const run = snapshot?.run?.state;
  if (
    !isLocalDiscoveryClaim(claim) ||
    claim.state !== 'REPORT_WRITTEN' ||
    claim.prNumber !== pr ||
    claim.reportPath !== P.reportPath ||
    !report.passed ||
    claim.reportSha256 !== report.reportSha256 ||
    claim.runnerReceiptSha256 !== report.runnerReceiptSha256 ||
    status.state !== 'REPORT_WRITTEN' ||
    status.profile_id !== P.id ||
    status.run !== 95 ||
    status.pr !== pr ||
    status.epoch_id !== P.epochId ||
    status.claim_label_present !== true ||
    status.terminal_label_present !== true ||
    claim.terminalLabel !== agentMcpProfileTerminalLabelName(P) ||
    claim.terminalLabelDescription !== status.terminal_label_description ||
    status.terminal_label_description !==
      agentMcpProfileTerminalLabelDescription(P, 'REPORT_WRITTEN', report.reportSha256)
  )
    return false;
  const active =
    run?.state === 'EPOCH_ACTIVE' &&
    run.active_epoch_pr === pr &&
    view?.github_state === 'OPEN' &&
    view.pr_base_sha === claim.baseSha;
  const merged = view?.github_state === 'MERGED' && epoch?.state === 'MERGED';
  return (
    snapshot.run?.number === 95 &&
    status.issue_state === run?.state &&
    view?.number === pr &&
    (active || merged) &&
    epoch?.epoch_id === P.epochId &&
    epoch.pr_number === pr &&
    epoch.base_sha === claim.baseSha &&
    epoch.base_branch === 'master' &&
    isDeepStrictEqual(epoch.advances_frontier_ids, [P.frontierId]) &&
    view.pr_is_draft === false &&
    view.pr_head_ref_name === epoch.branch &&
    view.pr_base_ref_name === 'master' &&
    isDeepStrictEqual(epoch.adversarial_preflight?.agent_mcp_profile_dispositions?.[P.id], claim) &&
    epoch.review_history?.some(
      (review) =>
        review.verdict === 'PASS' &&
        review.candidate_sha === claim.sourceCandidateSha &&
        review.reviewed_base_sha === claim.baseSha &&
        review.reviewer_id === claim.reviewerId,
    )
  );
}

export function localDiscoveryExactCiMatches(claim, run, jobs) {
  return (
    isLocalDiscoveryClaim(claim) &&
    String(run?.id) === claim.ciRunId &&
    run.head_sha === claim.sourceCandidateSha &&
    run.event === 'pull_request' &&
    run.status === 'completed' &&
    run.conclusion === 'success' &&
    Array.isArray(jobs?.jobs) &&
    jobs.jobs.length === jobs.total_count &&
    jobs.jobs.length <= 100 &&
    claim.ciChecks.every(({ name }) => {
      const matches = jobs.jobs.filter((job) => job?.name === name);
      return (
        matches.length === 1 &&
        matches[0].status === 'completed' &&
        matches[0].conclusion === 'success'
      );
    })
  );
}

function ghApi(path) {
  return JSON.parse(
    execFileSync('gh', ['api', path], {
      cwd: ROOT,
      env: relationModelEnvironment(process.env, true),
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 30000,
      maxBuffer: 4 * 1024 * 1024,
    }),
  );
}

function admit() {
  if (process.env.HARNESS_MOCK_STATE !== undefined || !existsSync(join(ROOT, P.reportPath)))
    return {};
  const pr = readLocalDiscoveryReportPr(ROOT);
  const args = ['--run', '95', '--pr', String(pr)];
  const status = relationModelHarness([
    'epoch:agent-mcp-profile-status',
    ...args,
    '--profile-id',
    P.id,
  ]);
  if (status.state !== 'REPORT_WRITTEN') return {};
  const snapshot = relationModelHarness(['status', ...args]);
  const claim = status.disposition;
  const report = validateLocalDiscoveryReportFile(claim, ROOT);
  if (!localDiscoveryAdmissionMatches(pr, status, snapshot, report)) return {};
  const merged = snapshot.epoch.github_state === 'MERGED';
  const cut = merged ? snapshot.epoch.state.candidate_sha : snapshot.epoch.pr_head_sha;
  const head = gitRepositoryText(ROOT, ['rev-parse', 'HEAD']);
  if (!commit(cut) || !commit(head)) return {};
  for (const pair of [
    [claim.sourceCandidateSha, cut],
    [cut, head],
  ])
    gitRepositoryText(ROOT, ['merge-base', '--is-ancestor', ...pair]);
  const diff = gitRepositoryText(ROOT, ['diff', '--name-only', claim.sourceCandidateSha, cut]);
  const allowed = new Set([
    P.reportPath,
    'docs/BANGUMI_TOOL_ACCEPTANCE_TASKS.md',
    'docs/product/frontier-ledger.json',
  ]);
  const paths = diff.split('\n').filter(Boolean);
  if (paths.some((path) => !allowed.has(path)) || (merged && !paths.includes(P.reportPath)))
    return {};
  const current = readToolCatalogAtSourceRevision(ROOT, head);
  const source = readToolCatalogAtSourceRevision(ROOT, claim.sourceCandidateSha);
  const scoped = (catalog) =>
    P.toolNames.map((name) => catalog.find((entry) => entry.name === name));
  const currentTools = scoped(current.catalog);
  if (
    currentTools.some((entry) => entry?.auth !== 'none' || entry.risk !== 'read') ||
    localDiscoveryDescriptorsSha256(currentTools) !==
      localDiscoveryDescriptorsSha256(scoped(source.catalog))
  )
    return {};
  const apiPath = `repos/${repo}/actions/runs/${claim.ciRunId}`;
  if (!localDiscoveryExactCiMatches(claim, ghApi(apiPath), ghApi(apiPath + '/jobs?per_page=100')))
    return {};
  return Object.fromEntries(P.toolNames.map((name) => [name, [P.reportPath]]));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    console.log(JSON.stringify(admit()));
  } catch {
    console.log('{}');
  }
}
