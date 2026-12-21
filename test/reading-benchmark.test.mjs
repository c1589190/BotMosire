import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { Inbox } from '../dist/inbox.js';

const total = 50_000;
const base = Date.UTC(2026, 11, 1);
const account = '1000000001';
const peer = '3000000003';
const sender = '2000000002';

function percentile(values, ratio) {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return sorted[index];
}

function median(values) {
  return percentile(values, 0.5);
}

test('50k message search benchmark compares legacy and combined queries, concurrent ingest P95, and compact bytes', { timeout: 90000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bm-search-bench-'));
  const path = join(dir, 'inbox.sqlite');
  try {
    const seed = new Inbox(path);
    seed.close();
    const db = new DatabaseSync(path);
    db.exec('BEGIN IMMEDIATE');
    try {
      const insert = db.prepare(`INSERT INTO messages
        (source, event_id, body, qq, notify, ready_at, direction, priority, received_at)
        VALUES (?, ?, ?, ?, 0, 0, 'inbound', 'immediate', ?)`);
      for (let index = 0; index < total; index++) {
        const eventPeer = index % 10 === 0 ? peer : String(4000000000 + (index % 10));
        const eventSender = index % 100 === 0 ? sender : String(5000000000 + (index % 37));
        const segments = index % 5 === 0 ? ['text', 'image', 'video'] : index % 7 === 0 ? ['file'] : ['text'];
        const sentAt = base + index * 100;
        const body = `消息${index} ` + '内容'.repeat(160) + 'TAIL';
        const qq = JSON.stringify({
          account, kind: 'group', peer: eventPeer, sender: eventSender, messageId: String(index),
          mentioned: false, sentAt,
          segments: segments.map(type => ({ type, data: { text: `${type}-${index}-${'x'.repeat(24)}` } })),
        });
        insert.run(`onebot:${account}`, `group:${eventPeer}:${index}`, body, qq, sentAt);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    db.close();

    const inbox = new Inbox(path);
    const legacyQuery = { account, kind: 'group', peer, term: '消息', limit: 20 };
    const combinedQuery = {
      account, kind: 'group', peer, sender, segmentTypes: ['video'],
      since: base + 2_000_000, until: base + 5_000_000, limit: 20,
    };
    assert.ok(inbox.search(combinedQuery, false).messages.length > 0,
      'synthetic target messages must match the combined query');

    const legacyTimes = [];
    const combinedTimes = [];
    for (let round = 0; round < 12; round++) {
      let started = performance.now();
      inbox.search(legacyQuery, false);
      legacyTimes.push(performance.now() - started);
      started = performance.now();
      inbox.search(combinedQuery, false);
      combinedTimes.push(performance.now() - started);
    }
    const full = inbox.search(combinedQuery, false);
    const compact = inbox.search({ ...combinedQuery, compact: true }, false);
    assert.deepEqual(compact.messages.map(item => item.sequence), full.messages.map(item => item.sequence));
    assert.equal(compact.nextCursor, full.nextCursor);
    const fullBytes = Buffer.byteLength(JSON.stringify(full));
    const compactBytes = Buffer.byteLength(JSON.stringify(compact));
    assert.ok(compactBytes < fullBytes, `compact ${compactBytes} < full ${fullBytes}`);
    assert.equal('segments' in full.messages[0].qq, true, 'legacy full-mode projection keeps raw segments');
    assert.equal(JSON.stringify(compact).includes('"segments"'), false);
    for (const message of compact.messages) assert.ok(Array.from(message.preview).length <= 120);

    // Run continuous combined searches in a second connection while enqueueing new messages.
    const readerScript = `
      import { DatabaseSync } from 'node:sqlite';
      import { searchBoard } from ${JSON.stringify(new URL('../dist/message-board.js', import.meta.url).href)};
      const db = new DatabaseSync(process.argv[1]);
      const query = ${JSON.stringify({ ...combinedQuery, compact: true })};
      process.stdout.write('ready\\n');
      let stop = false;
      process.on('SIGTERM', () => { stop = true; });
      while (!stop) {
        searchBoard(db, query, false);
        await new Promise(resolve => setImmediate(resolve));
      }
      db.close();
      process.exit(0);
    `;
    const reader = spawn(process.execPath, ['--input-type=module', '-e', readerScript, path], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    reader.stderr.on('data', chunk => { stderr += chunk; });
    try {
      await awaitLine(reader, 'ready\n', 10000);
      const ingestTimes = [];
      for (let index = 0; index < 200; index++) {
        const started = performance.now();
        inbox.ingest({
          source: `onebot:${account}`,
          id: `bench-new-${index}`,
          text: `新消息 ${index} ` + '内容'.repeat(50),
          qq: { account, kind: 'group', peer, sender: String(6000000000 + index),
            messageId: String(900000 + index), mentioned: false, sentAt: base + 6_000_000 + index,
            segments: [{ type: 'text', data: { text: `new-${index}` } }] },
          wake: true,
        });
        ingestTimes.push(performance.now() - started);
      }
      const report = {
        syntheticMessages: total,
        legacyQueryMedianMs: Math.round(median(legacyTimes) * 100) / 100,
        combinedQueryMedianMs: Math.round(median(combinedTimes) * 100) / 100,
        concurrentIngestP95Ms: Math.round(percentile(ingestTimes, 0.95) * 100) / 100,
        concurrentIngestMaxMs: Math.round(Math.max(...ingestTimes) * 100) / 100,
        fullResultBytes: fullBytes,
        compactResultBytes: compactBytes,
        compactRatio: Math.round(compactBytes / fullBytes * 1000) / 1000,
      };
      t.diagnostic(JSON.stringify(report));
      assert.ok(report.concurrentIngestP95Ms > 0 && report.concurrentIngestP95Ms < 1000,
        `concurrent ingest P95 ${report.concurrentIngestP95Ms} ms`);
      assert.ok(report.compactRatio < 0.9, `compact ratio ${report.compactRatio}`);
    } finally {
      reader.kill('SIGTERM');
      await once(reader, 'exit', { signal: AbortSignal.timeout(5000) }).catch(() => undefined);
      assert.equal(stderr, '');
    }
    inbox.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function awaitLine(child, expectation, timeout) {
  return new Promise((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Reader did not become ready: ${text}`));
    }, timeout);
    const onData = chunk => {
      text += chunk.toString('utf8');
      if (text.includes(expectation)) {
        cleanup();
        resolve();
      }
    };
    const onExit = code => {
      cleanup();
      reject(new Error(`Reader exited before ready: ${code}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
    };
    child.stdout.on('data', onData);
    child.once('exit', onExit);
  });
}
