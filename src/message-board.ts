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
