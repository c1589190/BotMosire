import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { cliSync, missingPiDependency, readStatus, setupPiWorkspace, startSupervisor, stopChild, waitFor, waitStatus } from './fixtures/pi-env.mjs';
import { supportsPiVersion } from '../dist/pi.js';
import { startPiProvider } from './fixtures/pi-provider.mjs';

test('Pi startup and host-prepare agree on supported stable releases', () => {
  const versions = ['1.9.9', '1.10.0', '1.10.23', '1.11.0', '1.11.9', '1.11.0-rc.1', '1.12.0', '2.0.0'];
  const expected = [false, true, true, true, true, false, false, false];
  assert.deepEqual(versions.map(supportsPiVersion), expected);
  const result = spawnSync('python3', ['-c', `
import json, sys
from types import SimpleNamespace
sys.path.insert(0, 'scripts')
from pi_upgrade import PiHosts
hosts = PiHosts.__new__(PiHosts)
hosts.s = SimpleNamespace(enqueue=lambda *args, **kwargs: True)
def accepted(version):
    try:
        return hosts.request(SimpleNamespace(command='host-prepare', version=version, nodeVersion='26.13.1', plugins={}))
    except ValueError:
        return False
print(json.dumps(list(map(accepted, sys.argv[1:]))))`, ...versions], { encoding: 'utf8', cwd: new URL('../', import.meta.url) });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), expected);
});

function syntheticSession(dir, options = {}) {
  const cwd = options.cwd ?? dir;
  const id = options.id ?? 'synthetic-session';
  const lines = [
    { type: 'session', version: 3, id, timestamp: new Date().toISOString(), cwd },
    { type: 'message', id: 'a1b2c3d4', parentId: null, timestamp: new Date().toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: Date.now() } },
    { type: 'message', id: 'b2c3d4e5', parentId: 'a1b2c3d4', timestamp: new Date().toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], stopReason: 'stop', timestamp: Date.now() } },
  ];
  const path = join(dir, `${id}.jsonl`);
  writeFileSync(path, lines.map(line => JSON.stringify(line)).join('\n') + '\n', { mode: 0o600 });
  return path;
}

