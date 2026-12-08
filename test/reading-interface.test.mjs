import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==';
const wav = Buffer.alloc(44 + 3200);
wav.write('RIFF', 0);
wav.writeUInt32LE(wav.length - 8, 4);
wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(16000, 24);
wav.writeUInt32LE(32000, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write('data', 36);
wav.writeUInt32LE(3200, 40);

test('OneBot reading tools work through the worker, CLI and stdio MCP', { timeout: 20000 }, async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  try { await once(server, 'listening'); }
  catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      t.skip('loopback sockets are unavailable');
      return;
    }
    throw error;
  }

  const lab = mkdtempSync(join(tmpdir(), 'botmosire-reading-interface-'));
  const dir = join(lab, 'runtime');
  const config = join(lab, 'onebot.json');
  writeFileSync(config, JSON.stringify({ url: `ws://127.0.0.1:${server.address().port}`, account: '111',
    token: 'fixture-token', peers: ['private:222', 'group:333'] }), { mode: 0o600 });
  const operations = [];
  const sockets = [];
  const fixtureImage = { type: 'image', data: { file: `base64://${png}` } };
  server.on('connection', (socket, request) => {
    if (request.headers.authorization !== 'Bearer fixture-token') { socket.close(1008); return; }
    sockets.push(socket);
    socket.on('message', bytes => {
      const { action, params, echo } = JSON.parse(bytes.toString());
      operations.push({ action, params });
      let data;
      if (action === 'get_login_info') data = { user_id: 111 };
      if (action === 'get_forward_msg' && params.message_id === 'fixture-forward') {
        data = { messages: [{ sender: { user_id: 222 }, content: [{ type: 'text', data: { text: 'inside forward' } }, fixtureImage] }] };
      }
      if (action === 'get_record' && params.file === 'fixture.silk' && params.out_format === 'wav') {
        data = { file: '/a/provider/local/file.wav', base64: wav.toString('base64') };
      }
      socket.send(JSON.stringify({ echo, ...(data ? { status: 'ok', retcode: 0, data } : { status: 'failed', retcode: 1 }) }));
    });
  });

  function launch(args, rpc) {
    const childDir = mkdtempSync(join(lab, 'cmd-'));
    const output = join(childDir, 'stdout');
    const log = join(childDir, 'stderr');
    const stdout = openSync(output, 'w');
    const stderr = openSync(log, 'w');
    let stdin = 'ignore';
    try {
      if (rpc) {
        const path = join(childDir, 'request');
        writeFileSync(path, JSON.stringify({ jsonrpc: '2.0', id: 1, ...rpc }) + '\n');
        stdin = openSync(path, 'r');
      }
      const child = spawn(process.execPath, [cli, '--data-dir', dir, ...args], { stdio: [stdin, stdout, stderr] });
      return { child, output, log };
    } finally {
      closeSync(stdout);
      closeSync(stderr);
      if (stdin !== 'ignore') closeSync(stdin);
    }
  }

  async function call(args, rpc) {
    const run = launch(args, rpc);
    try {
      const [code] = await once(run.child, 'exit', { signal: AbortSignal.timeout(10000) });
      assert.equal(code, 0, readFileSync(run.log, 'utf8'));
      return JSON.parse(readFileSync(run.output, 'utf8'));
    } finally {
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL');
    }
  }

  async function mcp(name, args) {
    const { result } = await call(['--mcp-stdio'], { method: 'tools/call', params: { name, arguments: args } });
    assert.equal(result.isError, undefined, result.content[0].text);
    return JSON.parse(result.content[0].text);
  }

  const owner = launch(['run', '--manual-agent', '--onebot-config', config, '--low-priority-interval', 'off']);
  async function status(predicate) {
    const path = join(dir, 'status.json');
    for (let i = 0; i < 100; i++) {
      if (existsSync(path) && predicate(JSON.parse(readFileSync(path, 'utf8')))) return;
      await delay(35);
    }
    assert.fail(readFileSync(owner.log, 'utf8') || 'Runtime did not become ready');
  }

  try {
    await status(s => s.onebot?.ready);
    const send = (message_id, message, user_id = 222) => sockets[0].send(JSON.stringify({ post_type: 'message',
      self_id: 111, user_id, message_type: 'private', message_id, message }));
    send(40, [fixtureImage, { type: 'forward', data: { id: 'fixture-forward' } }, { type: 'record', data: { file: 'fixture.silk' } }]);
    send(41, '[CQ:reply,id=40] request');
    send(999, 'out of scope', 444);
    await status(s => s.inbox?.messages === 2 && s.inbox.active?.acceptedAt);
    const newest = await call(['qq', 'history', '111', 'private', '222', '--limit', '1']);
    const quote = await mcp('qq_quote', { sequence: newest.messages[0].sequence });
    assert.equal(quote.quoted.qq.messageId, '40');
    const sequence = quote.quoted.sequence;
    assert.equal((await call(['qq', 'image', String(sequence), '0'])).parts, 0);
    const forward = await mcp('qq_forward_view', { sequence, segment: 1 });
    assert.equal(forward.entries[0].text, 'inside forward[image]');
    assert.deepEqual(forward.entries[0].images, [1]);
    const image = await mcp('qq_media_view', { sequence, segment: 1, node: 0, imageSegment: 1 });
    assert.equal(readFileSync(image.path).toString('base64'), png);
    assert.deepEqual(operations.filter(entry => entry.action === 'get_forward_msg').map(entry => Object.keys(entry.params)[0]),
      ['id', 'message_id', 'id', 'message_id']);
    if (spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0) {
      const voice = await mcp('qq_voice_view', { sequence, segment: 2 });
      assert.equal(voice.durationMs, 100);
      assert.match(voice.path, /voice\.wav$/);
      assert.equal(operations.filter(entry => entry.action === 'get_record').length, 1);
    }

    const panel = await mcp('inbox_panel', {});
    send(42, 'late entry');
    await status(s => s.inbox?.messages === 3);
    const confirmation = await mcp('inbox_ack', { revision: panel.revision });
    assert.equal(confirmation.acknowledged.length, 2);
    assert.deepEqual((await call(['inbox', 'panel'])).entries.map(entry => entry.preview), ['late entry']);
    sockets[0].send(JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 111, user_id: 222,
      group_id: 333, message_id: 43, message: 'low priority' }));
    await status(s => s.inbox?.messages === 4 && s.inbox.lowPriorityIntervalMs === null && s.inbox.nextLowAt === null);
    const low = await call(['inbox', 'panel', '--priority', 'low', '--kind', 'group', '--peer', '333']);
    assert.deepEqual(low.entries.map(entry => entry.preview), ['low priority']);
    const bulk = await mcp('inbox_ack_scope', { through: low.through, priority: 'low', kind: 'group', peer: '333' });
    assert.equal(bulk.acknowledgedCount, 1);
  } finally {
    try {
      if (owner.child.exitCode === null && owner.child.signalCode === null) {
        const exited = once(owner.child, 'exit', { signal: AbortSignal.timeout(5000) });
        owner.child.kill('SIGTERM');
        try { await exited; }
        finally { if (owner.child.exitCode === null && owner.child.signalCode === null) owner.child.kill('SIGKILL'); }
      }
    } finally {
      for (const socket of sockets) socket.terminate();
      await new Promise(resolve => server.close(resolve));
      rmSync(lab, { recursive: true, force: true });
    }
  }
});
