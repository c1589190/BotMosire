import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ImageQuery } from './control.js';
import { privateDirectory } from './local.js';
import type { QqTarget } from './onebot.js';
import { rankStickers } from './qq-sticker-match.js';
import { verifySticker } from './qq-image.js';
import { checkId, checkOperation, checkSequence, readLocalFile } from './qq-outbound.js';
import { configKeys, configObject } from './runtime-config.js';

export type StickerAction = 'qq-sticker-save' | 'qq-sticker-search' | 'qq-sticker-manage' | 'qq-sticker-send' | 'qq-sticker-view';
interface Fields {
  tags: string[]; description: string; examples: string[];
  scope: 'account' | 'conversation'; enabled: boolean; autoEnabled: boolean;
}
export interface StickerRequest extends Partial<Fields>, Partial<QqTarget>, Partial<ImageQuery> {
  operation?: string; action?: 'get' | 'update' | 'delete'; id?: number; stickerId?: number;
  path?: string; tag?: string; limit?: number;
}
const fields = ['tags', 'description', 'examples', 'scope', 'autoEnabled', 'enabled'];
const allowed = {
  'qq-sticker-save': [...fields, 'path', 'segment', 'node', 'forwardPath', 'imageSegment'],
  'qq-sticker-manage': ['id', 'action', ...fields], 'qq-sticker-search': ['id', 'tag', 'limit'],
  'qq-sticker-view': ['stickerId'], 'qq-sticker-send': ['id', 'tag', 'path', 'operation'],
};
export function stickerRequest(action: StickerAction, raw: unknown): StickerRequest {
  const value = configObject(raw);
  configKeys(value, ['account', 'kind', 'peer', 'sequence', ...allowed[action]]);
  const q = value as StickerRequest;
  if (q.sequence !== undefined) {
    checkSequence(q.sequence);
    if (q.kind !== undefined || q.peer !== undefined || q.account !== undefined) throw new Error('Choose sequence or conversation');
  } else {
    if (q.account !== undefined) checkId(q.account);
    if (q.kind !== 'private' && q.kind !== 'group') throw new Error('Provide a sequence or kind and peer');
    checkId(q.peer);
  }
  if (q.path !== undefined && (typeof q.path !== 'string' || !isAbsolute(q.path) || q.path.includes('\0'))) throw new Error('Invalid sticker path');
  if (q.id !== undefined || action === 'qq-sticker-manage') checkSequence(q.id);
  if (action === 'qq-sticker-view') checkSequence(q.stickerId);
  if (action === 'qq-sticker-send') {
    checkOperation(q.operation);
    if ([q.id, q.tag, q.path].filter(x => x !== undefined).length !== 1) throw new Error('Choose id, tag or path');
  }
  if (action === 'qq-sticker-save') {
    if (q.path ? q.sequence !== undefined || !q.scope || ['segment','node','imageSegment','forwardPath'].some(k => k in q)
      : q.sequence === undefined || q.segment === undefined) throw new Error('Choose an image ref or path with scope and conversation');
    if (!q.tags) throw new Error('Sticker tags required');
  }
  if (action === 'qq-sticker-manage' && (q.action !== 'get' && q.action !== 'update' && q.action !== 'delete' ||
      (q.action === 'update') !== fields.some(k => k in q))) throw new Error('Expected get, delete or update with fields');
  for (const list of [q.tags, q.examples]) {
    if (list !== undefined && (!Array.isArray(list) || list.length > 24 || list.some(s => typeof s !== 'string' || !s.trim() || s.length > 128))) {
      throw new Error('Invalid sticker tags or examples');
    }
  }
  if (q.tags?.length === 0 || (q.tag !== undefined && (typeof q.tag !== 'string' || !q.tag.trim() || q.tag.length > 128)) ||
      (q.description !== undefined && (typeof q.description !== 'string' || q.description.length > 512)) ||
      (q.scope !== undefined && q.scope !== 'conversation' && q.scope !== 'account') ||
      [q.enabled, q.autoEnabled].some(v => v !== undefined && typeof v !== 'boolean') ||
      (q.limit !== undefined && (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > 30))) throw new Error('Invalid sticker fields');
  return q;
}

export interface StickerFile { sha256: string; size: number; format: string; width: number; height: number }
export interface Sticker extends Fields, StickerFile { id: number; useCount: number; lastUsedAt: number | null }
export interface StickerImport { target: QqTarget; query: StickerRequest; file: StickerFile; temporary: string }
export const conversationKey = ({ account, kind, peer }: QqTarget) => `${account}:${kind}:${peer}`;
export function stickerPath(root: string, file: StickerFile) {
  return join(root, 'stickers', file.sha256.slice(0, 2), `${file.sha256}.${file.format}`);
}

export async function withStickerFile<T>(root: string, path: string,
    use: (file: StickerFile, temporary: string, bytes: Buffer) => Promise<T>): Promise<T> {
  const { bytes, ...info } = await readLocalFile(path).catch(() => { throw new Error('Unreadable sticker or invalid size (max 8 MiB)'); });
  const dir = join(root, 'stickers');
  privateDirectory(dir);
  const temporary = join(dir, `${randomUUID()}.tmp`);
  writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
  try {
    const image = await verifySticker(temporary, bytes);
    return await use({ ...info, ...image }, temporary, bytes);
  } finally { rmSync(temporary, { force: true }); }
}

function metadata(q: StickerRequest, previous?: Fields): Fields {
  const tags = q.tags ?? previous?.tags;
  if (!tags?.length) throw new Error('Sticker tags required');
  return { tags: [...new Set(tags.map(t => t.trim()))],
    examples: q.examples ?? previous?.examples ?? [], description: q.description ?? previous?.description ?? '',
    scope: q.scope ?? previous?.scope ?? 'conversation', enabled: q.enabled ?? previous?.enabled ?? true,
    autoEnabled: q.autoEnabled ?? previous?.autoEnabled ?? false };
}

