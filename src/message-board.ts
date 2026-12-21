import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { QqMessage, QqTarget } from './onebot.js';

export interface HistoryQuery extends QqTarget {
  limit: number;
  before?: number;
  after?: number;
}

export interface BoardMessage {
  sequence: number;
  direction: 'inbound' | 'outbound';
  text: string;
  qq: QqMessage;
}

const columns = 'sequence, direction, body, qq';
const conversation = `qq IS NOT NULL AND json_extract(qq, '$.account') = ?
  AND json_extract(qq, '$.kind') = ? AND json_extract(qq, '$.peer') = ?`;

function message(row: Record<string, SQLOutputValue>): BoardMessage {
  return { sequence: Number(row.sequence), direction: row.direction === 'outbound' ? 'outbound' : 'inbound',
    text: String(row.body), qq: JSON.parse(String(row.qq)) as QqMessage };
}

export function readQqMessage(db: DatabaseSync, sequence: number): BoardMessage {
  const row = db.prepare(`SELECT ${columns} FROM messages WHERE sequence = ? AND qq IS NOT NULL`).get(sequence);
  if (!row) throw new Error('No QQ message recorded for that sequence');
  return message(row);
}

export function readHistory(db: DatabaseSync, query: HistoryQuery) {
  const ascending = query.after !== undefined;
  const cursor = query.after ?? query.before ?? null;
  const filter = cursor === null ? '' : `AND sequence ${ascending ? '>' : '<'} ?`;
  const rows = db.prepare(`SELECT ${columns} FROM messages WHERE ${conversation} ${filter}
    ORDER BY sequence ${ascending ? 'ASC' : 'DESC'} LIMIT ?`)
    .all(query.account, query.kind, query.peer, ...(cursor === null ? [] : [cursor]), query.limit + 1);
  const entries = rows.slice(0, query.limit).map(message);
  return { messages: entries, nextCursor: rows.length > query.limit ? entries.at(-1)?.sequence ?? null : null };
}

export function readQuote(db: DatabaseSync, sequence: number, context: number) {
  const { qq } = readQqMessage(db, sequence);
  const { account, kind, peer, replyId } = qq;
  if (replyId === undefined) return { replyId: null, quoted: null, before: [], after: [] };
  const row = db.prepare(`SELECT ${columns} FROM messages WHERE source = ? AND event_id = ? AND qq IS NOT NULL`)
    .get(`onebot:${account}`, `${kind}:${peer}:${replyId}`);
  if (!row) return { replyId, quoted: null, before: [], after: [] };
  const quoted = message(row);
  const before = readHistory(db, { account, kind, peer, before: quoted.sequence, limit: context }).messages.reverse();
  const after = readHistory(db, { account, kind, peer, after: quoted.sequence, limit: context }).messages;
  return { replyId, quoted, before, after };
}

export interface BoardQuery {
  account?: string;
  kind?: QqTarget['kind'];
  peer?: string;
  messageId?: string;
  batchId?: string;
  before?: number;
  since?: number;
  until?: number;
  sender?: string;
  segmentTypes?: string[];
  limit: number;
  term?: string;
  compact?: boolean;
}

const previewLength = 120;

function compactMessage(row: Record<string, SQLOutputValue>) {
  const qq = JSON.parse(String(row.qq)) as QqMessage;
  const preview = Array.from(String(row.body)).slice(0, previewLength).join('');
  const sentAt = typeof qq.sentAt === 'number' && Number.isFinite(qq.sentAt) ? qq.sentAt : null;
  const receivedAt = Number(row.received_at);
  const time = sentAt ?? (Number.isFinite(receivedAt) && receivedAt > 0 ? receivedAt : null);
  return {
    sequence: Number(row.sequence),
    direction: row.direction === 'outbound' ? 'outbound' as const : 'inbound' as const,
    account: qq.account,
    kind: qq.kind,
    peer: qq.peer,
    sender: qq.sender,
    time,
    segmentTypes: Array.isArray(qq.segments) ? qq.segments.map(segment => segment.type) : [],
    preview,
    batchId: row.batch_id,
    acceptedAt: row.accepted_at,
    finishedAt: row.finished_at,
    acknowledgedAt: row.handled_at,
    outcome: row.outcome,
  };
}

export function searchBoard(db: DatabaseSync, query: BoardQuery, mentionsOnly = false) {
  const filters = ['m.qq IS NOT NULL'];
  const parameters: (string | number)[] = [];
  for (const [column, value] of [["json_extract(m.qq, '$.account')", query.account],
    ["json_extract(m.qq, '$.kind')", query.kind], ["json_extract(m.qq, '$.peer')", query.peer],
    ["json_extract(m.qq, '$.messageId')", query.messageId],
    ["json_extract(m.qq, '$.sender')", query.sender],
    ['m.batch_id', query.batchId]] as const) {
    if (value === undefined) continue;
    filters.push(column + ' = ?');
    parameters.push(value);
  }
  if (mentionsOnly) filters.push("json_extract(m.qq, '$.mentioned') = 1");
  if (query.segmentTypes?.length) {
    filters.push(`EXISTS (SELECT 1 FROM json_each(m.qq, '$.segments') AS segment
      WHERE json_extract(segment.value, '$.type') IN (${query.segmentTypes.map(() => '?').join(', ')}))`);
    parameters.push(...query.segmentTypes);
  }
  if (query.term !== undefined) {
    filters.push('instr(lower(m.body), lower(?)) > 0');
    parameters.push(query.term);
  }
  if (query.before !== undefined) {
    filters.push('m.sequence < ?');
    parameters.push(query.before);
  }
  if (query.since !== undefined) {
    filters.push("COALESCE(json_extract(m.qq, '$.sentAt'), m.received_at) >= ?");
    parameters.push(query.since);
  }
  if (query.until !== undefined) {
    filters.push("COALESCE(json_extract(m.qq, '$.sentAt'), m.received_at) < ?");
    parameters.push(query.until);
  }
  const rows = db.prepare(`SELECT m.sequence, m.direction, m.body, m.qq, m.batch_id, m.handled_at,
    m.received_at, b.accepted_at, b.finished_at, b.outcome FROM messages m LEFT JOIN batches b ON m.batch_id = b.id
    WHERE ${filters.join(' AND ')} ORDER BY m.sequence DESC LIMIT ?`).all(...parameters, query.limit + 1);
  const messages = rows.slice(0, query.limit).map(row => query.compact ? compactMessage(row) : ({
    ...message(row), batchId: row.batch_id, acceptedAt: row.accepted_at, finishedAt: row.finished_at,
    acknowledgedAt: row.handled_at, outcome: row.outcome,
  }));
  return { messages, nextCursor: rows.length > query.limit ? messages.at(-1)?.sequence ?? null : null };
}
