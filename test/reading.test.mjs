import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Inbox } from '../dist/inbox.js';
import { oneBotEvent } from '../dist/onebot.js';
import { fetchQqMedia } from '../dist/qq-media-io.js';
import { fetchQqImage, openQqImage } from '../dist/qq-image.js';
import { prepareVoice, transcribeWav } from '../dist/qq-voice.js';

const account = '111';
const group = { account, kind: 'group', peer: '333' };
function event(messageId, body, peer = 333, self = 111) {
  return oneBotEvent({ self_id: self, user_id: 222, post_type: 'message', message_type: 'group', group_id: peer,
    message_id: messageId, message: body }, String(self));
}

test('same-account gateway events are searchable, silent and deduplicated in either send order', () => {
  const inbox = new Inbox(':memory:');
  const frame = { post_type: 'message_sent', self_id: 111, user_id: 111, message_type: 'group', group_id: 333,
    message_id: 99, message: '[CQ:at,qq=111] echo' };
  try {
    const echo = oneBotEvent(frame, account);
    const { sequence } = inbox.ingest(echo);
    assert.equal(inbox.search({ term: 'echo', limit: 10 }).messages[0].qq.origin, 'onebot');
    assert.equal(inbox.qqMessage(sequence).direction, 'outbound');
    assert.equal(inbox.qqMessage(sequence).qq.mentioned, false);
    inbox.beginSend('first', group, 'echo');
    inbox.finishSend('first', { status: 'SENT', messageId: '99' });
    inbox.beginSend('second', group, 'later');
    inbox.finishSend('second', { status: 'SENT', messageId: '100' });
    const later = oneBotEvent({ ...frame, post_type: 'message', message_id: 100, message: '[CQ:reply,id=99] later' }, account);
    assert.equal(inbox.ingest(later).duplicate, true);
    assert.deepEqual(inbox.history({ ...group, limit: 10 }).messages.map(m => m.qq.origin), ['botmosire', 'botmosire']);
    inbox.ingest({ ...later, id: 'group:333:101', qq: { ...later.qq, messageId: '101' } });
    const direct = { ...frame, message_type: 'private' };
    assert.equal(oneBotEvent(direct, account), undefined);
    assert.equal(oneBotEvent(frame, '222'), undefined);
    inbox.ingest(oneBotEvent({ ...direct, target_id: 222 }, account));
    assert.equal(inbox.history({ account, kind: 'private', peer: '222', limit: 1 }).messages[0].qq.origin, 'onebot');
    assert.equal(inbox.panel({ limit: 10 }).total, 0);
    assert.deepEqual(inbox.recent(10), []);
  } finally { inbox.close(); }
});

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

test('mention pages stay on their boundary and ACK supports a chosen range and filtered backlog', () => {
  const inbox = new Inbox(':memory:');
  try {
    for (let id = 1; id <= 420; id++) {
      inbox.ingest(event(id, id % 10 === 0 ? '[CQ:at,qq=111] mention' : 'background'));
    }
    const filter = { source: 'onebot:111', kind: 'group', peer: '333', mentionsOnly: true };
    const page = inbox.panel({ ...filter, limit: 2 });
    assert.equal(page.total, 42);
    assert.deepEqual(page.entries.map(row => row.sequence), [10, 20]);
    assert.equal(page.entries[0].preview, undefined);
    assert.equal(page.entries[0].qq.sender, '222');
    assert.equal(typeof page.entries[0].time, 'number');
    const appended = inbox.ingest(event(421, '[CQ:at,qq=111] later')).sequence;
    assert.deepEqual(inbox.panel({ ...filter, limit: 2, cursor: page.nextCursor }).entries.map(row => row.sequence), [30, 40]);
    const partial = { revision: page.revision, rangeFrom: 2, rangeTo: 2 };
    const acknowledged = inbox.confirmPanel(partial);
    assert.deepEqual(acknowledged.acknowledged, [20]);
    assert.deepEqual(inbox.confirmPanel(partial), acknowledged);
    assert.throws(() => inbox.confirmPanel({ revision: page.revision, sequences: [appended] }), /outside this revision/);
    assert.deepEqual(inbox.confirmPanel({ revision: page.revision, indices: [1] }).acknowledged, [10]);
    const batch = { ...filter, through: page.through };
    const exact = inbox.confirmPanel({ sequences: [30, 100, 300] });
    assert.deepEqual(exact.acknowledged, [30, 100, 300]);
    assert.deepEqual(inbox.confirmPanel({ sequences: [30, 100, 300] }).alreadyHandled, [30, 100, 300]);
    assert.throws(() => inbox.confirmPanel({ sequences: [40, 9999] }), /not an Inbox entry/);
    assert.deepEqual(inbox.confirmScope(batch), { through: page.through, acknowledgedCount: 37, remainingCount: 1 });
    assert.equal(inbox.confirmScope(batch).acknowledgedCount, 0);
    assert.deepEqual(inbox.panel({ ...filter, limit: 20 }).entries.map(row => row.sequence), [appended]);
    assert.equal(inbox.panel({ priority: 'low', limit: 2 }).total, 378);
    assert.equal(inbox.history({ ...group, limit: 2 }).messages[0].sequence, appended);
  } finally { inbox.close(); }
});

