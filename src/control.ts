import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { debugIdPattern } from './debug.js';
import { writeJson } from './local.js';
import type { PanelFilter, PanelRequest, InboxSelection, ScopeSelection } from './inbox-panel.js';
import type { HistoryQuery } from './message-board.js';

export interface ImageQuery { sequence: number; segment: number; node?: number; imageSegment?: number; part?: number }
export interface ForwardQuery { sequence: number; segment: number; offset: number; limit: number }
export interface VoiceQuery { sequence: number; segment: number }

export type Command =
  | ['publish', string, string]
  | ['tool', 'mock.info']
  | ['debug-ask', string, string, number]
  | ['debug-reply', string, string]
  | ['qq-recent', number]
  | ['qq-directories']
  | ['qq-reply', string, number, string]
  | ['qq-send', string, 'private' | 'group', string, string]
  | ['qq-history', HistoryQuery]
  | ['qq-quote', number, number]
  | ['qq-image', ImageQuery]
  | ['qq-forward', ForwardQuery]
  | ['qq-voice' | 'qq-transcribe', VoiceQuery]
  | ['inbox-panel', PanelRequest]
  | ['inbox-ack', InboxSelection]
  | ['inbox-ack-scope', ScopeSelection]
  | ['upgrade-reload-bridge', string]
  | ['agent-start' | 'agent-stop' | 'finish' | 'dsh-cancel'];

export type Reply = { ok: true; value: unknown } | { ok: false; error: string };
export const requestPattern = /^([a-f0-9-]{36})\.request$/;

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function qqPeer(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{0,23}$/.test(value);
}

const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function panelFilter(value: Record<string, unknown>): PanelFilter | undefined {
  const { source, kind, peer, priority, mentionsOnly, batchId } = value;
  if (source !== undefined && (typeof source !== 'string' || !source.trim() || source.length > 256)) return;
  if (kind !== undefined && kind !== 'private' && kind !== 'group') return;
  if (peer !== undefined && !qqPeer(peer)) return;
  if (priority !== undefined && priority !== 'low' && priority !== 'immediate') return;
  if (mentionsOnly !== undefined && typeof mentionsOnly !== 'boolean') return;
  if (batchId !== undefined && (typeof batchId !== 'string' || !uuidPattern.test(batchId))) return;
  return { source, kind, peer, priority, mentionsOnly, batchId };
}

function indexes(value: unknown, max: number, count = 100): value is number[] | undefined {
  return value === undefined || (Array.isArray(value) && value.length > 0 && value.length <= count && value.every(n => integer(n, 1, max)));
}

