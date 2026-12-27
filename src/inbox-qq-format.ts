import type { QqMessage } from './onebot.js';

export interface DisplayRow {
  text: string;
  qq?: QqMessage;
  source?: string;
  id?: string;
  sequence?: number;
  receivedAt?: number;
  quotedSequence?: number;
  quotePreview?: string;
  direction?: 'inbound' | 'outbound';
  attention?: 'direct' | 'ambient';
  remote?: boolean;
  count?: number;
  target?: '目标' | '引用目标';
}

// Only the renderer creates record boundaries and square-bracket markers.
export function literal(value: string): string {
  return value.replace(/\r\n|[\n\r\u0085\u2028\u2029]/gu, '↵')
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').replaceAll('[', '［').replaceAll(']', '］');
}

function label(value: unknown, limit = 24): string {
  if (typeof value !== 'string') return '';
  const chars = Array.from(literal(value).trim().replaceAll('：', ':'));
  return chars.length <= limit ? chars.join('') : chars.slice(0, limit - 1).join('') + '…';
}

export function stamp(ms: number | undefined, now: Date): string {
  if (!ms || ms < 0 || !Number.isFinite(new Date(ms).getTime())) return '';
  const at = new Date(ms);
  const two = (n: number) => String(n).padStart(2, '0');
  const date = at.toDateString() === now.toDateString() ? '' : `${two(at.getMonth() + 1)}-${two(at.getDate())} `;
  return `[${date}${two(at.getHours())}:${two(at.getMinutes())}] `;
}

type SegmentBody = Pick<DisplayRow, 'text' | 'quotedSequence' | 'quotePreview'> & { qq?: Pick<QqMessage, 'account' | 'segments' | 'replyId'> };

function senderLabel(qq: QqMessage, outbound: boolean, brief = false): string {
  if (outbound || qq.sender === qq.account) return '我';
  const name = (qq.kind === 'group' && label(qq.card)) || label(qq.nickname);
  if (qq.kind === 'private') return name && name !== '我' ? name : '对方';
  if (!name) return qq.sender;
  return brief && name !== '我' ? name : `${name}(${qq.sender})`;
}

export function quotePreview(qq: QqMessage, outbound: boolean, text: string): string {
  if (qq.recalled) return '已撤回';
  const who = senderLabel(qq, outbound, true);
  // Never expand a quote chain or copy media attributes into the excerpt.
  const plain = qq.segments?.length ? qq.segments.filter(s => s.type === 'text').map(s => String(s.data.text ?? '')).join('') : text;
  const chars = Array.from(literal(plain).trim());
  if (!chars.length) return who;
  return `${who}：${chars.slice(0, 20).join('')}${chars.length > 20 ? '…' : ''}`;
}

function quoteMarker(row: SegmentBody): string {
  if (!row.quotedSequence) return '[引用未收录]';
  return `[引用#${row.quotedSequence}${row.quotePreview ? ' ' + row.quotePreview : ''}]`;
}

// Confirmed local sends may carry a reply only in their original wire segments.
export function replyMessageId(qq: Pick<QqMessage, 'replyId' | 'segments'>): string | undefined {
  if (qq.replyId !== undefined) return qq.replyId;
  const id = qq.segments?.find(segment => segment.type === 'reply')?.data.id;
  if ((typeof id === 'string' || typeof id === 'number') && /^-?\d{1,24}$/.test(String(id))) return String(id);
}

function marker({ type, data }: QqMessage['segments'][number], i: number, row: SegmentBody): string {
  const qq = row.qq!;
  switch (type) {
    case 'at': {
      const target = String(data.qq);
      return target === qq.account ? '[@我]' : target === 'all' ? '[@全体]' : /^\d{1,24}$/.test(target) ? `[@${target}]` : '[@]';
    }
    case 'reply': return String(data.id) === replyMessageId(qq) ? quoteMarker(row) : '[引用未收录]';
    case 'image': return data.subType === 1 || data.subType === '1' ? `[表情包:${i}]` : `[图:${i}]`;
    case 'video': return `[视频:${i}]`;
    case 'record': return `[语音:${i}]`;
    case 'forward': return `[合并转发:${i}]`;
    case 'file': {
      const name = label(data.name ?? data.file_name, 48);
      return `[文件:${i}${name && !/[/\\]|rkey|:|\?/i.test(name) ? ' ' + name : ''}]`;
    }
    case 'face': return /^\d{1,8}$/.test(String(data.id)) ? `[表情:${data.id}]` : '[表情]';
    case 'json': case 'xml': case 'card': return '[卡片]';
    default: return /^[a-z_]{1,24}$/.test(type) ? `[段:${type}]` : '[未知段]';
  }
}

