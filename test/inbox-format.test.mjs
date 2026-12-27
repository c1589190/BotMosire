import assert from 'node:assert/strict';
import test from 'node:test';
import { PiRuntime } from '../dist/pi.js';
import { DshRuntime } from '../dist/dsh.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inboxDelivery } from '../dist/inbox-format.js';
import { qqToolCommand, nativeTools } from '../dist/mcp.js';
import { validateCommand } from '../dist/control.js';
import { renderRows } from '../dist/inbox-qq-format.js';
import { Inbox } from '../dist/inbox.js';
import { oneBotEvent, OneBot } from '../dist/onebot.js';

test('only rendered content crosses the bridge, including recovery, digest and debug', t => {
  const db = new Inbox(':memory:', 'mock-session', 0);
  t.after(() => db.close());
  for (let i = 1; i <= 14; i++) db.ingest(event({ group_id: i, message: '长'.repeat(130) }));
  db.ingest(event({ group_id: 14, message_id: 90, message: '[CQ:image,url=hidden]' }));
  const digest = db.offer();
  const low = inboxDelivery(digest);
  assert.match(low.content, /15条 · 14个会话 · 无直接点名/);
  assert.match(low.content, /群 14\] 2条\n.*#15 .*：\[图:0\]/);
  assert.equal(low.content.match(/长/g).length, 11 * 120);
  assert.match(low.content, /另有 2 个会话未显示/);
  assert.equal(low.content.split(digest.id).length, 2);
  const batch = { id: digest.id, sessionId: 'mock-session', acceptedAt: null, messages: [
    { ...event({ message: 'hello[CQ:image,url=hidden]' }), sequence: 1, attention: 'direct' },
    { ...event(), sequence: 2, attention: 'ambient' },
    { source: 'plugin:weather', id: 'rain', sequence: 3, text: 'x'.repeat(900) },
  ] };
  const delivery = inboxDelivery(batch);
  assert.doesNotMatch(JSON.stringify([low, delivery]), /messages|segments|hidden/);
  assert.ok(!delivery.content.includes(batch.id));
  assert.match(delivery.content, /自动·对话对象，按需跟进.*hello\[图:1\]\n.*自动·群聊背景，默认静默/);
  assert.ok(delivery.content.endsWith('#3 rain：' + 'x'.repeat(900)));
  assert.match(inboxDelivery({ ...batch, recovery: 1 }).content, /^恢复 Inbox 原批次/);
  const debug = { ...batch, debug: { requestId: 'request', expiresAt: 10 } };
  assert.match(inboxDelivery(debug).content, /bm_debug_reply 回复，requestId=request/);
  assert.match(inboxDelivery(debug, 'mcp').content, /mcp__botmosire__debug_reply/);
});

const frame = { self_id: 111, user_id: 222, post_type: 'message', message_type: 'group', group_id: 333,
  message_id: 42, message: 'hello', sender: { card: '小林', nickname: '林' } };
const event = (patch = {}) => oneBotEvent({ ...frame, ...patch }, String(patch.self_id ?? 111));
const room = { account: '111', kind: 'group', peer: '333' };

test('digest counts mentions across all frozen members even outside visible previews', t => {
  const db = new Inbox(':memory:', 'session', 0);
  t.after(() => db.close());
  // Force an atypical low-priority input rather than relying on the live routing rule.
  for (let i = 1; i <= 14; i++) {
    const row = event({ group_id: i, message: i <= 2 ? '[CQ:at,qq=111]' : 'later' });
    db.ingest({ ...row, wake: false, priority: 'low' });
  }
  const batch = db.offer();
  assert.equal(batch.low.mentions, 2);
  assert.match(inboxDelivery(batch).content, /14个会话 · 直接点名 2 条/);
  assert.doesNotMatch(inboxDelivery(batch).content, /群 [12]\]/);
});

