import { randomUUID } from 'node:crypto';
import { closeSync, constants, linkSync, lstatSync, openSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { lock, privateDirectory } from './local.js';

const filename = 'memory.db';

export function openMemory(dir: string): DatabaseSync {
  const path = join(dir, filename);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  closeSync(fd);
  const database = new DatabaseSync(path);
  try {
    const hadFts = database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'memory_fts'").get();
    database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 2000;
      CREATE TABLE IF NOT EXISTS memory_item (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        text TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '', tags_norm TEXT NOT NULL DEFAULT '', weight REAL NOT NULL DEFAULT 0,
        source_kind TEXT NOT NULL, source_ref TEXT, context_ref TEXT, created_at TEXT NOT NULL, last_used_at TEXT,
        use_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(text, content='memory_item', content_rowid='id', tokenize='trigram');
      CREATE TRIGGER IF NOT EXISTS memory_item_ai AFTER INSERT ON memory_item BEGIN
        INSERT INTO memory_fts(rowid, text) VALUES (new.id, new.text);
      END;
      CREATE TABLE IF NOT EXISTS memory_import (legacy_through INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS context_digest (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, event_seq INTEGER NOT NULL, kind TEXT NOT NULL,
        speaker TEXT, at TEXT, body TEXT NOT NULL, chars INTEGER NOT NULL, truncated INTEGER NOT NULL DEFAULT 0, pushed_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_context_digest_event ON context_digest(session_id, event_seq);
      CREATE INDEX IF NOT EXISTS idx_context_digest_latest ON context_digest(pushed_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS context_gap (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, from_seq INTEGER NOT NULL,
        to_seq INTEGER NOT NULL, detected_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_context_gap_range ON context_gap(session_id, from_seq, to_seq);
    `);
    if (!hadFts) database.exec("INSERT INTO memory_fts(memory_fts) VALUES ('rebuild')");
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

export function memoryTransaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = run();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function importBma3Memory(dir: string, sourcePath: string) {
  privateDirectory(dir);
  const release = lock(join(dir, 'supervisor.lock'));
  const target = join(dir, filename);
  const temporary = join(dir, `.memory-${randomUUID()}.db`);
  let source: DatabaseSync | undefined;
  try {
    if (lstatSync(target, { throwIfNoEntry: false })) throw new Error('The BM memory.db already exists');
    source = new DatabaseSync(sourcePath, { readOnly: true });
    source.prepare(`SELECT id, text, tags, tags_norm, weight, source_kind, source_ref, context_ref, created_at, last_used_at,
      use_count FROM memory_item LIMIT 0`).all();
    closeSync(openSync(temporary, 'wx', 0o600));
    await backup(source, temporary);
    const snapshot = new DatabaseSync(temporary);
    let notes: number;
    let context: number;
    try {
      snapshot.exec(`
        CREATE TABLE memory_import (legacy_through INTEGER NOT NULL);
        INSERT INTO memory_import SELECT COALESCE(MAX(id), 0) FROM memory_item;
      `);
      notes = Number(snapshot.prepare('SELECT count(*) AS count FROM memory_item').get()?.count);
      const digest = snapshot.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='context_digest'").get();
      context = digest ? Number(snapshot.prepare('SELECT count(*) AS count FROM context_digest').get()?.count) : 0;
      // Publish one file with the migration marker checkpointed, even if the source used WAL.
      snapshot.exec('PRAGMA journal_mode = DELETE');
    } finally {
      snapshot.close();
    }
    linkSync(temporary, target);
    return { path: target, notes, context };
  } finally {
    source?.close();
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(temporary + suffix, { force: true });
    release();
  }
}