test('Pi CLI arguments are explicit, additive to existing hosts, and diagnose bad sessions', () => {
  const root = mkdtempSync(join(tmpdir(), 'botmosire-pi-cli-'));
  try {
    for (const dir of ['run', 'agent', 'walk']) mkdirSync(join(root, dir), { mode: 0o700 });
    const session = syntheticSession(root, { cwd: root });
    const run = args => spawnSync(process.execPath, [new URL('../dist/cli.js', import.meta.url).pathname,
      '--data-dir', join(root, 'run'), ...args], { encoding: 'utf8', timeout: 8000 });

    const mixed = run(['run', '--dsh-session', 'dsh-native', '--pi-session', session]);
    assert.notEqual(mixed.status, 0);
    assert.match(mixed.stderr, /Select either --dsh-session or --pi-session/);

    const manual = run(['run', '--pi-session', session, '--manual-agent']);
    assert.notEqual(manual.status, 0);
    assert.match(manual.stderr, /Pi requires a persisted session/);

    const missingOption = run(['run', '--pi-bin', 'nonexistent']);
    assert.notEqual(missingOption.status, 0);
    assert.match(missingOption.stderr, /Pi options require --pi-session/);

    const missing = run(['run', '--pi-session', join(root, 'missing.jsonl')]);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /Pi session file not found/);

    const corrupt = join(root, 'corrupt.jsonl');
    writeFileSync(corrupt, '{"type":"session","id":"x","cwd":"' + root + '"}\nnot-json\n', { mode: 0o600 });
    const bad = run(['run', '--pi-session', corrupt]);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /corrupt|no persisted/);

    const empty = join(root, 'empty.jsonl');
    writeFileSync(empty, JSON.stringify({ type: 'session', version: 3, id: 'empty', cwd: root }) + '\n', { mode: 0o600 });
    const noConversation = run(['run', '--pi-session', empty]);
    assert.notEqual(noConversation.status, 0);
    assert.match(noConversation.stderr, /no persisted user or assistant message/);

    const oldBin = join(root, 'old-pi');
    writeFileSync(oldBin, '#!/bin/sh\necho 1.9.0\n', { mode: 0o755 });
    const version = run(['run', '--pi-session', session, '--pi-bin', oldBin, '--pi-cwd', root]);
    assert.notEqual(version.status, 0);
    assert.match(version.stderr, /Unsupported Pi version 1\.9\.0/);

    const goodBin = join(root, 'good-pi');
    writeFileSync(goodBin, '#!/bin/sh\necho 1.10.0\n', { mode: 0o755 });
    const mismatch = run(['run', '--pi-session', session, '--pi-cwd', join(root, 'walk'), '--pi-bin', goodBin]);
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, /working directory must match/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Pi bridge reload waits for the previous writer and reports persistent contention without starting a second writer',
  { skip: missingPiDependency(), timeout: 65000 }, async () => {
  const provider = await startPiProvider();
  let workspace;
  let supervisor;
  try {
    workspace = await setupPiWorkspace(provider.url);
    const { root, runtime, sessionFile, env } = workspace;
    const writer = join(workspace.sessions, `.${basename(sessionFile)}.botmosire.lock.writer`);
    const realTmux = spawnSync('which', ['tmux'], { encoding: 'utf8' }).stdout.trim();
    // Hold the real writer lock across new-session, after the old Pi has been stopped.
    writeFileSync(join(root, 'tmux'), `#!/bin/sh
if [ "$5" = new-session ] && [ -f "$LAB/hold" ]; then
  seconds=$(cat "$LAB/hold")
  rm "$LAB/hold"
  flock -w 1 "$WRITER" sh -c 'touch "$LAB/held"; sleep "$1"' sh "$seconds" </dev/null >/dev/null 2>&1 &
  while [ ! -e "$LAB/held" ]; do kill -0 "$!" || exit 1; sleep .01; done
fi
exec "$TMUX_BIN" "$@"
`, { mode: 0o700 });
    Object.assign(env, { PATH: `${root}:${env.PATH}`, LAB: root, WRITER: writer, TMUX_BIN: realTmux });
    supervisor = startSupervisor(workspace);
    const initial = await waitStatus(runtime, s => s.processes.agent.ready);
    async function reload(seconds) {
      const id = randomUUID();
      rmSync(join(root, 'held'), { force: true });
      writeFileSync(join(root, 'hold'), String(seconds));
      writeFileSync(join(runtime, 'maintenance.json'), JSON.stringify({ id, until: Date.now() + 40000 }));
      await waitStatus(runtime, s => s.maintenance?.id === id && !s.maintenance.draining);
      const result = cliSync(runtime, ['--reload-upgrade-bridge', id], { env, timeout: 28000 });
      assert.ok(existsSync(join(root, 'held')));
      return result;
    }
    const brief = await reload(0.6);
    assert.equal(brief.status, 0, brief.stderr);
    const next = await waitStatus(runtime, s => s.processes.agent.ready &&
      s.processes.agent.generation !== initial.processes.agent.generation);
    assert.equal(next.pid, initial.pid);
    assert.equal(next.inbox.binding.path, sessionFile);
    assert.equal(spawnSync('flock', ['-n', writer, 'true']).status, 1);
    const started = Date.now();
    const blocked = await reload(4);
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /writer lock/);
    assert.ok(Date.now() - started < 15000);
    assert.equal(spawnSync('flock', ['-n', writer, 'true']).status, 1);
    rmSync(join(runtime, 'maintenance.json'));
    await waitStatus(runtime, s => s.processes.agent.ready && s.processes.agent.generation !== next.processes.agent.generation);
    provider.enqueue({ text: 'Recovered after contention' });
    assert.equal(cliSync(runtime, ['mock', 'publish', 'after-lock', 'follow-up']).status, 0);
    await waitStatus(runtime, s => s.inbox.completed === 1);
    assert.ok(readFileSync(sessionFile, 'utf8').includes('Recovered after contention'));
  } finally {
    await stopChild(supervisor?.child);
    workspace?.cleanup();
    await provider.close();
  }
});

