import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, cpSync, rmSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const bins = process.env.BM_DSH_TEST_BINS?.split(':');
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fixture = fileURLToPath(new URL('../scripts/dsh-offline.cjs', import.meta.url));

test('DSH Web restores an older session and completes an offline tool turn', { skip: !bins, timeout: 120000 }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'bm-live-'));
  const seed = join(cwd, 'seed');
  const env = { HOME: cwd, PATH: process.env.PATH, DSH_HOME: seed, NODE_OPTIONS: '--require=' + fixture };
  try {
    // No credentials. Headless writes a real session before its first request fails.
    const result = spawnSync(bins[0], ['headless', '--json', 'seed'], { cwd, env, encoding: 'utf8', timeout: 20000 });
    const id = JSON.parse(result.stdout.split('\n').find(line => line.includes('"type":"session"')) ?? '{}').sessionId;
    assert.ok(id, result.stderr);
    for (const [index, bin] of bins.entries()) {
      const home = join(cwd, String(index));
      const dir = home + '-run';
      mkdirSync(home, { mode: 0o700 });
      cpSync(join(seed, 'sessions'), join(home, 'sessions'), { recursive: true });
      const args = [cli, '--data-dir', dir];
      const child = spawn(process.execPath, [...args, 'run', '--dsh-session', id, '--dsh-home', home, '--dsh-port', '0'],
        { cwd, env: { ...env, PATH: dirname(bin) + ':' + env.PATH, DEEPSEEK_API_KEY: 'mock', BM_TEST_RETRY: '1' }, stdio: 'ignore' });
      const exit = once(child, 'exit');
      async function until(check) {
        let status;
        for (let attempt = 0; attempt < 300 && child.exitCode === null; attempt++) {
          try { status = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')); }
          catch (e) { if (e.code !== 'ENOENT') throw e; }
          if (status && check(status)) return status;
          await delay(100);
        }
        assert.fail(JSON.stringify([bin, status?.lastError, status?.processes.agent.report]));
      }
      try {
        await until(s => s.processes.agent.report?.managementProbe === 'passed');
        const publish = spawnSync(process.execPath, [...args, 'mock', 'publish', 'one', 'hello'], { cwd, env, timeout: 10000 });
        assert.equal(publish.status, 0);
        const status = await until(s => s.inbox?.completed === 1 && s.modelRecovery.routes[0]?.completed === 1);
        assert.equal(status.inbox.lastFinished.outcome, 'completed');
        assert.equal(status.modelRecovery.routes[0].toolErrors, 0);
        assert.equal(status.modelRecovery.routes[0].successful, 2);
        assert.equal(status.modelRecovery.routes[0].attempts, 3);
      } finally {
        child.kill();
        await exit;
      }
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
