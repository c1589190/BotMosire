import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import WebSocket from 'ws';
import type { ForwardQuery, ImageQuery, VoiceQuery } from './control.js';
import type { SourceEvent } from './inbox.js';
import type { BoardMessage } from './message-board.js';
import { fetchQqImage, openQqImage } from './qq-image.js';
import { fetchQqVoice, prepareVoice, transcribeVoice } from './qq-voice.js';

type Data = Record<string, unknown>;
export interface QqTarget { account: string; kind: 'private' | 'group'; peer: string }
export interface QqMessage extends QqTarget {
  messageId: string;
  sender: string;
  segments: { type: string; data: Data }[];
  mentioned: boolean;
  replyId?: string;
  sentAt?: number;
}
interface Config {
  url: string;
  token?: string;
  account?: string;
  peers?: string[];
  readOnly?: boolean;
  settleMs: number;
}
export type SendResult = { status: 'SENT' | 'UNKNOWN' | 'FAILED_BEFORE_SEND'; messageId?: string };

function object(value: unknown): Data {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Data : {};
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

function segmentsOf(input: unknown): QqMessage['segments'] {
  if (Array.isArray(input)) return input.slice(0, 80).flatMap(item => {
    const s = object(item);
    if (typeof s.type !== 'string') return [];
    const data = Object.fromEntries(Object.entries(object(s.data)).slice(0, 16).flatMap<[string, unknown]>(([key, value]) =>
      typeof value === 'string' ? [[key, value.slice(0, 3000)]] :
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
      return at >= 1 ? [[field.slice(0, at), decode(field.slice(at + 1)).slice(0, 3000)]] : [];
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

export function oneBotEvent(frame: Data, account: string, settleMs = 0): SourceEvent | undefined {
  if (frame.post_type !== 'message' || qqId(frame.self_id) !== account) return;
  const kind = frame.message_type;
  if (kind !== 'private' && kind !== 'group') return;
  const sender = qqId(frame.user_id);
  const peer = kind === 'group' ? qqId(frame.group_id) : sender;
  const messageId = qqId(frame.message_id, true);
  if (!sender || sender === account || !peer || !messageId) return;
  const segments = segmentsOf(frame.message ?? frame.raw_message);
  const mentioned = segments.some(s => s.type === 'at' && qqId(s.data.qq) === account);
  const replyId = qqId(segments.find(s => s.type === 'reply')?.data.id, true);
  const sentAt = typeof frame.time === 'number' && frame.time > 0 && Number.isSafeInteger(frame.time * 1000) ? frame.time * 1000 : undefined;
  return {
    source: 'onebot:' + account, id: [kind, peer, messageId].join(':'),
    text: segmentText(segments, 16000),
    qq: { account, kind, peer, sender, messageId, segments, mentioned, replyId, sentAt },
    wake: kind === 'private' || mentioned, readyAt: Date.now() + (mentioned ? 0 : settleMs),
    priority: kind === 'group' && !mentioned ? 'low' : undefined,
  };
}

function readConfig(path: string): Config {
  const info = lstatSync(path);
  if (!info.isFile() || (info.mode & 0o077) || info.uid !== process.getuid?.() || info.size > 16384) {
    throw new Error('OneBot configuration must be an owner-only regular file');
  }
  const raw = object(JSON.parse(readFileSync(path, 'utf8')));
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
  private readonly config: Config;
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
  private connections = 0;
  private fault: string | null = null;

  constructor(path: string) {
    this.config = readConfig(path);
    this.connect();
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
      const event = oneBotEvent(frame, this.account, this.config.settleMs);
      if (!event?.qq) return;
      this.observed++;
      if (!this.allows(event.qq)) return;
      if (this.queue.length >= 128) { this.dropped++; return; }
      this.queue.push(event);
    });
    socket.once('close', () => {
      if (heartbeat) clearInterval(heartbeat);
      this.account = undefined;
      for (const entry of this.pending.values()) entry.settle(new Error('OneBot disconnected'));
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

  private action(action: string, params: Data = {}): Promise<Data> {
    const ws = this.ws;
    if (ws?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('OneBot not connected'));
    const echo = randomUUID();
    const frame = JSON.stringify({ action, params, echo });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle(new Error('OneBot action timed out')), 4500);
      const settle: Pending['settle'] = (error, reply) => {
        clearTimeout(timer);
        this.pending.delete(echo);
        if (error) reject(error);
        else resolve(reply ?? {});
      };
      this.pending.set(echo, { settle });
      ws.send(frame, error => { if (error) settle(new Error('OneBot write failed')); });
    });
  }

  events(): SourceEvent[] { return this.queue.slice(0, 8); }
  confirm(count: number): void { this.queue.splice(0, count); }

  status() {
    return { kind: 'onebot11', ready: !!this.account, account: this.account, observed: this.observed,
      buffered: this.queue.length, dropped: this.dropped, connections: this.connections,
      readOnly: this.config.readOnly, fault: this.fault };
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

  async forward(message: BoardMessage, query: ForwardQuery) {
    this.assertReadable(message.qq);
    const nodes = await this.forwardNodes(message.qq.segments[query.segment]);
    const entries = nodes.slice(query.offset, query.offset + query.limit).map((node, index) => {
      const segments = segmentsOf(node.content ?? node.message);
      const sender = object(node.sender);
      return { node: query.offset + index, sender: qqId(sender.user_id ?? node.user_id),
        nickname: typeof sender.nickname === 'string' ? sender.nickname.slice(0, 100) : undefined,
        time: typeof node.time === 'number' ? node.time : undefined, text: segmentText(segments, 3200),
        images: segments.flatMap((segment, imageSegment) => segment.type === 'image' ? [imageSegment] : []) };
    });
    const nextOffset = query.offset + entries.length;
    return { sequence: message.sequence, segment: query.segment, total: nodes.length, entries,
      nextOffset: nextOffset < nodes.length ? nextOffset : null };
  }

  async image(dir: string, message: BoardMessage, query: ImageQuery) {
    const qq = message.qq;
    this.assertReadable(qq);
    const locator = JSON.stringify([message.sequence, query.segment, query.node, query.imageSegment]);
    return openQqImage(dir, locator, query.part, async () => {
      const deadline = AbortSignal.any([this.stoppingSignal.signal, AbortSignal.timeout(16500)]);
      let segment: QqMessage['segments'][number] | undefined = qq.segments[query.segment];
      if (query.node !== undefined) {
        const node = (await this.forwardNodes(segment))[query.node];
        if (!node) throw new Error('Forward node does not exist');
        const segments = segmentsOf(node.content ?? node.message);
        segment = query.imageSegment === undefined ? segments.find(item => item.type === 'image') : segments[query.imageSegment];
      }
      if (segment?.type !== 'image') throw new Error('Selected QQ segment is not an image');
      const stored = await fetchQqImage(segment.data.url ?? segment.data.file, deadline);
      if (stored) return stored;
      if (query.node === undefined && !deadline.aborted) {
        const candidate = await this.refreshSegment(qq, query.segment);
        if (candidate?.type === 'image') {
          const image = await fetchQqImage(candidate.data.url ?? candidate.data.file, deadline);
          if (image) return image;
        }
      }
      if (typeof segment.data.file === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.+~-]{0,511}$/.test(segment.data.file) && !deadline.aborted) {
        const file = await this.readAction('get_image', { file: segment.data.file });
        const content = typeof file.base64 === 'string' ? `base64://${file.base64}` : undefined;
        return fetchQqImage(file.url ?? content ?? file.file, deadline);
      }
    }, this.stoppingSignal.signal);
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

  private async refreshSegment(qq: QqMessage, segment: number) {
    const message = await this.readAction('get_msg', { message_id: numericId(qq.messageId) });
    const peer = qq.kind === 'group' ? message.group_id : message.user_id ?? object(message.sender).user_id;
    if ((message.message_id !== undefined && qqId(message.message_id, true) !== qq.messageId) ||
        (message.message_type !== undefined && message.message_type !== qq.kind) ||
        (peer !== undefined && qqId(peer) !== qq.peer)) return;
    return segmentsOf(message.message ?? message.raw_message)[segment];
  }

  private assertReadable(target: QqTarget): void {
    if (!this.account || this.account !== target.account || !this.allows(target)) {
      throw new Error('OneBot account or conversation unavailable for media');
    }
  }

  private async readAction(action: string, params: Data): Promise<Data> {
    if (!this.account) return {};
    const account = this.account;
    try {
      const reply = await this.action(action, params);
      return account === this.account && reply.status === 'ok' && reply.retcode === 0 ? object(reply.data) : {};
    } catch {
      return {};
    }
  }

  private async forwardNodes(segment: QqMessage['segments'][number] | undefined): Promise<Data[]> {
    const value = segment?.data.id ?? segment?.data.resid;
    const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
    if (segment?.type !== 'forward' || typeof id !== 'string' || !id || id.length > 3000) {
      throw new Error('Selected segment does not provide a QQ forward ID');
    }
    const result = await this.readAction('get_forward_msg', { id });
    const nodes = result.messages ?? result.message;
    if (Array.isArray(nodes)) return nodes.map(object);
    const fallback = await this.readAction('get_forward_msg', { message_id: id });
    const alternate = fallback.messages ?? fallback.message;
    if (Array.isArray(alternate)) return alternate.map(object);
    throw new Error('OneBot did not return the forwarded messages');
  }

  async send(target: QqTarget, text: string): Promise<SendResult> {
    if (this.config.readOnly || !this.account || target.account !== this.account ||
        !this.allows(target) || this.ws?.readyState !== WebSocket.OPEN || !qqId(target.peer)) {
      return { status: 'FAILED_BEFORE_SEND' };
    }
    const peer = numericId(target.peer);
    try {
      const reply = await this.action(target.kind === 'group' ? 'send_group_msg' : 'send_private_msg', {
        [target.kind === 'group' ? 'group_id' : 'user_id']: peer, message: [{ type: 'text', data: { text } }],
      });
      const messageId = qqId(object(reply.data).message_id, true);
      return reply.status === 'ok' && reply.retcode === 0 && messageId ?
        { status: 'SENT', messageId } : { status: 'UNKNOWN' };
    } catch {
      return { status: 'UNKNOWN' };
    }
  }

  stop(): void {
    this.stopping = true;
    this.stoppingSignal.abort();
    clearTimeout(this.retry);
    this.ws?.terminate();
  }
}
