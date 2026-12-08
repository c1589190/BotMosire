import { join } from 'node:path';
import { Inbox, type Batch, type SourceEvent } from './inbox.js';
import type { ForwardQuery, ImageQuery, VoiceQuery } from './control.js';
import type { PanelRequest, InboxSelection, ScopeSelection } from './inbox-panel.js';
import { lock } from './local.js';
import type { BoardMessage, HistoryQuery } from './message-board.js';
import { OneBot, type QqTarget, type SendResult } from './onebot.js';

export const roles = ['inbox', 'source', 'agent'] as const;
export type Role = typeof roles[number];

export function runWorker(role: Role, dir: string, sessionId?: string, lowInterval?: string): void {
  let release: (() => void) | undefined;
  let inbox: Inbox | undefined;
  let agentBatch: Batch | null = null;
  const onebot = role === 'source' && sessionId ? new OneBot(sessionId) : undefined;
  if (role === 'inbox') {
    release = lock(join(dir, 'inbox.lock'));
    const interval = lowInterval === 'off' ? null : lowInterval === undefined ? undefined : Number(lowInterval);
    inbox = new Inbox(join(dir, 'inbox.sqlite'), sessionId || undefined, interval);
  }

  function handle(action: string, payload: unknown): unknown {
    if (inbox) {
      switch (action) {
        case 'ingest': return inbox.ingest(payload as SourceEvent);
        case 'offer': return inbox.offer(payload !== false);
        case 'active': return inbox.activeBatch();
        case 'accept': return inbox.accept(String(payload));
        case 'finish': {
          const result = payload as { id: string; outcome: string };
          return inbox.finish(result.id, result.outcome);
        }
        case 'status': return inbox.status();
        case 'recent': return inbox.recent(Number(payload));
        case 'history': return inbox.history(payload as HistoryQuery);
        case 'quote': {
          const [sequence, context] = payload as [number, number];
          return inbox.quote(sequence, context);
        }
        case 'qq-message': return inbox.qqMessage(Number(payload));
        case 'panel': return inbox.panel(payload as PanelRequest);
        case 'panel-ack': return inbox.confirmPanel(payload as InboxSelection);
        case 'panel-ack-scope': return inbox.confirmScope(payload as ScopeSelection);
        case 'debug-ask': {
          const [requestId, question, timeout] = payload as [string, string, number];
          return inbox.askDebug(requestId, question, timeout);
        }
        case 'debug-reply': {
          const [requestId, text] = payload as [string, string];
          return inbox.replyDebug(requestId, text);
        }
        case 'skip-expired-debug': return inbox.skipExpiredDebug(String(payload));
        case 'target': return inbox.target(Number(payload));
        case 'lookup-send': return inbox.lookupSend(String(payload));
        case 'begin-send': {
          const request = payload as { operation: string; target: QqTarget; text: string };
          return inbox.beginSend(request.operation, request.target, request.text);
        }
        case 'finish-send': {
          const request = payload as { operation: string; result: SendResult };
          return inbox.finishSend(request.operation, request.result);
        }
      }
    }
    if (role === 'source') {
      if (onebot) {
        if (action === 'status') return onebot.status();
        if (action === 'events') return onebot.events();
        if (action === 'confirm-events') return onebot.confirm(Number(payload));
        if (action === 'directories') return onebot.directories();
        if (action === 'image') {
          const { message, query } = payload as { message: BoardMessage; query: ImageQuery };
          return onebot.image(dir, message, query);
        }
        if (action === 'forward') {
          const { message, query } = payload as { message: BoardMessage; query: ForwardQuery };
          return onebot.forward(message, query);
        }
        if (action === 'voice' || action === 'transcribe') {
          const { message, query } = payload as { message: BoardMessage; query: VoiceQuery };
          return onebot.voice(dir, message, query, action === 'transcribe');
        }
        if (action === 'send') {
          const request = payload as { target: QqTarget; text: string };
          return onebot.send(request.target, request.text);
        }
      }
      if (action === 'event') return { ...(payload as Pick<SourceEvent, 'id' | 'text'>), source: 'mock' };
      if (action === 'tool' && payload === 'mock.info') {
        return { source: 'mock', tool: 'mock.info', status: 'ready' };
      }
    }
    if (role === 'agent') {
      if (action === 'offer') {
        const batch = payload as Batch;
        if (agentBatch && agentBatch.id !== batch.id) throw new Error('Agent already has an active batch');
        agentBatch = batch;
        return { batchId: batch.id };
      }
      if (action === 'finish') {
        if (agentBatch?.id !== payload) throw new Error('Agent does not own that batch');
        agentBatch = null;
        return { batchId: payload };
      }
    }
    throw new Error(`Unsupported ${role} action: ${action}`);
  }

  function stop(): void {
    try {
      inbox?.close();
      onebot?.stop();
    } finally {
      release?.();
      process.exit(0);
    }
  }

  process.once('disconnect', stop);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  process.on('message', async (request: { id: number; action: string; payload: unknown }) => {
    try {
      const value = await handle(request.action, request.payload);
      if (process.connected) process.send?.({ id: request.id, value });
    } catch (error) {
      if (process.connected) process.send?.({ id: request.id, error: error instanceof Error ? error.message : String(error) });
    }
  });
  process.send?.({ ready: true });
}
