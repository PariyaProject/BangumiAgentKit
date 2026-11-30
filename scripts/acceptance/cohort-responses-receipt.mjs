import { sign, verify } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalAgentMcpProfileJson as canonical } from '../lib/agent-mcp-profile-claims.mjs';
import { cohortToolArguments } from '../lib/cohort-responses-driver.mjs';
import {
  COHORT_MODEL,
  COHORT_MAX_REQUEST_BYTES,
  COHORT_MAX_RESPONSE_BYTES,
  cohortBytesSha256 as sha256,
} from '../lib/cohort-responses-http.mjs';

const kind = 'cohort-responses-receipt/v1';
const maxImageBytes = 5_000_000;
const maxHeight = 4096;
const width = 720;
const closedNative = Object.freeze({ attempt: 2, reads: 12, renders: 1, denied: 0 });
const cohortFacts = Object.freeze({
  ratingState: 'partial',
  leftValid: 1,
  rightValid: 2,
  leftPartialMean: 0,
  rightPartialMean: 1,
  sharedSubjectSd: 0,
  leftOnlySubjectSd: null,
  overlapCount: 1,
  delta: null,
});
const argumentDigest = sha256(JSON.stringify(cohortToolArguments()));
const rendererRequire = createRequire(
  new URL('../../packages/renderer/dist/index.js', import.meta.url),
);

const isHex = (value, size) =>
  typeof value === 'string' && value.length === size && /^[a-f0-9]+$/u.test(value);
const digest = (value) => isHex(value, 64);
const sizeWithin = (value, max) => Number.isSafeInteger(value) && value > 0 && value <= max;
const exact = (value, keys) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort());
const exactArray = (value, keys) =>
  Array.isArray(value) &&
  value.length === keys.length &&
  isDeepStrictEqual(Object.keys(value), keys);

const bindingFields = [
  'transport',
  'candidateSha',
  'baseSha',
  'bundleSha256',
  'catalogSha256',
  'descriptorsSha256',
  'claimSha256',
  'ciRunId',
];
const proofFields = [
  'facts',
  'providerResponses',
  'exchanges',
  'artifactIdSha256',
  'descriptorsSha256',
  'argumentsSha256',
  'toolsSha256',
  'answerSha256',
];
const payloadFields = ['kind', 'model', 'reasoningEffort', 'binding', 'proof', 'native'];
const exchangeDigestFields = [
  'requestSha256',
  'responseSha256',
  'responseIdSha256',
  'requestIdSha256',
];
const exchangeFields = ['requestBytes', 'responseBytes', ...exchangeDigestFields];

function validBinding(binding) {
  return (
    exact(binding, bindingFields) &&
    ['fixture', 'openai'].includes(binding.transport) &&
    isHex(binding.candidateSha, 40) &&
    isHex(binding.baseSha, 40) &&
    ['bundleSha256', 'catalogSha256', 'descriptorsSha256', 'claimSha256'].every((key) =>
      digest(binding[key]),
    ) &&
    typeof binding.ciRunId === 'string' &&
    /^[1-9][0-9]{0,19}$/u.test(binding.ciRunId)
  );
}

function validPng(png) {
  return (
    exact(png, ['mimeType', 'height', 'width']) &&
    png.mimeType === 'image/png' &&
    png.width === width &&
    sizeWithin(png.height, maxHeight)
  );
}

function validProof(proof, binding) {
  return (
    exact(proof, proofFields) &&
    proof.providerResponses === 3 &&
    exact(proof.facts, [...Object.keys(cohortFacts), 'png']) &&
    Object.entries(cohortFacts).every(([key, value]) => proof.facts[key] === value) &&
    validPng(proof.facts.png) &&
    proof.argumentsSha256 === argumentDigest &&
    proof.descriptorsSha256 === binding.descriptorsSha256 &&
    digest(proof.artifactIdSha256) &&
    digest(proof.answerSha256) &&
    exactArray(proof.toolsSha256, ['0', '1']) &&
    proof.toolsSha256.every(digest) &&
    proof.toolsSha256[0] !== proof.toolsSha256[1] &&
    exactArray(proof.exchanges, ['0', '1', '2']) &&
    proof.exchanges.every(
      (exchange) =>
        exact(exchange, exchangeFields) &&
        sizeWithin(exchange.requestBytes, COHORT_MAX_REQUEST_BYTES) &&
        sizeWithin(exchange.responseBytes, COHORT_MAX_RESPONSE_BYTES) &&
        exchangeDigestFields.every((key) => digest(exchange[key])),
    ) &&
    exchangeDigestFields.every(
      (key) => new Set(proof.exchanges.map((exchange) => exchange[key])).size === 3,
    )
  );
}

