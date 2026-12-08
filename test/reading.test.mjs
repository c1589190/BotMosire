import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Inbox } from '../dist/inbox.js';
import { oneBotEvent } from '../dist/onebot.js';
import { fetchQqImage, openQqImage } from '../dist/qq-image.js';

const account = '111';
const group = { account, kind: 'group', peer: '333' };
function event(messageId, body, peer = 333, self = 111) {
  return oneBotEvent({ self_id: self, user_id: 222, post_type: 'message', message_type: 'group', group_id: peer,
    message_id: messageId, message: body }, String(self));
}

test('history pages the original account and conversation and resolves saved quotes', () => {
  const inbox = new Inbox(':memory:');
  try {
    const first = inbox.ingest(event(1, 'first')).sequence;
    inbox.ingest(event(1, 'another room', 444));
    inbox.ingest(event(1, 'another account', 333, 555));
    inbox.beginSend('op-1', group, 'outgoing');
    inbox.finishSend('op-1', { status: 'SENT', messageId: '-42' });
    inbox.beginSend('op-2', group, 'uncertain');
    inbox.finishSend('op-2', { status: 'UNKNOWN' });
    const reply = inbox.ingest(event(2, '[CQ:reply,id=-42] yes')).sequence;
    const last = inbox.ingest(event(3, '[CQ:reply,id=900] missing')).sequence;
    const latest = inbox.history({ ...group, limit: 1 });
    assert.equal(latest.messages[0].sequence, last);
    const previous = inbox.history({ ...group, limit: 2, before: latest.nextCursor });
    assert.deepEqual(previous.messages.map(row => row.qq.messageId), ['2', '-42']);
    assert.equal(previous.messages[1].direction, 'outbound');
    assert.deepEqual(inbox.history({ ...group, after: 0, limit: 2 }).messages.map(row => row.qq.messageId), ['1', '-42']);
    const quote = inbox.quote(reply, 1);
    assert.equal(quote.quoted.text, 'outgoing');
    assert.equal(quote.before[0].sequence, first);
    assert.equal(quote.after[0].sequence, reply);
    assert.deepEqual(inbox.quote(reply, 0).before, []);
    assert.deepEqual(inbox.quote(last, 3), { replyId: '900', quoted: null, before: [], after: [] });
    assert.equal(inbox.recent(30).some(row => row.text === 'outgoing'), false);
  } finally { inbox.close(); }
});

test('opening a database with legacy sent receipts indexes each receipt once', () => {
  const root = mkdtempSync(join(tmpdir(), 'botmosire-history-migration-'));
  const path = join(root, 'inbox.sqlite');
  const original = new Inbox(path);
  original.close();
  const db = new DatabaseSync(path);
  db.exec('ALTER TABLE qq_outbound DROP COLUMN message_sequence');
  db.prepare('INSERT INTO qq_outbound (operation, target, body, status, message_id) VALUES (?, ?, ?, ?, ?)')
    .run('legacy', JSON.stringify(group), 'old send', 'SENT', '123');
  db.close();
  try {
    for (let i = 0; i < 2; i++) {
      const inbox = new Inbox(path);
      try {
        const { messages } = inbox.history({ ...group, limit: 20 });
        assert.equal(messages.length, 1);
        assert.equal(messages[0].text, 'old send');
        assert.equal(inbox.offer(), null);
      } finally { inbox.close(); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Inbox revisions preserve later messages and can be confirmed independently of host state', () => {
  const inbox = new Inbox(':memory:');
  try {
    inbox.ingest({ source: 'mock', id: 'first', text: 'ordinary' });
    inbox.ingest(event(1, 'group noise'));
    const mention = inbox.ingest(event(2, '[CQ:at,qq=111] attention')).sequence;
    const revision = inbox.panel(1);
    assert.equal(revision.entries[0].sequence, mention);
    assert.equal(revision.summaries[0].latestMention, mention);
    const overlapping = inbox.panel(2);
    const late = inbox.ingest(event(3, '[CQ:at,qq=111] late')).sequence;
    const ack = inbox.confirmPanel(revision.revision);
    assert.deepEqual(ack.acknowledged, [mention]);
    assert.deepEqual(inbox.confirmPanel(revision.revision), ack);
    assert.throws(() => inbox.confirmPanel(overlapping.revision), /revision changed/);
    const batch = inbox.offer();
    assert.deepEqual(batch.messages.map(row => row.text), ['ordinary', '[at 111] late']);
    const active = inbox.panel(20);
    assert.equal(active.entries[0].sequence, late);
    inbox.confirmPanel(active.revision);
    assert.equal(inbox.offer().id, batch.id);
    inbox.accept(batch.id);
    inbox.finish(batch.id);
    assert.equal(inbox.panel(20).revision, null);
    assert.equal(inbox.history({ ...group, limit: 20 }).messages.length, 3);
  } finally { inbox.close(); }
});

test('media materializes a checked image and reusable long-image slices', async t => {
  if (['ffmpeg', 'ffprobe'].some(command => spawnSync(command, ['-version'], { stdio: 'ignore' }).status !== 0)) {
    t.skip('ffmpeg and ffprobe are unavailable');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'botmosire-image-'));
  try {
    const input = join(dir, 'tall.png');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=96x3200', '-threads', '1', '-frames:v', '1', input],
      { stdio: 'ignore' });
    const data = 'base64://' + readFileSync(input).toString('base64');
    const packageImage = () => fetchQqImage(data, AbortSignal.timeout(1000));
    const image = await openQqImage(dir, 'first', undefined, packageImage);
    assert.equal(image.height, 3200);
    assert.equal(image.parts, 3);
    const neverDownload = () => assert.fail('Expected cached image');
    const first = await openQqImage(dir, 'first', 1, neverDownload);
    assert.deepEqual(await openQqImage(dir, 'first', 1, neverDownload), first);
    const probe = join(dir, 'height');
    const fd = openSync(probe, 'w');
    try {
      execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=height', '-of', 'csv=p=0', first.path],
        { stdio: ['ignore', fd, 'ignore'] });
    } finally { closeSync(fd); }
    assert.equal(Number(readFileSync(probe, 'utf8')), 1600);
    await assert.rejects(() => openQqImage(dir, 'first', 4, neverDownload), /unavailable/);
    assert.equal(await fetchQqImage('http://127.0.0.1/local', AbortSignal.timeout(1000)), undefined);
    assert.equal(await fetchQqImage('base64://dGVzdA==', AbortSignal.timeout(1000)), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
