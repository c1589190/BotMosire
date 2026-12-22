import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Inbox, replyAttentionBonus } from '../dist/inbox.js';
import { oneBotEvent, parseFrame } from '../dist/onebot.js';

const account = '111';
const peer = '333';
const base = { post_type: 'message', self_id: 111, user_id: 222 };
const group = (id, message, user_id = 222) => oneBotEvent({
  ...base, user_id, message_type: 'group', group_id: 333, message_id: id, message,
}, account);

test('OneBot preserves IDs and recognizes CQ and structured mention/reply segments', () => {
  const frame = parseFrame('{"post_type":"message","message_type":"private","self_id":111,"user_id":9007199254740993,"message_id":-9007199254740995,"message":"hello"}');
  assert.equal(oneBotEvent(frame, account).id, 'private:9007199254740993:-9007199254740995');
  assert.equal(oneBotEvent({ ...frame, user_id: 111 }, account), undefined);
  assert.equal(oneBotEvent({ ...frame, post_type: 'message_sent' }, account), undefined);
  assert.equal(oneBotEvent(frame, '222'), undefined);
  const mentioned = group(1, '[CQ:reply,id=-17][CQ:at,qq=111] &#91;example&#93; &amp; text');
  assert.equal(mentioned.wake, true);
  assert.equal(mentioned.qq.replyId, '-17');
  assert.equal(mentioned.text, '[reply][at 111] [example] & text');
  const ordinary = group(2, [{ type: 'at', data: { qq: 'all' } }, { type: 'image', data: { file: 'example' } }]);
  assert.equal(ordinary.wake, false);
  assert.deepEqual(ordinary.qq.segments[1], { type: 'image', data: { file: 'example' } });
});

test('reply attention decays from a finite peak to the promotion threshold', () => {
  assert.deepEqual([0, 90_000, 180_000, 270_000].map(replyAttentionBonus), [800, 400, 200, 100]);
});

test('only one identifiable recipient gets full attention, even when another member interrupts', () => {
  for (const [parts, mixed, expected] of [
    [undefined, false, ['222']], [undefined, true, []],
    [[{ type: 'at', data: { qq: '444' } }], true, ['444']],
    [[{ type: 'reply', data: { id: '1' } }, { type: 'at', data: { qq: '444' } }], true, ['222']],
  ]) {
    const inbox = new Inbox(':memory:');
    try {
      inbox.ingest(group(1, '[CQ:at,qq=111] hello'));
      if (mixed) inbox.ingest(group(2, '[CQ:at,qq=111] hi', 444));
      const batch = inbox.offer();
      inbox.accept(batch.id);
      inbox.ingest(group(3, 'noise', 555));
      inbox.beginSend('send', { account, kind: 'group', peer }, 'hello', parts);
      inbox.finishSend('send', { status: 'SENT', messageId: '10' });
      inbox.finish(batch.id);
      inbox.ingest(group(4, 'follow-up'));
      inbox.ingest(group(5, 'another', 444));
      const messages = inbox.offer().messages;
      assert.equal(messages.length, 2);
      assert.deepEqual(messages.filter(m => m.autoInjection.includes('对话对象')).map(m => m.qq.sender), expected);
    } finally { inbox.close(); }
  }
});

