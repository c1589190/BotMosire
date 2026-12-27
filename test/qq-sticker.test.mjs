import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, truncateSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Inbox } from '../dist/inbox.js';
import { oneBotEvent } from '../dist/onebot.js';
import { stickerPath, withStickerFile } from '../dist/qq-sticker.js';
import { renderRows } from '../dist/inbox-qq-format.js';
import { validateCommand } from '../dist/control.js';
import { matchSticker, choose, ambiguous } from '../dist/qq-sticker-match.js';

const fixtures = {
  png: 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAEAQMAAACTPww9AAAAA1BMVEX/AAAZ4gk3AAAAC0lEQVQI12NggAAAAAgAAS8g3TEAAAAASUVORK5CYII=',
  gif: 'R0lGODlhBAAEAPAAAP8AAAAAACH5BAAAAAAAIf8LSW1hZ2VNYWdpY2sOZ2FtbWE9MC40NTQ1NDUALAAAAAAEAAQAAAIEhI8JBQA7',
  webp: 'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoEAAQAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA=',
  jpg: '/9j/4AAQSkZJRgABAQAAAAAAAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAAEAAQDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAHCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ADoDFU3/2Q==',
};
const target = { account: '111', kind: 'group', peer: '333' };
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bm-stickers-'));
  const db = join(dir, 'inbox.sqlite');
  const path = join(dir, 'local');
  const ctx = { dir, db, path, inbox: new Inbox(db) };
  t.after(() => { ctx.inbox.close(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(path, fixtures.png, 'base64');
  ctx.save = (params = {}, conversation = target) => withStickerFile(dir, path, async (file, temporary) =>
    ctx.inbox.stickers.save({ target: conversation, query: { tags: ['大笑'], ...params }, file, temporary }));
  return ctx;
}

test('stickers validate actual image bytes and preserve originals, including the 8 MiB boundary', async t => {
  const ctx = setup(t);
  for (const [format, value] of Object.entries(fixtures)) {
    writeFileSync(ctx.path, value, 'base64');
    const result = await ctx.save();
    assert.equal(result.format, format);
    assert.deepEqual(readFileSync(stickerPath(ctx.dir, ctx.inbox.stickers.get(target, result.id))), Buffer.from(value, 'base64'));
  }
  const link = join(ctx.dir, 'link');
  symlinkSync(ctx.path, link);
  await assert.rejects(withStickerFile(ctx.dir, link, assert.fail));
  writeFileSync(ctx.path, 'oops');
  await assert.rejects(ctx.save());
  writeFileSync(ctx.path, Buffer.from(fixtures.png, 'base64').subarray(0, 38));
  await assert.rejects(ctx.save());
  writeFileSync(ctx.path, fixtures.png, 'base64');
  truncateSync(ctx.path, 8 * 1024 * 1024);
  await ctx.save();
  truncateSync(ctx.path, 8 * 1024 * 1024 + 1);
  await assert.rejects(ctx.save(), /8 MiB/);
  assert.equal(ctx.inbox.stickers.list(target).length, 5);
});

test('deduplication preserves eligibility and scopes, unrelated deletion cannot destroy the last copy', async t => {
  const ctx = setup(t);
  const [a, b] = await Promise.all([ctx.save(), ctx.save()]);
  assert.equal(a.id, b.id);
  assert.notEqual(a.duplicate, b.duplicate);
  const merged = await ctx.save({ tags: ['猫'], autoEnabled: true });
  assert.deepEqual(merged.tags, ['大笑', '猫']);
  const other = { ...target, account: '444' };
  const second = await ctx.save({ tags: ['私有'] }, other);
  rmSync(ctx.path);
  ctx.inbox.close(); ctx.inbox = new Inbox(ctx.db);
  const lib = ctx.inbox.stickers;
  assert.equal(lib.get(target, a.id).autoEnabled, false);
  assert.throws(() => lib.get(target, second.id));
  const peer = { ...target, peer: '555' };
  assert.equal(lib.search(peer, {}).total, 0);
  lib.manage(target, { action: 'update', id: a.id, scope: 'account', enabled: false });
  assert.throws(() => lib.get(peer, a.id));
  lib.manage(target, { action: 'update', id: a.id, enabled: true });
  const path = stickerPath(ctx.dir, lib.get(peer, a.id));
  lib.manage(other, { action: 'delete', id: second.id });
  assert.ok(existsSync(path));
  lib.manage(target, { action: 'delete', id: a.id });
  assert.ok(!existsSync(path));
});

test('sticker markers keep the original index and mixed or partial locators fail closed', () => {
  const qq = { ...target, sender: '444', segments: [{ type: 'text', data: { text: 'test' } }, { type: 'image', data: {} },
    { type: 'image', data: { subType: 1 } }, { type: 'face', data: { id: '9' } }] };
  assert.match(renderRows([{ sequence: 42, qq, text: 'test', receivedAt: 1 }]), /\[图:1\]\[表情包:2\]\[表情:9\]/);
  for (const q of [{ sequence: 1, path: '/tmp/foo' }, { sequence: 1, segment: 1, imageSegment: 2 }, { ...target, path: '/tmp/foo' }]) {
    assert.throws(() => validateCommand(['qq-sticker-save', { ...q, tags: ['a'] }]));
  }
});

const group = (id, message, user_id = 222) => oneBotEvent({ post_type: 'message', self_id: 111,
  user_id, message_type: 'group', group_id: 333, message_id: id, message }, '111');
function send(ctx, operation, messageId, sticker, sequence, status = 'SENT') {
  const chat = { text: '哈哈哈', sticker };
  const entry = ctx.inbox.beginSend(operation, target, chat.text, undefined, undefined, sequence, { chat });
  return entry.fresh ? ctx.inbox.finishSend(operation, { status, messageId }, chat) : entry.record;
}
function register(ctx, task) {
  return ctx.inbox.beginSend(task.operation, target, '[表情包]', [{ type: 'image', data: { subType: 1 } }],
    undefined, undefined, { parent: task.parent, id: task.item.id });
}

test('queued follow-up resumes only before registration; uncertain child never resends or changes parent status', async t => {
  const ctx = setup(t);
  const saved = await ctx.save();
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  assert.equal(send(ctx, 'failed', undefined, '大笑', undefined, 'UNKNOWN').sticker, undefined);
  const parent = send(ctx, 'parent', '10', '大笑');
  assert.equal(parent.sticker.status, 'QUEUED');
  assert.equal(await ctx.inbox.stickerQueue.next(), undefined);
  assert.throws(() => send(ctx, 'parent', '11', false), /already used/);
  ctx.inbox.close(); ctx.inbox = new Inbox(ctx.db);
  t.mock.timers.tick(900);
  const task = await ctx.inbox.stickerQueue.next();
  assert.equal(task.operation, parent.sticker.operation);
  assert.throws(() => ctx.inbox.beginSend(task.operation, target, 'competing'), /reserved/);
  assert.ok(register(ctx, task).fresh);
  ctx.inbox.close(); ctx.inbox = new Inbox(ctx.db);
  const retry = send(ctx, 'parent', '12', '大笑');
  assert.equal(retry.status, 'SENT');
  assert.equal(retry.sticker.status, 'UNKNOWN');
  assert.equal(await ctx.inbox.stickerQueue.next(), undefined);
  assert.throws(() => register(ctx, task), /no longer eligible/);
  assert.equal(ctx.inbox.stickers.get(target, saved.id).useCount, 0);
});

test('automatic decisions reserve per-batch and hourly limits; cancellation, expiry, recall and deletion skip dispatch', async t => {
  const ctx = setup(t);
  const saved = await ctx.save({ autoEnabled: true });
  const { inbox } = ctx;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const config = auto => inbox.stickerQueue.configure({ action: 'update', patch: { auto } });
  config({ enabled: true, probability: 0, cooldownSeconds: 0, maxPerHour: 1 });
  assert.equal(send(ctx, 'zero', '1').sticker, undefined);
  config({ probability: 1 });
  assert.equal(send(ctx, 'zero', '1').sticker, undefined);
  assert.equal(send(ctx, 'off', '2', false).sticker, undefined);
  inbox.ingest(group(90, '[CQ:at,qq=111] hey'));
  const batch = inbox.offer();
  assert.equal(send(ctx, 'first', '3').sticker.trigger, 'auto');
  config({ maxPerHour: 5 });
  assert.equal(send(ctx, 'same-batch', '4').sticker, undefined);
  inbox.accept(batch.id); inbox.finish(batch.id);
  config({ maxPerHour: 1 });
  assert.equal(send(ctx, 'hourly', '5').sticker, undefined);
  config({ enabled: false }); config({ enabled: true });
  assert.equal(inbox.lookupSend('first').sticker.reason, 'AUTO_DISABLED');
  send(ctx, 'stale', '6', '大笑');
  t.mock.timers.tick(30001);
  assert.equal(await inbox.stickerQueue.next(), undefined);
  assert.equal(inbox.lookupSend('stale').sticker.reason, 'EXPIRED');
  send(ctx, 'recalled', '7', '大笑');
  const seq = inbox.history({ ...target, limit: 1 }).messages[0].sequence;
  inbox.beginSend('recall', target, '', undefined, seq);
  inbox.finishSend('recall', { status: 'RECALLED' });
  t.mock.timers.tick(1000);
  assert.equal(await inbox.stickerQueue.next(), undefined);
  assert.equal(inbox.lookupSend('recalled').sticker.reason, 'PARENT_RECALLED');
  send(ctx, 'deleted', '8', '大笑');
  t.mock.timers.tick(1000);
  const task = await inbox.stickerQueue.next();
  inbox.stickers.manage(target, { id: saved.id, action: 'delete' });
  assert.throws(() => register(ctx, task), /no longer eligible/);
  assert.equal(inbox.lookupSend('deleted').sticker.reason, 'STICKER_DISABLED');
});

test('follow-up is independently indexed and quotable without extending or redirecting attention', async t => {
  const ctx = setup(t);
  const saved = await ctx.save();
  const { inbox } = ctx;
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const original = inbox.ingest(group(1, 'before'));
  send(ctx, 'parent', '10', '大笑', original.sequence);
  t.mock.timers.tick(900);
  const task = await inbox.stickerQueue.next();
  register(ctx, task);
  // Provider self echo may precede the response and include the entire upload.
  inbox.ingest(oneBotEvent({ post_type: 'message_sent', self_id: 111, user_id: 111, message_type: 'group', group_id: 333,
    message_id: 11, message: [{ type: 'image', data: { file: 'base64://sensitive', subType: 1 } }] }, '111'));
  for (let i = 0; i < 2; i++) inbox.finishSend(task.operation, { status: 'SENT', messageId: '11' });
  assert.doesNotMatch(JSON.stringify(inbox.history({ ...target, limit: 2 })), /sensitive|base64:/);
  assert.equal(inbox.stickers.get(target, saved.id).useCount, 1);
  assert.equal(inbox.lookupSend('parent').sticker.messageId, '11');
  assert.deepEqual(inbox.history({ ...target, limit: 2 }).messages.map(m => m.qq.messageId), ['11','10']);
  t.mock.timers.setTime(start + 180000);
  inbox.ingest(group(2, 'at boundary'));
  t.mock.timers.tick(1);
  inbox.ingest(group(3, 'expired'));
  inbox.ingest(group(4, '[CQ:reply,id=11] explicit', 444));
  const batch = inbox.offer();
  assert.deepEqual(batch.messages.map(m => m.qq.messageId), ['2','4']);
  assert.match(batch.messages[0].autoInjection, /对话对象/);
  inbox.accept(batch.id); inbox.finish(batch.id);
  inbox.beginSend('solo', target, '[表情包]', undefined, undefined, original.sequence, { direct: 'direct:x', id: saved.id });
  inbox.finishSend('solo', { status: 'SENT', messageId: '12' });
  inbox.ingest(group(5, 'renewed'));
  assert.equal(inbox.offer().messages[0].qq.messageId, '5');
});

test('changing eligibility before dispatch cancels a pending task; failed child never counts as a successful use', async t => {
  const ctx = setup(t);
  const saved = await ctx.save();
  const { inbox } = ctx;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  send(ctx, 'hide', '80', '大笑');
  inbox.stickers.manage(target, { id: saved.id, action: 'update', enabled: false });
  inbox.stickerQueue.recheck();
  inbox.stickers.manage(target, { id: saved.id, action: 'update', enabled: true });
  assert.equal(inbox.lookupSend('hide').sticker.status, 'SKIPPED');
  send(ctx, 'visible', '81', '大笑');
  t.mock.timers.tick(900);
  const task = await inbox.stickerQueue.next();
  register(ctx, task);
  inbox.finishSend(task.operation, { status: 'FAILED_BEFORE_SEND' });
  assert.equal(inbox.lookupSend('visible').status, 'SENT');
  assert.equal(inbox.lookupSend('visible').sticker.status, 'FAILED_BEFORE_SEND');
  assert.equal(inbox.stickers.get(target, saved.id).useCount, 0);
  assert.equal(inbox.stickerQueue.nextTime(), undefined);
});

test('rules favor exact labels, aliases and typical lines, avoid ambiguous choices and downweight recent pictures', () => {
  const items = ['大笑', '晚安', '委屈'].map((s, id) => ({ id, tags: [s], description: '', examples: id === 1 ? ['准备睡了'] : [] }));
  for (const text of ['哈哈哈哈哈', '大笑', '笑死我了']) assert.equal(matchSticker(items, text, []).id, 0);
  assert.equal(matchSticker(items, '准备睡了', []).id, 1);
  assert.equal(matchSticker(items, '完全无关', []), undefined);
  assert.equal(matchSticker(items, '笑死，晚安', []), undefined);
  assert.equal(ambiguous('我真的没哭'), true);
  assert.equal(choose(items, [0], () => .12).id, 1);
  assert.equal(choose(items, [], () => .12).id, 0);
});
