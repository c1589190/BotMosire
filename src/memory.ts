import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { redactMemory } from './memory-format.js';
import { memoryTransaction } from './memory-sqlite.js';

export const memorySourceKinds = ['agent', 'message_board', 'user_said', 'import'] as const;
export const memoryRatings = ['useful', 'useless', 'mute'] as const;
export type MemoryWrite = { text?: string; file?: string; tags: string; source_kind?: typeof memorySourceKinds[number]; source_ref?: string; context_ref?: string };
export type MemorySearch = { query: string; limit: number; cursor: string };
export type MemoryContext = { from: number; to: number; limit: number; view?: number; export?: 'txt' };
export type MemoryRequest = ['write', MemoryWrite] | ['search', MemorySearch] | ['view', { id: number }] |
  ['rate', { id: number; value: typeof memoryRatings[number] }] | ['context', MemoryContext];

export const memoryTextLimit = 8000;
const fileLimit = 1_048_576;

function positive(value: unknown, min = 1, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function optionalText(value: unknown, max: number, field: string): string | undefined {
  if (value === undefined) return;
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) throw new Error(`Invalid ${field}`);
  return value.trim() || undefined;
}

export function validateMemory(action: unknown, value: unknown): MemoryRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected memory arguments');
  const args = value as Record<string, unknown>;
  if (action === 'write') {
    const text = optionalText(args.text, memoryTextLimit, 'text');
    const file = optionalText(args.file, 4096, 'file');
    const tags = optionalText(args.tags, 1024, 'tags') ?? '';
    const sourceKind = memorySourceKinds.find(kind => kind === args.source_kind);
    const sourceRef = optionalText(args.source_ref, 4096, 'source_ref');
    const contextRef = optionalText(args.context_ref, 1024, 'context_ref');
    if (Boolean(text) === Boolean(file)) throw new Error('Provide either text or file');
    if (!file && args.source_kind !== undefined && !sourceKind) throw new Error('Invalid source_kind');
    return [action, { text, file, tags, source_kind: sourceKind, source_ref: sourceRef, context_ref: contextRef }];
  }
  if (action === 'search') {
    const query = optionalText(args.query, 1024, 'query');
    const limit = args.limit ?? 20;
    const cursor = args.cursor ?? '';
    if (!query || !positive(limit, 1, 50) || typeof cursor !== 'string' || !/^\d{0,10}$/.test(cursor)) {
      throw new Error('Invalid memory query, limit or cursor');
    }
    return [action, { query, limit, cursor }];
  }
  if (action === 'view' && positive(args.id)) return [action, { id: args.id }];
  if (action === 'rate' && positive(args.id)) {
    const value = memoryRatings.find(item => typeof args.value === 'string' && item === args.value.toLowerCase());
    if (value) return [action, { id: args.id, value }];
  }
  if (action === 'context') {
    const { from = 0, to = 0, limit = 20, view, export: format } = args;
    if (positive(from, 0) && positive(to, 0) && (!from || !to || from <= to) && positive(limit, 1, 50) &&
        (view === undefined || positive(view)) && (format === undefined || format === 'txt')) {
      return [action, { from, to, limit, view, export: format }];
    }
  }
  throw new Error('Invalid memory operation or arguments');
}

export function memoryPreview(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const points = Array.from(flat);
  return points.length <= 60 ? flat : points.slice(0, 60).join('') + '…';
}

function contained(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return Boolean(path) && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
}

function importText(dir: string, file: string): string {
  for (const name of ['downloads', 'media']) {
    const root = join(dir, name);
    const candidate = resolve(root, file);
    if (!contained(root, candidate)) continue;
    let canonical: string;
    try {
      if (realpathSync(root) !== root) continue;
      canonical = realpathSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (canonical !== candidate) throw new Error('Memory import path must not contain symlinks');
    const fd = openSync(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > fileLimit) throw new Error('Memory import requires a regular file up to 1 MiB');
      const bytes = Buffer.alloc(Math.min(fileLimit + 1, stat.size + 1));
      let total = 0;
      while (total < bytes.length) {
        const count = readSync(fd, bytes, total, bytes.length - total, null);
        if (!count) break;
        total += count;
      }
      const after = fstatSync(fd);
      if (total !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
        throw new Error('Memory import file changed while reading');
      }
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, total)).replace(/\r\n?/g, '\n');
      } catch {
        throw new Error('Memory import requires UTF-8 text. Extract document text first and pass it as text or save it as a UTF-8 file.');
      }
      if (text.includes('\0') || !text.trim()) throw new Error('Memory import requires a nonempty text file');
      return text;
    } finally {
      closeSync(fd);
    }
  }
  throw new Error('Memory import file must be in downloads or media. For other locations, read the note and pass text instead.');
}