export class StickerLibrary {
  constructor(private db: DatabaseSync, private root: string) {
    db.exec(`CREATE TABLE IF NOT EXISTS stickers (
      id INTEGER PRIMARY KEY AUTOINCREMENT, scope_key TEXT NOT NULL, digest TEXT NOT NULL,
      data TEXT NOT NULL, source TEXT, created INTEGER NOT NULL, uses INTEGER NOT NULL DEFAULT 0, last_used INTEGER,
      UNIQUE(scope_key, digest));
      CREATE INDEX IF NOT EXISTS sticker_files ON stickers(digest);
      CREATE TABLE IF NOT EXISTS sticker_gc (digest TEXT PRIMARY KEY, format TEXT NOT NULL)`);
    // Only collect files this database actually staged. Opening an empty or in-memory
    // database must never remove another instance's originals.
    if (!root) return;
    const dir = join(root, 'stickers');
    if (!existsSync(dir)) return;
    privateDirectory(dir);
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, name.name);
      if (!name.isFile() || !/^[a-f0-9-]{36}\.tmp$/.test(name.name)) continue;
      const stat = statSync(path, { throwIfNoEntry: false });
      if (stat && stat.mtimeMs < Date.now() - 3600000) rmSync(path, { force: true });
    }
    for (const row of db.prepare('SELECT digest,format FROM sticker_gc').all()) this.collect(String(row.digest), String(row.format));
  }

  private collect(hash: string, format: string) {
    if (!this.db.prepare('SELECT 1 FROM stickers WHERE digest=?').get(hash)) {
      const dir = join(this.root, 'stickers', hash.slice(0, 2));
      privateDirectory(dir);
      rmSync(join(dir, `${hash}.${format}`), { force: true });
    }
    this.db.prepare('DELETE FROM sticker_gc WHERE digest=?').run(hash);
  }

  private key(target: QqTarget, fields: Fields) {
    return fields.scope === 'account' ? target.account : conversationKey(target);
  }

  save({ target, query, file, temporary }: StickerImport) {
    const data = { ...metadata(query), ...file };
    const key = this.key(target, data);
    const old = this.db.prepare('SELECT id,data FROM stickers WHERE scope_key=? AND digest=?').get(key, file.sha256);
    if (old) {
      const previous = JSON.parse(String(old.data)) as Fields;
      Object.assign(data, previous, { tags: [...new Set([...previous.tags, ...data.tags])] });
      if (data.tags.length > 24) throw new Error('Too many sticker tags');
    }
    if (!this.root) throw new Error('Sticker storage requires an instance directory');
    privateDirectory(join(this.root, 'stickers', file.sha256.slice(0, 2)));
    this.db.prepare('INSERT OR IGNORE INTO sticker_gc VALUES(?,?)').run(file.sha256, file.format);
    renameSync(temporary, stickerPath(this.root, file));
    const { sequence, segment, node, imageSegment, forwardPath } = query;
    const source = sequence ? JSON.stringify({ sequence, segment, node, imageSegment, forwardPath }) : null;
    const row = this.db.prepare(`INSERT INTO stickers(scope_key,digest,data,source,created) VALUES(?,?,?,?,?)
      ON CONFLICT(scope_key,digest) DO UPDATE SET data=excluded.data RETURNING id`)
      .get(key, file.sha256, JSON.stringify(data), source, Date.now())!;
    this.db.prepare('DELETE FROM sticker_gc WHERE digest=?').run(file.sha256);
    return { id: Number(row.id), tags: data.tags, format: file.format, duplicate: !!old };
  }

  list(target: QqTarget, id?: number): Sticker[] {
    return this.db.prepare(`SELECT id,data,uses,last_used FROM stickers WHERE scope_key IN (?,?)
      AND (? IS NULL OR id=?) ORDER BY id DESC`).all(target.account, conversationKey(target), id ?? null, id ?? null)
      .map(row => ({ ...JSON.parse(String(row.data)), id: row.id, useCount: row.uses, lastUsedAt: row.last_used }));
  }

  search(target: QqTarget, query: StickerRequest) {
    const list = this.list(target, query.id);
    const ranked = query.tag ? rankStickers(list, query.tag).map(r => r.item) : list;
    const items = ranked.slice(0, query.limit ?? 10).map(({ id, tags, description, enabled, autoEnabled, scope }) =>
      ({ id, tags, description: Array.from(description).slice(0, 80).join(''), enabled, autoEnabled, scope }));
    return { items, total: ranked.length };
  }

  get(target: QqTarget, id: number, includeDisabled = false) {
    const item = this.list(target, id)[0];
    if (!item || (!item.enabled && !includeDisabled)) throw new Error('Sticker unavailable for this conversation');
    return item;
  }

  manage(target: QqTarget, query: StickerRequest) {
    const { id, useCount, lastUsedAt, ...item } = this.get(target, query.id!, true);
    if (query.action === 'delete') {
      this.db.prepare('INSERT OR IGNORE INTO sticker_gc VALUES(?,?)').run(item.sha256, item.format);
      this.db.prepare('DELETE FROM stickers WHERE id=?').run(id);
      this.collect(item.sha256, item.format);
      return { id, deleted: true };
    }
    if (query.action === 'update') {
      Object.assign(item, metadata(query, item));
      this.db.prepare('UPDATE stickers SET data=?,scope_key=? WHERE id=?').run(JSON.stringify(item), this.key(target, item), id);
    }
    return { id, ...item, useCount, lastUsedAt };
  }
}