function validNative(native, proof) {
  if (!exact(native, ['counts', 'image']) || !isDeepStrictEqual(native.counts, closedNative))
    return false;
  if (!exact(native.image, ['idSha256', 'sha256', 'bytes', 'png'])) return false;
  return (
    native.image.idSha256 === proof.artifactIdSha256 &&
    digest(native.image.sha256) &&
    sizeWithin(native.image.bytes, maxImageBytes) &&
    isDeepStrictEqual(native.image.png, proof.facts.png)
  );
}

function validPayload(payload, binding) {
  return (
    exact(payload, payloadFields) &&
    payload.kind === kind &&
    payload.model === COHORT_MODEL &&
    payload.reasoningEffort === 'xhigh' &&
    validBinding(binding) &&
    isDeepStrictEqual(payload.binding, binding) &&
    validProof(payload.proof, binding) &&
    validNative(payload.native, payload.proof)
  );
}

/** The caller supplies the authoritative claim and source binding independently of the receipt. */
export function verifyCohortResponsesReceipt(receipt, binding, publicKey) {
  try {
    if (!exact(receipt, [...payloadFields, 'signature'])) return false;
    if (publicKey?.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') return false;
    const { signature, ...payload } = receipt;
    if (
      !validPayload(payload, binding) ||
      typeof signature !== 'string' ||
      !/^[A-Za-z0-9+/]{86}==$/u.test(signature)
    )
      return false;
    const bytes = Buffer.from(signature, 'base64');
    return (
      bytes.toString('base64') === signature &&
      verify(null, Buffer.from(canonical(payload)), publicKey, bytes)
    );
  } catch {
    return false;
  }
}

export function signCohortResponsesReceipt({ binding, proof, native }, privateKey) {
  try {
    const payload = structuredClone({
      kind,
      model: COHORT_MODEL,
      reasoningEffort: 'xhigh',
      binding,
      proof,
      native,
    });
    if (
      !validPayload(payload, binding) ||
      privateKey?.type !== 'private' ||
      privateKey.asymmetricKeyType !== 'ed25519'
    )
      throw new Error();
    return {
      ...payload,
      signature: sign(null, Buffer.from(canonical(payload)), privateKey).toString('base64'),
    };
  } catch {
    throw new Error('COHORT_RECEIPT_INPUT_INVALID');
  }
}

async function readOwnedFile(path, maxBytes) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || !sizeWithin(stat.size, maxBytes)) throw new Error();
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error();
    return buffer.subarray(0, offset);
  } finally {
    await file.close();
  }
}

/** Inspect the files of an owned native fixture directory after its MCP process has closed. */
export async function inspectCohortNativeOutput(directory, proof) {
  try {
    if (!digest(proof?.artifactIdSha256) || !validPng(proof.facts?.png)) throw new Error();
    const counts = JSON.parse(
      (await readOwnedFile(join(directory, 'complete.json'), 512)).toString('utf8'),
    );
    if (!isDeepStrictEqual(counts, closedNative)) throw new Error();
    const pngs = (await readdir(directory)).filter((name) => name.endsWith('.png'));
    if (
      pngs.length !== 1 ||
      !/^[A-Za-z0-9_-]{1,128}\.png$/u.test(pngs[0]) ||
      sha256(pngs[0].slice(0, -4)) !== proof.artifactIdSha256
    )
      throw new Error();
    const bytes = await readOwnedFile(join(directory, pngs[0]), maxImageBytes);
    const sharp = rendererRequire('sharp');
    const image = sharp(bytes, { limitInputPixels: width * maxHeight });
    const metadata = await image.metadata();
    const png = { mimeType: 'image/png', width: metadata.width, height: metadata.height };
    if (metadata.format !== 'png' || !isDeepStrictEqual(png, proof.facts.png)) throw new Error();
    await image.stats();
    return {
      counts,
      image: { idSha256: proof.artifactIdSha256, sha256: sha256(bytes), bytes: bytes.length, png },
    };
  } catch {
    throw new Error('COHORT_NATIVE_RECEIPT_INVALID');
  }
}
