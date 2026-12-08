import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';

export const debugSource = 'debug';
export const debugIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,99}$/;

export interface DebugRequest {
  requestId: string;
  question: string;
  status: 'PENDING' | 'ANSWERED' | 'EXPIRED';
  createdAt: number;
  expiresAt: number;
  answeredAt: number | null;
  answer: string | null;
}

const requests = `
  SELECT d.request_id, m.body, d.created_at, d.expires_at, d.answered_at, d.answer
  FROM debug_requests d JOIN messages m ON m.sequence = d.sequence
`;

function toRequest(row: Record<string, SQLOutputValue>, now: number): DebugRequest {
  const expiresAt = Number(row.expires_at);
  const answer = row.answer === null ? null : String(row.answer);
  return {
    requestId: String(row.request_id),
    question: String(row.body),
    status: answer !== null ? 'ANSWERED' : expiresAt <= now ? 'EXPIRED' : 'PENDING',
    createdAt: Number(row.created_at),
    expiresAt,
    answeredAt: row.answered_at === null ? null : Number(row.answered_at),
    answer,
  };
}

export function findDebug(db: DatabaseSync, requestId: string, now = Date.now()): DebugRequest | undefined {
  const row = db.prepare(`${requests} WHERE d.request_id = ?`).get(requestId);
  return row && toRequest(row, now);
}

export function listDebug(db: DatabaseSync, limit: number): DebugRequest[] {
  const now = Date.now();
  return db.prepare(`${requests} ORDER BY d.sequence DESC LIMIT ?`).all(limit).map(row => toRequest(row, now));
}
