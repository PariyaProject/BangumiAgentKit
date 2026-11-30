import { execFileSync } from 'node:child_process';
import { createPublicKey } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  agentMcpProfileArgumentsSha256,
  agentMcpProfileRegistrySha256,
  canonicalAgentMcpProfileJson as canonical,
} from '../lib/agent-mcp-profile-claims.mjs';
import {
  COHORT_ATTESTATION_PATH,
  COHORT_RESPONSES_PROFILE as P,
} from '../lib/cohort-responses-profile.mjs';
import { cohortBytesSha256 as sha } from '../lib/cohort-responses-http.mjs';
import { sanitizeGitRepositoryEnvironment } from '../lib/g26-mcp-bundle.mjs';
import { isValidP06CiRunEvidence } from '../lib/p06-ci-run-evidence.mjs';
import { readToolCatalogAtSourceRevision } from '../lib/source-revision-tool-catalog.mjs';
import {
  signCohortResponsesReceipt,
  verifyCohortResponsesReceipt,
} from './cohort-responses-receipt.mjs';

export const COHORT_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const maxReportBytes = 32 * 1024;
const commit = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/u.test(value);
const digest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const claimFields = [
  'schemaVersion',
  'claimId',
  'runNumber',
  'prNumber',
  'frontierId',
  'epochId',
  'profileId',
  'toolName',
  'argumentProfile',
  'expectedArgumentsSha256',
  'registrySha256',
  'sourceCandidateSha',
  'baseSha',
  'ciSha',
  'ciStatus',
  'ciRunId',
  'ciChecks',
  'reviewerId',
  'bundleSha256',
  'runnerReceiptPublicKey',
  'runnerReceiptPublicKeySha256',
  'claimedAt',
];

export function cohortProviderDescriptors(catalog) {
  return P.toolNames.map((name) => {
    const rows = catalog.filter((row) => row.name === name);
    const row = rows[0];
    if (
      rows.length !== 1 ||
      row.auth !== 'none' ||
      row.risk !== 'read' ||
      typeof row.description !== 'string' ||
      row.inputSchema?.type !== 'object'
    )
      throw new Error('COHORT_LIVE_CATALOG_INVALID');
    return {
      type: 'function',
      name: name.replace('.', '_'),
      description: row.description,
      parameters: row.inputSchema,
      strict: false,
    };
  });
}

export function readCohortSource(root, revision) {
  if (!commit(revision)) throw new Error('COHORT_LIVE_REVISION_INVALID');
  const source = readToolCatalogAtSourceRevision(root, revision);
  const attestation = JSON.parse(
    execFileSync('git', ['show', `${revision}:${COHORT_ATTESTATION_PATH}`], {
      cwd: root,
      env: sanitizeGitRepositoryEnvironment(),
      maxBuffer: 4096,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString('utf8'),
  );
  const { bundleSha256 } = attestation;
  if (
    !digest(bundleSha256) ||
    !isDeepStrictEqual(attestation, {
      schemaVersion: 1,
      kind: 'cohort-responses-live-bundle-v1',
      bundleSha256,
    })
  )
    throw new Error('COHORT_LIVE_BUNDLE_ATTESTATION_INVALID');
  return {
    bundleSha256,
    catalogSha256: sha(source.bytes),
    descriptorsSha256: sha(JSON.stringify(cohortProviderDescriptors(source.catalog))),
  };
}

function claimKey(claim) {
  const bytes = Buffer.from(claim.runnerReceiptPublicKey ?? '', 'base64');
  if (
    bytes.toString('base64') !== claim.runnerReceiptPublicKey ||
    sha(bytes) !== claim.runnerReceiptPublicKeySha256
  )
    throw new Error();
  const key = createPublicKey({ key: bytes, type: 'spki', format: 'der' });
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    !key.export({ type: 'spki', format: 'der' }).equals(bytes)
  )
    throw new Error();
  return key;
}

export function isCohortLiveClaim(claim) {
  try {
    claimKey(claim);
    return (
      claim.schemaVersion === 1 &&
      claim.runNumber === 95 &&
      Number.isSafeInteger(claim.prNumber) &&
      claim.prNumber > 0 &&
      ['CLAIMED', 'INCONCLUSIVE', 'REPORT_WRITTEN'].includes(claim.state) &&
      claim.reportWritten === (claim.state === 'REPORT_WRITTEN') &&
      claim.retryAllowed === false &&
      commit(claim.sourceCandidateSha) &&
      commit(claim.baseSha) &&
      digest(claim.bundleSha256) &&
      new RegExp(
        `^profile-run-95-pr-${claim.prNumber}-${claim.sourceCandidateSha.slice(0, 12)}-\\d+$`,
        'u',
      ).test(claim.claimId ?? '') &&
      Number.isFinite(Date.parse(claim.claimedAt)) &&
      claim.profileId === P.id &&
      claim.epochId === P.epochId &&
      claim.frontierId === P.frontierId &&
      claim.toolName === P.toolName &&
      claim.argumentProfile === P.argumentProfile &&
      claim.registrySha256 === agentMcpProfileRegistrySha256(P.id) &&
      claim.expectedArgumentsSha256 === agentMcpProfileArgumentsSha256(P) &&
      isDeepStrictEqual(
        claim.expectedArguments,
        P.calls.map((call) => call.arguments),
      ) &&
      claim.ciSha === claim.sourceCandidateSha &&
      claim.ciStatus === 'SUCCESS' &&
      isValidP06CiRunEvidence(claim) &&
      typeof claim.reviewerId === 'string' &&
      claim.reviewerId.trim().length > 0
    );
  } catch {
    return false;
  }
}

export function readCohortLiveBinding(claim, root = COHORT_ROOT) {
  if (!isCohortLiveClaim(claim)) throw new Error('COHORT_LIVE_CLAIM_INVALID');
  const source = readCohortSource(root, claim.sourceCandidateSha);
  if (source.bundleSha256 !== claim.bundleSha256) throw new Error('COHORT_LIVE_BUNDLE_MISMATCH');
  return {
    transport: 'openai',
    candidateSha: claim.sourceCandidateSha,
    baseSha: claim.baseSha,
    ...source,
    ciRunId: claim.ciRunId,
    claimSha256: cohortClaimDigest(claim),
  };
}

export const cohortClaimDigest = (claim) =>
  sha(canonical(Object.fromEntries(claimFields.map((key) => [key, claim[key]]))));

function loadReportBytes(target) {
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid() ||
      stat.size > maxReportBytes
    )
      throw new Error();
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== stat.size) throw new Error();
    return { bytes: bytes.subarray(0, offset), stat };
  } finally {
    closeSync(fd);
  }
}

