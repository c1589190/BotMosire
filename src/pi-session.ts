import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { relative } from 'node:path';
import { contextEntryLimit, contextLimit, redactMemory, type ContextBatch, type ContextEntry } from './memory-format.js';

export interface PiSessionHeader {
  type: 'session';
  version?: number;
  id: string;
  timestamp?: string;
  cwd?: string;
  parentSession?: string;
}

export interface PiSessionEntry {
  type: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  message?: { role?: string; content?: unknown; stopReason?: string; errorMessage?: string; toolName?: string };
  customType?: string;
  content?: unknown;
  display?: boolean;
  details?: unknown;
  data?: unknown;
  summary?: string;
}

export interface PiSessionLine {
  line: number;
  entry: PiSessionEntry;
}

export interface PiSessionInfo {
  path: string;
  id: string;
  cwd: string;
  version: number;
  header: PiSessionHeader;
  entries: PiSessionLine[];
}

export interface PiBatchEvidence {
  present: boolean;
  onBranch: boolean;
  customEntry?: PiSessionLine;
  terminal?: PiSessionLine;
  branch: PiSessionLine[];
  leafId?: string | null;
}

function isPrivateOwner(path: string): void {
  const info = lstatSync(path);
  if (!info.isFile()) throw new Error('Pi session must be a regular file');
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    throw new Error('Pi session must be owned by the current user');
  }
}

export function canonicalFile(path: string): string {
  return realpathSync(path);
}

export function parsePiSession(path: string): PiSessionInfo {
  isPrivateOwner(path);
  const text = readFileSync(path, 'utf8');
  const lines = text.split('\n').filter(line => line.length > 0);
  if (!lines.length) throw new Error('Pi session file is empty');
  let header: PiSessionHeader;
  try { header = JSON.parse(lines[0]) as PiSessionHeader; }
  catch { throw new Error('Pi session header is not valid JSON'); }
  if (!header || header.type !== 'session' || typeof header.id !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(header.id)) {
    throw new Error('Pi session header is missing a stable ID');
  }
  const version = header.version ?? 1;
  if (![1, 2, 3].includes(version)) throw new Error(`Unsupported Pi session format v${version}`);
  if (typeof header.cwd !== 'string' || !header.cwd) throw new Error('Pi session header is missing its working directory');
  const entries: PiSessionLine[] = [];
  for (let index = 1; index < lines.length; index++) {
    let entry: PiSessionEntry;
    try { entry = JSON.parse(lines[index]) as PiSessionEntry; }
    catch { throw new Error(`Pi session is corrupt at line ${index + 1}`); }
    if (!entry || typeof entry.type !== 'string') throw new Error(`Pi session entry has no type at line ${index + 1}`);
    entries.push({ line: index + 1, entry });
  }
  // Pi only creates a persistent file once a user or assistant message exists.
  // Requiring it keeps every extension custom message durable from the first injection.
  if (!entries.some(({ entry }) => entry.type === 'message' &&
      (entry.message?.role === 'user' || entry.message?.role === 'assistant'))) {
    throw new Error('Pi session has no persisted user or assistant message; create the dedicated session in Pi first');
  }
  return { path, id: header.id, cwd: header.cwd, version, header, entries };
}

export function loadPiSession(path: string): PiSessionInfo {
  return parsePiSession(canonicalFile(path));
}

export function piBindingKey(id: string): string {
  return `pi:${id}`;
}

export function piSessionBranch(entries: readonly PiSessionLine[]): PiSessionLine[] {
  const byId = new Map<string, PiSessionLine>();
  let leaf: PiSessionLine | undefined;
  for (const row of entries) {
    if (typeof row.entry.id === 'string') byId.set(row.entry.id, row);
    if (typeof row.entry.id === 'string') leaf = row;
  }
  if (!leaf) return [...entries];
  const branch: PiSessionLine[] = [];
  const seen = new Set<string>();
  let cursor: PiSessionLine | undefined = leaf;
  while (cursor) {
    const id = cursor.entry.id;
    if (typeof id !== 'string') break;
    if (seen.has(id)) throw new Error('Pi session tree contains a cycle');
    seen.add(id);
    branch.push(cursor);
    const parent: string | null | undefined = cursor.entry.parentId;
    cursor = parent === null || parent === undefined ? undefined : byId.get(parent);
  }
  return branch.reverse();
}

