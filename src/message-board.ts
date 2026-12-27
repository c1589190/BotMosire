import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { quotePreview, renderRows, replyMessageId } from './inbox-qq-format.js';
import type { QqMessage, QqTarget } from './onebot.js';

export type RecordView = 'compact' | 'full';

export interface HistoryQuery extends QqTarget {
  view?: RecordView;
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
  if (!row) {
    const max = db.prepare('SELECT MAX(sequence) AS seq FROM messages WHERE qq IS NOT NULL').get()?.seq;
    const hint = max == null ? 'No local QQ messages' : `Highest local QQ sequence: #${max} (gaps possible)`;
    throw new Error(`No QQ message recorded for sequence #${sequence}. ${hint}.`);
  }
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

function quotedMessage(db: DatabaseSync, { account, kind, peer }: QqTarget, replyId: string) {
  const row = db.prepare(`SELECT ${columns} FROM messages WHERE source = ? AND event_id = ? AND qq IS NOT NULL`)
    .get(`onebot:${account}`, `${kind}:${peer}:${replyId}`);
  return row && message(row);
}

export function quoteFields(db: DatabaseSync, qq: QqMessage) {
  const id = replyMessageId(qq);
  const target = id && quotedMessage(db, qq, id);
  if (!target) return {};
  return { quotedSequence: target.sequence, quotePreview: quotePreview(target.qq, target.direction === 'outbound', target.text) };
}

export function renderBoard(db: DatabaseSync, rows: BoardMessage[], target?: { sequence: number; label: '目标' | '引用目标' }): string {
  if (!rows.length) return '';
  const times = db.prepare('SELECT sequence, received_at FROM messages WHERE sequence IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(rows.filter(row => !row.qq.sentAt).map(row => row.sequence)));
  const received = new Map(times.map(row => [Number(row.sequence), Number(row.received_at)]));
  return renderRows(rows.map(row => ({ ...row, receivedAt: received.get(row.sequence),
    ...quoteFields(db, row.qq), target: row.sequence === target?.sequence ? target.label : undefined })));
}

export function readContext(db: DatabaseSync, { qq, sequence }: BoardMessage, limit: number) {
  const { account, kind, peer } = qq;
  const scope = { account, kind, peer, limit };
  const before = readHistory(db, { ...scope, before: sequence }).messages.reverse();
  const after = readHistory(db, { ...scope, after: sequence }).messages;
  return { before, after };
}

export function readQuote(db: DatabaseSync, sequence: number, context: number) {
  const { qq } = readQqMessage(db, sequence);
  const replyId = replyMessageId(qq);
  if (replyId === undefined) return { replyId: null, quoted: null, before: [], after: [] };
  const quoted = quotedMessage(db, qq, replyId);
  if (!quoted) return { replyId, quoted: null, before: [], after: [] };
  return { replyId, quoted, ...readContext(db, quoted, context) };
}

export interface BoardQuery {
  view?: RecordView;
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
  const page = rows.slice(0, query.limit);
  const nextCursor = rows.length > query.limit ? Number(page.at(-1)!.sequence) : null;
  if (query.view === 'compact') return { text: renderBoard(db, page.map(message)), nextCursor };
  const messages = page.map(row => query.compact ? compactMessage(row) : ({
    ...message(row), batchId: row.batch_id, acceptedAt: row.accepted_at, finishedAt: row.finished_at,
    acknowledgedAt: row.handled_at, outcome: row.outcome,
  }));
  return { messages, nextCursor };
}
