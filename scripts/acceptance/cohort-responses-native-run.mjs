import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import { runCohortResponses } from '../lib/cohort-responses-driver.mjs';
import { inspectCohortNativeOutput } from './cohort-responses-receipt.mjs';

const server = fileURLToPath(new URL('./cohort-responses-mcp.mjs', import.meta.url));
const waitFor = (promise, ms) => Promise.race([promise, sleep(ms, null, { ref: false })]);

function ownedTransport(directory) {
  const buffer = new ReadBuffer({ maxBufferSize: 512 * 1024 });
  let child,
    exited,
    closing,
    failed = false;
  const ioFailure = () => {
    failed = true;
    transport.onerror?.(new Error('COHORT_LIVE_MCP_TRANSPORT_FAILED'));
  };
  const signalGroup = (signal) => {
    if (!child?.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  };
  const transport = {
    async start() {
      child = spawn(process.execPath, [server, directory], {
        cwd: directory,
        env: { ...getDefaultEnvironment(), TMPDIR: directory },
        detached: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      child.on('error', ioFailure);
      child.stdin.on('error', ioFailure);
      child.stdout.on('error', ioFailure);
      exited = new Promise((resolve) => {
        child.once('close', (code) => {
          buffer.clear();
          resolve({ code });
          transport.onclose?.();
        });
      });
      child.stdout.on('data', (chunk) => {
        if (failed) return;
        try {
          buffer.append(chunk);
          let message;
          while ((message = buffer.readMessage()) !== null) transport.onmessage?.(message);
        } catch {
          ioFailure();
          signalGroup('SIGTERM');
        }
      });
      await once(child, 'spawn');
    },
    send(message) {
      return new Promise((resolve, reject) => {
        if (!child?.stdin.writable || failed) {
          reject(new Error('COHORT_LIVE_MCP_TRANSPORT_FAILED'));
          return;
        }
        child.stdin.write(serializeMessage(message), (error) => {
          if (error) reject(new Error('COHORT_LIVE_MCP_TRANSPORT_FAILED'));
          else resolve();
        });
      });
    },
    close() {
      closing ??= (async () => {
        if (!child) return false;
        child.stdin.end();
        let result = await waitFor(exited, 5000);
        if (result) return result.code === 0 && !failed;
        signalGroup('SIGTERM');
        result = await waitFor(exited, 1000);
        if (!result) {
          signalGroup('SIGKILL');
          result = await waitFor(exited, 2000);
        }
        if (!result) throw new Error('COHORT_LIVE_NATIVE_CLOSE_UNCONFIRMED');
        return false;
      })();
      return closing;
    },
  };
  return transport;
}

/** The provider key stays in the owning process and is never passed to the fixture. */
export async function runOwnedCohortNative({ post, expectedDescriptorsSha256, signal }) {
  if (signal?.aborted) throw new Error('COHORT_RESPONSES_CANCELLED');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'bgk-cohort-responses-')));
  const transport = ownedTransport(directory);
  const client = new Client({ name: 'run95-cohort-native-responses', version: '1.0.0' });
  try {
    await client.connect(transport, { signal, timeout: 5000 });
    const proof = await runCohortResponses({ client, post, expectedDescriptorsSha256, signal });
    await client.close();
    if (!(await transport.close())) throw new Error('COHORT_LIVE_NATIVE_CLOSE_FAILED');
    const native = await inspectCohortNativeOutput(directory, proof);
    return { proof, native };
  } finally {
    try {
      await client.close();
      await transport.close();
    } finally {
      await rm(directory, { recursive: true });
    }
  }
}
