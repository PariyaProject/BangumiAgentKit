import { createHash } from 'node:crypto';

export const COHORT_MODEL = 'gpt-6.1-sol';
export const COHORT_MAX_REQUEST_BYTES = 512 * 1024;
export const COHORT_MAX_RESPONSE_BYTES = 256 * 1024;
const MODEL_URL = `https://api.openai.com/v1/models/${COHORT_MODEL}`;
const MAX_MODEL_BYTES = 16 * 1024;

export const cohortBytesSha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function cancelBody(response) {
  if (response instanceof Response) void response.body?.cancel().catch(() => {});
}

export async function awaitCohortRequest(request, signal) {
  const aborted = () => new Error('COHORT_RESPONSES_CANCELLED');
  if (signal.aborted) throw aborted();
  let onAbort;
  const cancellation = new Promise((_, reject) => {
    onAbort = () => reject(aborted());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const pending = Promise.resolve().then(async () => {
      if (signal.aborted) throw aborted();
      const response = await request();
      if (signal.aborted) {
        cancelBody(response);
        throw aborted();
      }
      return response;
    });
    return await Promise.race([pending, cancellation]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export async function readCohortJsonResponse(
  response,
  signal,
  maxBytes = COHORT_MAX_RESPONSE_BYTES,
) {
  if (!(response instanceof Response)) throw new Error('COHORT_PROVIDER_RESPONSE_INVALID');
  const contentLength = response.headers.get('content-length');
  if (
    !response.ok ||
    response.redirected ||
    !response.body ||
    (contentLength !== null && (!/^\d+$/u.test(contentLength) || Number(contentLength) > maxBytes))
  ) {
    cancelBody(response);
    throw new Error('COHORT_PROVIDER_RESPONSE_REJECTED');
  }
  if (signal.aborted) {
    cancelBody(response);
    throw new Error('COHORT_RESPONSES_CANCELLED');
  }
  const reader = response.body.getReader();
  const abortRead = () => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', abortRead, { once: true });
  try {
    const chunks = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw new Error();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error();
      chunks.push(value);
    }
    const body = Buffer.concat(chunks, bytes);
    return {
      value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)),
      bytes,
      sha256: cohortBytesSha256(body),
    };
  } catch {
    abortRead();
    if (signal.aborted) throw new Error('COHORT_RESPONSES_CANCELLED');
    throw new Error('COHORT_PROVIDER_RESPONSE_INVALID');
  } finally {
    signal.removeEventListener('abort', abortRead);
    reader.releaseLock();
  }
}

/**
 * Explicitly supplied credentials receive at most one model metadata request.
 * A visible model is a preflight result, not evidence of Responses execution.
 */
export async function preflightCohortProvider({
  apiKey,
  signal: cancellation,
  request = fetch,
} = {}) {
  if (apiKey == null || apiKey === '') return { state: 'credential_missing' };
  if (typeof apiKey !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/u.test(apiKey))
    return { state: 'credential_invalid' };
  const signal = AbortSignal.any([
    AbortSignal.timeout(8000),
    ...(cancellation ? [cancellation] : []),
  ]);
  let response;
  try {
    response = await awaitCohortRequest(
      () =>
        request(MODEL_URL, {
          method: 'GET',
          headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` },
          redirect: 'error',
          signal,
        }),
      signal,
    );
  } catch {
    return { state: signal.aborted ? 'cancelled' : 'transport_failed' };
  }
  if (signal.aborted) {
    cancelBody(response);
    return { state: 'cancelled' };
  }
  if (response instanceof Response && response.status !== 200 && !response.redirected) {
    cancelBody(response);
    return { state: 'http_rejected', status: response.status };
  }
  if (response instanceof Response && response.url && response.url !== MODEL_URL) {
    cancelBody(response);
    return { state: 'model_unverified' };
  }
  try {
    const { value } = await readCohortJsonResponse(response, signal, MAX_MODEL_BYTES);
    if (value?.object === 'model' && value.id === COHORT_MODEL)
      return { state: 'model_visible', model: COHORT_MODEL };
  } catch {
    if (signal.aborted) return { state: 'cancelled' };
  }
  return { state: 'model_unverified' };
}
