import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Outbound } from './inbox.js';
import type { QqTarget } from './onebot.js';
import { type Sticker, type StickerLibrary, conversationKey } from './qq-sticker.js';
import { ambiguous, choose, matchSticker } from './qq-sticker-match.js';
import { StickerEmbeddings } from './qq-sticker-embedding.js';
import { defaultStickers, effectiveAuto, stickerSettings, type StickerSettings } from './qq-sticker-settings.js';
import { configObject, readConfig, saveConfig, type ConfigRequest, type SavedConfig } from './runtime-config.js';

export interface StickerIntent {
  chat?: { sticker?: string | false; text: string };
  direct?: string;
  id?: number;
  parent?: string;
}
export interface StickerReceipt {
  trigger: 'auto' | 'explicit'; operation: string; status: 'MATCHING' | 'SKIPPED' | 'QUEUED' | Outbound['status'];
  id?: number; delayMs: number; reason?: string; messageId?: string;
}
export interface StickerWork { operation: string; parent: string; target: QqTarget; item: Sticker }
interface Job extends StickerReceipt { parent: string; target: QqTarget; query: string; digest?: string; due: number; created: number; revision: string }

export function intentKey(intent?: StickerIntent) {
  return intent?.direct ?? (intent?.chat?.sticker !== undefined ? JSON.stringify(intent.chat.sticker) : null);
}

export class StickerQueue {
  private config: SavedConfig<StickerSettings>;
  private vectors: StickerEmbeddings;
  constructor(private db: DatabaseSync, private library: StickerLibrary, private root: string) {
    this.vectors = new StickerEmbeddings(db);
    db.exec(`CREATE TABLE IF NOT EXISTS sticker_jobs (
      parent TEXT PRIMARY KEY REFERENCES qq_outbound(operation), child TEXT NOT NULL UNIQUE,
      conversation TEXT NOT NULL, batch TEXT, automatic INTEGER NOT NULL, created INTEGER NOT NULL,
      ready INTEGER, job TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS sticker_due ON sticker_jobs(ready) WHERE ready IS NOT NULL;
      CREATE INDEX IF NOT EXISTS sticker_history ON sticker_jobs(conversation,created);`);
    const saved = root ? readConfig<StickerSettings>(root, 'stickers') : undefined;
    this.config = saved ? { revision: saved.revision, settings: stickerSettings(configObject(saved.settings)) }
      : { revision: 'startup', settings: defaultStickers };
    this.recheck();
  }

  configure({ action, expectedRevision, patch }: ConfigRequest) {
    if (action !== 'get') {
      if (expectedRevision !== undefined && expectedRevision !== this.config.revision) throw new Error('Configuration revision changed; read the scope again');
      const next = { revision: randomUUID(), settings: patch ? stickerSettings(patch, this.config.settings) : defaultStickers };
      if (this.root) saveConfig(this.root, 'stickers', next);
      this.config = next;
      this.recheck();
    }
    return { scope: 'stickers', ...this.config, applying: false };
  }

  private recent(target: QqTarget) {
    const { avoidRecent } = effectiveAuto(this.config.settings, target);
    return this.db.prepare(`SELECT sticker_id FROM qq_outbound WHERE target=? AND status='SENT' AND sticker_id IS NOT NULL
      ORDER BY finished_at DESC, rowid DESC LIMIT ?`).all(JSON.stringify(target), avoidRecent).map(r => Number(r.sticker_id));
  }

  private candidates(target: QqTarget, automatic: boolean) {
    return this.library.list(target).filter(s => s.enabled && (!automatic || s.autoEnabled));
  }

  async select(target: QqTarget, tag: string) {
    const candidates = this.candidates(target, false);
    const recent = this.recent(target);
    const match = matchSticker(candidates, tag, recent) ?? await this.vectors.match(this.config.settings.embedding, candidates, tag, recent);
    if (!match) throw new Error('No matching sticker');
    return this.library.get(target, match.id);
  }

  // Called in the same transaction as the first confirmed text receipt. No network or filesystem work here.
  plan(record: Outbound, chat: NonNullable<StickerIntent['chat']>, random = Math.random) {
    const { sticker, text } = chat;
    if (sticker === false) return;
    const { target, operation: parent } = record;
    const { settings, revision } = this.config;
    const auto = effectiveAuto(settings, target);
    const automatic = sticker === undefined;
    if (automatic && (!auto.enabled || random() >= auto.probability)) return;
    const conversation = conversationKey(target);
    const created = record.finishedAt!;
    const batch = this.db.prepare('SELECT id FROM batches WHERE finished_at IS NULL LIMIT 1').get()?.id ?? null;
    if (automatic) {
      const usage = this.db.prepare(`SELECT COUNT(*) FILTER (WHERE created>?) AS hourly, MAX(created) AS last,
        MAX(batch=?) AS same_batch FROM sticker_jobs WHERE automatic=1 AND conversation=? AND (created>? OR batch=?)`)
        .get(created - 3600000, batch, conversation, created - 86400000, batch)!;
      if (usage.same_batch || Number(usage.hourly) >= auto.maxPerHour ||
          (usage.last !== null && created - Number(usage.last) < auto.cooldownSeconds * 1000)) return;
    }
    const { minMs, maxMs } = settings.delay;
    const delayMs = minMs + Math.floor(random() * (1 + maxMs - minMs));
    const query = sticker ?? text;
    const candidates = this.candidates(target, automatic);
    const recent = this.recent(target);
    const randomMode = automatic && auto.mode === 'random';
    const unsafe = automatic && !randomMode && ambiguous(query);
    const item = unsafe ? undefined : randomMode ? choose(candidates, recent, random) : matchSticker(candidates, query, recent, random);
    const semantic = !unsafe && (!automatic || auto.mode === 'semantic') && settings.embedding && candidates.length;
    const due = created + delayMs;
    const job: Job = { parent, target, created, due, delayMs, revision, trigger: automatic ? 'auto' : 'explicit',
      operation: 'sticker-' + randomUUID(), query: !item && semantic ? query.slice(0, 256) : '',
      ...(item ? { status: 'QUEUED', id: item.id, digest: item.sha256 } : semantic ? { status: 'MATCHING' } :
        { status: 'SKIPPED', reason: 'NO_MATCH' }) };
    this.db.prepare('INSERT INTO sticker_jobs(parent,child,conversation,batch,automatic,created,ready,job) VALUES(?,?,?,?,?,?,?,?)')
      .run(parent, job.operation, conversation, batch, Number(automatic && job.status !== 'SKIPPED'), created,
        job.status === 'SKIPPED' ? null : item ? due : created, JSON.stringify(job));
  }