function body(row: SegmentBody, budget: number): string {
  const qq = row.qq;
  const parts: string[] = [];
  let omitted = 0;
  let notice = -1;
  function text(value: string) {
    const chars = Array.from(literal(value));
    const shown = Math.min(budget, chars.length);
    parts.push(chars.slice(0, shown).join(''));
    budget -= shown;
    omitted += chars.length - shown;
    if (omitted && notice < 0) notice = parts.push('') - 1;
  }
  if (!qq?.segments?.length) text(row.text);
  else qq.segments.forEach((seg, i) => {
    if (seg.type === 'text') text(String(seg.data.text ?? ''));
    else parts.push(marker(seg, i, row));
  });
  if (omitted) parts[notice] = `…[省略${omitted}字]`;
  return parts.join('');
}

export function forwardLine(entry: { node: number; time?: number; nickname?: string; sender?: string },
  segments: QqMessage['segments'], account: string, now: Date): string {
  const name = label(entry.nickname);
  const who = name && entry.sender ? `${name}(${entry.sender})` : name || entry.sender || '未知';
  return `${stamp(entry.time && entry.time * 1000, now)}节点${entry.node} ${who}：` +
    body({ qq: { account, segments }, text: '' }, 120);
}

function header(row: DisplayRow): string {
  const qq = row.qq;
  const title = qq ? `QQ ${qq.account} ${qq.kind === 'group' ? '群' : '私聊'} ${qq.peer}` : literal(row.source ?? '系统');
  return `[${title}]${row.count ? ` ${row.count}条` : ''}`;
}

function line(row: DisplayRow, budget: number, now: Date): string {
  const { qq, sequence, attention } = row;
  const time = stamp(qq?.sentAt, now) || stamp(row.receivedAt, now);
  const local = sequence ? `#${sequence} ` : '';
  if (!qq) return `${time}${local}${literal(row.id ?? '')}：${body(row, budget)}`;
  const sender = senderLabel(qq, row.direction === 'outbound');
  const auto = attention === 'direct' ? ' [自动·对话对象，按需跟进]' : attention === 'ambient' ? ' [自动·群聊背景，默认静默]' : '';
  const remote = row.remote ? `平台ID:${qq.messageId} ` : '';
  const flags = (row.target ? `[${row.target}]` : '') + (qq.recalled ? '[已撤回]' : '') +
    (qq.mentioned && !qq.segments?.some(s => s.type === 'at' && String(s.data.qq) === qq.account) ? '[@我]' : '') +
    (qq.replyId && !qq.segments?.some(s => s.type === 'reply') ? quoteMarker(row) : '');
  return `${time}${local}${remote}${sender}${auto}：${flags}${qq.recalled ? '' : body(row, budget)}`;
}

// Allocate the shortest bodies first, then split the remainder between long rows.
function budgets(rows: DisplayRow[], limit: number, total: number): number[] {
  const result = rows.map(() => limit);
  if (limit * rows.length <= total) return result;
  const demands = rows.map(({ qq, text }, i) => {
    if (!qq) return { i, size: rows[i].count ? limit : 0 };
    if (qq.recalled) return { i, size: 0 };
    const value = qq.segments?.length ? qq.segments.map(s => s.type === 'text' ? String(s.data.text ?? '') : '').join('') : text;
    return { i, size: Math.min(limit, Array.from(value.slice(0, limit * 2)).length) };
  }).sort((a, b) => a.size - b.size);
  demands.forEach(({ i, size }, index) => {
    result[i] = Math.min(size, Math.floor(total / (rows.length - index)));
    total -= result[i];
  });
  return result;
}

export function renderRows(rows: DisplayRow[], now = new Date(), limit = 120, total = Infinity): string {
  const lines: string[] = [];
  const allocated = budgets(rows, limit, total);
  const shown = new Set<number>();
  let previous: string | undefined;
  for (const [i, row] of rows.entries()) {
    const title = header(row);
    if (previous !== title) {
      if (previous) lines.push('');
      lines.push(title);
      previous = title;
    }
    // Immediate plugin/system events have no guaranteed full-text retrieval path.
    const fullEvent = !row.qq && !row.count && Number.isFinite(total);
    const brief = row.quotedSequence && shown.has(row.quotedSequence);
    lines.push(line(brief ? { ...row, quotePreview: undefined } : row, fullEvent ? Infinity : allocated[i], now));
    if (row.sequence) shown.add(row.sequence);
  }
  return lines.join('\n');
}
