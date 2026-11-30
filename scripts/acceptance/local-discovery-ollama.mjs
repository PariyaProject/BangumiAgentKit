import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { LOCAL_DISCOVERY_MODEL } from '../lib/local-discovery-chat.mjs';
import {
  OLLAMA_EXECUTABLE_SHA256,
  OLLAMA_MANIFEST_SHA256,
  OLLAMA_VERSION,
} from '../lib/local-discovery-profile.mjs';

const executable = '/opt/homebrew/Cellar/ollama/0.30.11/bin/ollama';
const manifestPath = 'manifests/registry.ollama.ai/library/qwen3/1.7b';

async function fileDigest(path) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}

async function snapshotModel(source, target) {
  const manifest = await readFile(join(source, manifestPath));
  if (createHash('sha256').update(manifest).digest('hex') !== OLLAMA_MANIFEST_SHA256)
    throw new Error('LOCAL_DISCOVERY_MODEL_MANIFEST_INVALID');
  const parsed = JSON.parse(manifest);
  await mkdir(join(target, 'manifests/registry.ollama.ai/library/qwen3'), { recursive: true });
  await mkdir(join(target, 'blobs'));
  for (const blob of [parsed.config, ...parsed.layers]) {
    const name = blob.digest.replace(':', '-');
    const output = join(target, 'blobs', name);
    execFileSync('/bin/cp', ['-c', join(source, 'blobs', name), output], {
      timeout: 15_000,
      stdio: 'ignore',
    });
    if (
      (await stat(output)).size !== blob.size ||
      (await fileDigest(output)) !== blob.digest.slice(7)
    )
      throw new Error('LOCAL_DISCOVERY_MODEL_BLOB_INVALID');
  }
  await writeFile(join(target, manifestPath), manifest, { flag: 'wx', mode: 0o600 });
}

async function freeLoopbackPort() {
  const socket = createServer();
  try {
    return await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.listen(0, '127.0.0.1', () => resolve(socket.address().port));
    });
  } finally {
    await new Promise((resolve) => socket.close(resolve));
  }
}