  receipt(operation: string, child = false): StickerReceipt | undefined {
    const row = this.db.prepare(`SELECT j.job,o.status,o.message_id FROM sticker_jobs j LEFT JOIN qq_outbound o ON o.operation=j.child
      WHERE j.${child ? 'child' : 'parent'}=?`).get(operation);
    if (!row) return;
    const { trigger, operation: id, status, delayMs, id: sticker, reason } = JSON.parse(String(row.job)) as Job;
    return { trigger, operation: id, status: (row.status ?? status) as StickerReceipt['status'], delayMs,
      ...(sticker ? { id: sticker } : {}), ...(reason ? { reason } : {}), ...(row.message_id ? { messageId: String(row.message_id) } : {}) };
  }

  nextTime() {
    return this.db.prepare('SELECT ready FROM sticker_jobs WHERE ready IS NOT NULL ORDER BY ready LIMIT 1').get()?.ready as number | undefined;
  }

  skip(operation: string, reason: string) {
    this.db.prepare(`UPDATE sticker_jobs SET ready=NULL, automatic=0, job=json_set(job,'$.status','SKIPPED','$.reason',?,'$.query','')
      WHERE child=? AND ready IS NOT NULL`).run(reason, operation);
  }

  private valid(job: Job) {
    const auto = job.trigger === 'auto';
    let reason: string | undefined;
    if (Date.now() - job.created >= 30000) reason = 'EXPIRED';
    else if (auto && !effectiveAuto(this.config.settings, job.target).enabled) reason = 'AUTO_DISABLED';
    else if (this.db.prepare(`SELECT 1 FROM qq_outbound o JOIN messages m ON o.message_sequence=m.sequence
        WHERE o.operation=? AND json_extract(m.qq,'$.recalled')=1`).get(job.parent)) reason = 'PARENT_RECALLED';
    else if (job.id) {
      const item = this.library.list(job.target, job.id)[0];
      if (!item?.enabled || item.sha256 !== job.digest || (auto && !item.autoEnabled)) reason = 'STICKER_DISABLED';
    }
    if (reason) this.skip(job.operation, reason);
    return !reason;
  }

  recheck() {
    for (const row of this.db.prepare('SELECT job FROM sticker_jobs WHERE ready IS NOT NULL').all()) this.valid(JSON.parse(String(row.job)));
  }

  async next(): Promise<StickerWork | undefined> {
    const row = this.db.prepare('SELECT job FROM sticker_jobs WHERE ready<=? ORDER BY ready LIMIT 1').get(Date.now());
    if (!row) return;
    const job = JSON.parse(String(row.job)) as Job;
    if (!this.valid(job)) return;
    const { target, parent, operation } = job;
    if (job.status === 'MATCHING') {
      if (job.revision !== this.config.revision) { this.skip(operation, 'POLICY_CHANGED'); return; }
      const candidates = this.candidates(target, job.trigger === 'auto');
      const item = await this.vectors.match(this.config.settings.embedding, candidates, job.query, this.recent(target));
      if (!item || job.revision !== this.config.revision) { this.skip(operation, 'NO_MATCH'); return; }
      Object.assign(job, { id: item.id, digest: item.sha256, status: 'QUEUED', query: '' });
      if (this.valid(job)) this.db.prepare('UPDATE sticker_jobs SET ready=?,job=? WHERE child=? AND ready IS NOT NULL')
        .run(job.due, JSON.stringify(job), operation);
      return;
    }
    return { target, parent, operation, item: this.library.get(target, job.id!) };
  }

  // Reserve only at the durable begin-send boundary; until then a crash can safely resume the job.
  claim(operation: string, parent: string, target: QqTarget, id: number) {
    const row = this.db.prepare('SELECT job FROM sticker_jobs WHERE child=? AND parent=? AND ready<=?').get(operation, parent, Date.now());
    if (!row) return false;
    const job = JSON.parse(String(row.job)) as Job;
    if (job.status !== 'QUEUED' || id !== job.id || conversationKey(target) !== conversationKey(job.target) || !this.valid(job)) return false;
    this.db.prepare('UPDATE sticker_jobs SET ready=NULL WHERE child=?').run(operation);
    return true;
  }
}
