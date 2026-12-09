import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { privateDirectory } from './local.js';
import { contextLimit, type ContextBatch } from './memory-format.js';
import { memoryTransaction } from './memory-sqlite.js';
import { memoryPreview, type MemoryContext } from './memory.js';

type ContextRow = { session_id: string; event_seq: number; kind: string; speaker: string | null; at: string | null;
  body: string; chars: number; truncated: number };
const columns = 'session_id, event_seq, kind, speaker, at, body, chars, truncated';

export class ContextCopy {
  constructor(private readonly db: DatabaseSync, private readonly dir: string, private readonly boundSession: string | undefined) {}

  append(batch: ContextBatch) {
    if (batch.session !== this.boundSession) throw new Error('Context batch belongs to a different session');
    const now = new Date().toISOString();
    const insert = this.db.prepare(`INSERT OR IGNORE INTO context_digest
      (session_id, event_seq, kind, speaker, at, body, chars, truncated, pushed_at) VALUES (?, ?, ?, '', ?, ?, ?, ?, ?)`);
    const gap = this.db.prepare('INSERT OR IGNORE INTO context_gap(session_id, from_seq, to_seq, detected_at) VALUES (?, ?, ?, ?)');
    const clearGap = this.db.prepare('DELETE FROM context_gap WHERE session_id = ? AND from_seq = ? AND to_seq = ?');
    memoryTransaction(this.db, () => {
      for (const entry of batch.entries) {
        insert.run(batch.session, entry.seq, entry.kind, entry.at, entry.text, entry.text.length, Number(entry.truncated), now);
        clearGap.run(batch.session, entry.seq, entry.seq);
      }
      for (const seq of batch.gaps) gap.run(batch.session, seq, seq, now);
      this.db.prepare(`DELETE FROM context_digest WHERE id IN (SELECT id FROM context_digest WHERE session_id = ?
        ORDER BY event_seq DESC LIMIT -1 OFFSET ?)`).run(batch.session, contextLimit);
      this.db.prepare(`DELETE FROM context_gap WHERE id IN (SELECT id FROM context_gap WHERE session_id = ?
        ORDER BY to_seq DESC LIMIT -1 OFFSET ?)`).run(batch.session, contextLimit);
    });
  }

  read(query: MemoryContext) {
    const session = this.boundSession && this.db.prepare('SELECT 1 FROM context_digest WHERE session_id = ? LIMIT 1').get(this.boundSession)
      ? this.boundSession : this.db.prepare('SELECT session_id FROM context_digest ORDER BY pushed_at DESC, id DESC LIMIT 1').get()?.session_id as string | undefined;
    if (!session) return { session: '', entries: [], note: '尚未收到任何上下文推送。' };
    if (query.view !== undefined) {
      const row = this.db.prepare(`SELECT ${columns} FROM context_digest WHERE session_id = ? AND event_seq = ?`)
        .get(session, query.view) as ContextRow | undefined;
      if (!row) throw new Error(`上下文副本里没有 seq=${query.view}`);
      return { session, seq: row.event_seq, kind: row.kind, speaker: row.speaker ?? '', at: row.at,
        chars: row.chars, truncated: Boolean(row.truncated), text: row.body };
    }
    const gaps = this.db.prepare('SELECT from_seq AS "from", to_seq AS "to" FROM context_gap WHERE session_id = ? ORDER BY from_seq')
      .all(session);
    const ranged = query.from > 0 || query.to > 0;
    const limit = query.export ? contextLimit : query.limit;
    const rows = (ranged ? this.db.prepare(`SELECT ${columns} FROM context_digest WHERE session_id = ? AND event_seq BETWEEN ? AND ?
      ORDER BY event_seq LIMIT ?`).all(session, query.from, query.to || Number.MAX_SAFE_INTEGER, limit) :
      this.db.prepare(`SELECT ${columns} FROM context_digest WHERE session_id = ? ORDER BY event_seq DESC LIMIT ?`)
        .all(session, limit).reverse()) as ContextRow[];
    if (query.export) {
      if (!rows.length) throw new Error('该范围内没有上下文记录');
      const now = new Date().toISOString();
      const header = `# session=${session}\n# events=${rows[0].event_seq}..${rows.at(-1)!.event_seq}\n# exported_at=${now}\n`;
      const body = header + rows.map(row => `\n--- seq=${row.event_seq} kind=${row.kind} speaker=${row.speaker ?? ''} ` +
        `at=${row.at ?? '-'} truncated=${Number(Boolean(row.truncated))}\n${row.body}\n`).join('');
      const directory = join(this.dir, 'exports');
      privateDirectory(directory);
      const safeName = session.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 64) || 'session';
      const path = join(directory, `context-${safeName}-${now.replace(/[:.]/g, '-')}-${randomUUID()}.txt`);
      writeFileSync(path, body, { mode: 0o600, flag: 'wx' });
      return { path, session, entries: rows.length, chars: body.length, truncated_entries: rows.filter(row => row.truncated).length, gaps };
    }
    const entries = rows.map(row => ({ seq: row.event_seq, at: row.at, kind: row.kind, speaker: row.speaker ?? '',
      chars: row.chars, truncated: Boolean(row.truncated),
      digest: `#${row.event_seq} · ${row.at ?? '-'} · ${row.speaker || row.kind} · ${memoryPreview(row.body)}` }));
    return { session, entries, count: entries.length, chars: entries.reduce((total, row) => total + row.digest.length, 0),
      catalog_chars: 60, max_entries: contextLimit, gaps, ...(entries.length ? { last_seq: entries.at(-1)!.seq } : {}) };
  }
}
