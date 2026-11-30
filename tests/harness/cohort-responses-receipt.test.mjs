import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import {
  signCohortResponsesReceipt,
  verifyCohortResponsesReceipt,
} from '../../scripts/acceptance/cohort-responses-receipt.mjs';
import { cohortToolArguments } from '../../scripts/lib/cohort-responses-driver.mjs';
import { cohortBytesSha256 as sha256 } from '../../scripts/lib/cohort-responses-http.mjs';

function proofFixture() {
  const binding = {
    transport: 'fixture',
    candidateSha: 'a'.repeat(40),
    baseSha: 'b'.repeat(40),
    bundleSha256: sha256('bundle'),
    catalogSha256: sha256('catalog'),
    descriptorsSha256: sha256('two native schema descriptions'),
    claimSha256: sha256('test-only authority'),
    ciRunId: '123',
  };
  const png = { mimeType: 'image/png', width: 720, height: 1338 };
  const proof = {
    facts: {
      ratingState: 'partial',
      leftValid: 1,
      rightValid: 2,
      leftPartialMean: 0,
      rightPartialMean: 1,
      sharedSubjectSd: 0,
      leftOnlySubjectSd: null,
      overlapCount: 1,
      delta: null,
      png: { ...png },
    },
    providerResponses: 3,
    descriptorsSha256: binding.descriptorsSha256,
    artifactIdSha256: sha256('local-artifact-id'),
    exchanges: Array.from({ length: 3 }, (_, index) => ({
      requestBytes: 3000,
      responseBytes: 300,
      requestSha256: sha256(`request ${index}`),
      responseSha256: sha256(`response ${index}`),
      requestIdSha256: sha256(`req_${index}`),
      responseIdSha256: sha256(`resp_${index}`),
    })),
    argumentsSha256: sha256(JSON.stringify(cohortToolArguments())),
    toolsSha256: [sha256('compared'), sha256('rendered')],
    answerSha256: sha256('answer'),
  };
  return {
    binding,
    proof,
    native: {
      counts: { attempt: 2, reads: 12, renders: 1, denied: 0 },
      image: { idSha256: proof.artifactIdSha256, sha256: sha256('png'), bytes: 2000, png },
    },
  };
}

test('receipt verifies round-tripped bytes only for the exact binding and Ed25519 key', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const wrongKey = generateKeyPairSync('ed25519').publicKey;
  const input = proofFixture();
  const receipt = signCohortResponsesReceipt(input, privateKey);
  const restored = JSON.parse(JSON.stringify(receipt));
  assert(verifyCohortResponsesReceipt(restored, input.binding, publicKey));
  assert(!verifyCohortResponsesReceipt(restored, input.binding, wrongKey));
  assert(!verifyCohortResponsesReceipt(restored, input.binding, privateKey));
  for (const binding of [
    { ...input.binding, transport: 'openai' },
    { ...input.binding, candidateSha: 'c'.repeat(40) },
    { ...input.binding, claimSha256: sha256('other claim') },
    { ...input.binding, ciRunId: '124' },
  ]) {
    assert(!verifyCohortResponsesReceipt(restored, binding, publicKey));
  }
  const tampered = structuredClone(restored);
  tampered.proof.answerSha256 = sha256('different but valid answer digest');
  assert(!verifyCohortResponsesReceipt(tampered, input.binding, publicKey));
  assert(
    !verifyCohortResponsesReceipt(
      { ...restored, signature: restored.signature.trimEnd() + '\n' },
      input.binding,
      publicKey,
    ),
  );
  assert(
    !verifyCohortResponsesReceipt(
      { ...restored, rawText: 'never retained' },
      input.binding,
      publicKey,
    ),
  );
});

test('rejects incomplete, mixed, oversized or raw evidence before signing', () => {
  const { privateKey } = generateKeyPairSync('ed25519');
  for (const alter of [
    ({ proof }) => {
      proof.exchanges.pop();
    },
    ({ proof }) => {
      delete proof.exchanges[1];
    },
    ({ proof }) => {
      delete proof.toolsSha256[1];
    },
    ({ proof }) => {
      proof.exchanges.raw = 'array property outside the signed JSON';
    },
    ({ proof }) => {
      proof.toolsSha256.raw = 'array property outside the signed JSON';
    },
    ({ proof }) => {
      proof.exchanges[1].requestIdSha256 = null;
    },
    ({ proof }) => {
      proof.exchanges[1].responseIdSha256 = proof.exchanges[0].responseIdSha256;
    },
    ({ proof }) => {
      proof.exchanges[0].responseBytes = 262145;
    },
    ({ proof }) => {
      proof.descriptorsSha256 = sha256('different schema');
    },
    ({ proof }) => {
      proof.facts.leftOnlySubjectSd = 0;
    },
    ({ proof }) => {
      proof.exchanges[1].rawResponse = 'raw not retained';
    },
    ({ native }) => {
      native.counts.denied = 1;
    },
    ({ native }) => {
      native.image.png.width = 721;
    },
    ({ native }) => {
      native.image.bytes = 5_000_001;
    },
    ({ native }) => {
      native.image.idSha256 = sha256('different artifact');
    },
  ]) {
    const input = proofFixture();
    alter(input);
    assert.throws(() => signCohortResponsesReceipt(input, privateKey), {
      message: 'COHORT_RECEIPT_INPUT_INVALID',
    });
  }
});
