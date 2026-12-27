import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { apply } from '../dist/dsh-plugin.js';
import { executeTool } from '../dist/mcp.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const image = 'R0lGODlhBAAEAPAAAP8AAAAAACH5BAAAAAAAIf8LSW1hZ2VNYWdpY2sOZ2FtbWE9MC40NTQ1NDUALAAAAAAEAAQAAAIEhI8JBQA7';
const target = { account: '111', kind: 'private', peer: '222' };
async function wait(predicate) {
  for (let i = 0; i < 150; i++) {
    if (await predicate()) return;
    await sleep(50);
  }
  assert.fail('Timed out waiting for sticker delivery');
}

test('isolated OneBot: CLI, MCP dispatcher, native DSH, direct file, delayed follow-up, restart and policy', { timeout: 45000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bm-sticker-qq-'));
  const args = [cli, '--data-dir', dir];
  const path = join(dir, 'agent.gif');
  const config = join(dir, 'onebot.json');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const sends = [];
  server.on('connection', socket => socket.on('message', raw => {
    const { echo, action, params } = JSON.parse(raw);
    if (action.startsWith('send_')) sends.push({ ...params, at: Date.now() });
    socket.send(JSON.stringify({ echo, status: 'ok', retcode: 0, data: { user_id: 111, message_id: 1000 + sends.length } }));
  }));
  writeFileSync(config, JSON.stringify({ url: `ws://127.0.0.1:${server.address().port}`, account: '111' }), { mode: 0o600 });
  writeFileSync(path, image, 'base64');
  let owner, dispose;
  async function start() {
    owner = spawn(process.execPath, [...args, 'run', '--manual-agent', '--onebot-config', config], { stdio: ['ignore', 'ignore', 'inherit'] });
    await wait(() => {
      try { const s = JSON.parse(readFileSync(join(dir, 'status.json'))); return s.state === 'running' && s.inbox && s.onebot?.ready; }
      catch { return false; }
    });
  }
  async function stop() {
    if (!owner || owner.exitCode !== null) return;
    const done = once(owner, 'exit', { signal: AbortSignal.timeout(6000) });
    owner.kill(); await done;
  }
  t.after(async () => {
    dispose?.(); await stop();
    for (const client of server.clients) client.terminate();
    server.close(); rmSync(dir, { recursive: true, force: true });
  });
  const call = async (...command) => JSON.parse((await promisify(execFile)(process.execPath, [...args, ...command])).stdout);
  const mcp = (name, data) => executeTool(dir, name, data);
  const status = operation => mcp('qq_operation_status', { operation });
  await start();
  const direct = { ...target, path, operation: 'direct' };
  const result = await call('qq', 'sticker-send', JSON.stringify(direct));
  assert.equal(result.status, 'SENT');
  assert.deepEqual(sends[0].message, [{ type: 'image', data: { file: 'base64://' + image, subType: 1 } }]);
  assert.doesNotMatch(JSON.stringify(result), /agent.gif|base64:/);
  assert.equal((await mcp('qq_sticker_search', target)).total, 0);
  await assert.rejects(mcp('qq_sticker_send', { ...direct, tag: '大笑' }), /Choose/);
  const saved = await mcp('qq_sticker_save', { ...target, path, scope: 'conversation', tags: ['大笑'], autoEnabled: true });
  await mcp('qq_send', { ...target, operation: 'normal', parts: [{ type: 'image', value: path }] });
  assert.equal(sends[1].message[0].data.subType, undefined);
  rmSync(path);
  assert.deepEqual(await mcp('qq_sticker_send', direct), result);
  await assert.rejects(mcp('qq_sticker_send', { ...direct, path: path + '2' }), /already used/);
  assert.equal(sends.length, 2);
  const tools = new Map();
  writeFileSync(join(dir, 'lease.json'), JSON.stringify({ time: Date.now() }));
  apply({ tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); } },
    agents: { get: () => ({ session: { id: 'fixture' }, status: 'running' }) },
    agentPresets: { presetForSession: () => 'standard' }, effect(setup) { dispose = setup(); } },
  { dir, channel: dir, intents: dir, sessionId: 'fixture', generation: 'fixture' });
  const byTag = JSON.parse(await tools.get('bm_qq_sticker_send').execute({ ...target, operation: 'tag', tag: '哈哈哈' }));
  assert.equal(byTag.status, 'SENT');
  assert.equal(sends.length, 3);
  dispose(); dispose = undefined;
  await assert.rejects(mcp('qq_sticker_send', { ...target, peer: '999', id: saved.id, operation: 'cross' }), /unavailable/);
  await assert.rejects(mcp('qq_send', { ...target, operation: 'bad', text: 'bad', sticker: true }), /sticker tag/);
  const explicit = await call('qq', 'send', 'parent', 'private', '222', 'hello', '--sticker', '大笑');
  assert.equal(explicit.status, 'SENT');
  assert.equal(explicit.sticker.status, 'QUEUED');
  assert.equal(explicit.sticker.id, saved.id);
  assert.equal(explicit.sticker.trigger, 'explicit');
  assert.equal(sends[3].message[0].data.text, 'hello');
  assert.ok(explicit.sticker.delayMs >= 300 && explicit.sticker.delayMs <= 800);
  await assert.rejects(mcp('qq_send', { ...target, text: 'hello', operation: 'parent', sticker: '哭' }), /already used/);
  await wait(async () => (await status('parent')).sticker.status === 'SENT');
  assert.equal(sends.length, 5);
  assert.ok(sends[4].at - sends[3].at >= explicit.sticker.delayMs);
  assert.deepEqual(sends[4].message, sends[0].message);
  assert.equal((await status(explicit.sticker.operation)).messageId, '1005');
  const history = await mcp('qq_history', target);
  assert.doesNotMatch(JSON.stringify(history), /agent.gif|base64:/);
  const sequence = history.messages[0].sequence;
  assert.equal((await mcp('qq_sticker_manage', { sequence, id: saved.id, action: 'get' })).useCount, 2);
  await call('config', 'update', 'stickers', JSON.stringify({ auto: { enabled: true, probability: 1, mode: 'random' }, delay: { minMs: 2500, maxMs: 2500 } }));
  const auto = await mcp('qq_reply', { sequence, operation: 'auto', text: 'yay' });
  assert.equal(auto.sticker.trigger, 'auto');
  assert.equal(auto.sticker.status, 'QUEUED');
  assert.equal((await call('qq', 'reply', 'off', String(sequence), 'quiet', '--no-sticker')).sticker, undefined);
  assert.equal((await mcp('qq_send', { ...target, operation: 'cool', text: 'more' })).sticker, undefined);
  const miss = await mcp('qq_send', { ...target, operation: 'miss', text: 'more', sticker: '委屈' });
  assert.equal(miss.sticker.status, 'SKIPPED');
  assert.equal(sends.length, 9);
  await stop(); await start();
  await wait(async () => (await status('auto')).sticker.status === 'SENT');
  assert.equal((await mcp('qq_reply', { sequence, operation: 'auto', text: 'yay' })).sticker.operation, auto.sticker.operation);
  assert.equal(sends.length, 10);
  await call('config', 'update', 'onebot', JSON.stringify({ accounts: [{ readOnly: true }] }));
  const rejected = await mcp('qq_sticker_send', { ...target, id: saved.id, operation: 'readonly' });
  assert.equal(rejected.status, 'FAILED_BEFORE_SEND');
  assert.equal(sends.length, 10);
});