test('Pi runtime binds, delivers, adopts after supervisor loss, recovers crashes, and releases locks',
  { skip: missingPiDependency(), timeout: 90000 }, async () => {
  const provider = await startPiProvider();
  let workspace;
  let supervisor;
  try {
    workspace = await setupPiWorkspace(provider.url);
    supervisor = startSupervisor(workspace);
    provider.requests.length = 0;
    const initial = await waitStatus(workspace.runtime, s => s.host === 'pi' && s.processes?.agent?.ready &&
      s.inbox?.binding?.key === 'pi:pi-test-session' && s.processes?.inbox?.ready, 'Pi startup');
    assert.equal(initial.host, 'pi');
    assert.equal(initial.processes.agent.host.kind, 'pi');
    assert.equal(initial.processes.agent.launch.cwd, workspace.cwd);
    assert.equal(initial.inbox.binding.host, 'pi');
    assert.equal(initial.inbox.binding.nativeId, 'pi-test-session');
    assert.equal(initial.inbox.binding.path, workspace.sessionFile);
    assert.ok(initial.processes.agent.report.tools.includes('bm_harness_status'));
    assert.ok(initial.processes.agent.report.tools.includes('bm_debug_reply'));
    assert.deepEqual(initial.processes.agent.report.model.next, { provider: 'mock', model: 'mock-model' });
    const firstPid = initial.processes.agent.pid;
    const firstTmux = initial.processes.agent.tmuxPid;
    const firstGeneration = initial.processes.agent.generation;
    assert.ok(firstPid > 1 && firstTmux > 1);

    // A second data directory cannot bind the same Pi session file.
    mkdirSync(workspace.runtime2, { recursive: true, mode: 0o700 });
    chmodSync(workspace.runtime2, 0o700);
    const tryDuplicate = () => cliSync(workspace.runtime2, ['run', '--pi-session', workspace.sessionFile,
      '--pi-agent-dir', workspace.agentDir, '--pi-cwd', workspace.cwd, '--pi-bin', 'pi'], {
      env: workspace.env, cwd: workspace.root, timeout: 8000,
    });
    const duplicate = tryDuplicate();
    assert.notEqual(duplicate.status, 0);
    assert.match(duplicate.stderr, /Runtime already owned/);

    const published = cliSync(workspace.runtime, ['mock', 'publish', 'pi-evt-1', 'Hello from Inbox']);
    assert.equal(published.status, 0, published.stderr);
    const completed = await waitStatus(workspace.runtime, s => s.inbox?.completed === 1, 'first Pi batch');
    assert.equal(completed.inbox.lastFinished.outcome, 'completed');
    assert.equal(completed.inbox.binding.key, 'pi:pi-test-session');
    assert.equal(provider.requests.length, 1);
    const firstRequest = provider.requests[0].body;
    assert.ok(firstRequest.messages.some(message => JSON.stringify(message.content).includes('Hello from Inbox')));
    assert.ok(firstRequest.tools.some(tool => tool.function.name === 'bm_harness_status'));
    assert.ok(firstRequest.tools.some(tool => tool.function.name === 'bm_qq_send'));
    const sessionRaw = readFileSync(workspace.sessionFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const inboxEntry = sessionRaw.find(entry => entry.type === 'custom_message' && entry.customType === 'botmosire-inbox');
    assert.equal(inboxEntry.details.batchId, completed.inbox.lastFinished.id);
    assert.equal(inboxEntry.details.recovery, 0);
    assert.equal(inboxEntry.display, true);
    assert.equal(sessionRaw.find(entry => entry.type === 'custom' && entry.customType === 'botmosire-turn').data.outcome, 'completed');
    const evidence = JSON.parse(readFileSync(join(workspace.runtime, 'pi-evidence',
      `${completed.inbox.lastFinished.id}-0.json`), 'utf8'));
    assert.equal(evidence.outcome, 'completed');

    // Native tool calls share the existing dispatcher and terminal evidence records the operation.
    provider.enqueue({ toolCalls: [{ id: 'call_status', name: 'bm_harness_status', args: {} }] });
    provider.enqueue({ text: 'Tool finished' });
    cliSync(workspace.runtime, ['mock', 'publish', 'pi-evt-2', 'Check status through a tool']);
    const withTool = await waitStatus(workspace.runtime, s => s.inbox?.completed === 2, 'Pi tool batch');
    assert.equal(provider.requests.length, 3);
    assert.ok(provider.requests[2].body.messages.some(message => message.role === 'tool'));
    assert.match(JSON.stringify(provider.requests[2].body.messages), /responsiveness/);
    const sessionWithTool = readFileSync(workspace.sessionFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const terminalWithTool = sessionWithTool.findLast(entry => entry.type === 'custom' && entry.customType === 'botmosire-turn');
    assert.ok(terminalWithTool.data.tools.some(tool => tool.name === 'bm_harness_status'));
    assert.equal(withTool.inbox.lastFinished.outcome, 'completed');

    // SIGKILL the supervisor: Pi stays alive and is adopted without a second writer.
    await stopChild(supervisor.child, 'SIGKILL');
    assert.ok(readStatus(workspace.runtime));
    assert.equal(spawnSync('kill', ['-0', String(firstPid)]).status, 0);
    const orphanDuplicate = tryDuplicate();
    assert.equal(orphanDuplicate.status, 1, orphanDuplicate.stderr);
    assert.match(orphanDuplicate.stderr, /Runtime already owned/);
    supervisor = startSupervisor(workspace);
    const adopted = await waitStatus(workspace.runtime, s => s.pid === supervisor.child.pid &&
      s.processes?.agent?.ready, 'Supervisor adoption');
    assert.equal(adopted.processes.agent.pid, firstPid);
    assert.equal(adopted.processes.agent.tmuxPid, firstTmux);
    assert.equal(adopted.processes.agent.generation, firstGeneration);
    provider.enqueue({ text: 'After adoption' });
    cliSync(workspace.runtime, ['mock', 'publish', 'pi-evt-3', 'Adopted inbox message']);
    await waitStatus(workspace.runtime, s => s.inbox?.completed === 3, 'post-adoption delivery');
    const afterAdopt = readFileSync(workspace.sessionFile, 'utf8').trim().split('\n')
      .filter(line => JSON.parse(line).type === 'custom_message' && JSON.parse(line).lastLine !== true)
      .map(line => JSON.parse(line)).filter(entry => entry.customType === 'botmosire-inbox');
    assert.equal(afterAdopt.length, 3, 'adopted Pi must not duplicate the frozen batch');

    // Killing the Pi process itself restarts a fresh generation.
    const crashTarget = readStatus(workspace.runtime).processes.agent.pid;
    process.kill(crashTarget, 'SIGKILL');
    const recovered = await waitStatus(workspace.runtime, s => s.processes?.agent?.ready &&
      s.processes.agent.pid !== crashTarget && s.processes.agent.generation !== firstGeneration, 'Pi crash recovery');
    assert.ok(recovered.processes.agent.recovery.count >= 1);
    provider.enqueue({ text: 'After crash' });
    cliSync(workspace.runtime, ['mock', 'publish', 'pi-evt-4', 'After crash message']);
    await waitStatus(workspace.runtime, s => s.inbox?.completed === 4, 'post-crash delivery');

    // Graceful shutdown stops the private tmux server and releases the session lock.
    const stopTarget = recovered.processes.agent.pid;
    await stopChild(supervisor.child, 'SIGTERM');
    assert.equal(spawnSync('kill', ['-0', String(stopTarget)]).status === 0 && !readFileSync(`/proc/${stopTarget}/stat`, 'utf8'), false);
    const stopped = readStatus(workspace.runtime);
    assert.equal(stopped.state, 'stopped');
    assert.equal(existsSync(join(workspace.runtime, 'pi-tmux.sock')), false);
    assert.notEqual(spawnSync('tmux', ['-S', join(workspace.runtime, 'pi-tmux.sock'),
      '-f', '/dev/null', 'list-sessions'], { encoding: 'utf8' }).status, 0);
    const server2 = startSupervisor(workspace, [], workspace.runtime2);
    try {
      await waitStatus(workspace.runtime2, s => s.processes?.agent?.ready, 'second data directory after stop', 25000);
    } finally {
      await stopChild(server2.child, 'SIGTERM');
    }
    supervisor = undefined;
  } finally {
    await stopChild(supervisor?.child);
    await provider.close();
    workspace?.cleanup();
  }
});
