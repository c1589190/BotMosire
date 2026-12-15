import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const execute = promisify(execFile);

function createLegacy(db) {
  db.exec(`
    CREATE TABLE memory_item (
      id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '',
      tags_norm TEXT NOT NULL DEFAULT '', weight REAL NOT NULL DEFAULT 0, source_kind TEXT NOT NULL,
      source_ref TEXT, context_ref TEXT, created_at TEXT NOT NULL, last_used_at TEXT, use_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE VIRTUAL TABLE memory_fts USING fts5(text, content='memory_item', content_rowid='id', tokenize='trigram');
    CREATE TRIGGER memory_item_ai AFTER INSERT ON memory_item BEGIN
      INSERT INTO memory_fts(rowid, text) VALUES(new.id, new.text);
    END;
    CREATE TABLE context_digest (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, event_seq INTEGER NOT NULL, kind TEXT NOT NULL,
      speaker TEXT, at TEXT, body TEXT NOT NULL, chars INTEGER NOT NULL, truncated INTEGER NOT NULL DEFAULT 0, pushed_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX idx_context_digest_event ON context_digest(session_id, event_seq);
    CREATE TABLE context_gap (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, from_seq INTEGER NOT NULL,
      to_seq INTEGER NOT NULL, detected_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX idx_context_gap_range ON context_gap(session_id, from_seq, to_seq);
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    INSERT INTO memory_item VALUES (12, '部署排期在周二', '例会', '|例会|', 1, 'message_board', '19',
      'session=old-session#seq=4', '2026-11-18T00:00:00Z', '2026-11-18T00:01:00Z', 5);
    INSERT INTO memory_item VALUES (27, '例会原文已经静音', '', '', -1, 'agent', NULL, NULL, '2026-11-18T00:00:00Z', NULL, 0);
    INSERT INTO context_digest VALUES (1, 'old-session', 4, 'user', '', '2026-11-18T00:00:00Z', '旧上下文原文', 6, 0, '2026-11-18T00:00:00Z');
    INSERT INTO context_gap VALUES (1, 'old-session', 5, 6, '2026-11-18T00:00:00Z');
  `);
}