export function readCohortReportPr(root = COHORT_ROOT) {
  const { bytes } = loadReportBytes(join(root, P.reportPath));
  const { prNumber } = JSON.parse(bytes.toString('utf8'));
  if (!Number.isSafeInteger(prNumber) || prNumber < 1)
    throw new Error('COHORT_LIVE_REPORT_INVALID');
  return prNumber;
}

export function validateCohortLiveReportFile(claim, root = COHORT_ROOT, reportPath = null) {
  try {
    if (!['CLAIMED', 'REPORT_WRITTEN'].includes(claim?.state)) throw new Error();
    const target = join(root, P.reportPath);
    if (reportPath && resolve(reportPath) !== resolve(target)) throw new Error();
    const { bytes } = loadReportBytes(target);
    const report = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const { receipt } = report;
    if (
      !isDeepStrictEqual(report, {
        kind: P.evidenceKind,
        profileId: P.id,
        prNumber: claim.prNumber,
        receipt,
      }) ||
      !verifyCohortResponsesReceipt(receipt, readCohortLiveBinding(claim, root), claimKey(claim))
    )
      throw new Error();
    return {
      passed: true,
      reportPath: P.reportPath,
      reportSha256: sha(bytes),
      report,
      runnerReceiptSha256: sha(canonical(receipt)),
    };
  } catch {
    return { passed: false, reason: 'COHORT_LIVE_REPORT_INVALID' };
  }
}

export function writeCohortLiveReport(claim, { proof, native }, privateKey, root = COHORT_ROOT) {
  if (claim.state !== 'CLAIMED') throw new Error('COHORT_LIVE_CLAIM_INVALID');
  const binding = readCohortLiveBinding(claim, root);
  const receipt = signCohortResponsesReceipt({ binding, proof, native }, privateKey);
  if (!verifyCohortResponsesReceipt(receipt, binding, claimKey(claim)))
    throw new Error('COHORT_LIVE_SIGNATURE_MISMATCH');
  const report = { kind: P.evidenceKind, profileId: P.id, prNumber: claim.prNumber, receipt };
  const bytes = JSON.stringify(report, null, 2) + '\n';
  writeFileSync(join(root, P.reportPath), bytes, { flag: 'wx', mode: 0o600 });
  return sha(bytes);
}

/** Remove only the publisher's exact file after the original claim lost terminal arbitration. */
export function discardOwnedCohortLiveReport(expectedSha256, root = COHORT_ROOT) {
  try {
    if (!digest(expectedSha256)) return false;
    const target = join(root, P.reportPath);
    const { bytes, stat } = loadReportBytes(target);
    if (sha(bytes) !== expectedSha256) return false;
    const current = lstatSync(target);
    if (
      !current.isFile() ||
      current.nlink !== 1 ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      current.size !== stat.size ||
      current.mtimeMs !== stat.mtimeMs ||
      current.ctimeMs !== stat.ctimeMs
    )
      return false;
    unlinkSync(target);
    return true;
  } catch {
    return false;
  }
}
