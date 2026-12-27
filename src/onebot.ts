import { forwardLine } from './inbox-qq-format.js';
import { isQqDebug } from './qq-debug.js';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { privateDirectory } from './local.js';
import { fetchQqMedia } from './qq-media-io.js';
import { qqSignal } from './qq-events.js';
import type { ManagementCommand, ProviderMessageEffect, ProviderUpload, RequestDecision } from './qq-management.js';
import { directoryReads, type QqRead } from './qq-directory.js';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import WebSocket from 'ws';
import { maxForwardDepth, type ForwardLocation, type ForwardQuery, type GroupFileQuery, type ImageQuery, type VoiceQuery } from './control.js';
import type { SourceEvent } from './inbox.js';
import type { BoardMessage } from './message-board.js';
import type { WireSegment } from './qq-outbound.js';
import { fetchQqImage, openQqImage } from './qq-image.js';
import { fetchQqVoice, prepareVoice, transcribeVoice } from './qq-voice.js';
import { llonebot832 } from './onebot-capabilities.js';

type Data = Record<string, unknown>;
export interface QqTarget { account: string; kind: 'private' | 'group'; peer: string }
export interface QqMessage extends QqTarget {
  origin?: 'onebot' | 'botmosire';
  messageId: string;
  sender: string;
  card?: string;
  nickname?: string;
  segments: { type: string; data: Data }[];
  mentioned: boolean;
  replyId?: string;
  sentAt?: number;
  recalled?: boolean;
}
export interface OneBotConfig {
  url: string;
  token?: string;
  account?: string;
  peers?: string[];
  readOnly?: boolean;
  settleMs: number;
}
export interface OutboundDiagnostic {
  action?: string;
  stage: 'before-send' | 'transport' | 'provider' | 'runtime';
  code: string;
  providerStatus?: string;
  message?: string;
  wording?: string;
  elapsedMs?: number;
}

export type SendResult = {
  status: 'SENT' | 'APPLIED' | 'RECALLED' | 'UNKNOWN' | 'FAILED_BEFORE_SEND' | 'REJECTED';
  messageId?: string;
  forwardId?: string;
  retcode?: number;
  diagnostic?: OutboundDiagnostic;
};

class OneBotTransportError extends Error {
  constructor(readonly code: 'ONEBOT_NOT_CONNECTED' | 'ONEBOT_DISCONNECTED' | 'ONEBOT_TIMEOUT' | 'ONEBOT_WRITE_ERROR', message: string) {
    super(message);
  }
}

function providerText(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return;
  return value.slice(0, 8192).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, url => url.replace(/\?.*$/, '?[redacted]').replace(/(https?:\/\/)[^/\s]+@/i, '$1[redacted]@'))
    .replace(/\b(Bearer\s+)[^\s,;]+|\b((?:access_token|api[_-]?key|token|password)\s*[:=]\s*)[^\s,;]+/gi, '$1$2[redacted]')
    .slice(0, 2048);
}

function providerOk(reply: Data): boolean {
  return reply.status === 'ok' && reply.retcode === 0;
}

function object(value: unknown): Data {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Data : {};
}

function mediaBase64(value: unknown): string | undefined {
  if (typeof value === 'string') return value.startsWith('base64://') ? value : 'base64://' + value;
}

function mediaName(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.slice(0, 512);
}

export function qqId(value: unknown, signed = false): string | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return;
  const id = String(value);
  if ((signed ? /^-?[0-9]{1,24}$/ : /^[1-9][0-9]{0,23}$/).test(id)) return id;
}

export function parseFrame(input: string): Data {
  return object(JSON.parse(input, (_key, value: unknown, context?: { source: string }) => {
    if (typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? '')) {
      return context?.source;
    }
    return value;
  }));
}

function decode(value: string): string {
  return value.replaceAll('&#91;', '[').replaceAll('&#93;', ']').replaceAll('&#44;', ',').replaceAll('&amp;', '&');
}

const segmentDataLimit = 3000;

function segmentValue(value: string, resolveMedia: boolean): string {
  return resolveMedia && value.startsWith('base64://') ? value : value.slice(0, segmentDataLimit);
}

function segmentsOf(input: unknown, resolveMedia = false): QqMessage['segments'] {
  if (Array.isArray(input)) return input.slice(0, 80).flatMap(item => {
    const s = object(item);
    if (typeof s.type !== 'string') return [];
    const data = Object.fromEntries(Object.entries(object(s.data)).slice(0, 16).flatMap<[string, unknown]>(([key, value]) =>
      typeof value === 'string' ? [[key, segmentValue(value, resolveMedia)]] :
        typeof value === 'number' || typeof value === 'boolean' ? [[key, value]] : []));
    return [{ type: s.type.slice(0, 40), data }];
  });
  if (typeof input !== 'string') return [];
  const out: QqMessage['segments'] = [];
  let start = 0;
  for (const match of input.matchAll(/\[CQ:([a-zA-Z0-9_]+)((?:,[^\]]*)?)\]/g)) {
    if (out.length >= 78) break;
    if (match.index > start) out.push({ type: 'text', data: { text: decode(input.slice(start, match.index)) } });
    const data = Object.fromEntries(match[2].slice(1).split(',').flatMap(field => {
      const at = field.indexOf('=');
      return at >= 1 ? [[field.slice(0, at), segmentValue(decode(field.slice(at + 1)), resolveMedia)]] : [];
    }));
    out.push({ type: match[1], data });
    start = match.index + match[0].length;
  }
  if (start < input.length) out.push({ type: 'text', data: { text: decode(input.slice(start)).slice(0, 16000) } });
  return out;
}

