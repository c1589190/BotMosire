import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { QqTarget } from './onebot.js';

export interface WireSegment { type: string; data: Record<string, unknown> }
export type MessagePart = { type: 'text' | 'image' | 'face' | 'at' | 'reply' | 'record' | 'video'; value: string };
export interface MessageIntent {
  operation: string;
  sequence?: number;
  account?: string;
  kind?: QqTarget['kind'];
  peer?: string;
  parts: MessagePart[];
  sticker?: string | false;
}

const maxFile = 8 * 1024 * 1024;
const fileTypes = new Set(['image', 'record', 'video']);

export function checkOperation(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(value)) throw new Error('Invalid QQ operation ID');
  return value;
}

export function checkId(value: unknown): string {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,23}$/.test(value)) throw new Error('Invalid QQ account or target ID');
  return value;
}

export function checkSequence(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('Invalid local message sequence');
  return value;
}

export function checkMessage(input: Record<string, unknown>): MessageIntent {
  const operation = checkOperation(input.operation);
  const sequence = input.sequence === undefined ? undefined : checkSequence(input.sequence);
  const account = input.account === undefined ? undefined : checkId(input.account);
  const kind = input.kind;
  const peer = input.peer === undefined ? undefined : checkId(input.peer);
  if (sequence !== undefined ? account !== undefined || kind !== undefined || peer !== undefined :
    (kind !== 'group' && kind !== 'private') || !peer) throw new Error('Provide a message sequence or a QQ conversation');
  if (input.text !== undefined && input.parts !== undefined) throw new Error('Choose text or message parts');
  const raw = input.parts ?? [{ type: 'text', value: input.text }];
  if (!Array.isArray(raw) || !raw.length || raw.length > 16) throw new Error('Expected one to sixteen QQ message parts');
  const parts: MessagePart[] = raw.map((part: Partial<MessagePart> | null) => {
    if (!part || typeof part.value !== 'string' || !part.value.trim() || part.value.length > 2000) {
      throw new Error('Invalid QQ message part');
    }
    if (part.type === 'text' || (part.type === 'face' && /^\d{1,5}$/.test(part.value)) ||
        (part.type === 'reply' && /^\d+$/.test(part.value) && Number.isSafeInteger(Number(part.value)) && +part.value > 0) ||
        (part.type === 'at' && (part.value === 'all' || /^[1-9][0-9]{0,23}$/.test(part.value))) ||
        (part.type && fileTypes.has(part.type) && isAbsolute(part.value))) return part as MessagePart;
    throw new Error('Invalid QQ part type or value');
  });
  if (parts.slice(1).some(part => part.type === 'reply') || parts.every(part => part.type === 'reply')) {
    throw new Error('A native quote must be the first part and accompany message content');
  }
  const { sticker } = input;
  if (sticker !== undefined && sticker !== false && (typeof sticker !== 'string' || !sticker.trim() || sticker.length > 128 ||
      !parts.some(p => p.type === 'text') || parts.some(p => !['text','at','reply'].includes(p.type)))) {
    throw new Error('Expected a non-empty sticker tag with text or sticker:false');
  }
  return { operation, sequence, account, kind: kind as MessageIntent['kind'], peer, parts, sticker };
}

export async function prepareParts(parts: MessagePart[], resolveQuote: (sequence: number) => Promise<string>) {
  const wire: WireSegment[] = [];
  const history: WireSegment[] = [];
  let bytesRead = 0;
  for (const { type, value } of parts) {
    if (fileTypes.has(type)) {
      const file = await encodeLocalFile(value, maxFile - bytesRead);
      bytesRead += file.size;
      wire.push({ type, data: { file: file.payload } });
      history.push({ type, data: { sha256: file.sha256, size: file.size } });
      continue;
    }
    const data = type === 'text' ? { text: value } : type === 'at' ? { qq: value } :
      { id: type === 'reply' ? await resolveQuote(Number(value)) : Number(value) };
    const segment = { type, data };
    wire.push(segment);
    history.push(segment);
  }
  return { wire, history, text: parts.map(part => part.type === 'text' ? part.value : '[' + part.type + ']').join(' ') };
}


export async function encodeLocalFile(path: string, limit = maxFile) {
  const { bytes, ...info } = await readLocalFile(path, limit);
  return { ...info, payload: 'base64://' + bytes.toString('base64') };
}

export async function readLocalFile(path: string, limit = maxFile) {
  if (!isAbsolute(path)) throw new Error('QQ attachments require an absolute local path');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size || stat.size > limit) throw new Error('Invalid QQ attachment size or file type');
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead: count } = await file.read(buffer, length, buffer.length - length);
      if (!count) break;
      length += count;
    }
    if (length !== stat.size) throw new Error('QQ attachment changed while reading');
    const bytes = buffer.subarray(0, length);
    return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, bytes };
  } finally {
    await file.close();
  }
}
