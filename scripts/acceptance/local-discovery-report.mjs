import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  agentMcpProfileArgumentsSha256,
  agentMcpProfileRegistrySha256,
  canonicalAgentMcpProfileJson as canonical,
} from '../lib/agent-mcp-profile-claims.mjs';
import { sanitizeGitRepositoryEnvironment } from '../lib/g26-mcp-bundle.mjs';
import { localDiscoveryDescriptorsSha256 } from '../lib/local-discovery-chat.mjs';
import {
  LOCAL_DISCOVERY_ATTESTATION,
  LOCAL_DISCOVERY_PROFILE as P,
  OLLAMA_EXECUTABLE_SHA256,
  OLLAMA_MANIFEST_SHA256,
  OLLAMA_VERSION,
} from '../lib/local-discovery-profile.mjs';
import { isValidP06CiRunEvidence } from '../lib/p06-ci-run-evidence.mjs';
import { readToolCatalogAtSourceRevision } from '../lib/source-revision-tool-catalog.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const digest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const commit = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/u.test(value);
const within = (value, max) => Number.isSafeInteger(value) && value > 0 && value <= max;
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
const runtime = Object.freeze({
  ollamaVersion: OLLAMA_VERSION,
  ollamaExecutableSha256: OLLAMA_EXECUTABLE_SHA256,
  ollamaManifestSha256: OLLAMA_MANIFEST_SHA256,
});