function segmentText(segments: QqMessage['segments'], limit: number): string {
  return segments.map(s => s.type === 'text' ? String(s.data.text ?? '') :
    s.type === 'at' ? '[at ' + String(s.data.qq ?? '') + ']' : '[' + s.type + ']').join('').slice(0, limit);
}

function numericId(id: string): unknown {
  return Number.isSafeInteger(Number(id)) ? Number(id) :
    (JSON as typeof JSON & { rawJSON(text: string): unknown }).rawJSON(id);
}

function senderNames(frame: Data) {
  const { card, nickname } = object(frame.sender);
  const name = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim().slice(0, 256) : undefined;
  return { card: name(card), nickname: name(nickname) };
}

export function oneBotEvent(frame: Data, account: string, settleMs = 0): SourceEvent | undefined {
  if ((frame.post_type !== 'message' && frame.post_type !== 'message_sent') || qqId(frame.self_id) !== account) return;
  const kind = frame.message_type;
  if (kind !== 'private' && kind !== 'group') return;
  const sender = qqId(frame.user_id);
  const outbound = sender === account;
  if (!outbound && frame.post_type === 'message_sent') return;
  const peer = kind === 'group' ? qqId(frame.group_id) : outbound ? qqId(frame.target_id ?? frame.peer_id) : sender;
  const messageId = qqId(frame.message_id, true);
  if (!sender || !peer || !messageId || (kind === 'private' && peer === account)) return;
  const segments = segmentsOf(frame.message ?? frame.raw_message);
  const mentioned = segments.some(s => s.type === 'at' && qqId(s.data.qq) === account);
  const replyId = qqId(segments.find(s => s.type === 'reply')?.data.id, true);
  const sentAt = typeof frame.time === 'number' && frame.time > 0 && Number.isSafeInteger(frame.time * 1000) ? frame.time * 1000 : undefined;
  return {
    source: 'onebot:' + account, id: [kind, peer, messageId].join(':'),
    text: segmentText(segments, 16000),
    qq: { account, kind, peer, sender, ...senderNames(frame), messageId, segments, mentioned: !outbound && mentioned, replyId, sentAt,
      origin: outbound ? 'onebot' : undefined },
    direction: outbound ? 'outbound' : undefined, historical: outbound,
    wake: !outbound && (kind === 'private' || mentioned), readyAt: Date.now() + (mentioned ? 0 : settleMs),
    priority: !outbound && kind === 'group' && !mentioned ? 'low' : undefined,
  };
}

export function readOneBotAccounts(path: string): OneBotConfig[] {
  const info = lstatSync(path);
  if (!info.isFile() || (info.mode & 0o077) || info.uid !== process.getuid?.() || info.size > 16384) {
    throw new Error('OneBot configuration must be an owner-only regular file');
  }
  return parseOneBotAccounts(object(JSON.parse(readFileSync(path, 'utf8'))));
}

export function parseOneBotAccounts(root: Data, allowEmpty = false): OneBotConfig[] {
  if (root.accounts === undefined) return [parseConfig(root)];
  if (!Array.isArray(root.accounts) || (!allowEmpty && !root.accounts.length) || root.accounts.length > 8) {
    throw new Error('Configure one to eight OneBot accounts');
  }
  const accounts = root.accounts.map(item => parseConfig(object(item)));
  if (accounts.some(config => !config.account) || new Set(accounts.map(config => config.account)).size !== accounts.length) {
    throw new Error('OneBot account entries require unique expected account IDs');
  }
  return accounts;
}

function parseConfig(raw: Data): OneBotConfig {
  let url: URL;
  try { url = new URL(String(raw.url ?? '')); } catch { throw new Error('Invalid OneBot WebSocket URL'); }
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('OneBot requires a forward WebSocket URL');
  }
  const { token, account, peers, readOnly } = raw;
  const settleMs = raw.settleMs ?? 0;
  if ((token !== undefined && (typeof token !== 'string' || !/^[ -~]{1,8192}$/.test(token))) ||
      (account !== undefined && !qqId(account)) ||
      (peers !== undefined && (!Array.isArray(peers) || !peers.every(peer => typeof peer === 'string' && /^(private|group):[1-9][0-9]{0,23}$/.test(peer)))) ||
      (readOnly !== undefined && typeof readOnly !== 'boolean') ||
      typeof settleMs !== 'number' || !Number.isInteger(settleMs) || settleMs < 0 || settleMs > 10000) {
    throw new Error('Invalid OneBot options');
  }
  return { url: url.href, token: token as string | undefined, account: qqId(account),
    peers: peers as string[] | undefined, readOnly: readOnly === true, settleMs };
}

interface Pending {
  settle(error: Error | null, frame?: Data): void;
}

