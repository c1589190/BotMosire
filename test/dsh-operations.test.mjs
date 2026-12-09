import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const host = fileURLToPath(new URL('./fixtures/dsh-web.mjs', import.meta.url));
const execute = promisify(execFile);

test('DSH restarts drain a live turn, preserve sources, and recover a failed preset', { timeout: 25000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'botmosire-dsh-operations-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const runtime = join(root, 'run');
  mkdirSync(bin);
  symlinkSync(host, join(bin, 'dsh'));
  const env = { ...process.env, PATH: bin + ':' + process.env.PATH };
  const args = [cli, '--data-dir', runtime];
  const supervisor = spawn(process.execPath, [...args, 'run', '--dsh-home', home, '--dsh-session', 'operations-session'],
    { env, stdio: 'ignore' });

  async function cliCall(...command) {
    const { stdout } = await execute(process.execPath, [...args, ...command], { env, timeout: 5000 });
    return JSON.parse(stdout);
  }

  async function wait(check) {
    for (let i = 0; i < 180; i++) {
      let value;
      try { value = await check(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (value) return value;
      await delay(45);
    }
    assert.fail('DSH operation did not reach its expected state');
  }

  const status = () => JSON.parse(readFileSync(join(runtime, 'status.json'), 'utf8'));
  const receipt = id => JSON.parse(readFileSync(join(runtime, 'dsh-operations', id + '.json'), 'utf8'));
  const settled = (id, expected) => wait(() => receipt(id).state === expected && receipt(id));
  try {
    const before = await wait(() => status().processes.agent?.ready && status());
    const inventory = await cliCall('harness', 'preset', 'list');
    assert.equal(inventory.preset, 'standard');
    assert.equal(inventory.presets.find(row => row.id === 'broken').available, false);
    await assert.rejects(cliCall('harness', 'preset', 'use', 'broken'), /missing or unavailable/);

    await cliCall('mock', 'publish', 'before', 'finish the active turn');
    await wait(() => status().processes.agent?.report?.busy && status().inbox.active?.acceptedAt);
    const id = randomUUID();
    const accepted = await cliCall('harness', 'restart', id);
    assert.equal(accepted.state, 'QUEUED');
    await wait(() => receipt(id).state === 'DRAINING');
    assert.equal(status().processes.agent.generation, before.processes.agent.generation);
    await cliCall('mock', 'publish', 'during', 'incoming during maintenance');
    await wait(() => status().inbox.queued === 1 && status().maintenance?.id === id);
    writeFileSync(join(home, 'finish'), '');

    const restarted = await settled(id, 'SUCCEEDED');
    const after = await wait(() => !status().maintenance && status().inbox.completed === 2 && status());
    assert.equal(restarted.sessionId, 'operations-session');
    assert.notEqual(restarted.generation, before.processes.agent.generation);
    assert.equal(after.pid, before.pid);
    assert.equal(after.processes.source.pid, before.processes.source.pid);
    assert.deepEqual(await cliCall('harness', 'restart', id), restarted);
    assert.deepEqual(await cliCall('harness', 'operation', id), restarted);

    const catalog = await wait(async () => {
      const result = await cliCall('memory', 'context');
      return result.entries.filter(entry => entry.kind === 'user').length === 2 && result;
    });
    const first = await cliCall('memory', 'context', JSON.stringify({ view: catalog.entries[0].seq }));
    assert.equal(first.session, 'operations-session');
    assert.match(first.text, /finish the active turn/);

    const change = await cliCall('harness', 'preset', 'use', 'cordis');
    await settled(change.id, 'SUCCEEDED');
    assert.equal((await cliCall('harness', 'preset', 'list')).preset, 'cordis');
    const failed = await cliCall('harness', 'preset', 'use', 'fails-after-restart');
    await settled(failed.id, 'ROLLED_BACK');
    assert.equal((await cliCall('harness', 'preset', 'list')).preset, 'cordis');
    const reset = await cliCall('harness', 'preset', 'reset');
    await settled(reset.id, 'SUCCEEDED');
    const effective = await cliCall('harness', 'preset', 'list');
    assert.equal(effective.nativePreset, 'standard');
    assert.equal(effective.preset, 'standard');
    assert.deepEqual(await cliCall('memory', 'context', JSON.stringify({ view: first.seq })), first);
  } finally {
    if (supervisor.exitCode === null && supervisor.signalCode === null) {
      const terminated = once(supervisor, 'exit', { signal: AbortSignal.timeout(5000) });
      supervisor.kill('SIGTERM');
      try { await terminated; }
      finally { if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.kill('SIGKILL'); }
    }
    rmSync(root, { recursive: true, force: true });
  }
});