export function readLocalDiscoverySource(root, revision) {
  if (!commit(revision)) throw new Error('LOCAL_DISCOVERY_REVISION_INVALID');
  const source = readToolCatalogAtSourceRevision(root, revision);
  const attestation = JSON.parse(
    execFileSync('git', ['show', `${revision}:${LOCAL_DISCOVERY_ATTESTATION}`], {
      cwd: root,
      env: sanitizeGitRepositoryEnvironment(),
      maxBuffer: 4096,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString('utf8'),
  );
  const descriptors = P.toolNames.map((name) => {
    const rows = source.catalog.filter((row) => row.name === name);
    const row = rows[0];
    if (
      rows.length !== 1 ||
      row.auth !== 'none' ||
      row.risk !== 'read' ||
      typeof row.description !== 'string' ||
      row.inputSchema?.type !== 'object'
    )
      throw new Error('LOCAL_DISCOVERY_CATALOG_INVALID');
    return row;
  });
  const { bundleSha256 } = attestation;
  const descriptorsSha256 = localDiscoveryDescriptorsSha256(descriptors);
  if (
    !digest(bundleSha256) ||
    !isDeepStrictEqual(attestation, {
      schemaVersion: 1,
      kind: 'local-discovery-runtime-attestation-v1',
      bundleSha256,
      descriptorsSha256,
      ollamaExecutableSha256: runtime.ollamaExecutableSha256,
      ollamaManifestSha256: runtime.ollamaManifestSha256,
    })
  )
    throw new Error('LOCAL_DISCOVERY_ATTESTATION_INVALID');
  return { bundleSha256, descriptorsSha256, catalogSha256: sha(source.bytes) };
}

function publicKey(claim) {
  const bytes = Buffer.from(claim.runnerReceiptPublicKey ?? '', 'base64');
  if (
    bytes.length !== 44 ||
    bytes.toString('base64') !== claim.runnerReceiptPublicKey ||
    sha(bytes) !== claim.runnerReceiptPublicKeySha256
  )
    throw new Error('LOCAL_DISCOVERY_KEY_INVALID');
  const key = createPublicKey({ key: bytes, type: 'spki', format: 'der' });
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    !key.export({ type: 'spki', format: 'der' }).equals(bytes)
  )
    throw new Error('LOCAL_DISCOVERY_KEY_INVALID');
  return key;
}

export function isLocalDiscoveryClaim(claim) {
  try {
    publicKey(claim);
    return (
      claim.schemaVersion === 1 &&
      claim.runNumber === 95 &&
      within(claim.prNumber, Number.MAX_SAFE_INTEGER) &&
      ['CLAIMED', 'INCONCLUSIVE', 'REPORT_WRITTEN'].includes(claim.state) &&
      claim.reportWritten === (claim.state === 'REPORT_WRITTEN') &&
      claim.retryAllowed === false &&
      commit(claim.sourceCandidateSha) &&
      commit(claim.baseSha) &&
      digest(claim.bundleSha256) &&
      new RegExp(
        `^profile-run-95-pr-${claim.prNumber}-${claim.sourceCandidateSha.slice(0, 12)}-\\d+$`,
        'u',
      ).test(claim.claimId) &&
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
      Boolean(claim.reviewerId.trim())
    );
  } catch {
    return false;
  }
}

export const localDiscoveryClaimDigest = (claim) =>
  sha(canonical(Object.fromEntries(claimFields.map((key) => [key, claim[key]]))));

export function localDiscoveryBinding(root, claim) {
  if (!isLocalDiscoveryClaim(claim)) throw new Error('LOCAL_DISCOVERY_CLAIM_INVALID');
  const source = readLocalDiscoverySource(root, claim.sourceCandidateSha);
  if (source.bundleSha256 !== claim.bundleSha256)
    throw new Error('LOCAL_DISCOVERY_BUNDLE_MISMATCH');
  return {
    transport: P.networkMode,
    ...runtime,
    ...source,
    candidateSha: claim.sourceCandidateSha,
    baseSha: claim.baseSha,
    ciRunId: claim.ciRunId,
    claimSha256: localDiscoveryClaimDigest(claim),
  };
}

function verifiedObservations(proof, native, binding) {
  const height = proof?.facts?.png?.height;
  const png = { width: 720, height };
  const facts = {
    rows: [
      { id: 9628002, votes: 8, rate: 0.7 },
      { id: 9628001, votes: 120, rate: 0.8 },
    ],
    coverage: { state: 'partial', scanned: 4, matched: 2, unresolved: 1, excluded: 1 },
    png,
  };
  const exchanges = proof?.exchanges;
  return (
    within(height, 4096) &&
    Array.isArray(exchanges) &&
    exchanges.length === 3 &&
    Object.keys(exchanges).join(',') === '0,1,2' &&
    exchanges.every(
      ({ requestSha256, responseSha256, evaluatedTokens }, index) =>
        digest(requestSha256) &&
        digest(responseSha256) &&
        within(evaluatedTokens, 512) &&
        isDeepStrictEqual(exchanges[index], { requestSha256, responseSha256, evaluatedTokens }),
    ) &&
    new Set(
      exchanges.flatMap(({ requestSha256, responseSha256 }) => [requestSha256, responseSha256]),
    ).size === 6 &&
    digest(proof.artifactIdSha256) &&
    isDeepStrictEqual(proof, {
      facts,
      exchanges,
      descriptorsSha256: binding.descriptorsSha256,
      artifactIdSha256: proof.artifactIdSha256,
      answerSha256: sha(canonical(facts)),
    }) &&
    digest(native?.png?.sha256) &&
    within(native.png.bytes, 5_000_000) &&
    isDeepStrictEqual(native, {
      attempts: 2,
      reads: 2,
      rendered: 1,
      denied: 0,
      png: { ...png, sha256: native.png.sha256, bytes: native.png.bytes, decoded: true },
    })
  );
}

function payloadFor(binding, proof, native) {
  return {
    kind: 'local-discovery-receipt/v1',
    model: P.model,
    reasoningEffort: P.reasoningEffort,
    binding,
    proof,
    native,
  };
}

export function createLocalDiscoveryReport(root, claim, { proof, native }, privateKey) {
  if (claim.state !== 'CLAIMED') throw new Error('LOCAL_DISCOVERY_CLAIM_INVALID');
  const binding = localDiscoveryBinding(root, claim);
  if (!verifiedObservations(proof, native, binding))
    throw new Error('LOCAL_DISCOVERY_OBSERVATION_INVALID');
  const payload = payloadFor(binding, proof, native);
  const sig = sign(null, Buffer.from(canonical(payload)), privateKey);
  if (!verify(null, Buffer.from(canonical(payload)), publicKey(claim), sig))
    throw new Error('LOCAL_DISCOVERY_SIGNATURE_INVALID');
  return {
    kind: P.evidenceKind,
    profileId: P.id,
    prNumber: claim.prNumber,
    receipt: { payload, signature: sig.toString('base64') },
  };
}

function readBytes(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid() ||
      !within(stat.size, 32 * 1024)
    )
      throw new Error('LOCAL_DISCOVERY_REPORT_INVALID');
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) break;
      offset += count;
    }
    if (offset !== stat.size) throw new Error('LOCAL_DISCOVERY_REPORT_INVALID');
    return { bytes: bytes.subarray(0, offset), stat };
  } finally {
    closeSync(fd);
  }
}

