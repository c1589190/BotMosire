import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { debugSource } from './debug.js';
import type { QqMessage } from './onebot.js';

const pending = `FROM messages m LEFT JOIN batches b ON m.batch_id = b.id
  WHERE m.notify = 1 AND m.source <> ? AND m.handled_at IS NULL AND b.finished_at IS NULL`;
const mentioned = `COALESCE(json_extract(m.qq, '$.mentioned'), 0)`;

export function readPanel(db: DatabaseSync, limit: number) {
  const rows = db.prepare(`SELECT m.sequence, m.source, m.body, m.qq, m.batch_id, m.ready_at ${pending}
    ORDER BY ${mentioned} DESC, m.sequence LIMIT ?`).all(debugSource, limit);
  const entries = rows.map(row => {
    const qq = typeof row.qq === 'string' ? JSON.parse(row.qq) as QqMessage : undefined;
    return { sequence: Number(row.sequence), source: String(row.source), preview: String(row.body).slice(0, 800),
      readyAt: Number(row.ready_at), offered: row.batch_id !== null,
      qq: qq && { account: qq.account, kind: qq.kind, peer: qq.peer, sender: qq.sender, mentioned: qq.mentioned, replyId: qq.replyId,
        attachments: qq.segments.flatMap((entry, segment) =>
          entry.type === 'image' || entry.type === 'forward' ? [{ segment, type: entry.type }] : []) } };
  });
  const summaries = db.prepare(`SELECT m.source, json_extract(m.qq, '$.kind') AS kind,
    json_extract(m.qq, '$.peer') AS peer, COUNT(*) AS pending, SUM(${mentioned}) AS mentions,
    MAX(CASE WHEN ${mentioned} THEN m.sequence END) AS latestMention
    ${pending} GROUP BY m.source, kind, peer ORDER BY mentions DESC, MIN(m.sequence) LIMIT 30`).all(debugSource);
  if (!entries.length) return { revision: null, entries, summaries };
  const sequences = JSON.stringify(entries.map(entry => entry.sequence));
  db.prepare('INSERT OR IGNORE INTO inbox_revisions (revision, sequences) VALUES (?, ?)').run(randomUUID(), sequences);
  const row = db.prepare('SELECT revision FROM inbox_revisions WHERE sequences = ?').get(sequences);
  if (!row) throw new Error('Could not store Inbox revision');
  return { revision: String(row.revision), entries, summaries };
}

export function confirmPanel(db: DatabaseSync, revision: string) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT sequences, acknowledged_at FROM inbox_revisions WHERE revision = ?').get(revision);
    if (!row) throw new Error('Unknown Inbox revision. Read the panel again.');
    const sequences = String(row.sequences);
    const acknowledgedAt = row.acknowledged_at === null ? new Date().toISOString() : String(row.acknowledged_at);
    if (row.acknowledged_at === null) {
      const snapshotSize = (JSON.parse(sequences) as number[]).length;
      const count = db.prepare(`SELECT COUNT(*) AS count ${pending} AND m.sequence IN (SELECT value FROM json_each(?))`)
        .get(debugSource, sequences)?.count;
      if (count !== snapshotSize) throw new Error('Inbox revision changed. Read the panel again.');
      db.prepare('UPDATE messages SET handled_at = ? WHERE sequence IN (SELECT value FROM json_each(?))').run(acknowledgedAt, sequences);
      db.prepare('UPDATE inbox_revisions SET acknowledged_at = ? WHERE revision = ?').run(acknowledgedAt, revision);
    }
    db.exec('COMMIT');
    return { revision, acknowledged: JSON.parse(sequences) as number[], acknowledgedAt };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