test('bma3 WAL import preserves the original tools, note IDs and context', { timeout: 20000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'bm-memory-'));
  const runtime = join(root, 'run');
  const old = join(root, 'bma3-memory.db');
  const source = new DatabaseSync(old);
  let supervisor;
  const cliArgs = [cli, '--data-dir', runtime];
  const raw = (...args) => execute(process.execPath, [...cliArgs, ...args], { timeout: 8000 });
  const call = async (...args) => JSON.parse((await raw(...args)).stdout);
  const memory = (action, args = {}) => call('memory', action, JSON.stringify(args));

  async function mcp(requests) {
    const child = spawn(process.execPath, [...cliArgs, '--mcp-stdio'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const output = [];
    child.stdout.on('data', chunk => output.push(chunk));
    child.stdin.end(requests.map((request, i) => JSON.stringify({ jsonrpc: '2.0', id: i + 1, ...request }) + '\n').join(''));
    await once(child, 'close', { signal: AbortSignal.timeout(8000) });
    return Buffer.concat(output).toString().trim().split('\n').map(line => JSON.parse(line).result);
  }

  async function start() {
    supervisor = spawn(process.execPath, [...cliArgs, 'run'], { stdio: 'ignore' });
    for (let i = 0; i < 100; i++) {
      const path = join(runtime, 'status.json');
      if (existsSync(path)) {
        const status = JSON.parse(readFileSync(path, 'utf8'));
        if (status.pid === supervisor.pid && status.processes.inbox?.ready) return;
      }
      await delay(30);
    }
    assert.fail('BM Inbox did not start');
  }

  async function stop() {
    if (!supervisor || supervisor.exitCode !== null || supervisor.signalCode !== null) return;
    const ended = once(supervisor, 'exit', { signal: AbortSignal.timeout(5000) });
    supervisor.kill('SIGTERM');
    try { await ended; } finally { if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.kill('SIGKILL'); }
  }

  try {
    createLegacy(source);
    assert.ok(statSync(old + '-wal').size > 32);
    const imported = await call('memory', 'import-bma3', old);
    assert.deepEqual(imported, { path: join(runtime, 'memory.db'), notes: 2, context: 1 });
    assert.equal(statSync(imported.path).mode & 0o777, 0o600);
    assert.equal(source.prepare('SELECT count(*) AS count FROM memory_item').get().count, 2);
    await assert.rejects(raw('memory', 'import-bma3', old), /already exists/);

    await start();
    const first = await memory('view', { id: 12 });
    assert.deepEqual({ text: first.text, tags: first.tags, source: first.source_ref, scope: first.source_namespace,
      pointer: first.context_ref, stale: first.stale, uses: first.use_count },
    { text: '部署排期在周二', tags: '例会', source: '19', scope: 'bma3', pointer: 'session=old-session#seq=4', stale: false, uses: 6 });
    assert.equal((await memory('view', { id: 27 })).muted, true);
    await assert.rejects(raw('memory', 'rate', '{"id":27,"value":"useful"}'), /Muted/);
    const archive = await memory('context');
    assert.equal(archive.session, 'old-session');
    assert.deepEqual(archive.gaps, [{ from: 5, to: 6 }]);
    assert.equal((await memory('context', { view: 4 })).text, '旧上下文原文');
    const exported = await memory('context', { export: 'txt' });
    assert.match(readFileSync(exported.path, 'utf8'), /session=old-session[\s\S]+旧上下文原文/);

    const [tools, write, search] = await mcp([
      { method: 'tools/list' },
      { method: 'tools/call', params: { name: 'memory_write', arguments: { text: '例会需要带周报', tags: '工作', source_kind: 'user_said' } } },
      { method: 'tools/call', params: { name: 'memory_search', arguments: { query: '例会', limit: 1 } } },
    ]);
    assert.deepEqual(tools.tools.filter(tool => tool.name.startsWith('memory_')).map(tool => tool.name),
      ['memory_write', 'memory_search', 'memory_view', 'memory_rate', 'memory_context']);
    const inserted = JSON.parse(write.content[0].text);
    assert.ok(inserted.id > 27);
    const firstPage = JSON.parse(search.content[0].text);
    assert.equal(firstPage.items[0].id, 12);
    assert.match(firstPage.items[0].digest, /^#12 · \[例会\] · /);
    assert.equal(firstPage.items[0].text, undefined);
    const next = await memory('search', { query: '例会', limit: 1, cursor: firstPage.next_cursor });
    assert.equal(next.items[0].id, inserted.id);
    assert.equal((await memory('search', { query: '谁负责部署排期' })).items[0].id, 12);
    assert.equal((await memory('rate', { id: inserted.id, value: 'useless' })).weight, -0.9);
    await assert.rejects(raw('memory', 'write', '{"text":"invalid","source_kind":"message_board","source_ref":"999"}'), /existing message/);
    const missing = await memory('write', { text: 'unmatched pointer', context_ref: 'session=old-session#seq=999' });
    assert.equal((await memory('view', { id: missing.id })).stale, true);

    const downloads = join(runtime, 'downloads');
    mkdirSync(downloads);
    const large = '会议笔记'.repeat(2700) + '\n最后一行';
    writeFileSync(join(downloads, '会议.txt'), '\uFEFF' + large);
    const file = await memory('write', { file: '会议.txt' });
    assert.equal(file.count, 2);
    assert.equal(file.chars, large.length);
    assert.match((await memory('view', { id: file.ids.at(-1) })).text, /最后一行$/);
    writeFileSync(join(downloads, 'binary.bin'), Buffer.from([0x50, 0x4b, 0xff]));
    await assert.rejects(raw('memory', 'write', '{"file":"binary.bin"}'), /Extract document text/);
    writeFileSync(join(root, 'outside.txt'), 'outside');
    symlinkSync(join(root, 'outside.txt'), join(downloads, 'symlink.txt'));
    await assert.rejects(raw('memory', 'write', '{"file":"symlink.txt"}'), /symlinks/);
    await stop();
    await start();
    assert.equal((await memory('view', { id: inserted.id })).weight, -0.9);
    assert.equal((await memory('view', { id: inserted.id })).source_namespace, undefined);
  } finally {
    await stop();
    source.close();
    rmSync(root, { recursive: true, force: true });
  }
});
