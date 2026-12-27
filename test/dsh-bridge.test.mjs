import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { apply } from '../dist/dsh-plugin.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const runner = fileURLToPath(new URL('./fixtures/dsh-web.mjs', import.meta.url));

test('DSH bridge defers busy sessions, reconciles intents, and registers stdio MCP', { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'botmosire-dsh-test-'));
  const home = join(root, 'home');
  const runtime = join(root, 'runtime');
  const bin = join(root, 'bin');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(bin);
  symlinkSync(runner, join(bin, 'dsh'));
  const busy = join(home, 'busy');
  const events = join(home, 'mock-events.json');
  writeFileSync(busy, '');
  const logs = join(root, 'supervisor.log');

  function launch(args, output, input = 'ignore') {
    const fd = openSync(output, 'w');
    try {
      return spawn(process.execPath, args, {
        stdio: [input, fd, fd], env: { ...process.env, NODE_PATH: join(root, 'old-dsh'), PATH: bin + ':' + process.env.PATH },
      });
    } finally {
      closeSync(fd);
    }
  }

  const owner = launch([cli, '--data-dir', runtime, 'run', '--dsh-home', home, '--dsh-session', 'native-session'], logs);
  const path = join(runtime, 'status.json');

  async function statusWhen(predicate) {
    for (let i = 0; i < 150; i++) {
      try {
        const status = JSON.parse(readFileSync(path, 'utf8'));
        if (predicate(status)) return status;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await delay(55);
    }
    assert.fail(`Timed out waiting for DSH state\n${readFileSync(logs, 'utf8')}`);
  }

  async function run(args, data) {
    const output = join(root, 'cli-output');
    const inputPath = join(root, 'cli-input');
    let fd;
    if (data) {
      writeFileSync(inputPath, data);
      fd = openSync(inputPath, 'r');
    }
    let child;
    try {
      child = launch(args, output, fd ?? 'ignore');
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    try {
      const [code] = await once(child, 'exit', { signal: AbortSignal.timeout(12000) });
      const text = readFileSync(output, 'utf8');
      assert.equal(code, 0, text);
      return text;
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }

  try {
    const firstHost = await statusWhen(s => s.processes.agent?.ready && s.processes.agent.report.busy && s.processes.source?.ready);
    await run([cli, '--data-dir', runtime, 'mock', 'publish', 'first', 'from inbox']);
    await statusWhen(s => s.inbox?.active?.count === 1);
    assert.equal(existsSync(events), false);
    rmSync(busy);
    const accepted = await statusWhen(s => s.inbox?.active?.acceptedAt && s.agentRun);
    assert.equal(accepted.inbox.completed, 0);
    assert.equal(accepted.inbox.active.sessionId, 'native-session');
    const injected = JSON.parse(readFileSync(events, 'utf8')).find(event => event.type === 'user/message');
    assert.match(injected.data.content[0].text, /^\[mock\]\n\[\d\d:\d\d\] #1 first：from inbox$/);

    process.kill(firstHost.processes.agent.pid, 'SIGKILL');
    const recovered = await statusWhen(s => s.processes.agent?.generation !== firstHost.processes.agent.generation &&
      s.processes.agent?.report?.batch?.phase === 'accepted');
    assert.equal(recovered.inbox.active.id, accepted.inbox.active.id);
    assert.equal(JSON.parse(readFileSync(events, 'utf8')).filter(event => event.type === 'user/message').length, 1);

    const { args } = JSON.parse(readFileSync(join(home, 'mcp-registration.json'), 'utf8'));
    const requests = [
      { id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      { id: 2, method: 'tools/list' },
      { id: 3, method: 'tools/call', params: { name: 'harness_status' } },
    ].map(request => JSON.stringify({ jsonrpc: '2.0', ...request })).join('\n');
    const replies = (await run(args, requests + '\n')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(replies[0].result.protocolVersion, '2024-11-05');
    assert.ok(replies[1].result.tools.some(tool => tool.name === 'harness_cancel'));
    assert.equal(JSON.parse(replies[2].result.content[0].text).inbox.active.sessionId, 'native-session');
    // A resumed synthetic history has no live turn. Deliver its persisted terminal from
    // the fixture without calling followup again, as DSH does when repairing a session.
    const raw = JSON.parse(readFileSync(events, 'utf8'));
    raw.push({ seq: raw.length, type: 'turn/end', data: { turn: raw[0].data.turn, reason: { kind: 'aborted' } } });
    writeFileSync(events, JSON.stringify(raw));
    process.kill(recovered.processes.agent.pid, 'SIGKILL');
    const completed = await statusWhen(s => s.inbox?.completed === 1);
    assert.equal(completed.inbox.lastFinished.outcome, 'aborted');

    await run([cli, '--data-dir', runtime, 'mock', 'publish', 'second', 'cancel this turn']);
    await statusWhen(s => s.inbox?.active?.acceptedAt && s.inbox.completed === 1);
    const pause = join(runtime, 'maintenance.json');
    const maintenanceId = randomUUID();
    writeFileSync(pause, JSON.stringify({ id: maintenanceId, until: Date.now() + 20000 }));
    await statusWhen(s => s.maintenance?.id === maintenanceId && s.maintenance.draining);
    await run([cli, '--data-dir', runtime, 'mock', 'publish', 'third', 'uncertain batch']);
    const cancel = JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'harness_cancel' } });
    const response = JSON.parse(await run(args, cancel + '\n'));
    assert.deepEqual(JSON.parse(response.result.content[0].text), { requested: true });
    const canceled = await statusWhen(s => s.inbox?.completed === 2 && s.maintenance?.draining === false);
    assert.equal(canceled.inbox.lastFinished.outcome, 'aborted');
    assert.equal(canceled.inbox.queued, 1);
    assert.equal(canceled.inbox.active, null);

    writeFileSync(busy, '');
    await statusWhen(s => s.processes.agent?.report?.busy);
    rmSync(pause);
    const pending = await statusWhen(s => s.inbox?.active && s.inbox.completed === 2);
    const saved = JSON.parse(readFileSync(events, 'utf8'));
    writeFileSync(join(runtime, 'dsh-intents', pending.inbox.active.id + '.json'), JSON.stringify({ floor: saved.length }));
    rmSync(busy);
    await statusWhen(s => s.processes.agent?.report?.batch?.phase === 'uncertain');
    assert.deepEqual(JSON.parse(readFileSync(events, 'utf8')), saved);
  } finally {
    const stopped = once(owner, 'exit', { signal: AbortSignal.timeout(6000) });
    owner.kill('SIGTERM');
    try { await stopped; }
    finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('DSH registers and disposes one native BotMosire catalog with the shared dispatcher', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmosire-native-tools-'));
  const tools = new Map();
  const session = { id: 'native-session' };
  let dispose;
  try {
    writeFileSync(join(dir, 'lease.json'), JSON.stringify({ time: Date.now() }));
    writeFileSync(join(dir, 'status.json'), JSON.stringify({ onebotConfigured: true }));
    apply({
      tools: {
        register(tool, options) {
          assert.ok(!tools.has(tool.name), tool.name);
          tools.set(tool.name, { tool, options });
          return () => tools.delete(tool.name);
        },
      },
      mcpManager: { register() { assert.fail('Native tools already registered'); } },
      agents: { get: () => ({ session, status: 'running' }) },
      agentPresets: { presetForSession: () => 'standard' },
      effect(setup) { dispose = setup(); },
    }, { dir, channel: dir, intents: dir, sessionId: session.id, generation: 'fixture' });

    assert.ok([...tools.keys()].every(name => name.startsWith('bm_')));
    assert.ok(tools.has('bm_config') && !tools.has('bm_bm_config'));
    assert.match(tools.get('bm_qq_forward_view').tool.description, /bm_qq_file_view/);
    assert.equal(tools.get('bm_mock_info').options.when(), false);
    const status = tools.get('bm_harness_status').tool;
    const result = await status.execute({});
    assert.deepEqual(status.output.render({}, result), [{ type: 'text', text: '{"onebotConfigured":true}' }]);
    await assert.rejects(status.execute({ unknown: true }), /unexpected arguments/);
    const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
    assert.equal(report.toolsTransport, 'native');
    assert.equal(report.toolsReady, true);
    assert.equal(report.mcp, 'connected');
    const catalog = join(dir, 'plugin-tools.json');
    writeFileSync(catalog, JSON.stringify({ revision: 'test-1', tools: [{
      name: 'plugin_fixture_check', description: 'Check fixture', inputSchema: status.parameters,
    }] }));
    await delay(260);
    assert.ok(tools.has('bm_plugin_fixture_check'));
    writeFileSync(catalog, JSON.stringify({ revision: 'test-2', tools: [] }));
    await delay(260);
    assert.ok(!tools.has('bm_plugin_fixture_check'));
    await dispose();
    dispose = undefined;
    assert.equal(tools.size, 0);
  } finally {
    await dispose?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bma3 reports missing scoped tools even when the native connection works', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmosire-inventory-'));
  const session = { id: 'scoped' };
  let agent = { session, status: 'running' };
  const names = ['read_image', 'subagent', 'send_message', 'list_agents', 'interrupt_agent', 'wait_agent',
    'plugin_manager', 'session_search', 'session_event_search', 'session_event_read', 'session_event_trace', 'session_trace'];
  let dispose;
  const report = () => JSON.parse(readFileSync(join(dir, 'report.json')));
  try {
    writeFileSync(join(dir, 'lease.json'), JSON.stringify({ time: Date.now() }));
    apply({
      agents: { get: () => agent },
      agentPresets: { presetForSession: () => 'bma3' },
      tools: {
        register() { return () => {}; },
        getAll(scope) {
          assert.equal(scope, agent);
          if (agent.unavailable) throw new Error('registry not mounted');
          return names.map(name => ({ name }));
        },
      },
      effect(setup) { dispose = setup(); },
    }, { dir, channel: dir, intents: dir, sessionId: session.id, generation: 'fixture' });
    assert.equal(report().mcp, 'connected');
    assert.equal(report().toolsReady, false);
    assert.deepEqual(report().missingTools, ['bash']);
    names.push('bash');
    agent = { ...agent };
    await delay(300);
    assert.equal(report().toolsReady, true);
    assert.deepEqual(report().missingTools, []);
    agent = { ...agent, unavailable: true };
    await delay(300);
    assert.equal(report().toolInventoryError, true);
    assert.equal(report().toolsReady, false);
  } finally {
    await dispose?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RC2 registers conditional tools only while applicable and checks scoped management calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmosire-rc2-tools-'));
  const registered = new Map();
  const agent = { session: { id: 'fixture', seq: 0 }, status: 'idle' };
  let dispose;
  try {
    writeFileSync(join(dir, 'lease.json'), JSON.stringify({ time: Date.now() }));
    writeFileSync(join(dir, 'status.json'), '{"onebotConfigured":true}');
    apply({
      agents: { get: () => agent },
      sessionQuery: { listEvents: async () => [] },
      agentPresets: { presetForSession: () => 'standard' },
      tools: {
        setRoot() { assert.fail('BM must not replace the host root'); },
        register(tool, options) {
          assert.equal(options, undefined);
          registered.set(tool.name, tool);
          return () => registered.delete(tool.name);
        },
        async execute(request) {
          assert.equal(request.agent, agent);
          assert.equal(request.calls[0].name, 'bm_harness_status');
          return { results: [{ result: { isError: true } }] };
        },
      },
      effect(setup) { dispose = setup(); },
    }, { dir, channel: dir, intents: dir, sessionId: agent.session.id, generation: 'fixture' });
    assert.ok(!registered.has('bm_mock_info'));
    writeFileSync(join(dir, 'status.json'), '{"onebotConfigured":false}');
    await delay(300);
    assert.ok(registered.has('bm_mock_info'));
    const report = JSON.parse(readFileSync(join(dir, 'report.json')));
    assert.equal(report.managementProbe, 'failed');
    writeFileSync(join(dir, 'status.json'), '{"onebotConfigured":true}');
    await delay(300);
    assert.ok(!registered.has('bm_mock_info'));
  } finally {
    await dispose?.();
    rmSync(dir, { recursive: true, force: true });
  }
});
