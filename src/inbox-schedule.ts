import type { DatabaseSync } from 'node:sqlite';

export const defaultLowPriorityMs = 2 * 60 * 60 * 1000;
export const queuedLow = `batch_id IS NULL AND handled_at IS NULL AND notify = 1 AND priority = 'low'`;

export function lowDueAt(db: DatabaseSync, intervalMs: number | null): number | null {
  if (intervalMs === null) return null;
  const first = db.prepare(`SELECT MIN(received_at) AS first FROM messages WHERE ${queuedLow}`).get()?.first;
  if (typeof first !== 'number') return null;
  const ready = Number(db.prepare(`SELECT MIN(ready_at) AS ready FROM messages WHERE ${queuedLow}`).get()?.ready ?? 0);
  const last = Number(db.prepare('SELECT last_low_at FROM inbox_schedule WHERE slot = 1').get()?.last_low_at ?? 0);
  return Math.max(Math.max(first, last) + intervalMs, ready);
}

export function recordLowTurn(db: DatabaseSync, now: number): void {
  db.prepare('UPDATE inbox_schedule SET last_low_at = MAX(last_low_at, ?) WHERE slot = 1').run(now);
}
