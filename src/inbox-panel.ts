import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { debugSource } from './debug.js';
import type { QqMessage } from './onebot.js';

export interface PanelFilter {
  source?: string;
  kind?: 'private' | 'group';
  peer?: string;
  batchId?: string;
  priority?: 'immediate' | 'low';
  mentionsOnly?: boolean;
}

export interface PanelRequest extends PanelFilter {
  limit: number;
  cursor?: string;
}

export interface PanelSelection {
  revision: string;
  indices?: number[];
  sequences?: number[];
  rangeFrom?: number;
  rangeTo?: number;
}

export interface ScopeSelection extends PanelFilter { through: number }
export type InboxSelection = PanelSelection | { revision?: undefined; sequences: number[] };

const pending = `FROM messages m LEFT JOIN batches b ON m.batch_id = b.id
  WHERE m.notify = 1 AND m.source <> ? AND m.handled_at IS NULL`;
const mentioned = `COALESCE(json_extract(m.qq, '$.mentioned'), 0)`;
const kind = `json_extract(m.qq, '$.kind')`;
const peer = `json_extract(m.qq, '$.peer')`;

function scope(filter: PanelFilter, through: number) {
  const eligible = filter.batchId ? "(b.finished_at IS NULL OR b.outcome = 'model-review')" : 'b.finished_at IS NULL';
  let sql = `${pending} AND ${eligible} AND m.sequence <= ?`;
  const parameters: SQLInputValue[] = [debugSource, through];
  for (const [column, value] of [['m.source', filter.source], [kind, filter.kind], [peer, filter.peer],
    ['m.batch_id', filter.batchId], ['m.priority', filter.priority]]) {
    if (value === undefined) continue;
    sql += ` AND ${column} = ?`;
    parameters.push(value);
  }
  if (filter.mentionsOnly) sql += ` AND ${mentioned} = 1`;
  return { sql, parameters };
}

export function readPanel(db: DatabaseSync, query: PanelRequest) {
  const cursor = query.cursor?.split(':').map(Number);
  const through = cursor?.[0] ?? Number(db.prepare('SELECT COALESCE(MAX(sequence), 0) AS through FROM messages').get()?.through);
  const { sql, parameters } = scope(query, through);
  const cursorFilter = cursor ? `AND (${mentioned} < ? OR (${mentioned} = ? AND m.sequence > ?))` : '';
  const rows = db.prepare(`SELECT m.sequence, m.source, m.body, m.qq, m.batch_id, m.ready_at, m.received_at, m.priority
    ${sql} ${cursorFilter} ORDER BY ${mentioned} DESC, m.sequence LIMIT ?`)
    .all(...parameters, ...(cursor ? [cursor[1], cursor[1], cursor[2]] : []), query.limit + 1);
  const entries = rows.slice(0, query.limit).map((row, index) => {
    const qq = typeof row.qq === 'string' ? JSON.parse(row.qq) as QqMessage : undefined;
    const time = qq?.sentAt ?? Number(row.received_at);
    return { index: index + 1, sequence: Number(row.sequence), source: String(row.source),
      preview: query.mentionsOnly ? undefined : String(row.body).slice(0, 800),
      time: time || null, priority: String(row.priority), readyAt: Number(row.ready_at), offered: row.batch_id !== null,
      qq: qq && { account: qq.account, kind: qq.kind, peer: qq.peer, sender: qq.sender, mentioned: qq.mentioned, replyId: qq.replyId,
        attachments: qq.segments.flatMap((entry, segment) =>
          entry.type === 'image' || entry.type === 'forward' || entry.type === 'record' ? [{ segment, type: entry.type }] : []) } };
  });
  const summaries = db.prepare(`SELECT m.source, ${kind} AS kind, ${peer} AS peer, COUNT(*) AS pending,
    SUM(${mentioned}) AS mentions, MAX(CASE WHEN ${mentioned} THEN m.sequence END) AS latestMention
    ${sql} GROUP BY m.source, kind, peer ORDER BY mentions DESC, MIN(m.sequence) LIMIT 30`).all(...parameters);
  const total = Number(db.prepare(`SELECT COUNT(*) AS n ${sql}`).get(...parameters)?.n);
  const last = entries.at(-1);
  const nextCursor = last && rows.length > query.limit ? `${through}:${Number(last.qq?.mentioned ?? false)}:${last.sequence}` : null;
  const result = { through, entries, summaries, total, nextCursor };
  if (!entries.length) return { revision: null, ...result };
  const sequences = JSON.stringify(entries.map(entry => entry.sequence));
  db.prepare('INSERT OR IGNORE INTO inbox_revisions (revision, sequences) VALUES (?, ?)').run(randomUUID(), sequences);
  const row = db.prepare('SELECT revision FROM inbox_revisions WHERE sequences = ?').get(sequences);
  if (!row) throw new Error('Could not store Inbox revision');
  return { revision: String(row.revision), ...result };
}

