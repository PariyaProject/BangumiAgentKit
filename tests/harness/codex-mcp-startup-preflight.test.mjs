import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  codexMcpToolLimitsOverride,
  inspectCodexMcpStartup,
} from '../../scripts/lib/codex-mcp-startup-preflight.mjs';

test('strict metadata command binds exact ordered overrides and retains only safe facts', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-metadata-fixture-'));
  const cli = path.join(cwd, 'codex');
  const marker = 'SYNTHETIC_PRIVATE_ERROR_DO_NOT_RETAIN';
  const limits = codexMcpToolLimitsOverride('example', ['bangumi.one', 'bangumi.two'], 12000);
  const plan = ['mcp_servers.example.command="unused"', limits];
  try {
    fs.writeFileSync(
      cli,
      `#!${process.execPath}
const args = process.argv.slice(2);
if (JSON.stringify(args) !== ${JSON.stringify(JSON.stringify(['app-server', '--print-startup-config', '--strict-config', ...plan.flatMap((x) => ['--config', x])]))}) process.exit(91);
const mode=process.env.MODE;
if(mode==='oversize') process.stdout.write('x'.repeat(70000));
if(mode==='nonjson') process.stdout.write('not JSON');
if(mode==='good') process.stdout.write(JSON.stringify({appServerVersion:'0.167.0-alpha.4.1',configRequirements:null,private:${JSON.stringify(marker)}}));
if(mode==='bad') {
  process.stderr.write(${JSON.stringify(marker)});
  process.stdout.write(JSON.stringify({error:{code:-32600,message:'failed to load configuration: '+${JSON.stringify(marker)}}}));
  process.exitCode=1;
}
if(mode==='invalid') process.stdout.write(JSON.stringify({appServerVersion:'0.167.0',configRequirements:[]}));
`,
      { mode: 0o700 },
    );
    const options = (mode) => ({ cwd, env: { PATH: cwd, MODE: mode } });
    const good = await inspectCodexMcpStartup(plan, options('good'));
    assert.equal(good.accepted, true);
    assert.equal(good.cliVersion, '0.167.0-alpha.4.1');
    assert.match(good.configSha256, /^[a-f0-9]{64}$/u);
    assert.deepEqual(await inspectCodexMcpStartup(plan, options('bad')), {
      ...good,
      accepted: false,
      cliVersion: null,
      reason: 'STRICT_STARTUP_CONFIG_REJECTED',
    });
    for (const mode of ['oversize', 'nonjson', 'invalid']) {
      const result = await inspectCodexMcpStartup(plan, options(mode));
      assert.equal(result.reason, 'STRICT_STARTUP_CONFIG_UNAVAILABLE');
      assert.equal(result.accepted, false);
    }
    const reordered = await inspectCodexMcpStartup(plan.toReversed(), options('good'));
    assert.notEqual(reordered.configSha256, good.configSha256);
    assert(!reordered.accepted);
    assert(!JSON.stringify(good).includes(marker));
    fs.unlinkSync(cli);
    assert.equal(
      (await inspectCodexMcpStartup(plan, options('good'))).reason,
      'STRICT_STARTUP_CONFIG_UNAVAILABLE',
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('inline tool limits preserve literal names and reject override injection', async () => {
  assert.equal(
    codexMcpToolLimitsOverride('example', ['bangumi.first', 'bangumi.second'], 12),
    'mcp_servers.example.tools={"bangumi.first"={output_token_limit=12},"bangumi.second"={output_token_limit=12}}',
  );
  for (const [name, tools, limit] of [
    ['server.extra', ['bangumi.first'], 12],
    ['server', ['bangumi.first', 'bangumi.first'], 12],
    ['server', ['bangumi.first"'], 12],
    ['server', [], 12],
    ['server', ['bangumi.first'], 32769],
  ])
    assert.throws(() => codexMcpToolLimitsOverride(name, tools, limit), /MCP_TOOL_LIMITS_INVALID/u);
  for (const invalid of [[], ['--strict-config'], ['foo\u0000=2'], ['foo=' + 'x'.repeat(65536)]])
    await assert.rejects(inspectCodexMcpStartup(invalid), /MCP_STARTUP_OVERRIDES_INVALID/u);
  await assert.rejects(
    inspectCodexMcpStartup(['web_search="disabled"'], { timeoutMs: 15001 }),
    /MCP_STARTUP_TIMEOUT_INVALID/u,
  );
});

function running(pid) {
  try {
    return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .trim()
      .startsWith('Z');
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

function writeGroupFixture(cwd) {
  fs.writeFileSync(
    path.join(cwd, 'codex'),
    `#!${process.execPath}
const {spawn} = require('node:child_process');
const {renameSync, writeFileSync} = require('node:fs');
process.on('SIGTERM', () => {});
const grandchild = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {});setInterval(() => {}, 1000)"], {stdio:'inherit'});
writeFileSync(process.env.MARKER+'.tmp', JSON.stringify([process.pid,grandchild.pid]));
renameSync(process.env.MARKER+'.tmp', process.env.MARKER);
if(process.env.MODE==='overflow') process.stderr.write('x'.repeat(70000));
if(process.env.MODE==='inherited-pipes') {
  process.stdout.write(JSON.stringify({appServerVersion:'0.171.0',configRequirements:null}));
  grandchild.unref();
} else setInterval(() => {}, 1000);
`,
    { mode: 0o700 },
  );
}

for (const mode of ['timeout', 'overflow', 'inherited-pipes']) {
  test(`metadata ${mode} stops its own signal-resistant process group`, async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-metadata-deadline-'));
    const marker = path.join(cwd, 'pids');
    const plan = ['web_search="disabled"'];
    let pids = [];
    try {
      writeGroupFixture(cwd);
      const before = performance.now();
      const result = await inspectCodexMcpStartup(plan, {
        cwd,
        env: { PATH: cwd, MODE: mode, MARKER: marker },
        timeoutMs: 1200,
      });
      assert.equal(result.reason, 'STRICT_STARTUP_CONFIG_UNAVAILABLE');
      assert(performance.now() - before < 2400, 'metadata deadline was not bounded');
      pids = JSON.parse(fs.readFileSync(marker, 'utf8'));
      assert.equal(pids.length, 2);
      for (let i = 0; i < 40 && pids.some(running); i++) await delay(10);
      assert(pids.every((pid) => !running(pid)));
    } finally {
      if (!pids.length && fs.existsSync(marker)) pids = JSON.parse(fs.readFileSync(marker, 'utf8'));
      if (pids[0] && pids.some(running)) {
        try {
          process.kill(-pids[0], 'SIGKILL');
        } catch {
          /* Group may have closed. */
        }
      }
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
}

const verifier = fileURLToPath(
  new URL('../../scripts/acceptance/verify-codex-mcp-startup-preflight.mjs', import.meta.url),
);

test('pre-aborted metadata inspection does not spawn the CLI', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-metadata-pre-aborted-'));
  const marker = path.join(cwd, 'pids');
  try {
    // A non-blocking fixture records every invocation, including unintended ones.
    fs.writeFileSync(
      path.join(cwd, 'codex'),
      `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.env.MARKER, 'started');`,
      { mode: 0o700 },
    );
    const result = await inspectCodexMcpStartup(['web_search="disabled"'], {
      cwd,
      env: { PATH: cwd, MARKER: marker },
      signal: AbortSignal.abort(),
    });
    assert.equal(result.reason, 'STRICT_STARTUP_CONFIG_UNAVAILABLE');
    assert.equal(fs.existsSync(marker), false);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(
    `metadata verifier cleans up its owned process group on caller ${signal}`,
    {
      skip: process.platform === 'win32',
    },
    async () => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-metadata-cancellation-'));
      const marker = path.join(cwd, 'pids');
      let caller;
      let pids = [];
      try {
        writeGroupFixture(cwd);
        caller = spawn(process.execPath, [verifier], {
          cwd,
          env: { PATH: cwd, TMPDIR: cwd, MARKER: marker },
          stdio: 'ignore',
        });
        const exited = once(caller, 'exit', { signal: AbortSignal.timeout(5000) });
        // Attach before waiting for the fixture so an early failure is never unhandled.
        void exited.catch(() => {});
        for (let i = 0; i < 200 && !fs.existsSync(marker) && caller.exitCode === null; i++)
          await delay(10);
        pids = JSON.parse(fs.readFileSync(marker, 'utf8'));
        assert(pids.every(running), 'fixture did not start both metadata processes');
        assert(caller.kill(signal));
        const [status, exitSignal] = await exited;
        for (let i = 0; i < 40 && pids.some(running); i++) await delay(10);
        assert(
          pids.every((pid) => !running(pid)),
          'caller left its metadata processes running',
        );
        assert.deepEqual([status, exitSignal], [128 + os.constants.signals[signal], null]);
        assert(!fs.readdirSync(cwd).some((name) => name.startsWith('bgk-mcp-startup-preflight-')));
      } finally {
        if (caller?.exitCode === null && caller.signalCode === null) caller.kill('SIGKILL');
        if (!pids.length && fs.existsSync(marker))
          pids = JSON.parse(fs.readFileSync(marker, 'utf8'));
        if (pids[0] && pids.some(running)) {
          try {
            process.kill(-pids[0], 'SIGKILL');
          } catch {
            /* Group may have closed. */
          }
        }
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    },
  );
}
