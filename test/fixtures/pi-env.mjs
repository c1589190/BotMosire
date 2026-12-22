import { supportedPiVersions, supportsPiVersion } from '../../dist/pi.js';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));

export function missingPiDependency() {
  const pi = spawnSync('pi', ['--version'], { timeout: 5000, encoding: 'utf8' });
  if (pi.error || pi.status !== 0) return 'Pi CLI is not installed';
  const version = (pi.stdout.trim() || pi.stderr.trim()).replace(/^v/, '');
  if (!supportsPiVersion(version)) return `Pi ${supportedPiVersions} is required, found ${version}`;
  const tmux = spawnSync('tmux', ['-V'], { timeout: 3000, encoding: 'utf8' });
  if (tmux.error || tmux.status !== 0) return 'tmux is not installed';
  return undefined;
}

export async function setupPiWorkspace(providerUrl, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'botmosire-pi-test-'));
  const home = join(root, 'home');
  const cwd = join(root, 'cwd');
  const agentDir = join(root, 'agent');
  const sessions = join(root, 'sessions');
  const runtime = join(root, 'runtime');
  for (const dir of [root, home, cwd, agentDir, sessions, runtime]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
    providers: {
      mock: {
        name: 'Mock', baseUrl: providerUrl + '/v1', apiKey: 'mock-key', api: 'openai-completions',
        models: [{ id: 'mock-model', name: 'Mock Model', reasoning: false, input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
      },
    },
  }));
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
    defaultProvider: 'mock', defaultModel: 'mock-model', quietStartup: true,
    retry: options.retry ?? { enabled: false },
    ...(options.settings ?? {}),
  }));
  const sessionId = options.sessionId ?? 'pi-test-session';
  const env = { ...process.env, HOME: home, PATH: process.env.PATH ?? '/usr/bin:/bin' };
  delete env.TMUX;
  delete env.TMUX_PANE;
  const seeded = await new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn('pi', ['--agent-dir', agentDir, '--session-dir', sessions, '--session-id', sessionId,
      '--approve', '-p', options.seed ?? 'Seed message', '--offline'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish({ status: null, stdout, stderr: stderr + 'seed timed out' }); }, 20000);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', error => finish({ status: null, stdout, stderr: stderr + error.message }));
    child.once('exit', status => finish({ status, stdout, stderr }));
  });
  if (seeded.status !== 0) {
    throw new Error(`Could not seed Pi session: ${seeded.stderr || seeded.stdout}`);
  }
  const file = readdirSync(sessions).find(name => name.endsWith(`_${sessionId}.jsonl`));
  if (!file) throw new Error('Seed Pi session file was not created');
  const sessionFile = join(sessions, file);
  return {
    root, home, cwd, agentDir, sessions, runtime, sessionId, sessionFile, env,
    // A second runtime directory proves cross-data-dir session locking.
    runtime2: join(root, 'runtime2'),
    cleanup() {
      try { spawnSync('tmux', ['-S', join(runtime, 'pi-tmux.sock'), '-f', '/dev/null', 'kill-server'], { timeout: 2000 }); } catch {}
      try { spawnSync('tmux', ['-S', join(root, 'runtime2', 'pi-tmux.sock'), '-f', '/dev/null', 'kill-server'], { timeout: 2000 }); } catch {}
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function startSupervisor(workspace, extra = [], runtime = workspace.runtime) {
  let log = '';
  const child = spawn(process.execPath, [cli, '--data-dir', runtime, 'run',
    '--pi-session', workspace.sessionFile, '--pi-agent-dir', workspace.agentDir,
    '--pi-cwd', workspace.cwd, '--pi-bin', 'pi', ...extra], {
    cwd: workspace.root, env: workspace.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  return { child, log: () => log };
}

export async function waitFor(check, label = 'condition', timeout = 20000, interval = 50) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) { lastError = error; }
    await delay(interval);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

export function readStatus(runtime) {
  return JSON.parse(readFileSync(join(runtime, 'status.json'), 'utf8'));
}

export async function waitStatus(runtime, predicate, label = 'runtime status', timeout = 20000) {
  return await waitFor(() => {
    const status = readStatus(runtime);
    return predicate(status) ? status : undefined;
  }, label, timeout, 55);
}

export async function stopChild(child, signal = 'SIGTERM', timeout = 8000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise(resolve => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      resolve();
    }, timeout);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill(signal); } catch { clearTimeout(timer); resolve(); }
  });
}

export function cliSync(runtime, args, options = {}) {
  return spawnSync(process.execPath, [cli, '--data-dir', runtime, ...args], {
    encoding: 'utf8', timeout: options.timeout ?? 15000, env: options.env ?? process.env, cwd: options.cwd,
  });
}

export function cliJson(runtime, args, options = {}) {
  const result = cliSync(runtime, args, options);
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || `CLI exited ${result.status}`);
  return JSON.parse(result.stdout);
}