function* notebookChunks(body: string): Generator<string> {
  let start = 0;
  while (start < body.length) {
    let end = Math.min(start + memoryTextLimit, body.length);
    if (end < body.length) {
      const newline = body.lastIndexOf('\n', end - 1);
      if (newline > start + memoryTextLimit / 2) end = newline + 1;
      else if (/[\uD800-\uDBFF]/.test(body[end - 1])) end--;
    }
    const chunk = body.slice(start, end);
    if (chunk.trim()) yield chunk;
    start = end;
  }
}

function queryTerms(query: string): string[] {
  const terms = new Set<string>();
  for (const token of query.toLowerCase().split(/[\s,，、;；。.!！?？:：/\\|()（）\[\]【】"'“”‘’]+/)) {
    if (!token) continue;
    terms.add(token);
    for (const run of token.match(/[\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}]{2,}/gu) ?? []) {
      terms.add(run);
      const points = Array.from(run);
      for (let i = 1; i < points.length && terms.size < 16; i++) terms.add(points[i - 1] + points[i]);
    }
    if (terms.size >= 16) break;
  }
  return [...terms].slice(0, 16);
}

type Note = { id: number; text: string; tags: string; weight: number; source_kind: string; source_ref: string | null;
  context_ref: string | null; created_at: string; last_used_at: string | null; use_count: number };

export class Notebook {
  constructor(private readonly db: DatabaseSync, private readonly dir: string, private readonly hasMessage: (sequence: number) => boolean) {}

  write(input: MemoryWrite) {
    const kind = input.file ? 'import' : input.source_kind ?? 'agent';
    if (kind === 'message_board') {
      const sequence = Number(input.source_ref);
      if (!input.source_ref || !/^\d+$/.test(input.source_ref) || !positive(sequence) || !this.hasMessage(sequence)) {
        throw new Error('source_ref must be an existing message-board sequence');
      }
    }
    const file = input.file;
    const body = redactMemory(file ? importText(this.dir, file) : input.text!).trim();
    if (!body || (!file && body.length > memoryTextLimit)) throw new Error('Invalid note text after redaction');
    const tags = input.tags || (file ? basename(file, extname(file)) : '');
    const terms = [...new Set(tags.toLowerCase().split(/[\s,，、;；]+/).map(part => part.replaceAll('|', '')).filter(Boolean))];
    const normalized = terms.length ? '|' + terms.join('|') + '|' : '';
    const now = new Date().toISOString();
    const insert = this.db.prepare(`INSERT INTO memory_item(text, tags, tags_norm, source_kind, source_ref, context_ref, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const save = (text: string) => Number(insert.run(text, terms.join(' '), normalized, kind,
      input.source_ref ?? file ?? null, input.context_ref ?? null, now).lastInsertRowid);
    if (!file) return { id: save(body), chars: input.text!.length, tags };
    return memoryTransaction(this.db, () => {
      const chunks = Array.from(notebookChunks(body));
      const ids = chunks.map(save);
      return { ids, count: ids.length, chars: chunks.reduce((total, chunk) => total + chunk.length, 0), file, tags };
    });
  }

  search({ query, limit, cursor }: MemorySearch) {
    const offset = Number(cursor);
    const terms = queryTerms(query);
    if (!terms.length) return { items: [], count: 0 };
    if (offset > 0 && offset >= Number(this.db.prepare('SELECT count(*) AS n FROM memory_item WHERE weight <> -1').get()?.n)) {
      return { items: [], count: 0 };
    }
    const pool = Math.max(50, (limit + offset) * 5);
    const tagRows = this.db.prepare(`SELECT id, tags_norm FROM memory_item WHERE weight <> -1 AND
      (${terms.map(() => 'instr(tags_norm, ?) > 0').join(' OR ')}) ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...terms.map(term => `|${term}|`), pool) as { id: number; tags_norm: string }[];
    const tags = tagRows.map(row => ({ id: row.id, hits: terms.filter(term => row.tags_norm.includes(`|${term}|`)).length }))
      .sort((a, b) => b.hits - a.hits || b.id - a.id);
    const trigram = this.db.prepare(`SELECT m.id FROM memory_fts JOIN memory_item m ON m.id = memory_fts.rowid
      WHERE memory_fts MATCH ? AND m.weight <> -1 ORDER BY bm25(memory_fts), m.id DESC LIMIT ?`);
    const short = this.db.prepare(`SELECT id FROM memory_item WHERE weight <> -1 AND instr(lower(text), ?) > 0
      ORDER BY created_at DESC, id DESC LIMIT ?`);
    const matches = new Map<number, { id: number; hits: number; rank: number }>();
    for (const term of terms) {
      const rows = Array.from(term).length < 3 ? short.all(term, pool) : trigram.all(`"${term.replaceAll('"', '""')}"`, pool);
      rows.forEach((row, rank) => {
        const id = Number(row.id);
        const match = matches.get(id);
        if (match) { match.hits++; match.rank = Math.min(match.rank, rank); }
        else matches.set(id, { id, hits: 1, rank });
      });
    }
    const text = [...matches.values()].sort((a, b) => b.hits - a.hits || a.rank - b.rank || b.id - a.id);
    const scores = new Map<number, number>();
    tags.forEach(({ id }, rank) => scores.set(id, 10 / (61 + rank)));
    text.forEach(({ id }, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (61 + rank)));
    if (!scores.size) return { items: [], count: 0 };
    const notes = this.db.prepare(`SELECT id, tags, weight, created_at FROM memory_item
      WHERE id IN (SELECT value FROM json_each(?)) AND weight <> -1`).all(JSON.stringify([...scores.keys()])) as Omit<Note, 'text'>[];
    notes.sort((a, b) => scores.get(b.id)! - scores.get(a.id)! ||
      Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
    const body = this.db.prepare('SELECT text FROM memory_item WHERE id = ?');
    const items = notes.slice(offset, offset + limit).map(note => ({ id: note.id,
      digest: `#${note.id} · ${note.tags ? '[' + note.tags.replaceAll(' ', '|') + ']' : '-'} · ${note.created_at} · ${memoryPreview(String(body.get(note.id)?.text ?? ''))}`,
      tags: note.tags, weight: note.weight, at: note.created_at }));
    return { items, count: items.length, ...(items.length === limit ? { next_cursor: String(offset + items.length) } : {}) };
  }

  view(id: number) {
    const note = this.db.prepare(`UPDATE memory_item SET use_count = use_count + 1, last_used_at = ? WHERE id = ?
      RETURNING id, text, tags, weight, source_kind, source_ref, context_ref, created_at, last_used_at, use_count`)
      .get(new Date().toISOString(), id) as Note | undefined;
    if (!note) throw new Error('Memory note not found');
    const anchor = note.context_ref?.match(/^session=(.+)#seq=(\d+)$/);
    const stale = Boolean(note.context_ref && (!anchor || !positive(Number(anchor[2])) || !this.db.prepare(
      'SELECT 1 FROM context_digest WHERE session_id = ? AND event_seq = ?').get(anchor[1], Number(anchor[2]))));
    const legacy = note.source_kind === 'message_board' && this.db.prepare(
      'SELECT 1 FROM memory_import WHERE legacy_through >= ?').get(id);
    return { ...note, muted: note.weight === -1, stale, ...(legacy ? { source_namespace: 'bma3' } : {}) };
  }

  rate(id: number, value: typeof memoryRatings[number]) {
    const row = this.db.prepare('SELECT weight FROM memory_item WHERE id = ?').get(id);
    if (!row) throw new Error('Memory note not found');
    if (row.weight === -1 && value !== 'mute') throw new Error('Muted memory cannot be restored');
    const weight = value === 'mute' ? -1 : Math.max(-0.9, Number(row.weight) + (value === 'useful' ? 1 : -1));
    this.db.prepare('UPDATE memory_item SET weight = ? WHERE id = ?').run(weight, id);
    return { id, value, weight, muted: weight === -1 };
  }
}