export class OneBot {
  private config: OneBotConfig;
  private ws?: WebSocket;
  private retry?: NodeJS.Timeout;
  private readonly pending = new Map<string, Pending>();
  private readonly queue: SourceEvent[] = [];
  private readonly stoppingSignal = new AbortController();
  private readonly transcriptions = new Map<string, ReturnType<typeof transcribeVoice>>();
  private account?: string;
  private stopping = false;
  private failures = 0;
  private dropped = 0;
  private observed = 0;
  private lastMetaAt?: number;
  private connections = 0;
  private fault: string | null = null;
  private discovery?: ReturnType<OneBot['discover']>;
  private provider: { name: string; version: string; protocol?: string } | null = null;

  constructor(config: OneBotConfig, private readonly debugAllowed = (_account: string, _user: string) => false) {
    this.config = config;
    this.connect();
  }

  matchesConnection(config: OneBotConfig): boolean {
    return this.config.url === config.url && this.config.token === config.token && this.config.account === config.account;
  }

  setPolicy(config: OneBotConfig): void {
    this.config = config;
  }

  private connect(): void {
    const socket = new WebSocket(this.config.url, {
      headers: this.config.token ? { Authorization: 'Bearer ' + this.config.token } : undefined,
      handshakeTimeout: 5000, maxPayload: 12 * 1024 * 1024,
    });
    this.ws = socket;
    let heartbeat: NodeJS.Timeout | undefined;
    let alive = true;
    socket.on('pong', () => { alive = true; });
    socket.once('open', () => {
      heartbeat = setInterval(() => {
        if (!alive) { socket.terminate(); return; }
        alive = false;
        if (socket.readyState === WebSocket.OPEN) socket.ping();
      }, 15000);
      void this.identify(socket);
    });
    socket.on('error', () => { this.fault ??= 'ONEBOT_CONNECTION_ERROR'; });
    socket.on('message', raw => {
      if (socket !== this.ws) return;
      let frame: Data;
      try { frame = parseFrame(raw.toString()); } catch { return; }
      if (typeof frame.echo === 'string') {
        this.pending.get(frame.echo)?.settle(null, frame);
        return;
      }
      if (!this.account) return;
      if (frame.post_type === 'meta_event' && qqId(frame.self_id) === this.account) {
        this.lastMetaAt = Date.now();
        return;
      }
      const event = oneBotEvent(frame, this.account, this.config.settleMs) ?? qqSignal(frame, this.account);
      if (!event) return;
      this.observed++;
      if (event.qq && isQqDebug(event.qq)) {
        if (this.config.readOnly || !this.debugAllowed(event.qq.account, event.qq.sender)) return;
      } else if (event.qq && !this.allows(event.qq)) return;
      if (event.signal) {
        const { group, user } = event.signal;
        const peer = group ?? user;
        if (peer && !this.allows({ account: this.account, kind: group ? 'group' : 'private', peer })) return;
      }
      if (this.queue.length >= 128) { this.dropped++; return; }
      this.queue.push(event);
    });
    socket.once('close', () => {
      if (heartbeat) clearInterval(heartbeat);
      this.account = undefined;
      this.discovery = undefined;
      this.provider = null;
      this.lastMetaAt = undefined;
      for (const entry of this.pending.values()) entry.settle(new OneBotTransportError('ONEBOT_DISCONNECTED', 'OneBot disconnected'));
      if (!this.stopping) {
        this.fault ??= 'ONEBOT_DISCONNECTED';
        this.retry = setTimeout(() => this.connect(), Math.min(10000, 500 * 2 ** Math.min(++this.failures, 5)));
      }
    });
  }

  private async identify(socket: WebSocket): Promise<void> {
    try {
      const reply = await this.action('get_login_info');
      const account = qqId(object(reply.data).user_id);
      if (socket !== this.ws || socket.readyState !== WebSocket.OPEN) return;
      if (reply.status !== 'ok' || reply.retcode !== 0 || !account ||
          (this.config.account && this.config.account !== account)) throw new Error('Unexpected account');
      this.account = account;
      this.connections++;
      this.failures = 0;
      this.fault = null;
    } catch {
      this.fault = 'ONEBOT_ACCOUNT_UNVERIFIED';
      socket.terminate();
    }
  }

  private allows(target: QqTarget): boolean {
    return this.config.peers?.includes(target.kind + ':' + target.peer) ?? true;
  }

