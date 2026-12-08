import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

test('the CLI preserves batches across Agent loss and independent supervisor restarts', { timeout: 25000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmosire-test-'));
  const children = [];
  let logs = '';

  function start() {
    const child = spawn(process.execPath, [cli, '--data-dir', dir, 'run', '--manual-agent'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', chunk => { logs += chunk; });
    child.stderr.on('data', chunk => { logs += chunk; });
    children.push(child);
    return child;
  }

  async function invoke(...args) {
    const output = join(dir, 'cli-output');
    const fd = openSync(output, 'w');
    let child;
    try {
      child = spawn(process.execPath, [cli, '--data-dir', dir, ...args], {
        stdio: ['ignore', fd, fd],
      });
    } finally {
      closeSync(fd);
    }
    let code;
    try {
      [code] = await once(child, 'exit', { signal: AbortSignal.timeout(12000) });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    const result = readFileSync(output, 'utf8');
    if (code !== 0) throw new Error(result);
    return JSON.parse(result);
  }

  async function statusWhen(predicate) {
    for (let attempt = 0; attempt < 120; attempt++) {
      try {
        const status = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'));
        if (predicate(status)) return status;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await delay(50);
    }
    assert.fail(`Timed out waiting for runtime status\n${logs}`);
  }

  async function stop(child, signal = 'SIGTERM') {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const result = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
    child.kill(signal);
    return result;
  }

  try {
    const supervisor = start();
    const initial = await statusWhen(s => s.pid === supervisor.pid && Object.values(s.processes).every(p => p?.ready));
    assert.equal((await invoke('status')).instance, initial.instance);
    await assert.rejects(invoke('run'), /Runtime already owned/);
    assert.deepEqual(await invoke('mock', 'tool', 'mock.info'), { source: 'mock', tool: 'mock.info', status: 'ready' });

    const first = await invoke('mock', 'publish', 'first', 'first event');
    assert.deepEqual(await invoke('mock', 'publish', 'first', 'duplicate'), { sequence: first.sequence, duplicate: true });
    const before = await statusWhen(s => s.inbox?.active?.acceptedAt);
    const batch = before.inbox.active;
    assert.equal(batch.count, 1);
    await invoke('mock', 'publish', 'late', 'arrived after batch freeze');
    const queued = await statusWhen(s => s.inbox?.queued === 1);
    assert.equal(queued.inbox.active.count, 1);
    assert.equal(queued.inbox.messages, 2);

    process.kill(before.processes.agent.pid, 'SIGKILL');
    const recovered = await statusWhen(s => s.processes.agent?.ready &&
      s.processes.agent.generation !== before.processes.agent.generation &&
      s.inbox?.active?.acceptedAt === batch.acceptedAt &&
      s.agentRun?.id === batch.id);
    assert.equal(recovered.inbox.active.id, batch.id);
    assert.equal(recovered.processes.source.pid, initial.processes.source.pid);
    assert.equal(recovered.processes.inbox.pid, initial.processes.inbox.pid);
    assert.equal((await invoke('mock', 'finish')).batchId, batch.id);

    const next = await statusWhen(s => s.inbox?.active?.acceptedAt && s.inbox.completed === 1);
    assert.notEqual(next.inbox.active.id, batch.id);
    await invoke('mock', 'agent-stop');
    await statusWhen(s => !s.processes.agent && s.agentEnabled === false);
    await invoke('mock', 'publish', 'offline', 'arrived while Agent stopped');
    await statusWhen(s => s.inbox?.queued === 1);
    await invoke('mock', 'agent-start');
    await statusWhen(s => s.processes.agent?.ready && s.inbox?.active?.id === next.inbox.active.id);

    assert.deepEqual(await stop(supervisor, 'SIGKILL'), [null, 'SIGKILL']);
    const restarted = start();
    const restored = await statusWhen(s => s.instance !== initial.instance && s.processes.agent?.ready &&
      s.agentRun?.id === next.inbox.active.id && s.inbox?.active?.id === next.inbox.active.id);
    assert.equal(restored.inbox.queued, 1);
    assert.equal((await invoke('mock', 'finish')).batchId, next.inbox.active.id);
    await statusWhen(s => s.inbox?.active?.acceptedAt && s.inbox.completed === 2);
    await invoke('mock', 'finish');
    await statusWhen(s => s.inbox?.completed === 3 && s.inbox.active === null);
    assert.deepEqual(await stop(restarted), [0, null]);
    const stopped = await statusWhen(s => s.state === 'stopped');
    assert.ok(Object.values(stopped.processes).every(p => p === null));
  } finally {
    for (const child of children) {
      try {
        await stop(child);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
