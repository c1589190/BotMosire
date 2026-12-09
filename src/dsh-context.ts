import { existsSync } from 'node:fs';
import { writeJson } from './local.js';
import { contextEntryLimit, contextLimit, redactMemory, type ContextBatch, type ContextEntry } from './memory-format.js';

export interface SessionEventRecord { seq: number; type: string; surface?: string; time?: number; data?: EventData }
interface EventContent {
  content?: readonly { type: string; text?: string; name?: string; arguments?: string }[];
}
export interface EventData extends EventContent {
  id?: string;
  turn?: string | number;
  reason?: { kind?: string };
  message?: EventContent;
  error?: { name?: string; code?: string };
}
export interface SessionQuery {
  listEvents(id: string): Promise<SessionEventRecord[]>;
  readEvent(input: { sessionId: string; seq: number; before: number; after: number }): Promise<{ target: { data: EventData } }>;
  readSurface?(id: string): Promise<{ events: SessionEventRecord[] }>;
}

const kinds = new Map<string, ContextEntry['kind']>([
  ['user/message', 'user'], ['assistant/message', 'assistant'], ['tool/result', 'tool'],
]);

function visibleText(data: EventData): string {
  const content = data.message?.content ?? data.content ?? [];
  const lines = content.flatMap(block => block.type === 'text' ? [block.text] :
    block.type === 'tool-call' ? [block.name, block.arguments] : []);
  return [...lines, data.error?.name, data.error?.code].filter(Boolean).join('\n');
}

export function captureDshContext(query: SessionQuery, session: string, path: string) {
  let working = false;
  let scanned: number | undefined;
  let through = 0;
  let next = 0;
  return async (sequence: number, disposed: () => boolean) => {
    if (working || scanned === sequence || Date.now() < next || existsSync(path)) return;
    working = true;
    next = Date.now() + 1000;
    try {
      const current = query.readSurface ? (await query.readSurface(session)).events :
        (await query.listEvents(session)).filter(record => record.surface === 'current');
      const records = current.filter(record => record.seq > through && kinds.has(record.type))
        .sort((a, b) => a.seq - b.seq).slice(-contextLimit);
      const batch: ContextBatch = { session, entries: [], gaps: [] };
      for (const record of records) {
        if (disposed()) return;
        try {
          const data = record.data ?? (await query.readEvent({ sessionId: session, seq: record.seq, before: 0, after: 0 })).target.data;
          const text = redactMemory(visibleText(data)).trim();
          const at = Number.isFinite(record.time) && Math.abs(record.time!) <= 8.64e15 ? new Date(record.time!).toISOString() : null;
          const end = /[\uD800-\uDBFF]/.test(text[contextEntryLimit - 1] ?? '') ? contextEntryLimit - 1 : contextEntryLimit;
          batch.entries.push({ seq: record.seq, kind: kinds.get(record.type)!, at, text: text.slice(0, end), truncated: text.length > end });
        } catch {
          batch.gaps.push(record.seq);
        }
      }
      if (disposed()) return;
      if (records.length) {
        writeJson(path, batch);
        through = records.at(-1)!.seq;
      }
      scanned = sequence;
    } finally {
      working = false;
    }
  };
}
