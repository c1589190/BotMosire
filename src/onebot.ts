import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import WebSocket from 'ws';
import type { SourceEvent } from './inbox.js';

type Data = Record<string, unknown>;
export interface QqTarget { account: string; kind: 'private' | 'group'; peer: string }
export interface QqMessage extends QqTarget {
  messageId: string;
  sender: string;
  segments: { type: string; data: Data }[];
  mentioned: boolean;
  replyId?: string;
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
  return {
    source: 'onebot:' + account, id: [kind, peer, messageId].join(':'),
    text: segments.map(s => s.type === 'text' ? String(s.data.text ?? '') :
      s.type === 'at' ? '[at ' + String(s.data.qq ?? '') + ']' : '[' + s.type + ']').join('').slice(0, 16000),
    qq: { account, kind, peer, sender, messageId, segments, mentioned, replyId },
    wake: kind === 'private' || mentioned, readyAt: Date.now() + (mentioned ? 0 : settleMs),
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
      handshakeTimeout: 5000, maxPayload: 1024 * 1024,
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

  async send(target: QqTarget, text: string): Promise<SendResult> {
    if (this.config.readOnly || !this.account || target.account !== this.account ||
        !this.allows(target) || this.ws?.readyState !== WebSocket.OPEN || !qqId(target.peer)) {
      return { status: 'FAILED_BEFORE_SEND' };
    }
    const peer = Number.isSafeInteger(Number(target.peer)) ? Number(target.peer) :
      (JSON as typeof JSON & { rawJSON(text: string): unknown }).rawJSON(target.peer);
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
    clearTimeout(this.retry);
    this.ws?.terminate();
  }
}