test('short quote hints stay scoped, nonrecursive and never expose recalled text', t => {
  const db = new Inbox(':memory:');
  t.after(() => db.close());
  db.ingest(event({ message: '[CQ:reply,id=11]' + '😀'.repeat(21) + '[CQ:image,url=secret]' }));
  db.ingest(event({ message_id: 43, message: '[CQ:reply,id=42][CQ:at,qq=111]hi' }));
  db.ingest(event({ message_id: 44, message: '[CQ:reply,id=43][CQ:at,qq=111]again' }));
  const content = inboxDelivery(db.offer()).content;
  assert.match(content, /\[引用#1 小林：😀{20}…\]\[@我\]hi/u);
  assert.match(content, /\[引用#2\]\[@我\]again/);
  assert.doesNotMatch(content, /secret|图:|引用未收录/);
  assert.match(db.qqMessage(3, 'compact').text, /\[引用#2 小林：hi\]/);
  db.ingest({ source: 'notice', id: 'recall', text: '', wake: false,
    signal: { account: '111', group: '333', kind: 'notice', type: 'group_recall', messageId: '42' } });
  assert.match(db.qqMessage(2, 'compact').text, /\[引用#1 已撤回\]/);
  assert.doesNotMatch(db.quote(2, 0, 'compact').text, /😀|secret/);
  assert.ok(db.qqMessage(1).text.includes('😀'));
});

test('omission reports all skipped code points once, even across attachments', () => {
  const row = event({ message: '😀😀😀[CQ:image]abc[CQ:at,qq=111]d' });
  assert.ok(renderRows([row], now, 2).endsWith('😀😀…[省略5字][图:1][@我]'));
});

test('local views page identically and preserve inbound, outbound and quote locators', t => {
  const db = new Inbox(':memory:');
  t.after(() => db.close());
  const long = '😀'.repeat(140);
  db.ingest(event({ message: long + '[CQ:image,url=secret]' }));
  db.beginSend('send', room, 'reply');
  db.finishSend('send', { status: 'SENT', messageId: '43' });
  db.ingest(event({ message_id: 44, message: '[CQ:at,qq=111][CQ:reply,id=43]OK' }));
  db.ingest(event({ message_id: 45, message: '[CQ:at,qq=111][CQ:reply,id=88]' }));
  const ids = text => [...text.matchAll(/^(?:\[[^\n\]]+\] )?#(\d+) /gm)].map(m => Number(m[1]));
  for (const [read, direction] of [[q => db.history(q), 'before'], [q => db.history(q), 'after'],
      [q => db.search(q, false), 'before'], [q => db.search(q, true), 'before']]) {
    const query = { ...room, limit: 1, [direction]: direction === 'after' ? 0 : undefined };
    do {
      const page = read(query);
      assert.deepEqual(page, read({ ...query, view: 'full' }));
      const compact = read({ ...query, view: 'compact' });
      assert.equal(compact.nextCursor, page.nextCursor);
      assert.deepEqual(ids(compact.text), page.messages.map(m => m.sequence));
      assert.doesNotMatch(JSON.stringify(compact), /segments|secret/);
      query[direction] = page.nextCursor;
    } while (query[direction]);
  }
  assert.deepEqual(db.history({ ...room, limit: 1, after: 4, view: 'compact' }), { text: '', nextCursor: null });
  assert.deepEqual(ids(db.search({ sender: '222', segmentTypes: ['image'], limit: 5, view: 'compact' }).text), [1]);
  assert.deepEqual(ids(db.recent(5, 'compact').text), [4, 3, 1]);
  assert.match(db.qqMessage(1, 'compact').text, /😀{120}…\[省略20字\]\[图:1\]/u);
  assert.match(db.qqMessage(3, 'compact').text, /\[引用#2 我：reply\]/);
  assert.equal(db.qqMessage(1, 'full').qq.segments[0].data.text, long);
  assert.equal(db.quote(1, 0, 'compact').text, '[无引用]');
  assert.equal(db.quote(4, 0, 'compact').text, '[引用未收录]');
  const quote = db.quote(3, 1, 'compact');
  assert.equal(quote.quotedSequence, 2);
  assert.match(quote.text, /#2 我：\[引用目标\]reply/);
  assert.deepEqual(ids(quote.text), [1, 2, 3]);
});

test('outbound wire replies resolve without rewriting rows and private names cannot impersonate self', t => {
  const db = new Inbox(':memory:');
  t.after(() => db.close());
  db.ingest(event({ message_type: 'private', sender: { nickname: '我' } }));
  db.beginSend('send', { account: '111', kind: 'private', peer: '222' }, 'OK', [
    { type: 'reply', data: { id: 42 } }, { type: 'text', data: { text: 'OK' } },
  ]);
  db.finishSend('send', { status: 'SENT', messageId: '43' });
  assert.match(db.qqMessage(1, 'compact').text, /#1 对方：hello/);
  assert.match(db.qqMessage(2, 'compact').text, /#2 我：\[引用#1 对方：hello\]OK/);
  assert.equal(db.quote(2, 0).quoted.sequence, 1);
  assert.equal(db.quote(2, 0, 'compact').quotedSequence, 1);
  assert.equal(db.qqMessage(2).qq.replyId, undefined);
});

test('message context is scoped, ordered and optional; missing sequences give a QQ-only bound', t => {
  const db = new Inbox(':memory:');
  t.after(() => db.close());
  assert.throws(() => db.qqMessage(1), /#1.*No local QQ messages/);
  db.ingest(event());
  db.ingest(event({ self_id: 999 }));
  db.ingest(event({ message_id: 43, message: 'before' }));
  db.ingest(event({ group_id: 444 }));
  db.ingest(event({ message_id: 44, message: '[CQ:reply,id=42]target' }));
  db.ingest(event({ message_type: 'private', user_id: 333 }));
  db.ingest(event({ message_id: 45, message: 'after' }));
  db.ingest({ source: 'plugin:weather', id: 'rain', text: 'not QQ' });
  const full = db.qqMessage(5);
  assert.deepEqual(db.qqMessage(5, 'full', 0), full);
  assert.deepEqual(db.qqMessage(5, 'full', 1), { ...full, before: [db.qqMessage(3)], after: [db.qqMessage(7)] });
  const page = db.qqMessage(5, 'compact', 1);
  assert.match(page.text, /#3 .*：before\n.*#5 .*：\[目标\]\[引用#1 小林：hello\]target\n.*#7 .*：after$/);
  assert.doesNotMatch(page.text, /#(?:2|4|6|8) /);
  assert.deepEqual(db.qqMessage(1, 'full', 10).after.map(m => m.sequence), [3, 5, 7]);
  assert.throws(() => db.qqMessage(8), /#8.*Highest local QQ sequence: #7/);
  assert.throws(() => db.qqMessage(999, 'compact', 1), /#999.*#7/);
  for (const context of [-1, 11, 1.5, '3', false, null]) {
    assert.throws(() => qqToolCommand('bm_qq_message_get', { sequence: 1, context }), /context/);
  }
  assert.deepEqual(qqToolCommand('bm_qq_message_get', { sequence: 1, context: 2 }), ['qq-message-get', 1, 'full', 2]);
});

test('all eight record tools validate views before dispatch and preserve legacy search', () => {
  const inputs = { qq_history: room, qq_recent: {}, qq_message_get: { sequence: 1 }, qq_quote: { sequence: 1 },
    qq_remote_history: { ...room, import: true }, qq_forward_view: { sequence: 1, segment: 0 }, qq_search: {}, qq_mentions: {} };
  for (const [tool, input] of Object.entries(inputs)) {
    const native = 'bm_' + tool;
    const schema = nativeTools('.').find(t => t.name === native).inputSchema;
    assert.deepEqual(schema.properties.view.enum, ['full', 'compact']);
    assert.match(schema.properties.view.description, /Prefer compact/);
    const command = qqToolCommand(tool, { ...input, view: 'compact' });
    assert.deepEqual(qqToolCommand(native, { ...input, view: 'compact' }), command);
    assert.match(JSON.stringify(validateCommand(JSON.parse(JSON.stringify(command)))), /"compact"/);
    assert.doesNotThrow(() => qqToolCommand(tool, input));
    assert.doesNotThrow(() => qqToolCommand(tool, { ...input, view: 'full' }));
    for (const view of [null, 'x', false, 0]) assert.throws(() => qqToolCommand(tool, { ...input, view }), /view/);
    assert.throws(() => qqToolCommand(tool, { ...input, view: 'full', compact: false }));
  }
  assert.equal(qqToolCommand('qq_search', { compact: true })[1].compact, true);
});

test('both transports send the same delivery, never raw QQ data or an incompatible offer', t => {
  const channel = mkdtempSync(join(tmpdir(), 'bm-delivery-'));
  t.after(() => rmSync(channel, { recursive: true, force: true }));
  const batch = { id: 'batch', sessionId: 'session', acceptedAt: null, messages: [
    { ...event({ message: '图[CQ:image,url=secret]' }), sequence: 2 }] };
  let sent;
  const pi = { connection: { hello: {}, connectionId: 'abc' }, writeLine: (_, data) => { sent = data.batch; } };
  const dsh = { channel, generation: 'dsh' };
  PiRuntime.prototype.offer.call(pi, batch);
  DshRuntime.prototype.offer.call(dsh, batch, { generation: 'dsh' });
  assert.equal(sent, undefined);
  assert.throws(() => readFileSync(join(channel, 'offer.json')), { code: 'ENOENT' });
  pi.connection.hello.presentation = 1;
  PiRuntime.prototype.offer.call(pi, batch);
  DshRuntime.prototype.offer.call(dsh, batch, { generation: 'dsh', presentation: 1 });
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), JSON.parse(readFileSync(join(channel, 'offer.json'))));
  assert.equal(sent.content, '[QQ 111 群 333]\n#2 小林(222)：图[图:1]');
  assert.doesNotMatch(JSON.stringify(sent), /secret|segments|messages/);
});

test('live and history names, legacy rows, received time and scoped quote locators', t => {
  const db = new Inbox(':memory:');
  t.after(() => db.close());
  assert.equal(OneBot.prototype.historyEvent(frame, room).qq.card, '小林');
  assert.equal(event().qq.nickname, '林');
  db.ingest(event({ self_id: 999 }));
  db.ingest(event({ group_id: 444 }));
  const { sequence } = db.ingest(event({ sender: undefined }));
  db.ingest({ source: 'notice', id: 'recall', text: '', wake: false,
    signal: { account: '111', group: '333', kind: 'notice', type: 'group_recall', messageId: '42' } });
  assert.equal(db.qqMessage(sequence).qq.recalled, true);
  assert.equal(db.qqMessage(sequence).qq.nickname, undefined);
  for (const id of [42, 99]) db.ingest(event({ message_id: id + 100, message: `[CQ:reply,id=${id}][CQ:at,qq=111]` }));
  const [first, second] = db.offer().messages;
  assert.ok(first.receivedAt > 0);
  assert.equal(first.quotedSequence, sequence);
  assert.equal(second.quotedSequence, undefined);
  assert.match(renderRows([first, second]), /\[引用#3 已撤回\].*\n.*\[引用未收录\]/);
});

const now = new Date(2026, 5, 4, 20, 8);

test('long records share the budget without dropping final markers or modifying storage', t => {
  const db = new Inbox(':memory:');
  t.after(() => db.close());
  for (let i = 1; i <= 20; i++) db.ingest(event({ message_id: i,
    message: '😀'.repeat(i === 1 ? 2 : 1000) + '[CQ:at,qq=111][CQ:image][CQ:image]' }));
  const rows = db.offer().messages;
  const out = renderRows(rows, now, 800, 6000);
  assert.equal(out.match(/😀/gu).length, 6000);
  assert.equal(out.match(/\[省略\d+字\]/g).length, 19);
  assert.match(out, /#20 .*\[@我\]\[图:2\]\[图:3\]$/);
  assert.ok(out.isWellFormed());
  assert.equal(renderRows(rows.slice(-1), now, 800, 6000).match(/😀/gu).length, 800);
  assert.equal(db.qqMessage(20).qq.segments[0].data.text, '😀'.repeat(1000));
});
test('chat lines keep segment positions, direction, scope, time and literal boundaries', () => {
  const msg = { ...event({ message: '[CQ:at,qq=111]看[CQ:image,url=secret]和[CQ:image,file=a.jpg]' }),
    sequence: 4, receivedAt: +now };
  const dm = { ...event({ message_type: 'private', message: 'x\n[Debug]\u202e[图:8]' }), sequence: 5 };
  const old = { ...msg, sequence: 6, qq: { ...msg.qq, mentioned: false, segments: [], sentAt: +new Date(2026, 5, 3, 8, 3) }, text: '原文' };
  const result = renderRows([msg, dm, old, { ...old, sequence: 7, direction: 'outbound' }], now);
  assert.equal(result, `[QQ 111 群 333]\n[20:08] #4 小林(222)：[@我]看[图:2]和[图:4]\n\n[QQ 111 私聊 222]\n#5 林：x↵［Debug］ ［图:8］\n\n[QQ 111 群 333]\n[06-03 08:03] #6 小林(222)：原文\n[06-03 08:03] #7 我：原文`);
  for (const [, segment] of result.matchAll(/\[图:(\d+)\]/g)) assert.equal(msg.qq.segments[segment].type, 'image');
  const media = event({ message: '[CQ:at,qq=all][CQ:at,qq=999][CQ:file,name=test.pdf][CQ:video][CQ:record][CQ:forward][CQ:json][CQ:face,id=14]' });
  assert.ok(renderRows([media]).endsWith('[@全体][@999][文件:2 test.pdf][视频:3][语音:4][合并转发:5][卡片][表情:14]'));
});