test('only fresh confirmed sends refresh attention for the same account and group', t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const root = mkdtempSync(join(tmpdir(), 'botmosire-attention-'));
  const path = join(root, 'inbox.sqlite');
  let inbox = new Inbox(path);
  const target = { account, kind: 'group', peer };
  try {
    const original = inbox.ingest(group(1, 'backlog'));
    inbox.beginSend('first', target, 'hello', undefined, undefined, original.sequence);
    t.mock.timers.setTime(start + 5000);
    const sent = inbox.finishSend('first', { status: 'SENT', messageId: '10' });
    inbox.ingest(group(2, 'follow-up'));
    inbox.ingest({ ...group(3, 'history'), historical: true });
    for (const [self_id, group_id] of [[111, 444], [555, 333]]) {
      inbox.ingest(oneBotEvent({ ...base, self_id, group_id, message_type: 'group',
        message_id: 4, message: 'unrelated' }, String(self_id)));
    }
    inbox.close();
    inbox = new Inbox(path);
    t.mock.timers.setTime(sent.finishedAt + 90_000);
    inbox.ingest(group(20, 'another person', 444));
    inbox.ingest(group(21, '[CQ:at,qq=444] talking elsewhere'));
    inbox.ingest(group(22, '[CQ:reply,id=20] not for you'));
    t.mock.timers.setTime(sent.finishedAt + 90_001);
    inbox.ingest(group(23, 'ambient expired', 444));
    t.mock.timers.setTime(sent.finishedAt + 180_000);
    inbox.ingest(group(5, 'at boundary'));
    inbox.beginSend('uncertain', target, 'maybe');
    inbox.finishSend('uncertain', { status: 'UNKNOWN' });
    inbox.finishSend('first', { status: 'SENT', messageId: '10' });
    t.mock.timers.setTime(sent.finishedAt + 180_001);
    inbox.ingest(group(6, 'expired'));
    inbox.ingest(group(7, '[CQ:reply,id=10] explicit'));
    inbox.ingest(group(24, '[CQ:at,qq=111] direct', 444));
    const batch = inbox.offer();
    assert.deepEqual(batch.messages.map(m => m.qq.messageId), ['2', '20', '5', '7', '24']);
    assert.match(batch.messages[0].autoInjection, /自动注入（对话对象）/);
    assert.match(batch.messages[1].autoInjection, /自动注入（群聊背景）.*打扰/);
    assert.equal(batch.messages[1].text, 'another person');
    assert.equal(batch.messages[3].autoInjection, undefined);
    assert.equal(batch.messages[4].autoInjection, undefined);
    inbox.close();
    inbox = new Inbox(path);
    assert.deepEqual(inbox.offer().messages, batch.messages);
    inbox.accept(batch.id);
    inbox.finish(batch.id);
    assert.equal(inbox.status().lowQueued, 7);
    inbox.beginSend('second', target, 'more');
    inbox.finishSend('second', { status: 'SENT', messageId: '11' });
    assert.equal(inbox.ingest(group(6, 'expired')).duplicate, true);
    inbox.ingest(group(8, 'renewed'));
    assert.deepEqual(inbox.offer().messages.map(m => m.qq.messageId), ['8']);
  } finally {
    inbox.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Inbox persists OneBot routing and handles replies and uncertain outbound operations', () => {
  const root = mkdtempSync(join(tmpdir(), 'botmosire-onebot-'));
  const path = join(root, 'inbox.sqlite');
  let inbox = new Inbox(path);
  const target = { account, kind: 'group', peer };
  try {
    const ordinary = group(1, 'background');
    const saved = inbox.ingest(ordinary);
    assert.deepEqual(inbox.ingest(ordinary), { sequence: saved.sequence, duplicate: true });
    assert.equal(inbox.offer(), null);
    assert.deepEqual(inbox.target(saved.sequence), target);

    assert.equal(inbox.beginSend('send-1', target, 'reply').fresh, true);
    assert.equal(inbox.finishSend('send-1', { status: 'SENT', messageId: '-17' }).messageId, '-17');
    assert.equal(inbox.beginSend('send-1', target, 'reply').fresh, false);
    assert.throws(() => inbox.beginSend('send-1', target, 'other text'), /already used/);

    inbox.ingest(group(2, '[CQ:reply,id=-17] next turn'));
    const batch = inbox.offer();
    assert.equal(batch.messages.length, 1);
    assert.equal(batch.messages[0].qq.replyId, '-17');
    inbox.accept(batch.id);
    inbox.finish(batch.id);
    assert.equal(inbox.offer(), null);
    inbox.ingest({ ...group(3, '[CQ:at,qq=111] delayed'), readyAt: Date.now() + 60000 });
    assert.equal(inbox.offer(), null);

    const diagnostic = { action: 'send_group_msg', stage: 'provider', code: 'PROVIDER_REPORTED_FAILURE',
      providerStatus: 'failed', message: '发送消息失败 (sequence=0)' };
    inbox.beginSend('send-failure', target, 'failed');
    const failure = inbox.finishSend('send-failure', { status: 'UNKNOWN', retcode: 1200, diagnostic });
    inbox.beginSend('send-2', target, 'unknown');
    inbox.close();
    inbox = new Inbox(path);
    assert.deepEqual(inbox.lookupSend('send-failure'), failure);
    assert.equal(inbox.recent(10).length, 3);
    const retry = inbox.beginSend('send-2', target, 'unknown');
    assert.equal(retry.fresh, false);
    assert.equal(retry.record.status, 'UNKNOWN');
    assert.deepEqual(retry.record.diagnostic, { stage: 'runtime', code: 'QQ_RECEIPT_INTERRUPTED' });
    assert.ok(retry.record.finishedAt >= retry.record.attemptedAt);
  } finally {
    inbox.close();
    rmSync(root, { recursive: true, force: true });
  }
});
