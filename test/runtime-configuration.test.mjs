import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const execute = promisify(execFile);

async function oneBot(account) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const calls = [];
  let connections = 0;
  server.on('connection', socket => {
    connections++;
    socket.on('message', raw => {
      const message = JSON.parse(raw);
      calls.push(message.action);
      socket.send(JSON.stringify({ echo: message.echo, status: 'ok', retcode: 0,
        data: { user_id: account, message_id: 878 } }));
    });
  });
  await once(server, 'listening');
  return {
    url: `ws://127.0.0.1:${server.address().port}`,
    calls,
    connections: () => connections,
    group(messageId, group) {
      const event = { post_type: 'message', self_id: account, message_type: 'group', user_id: 912,
        group_id: group, message_id: messageId, message: [{ type: 'text', data: { text: 'message ' + messageId } }] };
      for (const client of server.clients) client.send(JSON.stringify(event));
    },
    async close() {
      for (const client of server.clients) client.terminate();
      const done = once(server, 'close');
      server.close();
      await done;
    },
  };
}

test('runtime configuration hot-applies Inbox and OneBot, verifies new logins, and survives restart', { timeout: 25000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmosire-config-'));
  const baseline = join(dir, 'onebot.json');
  const original = await oneBot(111);
  const candidate = await oneBot(222);
  writeFileSync(baseline, JSON.stringify({ url: original.url + '/?private=secret', token: 'fixture-token', account: '111' }), { mode: 0o600 });
  const args = [cli, '--data-dir', dir];
  const start = () => spawn(process.execPath, [...args, 'run', '--manual-agent', '--onebot-config', baseline], { stdio: 'ignore' });
  let owner = start();
  const status = () => JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'));
  const call = async (...command) => {
    const { stdout } = await execute(process.execPath, [...args, ...command], { timeout: 12000 });
    return JSON.parse(stdout);
  };
  async function wait(condition) {
    for (let i = 0; i < 110; i++) {
      try {
        const value = condition();
        if (value) return value;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await delay(50);
    }
    assert.fail('Runtime did not reach the expected state');
  }
  async function stop() {
    if (owner.exitCode !== null || owner.signalCode !== null) return;
    const done = once(owner, 'exit', { signal: AbortSignal.timeout(5000) });
    owner.kill('SIGTERM');
    await done;
  }
  async function configViaMcp(request) {
    const child = spawn(process.execPath, [...args, '--mcp-stdio']);
    const lines = createInterface({ input: child.stdout });
    const output = once(lines, 'line', { signal: AbortSignal.timeout(8000) });
    child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'bm_config', arguments: request } }) + '\n');
    try {
      const [line] = await output;
      const { result } = JSON.parse(line);
      assert.equal(result.isError, undefined, result.content?.[0].text);
      return JSON.parse(result.content[0].text);
    } finally {
      lines.close();
      child.kill();
    }
  }
  try {
    const initial = await wait(() => status().onebot?.ready && status().inbox && status());
    const saved = await call('config', 'get', 'onebot');
    assert.equal(saved.settings.accounts[0].tokenConfigured, true);
    assert.doesNotMatch(JSON.stringify(saved), /fixture-token|private=secret/);
    const off = await configViaMcp({ action: 'update', scope: 'inbox', expectedRevision: 'startup',
      patch: { lowPriorityIntervalSeconds: null } });
    assert.equal(off.settings.lowPriorityIntervalSeconds, null);
    await assert.rejects(call('config', 'update', 'inbox', '{"lowPriorityIntervalSeconds":5}', 'startup'), /revision changed/);
    original.group(700, 31);
    await wait(() => status().inbox?.queued === 1);
    assert.equal(status().inbox.nextLowAt, null);
    await call('config', 'update', 'inbox', '{"lowPriorityIntervalSeconds":0}', off.revision);
    const active = await wait(() => status().inbox?.active?.acceptedAt && status().inbox.active.id);
    assert.equal(status().processes.inbox.pid, initial.processes.inbox.pid);

    const policy = await call('config', 'update', 'onebot', '{"accounts":[{"readOnly":true,"peers":["group:31"],"settleMs":25}]}', saved.revision);
    assert.equal(original.connections(), 1);
    const outbound = await call('qq', 'send', 'policy-write', 'group', '31', 'write disabled');
    assert.equal(outbound.status, 'FAILED_BEFORE_SEND');
    assert.equal(original.calls.includes('send_group_msg'), false);
    original.group(701, 32);
    original.group(702, 31);
    await wait(() => status().inbox?.messages === 2);
    assert.equal(status().inbox.active.id, active);
    await assert.rejects(call('config', 'update', 'onebot', JSON.stringify({ accounts: [{ url: candidate.url }] })), /verify its login/);
    assert.equal((await call('config', 'get', 'onebot')).revision, policy.revision);
    assert.equal(status().onebot.account, '111');

    const replaced = await call('config', 'update', 'onebot',
      JSON.stringify({ accounts: [{ account: '222', url: candidate.url, token: null, readOnly: false, peers: null }] }));
    assert.equal(replaced.settings.accounts[0].tokenConfigured, false);
    await wait(() => status().onebot?.account === '222');
    assert.equal(status().processes.source.pid, initial.processes.source.pid);
    candidate.group(703, 32);
    await wait(() => status().inbox?.messages === 3);
    assert.equal(status().inbox.active.id, active);

    await stop();
    owner = start();
    await wait(() => status().pid === owner.pid && status().state === 'running' &&
      status().onebot?.account === '222' && status().inbox?.lowPriorityIntervalMs === 0);
    assert.equal((await call('config', 'get', 'onebot')).revision, replaced.revision);
    await call('config', 'reset', 'onebot', replaced.revision);
    await wait(() => status().onebot?.account === '111');
    await call('config', 'reset', 'inbox');
    await wait(() => status().inbox?.lowPriorityIntervalMs === 7200000);
  } finally {
    await stop();
    await Promise.all([original.close(), candidate.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inbox responsiveness configuration loads old settings, validates fields, hot-applies, and resets defaults', { timeout: 25000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmosire-inbox-config-'));
  writeFileSync(join(dir, 'runtime-inbox.json'), JSON.stringify({
    revision: 'old-revision', settings: { lowPriorityIntervalSeconds: 1800 },
  }), { mode: 0o600 });
  const owner = spawn(process.execPath, [cli, '--data-dir', dir, 'run', '--manual-agent'], { stdio: 'ignore' });
  const status = () => JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'));
  const call = async (...command) => {
    const { stdout } = await execute(process.execPath, [cli, '--data-dir', dir, ...command], { timeout: 12000 });
    return JSON.parse(stdout);
  };
  async function wait(condition) {
    for (let i = 0; i < 120; i++) {
      try {
        const value = condition();
        if (value) return value;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await delay(50);
    }
    assert.fail('Runtime did not become ready');
  }
  async function mcpResult(request) {
    const child = spawn(process.execPath, [cli, '--data-dir', dir, '--mcp-stdio']);
    const lines = createInterface({ input: child.stdout });
    const output = once(lines, 'line', { signal: AbortSignal.timeout(8000) });
    child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'bm_config', arguments: request } }) + '\n');
    try {
      const [line] = await output;
      return JSON.parse(line).result;
    } finally {
      lines.close();
      child.kill();
    }
  }
  async function stop() {
    if (owner.exitCode !== null || owner.signalCode !== null) return;
    const done = once(owner, 'exit', { signal: AbortSignal.timeout(5000) });
    owner.kill('SIGTERM');
    await done;
  }
  try {
    await wait(() => status().state === 'running' && status().inbox?.binding && status().responsiveness);
    const loaded = await call('config', 'get', 'inbox');
    assert.equal(loaded.revision, 'old-revision');
    assert.deepEqual(loaded.settings, {
      lowPriorityIntervalSeconds: 1800, stallMode: 'cancel', stallWaitSeconds: 60, stallSilenceSeconds: 180,
    });
    assert.equal(status().inbox.lowPriorityIntervalMs, 1800000);
    assert.deepEqual(status().responsiveness.policy, { mode: 'cancel', waitSeconds: 60, silenceSeconds: 180 });
    const described = await call('config', 'describe', 'inbox');
    assert.match(described.fields.stallMode, /observe/);
    assert.match(described.fields.stallWaitSeconds, /threshold/);
    assert.match(described.fields.stallSilenceSeconds, /threshold/);

    const updated = await call('config', 'update', 'inbox',
      '{"stallMode":"cancel","stallWaitSeconds":5,"stallSilenceSeconds":7}', loaded.revision);
    assert.equal(updated.settings.lowPriorityIntervalSeconds, 1800);
    assert.equal(updated.settings.stallMode, 'cancel');
    assert.equal(updated.settings.stallWaitSeconds, 5);
    assert.equal(updated.settings.stallSilenceSeconds, 7);
    await wait(() => status().responsiveness.policy.mode === 'cancel' &&
      status().responsiveness.policy.waitSeconds === 5 && status().responsiveness.policy.silenceSeconds === 7);
    assert.equal(status().inbox.lowPriorityIntervalMs, 1800000);

    const partial = await mcpResult({ action: 'update', scope: 'inbox', expectedRevision: updated.revision,
      patch: { lowPriorityIntervalSeconds: null } });
    assert.equal(partial.isError, undefined, partial.content?.[0]?.text);
    const partialValue = JSON.parse(partial.content[0].text);
    assert.equal(partialValue.settings.lowPriorityIntervalSeconds, null);
    assert.equal(partialValue.settings.stallMode, 'cancel');
    assert.equal(partialValue.settings.stallWaitSeconds, 5);
    await wait(() => status().inbox.lowPriorityIntervalMs === null && status().responsiveness.policy.mode === 'cancel');

    const badMode = await mcpResult({ action: 'update', scope: 'inbox', expectedRevision: partialValue.revision,
      patch: { stallMode: 'force' } });
    assert.equal(badMode.isError, true);
    assert.match(badMode.content[0].text, /Invalid stall mode/);
    await assert.rejects(call('config', 'update', 'inbox', '{"stallWaitSeconds":-1}', partialValue.revision),
      /Invalid stall wait/);
    await assert.rejects(call('config', 'update', 'inbox', '{"stallSilenceSeconds":1.5}', partialValue.revision),
      /Invalid stall silence/);
    await assert.rejects(call('config', 'update', 'inbox', '{"unknown":1}', partialValue.revision),
      /Unknown configuration field/);
    assert.equal((await call('config', 'get', 'inbox')).revision, partialValue.revision);

    const reset = await call('config', 'reset', 'inbox', partialValue.revision);
    assert.equal(reset.settings.lowPriorityIntervalSeconds, 7200);
    assert.equal(reset.settings.stallMode, 'cancel');
    assert.equal(reset.settings.stallWaitSeconds, 60);
    assert.equal(reset.settings.stallSilenceSeconds, 180);
    await wait(() => status().inbox.lowPriorityIntervalMs === 7200000 &&
      status().responsiveness.policy.mode === 'cancel' && status().responsiveness.policy.waitSeconds === 60);
  } finally {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