export function validateCommand(value: unknown): Command {
  if (!Array.isArray(value)) throw new Error('Invalid command');
  const [action, id, body] = value;
  if (action === 'upgrade-reload-bridge' && value.length === 2 && typeof id === 'string' && uuidPattern.test(id)) return [action, id];
  if ((action === 'debug-ask' || action === 'debug-reply') && typeof id === 'string' && debugIdPattern.test(id) &&
      typeof body === 'string' && body.trim()) {
    if (action === 'debug-ask' && value.length === 4 && Buffer.byteLength(body) <= 4096 &&
        Number.isSafeInteger(value[3]) && value[3] >= 1 && value[3] <= 600) {
      return [action, id, body, value[3]];
    }
    if (action === 'debug-reply' && value.length === 3 && Buffer.byteLength(body) <= 65536) return [action, id, body];
  }
  if (action === 'qq-recent' && value.length === 2 && Number.isSafeInteger(id) && id >= 1 && id <= 30) return [action, id];
  if (action === 'qq-directories' && value.length === 1) return [action];
  if (action === 'inbox-panel' && value.length === 2 && integer(id, 1, 100)) return [action, { limit: id }];
  if (action === 'inbox-ack' && value.length === 2 && typeof id === 'string' && uuidPattern.test(id)) return [action, { revision: id }];
  if ((action === 'inbox-panel' || action === 'inbox-ack-scope') && value.length === 2 && id && typeof id === 'object' && !Array.isArray(id)) {
    const filter = panelFilter(id);
    const { limit = 20, cursor, through } = id;
    if (filter && action === 'inbox-ack-scope' && integer(through, 0)) return [action, { ...filter, through }];
    if (filter && action === 'inbox-panel' && integer(limit, 1, 100) && (cursor === undefined ||
        (typeof cursor === 'string' && /^\d{1,16}:[01]:\d{1,16}$/.test(cursor) && cursor.split(':').every(part => integer(Number(part), 0))))) {
      return [action, { ...filter, limit, cursor }];
    }
  }
  if (action === 'inbox-ack' && value.length === 2 && id && typeof id === 'object' && !Array.isArray(id)) {
    const { revision, indices, sequences, rangeFrom, rangeTo } = id;
    if (revision === undefined && indices === undefined && rangeFrom === undefined && rangeTo === undefined &&
        indexes(sequences, Number.MAX_SAFE_INTEGER, 1000) && sequences !== undefined) return [action, { sequences }];
    if (typeof revision === 'string' && uuidPattern.test(revision) && indexes(indices, 100) && indexes(sequences, Number.MAX_SAFE_INTEGER) &&
        (rangeFrom === undefined || integer(rangeFrom, 1, 100)) && (rangeTo === undefined || integer(rangeTo, 1, 100))) {
      return [action, { revision, indices, sequences, rangeFrom, rangeTo }];
    }
  }
  if (action === 'qq-quote' && value.length === 3 && integer(id, 1) && integer(body, 0, 10)) return [action, id, body];
  if (action === 'qq-history' && value.length === 2 && id && typeof id === 'object' && !Array.isArray(id)) {
    const { account, kind, peer, limit = 20, before, after } = id;
    if (qqPeer(account) && qqPeer(peer) && (kind === 'group' || kind === 'private') && integer(limit, 1, 30) &&
        (before === undefined || integer(before, 1)) && (after === undefined || integer(after, 0)) &&
        (before === undefined || after === undefined)) return [action, { account, kind, peer, limit, before, after }];
  }
  if ((action === 'qq-image' || action === 'qq-forward') && value.length === 2 && id && typeof id === 'object' && !Array.isArray(id)) {
    const { sequence, segment, node, imageSegment, part, offset = 0, limit = 15 } = id;
    if (integer(sequence, 1) && integer(segment, 0, 79)) {
      if (action === 'qq-image' && (node === undefined || integer(node, 0)) &&
          (imageSegment === undefined || (node !== undefined && integer(imageSegment, 0, 79))) &&
          (part === undefined || integer(part, 1, 24))) return [action, { sequence, segment, node, imageSegment, part }];
      if (action === 'qq-forward' && integer(offset, 0) && integer(limit, 1, 30)) return [action, { sequence, segment, offset, limit }];
    }
  }
  if ((action === 'qq-voice' || action === 'qq-transcribe') && value.length === 2 && id && typeof id === 'object' && !Array.isArray(id)) {
    if (integer(id.sequence, 1) && integer(id.segment, 0, 79)) return [action, { sequence: id.sequence, segment: id.segment }];
  }
  const operationOk = typeof id === 'string' && /^[a-zA-Z0-9_.:-]{1,100}$/.test(id);
  const textOk = (text: unknown): text is string => typeof text === 'string' && text.trim().length > 0 && text.length <= 2000;
  if (action === 'qq-reply' && value.length === 4 && operationOk && Number.isSafeInteger(body) && body > 0 && textOk(value[3])) {
    return [action, id, body, value[3]];
  }
  if (action === 'qq-send' && value.length === 5 && operationOk && (body === 'private' || body === 'group') &&
      typeof value[3] === 'string' && /^[1-9][0-9]{0,23}$/.test(value[3]) && textOk(value[4])) {
    return [action, id, body, value[3], value[4]];
  }
  if (value.length === 3 && action === 'publish' &&
      typeof id === 'string' && id.length > 0 && id.length <= 256 &&
      typeof body === 'string' && body.length > 0 && body.length <= 16000) {
    return [action, id, body];
  }
  if (value.length === 2 && action === 'tool' && id === 'mock.info') return [action, id];
  if (value.length === 1 && (action === 'agent-start' || action === 'agent-stop' || action === 'finish' || action === 'dsh-cancel')) {
    return [action];
  }
  throw new Error('Invalid command arguments');
}

export function readStatus(dir: string): unknown {
  return JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'));
}

export async function submit(dir: string, command: Command): Promise<unknown> {
  const status = readStatus(dir) as { instance: string; state: string };
  if (status.state !== 'running' || !/^[a-f0-9-]{36}$/.test(status.instance)) {
    throw new Error('Runtime is not running');
  }
  const id = randomUUID();
  const channel = join(dir, `control-${status.instance}`);
  const request = join(channel, `${id}.request`);
  const response = join(channel, `${id}.response`);
  writeJson(request, command);
  try {
    const timeout = command[0] === 'qq-transcribe' ? 70000 : command[0] === 'qq-image' || command[0] === 'qq-voice' ? 35000 :
      command[0] === 'qq-forward' ? 18000 : 10000;
    const expires = Date.now() + timeout;
    while (Date.now() < expires) {
      let reply: Reply;
      try {
        reply = JSON.parse(readFileSync(response, 'utf8')) as Reply;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await delay(50);
        continue;
      }
      if (!reply.ok) throw new Error(reply.error);
      return reply.value;
    }
    throw new Error('Runtime did not reply. The command outcome is unknown.');
  } finally {
    rmSync(request, { force: true });
    rmSync(response, { force: true });
  }
}
