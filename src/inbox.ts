import type { QqSignal } from './qq-events.js';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import { StickerLibrary } from './qq-sticker.js';
import { StickerQueue, intentKey, type StickerIntent, type StickerReceipt } from './qq-sticker-queue.js';
import { debugSource, findDebug, listDebug, type DebugRequest } from './debug.js';
import { readPanel, confirmPanel, confirmScope, confirmSequences, type PanelRequest, type InboxSelection, type ScopeSelection } from './inbox-panel.js';
import { defaultLowPriorityMs, lowDueAt, queuedLow, recordLowTurn } from './inbox-schedule.js';
import { quoteFields, readContext, readHistory, readQuote, readQqMessage, renderBoard, searchBoard, type BoardQuery, type HistoryQuery, type RecordView } from './message-board.js';
import { renderRows } from './inbox-qq-format.js';
import type { WireSegment } from './qq-outbound.js';
import type { QqMessage, QqTarget, SendResult } from './onebot.js';

export interface SourceEvent {
  source: string;
  id: string;
  text: string;
  sequence?: number;
  qq?: QqMessage;
  wake?: boolean;
  readyAt?: number;
  direction?: 'outbound';
  historical?: boolean;
  signal?: QqSignal;
  priority?: 'low';
  autoInjection?: string;
  attention?: 'direct' | 'ambient';
  receivedAt?: number;
  quotedSequence?: number;
  quotePreview?: string;
}

export interface Outbound {
  operation: string;
  target: QqTarget;
  text: string;
  status: 'PENDING' | SendResult['status'];
  messageId: string | null;
  parts?: WireSegment[];
  recallOf?: number;
  retcode?: number;
  forwardId?: string;
  diagnostic?: SendResult['diagnostic'];
  attemptedAt?: number;
  finishedAt?: number;
  sticker?: StickerReceipt;
}

export interface Batch {
  id: string;
  sessionId: string;
  messages: SourceEvent[];
  acceptedAt: string | null;
  recovery?: number;
  recoveryOwner?: string;
  debug?: { requestId: string; expiresAt: number };
  low?: { count: number; through: number; mentions: number; totalConversations: number; conversations: (SourceEvent & { count: number })[] };
}

export interface SessionBinding {
  host: 'mock' | 'dsh' | 'pi';
  nativeId?: string;
  path?: string;
}

const readyJoin = 'FROM messages m LEFT JOIN debug_requests d ON d.sequence = m.sequence';
const readyWhere = `m.batch_id IS NULL AND m.handled_at IS NULL AND m.notify = 1 AND m.priority = 'immediate'
  AND m.ready_at <= ? AND (m.source <> 'debug' OR (d.request_id IS NOT NULL AND d.expires_at > ? AND d.answer IS NULL))`;
const readyAtExpression = `CASE WHEN m.ready_at > 0 THEN m.ready_at WHEN m.received_at > 0 THEN m.received_at ELSE NULL END`;

export type BatchKind = 'qq' | 'debug' | 'system';

function batchKindFrom(sources: readonly string[]): BatchKind {
  if (sources.some(source => source === debugSource)) return 'debug';
  if (sources.some(source => source.startsWith('onebot:'))) return 'qq';
  return 'system';
}

function bindingFor(sessionId: string, binding?: SessionBinding): Required<Pick<SessionBinding, 'host'>> & SessionBinding {
  if (binding) return { ...binding, nativeId: binding.nativeId ?? (binding.host === 'pi' ? sessionId.replace(/^pi:/, '') : sessionId) };
  if (sessionId.startsWith('pi:')) return { host: 'pi', nativeId: sessionId.slice(3) };
  if (sessionId === 'mock-session') return { host: 'mock', nativeId: sessionId };
  return { host: 'dsh', nativeId: sessionId };
}

// One half-life separates the full and half-strength promotion windows.
export function replyAttentionBonus(elapsedMs: number): number {
  return 800 * 2 ** (-elapsedMs / 90_000);
}

export class Inbox {
  private readonly db: DatabaseSync;
  readonly stickers: StickerLibrary;
  readonly stickerQueue: StickerQueue;
  private readonly binding: ReturnType<typeof bindingFor>;