export function readLocalDiscoveryReportPr(root) {
  const { prNumber } = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(readBytes(join(root, P.reportPath)).bytes),
  );
  if (!within(prNumber, Number.MAX_SAFE_INTEGER)) throw new Error('LOCAL_DISCOVERY_REPORT_INVALID');
  return prNumber;
}

export function validateLocalDiscoveryReportFile(claim, root, reportPath = null) {
  try {
    if (!['CLAIMED', 'REPORT_WRITTEN'].includes(claim?.state)) throw new Error();
    const target = join(root, P.reportPath);
    if (reportPath && resolve(reportPath) !== resolve(target)) throw new Error();
    const { bytes } = readBytes(target);
    const report = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const { payload, signature } = report.receipt;
    const sig = Buffer.from(signature, 'base64');
    const binding = localDiscoveryBinding(root, claim);
    if (
      !isDeepStrictEqual(report, {
        kind: P.evidenceKind,
        profileId: P.id,
        prNumber: claim.prNumber,
        receipt: { payload, signature },
      }) ||
      !isDeepStrictEqual(payload, payloadFor(binding, payload.proof, payload.native)) ||
      !verifiedObservations(payload.proof, payload.native, binding) ||
      sig.length !== 64 ||
      sig.toString('base64') !== signature ||
      !verify(null, Buffer.from(canonical(payload)), publicKey(claim), sig)
    )
      throw new Error();
    return {
      passed: true,
      reportPath: P.reportPath,
      reportSha256: sha(bytes),
      runnerReceiptSha256: sha(canonical(report.receipt)),
    };
  } catch {
    return { passed: false, reason: 'LOCAL_DISCOVERY_REPORT_INVALID' };
  }
}

export function publishLocalDiscoveryReport(root, stageDirectory, report) {
  const bytes = Buffer.from(JSON.stringify(report, null, 2) + '\n');
  // The caller owns the scratch directory on the candidate filesystem. Link publishes once.
  const stage = join(stageDirectory, 'report.json');
  writeFileSync(stage, bytes, { flag: 'wx', mode: 0o600, flush: true });
  try {
    linkSync(stage, join(root, P.reportPath));
  } finally {
    unlinkSync(stage);
  }
  return sha(bytes);
}

export function discardUnacceptedLocalDiscoveryReport(root, expectedSha256) {
  if (!digest(expectedSha256)) return false;
  const target = join(root, P.reportPath);
  try {
    const { bytes, stat } = readBytes(target);
    const current = lstatSync(target);
    if (
      sha(bytes) !== expectedSha256 ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      current.size !== stat.size ||
      current.nlink !== 1 ||
      !current.isFile()
    )
      return false;
    unlinkSync(target);
    return true;
  } catch {
    return false;
  }
}