function roundTrip(port, path, body, signal) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: body === undefined ? 'GET' : 'POST',
        agent: false,
        signal,
        headers:
          body === undefined
            ? {}
            : {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(body),
              },
      },
      (res) => {
        const parts = [];
        let size = 0;
        res.on('error', reject);
        res.on('aborted', () => reject(new Error('LOCAL_DISCOVERY_HTTP_ABORTED')));
        res.on('data', (part) => {
          size += part.length;
          if (size > 64 * 1024) {
            reject(new Error('LOCAL_DISCOVERY_HTTP_BODY_LIMIT'));
            req.destroy();
            res.destroy();
          } else parts.push(part);
        });
        res.on('end', () => {
          if (res.statusCode !== 200 || !res.complete)
            reject(new Error('LOCAL_DISCOVERY_HTTP_REJECTED'));
          else resolve(new Response(Buffer.concat(parts), { status: 200 }));
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

function ownsListener(pid, port) {
  try {
    return execFileSync(
      '/usr/sbin/lsof',
      ['-a', '-nP', '-p', String(pid), `-iTCP:${port}`, '-sTCP:LISTEN', '-Fn'],
      { encoding: 'utf8', timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'] },
    )
      .split('\n')
      .includes(`n127.0.0.1:${port}`);
  } catch {
    return false;
  }
}

/** Metadata-only startup. Only the reviewed caller can dispatch after claim readback. */
export async function openLocalDiscoveryOllama(signal) {
  if (
    process.platform !== 'darwin' ||
    signal?.aborted ||
    (await fileDigest(executable)) !== OLLAMA_EXECUTABLE_SHA256
  )
    throw new Error('LOCAL_DISCOVERY_OLLAMA_EXECUTABLE_INVALID');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'bgk-local-ollama-')));
  let daemon, closed, closing;
  const groupExists = (signalName) => {
    if (!daemon?.pid) return false;
    try {
      process.kill(-daemon.pid, signalName);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
  };
  const stop = () => {
    closing ??= (async () => {
      groupExists('SIGTERM');
      const until = Date.now() + 3000;
      while (groupExists(0) && Date.now() < until) await delay(50);
      if (groupExists('SIGKILL')) {
        const grace = Date.now() + 2000;
        while (groupExists(0) && Date.now() < grace) await delay(50);
      }
      if (
        groupExists(0) ||
        !(await Promise.race([closed ?? true, delay(500, false, { ref: false })]))
      )
        throw new Error('LOCAL_DISCOVERY_OLLAMA_CLOSE_UNCONFIRMED');
      await rm(directory, { recursive: true });
      return true;
    })();
    return closing;
  };
  try {
    const home = await realpath(homedir());
    const models = join(directory, 'models');
    await snapshotModel(join(home, '.ollama', 'models'), models);
    if (signal?.aborted) throw new Error('LOCAL_DISCOVERY_OLLAMA_CANCELLED');
    const port = await freeLoopbackPort();
    const policy = [
      '(version 1) (allow default) (deny network*)',
      '(allow network-inbound (local ip "localhost:*"))',
      '(allow network-outbound (remote ip "localhost:*"))',
      `(deny file-write* (subpath ${JSON.stringify(join(home, '.ollama'))}))`,
      `(deny file-write* (subpath ${JSON.stringify(models)}))`,
    ].join(' ');
    daemon = spawn('/usr/bin/sandbox-exec', ['-p', policy, executable, 'serve'], {
      detached: true,
      cwd: directory,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: '/usr/bin:/bin:/opt/homebrew/bin',
        TMPDIR: directory,
        ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
        OLLAMA_HOST: `127.0.0.1:${port}`,
        OLLAMA_MODELS: models,
        OLLAMA_NO_CLOUD: '1',
        OLLAMA_NOPRUNE: '1',
        OLLAMA_KEEP_ALIVE: '0',
        OLLAMA_NUM_PARALLEL: '1',
        OLLAMA_MAX_LOADED_MODELS: '1',
        OLLAMA_LOAD_TIMEOUT: '40s',
      },
    });
    closed = new Promise((resolve) => {
      daemon.once('error', () => resolve(true));
      daemon.once('close', () => resolve(true));
    });
    let localOnly = false;
    let startup = '';
    const observe = (part) => {
      if (localOnly) return;
      startup = (startup + part.toString()).slice(-4096);
      if (startup.includes('Ollama cloud disabled: true')) localOnly = true;
    };
    daemon.stdout.on('data', observe);
    daemon.stderr.on('data', observe);
    const until = Date.now() + 12_000;
    while (!localOnly || !ownsListener(daemon.pid, port)) {
      if (daemon.exitCode !== null || !daemon.pid || signal?.aborted || Date.now() >= until)
        throw new Error('LOCAL_DISCOVERY_OLLAMA_NOT_READY');
      await delay(100);
    }
    const budget = AbortSignal.any([AbortSignal.timeout(8000), ...(signal ? [signal] : [])]);
    const version = await (await roundTrip(port, '/api/version', undefined, budget)).json();
    const show = await (
      await roundTrip(port, '/api/show', JSON.stringify({ model: LOCAL_DISCOVERY_MODEL }), budget)
    ).json();
    if (version.version !== OLLAMA_VERSION || !show.capabilities?.includes('tools'))
      throw new Error('LOCAL_DISCOVERY_OLLAMA_IDENTITY_INVALID');
    let sent = 0;
    return {
      stop,
      async post(body, requestSignal) {
        if (closing || sent >= 3 || !ownsListener(daemon.pid, port) || requestSignal.aborted)
          throw new Error('LOCAL_DISCOVERY_OLLAMA_DISPATCH_DENIED');
        sent++;
        try {
          return await roundTrip(port, '/api/chat', body, requestSignal);
        } catch {
          throw new Error('LOCAL_DISCOVERY_TRANSPORT_FAILED');
        }
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
