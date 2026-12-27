// Synthetic inputs only. Pipe stdout to a local tokenizer; no network or live data required.
import assert from 'node:assert/strict';
import { Inbox } from '../dist/inbox.js';
import { inboxDelivery } from '../dist/inbox-format.js';
import { oneBotEvent } from '../dist/onebot.js';

const account = '123456789';
const user = '246813579';
const group = '987654321';
const batchId = 'aa43b4a2-c336-47fb-a3cd-8eb50ff060ed';
const now = new Date(2026, 11, 27, 20, 0);
const text = text => ({ type: 'text', data: { text } });
const picture = suffix => [{ type: 'at', data: { qq: account } }, text(' 你看看这张图片'),
  { type: 'image', data: { file: 'example.jpg', url: 'https://example.com/image.jpg' + suffix } }];

// Old bridge projections at 725bd16. Exclude the newly collected names from the baseline.
function legacy({ source, id, sequence, text, autoInjection, qq }) {
  const { nickname, card, ...original } = qq;
  const { account, kind, peer, sender, mentioned, replyId } = original;
  const attachments = qq.segments.flatMap(({ type }, segment) =>
    ['image', 'forward', 'record', 'file', 'video'].includes(type) ? [{ segment, type }] : []);
  const entry = { source, id, sequence, text, autoInjection };
  return { pi: JSON.stringify({ ...entry, qq: original, batchId }),
    dsh: JSON.stringify({ ...entry, qq: { account, kind, peer, sender, mentioned, replyId, attachments } }) };
}

function sample(name, kind, messages, direct = false) {
  const db = new Inbox(':memory:');
  try {
    const peer = kind === 'private' ? user : group;
    for (const [i, message] of messages.entries()) {
      const event = oneBotEvent({ post_type: 'message', message_type: kind, self_id: account, user_id: user,
        sender: { nickname: '小林' }, group_id: group, message_id: 678912345 + i,
        time: now.getTime() / 1000 + i, message }, account);
      db.ingest({ ...event, wake: true });
    }
    const batch = db.offer();
    batch.id = batchId;
    if (direct) for (const row of batch.messages) {
      row.attention = 'direct';
      row.autoInjection = '自动注入（对话对象）。仅在对方继续与你交流时跟进，无需逐条回复。';
    }
    const old = batch.messages.map(legacy);
    const content = inboxDelivery(batch, 'native', now).content;
    const query = { account, kind, peer, limit: 30 };
    const compact = db.history({ ...query, view: 'compact' });
    for (const value of [content, compact.text]) {
      for (const row of batch.messages) assert.ok(value.includes(`#${row.sequence} `));
      if (name.includes('image')) assert.match(value, /\[@我\].*\[图:2\]/);
      assert.doesNotMatch(value, /example\.jpg|rkey|segments/);
    }
    console.log(JSON.stringify({ name, pi: old.map(row => row.pi).join('\n'), dsh: old.map(row => row.dsh).join('\n'),
      content, full: JSON.stringify(db.history({ ...query, view: 'full' })), compact: JSON.stringify(compact) }));
  } finally { db.close(); }
}

sample('short', 'private', [[text('在吗？')]]);
sample('image', 'group', [picture('')]);
sample('private-5', 'private', ['在吗？', '帮我看个问题', '刚发的那张图', '右下角是什么？', '谢谢！'].map(s => [text(s)]));
sample('direct-5', 'group', ['那这个呢？', '还是不行', '换个方法？', '我再试试', '好了，谢谢！'].map(s => [text(s)]), true);
sample('image-long', 'group', [picture('?rkey=' + Array.from({ length: 8 }, (_, i) => 'tFQw2y7rSxnBDU4h-WMhoPzG8u2D' + i).join(''))]);

// Compare the incremental hint with a separate lookup, not a simulated model turn.
function followups() {
  const db = new Inbox(':memory:', 'samples', 0);
  try {
    const groupEvent = (id, sender, message) => oneBotEvent({ post_type: 'message', message_type: 'group',
      self_id: account, user_id: sender, group_id: group, message_id: id, time: now.getTime() / 1000, message }, account);
    db.ingest(groupEvent(101, account, '重启后再试一下'));
    const { sequence } = db.ingest(groupEvent(102, user, `[CQ:reply,id=101][CQ:at,qq=${account}]还是不行`));
    const batch = db.offer();
    const content = inboxDelivery(batch, 'native', now).content;
    assert.match(content, /\[引用#1 我：重启后再试一下\]/);
    const locatorOnly = inboxDelivery({ ...batch, messages: batch.messages.map(m => ({ ...m, quotePreview: undefined })) }, 'native', now).content;
    console.log(JSON.stringify({ name: 'quote', locatorOnly, content,
      quoteCompact: JSON.stringify(db.quote(sequence, 3, 'compact')), quoteFull: JSON.stringify(db.quote(sequence, 3)),
      contextCompact: JSON.stringify(db.qqMessage(sequence, 'compact', 1)) }));
    db.accept(batch.id);
    db.finish(batch.id);
    db.ingest(groupEvent(103, user, '背景聊天'));
    const digest = db.offer();
    const summary = inboxDelivery({ ...digest, id: batchId }, 'native', now).content;
    const panel = db.panel({ batchId: digest.id, mentionsOnly: true, limit: 10 });
    assert.equal(panel.total, 0);
    assert.match(summary, /无直接点名/);
    console.log(JSON.stringify({ name: 'digest', withoutCount: summary.replace(' · 无直接点名', ''),
      content: summary, emptyPanel: JSON.stringify(panel) }));
  } finally { db.close(); }
}

followups();