  constructor(path: string, sessionId = 'mock-session', public lowIntervalMs: number | null = defaultLowPriorityMs,
    binding?: SessionBinding) {
    this.binding = bindingFor(sessionId, binding);
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS binding (
        slot INTEGER PRIMARY KEY CHECK (slot = 1),
        session_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS batches (
        id TEXT PRIMARY KEY NOT NULL,
        binding INTEGER NOT NULL REFERENCES binding(slot),
        accepted_at TEXT,
        finished_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_batch ON batches(binding) WHERE finished_at IS NULL;
      CREATE TABLE IF NOT EXISTS inbox_schedule (
        slot INTEGER PRIMARY KEY CHECK (slot = 1),
        last_low_at INTEGER NOT NULL DEFAULT 0
      );
      INSERT OR IGNORE INTO inbox_schedule (slot) VALUES (1);
      CREATE TABLE IF NOT EXISTS messages (
        sequence INTEGER PRIMARY KEY,
        source TEXT NOT NULL,
        event_id TEXT NOT NULL,
        body TEXT NOT NULL,
        batch_id TEXT REFERENCES batches(id),
        UNIQUE (source, event_id)
      );
      CREATE INDEX IF NOT EXISTS messages_by_batch ON messages(batch_id, sequence);
      CREATE TABLE IF NOT EXISTS inbox_revisions (
        revision TEXT PRIMARY KEY NOT NULL,
        sequences TEXT UNIQUE NOT NULL,
        acknowledged_at TEXT
      );
      CREATE TABLE IF NOT EXISTS inbox_ack_receipts (
        revision TEXT NOT NULL REFERENCES inbox_revisions(revision),
        sequences TEXT NOT NULL,
        acknowledged_at TEXT NOT NULL,
        PRIMARY KEY (revision, sequences)
      );
      CREATE TABLE IF NOT EXISTS debug_requests (
        request_id TEXT PRIMARY KEY NOT NULL,
        sequence INTEGER NOT NULL UNIQUE REFERENCES messages(sequence),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        answered_at INTEGER,
        answer TEXT
      );
      CREATE TABLE IF NOT EXISTS qq_signals (
        sequence INTEGER PRIMARY KEY REFERENCES messages(sequence),
        account TEXT NOT NULL,
        kind TEXT NOT NULL,
        signal TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS qq_outbound (
        operation TEXT PRIMARY KEY NOT NULL,
        target TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL,
        message_id TEXT
      );
    `);
    this.db.prepare('INSERT OR IGNORE INTO binding (slot, session_id) VALUES (1, ?)').run(sessionId);
    const bindingColumns = this.db.prepare('PRAGMA table_info(binding)').all();
    for (const [name, type] of [['host', 'TEXT'], ['native_id', 'TEXT'], ['session_path', 'TEXT']]) {
      if (!bindingColumns.some(column => column.name === name)) this.db.exec(`ALTER TABLE binding ADD COLUMN ${name} ${type}`);
    }
    const stored = this.db.prepare('SELECT session_id, host, native_id, session_path FROM binding WHERE slot = 1').get();
    if (stored?.session_id !== sessionId) {
      this.db.close();
      throw new Error('Runtime directory is bound to another session');
    }
    if (stored.host === null || stored.host === undefined) {
      // Existing DSH and mock data directories predate host metadata.
      this.db.prepare('UPDATE binding SET host = ?, native_id = ?, session_path = ? WHERE slot = 1')
        .run(this.binding.host, this.binding.nativeId ?? null, this.binding.path ?? null);
    } else {
      if (stored.host !== this.binding.host) {
        this.db.close();
        throw new Error('Runtime directory is bound to another host');
      }
      if (typeof stored.native_id === 'string' && this.binding.nativeId && stored.native_id !== this.binding.nativeId) {
        this.db.close();
        throw new Error('Runtime directory is bound to another session ID');
      }
      if (typeof stored.session_path === 'string' && this.binding.path && stored.session_path !== this.binding.path) {
        this.db.close();
        throw new Error('Runtime directory is bound to another session file');
      }
      if (stored.session_path === null || stored.session_path === undefined) {
        this.db.prepare('UPDATE binding SET native_id = ?, session_path = ? WHERE slot = 1')
          .run(stored.native_id ?? this.binding.nativeId ?? null, this.binding.path ?? null);
      }
    }
    const batchColumns = this.db.prepare('PRAGMA table_info(batches)').all();
    if (!batchColumns.some(column => column.name === 'outcome')) {
      this.db.exec('ALTER TABLE batches ADD COLUMN outcome TEXT');
    }
    if (!batchColumns.some(column => column.name === 'model_review')) {
      this.db.exec('ALTER TABLE batches ADD COLUMN model_review TEXT');
    }
    if (!batchColumns.some(column => column.name === 'model_recovery')) {
      this.db.exec('ALTER TABLE batches ADD COLUMN model_recovery INTEGER NOT NULL DEFAULT 0');
    }
    if (!batchColumns.some(column => column.name === 'model_recovery_owner')) {
      this.db.exec('ALTER TABLE batches ADD COLUMN model_recovery_owner TEXT');
    }
    if (!batchColumns.some(column => column.name === 'priority')) {
      this.db.exec("ALTER TABLE batches ADD COLUMN priority TEXT NOT NULL DEFAULT 'immediate'");
    }
    const columns = this.db.prepare('PRAGMA table_info(messages)').all();
    for (const [name, type] of [['qq', 'TEXT'], ['notify', 'INTEGER NOT NULL DEFAULT 1'], ['ready_at', 'INTEGER NOT NULL DEFAULT 0'],
      ['direction', "TEXT NOT NULL DEFAULT 'inbound'"], ['handled_at', 'TEXT'], ['handled_revision', 'TEXT'],
      ['priority', "TEXT NOT NULL DEFAULT 'immediate'"], ['received_at', 'INTEGER NOT NULL DEFAULT 0'], ['attention', 'TEXT']]) {
      if (!columns.some(column => column.name === name)) this.db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${type}`);
    }
    if (!this.db.prepare('PRAGMA table_info(qq_outbound)').all().some(column => column.name === 'message_sequence')) {
      this.db.exec('ALTER TABLE qq_outbound ADD COLUMN message_sequence INTEGER REFERENCES messages(sequence)');
    }
    const outboundColumns = this.db.prepare('PRAGMA table_info(qq_outbound)').all();
    for (const [column, type] of [['parts', 'TEXT'], ['recall_of', 'INTEGER'], ['retcode', 'INTEGER'], ['forward_id', 'TEXT'],
      ['diagnostic', 'TEXT'], ['attempted_at', 'INTEGER'], ['finished_at', 'INTEGER'], ['attention_sender', 'TEXT'],
      ['sticker_intent', 'TEXT'], ['sticker_id', 'INTEGER'], ['sticker_parent', 'TEXT']]) {
      if (!outboundColumns.some(row => row.name === column)) this.db.exec(`ALTER TABLE qq_outbound ADD COLUMN ${column} ${type}`);
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS messages_by_qq_conversation ON messages (
      json_extract(qq, '$.account'), json_extract(qq, '$.kind'), json_extract(qq, '$.peer'), sequence
    ) WHERE qq IS NOT NULL`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS queued_messages_by_priority ON messages (priority, ready_at, sequence)
      WHERE batch_id IS NULL AND handled_at IS NULL AND notify = 1`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS sent_by_target_time ON qq_outbound (target, finished_at DESC)
      WHERE status = 'SENT' AND recall_of IS NULL`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS queued_low_by_receipt ON messages (received_at) WHERE ${queuedLow}`);
    this.db.prepare(`UPDATE qq_outbound SET status = 'UNKNOWN',
      diagnostic = CASE WHEN attempted_at IS NULL THEN NULL ELSE ? END,
      finished_at = CASE WHEN attempted_at IS NULL THEN NULL ELSE ? END WHERE status = 'PENDING'`)
      .run(JSON.stringify({ stage: 'runtime', code: 'QQ_RECEIPT_INTERRUPTED' } satisfies SendResult['diagnostic']), Date.now());
    const storage = path === ':memory:' ? '' : dirname(path);
    this.stickers = new StickerLibrary(this.db, storage);
    this.stickerQueue = new StickerQueue(this.db, this.stickers, storage);
    const unindexed = this.db.prepare("SELECT operation FROM qq_outbound WHERE status = 'SENT' AND message_id IS NOT NULL AND message_sequence IS NULL ORDER BY rowid");
    for (const row of unindexed.all()) this.indexSent(this.outbound(String(row.operation)));
  }

  ingest(event: SourceEvent): { sequence: number; duplicate: boolean } {
    if (!event.signal) return this.storeEvent(event);
    const signal = event.signal;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const receipt = this.storeEvent(event);
      if (!receipt.duplicate) {
        this.db.prepare('INSERT INTO qq_signals VALUES (?, ?, ?, ?)').run(receipt.sequence, signal.account, signal.kind, JSON.stringify(signal));
        if (signal.messageId && (signal.type === 'group_recall' || signal.type === 'friend_recall')) {
          const kind = signal.type === 'group_recall' ? 'group' : 'private';
          const peer = kind === 'group' ? signal.group : signal.user;
          if (peer) this.db.prepare(`UPDATE messages SET qq = json_set(qq, '$.recalled', json('true'))
            WHERE source = ? AND event_id = ? AND qq IS NOT NULL`)
            .run('onebot:' + signal.account, [kind, peer, signal.messageId].join(':'));
        }
      }
      this.db.exec('COMMIT');
      return receipt;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private storeEvent(event: SourceEvent): { sequence: number; duplicate: boolean } {
    const now = Date.now();
    let wake = event.wake ?? true;
    let attention: 'direct' | 'ambient' | null = null;
    if (!event.historical && !wake && event.qq) {
      const { account, kind, peer, replyId } = event.qq;
      const target = JSON.stringify({ account, kind, peer });
      if (replyId) {
        wake = !!this.db.prepare(`SELECT 1 FROM qq_outbound WHERE status = 'SENT' AND target = ? AND message_id = ? LIMIT 1`)
          .get(target, replyId);
      }
      if (!wake && kind === 'group' && event.priority === 'low' && event.direction !== 'outbound' &&
          !replyId && !event.qq.segments.some(part => part.type === 'at')) {
        const last = this.db.prepare(`SELECT finished_at, attention_sender FROM qq_outbound
          WHERE target = ? AND status = 'SENT' AND recall_of IS NULL AND sticker_parent IS NULL AND finished_at <= ?
          ORDER BY finished_at DESC, rowid DESC LIMIT 1`).get(target, now);
        if (typeof last?.finished_at === 'number') {
          const direct = last.attention_sender === event.qq.sender;
          wake = 300 + replyAttentionBonus(now - last.finished_at) * (direct ? 1 : 0.5) >= 500;
          if (wake) attention = direct ? 'direct' : 'ambient';
        }
      }
    }
    const low = !event.historical && !wake && event.priority === 'low';
    const inserted = this.db.prepare(`
      INSERT INTO messages (source, event_id, body, qq, notify, ready_at, direction, priority, received_at, attention) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (source, event_id) DO NOTHING RETURNING sequence
    `).get(event.source, event.id, event.text, event.qq ? JSON.stringify(event.qq) : null, Number(!event.historical && (wake || low)), event.readyAt ?? 0,
      event.direction ?? 'inbound', low ? 'low' : 'immediate', now, attention);
    if (inserted) return { sequence: Number(inserted.sequence), duplicate: false };

    const existing = this.db.prepare('SELECT sequence FROM messages WHERE source = ? AND event_id = ?')
      .get(event.source, event.id);
    if (!existing) throw new Error('Missing event after deduplication');
    return { sequence: Number(existing.sequence), duplicate: true };
  }

  askDebug(requestId: string, question: string, timeoutSeconds: number): DebugRequest {
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let request = findDebug(this.db, requestId, now);
      const timeout = timeoutSeconds * 1000;
      if (request) {
        if (request.question !== question || request.expiresAt - request.createdAt !== timeout) {
          throw new Error('Debug request ID is already used with different parameters');
        }
      } else {
        const message = this.ingest({ source: debugSource, id: requestId, text: question });
        this.db.prepare(`INSERT INTO debug_requests (request_id, sequence, created_at, expires_at) VALUES (?, ?, ?, ?)`)
          .run(requestId, message.sequence, now, now + timeout);
        request = this.debugRequest(requestId, now);
      }
      this.db.exec('COMMIT');
      return request;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  replyDebug(requestId: string, text: string): Pick<DebugRequest, 'requestId' | 'status' | 'answeredAt'> {
    const now = Date.now();
    this.db.prepare(`UPDATE debug_requests SET answer = ?, answered_at = ?
      WHERE request_id = ? AND answer IS NULL AND expires_at > ?`).run(text, now, requestId, now);
    const request = this.debugRequest(requestId, now);
    if (request.status === 'EXPIRED') throw new Error('Debug request has expired');
    if (request.answer !== text) throw new Error('Debug request already has an answer');
    return { requestId, status: request.status, answeredAt: request.answeredAt };
  }

  debugHistory(limit: number) {
    return listDebug(this.db, limit).map(({ requestId, status, createdAt, question, answer }) => ({
      requestId, status, createdAt, questionPreview: question.slice(0, 160), answerPreview: answer?.slice(0, 400) ?? null,
    }));
  }

  private debugRequest(requestId: string, now: number): DebugRequest {
    const request = findDebug(this.db, requestId, now);
    if (!request) throw new Error(`Unknown debug request: ${requestId}`);
    return request;
  }

  offer(allowLow = true): Batch | null {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const active = this.activeBatch();
      if (active) {
        this.db.exec('COMMIT');
        return active;
      }
      const id = randomUUID();
      const now = Date.now();
      const question = this.db.prepare(`SELECT m.sequence ${readyJoin} WHERE ${readyWhere} AND m.source = ?
        ORDER BY m.sequence LIMIT 1`).get(now, now, debugSource);
      const ordinary = `SELECT m.sequence ${readyJoin} WHERE ${readyWhere} AND m.source <> ?
        ORDER BY m.sequence LIMIT 20`;
      if (question || this.db.prepare(ordinary).get(now, now, debugSource)) {
        this.db.prepare('INSERT INTO batches (id, binding) VALUES (?, 1)').run(id);
        if (question) this.db.prepare('UPDATE messages SET batch_id = ? WHERE sequence = ?').run(id, question.sequence);
        else this.db.prepare(`UPDATE messages SET batch_id = ? WHERE sequence IN (SELECT m.sequence ${readyJoin}
          WHERE ${readyWhere} AND m.source <> ? ORDER BY m.sequence LIMIT 20)`).run(id, now, now, debugSource);
      } else if (allowLow && (lowDueAt(this.db, this.lowIntervalMs) ?? Infinity) <= now) {
        this.db.prepare("INSERT INTO batches (id, binding, priority) VALUES (?, 1, 'low')").run(id);
        this.db.prepare(`UPDATE messages SET batch_id = ? WHERE ${queuedLow} AND ready_at <= ?`).run(id, now);
        recordLowTurn(this.db, now);
      }
      const batch = this.activeBatch();
      this.db.exec('COMMIT');
      return batch;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  accept(id: string): number | null {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT accepted_at, priority FROM batches WHERE id = ?').get(id);
      if (!row) throw new Error('Unknown batch');
      let queued: number | null = null;
      if (row.accepted_at === null) {
        const now = Date.now();
        this.db.prepare('UPDATE batches SET accepted_at = ? WHERE id = ?').run(new Date(now).toISOString(), id);
        if (row.priority === 'low') recordLowTurn(this.db, now);
        const first = this.db.prepare('SELECT MIN(received_at) AS first FROM messages WHERE batch_id = ?').get(id)?.first;
        if (typeof first === 'number' && first > 0) queued = now - first;
      }
      this.db.exec('COMMIT');
      return queued;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  finish(id: string, outcome = 'completed'): number | null {
    const previous = this.db.prepare('SELECT accepted_at, finished_at FROM batches WHERE id = ?').get(id);
    const now = Date.now();
    const row = this.db.prepare(`
      UPDATE batches SET outcome = CASE WHEN finished_at IS NULL THEN ? ELSE outcome END,
        finished_at = COALESCE(finished_at, ?) WHERE id = ? AND accepted_at IS NOT NULL
    `).run(outcome, new Date(now).toISOString(), id);
    if (!row.changes) throw new Error('Batch has not been accepted');
    return previous?.finished_at === null && typeof previous.accepted_at === 'string' ? now - Date.parse(previous.accepted_at) : null;
  }

  reviewModelBatch(value: { id: string; turn?: number; endSeq?: number; reason: string;
    tools?: { sequence: number; operation?: string }[] }): void {
    const { id, ...evidence } = value;
    this.db.prepare(`UPDATE batches SET model_review = ?, outcome = 'model-review', finished_at = ?
      WHERE id = ? AND finished_at IS NULL`).run(JSON.stringify(evidence), new Date().toISOString(), id);
  }

  prepareModelRecovery(id: string, incident: string): boolean {
    const changed = this.db.prepare(`UPDATE batches SET model_recovery = 1, model_recovery_owner = ? WHERE id = ?
      AND accepted_at IS NOT NULL AND finished_at IS NULL AND model_recovery = 0`).run(incident, id);
    if (changed.changes) return true;
    const row = this.db.prepare('SELECT model_recovery_owner FROM batches WHERE id = ? AND finished_at IS NULL').get(id);
    return row?.model_recovery_owner === incident;
  }

  skipExpiredDebug(id: string): void {
    const result = this.db.prepare(`UPDATE batches SET outcome = 'expired', finished_at = COALESCE(finished_at, ?)
      WHERE id = ? AND accepted_at IS NULL AND EXISTS (
        SELECT 1 FROM messages m JOIN debug_requests d ON d.sequence = m.sequence
        WHERE m.batch_id = batches.id AND d.expires_at <= ? AND d.answer IS NULL
      )`).run(new Date().toISOString(), id, Date.now());
    if (!result.changes) throw new Error('Batch does not contain an unaccepted expired debug request');
  }

  activeBatch(): Batch | null {
    const row = this.db.prepare(`
      SELECT b.id, s.session_id, b.accepted_at, b.priority, b.model_recovery, b.model_recovery_owner FROM batches b JOIN binding s ON s.slot = b.binding
      WHERE b.finished_at IS NULL
    `).get();
    if (!row) return null;
    const id = String(row.id);
    const sessionId = String(row.session_id);
    const acceptedAt = row.accepted_at === null ? null : String(row.accepted_at);
    const recovery = row.model_recovery === 1 ? 1 : undefined;
    const recoveryOwner = typeof row.model_recovery_owner === 'string' ? row.model_recovery_owner : undefined;
    if (row.priority === 'low') return { id, sessionId, acceptedAt, recovery, recoveryOwner, messages: [], low: this.lowDigest(id) };
    const messages = this.db.prepare(`
      SELECT sequence, source, event_id AS id, body AS text, qq, attention, received_at FROM messages WHERE batch_id = ? ORDER BY sequence
    `).all(id).map(row => this.message(row));
    const debug = messages[0]?.source === debugSource && this.db.prepare(`SELECT request_id, expires_at
      FROM debug_requests WHERE request_id = ?`).get(messages[0].id);
    return {
      id, sessionId, acceptedAt, recovery, recoveryOwner,
      messages,
      debug: debug ? { requestId: String(debug.request_id), expiresAt: Number(debug.expires_at) } : undefined,
    };
  }

  private lowDigest(id: string): NonNullable<Batch['low']> {
    const rows = this.db.prepare(`WITH groups AS (
      SELECT source, json_extract(qq, '$.kind') AS kind, json_extract(qq, '$.peer') AS peer,
        COUNT(*) AS count, MAX(sequence) AS last_sequence,
        COUNT(*) OVER () AS conversations, SUM(COUNT(*)) OVER () AS total,
        SUM(COUNT(*) FILTER (WHERE json_extract(qq, '$.mentioned') = 1)) OVER () AS mentions
      FROM messages WHERE batch_id = ? GROUP BY source, kind, peer ORDER BY last_sequence DESC LIMIT 12
    ) SELECT g.*, m.sequence, m.event_id AS id, m.body AS text, m.qq, m.received_at
      FROM groups g JOIN messages m ON m.sequence = g.last_sequence ORDER BY g.last_sequence DESC`).all(id);
    return { count: Number(rows[0]?.total ?? 0), through: Number(rows[0]?.sequence ?? 0),
      mentions: Number(rows[0]?.mentions ?? 0), totalConversations: Number(rows[0]?.conversations ?? 0),
      conversations: rows.map(row => ({ ...this.message(row), count: Number(row.count) })) };
  }

  status() {
    const now = Date.now();
    const row = this.db.prepare(`
      SELECT (SELECT COUNT(*) FROM messages) AS messages,
        (SELECT COUNT(*) FROM messages WHERE batch_id IS NULL AND handled_at IS NULL AND notify = 1 AND source <> ?) +
        (SELECT COUNT(*) FROM debug_requests d JOIN messages m ON m.sequence = d.sequence
          WHERE m.batch_id IS NULL AND d.expires_at > ? AND d.answer IS NULL) AS queued,
        (SELECT COUNT(*) FROM messages WHERE ${queuedLow}) AS lowQueued
    `).get(debugSource, now);
    const ready = this.db.prepare(`SELECT COUNT(*) AS count, MIN(${readyAtExpression}) AS oldestReadyAt
      ${readyJoin} WHERE ${readyWhere}`).get(now, now);
    const immediateReadyCount = Number(ready?.count ?? 0);
    const oldestReadyAt = typeof ready?.oldestReadyAt === 'number' ? ready.oldestReadyAt : null;
    const oldestReadyAgeMs = oldestReadyAt === null ? null : Math.max(0, now - oldestReadyAt);
    const activeRow = this.db.prepare(`SELECT b.id, s.session_id AS sessionId, b.accepted_at AS acceptedAt,
      b.priority, (SELECT COUNT(*) FROM messages WHERE batch_id = b.id) AS count
      FROM batches b JOIN binding s ON s.slot = b.binding WHERE b.finished_at IS NULL`).get();
    let active: null | Record<string, unknown> = null;
    if (activeRow) {
      const id = String(activeRow.id);
      const stats = this.batchStats(id);
      active = {
        id, sessionId: String(activeRow.sessionId), acceptedAt: activeRow.acceptedAt,
        count: Number(activeRow.count), priority: String(activeRow.priority ?? 'immediate'),
        kind: stats.kind, oldestReceivedAt: stats.oldestReceivedAt, oldestReadyAt: stats.oldestReadyAt,
        queuedMs: stats.queuedMs,
        waitingMs: stats.acceptedAt === null && stats.oldestReceivedAt !== null ? Math.max(0, now - stats.oldestReceivedAt) : null,
      };
    }
    const nextLowAt = lowDueAt(this.db, this.lowIntervalMs);
    const immediateReady = immediateReadyCount > 0;
    const binding = this.db.prepare('SELECT session_id, host, native_id, session_path FROM binding WHERE slot = 1').get();
    return {
      messages: Number(row?.messages),
      queued: Number(row?.queued),
      lowQueued: Number(row?.lowQueued ?? 0),
      binding: binding ? { key: String(binding.session_id), host: String(binding.host ?? this.binding.host),
        nativeId: typeof binding.native_id === 'string' ? binding.native_id : this.binding.nativeId ?? null,
        path: typeof binding.session_path === 'string' ? binding.session_path : null } : null,
      completed: Number(this.db.prepare('SELECT COUNT(*) AS count FROM batches WHERE finished_at IS NOT NULL').get()?.count),
      lastFinished: this.db.prepare(`SELECT id, outcome FROM batches WHERE finished_at IS NOT NULL
        ORDER BY rowid DESC LIMIT 1`).get() ?? null,
      modelReview: this.db.prepare(`SELECT id, finished_at AS finishedAt,
        model_review AS evidence, (SELECT COUNT(*) FROM messages m WHERE m.batch_id = b.id AND m.handled_at IS NULL) AS outstanding
        FROM batches b WHERE b.outcome = 'model-review' ORDER BY b.rowid DESC LIMIT 20`).all()
        .map(row => ({ ...row, evidence: JSON.parse(String(row.evidence)) })),
      immediateReady, immediateReadyCount, oldestReadyAt, oldestReadyAgeMs,
      nextLowAt, lowPriorityIntervalMs: this.lowIntervalMs, nextStickerAt: this.stickerQueue.nextTime(),
      active,
    };
  }

  batchStats(id: string) {
    const row = this.db.prepare('SELECT id, accepted_at, finished_at, priority, outcome FROM batches WHERE id = ?').get(id);
    if (!row) throw new Error('Unknown batch');
    const sources = this.db.prepare('SELECT DISTINCT source FROM messages WHERE batch_id = ? LIMIT 200')
      .all(id).map(item => String(item.source));
    const times = this.db.prepare(`SELECT MIN(received_at) AS oldestReceivedAt, MIN(${readyAtExpression}) AS oldestReadyAt,
      COUNT(*) AS count FROM messages m WHERE m.batch_id = ?`).get(id);
    const acceptedAt = typeof row.accepted_at === 'string' ? Date.parse(row.accepted_at) : null;
    const finishedAt = typeof row.finished_at === 'string' ? Date.parse(row.finished_at) : null;
    const oldestReceivedAt = typeof times?.oldestReceivedAt === 'number' && times.oldestReceivedAt > 0 ? times.oldestReceivedAt : null;
    const oldestReadyAt = typeof times?.oldestReadyAt === 'number' && times.oldestReadyAt > 0 ? times.oldestReadyAt : null;
    return {
      id: String(row.id),
      acceptedAt: acceptedAt !== null && Number.isFinite(acceptedAt) ? acceptedAt : null,
      finishedAt: finishedAt !== null && Number.isFinite(finishedAt) ? finishedAt : null,
      priority: row.priority === 'low' ? 'low' as const : 'immediate' as const,
      kind: batchKindFrom(sources),
      count: Number(times?.count ?? 0),
      oldestReceivedAt,
      oldestReadyAt,
      queuedMs: acceptedAt !== null && Number.isFinite(acceptedAt) && oldestReceivedAt !== null ?
        Math.max(0, acceptedAt - oldestReceivedAt) : null,
      outcome: typeof row.outcome === 'string' ? row.outcome : null,
    };
  }

  firstSendFor(operations: string[]): number | null {
    if (!operations.length) return null;
    const selected = [...new Set(operations)].filter(operation => /^[a-zA-Z0-9_.:-]{1,100}$/.test(operation)).slice(0, 256);
    if (!selected.length) return null;
    const row = this.db.prepare(`SELECT MIN(COALESCE(attempted_at, finished_at)) AS at FROM qq_outbound
      WHERE status IN ('SENT', 'APPLIED', 'RECALLED', 'UNKNOWN')
        AND operation IN (SELECT value FROM json_each(?))`).get(JSON.stringify(selected));
    return typeof row?.at === 'number' && Number.isFinite(row.at) ? row.at : null;
  }

  private message(row: Record<string, unknown>): SourceEvent {
    const qq = typeof row.qq === 'string' ? JSON.parse(row.qq) as QqMessage : undefined;
    return { source: String(row.source), id: String(row.id), sequence: Number(row.sequence), text: String(row.text),
      ...('received_at' in row ? { receivedAt: Number(row.received_at) || undefined, ...(qq && quoteFields(this.db, qq)) } : {}),
      ...(row.attention ? { attention: row.attention === 'direct' ? 'direct' : 'ambient', autoInjection: row.attention === 'direct'
        ? '自动注入（对话对象）。仅在对方继续与你交流时跟进，无需逐条回复。'
        : '自动注入（群聊背景）。默认保持安静，除非明确需要你参与，请勿插话或打扰其他群友。' } : {}),
      qq };
  }

  recent(limit: number, view: RecordView = 'full') {
    const rows = this.db.prepare(`SELECT sequence, source, event_id AS id, body AS text, qq, received_at FROM messages
      WHERE source <> ? AND direction = 'inbound' ORDER BY sequence DESC LIMIT ?`).all(debugSource, limit);
    if (view === 'compact') return { text: renderRows(rows.map(row => this.message(row))) };
    return rows.map(({ received_at, ...row }) => this.message(row));
  }

  request(sequence: number): QqSignal {
    const row = this.db.prepare("SELECT signal FROM qq_signals WHERE sequence = ? AND kind = 'request'").get(sequence);
    if (typeof row?.signal !== 'string') throw new Error('QQ request not found');
    return JSON.parse(row.signal) as QqSignal;
  }

  signals(query: { account?: string; kind?: 'notice' | 'request'; before?: number; limit: number }) {
    const rows = this.db.prepare(`SELECT sequence, json_remove(signal, '$.flag') AS signal FROM qq_signals
      WHERE (? IS NULL OR account = ?) AND (? IS NULL OR kind = ?) AND (? IS NULL OR sequence < ?)
      ORDER BY sequence DESC LIMIT ?`).all(query.account ?? null, query.account ?? null,
      query.kind ?? null, query.kind ?? null, query.before ?? null, query.before ?? null, query.limit + 1);
    const signals = rows.slice(0, query.limit).map(row => ({ sequence: Number(row.sequence), ...JSON.parse(String(row.signal)) }));
    return { signals, nextCursor: rows.length > query.limit ? signals.at(-1)?.sequence ?? null : null };
  }

  search(query: BoardQuery, mentions: boolean) { return searchBoard(this.db, query, mentions); }
  remotePreview({ messages, stored }: { messages: { text: string; qq: QqMessage }[]; stored?: { sequence: number }[] }) {
    return renderRows(messages.map(({ text, qq }, index) => ({ text, qq, remote: true,
      sequence: stored?.[index].sequence, ...quoteFields(this.db, qq) })));
  }
  importHistory(events: SourceEvent[]) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const records = events.map(event => this.ingest({ ...event, historical: true }));
      this.db.exec('COMMIT');
      return records;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  history(query: HistoryQuery) {
    const page = readHistory(this.db, query);
    return query.view === 'compact' ? { text: renderBoard(this.db, page.messages), nextCursor: page.nextCursor } : page;
  }

  hasQqMessage(sequence: number): boolean {
    return !!this.db.prepare('SELECT 1 FROM messages WHERE sequence = ? AND qq IS NOT NULL').get(sequence);
  }
  quote(sequence: number, context: number, view: RecordView = 'full') {
    const result = readQuote(this.db, sequence, context);
    if (view === 'full') return result;
    const { replyId, quoted, before, after } = result;
    return { replyId, quotedSequence: quoted?.sequence ?? null,
      text: quoted ? renderBoard(this.db, [...before, quoted, ...after], { sequence: quoted.sequence, label: '引用目标' })
        : replyId ? '[引用未收录]' : '[无引用]' };
  }
  qqMessage(sequence: number, view: RecordView = 'full', context = 0) {
    const message = readQqMessage(this.db, sequence);
    if (!context) return view === 'compact' ? { text: renderBoard(this.db, [message]) } : message;
    const { before, after } = readContext(this.db, message, context);
    return view === 'compact'
      ? { text: renderBoard(this.db, [...before, message, ...after], { sequence, label: '目标' }) }
      : { ...message, before, after };
  }
  panel(query: PanelRequest | number) { return readPanel(this.db, typeof query === 'number' ? { limit: query } : query); }
  confirmPanel(selection: InboxSelection | string) {
    const query = typeof selection === 'string' ? { revision: selection } : selection;
    return query.revision === undefined ? confirmSequences(this.db, query.sequences) : confirmPanel(this.db, query);
  }
  confirmScope(selection: ScopeSelection) { return confirmScope(this.db, selection); }

  target(sequence: number): QqTarget {
    const row = this.db.prepare('SELECT qq FROM messages WHERE sequence = ?').get(sequence);
    if (typeof row?.qq !== 'string') throw new Error('No QQ conversation recorded for that message');
    const { account, kind, peer } = JSON.parse(row.qq) as QqMessage;
    return { account, kind, peer };
  }

  private attentionSender(target: QqTarget, parts?: WireSegment[], sequence?: number): string | null {
    const { account, peer } = target;
    const quote = parts?.find(part => part.type === 'reply');
    const mentions = new Set(parts?.filter(part => part.type === 'at').map(part => String(part.data.qq)));
    if (!quote && mentions.size) {
      const [sender] = mentions;
      return mentions.size === 1 && sender !== account && /^\d+$/.test(sender) ? sender : null;
    }
    // Never infer a recipient from unoffered messages arriving during generation.
    const source = `onebot:${account}`;
    const [where, args] = quote ? ['source = ? AND event_id = ?', [source, `group:${peer}:${quote.data.id}`]] as const
      : sequence !== undefined ? ['sequence = ?', [sequence]] as const
      : ["batch_id = (SELECT id FROM batches WHERE finished_at IS NULL) AND priority = 'immediate'", []] as const;
    const rows = this.db.prepare(`SELECT DISTINCT json_extract(qq, '$.sender') AS sender FROM messages
      WHERE ${where} AND direction = 'inbound' AND qq IS NOT NULL AND json_extract(qq, '$.account') = ?
      AND json_extract(qq, '$.kind') = 'group' AND json_extract(qq, '$.peer') = ? LIMIT 2`).all(...args, account, peer);
    const sender = rows[0]?.sender;
    return rows.length === 1 && typeof sender === 'string' && sender !== account ? sender : null;
  }

  previousSticker(operation: string, target: QqTarget, direct: string) {
    const record = this.lookupSend(operation);
    if (record && (record.target.account !== target.account || record.target.kind !== target.kind || record.target.peer !== target.peer ||
        !this.db.prepare('SELECT 1 FROM qq_outbound WHERE operation=? AND sticker_intent=?').get(operation, direct))) {
      throw new Error('Operation ID already used for another send');
    }
    return record;
  }

  beginSend(operation: string, target: QqTarget, text: string, parts?: WireSegment[], recallOf?: number, sequence?: number,
      sticker?: StickerIntent): { fresh: boolean; record: Outbound } {
    if (sticker?.parent) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if (!this.stickerQueue.claim(operation, sticker.parent, target, sticker.id!)) {
          this.db.exec('COMMIT');
          throw new Error('Sticker job is no longer eligible');
        }
        const result = this.registerSend(operation, target, text, parts, recallOf, sequence, sticker);
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw error;
      }
    }
    if (this.stickerQueue.receipt(operation, true)) throw new Error('Operation ID reserved for a sticker');
    if (sticker?.direct) {
      const record = this.previousSticker(operation, target, sticker.direct);
      if (record) return { fresh: false, record };
      if (sticker.id !== undefined) this.stickers.get(target, sticker.id);
    }
    return this.registerSend(operation, target, text, parts, recallOf, sequence, sticker);
  }

  private registerSend(operation: string, target: QqTarget, text: string, parts?: WireSegment[], recallOf?: number, sequence?: number,
      sticker?: StickerIntent) {
    const key = JSON.stringify({ account: target.account, kind: target.kind, peer: target.peer });
    // A single text part has the same intent as the original text-only command.
    if (parts?.length === 1 && parts[0].type === 'text' && parts[0].data.text === text) parts = undefined;
    const packed = parts ? JSON.stringify(parts) : null;
    const sender = target.kind === 'group' && !recallOf ? this.attentionSender(target, parts, sequence) : null;
    const fresh = !!this.db.prepare(`INSERT INTO qq_outbound (operation, target, body, status, parts, recall_of, attempted_at, attention_sender,
      sticker_intent, sticker_id, sticker_parent) VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (operation) DO NOTHING`)
      .run(operation, key, text, packed, recallOf ?? null, Date.now(), sender, intentKey(sticker), sticker?.id ?? null, sticker?.parent ?? null).changes;
    const record = this.outbound(operation);
    if ((!fresh && this.db.prepare('SELECT sticker_intent FROM qq_outbound WHERE operation=?').get(operation)?.sticker_intent !== intentKey(sticker)) ||
        JSON.stringify(record.target) !== key || record.text !== text || record.recallOf !== recallOf ||
        (record.parts ? JSON.stringify(record.parts) : null) !== packed) throw new Error('Operation ID already used for another send');
    return { fresh, record };
  }

  finishSend(operation: string, result: SendResult, chat?: StickerIntent['chat']): Outbound {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const updated = this.db.prepare(`UPDATE qq_outbound SET status = ?, message_id = ?, retcode = ?, forward_id = ?,
        diagnostic = ?, finished_at = ? WHERE operation = ? AND status = 'PENDING'`)
        .run(result.status, result.messageId ?? null, result.retcode ?? null, result.forwardId ?? null,
          result.diagnostic ? JSON.stringify(result.diagnostic) : null, Date.now(), operation);
      const record = this.outbound(operation);
      if (updated.changes && record.recallOf && record.status === 'RECALLED') {
        const message = readQqMessage(this.db, record.recallOf);
        this.db.prepare('UPDATE messages SET qq = ? WHERE sequence = ?')
          .run(JSON.stringify({ ...message.qq, recalled: true }), message.sequence);
      } else if (updated.changes && record.status === 'SENT') {
        this.indexSent(record);
        this.db.prepare(`UPDATE stickers SET uses=uses+1,last_used=? WHERE id=(SELECT sticker_id FROM qq_outbound WHERE operation=?)`)
          .run(record.finishedAt!, operation);
        if (chat) {
          this.stickerQueue.plan(record, chat);
          const receipt = this.stickerQueue.receipt(operation);
          if (receipt) record.sticker = receipt;
        }
      }
      this.db.exec('COMMIT');
      return record;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private indexSent(record: Outbound): void {
    if (record.status !== 'SENT' || !record.messageId) return;
    const { account, kind, peer } = record.target;
    const event = this.ingest({
      source: `onebot:${account}`, id: `${kind}:${peer}:${record.messageId}`, text: record.text,
      direction: 'outbound', wake: false,
      qq: { ...record.target, origin: 'botmosire', sender: account, messageId: record.messageId, mentioned: false,
        segments: record.forwardId ? [{ type: 'forward', data: { id: record.forwardId } }] : record.parts ?? [{ type: 'text', data: { text: record.text } }] },
    });
    // A gateway echo can win the race. Retain provider segments except for sticker
    // uploads: an echo may contain the original base64 payload instead of a URL.
    if (event.duplicate) {
      const sticker = record.parts?.[0]?.type === 'image' && record.parts[0].data.subType === 1;
      if (sticker) {
        this.db.prepare(`UPDATE messages SET qq=json_set(qq,'$.origin','botmosire','$.segments',json(?))
          WHERE sequence=? AND direction='outbound'`).run(JSON.stringify(record.parts), event.sequence);
      } else {
        this.db.prepare(`UPDATE messages SET qq = json_set(qq, '$.origin', 'botmosire')
          WHERE sequence = ? AND direction = 'outbound'`).run(event.sequence);
      }
    }
    this.db.prepare('UPDATE qq_outbound SET message_sequence = ? WHERE operation = ?').run(event.sequence, record.operation);
  }

  lookupSend(operation: string): Outbound | null {
    const row = this.db.prepare('SELECT target, body, status, message_id, parts, recall_of, retcode, forward_id, diagnostic, attempted_at, finished_at FROM qq_outbound WHERE operation = ?').get(operation);
    if (!row) return null;
    const sticker = this.stickerQueue.receipt(operation);
    return { operation, target: JSON.parse(String(row.target)) as QqTarget, text: String(row.body), ...(sticker ? { sticker } : {}),
      status: row.status as Outbound['status'], messageId: row.message_id === null ? null : String(row.message_id),
      ...(typeof row.parts === 'string' ? { parts: JSON.parse(row.parts) as WireSegment[] } : {}),
      ...(typeof row.forward_id === 'string' ? { forwardId: row.forward_id } : {}),
      ...(typeof row.retcode === 'number' ? { retcode: row.retcode } : {}),
      ...(typeof row.diagnostic === 'string' ? { diagnostic: JSON.parse(row.diagnostic) as SendResult['diagnostic'] } : {}),
      ...(typeof row.attempted_at === 'number' ? { attemptedAt: row.attempted_at } : {}),
      ...(typeof row.finished_at === 'number' ? { finishedAt: row.finished_at } : {}),
      ...(typeof row.recall_of === 'number' ? { recallOf: row.recall_of } : {}) };
  }

  private outbound(operation: string): Outbound {
    const result = this.lookupSend(operation);
    if (!result) throw new Error('Unknown outbound operation');
    return result;
  }

  close(): void {
    this.db.close();
  }
}
