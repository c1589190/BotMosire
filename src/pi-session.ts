import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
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
  return parseLines(path, lines.values());
}

function parseLines(path: string, lines: IterableIterator<string>, retain = Infinity): PiSessionInfo {
  const first = lines.next();
  if (first.done) throw new Error('Pi session file is empty');
  let header: PiSessionHeader;
  try { header = JSON.parse(first.value) as PiSessionHeader; }
  catch { throw new Error('Pi session header is not valid JSON'); }
  if (!header || header.type !== 'session' || typeof header.id !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(header.id)) {
    throw new Error('Pi session header is missing a stable ID');
  }
  const version = header.version ?? 1;
  if (![1, 2, 3].includes(version)) throw new Error(`Unsupported Pi session format v${version}`);
  if (typeof header.cwd !== 'string' || !header.cwd) throw new Error('Pi session header is missing its working directory');
  const entries: PiSessionLine[] = [];
  let persisted = false;
  for (const line of lines) {
    const row = parseEntry(line, entries.length + 2);
    const role = row.entry.message?.role;
    if (row.entry.type === 'message' && (role === 'user' || role === 'assistant')) persisted = true;
    entries.push(row);
    if (entries.length > retain) compactRow(entries[entries.length - retain - 1]);
  }
  // Pi delays the initial flush until a conversation exists.
  if (!persisted) {
    throw new Error('Pi session has no persisted user or assistant message; create the dedicated session in Pi first');
  }
  return { path, id: header.id, cwd: header.cwd, version, header, entries };
}

function parseEntry(text: string, line: number): PiSessionLine {
  let entry: PiSessionEntry;
  try { entry = JSON.parse(text); }
  catch { throw new Error(`Pi session is corrupt at line ${line}`); }
  if (!entry || typeof entry.type !== 'string') throw new Error(`Pi session entry has no type at line ${line}`);
  return { line, entry };
}

// Preserve branch links and delivery evidence without retaining old model/tool payloads.
function compactRow(row: PiSessionLine): void {
  const { type, id, parentId, customType, details, data } = row.entry;
  row.entry = { type, id, parentId, customType,
    details: customType === 'botmosire-inbox' ? details : undefined,
    data: customType === 'botmosire-turn' ? data : undefined };
}

// Bound startup memory by the largest row plus a fixed read buffer. Keep incomplete
// UTF-8 bytes on disk until the writer has committed the newline.
function* completeLines(fd: number, cursor: { offset: number }, size: number): Generator<string> {
  const chunk = Buffer.allocUnsafe(Math.min(128 * 1024, size - cursor.offset));
  let fragments: Buffer[] = [];
  for (let pos = cursor.offset; pos < size;) {
    const count = readSync(fd, chunk, 0, Math.min(chunk.length, size - pos), pos);
    if (!count) throw new Error('Pi session truncated during read');
    const bytes = chunk.subarray(0, count);
    let start = 0;
    for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
      const part = bytes.subarray(start, end);
      const line = fragments.length ? Buffer.concat([...fragments, part]) : part;
      fragments = [];
      start = end + 1;
      cursor.offset = pos + start;
      if (line.length) yield line.toString('utf8');
    }
    if (start < count) fragments.push(Buffer.from(bytes.subarray(start)));
    pos += count;
  }
}

/** Share a snapshot between context capture and dispatch. Only publish complete JSONL rows. */
export class PiSessionIndex {
  private info?: PiSessionInfo;
  private stamp?: BigIntStats;
  private offset = 0;
  private prefix = Buffer.alloc(0);
  private tail = Buffer.alloc(0);
  private compacted = 0;
  private cached?: { id: string; recovery: number; evidence: PiBatchEvidence };

  constructor(private readonly path: string) {}

  read(): PiSessionInfo {
    const prev = this.stamp;
    const fd = openSync(this.path, 'r');
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.uid !== BigInt(process.getuid!())) throw new Error('Invalid Pi session owner or file');
      // Coarse filesystem timestamps can miss equal-size rewrites. Check the start
      // of the header even on cache hits, independently of history length.
      const prefix = Buffer.alloc(Math.min(512, Number(stat.size)));
      if (readSync(fd, prefix, 0, prefix.length, 0) !== prefix.length) throw new Error('Pi session truncated during read');
      const same = prev && prev.ino === stat.ino && prev.dev === stat.dev &&
        prefix.subarray(0, this.prefix.length).equals(this.prefix);
      if (same && prev.size === stat.size && prev.mtimeNs === stat.mtimeNs && prev.ctimeNs === stat.ctimeNs && this.info) {
        return this.info;
      }
      let start = 0;
      // Check the last committed bytes before trusting an append after an in-place rewrite.
      if (same && stat.size > prev.size && this.offset && this.tail.length) {
        const probe = Buffer.alloc(this.tail.length);
        if (readSync(fd, probe, 0, probe.length, this.offset - probe.length) === probe.length && probe.equals(this.tail)) {
          start = this.offset;
        }
      }
      const cursor = { offset: start };
      const lines = completeLines(fd, cursor, Number(stat.size));
      if (!start || !this.info) {
        const next = parseLines(this.path, lines, 200);
        if (this.info && (next.id !== this.info.id || next.cwd !== this.info.cwd)) throw new Error('Pi session binding changed');
        this.info = next;
        this.compacted = Math.max(0, next.entries.length - 200);
      } else {
        const entries = this.info.entries;
        const rows = Array.from(lines, (line, i) => parseEntry(line, entries.length + i + 2));
        for (const row of rows) entries.push(row);
      }
      this.offset = cursor.offset;
      this.tail = Buffer.alloc(Math.min(this.offset, 128));
      readSync(fd, this.tail, 0, this.tail.length, this.offset - this.tail.length);
      this.prefix = prefix;
      this.stamp = stat;
      this.cached = undefined;
      return this.info;
    } finally { closeSync(fd); }
  }

  discardThrough(line: number): void {
    const entries = this.info?.entries;
    if (!entries) return;
    while (this.compacted < entries.length && entries[this.compacted].line <= line) compactRow(entries[this.compacted++]);
  }

  evidence(id: string, recovery: number): PiBatchEvidence {
    const info = this.read();
    if (this.cached?.id !== id || this.cached.recovery !== recovery) {
      this.cached = { id, recovery, evidence: findPiBatchEvidence(info, id, recovery) };
    }
    return this.cached.evidence;
  }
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
