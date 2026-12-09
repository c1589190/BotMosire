import { createHash } from 'node:crypto';
import { qqId } from './onebot.js';
import type { SourceEvent } from './inbox.js';

export interface QqSignal {
  account: string;
  kind: 'notice' | 'request';
  type: string;
  subType?: string;
  user?: string;
  group?: string;
  messageId?: string;
  time?: number;
  flag?: string;
}

export function qqSignal(frame: Record<string, unknown>, account: string): SourceEvent | undefined {
  const kind = frame.post_type;
  if ((kind !== 'notice' && kind !== 'request') || qqId(frame.self_id) !== account) return;
  const rawType = frame[kind + '_type'];
  if (typeof rawType !== 'string' || !/^[a-z0-9_]{1,64}$/i.test(rawType)) return;
  const subType = typeof frame.sub_type === 'string' && /^[a-z0-9_]{1,64}$/i.test(frame.sub_type) ? frame.sub_type : undefined;
  const flag = kind === 'request' && typeof frame.flag === 'string' && frame.flag.length <= 2048 ? frame.flag : undefined;
  const signal: QqSignal = { account, kind, type: rawType, subType, user: qqId(frame.user_id), group: qqId(frame.group_id),
    messageId: qqId(frame.message_id, true), time: typeof frame.time === 'number' && Number.isSafeInteger(frame.time) ? frame.time : undefined,
    flag };
  const key = flag ? JSON.stringify([kind, rawType, flag]) :
    JSON.stringify([kind, rawType, subType, signal.user, signal.group, signal.messageId, signal.time, qqId(frame.operator_id)]);
  return { source: 'onebot-events:' + account, id: createHash('sha256').update(key).digest('hex'),
    text: 'QQ ' + kind + ' ' + rawType, signal, wake: false };
}
