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
import { Inbox } from '../dist/inbox.js';
import { validateCommand } from '../dist/control.js';
import { executeTool } from '../dist/mcp.js';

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
  const url = `ws://127.0.0.1:${server.address().port}`;
  writeFileSync(config, JSON.stringify({ accounts: [
    { url, account: '111', token: 'fixture-token', peers: ['private:222', 'group:333'] },
    { url, account: '777', token: 'secondary-token', peers: ['private:222'] },
  ] }), { mode: 0o600 });
  const operations = [];
  const sockets = [];
  const fixtureImage = { type: 'image', data: { url: '', file: `base64://${png}` } };
  const longInlinePng = Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAEAQMAAACTPww9AAAAA1BMVEX/AAAZ4gk3AAAAC0lEQVQI12NggAAAAAgAAS8g3TEAAAAASUVORK5CYII=', 'base64'), Buffer.alloc(3000)]).toString('base64');
  const forwardRef = id => ({ type: 'forward', data: { id } });
  server.on('connection', (socket, request) => {
    const account = request.headers.authorization === 'Bearer fixture-token' ? 111 :
      request.headers.authorization === 'Bearer secondary-token' ? 777 : 0;
    if (!account) { socket.close(1008); return; }
    sockets[account === 111 ? 0 : 1] = socket;
    socket.on('message', bytes => {
      const { action, params, echo } = JSON.parse(bytes.toString());
      operations.push({ account, action, params });
      let data;
      if (action === 'get_login_info') data = { user_id: account };
      if (action === 'get_version_info') data = { app_name: 'LLOneBot', app_version: '8.3.2', protocol_version: 'v11' };
      if (action === 'get_status') data = { online: true };
      if (action === 'can_send_image' || action === 'can_send_record') data = { yes: true };
      if (action === 'send_private_msg' && account === 777) { socket.terminate(); return; }
      if (action === 'send_private_msg' && params.message[0]?.data?.text === 'upstream refusal') {
        socket.send(JSON.stringify({ echo, status: 'failed', retcode: 1200,
          message: '发送消息失败 (sequence=0)', wording: 'qq failure; token=private-example' }));
        return;
      }
      if (action === 'send_private_msg') data = { message_id: 1000 };
      if (action === 'delete_msg' && params.message_id === 1000) data = {};
      if (action === 'get_friend_msg_history') {
        data = { messages: [{ message_type: 'private', message_seq: 17, message_id: -500, user_id: 222, message: 'older' }] };
      }
      if (action === 'send_forward_msg') data = { message_id: 1001, forward_id: 'sent-forward' };
      if (action === 'forward_friend_single_msg') data = { message_id: 1002 };
      if (action === 'set_group_add_request' || action === 'set_group_card') data = {};
      if (action === 'set_msg_emoji_like') data = {};
      if (action === 'upload_group_file') data = {};
      if (action === 'get_group_root_files') data = { folders: [{ folder_id: 'work' }], files: [{ file_id: 'fixture' }] };
      if (action === 'get_group_file_url' && params.group_id === 333 && ['fixture', 'shared-direct'].includes(params.file_id)) {
        data = { url: 'base64://' + Buffer.from('group file bytes').toString('base64') };
      }
      if (action === 'get_file' && params.file_id === 'fixture-file') {
        data = { file_name: 'fixture.txt', base64: Buffer.from('file attachment').toString('base64') };
      }
      if (action === 'voice_msg_to_text') data = { text: 'provider voice result' };
      if (action === 'get_forward_msg' && params.message_id === 'fixture-forward') {
        data = { messages: [
          { sender: { user_id: 222 }, content: [{ type: 'text', data: { text: 'inside forward' } }, fixtureImage] },
          { sender: { user_id: 222 }, content: [forwardRef('fixture-child'), forwardRef('fixture-forward')] },
        ] };
      }
      if (action === 'get_forward_msg' && params.id === 'fixture-child') {
        data = { message: [{ sender: { user_id: 222 }, message: [
          { type: 'file', data: { file_id: 'fixture-file' } }, { type: 'image', data: { file: 'base64://' + longInlinePng } },
        ] }] };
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
    send(40, [fixtureImage, { type: 'forward', data: { id: 'fixture-forward' } }, { type: 'record', data: { file: 'fixture.silk' } },
      { type: 'file', data: { file_id: 'fixture-file' } }]);
    send(41, '[CQ:reply,id=40] request');
    send(999, 'out of scope', 444);
    await status(s => s.inbox?.messages === 2 && s.inbox.active?.acceptedAt);
    await assert.rejects(call(['qq', 'history', '111', 'private', '222', '--limit', '40']), /limit must be an integer from 1 to 30/);
    const newest = await call(['qq', 'history', '111', 'private', '222', '--limit', '1']);
    const quote = await mcp('qq_quote', { sequence: newest.messages[0].sequence });
    assert.equal(quote.quoted.qq.messageId, '40');
    const sequence = quote.quoted.sequence;
    const historyArgs = ['qq', 'history', '111', 'private', '222', '--limit', '1', '--view', 'compact'];
    const firstPage = await call(historyArgs);
    assert.equal(firstPage.nextCursor, newest.nextCursor);
    assert.match(firstPage.text, /\[引用#1 对方\] request/);
    const second = await call([...historyArgs, '--before', String(firstPage.nextCursor)]);
    const [, seq, segment] = second.text.match(/#(\d+) .*：\[图:(\d+)\]/);
    assert.equal(Number(seq), sequence);
    assert.equal(second.nextCursor, null);
    assert.deepEqual(await call(['qq', 'message-get', seq, '--view', 'full']), quote.quoted);
    assert.deepEqual(await mcp('qq_message_get', { sequence, view: 'compact' }), { text: second.text });
    const nearby = await call(['qq', 'message-get', '2', '--view', 'compact', '--context', '1']);
    assert.deepEqual(nearby, await mcp('qq_message_get', { sequence: 2, view: 'compact', context: 1 }));
    assert.match(nearby.text, /#1 .*\[图:0\].*\n.*#2 .*：\[目标\]\[引用#1\] request/);
    assert.deepEqual((await mcp('qq_message_get', { sequence: 2, context: 1 })).before, [quote.quoted]);
    await assert.rejects(call(['qq', 'message-get', '99', '--context', '11']), /context must be an integer/);
    await assert.rejects(call(['qq', 'message-get', '99']), /#99.*Highest local QQ sequence: #2/);
    assert.equal((await call(['qq', 'quote', '2', '--view', 'compact'])).quotedSequence, sequence);
    assert.match((await call(['qq', 'recent', '--view', 'compact'])).text, /#2 .*\n.*#1 /);
    const search = await call(['qq', 'search', JSON.stringify({ account: '111', segmentTypes: ['image'], view: 'compact' })]);
    assert.deepEqual(search, second);
    assert.equal((await call(['qq', 'image', seq, segment])).parts, 0);
    const forward = await mcp('qq_forward_view', { sequence, segment: 1 });
    assert.equal(forward.entries[0].text, 'inside forward[image]');
    assert.deepEqual(forward.entries[0].images, [1]);
    assert.deepEqual(forward.entries[0].attachments[0].ref, { sequence, segment: 1, node: 0, imageSegment: 1 });
    await assert.rejects(call(['qq', 'image', JSON.stringify({ sequence, segment: 1, forwardPath: [{ node: 0, segment: 1 }] })]),
      /qq_media_view.*forwardPath requires node/);
    const image = await mcp('qq_media_view', { sequence, segment: 1, node: 0, imageSegment: 1 });
    assert.equal(readFileSync(image.path).toString('base64'), png);
    assert.deepEqual(operations.filter(entry => entry.action === 'get_forward_msg').map(entry => Object.keys(entry.params)[0]),
      ['id', 'message_id', 'id', 'message_id']);
    const preview = await call(['qq', 'forward', String(sequence), '1', '--view', 'compact', '--limit', '1']);
    assert.equal(preview.nextOffset, 1);
    assert.equal(preview.total, 2);
    assert.equal(preview.entries, undefined);
    assert.match(preview.text, /节点0 222：inside forward\[图:1\]/);
    assert.deepEqual(preview.attachments[0].ref, forward.entries[0].attachments[0].ref);
    const next = await mcp('qq_forward_view', { sequence, segment: 1, offset: preview.nextOffset, view: 'compact' });
    assert.equal(next.nextOffset, null);
    const [child, cycle] = forward.entries[1].attachments;
    assert.deepEqual(next.attachments[0].ref, child.ref);
    assert.deepEqual(child.ref, { sequence, segment: 1, forwardPath: [{ node: 1, segment: 0 }] });
    const nested = await call(['qq', 'forward', JSON.stringify(child.ref)]);
    const nestedImage = nested.entries[0].attachments.find(entry => entry.type === 'image');
    const nestedFile = nested.entries[0].attachments.find(entry => entry.type === 'file');
    const nestedText = await mcp('qq_forward_view', { ...next.attachments[0].ref, view: 'compact' });
    assert.match(nestedText.text, /节点0 222：\[文件:0\]\[图:1\]/);
    assert.deepEqual(nestedText.attachments[0].ref, nestedFile.ref);
    assert.deepEqual(nestedText.attachments[1].ref, nestedImage.ref);
    const nestedDownload = await mcp('qq_media_view', nestedText.attachments[1].ref);
    assert.equal(readFileSync(nestedDownload.path).toString('base64'), longInlinePng);
    assert.notEqual(nestedDownload.path, image.path);
    const saved = await mcp('qq_sticker_save', { ...nestedText.attachments[1].ref, tags: ['大笑'] });
    const stickers = await call(['qq', 'sticker-search', JSON.stringify({ sequence, tag: '哈哈哈' })]);
    assert.equal(stickers.items[0].id, saved.id);
    assert.equal(stickers.items[0].autoEnabled, false);
    const collected = await mcp('qq_media_view', { sequence, stickerId: saved.id });
    assert.notEqual(collected.path, nestedDownload.path);
    assert.equal(readFileSync(collected.path).toString('base64'), longInlinePng);
    assert.equal(readFileSync((await mcp('qq_file_view', nestedFile.ref)).path, 'utf8'), 'file attachment');
    await assert.rejects(call(['qq', 'forward', JSON.stringify(cycle.ref)]), /references itself/);
    if (spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0) {
      const voice = await mcp('qq_voice_view', { sequence, segment: 2 });
      assert.equal(voice.durationMs, 100);
      assert.match(voice.path, /voice\.wav$/);
      assert.equal(operations.filter(entry => entry.action === 'get_record').length, 1);
    }
    const file = await mcp('qq_file_view', { sequence, segment: 3 });
    assert.equal(readFileSync(file.path, 'utf8'), 'file attachment');
    assert.equal((await mcp('qq_provider_transcribe', { sequence, segment: 2 })).text, 'provider voice result');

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

    const { result: listed } = await call(['--mcp-stdio'], { method: 'tools/list' });
    assert.ok(!listed.tools.some(tool => tool.name === 'mock_info'));
    const { accounts } = await mcp('qq_capabilities', {});
    assert.equal(accounts.length, 2);
    const capabilities = accounts.find(source => source.account === '111');
    assert.equal(capabilities.provider.version, '8.3.2');
    assert.equal(new Set(capabilities.actions.map(action => action.action)).size, 123);
    assert.equal(capabilities.probes.find(probe => probe.action === 'can_send_image').available, true);

    const parts = [{ type: 'reply', value: String(sequence) }, { type: 'text', value: 'with image' },
      { type: 'image', value: image.path }, { type: 'face', value: '14' }];
    const intent = { operation: 'picture', sequence, parts };
    const first = await mcp('qq_reply', intent);
    assert.equal(first.status, 'SENT');
    assert.deepEqual(await mcp('qq_reply', intent), first);
    const sends = operations.filter(entry => entry.action === 'send_private_msg');
    assert.equal(sends.length, 1);
    assert.deepEqual(sends[0].params.message.map(segment => segment.type), ['reply', 'text', 'image', 'face']);
    assert.equal(String(sends[0].params.message[0].data.id), '40');
    assert.equal(sends[0].params.message[2].data.file, 'base64://' + png);
    const { result: foreign } = await call(['--mcp-stdio'], { method: 'tools/call',
      params: { name: 'qq_send', arguments: { operation: 'cross-peer', account: '111', kind: 'group', peer: '333', parts } } });
    assert.equal(foreign.isError, true);
    assert.match(foreign.content[0].text, /conversation/);
    const { result: otherAccount } = await call(['--mcp-stdio'], { method: 'tools/call',
      params: { name: 'qq_send', arguments: { operation: 'cross-account', account: '777', kind: 'private', peer: '222', parts } } });
    assert.equal(otherAccount.isError, true);
    assert.match(otherAccount.content[0].text, /account and conversation/);
    assert.equal(operations.some(entry => entry.action === 'send_group_msg'), false);
    assert.equal(sends[0].account, 111);

    const failure = await mcp('qq_send', { operation: 'provider-failure', account: '111', kind: 'private', peer: '222',
      parts: [{ type: 'text', value: 'upstream refusal' }] });
    assert.equal(failure.status, 'UNKNOWN');
    assert.equal(failure.retcode, 1200);
    const { elapsedMs, ...diagnostic } = failure.diagnostic;
    assert.ok(elapsedMs >= 0 && failure.finishedAt >= failure.attemptedAt);
    assert.deepEqual(diagnostic, { action: 'send_private_msg', stage: 'provider', code: 'PROVIDER_REPORTED_FAILURE',
      providerStatus: 'failed', message: '发送消息失败 (sequence=0)', wording: 'qq failure; token=[redacted]' });
    assert.deepEqual(await call(['qq', 'operation-status', 'provider-failure']), failure);

    const history = await call(['qq', 'history', '111', 'private', '222', '--limit', '1']);
    const sent = history.messages[0];
    assert.equal(sent.direction, 'outbound');
    assert.match(sent.qq.segments[2].data.sha256, /^[a-f0-9]{64}$/);
    assert.equal((await mcp('qq_recall', { operation: 'recall', sequence: sent.sequence })).status, 'RECALLED');
    assert.equal((await mcp('qq_message_get', { sequence: sent.sequence })).qq.recalled, true);
    assert.equal((await mcp('qq_operation_status', { operation: 'recall' })).recallOf, sent.sequence);

    sockets[0].send(JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 111, user_id: 222,
      group_id: 333, message_id: 44, message: [
        { type: 'at', data: { qq: '111' } },
        { type: 'text', data: { text: ' test mention' } },
        { type: 'file', data: { file_id: 'shared-direct', file: '', file_name: 'group.txt', url: '' } },
      ] }));
    await status(s => s.inbox?.active?.acceptedAt);
    await call(['mock', 'finish']);
    await status(s => s.inbox?.messages === 6 && s.inbox?.active?.acceptedAt);
    await call(['mock', 'finish']);
    await status(s => !s.inbox?.active);
    const mentions = await mcp('qq_mentions', { account: '111', peer: '333' });
    assert.equal(mentions.messages.length, 1);
    const mentionText = await mcp('qq_mentions', { account: '111', peer: '333', view: 'compact' });
    assert.ok(mentionText.text.includes(`#${mentions.messages[0].sequence} `));
    assert.match(mentionText.text, /\[@我\]/);
    assert.ok(mentions.messages[0].finishedAt);
    const completedBatch = await mcp('qq_search', { batchId: mentions.messages[0].batchId });
    assert.ok(completedBatch.messages.some(message => message.sequence === mentions.messages[0].sequence));
    assert.ok(completedBatch.messages.every(message => message.batchId === mentions.messages[0].batchId));
    assert.equal((await mcp('inbox_panel', { mentionsOnly: true })).revision, null);

    const remoteQuery = { account: '777', kind: 'private', peer: '222', limit: 1, import: true };
    const remoteText = await mcp('qq_remote_history', { ...remoteQuery, import: false, view: 'compact' });
    assert.equal(remoteText.nextCursor, '16');
    assert.equal(remoteText.stored, undefined);
    assert.match(remoteText.text, /平台ID:-500 对方：older/);
    assert.doesNotMatch(remoteText.text, /#\d/);
    assert.deepEqual((await mcp('qq_search', { account: '777', messageId: '-500' })).messages, []);
    const older = await mcp('qq_remote_history', remoteQuery);
    assert.equal(older.nextCursor, '16');
    assert.equal(older.messages[0].qq.account, '777');
    assert.equal(older.stored[0].duplicate, false);
    assert.equal((await mcp('qq_remote_history', remoteQuery)).stored[0].duplicate, true);
    const imported = await mcp('qq_remote_history', { ...remoteQuery, view: 'compact' });
    assert.deepEqual(imported.stored[0], { sequence: older.stored[0].sequence, duplicate: true });
    assert.ok(imported.text.includes(`#${older.stored[0].sequence} 平台ID:-500`));
    assert.equal(imported.messages, undefined);
    const found = await mcp('qq_search', { account: '777', kind: 'private', peer: '222', messageId: '-500' });
    assert.equal(found.messages[0].sequence, older.stored[0].sequence);
    await status(s => !s.inbox?.active && s.inbox.queued === 0);
    const single = await mcp('qq_forward', { operation: 'forward-one', account: '111', kind: 'private',
      peer: '222', sequences: [sequence] });
    assert.equal(single.messageId, '1002');
    const merged = await mcp('qq_forward', { operation: 'forward-many', account: '111', kind: 'group',
      peer: '333', sequences: [sequence, mentions.messages[0].sequence] });
    assert.equal(merged.forwardId, 'sent-forward');
    assert.deepEqual(operations.find(entry => entry.action === 'send_forward_msg').params.messages,
      [{ type: 'node', data: { id: 40 } }, { type: 'node', data: { id: 44 } }]);

    const request = { post_type: 'request', request_type: 'group', sub_type: 'add', self_id: 111,
      user_id: 222, group_id: 333, flag: 'provider-request-ticket', time: 123456 };
    for (let i = 0; i < 2; i++) sockets[0].send(JSON.stringify(request));
    await status(s => s.inbox?.messages === 10);
    const events = await mcp('qq_events', { account: '111', kind: 'request' });
    assert.equal(events.signals.length, 1);
    assert.equal(events.signals[0].flag, undefined);
    const decide = { operation: 'decide', sequence: events.signals[0].sequence, approve: false, reason: 'fixture' };
    const decision = await mcp('qq_request_decide', decide);
    assert.equal(decision.status, 'APPLIED');
    assert.equal(JSON.stringify(decision).includes('provider-request-ticket'), false);
    assert.deepEqual(await mcp('qq_request_decide', decide), decision);
    assert.deepEqual(operations.filter(entry => entry.action === 'set_group_add_request').map(entry => entry.params),
      [{ flag: 'provider-request-ticket', approve: false, sub_type: 'add', reason: 'fixture' }]);

    const manage = { operation: 'card', account: '111', action: 'set_group_card',
      params: { group_id: '333', user_id: '222', card: 'fixture' } };
    const managed = await mcp('qq_manage', manage);
    assert.equal(managed.status, 'APPLIED');
    assert.deepEqual(await mcp('qq_operation_status', { operation: 'card' }), managed);
    const rejected = await mcp('qq_manage', { ...manage, operation: 'denied', action: 'set_group_admin',
      params: { group_id: '333', user_id: '222', enable: true } });
    assert.equal(rejected.status, 'REJECTED');
    assert.equal(rejected.retcode, 1);
    assert.equal((await mcp('qq_message_action', { operation: 'react', sequence, action: 'react', emoji: 14 })).status, 'APPLIED');
    assert.deepEqual(operations.find(entry => entry.action === 'set_msg_emoji_like').params, { message_id: 40, emoji_id: 14 });

    const groupMessage = (await mcp('qq_search', { account: '111', kind: 'group', peer: '333', messageId: '44' })).messages[0];
    const shared = await mcp('qq_file_view', { sequence: groupMessage.sequence, segment: 2 });
    assert.equal(shared.name, 'group.txt');
    assert.equal(readFileSync(shared.path, 'utf8'), 'group file bytes');
    assert.equal(operations.some(entry => entry.action === 'get_group_root_files'), false);
    const byId = await call(['qq', 'file', JSON.stringify({ account: '111', group: '333', fileId: 'shared-direct' })]);
    assert.equal(byId.path, shared.path);
    const files = await mcp('qq_group_root_files', { account: '111', group: '333', limit: 1 });
    assert.equal(files.entries[0].kind, 'folder');
    assert.equal(files.nextOffset, 1);
    const directory = await mcp('qq_group_root_files', { account: '111', group: '333', offset: files.nextOffset });
    assert.deepEqual(directory.entries[0].ref, { account: '111', group: '333', fileId: 'fixture' });
    assert.equal((await mcp('qq_file_view', directory.entries[0].ref)).path, shared.path);
    await assert.rejects(call(['qq', 'file', JSON.stringify({ account: '111', group: '333', fileId: 'fixture-file' })]), /provider rejected get_group_file_url \(retcode 1\)/);
    assert.deepEqual(operations.filter(entry => entry.action === 'get_group_file_url').map(entry => entry.params),
      ['shared-direct', 'shared-direct', 'fixture', 'fixture-file'].map(file_id => ({ group_id: 333, file_id })));
    const upload = { operation: 'upload', account: '111', kind: 'group', peer: '333', path: file.path, name: 'fixture.txt' };
    assert.equal((await mcp('qq_upload_file', upload)).status, 'APPLIED');
    assert.equal((await mcp('qq_upload_file', upload)).status, 'APPLIED');
    assert.deepEqual(operations.filter(entry => entry.action === 'upload_group_file').map(entry => entry.params),
      [{ group_id: 333, name: 'fixture.txt', file: 'base64://' + Buffer.from('file attachment').toString('base64') }]);

    const interrupted = { operation: 'send-disconnected', account: '777', kind: 'private', peer: '222',
      parts: [{ type: 'text', value: 'dispatch without a receipt' }] };
    const uncertain = await mcp('qq_send', interrupted);
    assert.equal(uncertain.status, 'UNKNOWN');
    assert.equal(uncertain.diagnostic.code, 'ONEBOT_DISCONNECTED');
    assert.equal(uncertain.diagnostic.stage, 'transport');
    assert.deepEqual(await mcp('qq_send', interrupted), uncertain);
    assert.equal(operations.filter(entry => entry.action === 'send_private_msg' && entry.account === 777).length, 1);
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

test('qq_search combines sender, segment types and time bounds before paging and compact previews keep metadata', async t => {
  const base = Date.UTC(2026, 11, 21, 0, 0, 0);
  t.mock.timers.enable({ apis: ['Date'], now: base });
  const inbox = new Inbox(':memory:');
  const message = (id, sender, sentAt, segments, text = `body-${id}`, extra = {}) => ({
    source: 'onebot:111', id: `${extra.kind ?? 'group'}:${extra.peer ?? '333'}:${id}`,
    text, wake: true,
    qq: { account: '111', kind: extra.kind ?? 'group', peer: extra.peer ?? '333', sender, messageId: id,
      segments: segments.map(type => ({ type, data: { text: `${type}-${id}` } })),
      mentioned: false, ...(sentAt === undefined ? {} : { sentAt }) },
  });
  try {
    inbox.ingest(message('1', '777', 1500, ['video']));
    const unicode = `😀${'字'.repeat(119)}TAIL-SHOULD-NOT-APPEAR`;
    const mixed = inbox.ingest(message('2', '222', 2000, ['text', 'image', 'video'], unicode)).sequence;
    const boundary = inbox.ingest(message('3', '222', 3000, ['file'])).sequence;
    inbox.ingest(message('4', '222', 1000, ['video'], 'older target video'));
    inbox.ingest(message('5', '222', 1200, ['image', 'video'], 'older target image video'));
    inbox.ingest(message('6', '222', 2000, ['image'], 'other room', { kind: 'private', peer: '999' }));
    // Missing sentAt falls back to received_at (currently base + 4000).
    t.mock.timers.setTime(base + 4000);
    const missing = inbox.ingest(message('7', '222', undefined, ['image'], 'missing sent time')).sequence;
    t.mock.timers.setTime(base + 5000);

    const onlyVideo = inbox.search({ account: '111', kind: 'group', peer: '333', sender: '222',
      segmentTypes: ['video'], since: 1500, until: 3000, limit: 20 }, false);
    assert.deepEqual(onlyVideo.messages.map(item => item.sequence), [mixed],
      'other sender video and file at until boundary must not be returned');
    assert.equal(onlyVideo.messages[0].sequence, mixed);

    const anySegment = inbox.search({ account: '111', kind: 'group', peer: '333', sender: '222',
      segmentTypes: ['file', 'image'], limit: 20 }, false);
    assert.deepEqual(anySegment.messages.map(item => item.sequence).sort((a, b) => a - b).length, 4);
    assert.ok(anySegment.messages.some(item => item.sequence === mixed));
    assert.ok(anySegment.messages.some(item => item.sequence === missing));
    assert.ok(anySegment.messages.some(item => item.sequence === boundary));
    const untilExclusive = inbox.search({ account: '111', kind: 'group', peer: '333', sender: '222',
      segmentTypes: ['file'], since: 1500, until: 3000, limit: 20 }, false);
    assert.equal(untilExclusive.messages.length, 0, 'until boundary is exclusive');
    const untilInclusivePast = inbox.search({ account: '111', kind: 'group', peer: '333', sender: '222',
      segmentTypes: ['file'], since: 1500, until: 3001, limit: 20 }, false);
    assert.deepEqual(untilInclusivePast.messages.map(item => item.sequence), [boundary]);

    const missingRange = inbox.search({ account: '111', kind: 'group', peer: '333', sender: '222',
      segmentTypes: ['image'], since: base + 4000, until: base + 4001, limit: 20 }, false);
    assert.deepEqual(missingRange.messages.map(item => item.sequence), [missing]);
    const missingExcluded = inbox.search({ account: '111', kind: 'group', peer: '333', sender: '222',
      segmentTypes: ['image'], since: base + 4000, until: base + 4000, limit: 20 }, false);
    assert.equal(missingExcluded.messages.length, 0);

    // Filters run before LIMIT and the sequence cursor, so pages neither duplicate nor skip matches.
    const fullSequences = [];
    let cursor;
    for (let page = 0; page < 5; page++) {
      const result = inbox.search({ account: '111', kind: 'group', peer: '333', sender: '222',
        segmentTypes: ['video', 'image'], before: cursor, limit: 2 }, false);
      fullSequences.push(...result.messages.map(item => item.sequence));
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    assert.equal(new Set(fullSequences).size, fullSequences.length);
    assert.ok(fullSequences.includes(mixed));
    assert.equal(fullSequences.includes(3), false);

    const compactPage = inbox.search({ account: '111', kind: 'group', peer: '333', sender: '222',
      segmentTypes: ['text', 'image', 'video'], since: 1500, until: 3000, limit: 20, compact: true }, false);
    assert.equal(compactPage.messages.length, 1);
    const compactEntry = compactPage.messages[0];
    assert.equal(compactEntry.sequence, mixed);
    assert.equal(compactEntry.account, '111');
    assert.equal(compactEntry.kind, 'group');
    assert.equal(compactEntry.peer, '333');
    assert.equal(compactEntry.sender, '222');
    assert.equal(compactEntry.time, 2000);
    assert.deepEqual(compactEntry.segmentTypes, ['text', 'image', 'video']);
    assert.equal(Array.from(compactEntry.preview).length, 120);
    assert.equal(compactEntry.preview.endsWith('😀' + '字'.repeat(119)), true);
    assert.equal(JSON.stringify(compactEntry).includes('TAIL-SHOULD-NOT-APPEAR'), false);
    assert.equal(JSON.stringify(compactEntry).includes('"segments"'), false);
    assert.equal('qq' in compactEntry, false);
    const missingCompact = inbox.search({ account: '111', kind: 'group', peer: '333', sender: '222',
      segmentTypes: ['image'], since: base + 4000, until: base + 4001, limit: 20, compact: true }, false).messages[0];
    assert.equal(missingCompact.time, base + 4000);

    const fullPage = inbox.search({ account: '111', kind: 'group', peer: '333', sender: '222',
      segmentTypes: ['text', 'image', 'video'], since: 1500, until: 3000, limit: 20, compact: false }, false);
    assert.equal(fullPage.messages[0].text, unicode);
    assert.equal(fullPage.messages[0].qq.segments.length, 3);
    assert.equal(inbox.qqMessage(mixed).text, unicode);
    assert.equal(inbox.qqMessage(mixed).qq.segments.length, 3);

    assert.throws(() => validateCommand(['qq-search', { segmentTypes: [] }]), /segmentTypes/);
    assert.throws(() => validateCommand(['qq-search', { sender: '' }]), /sender/);
    assert.throws(() => validateCommand(['qq-search', { since: 10, until: 10 }]), /since/);
    assert.throws(() => validateCommand(['qq-search', { since: 11, until: 10 }]), /since/);
    assert.throws(() => validateCommand(['qq-search', { compact: 'yes' }]), /compact/);
    assert.throws(() => validateCommand(['qq-mentions', { sender: '222' }]), /does not accept/);
    const dir = mkdtempSync(join(tmpdir(), 'bm-search-invalid-'));
    try {
      await assert.rejects(executeTool(dir, 'qq_search', { segmentTypes: [] }), /segmentTypes/);
      await assert.rejects(executeTool(dir, 'qq_search', { sender: '' }), /sender/);
      await assert.rejects(executeTool(dir, 'qq_search', { since: 5, until: 5 }), /since/);
      await assert.rejects(executeTool(dir, 'qq_search', { bogus: true }), /Unknown tool or unexpected arguments/);
      await assert.rejects(executeTool(dir, 'qq_mentions', { compact: true }), /Unknown tool or unexpected arguments/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    inbox.close();
  }
});
