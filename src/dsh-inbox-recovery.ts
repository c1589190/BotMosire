import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson } from './local.js';

const rejection = /^Content Exists Risk(?:\s*\(request_id:\s*[^)\r\n]+\))?$/i;
const suffix = '-content-risk-fallback';
const nativeContext = new Set(['runtime-context', 'skill-catalog', 'time-context']);

export interface InboxPause {
  batchId: string;
  reason: 'CONTENT_RISK';
  at: number;
}

const pausePath = (dir: string) => join(dir, 'dsh-inbox-pause.json');

export function readInboxPause(dir: string): InboxPause | undefined {
  try {
    const pause = JSON.parse(readFileSync(pausePath(dir), 'utf8')) as InboxPause;
    if (pause?.reason !== 'CONTENT_RISK' || !/^[a-f0-9-]{36}$/.test(pause.batchId) ||
        !Number.isSafeInteger(pause.at)) throw new Error('Invalid DSH Inbox pause');
    return pause;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function saveInboxPause(dir: string, pause: InboxPause): void {
  writeJson(pausePath(dir), pause);
}

export function clearInboxPause(dir: string): void {
  rmSync(pausePath(dir), { force: true });
}

interface RecoveryEvent {
  seq: number;
  type: string;
  data: {
    turn?: number;
    step?: number;
    id?: string;
    source?: { kind?: string; batchId?: string; contentRiskFallback?: boolean };
  };
  surfaceOp?: string | { op: string; startSeq: number; endSeq: number };
  sourceEventSeqs?: readonly number[];
}

export interface RecoverySession {
  seq: number;
  eventAt?(seq: number): RecoveryEvent | undefined;
  surface?: { nodes: readonly number[] };
  append?(type: 'user/message', data: object, options: object): { seq: number };
}

interface RequestFailure {
  provider: string;
  turn: number;
  step: number;
  signal?: AbortSignal;
  failure?: { status?: number; code?: string; message?: string };
}

type RequestAction = { kind: 'retry' } | undefined;

function currentPreview(session: RecoverySession, turn: number, batchId: string) {
  if (!session.eventAt || !session.surface || !session.append) return;
  const id = `botmosire-${batchId}`;
  let original: RecoveryEvent | undefined;
  let replacement: RecoveryEvent | undefined;
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    const event = session.eventAt(seq);
    if (!event) return;
    if (event.type === 'step/start') {
      if (event.data.turn !== turn || event.data.step !== 1 || !original) return;
      if (!session.surface.nodes.includes((replacement ?? original).seq)) return;
      if (replacement) {
        const op = replacement.surfaceOp;
        if (typeof op !== 'object' || op.op !== 'replace' || op.startSeq !== original.seq ||
            op.endSeq !== original.seq || replacement.sourceEventSeqs?.length !== 1 ||
            replacement.sourceEventSeqs[0] !== original.seq || session.surface.nodes.includes(original.seq)) return;
      }
      return { original, replacement };
    }
    if (['turn/start', 'step/end', 'assistant/message', 'tool/call'].includes(event.type)) return;
    if (event.type !== 'user/message') continue;
    const source = event.data.source;
    if (source?.kind && nativeContext.has(source.kind)) continue;
    if (source?.kind !== 'botmosire-inbox' || source.batchId !== batchId) return;
    if (source.contentRiskFallback) {
      if (replacement || event.data.id !== id + suffix) return;
      replacement = event;
    } else {
      if (original || event.data.id !== id || event.surfaceOp !== 'append') return;
      original = event;
    }
  }
}

export async function recoverInboxRequest(
  request: RequestFailure,
  resolveBatch: () => { session: RecoverySession; batchId: string; flush(): Promise<boolean> } | undefined,
  pause: (value: InboxPause) => void,
  next: () => Promise<RequestAction>,
): Promise<RequestAction> {
  const { provider, turn, step, signal, failure } = request;
  if (provider !== 'deepseek-official' || step !== 1 || signal?.aborted || failure?.status !== 400 ||
      failure.code !== 'INVALID_REQUEST' || !rejection.test(failure.message ?? '')) return next();
  try {
    const batch = resolveBatch();
    if (batch) {
      const { session, batchId } = batch;
      const preview = currentPreview(session, turn, batchId);
      if (preview?.replacement) {
        pause({ batchId, reason: 'CONTENT_RISK', at: Date.now() });
        return;
      }
      if (preview && session.append && session.surface) {
        const seq = preview.original.seq;
        const replacement = session.append('user/message', {
          id: `botmosire-${batchId}${suffix}`,
          role: 'user',
          content: [{ type: 'text', text: `BotMosire 收件箱批次 ${batchId} 有新消息。本次仅通知，已省略预览。` }],
          source: { kind: 'botmosire-inbox', batchId, contentRiskFallback: true },
        }, {
          surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
          sourceEventSeqs: [seq],
        });
        const nodes = session.surface.nodes;
        if (!nodes.includes(seq) && nodes.includes(replacement.seq) && await batch.flush() && !signal?.aborted) {
          console.info(`BotMosire Inbox preview omitted for retry: ${batchId}`);
          return { kind: 'retry' };
        }
      }
    }
  } catch {
    console.warn('BotMosire could not verify or record DSH Inbox recovery');
  }
  return next();
}
