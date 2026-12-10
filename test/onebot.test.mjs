import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Inbox } from '../dist/inbox.js';
import { oneBotEvent, parseFrame } from '../dist/onebot.js';

const account = '111';
const peer = '333';
const base = { post_type: 'message', self_id: 111, user_id: 222 };
const group = (id, message) => oneBotEvent({
  ...base, message_type: 'group', group_id: 333, message_id: id, message,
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
