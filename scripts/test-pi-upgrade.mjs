// Opt-in integration test. Requires Linux user systemd, pnpm, tmux and registry access.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { cli, cliJson, setupPiWorkspace, waitFor, waitStatus } from '../test/fixtures/pi-env.mjs';
import { startPiProvider } from '../test/fixtures/pi-provider.mjs';

const [version = '1.11.0', nodeVersion = process.versions.node] = process.argv.slice(2);
const previous = execFileSync('pi', ['--version'], { encoding: 'utf8' }).trim();
assert.notEqual(previous, version, 'Put the old pi executable first on PATH');
const unit = `bm-pi-test-${randomUUID()}.service`;
const provider = await startPiProvider();
let w;
try {
  w = await setupPiWorkspace(provider.url);
  provider.requests.length = 0;
  const settings = join(w.root, 'runtime.json');
  writeFileSync(settings, JSON.stringify({ node: process.execPath, release: dirname(dirname(cli)), session: w.sessionId }));
  writeFileSync(join(w.runtime, 'upgrade.json'), JSON.stringify({ host: 'pi', service: unit,
    runtimeSettings: settings, releaseRoot: join(w.root, 'releases') }));
  const command = (...args) => cliJson(w.runtime, args);
  async function upgrade(phase, expected, ...args) {
    const { id } = command('upgrade', phase, ...args);
    console.log(phase, id);
    const deadline = Date.now() + 240000;
    while (Date.now() < deadline) {
      await delay(400);
      const result = command('upgrade', 'status', id);
      if (result.state === expected) {
        // Each upgrade operation also publishes a separate Inbox notification.
        await waitFor(() => provider.requests.some(r => JSON.stringify(r.body.messages.at(-1)).includes(id)), `${phase} notification`);
        await waitStatus(w.runtime, s => !s.inbox.active && s.inbox.completed === provider.requests.length, `${phase} settled`);
        return result;
      }
      if (result.finishedAt || /FAILED|ROLLED_BACK/.test(result.state)) throw new Error(JSON.stringify(result));
    }
    throw new Error(`Timed out waiting for ${phase}`);
  }
  function ready(oldPid) {
    return waitStatus(w.runtime, s => s.pid !== oldPid && s.processes.agent.ready &&
      s.processes.agent.report.sessionId === w.sessionId && s.inbox.binding.path === w.sessionFile && !s.maintenance);
  }
  function publish(n, delayMs = 0) {
    provider.enqueue({ text: `response-${n}`, delayMs });
    command('mock', 'publish', `test-${n}`, `message-${n}`);
  }
  async function delivered(n) {
    await waitStatus(w.runtime, s => !s.inbox.active && s.inbox.completed === provider.requests.length &&
      readFileSync(w.sessionFile, 'utf8').includes(`response-${n}`), `delivery ${n}`);
    const messages = provider.requests.map(r => JSON.stringify(r.body.messages.at(-1)));
    for (let i = 1; i <= n; i++) assert.equal(messages.filter(m => m.includes(`message-${i}`)).length, 1);
  }
  execFileSync('systemd-run', ['--user', '--collect', '--unit', unit, `--setenv=PATH=${w.env.PATH}`,
    `--setenv=HOME=${w.home}`, process.execPath, cli, '--data-dir', w.runtime, 'run', '--pi-session', w.sessionFile,
    '--pi-agent-dir', w.agentDir, '--pi-bin', 'pi']);
  const before = await ready();
  const candidate = await upgrade('host-prepare', 'PREPARED', version, nodeVersion);
  publish(1, 3500);
  await waitFor(() => provider.requests.length === 2);
  const switching = upgrade('host-switch', 'SUCCEEDED', candidate.candidate);
  await waitStatus(w.runtime, s => s.maintenance?.draining && s.inbox.active, 'draining active batch');
  await switching;
  const after = await ready();
  assert.equal(after.pid, before.pid);
  assert.notEqual(after.processes.agent.pid, before.processes.agent.pid);
  assert.equal(after.processes.agent.launch.bin, candidate.host.bin);
  await delivered(1);
  publish(2);
  await delivered(2);
  execFileSync('systemctl', ['--user', 'restart', unit]);
  const cold = await ready(after.pid);
  assert.equal(cold.processes.agent.launch.bin, candidate.host.bin);
  publish(3);
  await delivered(3);
  await upgrade('host-rollback', 'SUCCEEDED');
  const restored = await ready();
  assert.equal(restored.pid, cold.pid);
  assert.equal(restored.processes.agent.launch.bin, before.processes.agent.launch.bin);
  publish(4);
  await delivered(4);
  console.log(`${previous} -> ${version} -> service restart -> ${previous}, four deliveries verified`);
} catch (error) {
  console.error('Latest prompts:', provider.requests.map(r => JSON.stringify(r.body.messages.at(-1)).slice(-300)));
  throw error;
} finally {
  spawnSync('systemctl', ['--user', 'stop', unit]);
  w?.cleanup();
  await provider.close();
}
