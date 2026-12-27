import type { Batch } from './inbox.js';
import { renderRows } from './inbox-qq-format.js';

// Explicit allowlist: never spread Batch across the host boundary.
export interface InboxDelivery {
  presentation: 1;
  id: string;
  sessionId: string;
  acceptedAt: string | null;
  recovery?: number;
  debug?: { expiresAt: number };
  content: string;
  fallback: string;
}

export function inboxDelivery(batch: Batch, transport: 'native' | 'mcp' = 'native', now = new Date()): InboxDelivery {
  const { id, sessionId, acceptedAt, recovery, debug, low, messages } = batch;
  let content: string;
  if (debug) {
    const tool = transport === 'mcp' ? 'mcp__botmosire__debug_reply' : 'bm_debug_reply';
    content = `[Debug] 请通过 ${tool} 回复，requestId=${debug.requestId}\n${messages[0].text}`;
  } else if (low) {
    const omitted = low.totalConversations - low.conversations.length;
    const mentions = low.mentions === 0 ? '无直接点名' : `直接点名 ${low.mentions} 条`;
    content = `[Inbox 低优先级摘要 · ${low.count}条 · ${low.totalConversations}个会话 · ${mentions}]\n批次 ${id}\n` +
      renderRows(low.conversations, now, 120, 2000) + (omitted ? `\n…（另有 ${omitted} 个会话未显示）` : '');
  } else {
    content = renderRows(messages, now, 800, 6000);
  }
  return { presentation: 1, id, sessionId, acceptedAt, recovery,
    debug: debug && { expiresAt: debug.expiresAt },
    content: (recovery ? `恢复 Inbox 原批次${low ? '' : ' ' + id}。\n` : '') + content,
    fallback: `BotMosire 收件箱批次 ${id} 有新消息。本次仅通知，已省略预览。` };
}