test('a low-priority digest waits two hours, carries an overflowing backlog and resumes its clock across restart', t => {
  const root = mkdtempSync(join(tmpdir(), 'botmosire-digest-'));
  const path = join(root, 'inbox.sqlite');
  const start = Date.UTC(2026, 11, 8);
  const window = 7_200_000;
  t.mock.timers.enable({ apis: ['Date'], now: start });
  let inbox = new Inbox(path);
  try {
    for (let i = 0; i < 45; i++) inbox.ingest(event(i + 1, 'low', 1000 + i));
    assert.equal(inbox.status().nextLowAt, start + window);
    assert.equal(inbox.offer(), null);
    t.mock.timers.setTime(start + window - 1);
    inbox.ingest(event(500, 'new background'));
    inbox.ingest(event(501, '[CQ:at,qq=111] immediate'));
    const urgent = inbox.offer();
    assert.equal(urgent.messages[0].qq.messageId, '501');
    inbox.accept(urgent.id);
    inbox.finish(urgent.id);
    assert.equal(inbox.offer(), null);
    inbox.close();

    inbox = new Inbox(path);
    t.mock.timers.setTime(start + window);
    assert.equal(inbox.offer(false), null);
    const digest = inbox.offer();
    assert.equal(digest.low.count, 46);
    assert.equal(digest.low.conversations.length, 12);
    assert.deepEqual(digest.messages, []);
    assert.equal(inbox.panel({ batchId: digest.id, limit: 2 }).total, 46);
    inbox.ingest(event(502, 'arrived after the digest was frozen'));
    const acceptedAt = start + window + 500;
    t.mock.timers.setTime(acceptedAt);
    inbox.accept(digest.id);
    inbox.finish(digest.id);
    assert.equal(inbox.status().nextLowAt, acceptedAt + window);
    assert.equal(inbox.offer(), null);
    t.mock.timers.setTime(acceptedAt + window);
    assert.equal(inbox.offer().low.count, 1);
  } finally {
    inbox.close();
    rmSync(root, { recursive: true, force: true });
  }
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
    const preview = await openQqImage(dir, 'first', undefined, packageImage, undefined, 'preview');
    assert.equal(preview.preview, true);
    assert.equal(preview.parts, 3);
    assert.deepEqual(preview.partPaths, []);
    assert.equal(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=height', '-of', 'csv=p=0', preview.path], { encoding: 'utf8' }).trim(), '1536');
    const image = await openQqImage(dir, 'first', undefined, packageImage);
    assert.equal(image.height, 3200);
    assert.equal(image.parts, 3);
    assert.deepEqual(image.partPaths.map(part => part.part), [1, 2, 3]);
    assert.ok(image.partPaths.every(part => readFileSync(part.path).length > 0));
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
    const screenshot = join(dir, 'screenshot.png');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=1288x2800', '-threads', '1', '-frames:v', '1', screenshot],
      { stdio: 'ignore' });
    const original = await openQqImage(dir, 'screenshot', undefined, async () => readFileSync(screenshot), undefined, 'never');
    assert.equal(original.parts, 0);
    const resized = await openQqImage(dir, 'screenshot', undefined, neverDownload);
    assert.equal(resized.path, original.path);
    assert.deepEqual(resized.partPaths.map(part => part.part), [1, 2]);
    assert.equal(first.path, image.partPaths[0].path);
    await assert.rejects(() => openQqImage(dir, 'first', 4, neverDownload), /unavailable/);
    assert.equal(await fetchQqImage('http://127.0.0.1/local', AbortSignal.timeout(1000)), undefined);
    assert.equal(await fetchQqImage('base64://dGVzdA==', AbortSignal.timeout(1000)), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('QQ file download domains and redirects require a group file lookup', async t => {
  const allowed = 'https://njc-download.ftn.qq.com/a';
  const checked = [];
  t.mock.method(globalThis, 'fetch', async url => {
    checked.push(url.href);
    if (url.pathname === '/a') return new Response(null, { status: 302, headers: { location: '/b' } });
    if (url.pathname === '/blocked') return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/local' } });
    return new Response('file bytes');
  });
  const deadline = AbortSignal.timeout(1000);
  assert.equal(await fetchQqMedia(allowed, deadline, 100), undefined);
  assert.equal(checked.length, 0);
  assert.equal((await fetchQqMedia(allowed, deadline, 100, true)).toString(), 'file bytes');
  assert.equal(await fetchQqMedia('https://njc-download.ftn.qq.com/blocked', deadline, 100, true), undefined);
  assert.deepEqual(checked, [allowed, 'https://njc-download.ftn.qq.com/b', 'https://njc-download.ftn.qq.com/blocked']);
});

test('voice is converted locally and the explicit ASR call uses multipart and real response fields', async t => {
  if (spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0) {
    t.skip('ffmpeg is unavailable');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'botmosire-voice-'));
  try {
    const input = join(dir, 'audio.ogg');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=600:duration=0.3',
      '-c:a', 'libopus', input], { stdio: 'ignore' });
    const signal = new AbortController().signal;
    const file = await prepareVoice(dir, 'test-voice', async () => readFileSync(input), signal);
    assert.equal(file.durationMs, 300);
    assert.deepEqual(await prepareVoice(dir, 'test-voice', () => assert.fail('Voice should be cached'), signal), file);
    const result = await transcribeWav(readFileSync(file.path), 'fixture-only', signal, async (url, init) => {
      assert.equal(url, 'https://api.deepseek.com/v1/tools/asr');
      assert.equal(init.headers.Authorization, 'Bearer fixture-only');
      assert.equal(init.body.get('file').type, 'audio/wav');
      assert.equal(init.body.get('file').name, 'voice.wav');
      assert.deepEqual(Buffer.from(await init.body.get('file').arrayBuffer()), readFileSync(file.path));
      return Response.json({ request_id: 'asr-1', text: '你好', duration_ms: 300 });
    });
    assert.deepEqual(result, { requestId: 'asr-1', text: '你好', durationMs: 300, language: undefined });
    await assert.rejects(() => transcribeWav(readFileSync(file.path), 'fixture-only', signal,
      async () => new Response('secret must stay private', { status: 401 })), /^Error: DeepSeek ASR returned HTTP 401$/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
