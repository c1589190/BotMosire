import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { cli, missingPiDependency, readStatus, setupPiWorkspace, startSupervisor, stopChild, waitStatus } from './fixtures/pi-env.mjs';
import { startPiProvider } from './fixtures/pi-provider.mjs';

function tmux(workspace, args, runtime = workspace.runtime) {
  return spawnSync('tmux', ['-S', `${runtime}/pi-tmux.sock`, '-f', '/dev/null', ...args], {
    encoding: 'utf8', env: workspace.env, timeout: 5000,
  });
}

function sendLine(workspace, text) {
  const literal = tmux(workspace, ['send-keys', '-t', 'botmosire-pi', '-l', text]);
  assert.equal(literal.status, 0, literal.stderr);
  const enter = tmux(workspace, ['send-keys', '-t', 'botmosire-pi', 'Enter']);
  assert.equal(enter.status, 0, enter.stderr);
}

test('real Pi TUI attaches and detaches without affecting the host, protects its binding, reloads once, and restarts after /quit',
  { skip: missingPiDependency(), timeout: 90000 }, async () => {
  const provider = await startPiProvider();
  let workspace;
  let supervisor;
  try {
    workspace = await setupPiWorkspace(provider.url, { sessionId: 'pi-tui' });
    provider.requests.length = 0;
    supervisor = startSupervisor(workspace);
    const initial = await waitStatus(workspace.runtime, s => s.processes?.agent?.ready &&
      s.processes?.inbox?.ready, 'Pi TUI startup');
    const initialPid = initial.processes.agent.pid;
    const initialGeneration = initial.processes.agent.generation;
    const initialSession = workspace.sessionFile;
    await delay(700);

    const scriptAvailable = spawnSync('script', ['--version'], { timeout: 3000 }).status === 0;
    if (scriptAvailable) {
      const attach = spawn('script', ['-qec',
        `${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} --data-dir ${JSON.stringify(workspace.runtime)} pi attach`,
        '/dev/null'], { stdio: ['pipe', 'ignore', 'ignore'], env: workspace.env });
      try {
        let client = '';
        for (let attempt = 0; attempt < 30 && !client; attempt++) {
          await delay(150);
          client = tmux(workspace, ['list-clients']).stdout.trim();
        }
        assert.match(client, /botmosire-pi/);
        const attached = readStatus(workspace.runtime);
        assert.equal(attached.processes.agent.pid, initialPid);
        assert.equal(attached.processes.agent.generation, initialGeneration);
        assert.equal(tmux(workspace, ['detach-client', '-s', 'botmosire-pi']).status, 0);
        const exitCode = await new Promise(resolve => {
          const timer = setTimeout(() => { attach.kill('SIGKILL'); resolve(null); }, 4000);
          attach.once('exit', code => { clearTimeout(timer); resolve(code); });
        });
        assert.equal(exitCode, 0);
      } finally {
        try { attach.stdin.end(); } catch { /* Already closed. */ }
        if (attach.exitCode === null && attach.signalCode === null) attach.kill('SIGKILL');
      }
      await delay(200);
      const detached = readStatus(workspace.runtime);
      assert.equal(detached.processes.agent.pid, initialPid);
      assert.equal(detached.processes.agent.generation, initialGeneration);
      assert.equal(tmux(workspace, ['list-clients']).stdout.trim(), '');
    }

    // Binding-changing session commands are cancelled and reported.
    sendLine(workspace, '/new');
    const blocked = await waitStatus(workspace.runtime,
      s => s.processes?.agent?.lastViolation?.code === 'SESSION_SWITCH_BLOCKED', 'session switch block');
    assert.equal(blocked.processes.agent.pid, initialPid);
    assert.equal(blocked.processes.agent.report.ready, true);
    assert.equal(blocked.inbox.binding.path, initialSession);
    assert.equal(blocked.inbox.binding.nativeId, 'pi-tui');

    // Seed a second selectable session in Pi's default workspace directory.
    const sessions = join(workspace.agentDir, 'sessions', `--${workspace.cwd.slice(1).replaceAll('/', '-')}--`);
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, 'other.jsonl'), readFileSync(initialSession, 'utf8')
      .replace('"pi-tui"', '"other"').replace('Seed message', 'Other session'));
    for (const [command, keys, code] of [
      ['/clone', [], 'SESSION_FORK_BLOCKED'],
      ['/fork', ['Enter'], 'SESSION_FORK_BLOCKED'],
      ['/tree', ['Up', 'Enter', 'Enter'], 'SESSION_TREE_BLOCKED'],
      ['/resume', ['Enter'], 'SESSION_SWITCH_BLOCKED'],
    ]) {
      const previous = readStatus(workspace.runtime).processes.agent.lastViolation.at;
      sendLine(workspace, command);
      for (const key of keys) {
        await delay(450);
        assert.equal(tmux(workspace, ['send-keys', '-t', 'botmosire-pi', key]).status, 0);
      }
      const protectedState = await waitStatus(workspace.runtime, s => {
        const event = s.processes?.agent?.lastViolation;
        return event?.at > previous && event.code === code;
      }, command + ' protection', 6000);
      assert.equal(protectedState.processes.agent.pid, initialPid);
      assert.equal(protectedState.processes.agent.report.sessionId, 'pi-tui');
    }

    // /reload disposes the old extension instance and subscribes exactly one replacement.
    const beforeReload = readStatus(workspace.runtime).processes.agent.report.extensionGeneration;
    sendLine(workspace, '/reload');
    const reloaded = await waitStatus(workspace.runtime, s => s.processes?.agent?.ready &&
      s.processes.agent.report.extensionGeneration !== beforeReload, 'Pi extension reload');
    assert.equal(reloaded.processes.agent.pid, initialPid);
    assert.equal(reloaded.processes.agent.report.tools.length, initial.processes.agent.report.tools.length);
    provider.enqueue({ text: 'After reload' });
    const published = spawnSync(process.execPath, [cli, '--data-dir', workspace.runtime, 'mock', 'publish',
      'tui-reload', 'Message after reload'], { encoding: 'utf8', env: workspace.env, timeout: 12000 });
    assert.equal(published.status, 0, published.stderr);
    await waitStatus(workspace.runtime, s => s.inbox?.completed === 1, 'delivery after reload');

    // /quit ends the Pi process; the supervisor starts a fresh generation on the same bound session.
    sendLine(workspace, '/quit');
    const restarted = await waitStatus(workspace.runtime, s => s.processes?.agent?.ready &&
      s.processes.agent.generation !== initialGeneration && s.processes.agent.pid !== initialPid, 'restart after /quit', 25000);
    assert.equal(restarted.inbox.binding.path, initialSession);
    assert.equal(restarted.inbox.binding.nativeId, 'pi-tui');
    assert.ok(restarted.processes.agent.recovery.count >= 1);
    provider.enqueue({ text: 'After quit restart' });
    const published2 = spawnSync(process.execPath, [cli, '--data-dir', workspace.runtime, 'mock', 'publish',
      'tui-quit', 'Message after quit'], { encoding: 'utf8', env: workspace.env, timeout: 12000 });
    assert.equal(published2.status, 0, published2.stderr);
    await waitStatus(workspace.runtime, s => s.inbox?.completed === 2, 'delivery after quit restart');
  } finally {
    await stopChild(supervisor?.child);
    await provider.close();
    workspace?.cleanup();
  }
});
