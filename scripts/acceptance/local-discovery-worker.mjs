import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { LOCAL_DISCOVERY_DIAGNOSTICS } from '../lib/agent-mcp-profile-claims.mjs';
import { localDiscoveryDiagnostic } from '../lib/local-discovery-diagnostics.mjs';

const file = fileURLToPath(import.meta.url);
const limit = 64 * 1024;
const digest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);

async function nativeWorker(descriptorsSha256) {
  if (!process.send || !digest(descriptorsSha256))
    throw new Error('LOCAL_DISCOVERY_WORKER_FORBIDDEN');
  const stop = new AbortController();
  process.once('disconnect', () => stop.abort());
  const { runLocalDiscoveryNative } = await import('./local-discovery-native.mjs');
  let turn = 0;
  const evidence = await runLocalDiscoveryNative({
    descriptorsSha256,
    signal: stop.signal,
    post: (body, signal) =>
      new Promise((resolve, reject) => {
        const seq = ++turn;
        const cleanup = () => {
          process.off('message', receive);
          signal.removeEventListener('abort', cancel);
        };
        const cancel = () => {
          cleanup();
          reject(new Error('LOCAL_DISCOVERY_WORKER_REQUEST_ENDED'));
        };
        const receive = (message) => {
          cleanup();
          if (
            message?.seq !== seq ||
            typeof message.raw !== 'string' ||
            Buffer.byteLength(message.raw) > limit
          )
            return reject(new Error('LOCAL_DISCOVERY_WORKER_RESPONSE_INVALID'));
          resolve(new Response(message.raw));
        };
        process.once('message', receive);
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) return cancel();
        process.send({ seq, body }, (error) => {
          if (error) cancel();
        });
      }),
  });
  await new Promise((resolve, reject) =>
    process.send({ evidence }, (error) => (error ? reject(error) : resolve())),
  );
}

if (process.argv[1] === file) {
  try {
    await nativeWorker(process.argv[2]);
  } catch (error) {
    process.exitCode = 2;
    if (process.connected) {
      await new Promise((resolve) =>
        process.send({ diagnostic: localDiscoveryDiagnostic(error) }, resolve),
      );
    }
  } finally {
    if (process.connected) process.disconnect();
  }
}

/** Keep the Chromium/MCP fixture and all its subprocesses under the network deny. */
export async function runConfinedDiscovery({ descriptorsSha256, post, signal }) {
  if (process.platform !== 'darwin' || !digest(descriptorsSha256) || signal?.aborted)
    throw new Error('LOCAL_DISCOVERY_WORKER_FORBIDDEN');
  const directory = await mkdtemp(join(tmpdir(), 'bgk-discovery-worker-'));
  const controller = new AbortController();
  const deadline = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(130_000),
    ...(signal ? [signal] : []),
  ]);
  let worker,
    closed,
    evidence,
    diagnostic,
    pending = false,
    sent = 0,
    failed = false;
  const group = (sig) => {
    if (!worker?.pid) return false;
    try {
      process.kill(-worker.pid, sig);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
  };
  const abort = () => {
    controller.abort();
    group('SIGTERM');
  };
  const closeWorker = async () => {
    abort();
    const until = Date.now() + 2000;
    while (group(0) && Date.now() < until) await delay(25);
    if (group('SIGKILL')) {
      const grace = Date.now() + 2000;
      while (group(0) && Date.now() < grace) await delay(25);
    }
    if (group(0) || !(await Promise.race([closed ?? true, delay(500, false, { ref: false })])))
      throw new Error('LOCAL_DISCOVERY_WORKER_CLOSE_UNCONFIRMED');
    await rm(directory, { recursive: true });
  };
  try {
    worker = spawn(
      '/usr/bin/sandbox-exec',
      [
        '-p',
        '(version 1) (allow default) (deny network*)',
        process.execPath,
        file,
        descriptorsSha256,
      ],
      {
        detached: true,
        cwd: directory,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: {
          PATH: '/usr/bin:/bin:/opt/homebrew/bin',
          TMPDIR: directory,
          ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
        },
      },
    );
    closed = new Promise((resolve) => {
      worker.once('error', () => resolve({ code: null }));
      worker.once('close', (code) => resolve({ code }));
    });
    worker.on('message', (message) => {
      if (
        !diagnostic &&
        Object.keys(message ?? {}).length === 1 &&
        LOCAL_DISCOVERY_DIAGNOSTICS.includes(message.diagnostic)
      ) {
        diagnostic = message.diagnostic;
        return;
      }
      if (
        !pending &&
        sent === 3 &&
        !evidence &&
        message?.evidence &&
        Object.keys(message).length === 1
      ) {
        evidence = message.evidence;
        return;
      }
      if (
        deadline.aborted ||
        failed ||
        pending ||
        sent === 3 ||
        message?.seq !== sent + 1 ||
        typeof message.body !== 'string' ||
        Buffer.byteLength(message.body) > limit ||
        Object.keys(message).length !== 2
      ) {
        failed = true;
        abort();
        return;
      }
      pending = true;
      const seq = ++sent;
      void (async () => {
        const response = await post(message.body, deadline);
        const bytes = Buffer.from(await response.arrayBuffer());
        if (deadline.aborted || bytes.length > limit || !worker.connected) throw new Error();
        const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        pending = false;
        worker.send({ seq, raw }, (error) => {
          if (error) {
            failed = true;
            abort();
          }
        });
      })().catch((error) => {
        diagnostic = localDiscoveryDiagnostic(error);
        failed = true;
        abort();
      });
    });
    const cancelled = new Promise((resolve) => {
      deadline.addEventListener('abort', () => resolve(null), { once: true });
      if (deadline.aborted) resolve(null);
    });
    const result = await Promise.race([closed, cancelled]);
    if (result?.code !== 0 || deadline.aborted || failed || pending || diagnostic || !evidence)
      throw new Error(diagnostic ?? 'LOCAL_DISCOVERY_CONFINED_EXECUTION_FAILED');
    return evidence;
  } finally {
    await closeWorker();
  }
}