function injectionMatches(entry: PiSessionEntry, batchId: string, recovery: number): boolean {
  if (entry.type !== 'custom_message' || entry.customType !== 'botmosire-inbox') return false;
  const details = entry.details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return false;
  const value = details as { batchId?: unknown; recovery?: unknown };
  return value.batchId === batchId && Number(value.recovery ?? 0) === recovery;
}

function terminalMatches(entry: PiSessionEntry, batchId: string, recovery: number): boolean {
  if (entry.type !== 'custom' || entry.customType !== 'botmosire-turn') return false;
  const data = entry.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const value = data as { batchId?: unknown; recovery?: unknown };
  return value.batchId === batchId && Number(value.recovery ?? 0) === recovery;
}

export function findPiBatchEvidence(info: PiSessionInfo, batchId: string, recovery = 0): PiBatchEvidence {
  const branch = piSessionBranch(info.entries);
  const branchLines = new Set(branch.map(row => row.line));
  const customAll = info.entries.find(row => injectionMatches(row.entry, batchId, recovery));
  const custom = branch.find(row => injectionMatches(row.entry, batchId, recovery));
  let terminal: PiSessionLine | undefined;
  if (custom) {
    const after = branch.filter(row => row.line > custom.line);
    terminal = after.findLast(row => terminalMatches(row.entry, batchId, recovery));
  }
  const leaf = branch.at(-1)?.entry.id ?? null;
  return {
    present: !!customAll,
    onBranch: !!custom && branchLines.has(custom.line),
    customEntry: custom,
    terminal,
    branch,
    leafId: leaf,
  };
}

export function readPiBatchEvidence(path: string, batchId: string, recovery = 0): PiBatchEvidence {
  return findPiBatchEvidence(loadPiSession(path), batchId, recovery);
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const item = block as { type?: string; text?: string; name?: string; arguments?: unknown; thinking?: string };
    if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
    else if (item.type === 'toolCall' && typeof item.name === 'string') {
      parts.push(item.name, typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}));
    } else if (item.type === 'thinking' && typeof item.thinking === 'string') parts.push(item.thinking);
  }
  return parts.filter(Boolean).join('\n');
}

function entryText(entry: PiSessionEntry): { kind?: ContextEntry['kind']; text: string } {
  if (entry.type === 'message') {
    const role = entry.message?.role;
    if (role === 'user') return { kind: 'user', text: contentText(entry.message?.content) };
    if (role === 'assistant') {
      const stop = entry.message?.stopReason === 'error' && entry.message?.errorMessage ? '\n' + entry.message.errorMessage : '';
      return { kind: 'assistant', text: contentText(entry.message?.content) + stop };
    }
    if (role === 'toolResult') return { kind: 'tool', text: contentText(entry.message?.content) };
    return { text: '' };
  }
  if (entry.type === 'custom_message') {
    if (entry.customType === 'botmosire-inbox') return { kind: 'user', text: contentText(entry.content) };
    return { text: '' };
  }
  if (entry.type === 'compaction' && typeof entry.summary === 'string') {
    return { kind: 'assistant', text: entry.summary };
  }
  return { text: '' };
}

/**
 * Map Pi's append-only JSONL entries to the memory context copy. Line numbers are
 * stable sequence IDs, so a restart or a repeated scan only appends new entries.
 */
export function capturePiContextBatch(info: PiSessionInfo, session: string, through: number, limit = 100): {
  batch: ContextBatch; through: number;
} {
  const branch = piSessionBranch(info.entries);
  const after = branch.filter(row => row.line > through).slice(0, limit);
  const entries: ContextEntry[] = [];
  for (const row of after) {
    const { kind, text: raw } = entryText(row.entry);
    if (!kind || !raw.trim()) continue;
    const text = redactMemory(raw).trim();
    if (!text) continue;
    const end = /[\uD800-\uDBFF]/.test(text[contextEntryLimit - 1] ?? '') ? contextEntryLimit - 1 : contextEntryLimit;
    const at = typeof row.entry.timestamp === 'string' && Number.isFinite(Date.parse(row.entry.timestamp)) ?
      new Date(row.entry.timestamp).toISOString() : null;
    entries.push({ seq: row.line, kind, at, text: text.slice(0, end), truncated: text.length > end });
  }
  return { batch: { session, entries, gaps: [] }, through: after.at(-1)?.line ?? through };
}

export function relativeSessionPath(root: string, path: string): string {
  return relative(root, path);
}

export function newestContextLine(info: PiSessionInfo): number {
  return info.entries.at(-1)?.line ?? 0;
}

export function contextBatchSize(limit = contextLimit): number {
  return limit;
}