  private action(action: string, params: Data = {}, timeout = 4500, signal?: AbortSignal): Promise<Data> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const ws = this.ws;
    if (ws?.readyState !== WebSocket.OPEN) return Promise.reject(new OneBotTransportError('ONEBOT_NOT_CONNECTED', 'OneBot not connected'));
    const echo = randomUUID();
    const frame = JSON.stringify({ action, params, echo });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle(new OneBotTransportError('ONEBOT_TIMEOUT', 'OneBot action timed out')), timeout);
      const settle: Pending['settle'] = (error, reply) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.pending.delete(echo);
        if (error) reject(error);
        else resolve(reply ?? {});
      };
      const abort = () => settle(new OneBotTransportError('ONEBOT_TIMEOUT', 'OneBot query deadline expired'));
      signal?.addEventListener('abort', abort, { once: true });
      this.pending.set(echo, { settle });
      const writeFailed = () => settle(new OneBotTransportError('ONEBOT_WRITE_ERROR', 'OneBot write failed'));
      try {
        ws.send(frame, error => { if (error) writeFailed(); });
      } catch {
        writeFailed();
      }
    });
  }

  events(): SourceEvent[] { return this.queue.slice(0, 8); }
  confirm(count: number): void { this.queue.splice(0, count); }

  status() {
    return { kind: 'onebot11', ready: !!this.account, account: this.account, expectedAccount: this.config.account, observed: this.observed,
      buffered: this.queue.length, dropped: this.dropped, connections: this.connections,
      readOnly: this.config.readOnly, provider: this.provider, lastMetaAt: this.lastMetaAt, fault: this.fault };
  }

  async capabilities() {
    if (!this.account) return { ...this.status(), actions: [], probes: [] };
    this.discovery ??= this.discover(this.ws);
    const result = await this.discovery;
    return { ...this.status(), ...result };
  }

  private async discover(socket?: WebSocket) {
    const names = ['get_version_info', 'get_status', 'can_send_image', 'can_send_record'];
    const probes = await Promise.all(names.map(async action => {
      try {
        const reply = await this.action(action);
        if (reply.status !== 'ok' || reply.retcode !== 0) {
          return { action, state: reply.retcode === 1404 ? 'UNSUPPORTED' : 'REJECTED', retcode: reply.retcode };
        }
        const data = object(reply.data);
        if (action === 'get_version_info' && socket === this.ws && typeof data.app_name === 'string' &&
            typeof data.app_version === 'string') {
          this.provider = { name: data.app_name, version: data.app_version,
            protocol: typeof data.protocol_version === 'string' ? data.protocol_version : undefined };
        }
        const available = action === 'get_status' ? data.online : data.yes;
        return { action, state: 'CONFIRMED', available: typeof available === 'boolean' ? available : undefined };
      } catch (error) {
        return { action, state: error instanceof Error && error.message.endsWith('timed out') ? 'TIMEOUT' : 'DISCONNECTED' };
      }
    }));
    if (socket !== this.ws || !this.account) return { provider: null, actions: [], probes: [] };
    const provider = this.provider;
    return { provider, actions: provider?.name === 'LLOneBot' && provider.version === '8.3.2' ? llonebot832 : [], probes };
  }

  private historyEvent(frame: Data, target: QqTarget): SourceEvent | undefined {
    const sender = qqId(frame.user_id ?? object(frame.sender).user_id);
    const messageId = qqId(frame.message_id, true);
    if (!sender || !messageId || (frame.self_id !== undefined && qqId(frame.self_id) !== target.account) ||
        (frame.message_type !== undefined && frame.message_type !== target.kind)) return;
    if (target.kind === 'group' && frame.group_id !== undefined && qqId(frame.group_id) !== target.peer) return;
    if (target.kind === 'private' && sender !== target.account && sender !== target.peer) return;
    const recipient = qqId(frame.target_id ?? frame.peer_id);
    if (target.kind === 'private' && sender === target.account && recipient && recipient !== target.peer) return;
    const segments = segmentsOf(frame.message ?? frame.raw_message);
    const sentAt = typeof frame.time === 'number' && Number.isSafeInteger(frame.time * 1000) ? frame.time * 1000 : undefined;
    return { source: 'onebot:' + target.account, id: [target.kind, target.peer, messageId].join(':'),
      text: segmentText(segments, 16000), direction: sender === target.account ? 'outbound' : undefined,
      qq: { ...target, messageId, sender, ...senderNames(frame), segments, sentAt, origin: sender === target.account ? 'onebot' : undefined,
        mentioned: sender !== target.account && segments.some(part => part.type === 'at' && qqId(part.data.qq) === target.account),
        replyId: qqId(segments.find(part => part.type === 'reply')?.data.id, true) } };
  }

  async query(query: QqRead) {
    const account = this.account;
    if (!account || (query.account && query.account !== account)) throw new Error('Requested QQ account is unavailable');
    if (query.tool === 'qq_remote_history') {
      const { kind, peer, cursor, limit } = query;
      if (!kind || !peer || !this.allows({ account, kind, peer })) throw new Error('QQ conversation unavailable');
      const action = kind === 'group' ? 'get_group_msg_history' : 'get_friend_msg_history';
      const data = object(await this.queryAction(action, { [kind === 'group' ? 'group_id' : 'user_id']: numericId(peer),
        ...(cursor ? { message_seq: numericId(cursor) } : {}), count: limit }, account));
      const messages = Array.isArray(data.messages) ? data.messages : [];
      const events = messages.flatMap(raw => {
        const item = this.historyEvent(object(raw), { account, kind, peer });
        return item ? [item] : [];
      });
      // LLOneBot returns source sequence numbers inside each message. An absent or tied cursor
      // cannot prove a safe next position.
      const positions = messages.map(item => qqId(object(item).message_seq)).filter((id): id is string => !!id);
      const smallest = positions.reduce<bigint | null>((min, id) => min === null || BigInt(id) < min ? BigInt(id) : min, null);
      const nextCursor = smallest !== null && smallest > 1n && (!cursor || smallest - 1n < BigInt(cursor)) &&
        messages.length >= limit ? String(smallest - 1n) : null;
      return { account, kind, peer, source: 'provider', messages: events.map(event => ({ text: event.text, qq: event.qq })), nextCursor,
        ...(query.import ? { events } : {}) };
    }
    const { action } = directoryReads[query.tool];
    if (query.group && !this.allows({ account, kind: 'group', peer: query.group })) throw new Error('QQ group is outside the configured scope');
    if (query.user && !query.group && !this.allows({ account, kind: 'private', peer: query.user })) throw new Error('QQ user is outside the configured scope');
    const data = await this.queryAction(action, {
      ...query.fields,
      ...(query.group ? { group_id: numericId(query.group) } : {}),
      ...(query.user ? { user_id: numericId(query.user) } : {}),
      ...(query.tool === 'qq_group_honor' ? { type: 'all' } : {}),
    }, account);
    if (!Array.isArray(data)) {
      const value = object(data);
      if (query.tool === 'qq_group_root_files' || query.tool === 'qq_group_folder_files') {
        const rows = [
          ...(Array.isArray(value.folders) ? value.folders.map(folder => ({ kind: 'folder', item: folder })) : []),
          ...(Array.isArray(value.files) ? value.files.map(file => {
            const item = object(file);
            const fileId = item.file_id;
            return { kind: 'file', item: file,
              ref: query.group && typeof fileId === 'string' && fileId.trim() && fileId.length <= 2048 ?
                { account, group: query.group, fileId, name: mediaName(item.file_name) } : undefined };
          }) : []),
        ];
        const end = query.offset + query.limit;
        return { account, source: 'provider', entries: rows.slice(query.offset, end), nextOffset: end < rows.length ? end : null };
      }
      return { account, source: 'provider', data };
    }
    const rows = query.tool === 'qq_groups' || query.tool === 'qq_contacts' ? data.filter(item => {
      const kind = query.tool === 'qq_groups' ? 'group' : 'private';
      const peer = qqId(object(item)[kind === 'group' ? 'group_id' : 'user_id']);
      return peer && this.allows({ account, kind, peer });
    }) : data;
    const end = query.offset + query.limit;
    return { account, source: 'provider', entries: rows.slice(query.offset, end), nextOffset: end < rows.length ? end : null };
  }

  private async queryAction(action: string, params: Data, account: string, signal?: AbortSignal, timeout = 12000): Promise<unknown> {
    const reply = await this.action(action, params, timeout, signal);
    if (this.account !== account) throw new Error('QQ account changed during query');
    if (reply.status !== 'ok' || reply.retcode !== 0) {
      const summary = reply.retcode === 1404 ? `QQ provider does not support ${action}` :
        `QQ provider rejected ${action} (retcode ${typeof reply.retcode === 'number' ? reply.retcode : 'unknown'})`;
      const detail = [...new Set([providerText(reply.message), providerText(reply.wording)].filter(Boolean))].join(' / ');
      throw new Error(detail ? summary + ' · ' + detail : summary);
    }
    return reply.data;
  }

  async directories() {
    if (!this.account) throw new Error('OneBot account not ready');
    const names = ['get_friend_list', 'get_group_list'] as const;
    const results = await Promise.allSettled(names.map(name => this.action(name)));
    return Object.fromEntries(names.map((name, index) => {
      const result = results[index];
      return [name, result.status === 'fulfilled' && result.value.status === 'ok' &&
        result.value.retcode === 0 && Array.isArray(result.value.data) ? { count: result.value.data.length } : { unavailable: true }];
    }));
  }

  private mediaDeadline(ms: number): AbortSignal {
    return AbortSignal.any([this.stoppingSignal.signal, AbortSignal.timeout(ms)]);
  }

  async forward(message: BoardMessage, query: ForwardQuery) {
    this.assertReadable(message.qq);
    const nodes = await this.forwardAt(message, query, this.mediaDeadline(19000));
    const forwardPath = query.forwardPath?.length ? query.forwardPath : undefined;
    const location = { sequence: message.sequence, segment: query.segment, forwardPath };
    const now = new Date();
    const entries = nodes.slice(query.offset, query.offset + query.limit).map((entry, index) => {
      const node = query.offset + index;
      const segments = segmentsOf(entry.content ?? entry.message);
      const sender = object(entry.sender);
      const attachments = segments.flatMap<{ type: string; ref?: ForwardLocation & {
        node?: number; imageSegment?: number; entrySegment?: number;
      }; unavailable?: string }>((segment, i) => {
        switch (segment.type) {
          case 'image': return [{ type: 'image', ref: { ...location, node, imageSegment: i } }];
          case 'file':
          case 'video': return [{ type: segment.type, ref: { ...location, node, entrySegment: i } }];
          case 'forward':
            if ((forwardPath?.length ?? 0) >= maxForwardDepth) {
              return [{ type: 'forward', unavailable: 'Maximum nested forward depth reached' }];
            }
            return [{ type: 'forward', ref: { ...location, forwardPath: [...(forwardPath ?? []), { node, segment: i }] } }];
          default: return [];
        }
      });
      const identity = { node, sender: qqId(sender.user_id ?? entry.user_id),
        nickname: typeof sender.nickname === 'string' ? sender.nickname.slice(0, 100) : undefined,
        time: typeof entry.time === 'number' ? entry.time : undefined };
      if (query.view === 'compact') return { node, attachments, text: forwardLine(identity, segments, message.qq.account, now) };
      return { ...identity, text: segmentText(segments, 3200),
        images: segments.flatMap((segment, i) => segment.type === 'image' ? [i] : []), attachments };
    });
    const nextOffset = query.offset + entries.length;
    const page = { ...location, total: nodes.length, nextOffset: nextOffset < nodes.length ? nextOffset : null };
    if (query.view === 'compact') return { ...page, text: entries.map(e => e.text).join('\n'),
      attachments: entries.flatMap(e => e.attachments.map(a => ({ node: e.node, ...a }))) };
    return { ...page, entries };
  }

  private async mediaSegment(message: BoardMessage, query: ImageQuery, types: string[], deadline: AbortSignal) {
    if (query.node === undefined) {
      const segment = message.qq.segments[query.segment];
      const data = { ...segment?.data };
      let truncated = false;
      for (const name of ['url', 'file']) {
        const value = data[name];
        if (typeof value === 'string' && value.startsWith('base64://') && value.length === segmentDataLimit) {
          delete data[name];
          truncated = true;
        }
      }
      if (segment && truncated) {
        const refreshed = await this.refreshSegment(message.qq, query.segment, deadline);
        return refreshed ?? { type: segment.type, data };
      }
      return segment;
    }
    const node = (await this.forwardAt(message, query, deadline))[query.node];
    if (!node) throw new Error('Forward node does not exist');
    const segments = segmentsOf(node.content ?? node.message, true);
    return query.imageSegment === undefined ? segments.find(item => types.includes(item.type)) : segments[query.imageSegment];
  }

  async image(dir: string, message: BoardMessage, query: ImageQuery) {
    const qq = message.qq;
    this.assertReadable(qq);
    const locator = JSON.stringify([message.sequence, query.segment, query.node, query.imageSegment,
      ...(query.forwardPath?.length ? [query.forwardPath] : [])]);
    return openQqImage(dir, locator, query.part, async () => {
      const deadline = this.mediaDeadline(16500);
      const segment = await this.mediaSegment(message, query, ['image'], deadline);
      if (segment?.type !== 'image') throw new Error('Selected QQ segment is not an image');
      const load = async (...values: unknown[]) => {
        for (const value of new Set(values)) {
          const bytes = await fetchQqImage(value, deadline);
          if (bytes || deadline.aborted) return bytes;
        }
      };
      const stored = await load(segment.data.url, segment.data.file);
      if (stored || deadline.aborted) return stored;
      const candidate = query.node === undefined ? await this.refreshSegment(qq, query.segment, deadline) : undefined;
      if (candidate?.type === 'image') {
        const image = await load(candidate.data.url, candidate.data.file);
        if (image || deadline.aborted) return image;
      }
      const file = candidate?.data.file ?? segment.data.file;
      if (typeof file === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.+~-]{0,511}$/.test(file) && !deadline.aborted) {
        const resolved = await this.readAction('get_image', { file }, deadline);
        return load(resolved.url, mediaBase64(resolved.base64), resolved.file);
      }
    }, this.stoppingSignal.signal, query.split);
  }

  async file(dir: string, message: BoardMessage, query: ImageQuery) {
    const qq = message.qq;
    this.assertReadable(qq);
    const deadline = this.mediaDeadline(19000);
    const segment = await this.mediaSegment(message, query, ['file', 'video'], deadline);
    if (!segment || (segment.type !== 'file' && segment.type !== 'video')) throw new Error('Selected QQ segment is not a file or video');
    return this.downloadFile(dir, qq, segment.type, segment.data, deadline);
  }

  async groupFile(dir: string, query: GroupFileQuery) {
    const account = query.account ?? this.account;
    if (!account) throw new Error('Requested QQ account is unavailable');
    const target = { account, kind: 'group' as const, peer: query.group };
    this.assertReadable(target);
    return this.downloadFile(dir, target, 'file', { file_id: query.fileId, file_name: query.name }, this.mediaDeadline(19000), false);
  }

  private async downloadFile(dir: string, qq: QqTarget, type: 'file' | 'video', attachment: Data, deadline: AbortSignal, allowUnscoped = true) {
    const id = attachment.file_id ?? attachment.fileId ?? attachment.file;
    const groupFile = qq.kind === 'group' && type === 'file';
    const load = async (...values: unknown[]) => {
      for (const value of new Set(values)) {
        const bytes = await fetchQqMedia(value, deadline, 8 * 1024 * 1024, groupFile);
        if (bytes?.length) return bytes;
        if (deadline.aborted) return;
      }
    };
    let bytes = await load(attachment.url, attachment.file);
    let name = mediaName(attachment.file_name ?? attachment.name);
    let failure: unknown;
    if (!bytes && typeof id === 'string' && id.trim() && id.length <= 2048) {
      if (groupFile && !deadline.aborted) {
        try {
          const result = object(await this.queryAction('get_group_file_url', { group_id: numericId(qq.peer), file_id: id }, qq.account, deadline));
          bytes = await load(result.url);
          name ??= mediaName(result.file_name);
        } catch (error) { failure = error; }
      }
      if (!bytes && !deadline.aborted && allowUnscoped) {
        try {
          const result = object(await this.queryAction('get_file', { file_id: id, download: true }, qq.account, deadline));
          bytes = await load(mediaBase64(result.base64), result.url, result.file);
          name ??= mediaName(result.file_name);
        } catch (error) { failure ??= error; }
      }
    }
    if (!bytes?.length) throw failure ?? new Error('The QQ provider did not provide downloadable file bytes or a usable QQ URL');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const media = join(dir, 'media');
    privateDirectory(media);
    const path = join(media, digest + (type === 'video' ? '.video' : '.bin'));
    const staging = await mkdtemp(join(media, '.file-'));
    try {
      const temporary = join(staging, 'data');
      await writeFile(temporary, bytes, { mode: 0o600 });
      await rename(temporary, path);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    return { path, size: bytes.length, type, sha256: digest, name };
  }

  async providerTranscript(message: BoardMessage, segment: number) {
    const qq = message.qq;
    this.assertReadable(qq);
    if (qq.segments[segment]?.type !== 'record' || qq.segments.filter(part => part.type === 'record').length !== 1) {
      throw new Error('The provider transcribes messages that contain exactly one voice segment');
    }
    const result = object(await this.queryAction('voice_msg_to_text', { message_id: numericId(qq.messageId) }, qq.account));
    if (typeof result.text !== 'string' || !result.text.trim()) throw new Error('The QQ provider returned no transcription');
    return { source: 'onebot-provider', text: result.text };
  }

  async voice(dir: string, message: BoardMessage, query: VoiceQuery, transcribe: boolean) {
    const qq = message.qq;
    this.assertReadable(qq);
    const segment = qq.segments[query.segment];
    if (segment?.type !== 'record') throw new Error('Selected QQ segment is not a voice message');
    const locator = `voice:${message.sequence}:${query.segment}`;
    const signal = this.stoppingSignal.signal;
    const prepare = () => prepareVoice(dir, locator, async () => {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(16500)]);
      const file = segment.data.file;
      if (typeof file === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.+~-]{0,511}$/.test(file)) {
        const result = await this.readAction('get_record', { file, out_format: 'wav' });
        if (typeof result.base64 === 'string') {
          const bytes = await fetchQqVoice(result.base64.startsWith('base64://') ? result.base64 : `base64://${result.base64}`, deadline);
          if (bytes) return bytes;
        }
        const bytes = await fetchQqVoice(result.url ?? result.file, deadline);
        if (bytes) return bytes;
      }
      const stored = await fetchQqVoice(segment.data.url ?? file, deadline);
      if (stored || deadline.aborted) return stored;
      const refreshed = await this.refreshSegment(qq, query.segment);
      if (refreshed?.type === 'record') return fetchQqVoice(refreshed.data.url ?? refreshed.data.file, deadline);
    }, signal);
    if (!transcribe) return prepare();
    const pending = this.transcriptions.get(locator);
    if (pending) return pending;
    const operation = prepare().then(voice => transcribeVoice(voice, signal));
    this.transcriptions.set(locator, operation);
    try { return await operation; }
    finally { this.transcriptions.delete(locator); }
  }

  private async refreshSegment(qq: QqMessage, segment: number, signal?: AbortSignal) {
    const message = await this.readAction('get_msg', { message_id: numericId(qq.messageId) }, signal);
    const peer = qq.kind === 'group' ? message.group_id : message.user_id ?? object(message.sender).user_id;
    if ((message.message_id !== undefined && qqId(message.message_id, true) !== qq.messageId) ||
        (message.message_type !== undefined && message.message_type !== qq.kind) ||
        (peer !== undefined && qqId(peer) !== qq.peer)) return;
    return segmentsOf(message.message ?? message.raw_message, true)[segment];
  }

  private assertReadable(target: QqTarget): void {
    if (!this.account || this.account !== target.account || !this.allows(target)) {
      throw new Error('OneBot account or conversation unavailable for media');
    }
  }

  private async readAction(action: string, params: Data, signal?: AbortSignal): Promise<Data> {
    if (!this.account) return {};
    const account = this.account;
    try {
      const reply = await this.action(action, params, 4500, signal);
      return account === this.account && reply.status === 'ok' && reply.retcode === 0 ? object(reply.data) : {};
    } catch {
      return {};
    }
  }

  private async forwardAt(message: BoardMessage, query: ForwardLocation, signal: AbortSignal): Promise<Data[]> {
    const account = message.qq.account;
    const path = query.forwardPath ?? [];
    if (path.length > maxForwardDepth) throw new Error('Maximum nested forward depth reached');
    const visited = new Set<string>();
    let segment = message.qq.segments[query.segment];
    for (const hop of path) {
      const nodes = await this.forwardNodes(segment, account, visited, signal);
      const node = nodes[hop.node];
      if (!node) throw new Error('Forward node does not exist');
      segment = segmentsOf(node.content ?? node.message)[hop.segment];
    }
    return this.forwardNodes(segment, account, visited, signal);
  }

  private async forwardNodes(segment: QqMessage['segments'][number] | undefined, account: string, visited: Set<string>, signal: AbortSignal) {
    const value = segment?.data.id ?? segment?.data.resid;
    const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
    if (segment?.type !== 'forward' || typeof id !== 'string' || !id || id.length > 3000) {
      throw new Error('Selected segment does not provide a QQ forward ID');
    }
    if (visited.has(id)) throw new Error('QQ forward references itself');
    visited.add(id);
    let failure: unknown;
    for (const params of [{ id }, { message_id: id }]) {
      if (signal.aborted) break;
      try {
        const result = object(await this.queryAction('get_forward_msg', params, account, signal, 4500));
        const nodes = result.messages ?? result.message;
        if (Array.isArray(nodes)) return nodes.map(object);
      } catch (error) { failure = error; }
    }
    throw failure ?? new Error('OneBot did not return the forwarded messages');
  }

  private checkWrite(action: string, target: QqTarget, accountAction = false): SendResult | undefined {
    const code = this.config.readOnly ? 'QQ_READ_ONLY' :
      this.account !== target.account ? 'QQ_ACCOUNT_UNAVAILABLE' :
      !accountAction && !this.allows(target) ? 'QQ_TARGET_NOT_ALLOWED' :
      !qqId(target.peer) ? 'QQ_INVALID_TARGET' :
      this.ws?.readyState !== WebSocket.OPEN ? 'ONEBOT_NOT_CONNECTED' : undefined;
    if (code) return { status: 'FAILED_BEFORE_SEND', diagnostic: { action, stage: 'before-send', code } };
  }

  private async writeAction(action: string, params: Data, success: (data: Data) => SendResult | undefined,
    timeout?: number, rejectOnFailure = false): Promise<SendResult> {
    const started = Date.now();
    try {
      const reply = await this.action(action, params, timeout);
      const result = providerOk(reply) ? success(object(reply.data)) : undefined;
      if (result) return result;
      const retcode = typeof reply.retcode === 'number' ? reply.retcode : undefined;
      return {
        status: rejectOnFailure && reply.status === 'failed' && retcode !== undefined ? 'REJECTED' : 'UNKNOWN',
        retcode,
        diagnostic: {
          action, stage: 'provider', elapsedMs: Date.now() - started,
          code: reply.status === 'failed' ? 'PROVIDER_REPORTED_FAILURE' : 'UNCONFIRMED_PROVIDER_REPLY',
          providerStatus: providerText(reply.status),
          message: providerText(reply.message),
          wording: providerText(reply.wording),
        },
      };
    } catch (error) {
      const failure = error instanceof OneBotTransportError ? error : undefined;
      const beforeSend = failure?.code === 'ONEBOT_NOT_CONNECTED';
      return {
        status: beforeSend ? 'FAILED_BEFORE_SEND' : 'UNKNOWN',
        diagnostic: {
          action, stage: beforeSend ? 'before-send' : 'transport', elapsedMs: Date.now() - started,
          code: failure?.code ?? 'ONEBOT_ACTION_ERROR', message: failure?.message,
        },
      };
    }
  }

  async send(target: QqTarget, content: string | WireSegment[], debug = false): Promise<SendResult> {
    const action = target.kind === 'group' ? 'send_group_msg' : 'send_private_msg';
    if (debug && (target.kind !== 'private' || typeof content !== 'string' || !this.debugAllowed(target.account, target.peer))) {
      return { status: 'FAILED_BEFORE_SEND', diagnostic: { action, stage: 'before-send', code: 'QQ_DEBUG_NOT_ALLOWED' } };
    }
    const rejected = this.checkWrite(action, target, debug);
    if (rejected) return rejected;
    return this.writeAction(action, {
      [target.kind === 'group' ? 'group_id' : 'user_id']: numericId(target.peer),
      message: typeof content === 'string' ? [{ type: 'text', data: { text: content } }] : content,
    }, data => {
      const messageId = qqId(data.message_id, true);
      if (messageId) return { status: 'SENT', messageId };
    });
  }

  async manage(target: QqTarget, request: ManagementCommand | RequestDecision | ProviderUpload | ProviderMessageEffect): Promise<SendResult> {
    const { action, params } = request;
    const rejected = this.checkWrite(action, target, action === 'set_qq_profile' || action === 'set_online_status' || action === 'set_qq_avatar');
    if (rejected) return rejected;
    const fields = Object.fromEntries(Object.entries(params).map(([field, value]) =>
      [field, (field === 'group_id' || field === 'user_id' || field === 'message_id') && typeof value === 'string' ? numericId(value) : value]));
    return this.writeAction(action, fields, () => ({ status: 'APPLIED' }), action.startsWith('upload_') ? 30000 : 12000, true);
  }

  async sendForward(target: QqTarget, ids: string[], merged: boolean): Promise<SendResult> {
    const action = merged ? 'send_forward_msg' : target.kind === 'group' ? 'forward_group_single_msg' : 'forward_friend_single_msg';
    const rejected = this.checkWrite(action, target);
    if (rejected) return rejected;
    const address = { [target.kind === 'group' ? 'group_id' : 'user_id']: numericId(target.peer) };
    return this.writeAction(action, merged ?
      { ...address, message_type: target.kind, messages: ids.map(id => ({ type: 'node', data: { id: numericId(id) } })) } :
      { ...address, message_id: numericId(ids[0]) }, data => {
      const messageId = qqId(data.message_id, true);
      if (messageId) return { status: 'SENT', messageId, forwardId: typeof data.forward_id === 'string' ? data.forward_id : undefined };
    }, 12000);
  }

  async recall(target: QqTarget, id: string): Promise<SendResult> {
    const action = 'delete_msg';
    const rejected = this.checkWrite(action, target);
    if (rejected) return rejected;
    return this.writeAction(action, { message_id: numericId(id) }, () => ({ status: 'RECALLED', messageId: id }), undefined, true);
  }

  stop(): void {
    this.stopping = true;
    this.stoppingSignal.abort();
    clearTimeout(this.retry);
    this.ws?.terminate();
  }
}
