import assert from 'node:assert/strict';
import test from 'node:test';
import { COHORT_MODEL, preflightCohortProvider } from '../../scripts/lib/cohort-responses-http.mjs';

const apiKey = 'synthetic-cohort-credential';

test('missing, malformed and cancelled credentials cannot dispatch a model lookup', async () => {
  let calls = 0;
  const request = () => {
    calls++;
    throw new Error();
  };
  assert.deepEqual(await preflightCohortProvider({ request }), { state: 'credential_missing' });
  for (const credential of [42, 'bad\r\nheader: injected', ' '.repeat(2), 'x'.repeat(513)]) {
    assert.deepEqual(await preflightCohortProvider({ apiKey: credential, request }), {
      state: 'credential_invalid',
    });
  }
  assert.deepEqual(
    await preflightCohortProvider({ apiKey, request, signal: AbortSignal.abort('private cause') }),
    { state: 'cancelled' },
  );
  assert.equal(calls, 0);
});

test('a designated key sends one exact metadata GET and releases only the model ID', async () => {
  const calls = [];
  const status = await preflightCohortProvider({
    apiKey,
    request: async (url, options) => {
      calls.push({ url, options });
      return Response.json({
        id: COHORT_MODEL,
        object: 'model',
        owned_by: 'synthetic-private-project',
      });
    },
  });
  assert.deepEqual(status, { state: 'model_visible', model: COHORT_MODEL });
  assert.equal(calls.length, 1);
  const { url, options } = calls[0];
  assert.equal(url, 'https://api.openai.com/v1/models/gpt-6.1-sol');
  assert.equal(options.method, 'GET');
  assert.equal(options.redirect, 'error');
  assert.equal(options.body, undefined);
  assert.deepEqual(options.headers, {
    accept: 'application/json',
    authorization: 'Bearer synthetic-cohort-credential',
  });
  assert(options.signal instanceof AbortSignal);
});

test('status, network error, wrong model, malformed metadata and oversized bodies fail without retry', async () => {
  for (const [response, expected] of [
    [
      () => new Response('raw-provider-error', { status: 401 }),
      { state: 'http_rejected', status: 401 },
    ],
    [
      () => new Response('raw-provider-error', { status: 429 }),
      { state: 'http_rejected', status: 429 },
    ],
    [() => Response.redirect('https://other.invalid'), { state: 'http_rejected', status: 302 }],
    [() => Response.json({ id: 'other', object: 'model' }), { state: 'model_unverified' }],
    [() => Response.json({ id: COHORT_MODEL, object: 'wrong' }), { state: 'model_unverified' }],
    [() => new Response('malformed with secret marker'), { state: 'model_unverified' }],
    [() => new Response('x'.repeat(17000)), { state: 'model_unverified' }],
    [
      () => new Response('json', { headers: { 'content-length': 'bogus' } }),
      { state: 'model_unverified' },
    ],
    [
      () => {
        throw new Error('raw-transport-diagnostics');
      },
      { state: 'transport_failed' },
    ],
  ]) {
    let calls = 0;
    const result = await preflightCohortProvider({
      apiKey,
      request: () => {
        calls++;
        return response();
      },
    });
    assert.deepEqual(result, expected);
    assert.equal(calls, 1);
  }
});

test('cancellation ends pending and streaming preflight and cancels the owned body', async () => {
  for (const abortDuringBody of [false, true]) {
    const controller = new AbortController();
    let bodyCancelled = false;
    let calls = 0;
    const result = await preflightCohortProvider({
      apiKey,
      signal: controller.signal,
      request() {
        calls++;
        if (!abortDuringBody) controller.abort('unretained reason');
        return new Response(
          new ReadableStream({
            pull() {
              if (abortDuringBody) setImmediate(() => controller.abort('unretained reason'));
              return new Promise(() => {});
            },
            cancel() {
              bodyCancelled = true;
            },
          }),
        );
      },
    });
    assert.deepEqual(result, { state: 'cancelled' });
    assert.equal(calls, 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(bodyCancelled, true);
  }
});