function resolveSelection(snapshot: number[], selection: PanelSelection): number[] {
  const { indices, sequences, rangeFrom, rangeTo } = selection;
  if (!indices && !sequences && rangeFrom === undefined && rangeTo === undefined) return snapshot;
  const chosen = new Set(sequences ?? []);
  const positions = [...indices ?? []];
  if (rangeFrom !== undefined || rangeTo !== undefined) {
    const first = rangeFrom ?? 1;
    const last = rangeTo ?? snapshot.length;
    if (first > last || last > snapshot.length) throw new Error('Inbox range is outside this revision');
    for (let i = first; i <= last; i++) positions.push(i);
  }
  for (const index of positions) {
    if (!snapshot[index - 1]) throw new Error('Inbox index is outside this revision');
    chosen.add(snapshot[index - 1]);
  }
  if ([...chosen].some(sequence => !snapshot.includes(sequence))) throw new Error('Inbox sequence is outside this revision');
  return snapshot.filter(sequence => chosen.has(sequence));
}

export function confirmPanel(db: DatabaseSync, selection: PanelSelection) {
  const { revision } = selection;
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT sequences, acknowledged_at FROM inbox_revisions WHERE revision = ?').get(revision);
    if (!row) throw new Error('Unknown Inbox revision. Read the panel again.');
    const snapshot = JSON.parse(String(row.sequences)) as number[];
    const acknowledged = resolveSelection(snapshot, selection);
    const sequences = JSON.stringify(acknowledged);
    const receipt = db.prepare('SELECT acknowledged_at FROM inbox_ack_receipts WHERE revision = ? AND sequences = ?')
      .get(revision, sequences);
    const confirmedAt = receipt?.acknowledged_at ?? row.acknowledged_at;
    const acknowledgedAt = typeof confirmedAt === 'string' ? confirmedAt : new Date().toISOString();
    if (!confirmedAt) {
      const count = db.prepare(`SELECT COUNT(*) AS count FROM messages m LEFT JOIN batches b ON m.batch_id = b.id
        WHERE m.sequence IN (SELECT value FROM json_each(?)) AND
          (m.handled_revision = ? OR (m.handled_at IS NULL AND b.finished_at IS NULL AND m.notify = 1))`)
        .get(sequences, revision)?.count;
      if (count !== acknowledged.length) throw new Error('Inbox revision changed. Read the panel again.');
      db.prepare(`UPDATE messages SET handled_at = ?, handled_revision = ?
        WHERE handled_at IS NULL AND sequence IN (SELECT value FROM json_each(?))`).run(acknowledgedAt, revision, sequences);
      db.prepare('INSERT INTO inbox_ack_receipts (revision, sequences, acknowledged_at) VALUES (?, ?, ?)')
        .run(revision, sequences, acknowledgedAt);
    }
    db.exec('COMMIT');
    return { revision, acknowledged, acknowledgedAt };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function confirmScope(db: DatabaseSync, selection: ScopeSelection) {
  const { sql, parameters } = scope(selection, selection.through);
  const result = db.prepare(`UPDATE messages SET handled_at = ? WHERE sequence IN (SELECT m.sequence ${sql})`)
    .run(new Date().toISOString(), ...parameters);
  const remaining = scope(selection, Number.MAX_SAFE_INTEGER);
  const remainingCount = Number(db.prepare(`SELECT COUNT(*) AS n ${remaining.sql}`).get(...remaining.parameters)?.n);
  return { through: selection.through, acknowledgedCount: Number(result.changes), remainingCount };
}

export function confirmSequences(db: DatabaseSync, requested: number[]) {
  const selected = [...new Set(requested)];
  db.exec('BEGIN IMMEDIATE');
  try {
    const rows = db.prepare(`SELECT m.sequence, m.handled_at, b.finished_at FROM messages m LEFT JOIN batches b ON m.batch_id = b.id
      WHERE m.sequence IN (SELECT value FROM json_each(?)) AND m.notify = 1 AND m.source <> ?`)
      .all(JSON.stringify(selected), debugSource);
    if (rows.length !== selected.length) throw new Error('At least one sequence is not an Inbox entry');
    const acknowledged = rows.filter(row => row.handled_at === null && row.finished_at === null).map(row => Number(row.sequence));
    const alreadyHandled = rows.filter(row => row.handled_at !== null || row.finished_at !== null).map(row => Number(row.sequence));
    db.prepare('UPDATE messages SET handled_at = ? WHERE sequence IN (SELECT value FROM json_each(?))')
      .run(new Date().toISOString(), JSON.stringify(acknowledged));
    db.exec('COMMIT');
    return { acknowledged, alreadyHandled };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
