import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { withStickerFile } from '../dist/qq-sticker.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Inbox } from '../dist/inbox.js';
import { effectiveAuto, stickerSettings } from '../dist/qq-sticker-settings.js';
import { StickerEmbeddings } from '../dist/qq-sticker-embedding.js';

test('sticker scope merges hot updates, validates revisions and persists through reopening', t => {
  const root = mkdtempSync(join(tmpdir(), 'bm-sticker-cfg-'));
  const db = join(root, 'inbox.sqlite');
  let inbox = new Inbox(db);
  t.after(() => { inbox.close(); rmSync(root, { recursive: true, force: true }); });
  const update = (patch, expectedRevision) => inbox.stickerQueue.configure({ action: 'update', patch, expectedRevision });
  const first = update({ auto: { enabled: true, probability: 0 }, overrides: { '111': { mode: 'random' },
    group: { probability: 1 }, '111:group:333': { enabled: false } } }, 'startup');
  const target = { account: '111', kind: 'group', peer: '333' };
  assert.deepEqual(effectiveAuto(first.settings, target), { ...first.settings.auto, enabled: false, probability: 1, mode: 'random' });
  assert.throws(() => update({ auto: { probability: 1 } }, 'startup'), /revision/);
  for (const invalid of [{ unknown: 1 }, { auto: { probability: 1.1 } }, { auto: { cooldownSeconds: -1 } },
    { delay: { maxMs: 100 } }, { overrides: { '*': {} } }, { embedding: { endpoint: 'http://example.org', model: 'test' } }]) {
    assert.throws(() => update(invalid));
  }
  const saved = update({ auto: { probability: 1 } }, first.revision);
  assert.equal(saved.settings.auto.enabled, true);
  inbox.close(); inbox = new Inbox(db);
  assert.deepEqual(inbox.stickerQueue.configure({ action: 'get' }), saved);
  assert.equal(inbox.stickerQueue.configure({ action: 'reset' }).settings.auto.enabled, false);
});

test('local semantic matching checks versions, response validity and margins and never follows redirects', async t => {
  const db = new DatabaseSync(':memory:');
  const calls = [];
  let response = 'ok';
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { input } = JSON.parse(raw);
    calls.push(input);
    if (response === 'redirect') { res.writeHead(307, { Location: '/other' }); res.end(); return; }
    if (response === 'timeout') return;
    res.end(JSON.stringify({ data: input.map((text, index) => ({ index, embedding: response === 'invalid' ? [0,0] : response === 'wrong-size' ? [1] :
      text === 'z' ? [0,1] : text === 'both' ? [1,1] : [1,0] })) }));
  });
  t.after(() => { server.closeAllConnections(); server.close(); db.close(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const cfg = stickerSettings({ embedding: { endpoint: `http://127.0.0.1:${server.address().port}/v1/embeddings`, model: 'test', dimensions: 2, threshold: .6 } }).embedding;
  const vectors = new StickerEmbeddings(db);
  const items = ['x','z'].map((x,id) => ({ id, tags: [x], examples: [x] }));
  const query = (text = 'q') => vectors.match(cfg, items, text, []);
  assert.equal((await query()).id, 0);
  assert.equal(await query('both'), undefined);
  assert.deepEqual(calls, [['x','z'], ['q'], ['both']]);
  items[0].examples = ['edited'];
  await query(); assert.deepEqual(calls.at(-2), ['edited']);
  cfg.model = 'new'; await query(); assert.deepEqual(calls.at(-2), ['edited','z']);
  assert.equal(await vectors.match(null, items, 'q', []), undefined);
  // A semantic decision must not hold up the confirmed parent or fabricate a selection.
  const dir = mkdtempSync(join(tmpdir(), 'bm-sticker-semantic-'));
  const inbox = new Inbox(join(dir, 'inbox.sqlite'));
  t.after(() => { inbox.close(); rmSync(dir, { recursive: true, force: true }); });
  const target = { account: '111', kind: 'private', peer: '222' };
  const path = join(dir, 'image.gif');
  writeFileSync(path, 'R0lGODlhBAAEAPAAAP8AAAAAACH5BAAAAAAAIf8LSW1hZ2VNYWdpY2sOZ2FtbWE9MC40NTQ1NDUALAAAAAAEAAQAAAIEhI8JBQA7', 'base64');
  const saved = await withStickerFile(dir, path, async (file, temporary) => inbox.stickers.save({ target, file, temporary,
    query: { tags: ['大笑'], examples: ['很好笑'], autoEnabled: true } }));
  inbox.stickerQueue.configure({ action: 'update', patch: { auto: { enabled: true, mode: 'semantic', probability: 1 },
    embedding: cfg, delay: { minMs: 0, maxMs: 0 } } });
  const chat = { text: '有点意思' };
  inbox.beginSend('parent', target, chat.text, undefined, undefined, undefined, { chat });
  const parent = inbox.finishSend('parent', { status: 'SENT', messageId: '5' }, chat);
  assert.equal(parent.sticker.status, 'MATCHING');
  assert.equal(parent.sticker.id, undefined);
  assert.equal(await inbox.stickerQueue.next(), undefined);
  assert.equal(inbox.lookupSend('parent').sticker.status, 'QUEUED');
  assert.equal((await inbox.stickerQueue.next()).item.id, saved.id);
  for (response of ['invalid','wrong-size','redirect','timeout']) {
    const previous = calls.length;
    assert.equal(await query(), undefined);
    assert.equal(calls.length, previous + 1);
  }
});
