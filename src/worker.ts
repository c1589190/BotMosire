import type { ManagementCommand, ProviderMessageEffect, ProviderUpload, RequestDecision } from './qq-management.js';
import type { QqRead } from './qq-directory.js';
import type { WireSegment } from './qq-outbound.js';
import { join } from 'node:path';
import { Inbox, type Batch, type SourceEvent } from './inbox.js';
import type { ForwardQuery, GroupFileQuery, ImageQuery, VoiceQuery } from './control.js';
import type { PanelRequest, InboxSelection, ScopeSelection } from './inbox-panel.js';
import { lock } from './local.js';
import { ContextCopy } from './memory-context.js';
import type { ContextBatch } from './memory-format.js';
import { openMemory } from './memory-sqlite.js';
import { Notebook, type MemoryRequest } from './memory.js';
import type { BoardMessage, BoardQuery, HistoryQuery } from './message-board.js';
import { readOneBotAccounts, type OneBot, type OneBotConfig, type QqTarget, type SendResult } from './onebot.js';
import { OneBotReload } from './onebot-reload.js';
import { sourceDebugAllowed } from './qq-debug.js';
import { readConfig } from './runtime-config.js';

export const roles = ['inbox', 'source', 'agent'] as const;
export type Role = typeof roles[number];

export function runWorker(role: Role, dir: string, sessionId?: string, lowInterval?: string,
  binding?: { host: 'mock' | 'dsh' | 'pi'; nativeId: string; path?: string }): void {
  let release: (() => void) | undefined;
  let inbox: Inbox | undefined;
  let memory: ReturnType<typeof openMemory> | undefined;
  let agentBatch: Batch | null = null;
  const onebot = role === 'source' ? new OneBotReload(readConfig<OneBotConfig[] | null>(dir, 'onebot')?.settings ??
    (sessionId ? readOneBotAccounts(sessionId) : []), (account, user) => sourceDebugAllowed(dir, account, user)) : undefined;

  function selectSource(account?: string): OneBot {
    const sources = onebot!.active;
    if (account === undefined && sources.length === 1) return sources[0];
    const source = sources.find(candidate => {
      const status = candidate.status();
      return account !== undefined && account === (status.account ?? status.expectedAccount);
    });
    if (!source) throw new Error(account ? 'Requested OneBot account is unavailable' : 'Select a OneBot account');
    return source;
  }
  if (role === 'inbox') {
    release = lock(join(dir, 'inbox.lock'));
    const interval = lowInterval === 'off' ? null : lowInterval === undefined ? undefined : Number(lowInterval);
    inbox = new Inbox(join(dir, 'inbox.sqlite'), sessionId || undefined, interval, binding);
  }

  function handle(action: string, payload: unknown): unknown {
    if (inbox) {
      switch (action) {
        case 'low-priority-interval':
          inbox.lowIntervalMs = payload as number | null;
          return inbox.status().lowPriorityIntervalMs;
        case 'memory': {
          const [operation, args] = payload as MemoryRequest;
          const database = memory ??= openMemory(dir);
          if (operation === 'context') return new ContextCopy(database, dir, sessionId).read(args);
          const notebook = new Notebook(database, dir, sequence => inbox!.hasQqMessage(sequence));
          if (operation === 'write') return notebook.write(args);
          if (operation === 'search') return notebook.search(args);
          if (operation === 'view') return notebook.view(args.id);
          return notebook.rate(args.id, args.value);
        }
        case 'memory-context-append':
          return new ContextCopy(memory ??= openMemory(dir), dir, sessionId).append(payload as ContextBatch);
        case 'import-history': return inbox.importHistory(payload as SourceEvent[]);
        case 'remote-preview': return inbox.remotePreview(payload as Parameters<Inbox['remotePreview']>[0]);
        case 'ingest': return inbox.ingest(payload as SourceEvent);
        case 'offer': return inbox.offer(payload !== false);
        case 'active': return inbox.activeBatch();
        case 'model-review': return inbox.reviewModelBatch(payload as Parameters<Inbox['reviewModelBatch']>[0]);
        case 'prepare-model-recovery': {
          const { id, incident } = payload as { id: string; incident: string };
          return inbox.prepareModelRecovery(id, incident);
        }
        case 'accept': return inbox.accept(String(payload));
        case 'finish': {
          const result = payload as { id: string; outcome: string };
          return inbox.finish(result.id, result.outcome);
        }
        case 'status': return inbox.status();
        case 'batch-stats': return inbox.batchStats(String(payload));
        case 'first-send': return inbox.firstSendFor(Array.isArray(payload) ? payload.map(String) : []);
        case 'search':
        case 'mentions': return inbox.search(payload as BoardQuery, action === 'mentions');
        case 'request': return inbox.request(Number(payload));
        case 'signals': return inbox.signals(payload as Parameters<Inbox['signals']>[0]);
        case 'recent': return inbox.recent(...payload as Parameters<Inbox['recent']>);
        case 'qq-message-get': return inbox.qqMessage(...payload as Parameters<Inbox['qqMessage']>);
        case 'history': return inbox.history(payload as HistoryQuery);
        case 'quote': return inbox.quote(...payload as Parameters<Inbox['quote']>);
        case 'qq-message': return inbox.qqMessage(Number(payload));
        case 'panel': return inbox.panel(payload as PanelRequest);
        case 'panel-ack': return inbox.confirmPanel(payload as InboxSelection);
        case 'panel-ack-scope': return inbox.confirmScope(payload as ScopeSelection);
        case 'debug-ask': {
          const [requestId, question, timeout] = payload as [string, string, number];
          return inbox.askDebug(requestId, question, timeout);
        }
        case 'debug-history': return inbox.debugHistory(Number(payload));
        case 'debug-reply': {
          const [requestId, text] = payload as [string, string];
          return inbox.replyDebug(requestId, text);
        }
        case 'skip-expired-debug': return inbox.skipExpiredDebug(String(payload));
        case 'target': return inbox.target(Number(payload));
        case 'sticker-save': return inbox.stickers.save(payload as Parameters<typeof inbox.stickers.save>[0]);
        case 'sticker-get': return inbox.stickers.get(...payload as Parameters<typeof inbox.stickers.get>);
        case 'sticker-search': return inbox.stickers.search(...payload as Parameters<typeof inbox.stickers.search>);
        case 'sticker-manage': {
          const result = inbox.stickers.manage(...payload as Parameters<typeof inbox.stickers.manage>);
          inbox.stickerQueue.recheck();
          return result;
        }
        case 'sticker-select': return inbox.stickerQueue.select(...payload as Parameters<typeof inbox.stickerQueue.select>);
        case 'sticker-config': return inbox.stickerQueue.configure(payload as Parameters<typeof inbox.stickerQueue.configure>[0]);
        case 'sticker-previous': return inbox.previousSticker(...payload as Parameters<Inbox['previousSticker']>);
        case 'sticker-next': return inbox.stickerQueue.next();
        case 'sticker-skip': return inbox.stickerQueue.skip(...payload as [string, string]);
        case 'operation-status': return inbox.lookupSend(String(payload)) ?? inbox.stickerQueue.receipt(String(payload), true) ?? null;
        case 'lookup-send': return inbox.lookupSend(String(payload));
        case 'begin-send': {
          const request = payload as { operation: string; target: QqTarget; text: string; parts?: WireSegment[]; recallOf?: number; sequence?: number;
            sticker?: Parameters<Inbox['beginSend']>[6] };
          return inbox.beginSend(request.operation, request.target, request.text, request.parts, request.recallOf, request.sequence, request.sticker);
        }
        case 'finish-send': {
          const request = payload as { operation: string; result: SendResult; chat?: Parameters<Inbox['finishSend']>[2] };
          return inbox.finishSend(request.operation, request.result, request.chat);
        }
      }
    }
    if (onebot) {
      const sources = onebot.active;
      if (action === 'prepare-onebot-settings') return onebot.prepare(payload as OneBotConfig[]);
      if (action === 'commit-onebot-settings') return onebot.commit();
      if (action === 'discard-onebot-settings') return onebot.discard();
      if (action === 'events') return onebot.events();
      if (action === 'confirm-events') return onebot.confirm(payload);
      if (action === 'status') {
        const buffered = onebot.buffered();
        if (!sources.length) return buffered ? { kind: 'onebot11', ready: false, buffered } : null;
        if (sources.length === 1) return { ...sources[0].status(), buffered };
        const accounts = sources.map(source => source.status());
        return { kind: 'onebot11', ready: accounts.every(account => account.ready), accounts, buffered };
      }
      if (sources.length) {
        if (action === 'directories') return selectSource().directories();
        if (action === 'file') {
          const { message, query } = payload as { message: BoardMessage; query: ImageQuery };
          return selectSource(message.qq.account).file(dir, message, query);
        }
        if (action === 'group-file') {
          const query = payload as GroupFileQuery;
          return selectSource(query.account).groupFile(dir, query);
        }
        if (action === 'provider-transcribe') {
          const { message, query } = payload as { message: BoardMessage; query: VoiceQuery };
          return selectSource(message.qq.account).providerTranscript(message, query.segment);
        }
        if (action === 'image') {
          const { message, query } = payload as { message: BoardMessage; query: ImageQuery };
          return selectSource(message.qq.account).image(dir, message, query);
        }
        if (action === 'forward') {
          const { message, query } = payload as { message: BoardMessage; query: ForwardQuery };
          return selectSource(message.qq.account).forward(message, query);
        }
        if (action === 'voice' || action === 'transcribe') {
          const { message, query } = payload as { message: BoardMessage; query: VoiceQuery };
          return selectSource(message.qq.account).voice(dir, message, query, action === 'transcribe');
        }
        if (action === 'query') {
          const query = payload as QqRead;
          return selectSource(query.account).query(query);
        }
        if (action === 'capabilities') return sources.length === 1 ? sources[0].capabilities() :
          Promise.all(sources.map(source => source.capabilities())).then(accounts => ({ accounts }));
        if (action === 'manage') {
          const { target, request } = payload as { target: QqTarget; request: ManagementCommand | RequestDecision | ProviderUpload | ProviderMessageEffect };
          return selectSource(target.account).manage(target, request);
        }
        if (action === 'send-forward') {
          const { target, ids, merged } = payload as { target: QqTarget; ids: string[]; merged: boolean };
          return selectSource(target.account).sendForward(target, ids, merged);
        }
        if (action === 'recall') {
          const { target, id } = payload as { target: QqTarget; id: string };
          return selectSource(target.account).recall(target, id);
        }
        if (action === 'send') {
          const request = payload as { target: QqTarget; text: string; parts?: WireSegment[]; debug?: boolean };
          return selectSource(request.target.account).send(request.target, request.parts ?? request.text, request.debug);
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
      memory?.close();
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
