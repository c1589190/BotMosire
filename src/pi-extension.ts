import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { classifyFailure, type ModelFailure } from './model-recovery.js';
import type { ModelSelection } from './dsh-model.js';
import { piPersona } from './pi-prompt.js';
import { version } from './version.js';
import { executeTool, nativeTools } from './mcp.js';
import { readPluginCatalog } from './plugins.js';
import { validateConditionalCancel, type PiProgressSnapshot, type ProgressPhase, type ToolSummary } from './responsiveness.js';

interface BridgeConfig {
  protocol: number;
  dir: string;
  socketPath: string;
  sessionFile: string;
  sessionId: string;
  cwd: string;
  hostGeneration: string;
  extension: string;
}

interface ExtensionApi {
  on(event: string, handler: (event: any, ctx: any) => any): () => void;
  registerTool(tool: Record<string, unknown>): void;
  registerMessageRenderer?(type: string, renderer: unknown): void;
  getActiveTools(): string[];
  getAllTools(): Array<{ name: string; sourceInfo?: { source?: string } }>;
  setActiveTools(names: string[]): void;
  sendMessage(message: { customType: string; content: unknown; display: boolean; details?: unknown },
    options?: { triggerTurn?: boolean; deliverAs?: 'steer' | 'followUp' | 'nextTurn' }): void;
  appendEntry(customType: string, data?: unknown): void;
  getSettings?(): { enabledModels?: unknown };
  setModel?(model: unknown): Promise<boolean>;
  setThinkingLevel?(level: string): void;
  getThinkingLevel?(): string;
}

interface Offer {
  id: string;
  sessionId: string;
  messages: Array<Record<string, unknown>>;
  recovery?: number;
  low?: { count: number; through: number; conversations: unknown[] };
  debug?: { requestId: string; expiresAt: number };
}

interface ProgressState {
  hostGeneration: string;
  generation: string;
  batchId: string;
  recovery: number;
  phase: ProgressPhase;
  startedAt: number;
  lastProgressAt: number;
  firstDeltaAt: number | null;
  lastDeltaAt: number | null;
  lastToolStartedAt: number | null;
  lastToolEndedAt: number | null;
  retryAt: number | null;
  progressSeq: number;
  maxSilenceMs: number;
  endedAt: number | null;
}

const bridgeCapabilities = { progress: 1, cancel: 'conditional' } as const;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function privateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

function durableWrite(path: string, value: unknown): void {
  privateDir(dirname(path));
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value) + '\n');
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(temp, path);
  try {
    const dir = openSync(dirname(path), 'r');
    try { fsyncSync(dir); } finally { closeSync(dir); }
  } catch { /* Directory durability is best effort. */ }
}

function readJson<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return undefined;
  }
}

function sameFile(a: string, b: string): boolean {
  try { return realpathSync(a) === realpathSync(b); }
  catch { return a === b; }
}

function hasInjection(entries: readonly any[], batchId: string, recovery: number): boolean {
  for (const entry of entries) {
    if (entry?.type === 'custom_message' && entry.customType === 'botmosire-inbox' &&
        entry.details && entry.details.batchId === batchId && Number(entry.details.recovery ?? 0) === recovery) return true;
  }
  return false;
}

function modelSelection(ctx: any): { provider: string; model: string; reasoningEffort?: string } | null {
  if (!ctx?.model) return null;
  const level = ctx.thinkingLevel ?? ctx.model?.thinkingLevel;
  return { provider: String(ctx.model.provider), model: String(ctx.model.id),
    ...(level && level !== 'off' ? { reasoningEffort: String(level) } : {}) };
}

function modelKey(value: { provider: string; model: string; reasoningEffort?: string } | null): string {
  return value ? JSON.stringify([value.provider, value.model, value.reasoningEffort ?? null]) : 'null';
}

function toolName(raw: string): string {
  return raw.startsWith('bm_') ? raw : 'bm_' + raw;
}

function content(offer: Offer, names: { reply: string; panel: string }): string {
  if (offer.debug) {
    return JSON.stringify({ source: 'debug', batchId: offer.id, requestId: offer.debug.requestId,
      question: offer.messages[0]?.text, instructions: `Answer this operator question by calling ${names.reply} with this requestId and your answer as text.` });
  }
  if (offer.low) {
    return JSON.stringify({ source: 'inbox', priority: 'low', batchId: offer.id, ...offer.low,
      instructions: `Low-priority digest. Use ${names.panel} with this batchId if you need to review individual entries.` });
  }
  return offer.messages.map(event => JSON.stringify({ ...event, batchId: offer.id })).join('\n');
}

function startExtension(pi: ExtensionApi, config: BridgeConfig): void {
  const dir = config.dir;
  const applyPrompt = piPersona(dir, config.cwd);
  const generation = randomUUID();
  let disposed = false;
  let ctxRef: any;
  let socket: Socket | undefined;
  let welcomed = false;
  let connecting = false;
  let retryTimer: NodeJS.Timeout | undefined;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let injectTimer: NodeJS.Timeout | undefined;
  let catalogTimer: NodeJS.Timeout | undefined;
  let buffer = '';
  let connectionId = randomUUID();
  let boundError: string | undefined;
  let pendingOffer: Offer | undefined;
  let injecting = false;
  let promptDepth = 0;
  let toolReady = false;
  let activeTools = new Set<string>();
  let knownCatalog = '';
  const toolDefinitions = new Map<string, { rawName: string; nativeName: string; definition: Record<string, unknown> }>();
  const pluginDefinitions = new Map<string, { rawName: string; nativeName: string; definition: Record<string, unknown>; serialized: string }>();
  const injectedKeys = new Set<string>();
  const appendedTerminals = new Set<string>();
  const pendingPath = join(dir, 'pi-model-pending.json');
  function pendingModel() {
    const saved = readJson<{sessionId: string; desired: ModelSelection}>(pendingPath);
    return saved?.sessionId === config.sessionId ? saved.desired : undefined;
  }
  let changingModel = false;
  let lastUsed: ModelSelection | null = null;
  let attempts: Array<{ at: number; selection: ModelSelection; failure?: ModelFailure }> = [];
  let responseStatus: number | undefined;
  let toolStarted = false;
  let runBatches = new Set<string>();
  let runTools: Array<{ name: string; operation?: string; isError?: boolean }> = [];
  let turnCount = 0;
  let lastTurnOutcome: string | undefined;
  let settleOutcome: string | undefined;
  let currentToolCalls = new Map<string, { name: string; operation?: string; startedAt: number }>();
  let lastState = { busy: false, idle: true };
  let activeBatch: { batchId: string; recovery: number } | null = null;
  let progress: ProgressState | null = null;
  let toolStats = new Map<string, { calls: number; totalMs: number; maxMs: number }>();
  let humanTurn = false;
  let humanPending = false;
  let lastCancelAcceptedKey: string | undefined;

  const connected = () => !!socket && !socket.destroyed && welcomed;

  function send(value: unknown): boolean {
    if (!socket || socket.destroyed) return false;
    try { socket.write(JSON.stringify(value) + '\n'); return true; }
    catch { return false; }
  }

  function sendEvent(event: string, data: Record<string, unknown> = {}): void {
    send({ type: 'event', event, generation, connectionId, hostGeneration: config.hostGeneration, pid: process.pid, ...data });
  }

  function toolSummary(): ToolSummary[] {
    return [...toolStats.entries()].slice(0, 64).map(([name, stat]) => ({ name, ...stat }));
  }

  function progressSnapshot(now = Date.now()): PiProgressSnapshot | null {
    if (!progress) return null;
    const silenceMs = progress.phase === 'generating' ?
      Math.max(0, now - progress.lastProgressAt) : 0;
    return {
      version: 1, hostGeneration: progress.hostGeneration, generation: progress.generation,
      batchId: progress.batchId, recovery: progress.recovery, phase: progress.phase,
      startedAt: progress.startedAt, lastProgressAt: progress.lastProgressAt,
      firstDeltaAt: progress.firstDeltaAt, lastDeltaAt: progress.lastDeltaAt,
      lastToolStartedAt: progress.lastToolStartedAt, lastToolEndedAt: progress.lastToolEndedAt,
      retryAt: progress.retryAt, progressSeq: progress.progressSeq,
      activeTools: currentToolCalls.size,
      activeToolNames: [...new Set([...currentToolCalls.values()].map(call => call.name))].slice(0, 100),
      tools: toolSummary(), maxSilenceMs: progress.maxSilenceMs, silenceMs,
      endedAt: progress.endedAt,
    };
  }

  function recordProgress(now: number, nextPhase?: ProgressPhase): void {
    if (!progress) return;
    if (progress.phase === 'generating' && now >= progress.lastProgressAt) {
      progress.maxSilenceMs = Math.max(progress.maxSilenceMs, now - progress.lastProgressAt);
    }
    progress.lastProgressAt = Math.max(progress.lastProgressAt, now);
    progress.progressSeq++;
    if (nextPhase) progress.phase = nextPhase;
  }

  function markRetry(now = Date.now()): void {
    if (!progress || progress.phase === 'settled') return;
    progress.retryAt = now;
    recordProgress(now, 'retrying');
  }

  function reportState(extra: Record<string, unknown> = {}): void {
    if (!ctxRef) return;
    const idle = !!ctxRef.isIdle() && !ctxRef.hasPendingMessages?.() && promptDepth === 0;
    lastState = { busy: !idle, idle };
    send({ type: 'heartbeat', time: Date.now(), idle, busy: !idle, promptActive: promptDepth > 0,
      toolsReady: toolReady, tools: [...activeTools], model: modelSelection(ctxRef),
      leafId: ctxRef.sessionManager?.getLeafId?.() ?? null, modelControl: true,
      error: boundError, generation, connectionId, hostGeneration: config.hostGeneration,
      modelRecovery: 1, lastUsed, pendingModel: pendingModel() ?? null,
      capabilities: bridgeCapabilities, progress: progressSnapshot(), ...extra });
  }

  function startHeartbeat(): void {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (!disposed) reportState();
    }, 500);
    heartbeatTimer.unref?.();
  }

  function scheduleRetry(): void {
    if (disposed || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      connectSocket();
    }, 300);
    retryTimer.unref?.();
  }

  function connectSocket(): void {
    if (disposed || connecting || connected()) return;
    connecting = true;
    connectionId = randomUUID();
    buffer = '';
    const current = connect(config.socketPath);
    socket = current;
    current.on('connect', () => {
      connecting = false;
      welcomed = false;
      current.write(JSON.stringify({
        type: 'hello', bridgeVersion: version, protocol: config.protocol, hostGeneration: config.hostGeneration,
        generation, connectionId, sessionId: config.sessionId, sessionFile: config.sessionFile,
        cwd: config.cwd, pid: process.pid, idle: !!ctxRef?.isIdle?.() && promptDepth === 0,
        busy: !!ctxRef && !ctxRef.isIdle?.(), promptActive: promptDepth > 0,
        toolsReady: toolReady, tools: [...activeTools], model: modelSelection(ctxRef),
        leafId: ctxRef?.sessionManager?.getLeafId?.() ?? null, modelControl: true, error: boundError,
        capabilities: bridgeCapabilities, progress: progressSnapshot(),
      }) + '\n');
    });
    current.on('data', chunk => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl < 0) break;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        let message: any;
        try { message = JSON.parse(line); }
        catch { continue; }
        handleServerMessage(message);
      }
    });
    current.on('error', () => { if (socket === current) socket = undefined; connecting = false; welcomed = false; });
    current.on('close', () => {
      if (socket === current) socket = undefined;
      connecting = false;
      welcomed = false;
      pendingOffer = undefined;
      scheduleRetry();
    });
  }

  function handleServerMessage(message: any): void {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'welcome') {
      if (message.protocol !== config.protocol || message.hostGeneration !== config.hostGeneration ||
          message.sessionId !== config.sessionId || message.sessionFile !== config.sessionFile) {
        sendEvent('violation', { code: 'WELCOME_MISMATCH', message: 'Bridge welcome did not match the bound Pi session' });
        socket?.destroy();
        return;
      }
      welcomed = true;
      reportState();
      tryInject();
      return;
    }
    if (message.type === 'offer') {
      const offer = message.batch as Offer;
      if (!offer || typeof offer.id !== 'string' ||
          (offer.sessionId !== config.sessionId && offer.sessionId !== 'pi:' + config.sessionId)) return;
      pendingOffer = offer;
      tryInject();
      return;
    }
    if (message.type === 'cancel') {
      if (ctxRef && typeof ctxRef.abort === 'function') {
        try { ctxRef.abort(); sendEvent('status', { busy: true, idle: false }); }
        catch (error) { sendEvent('violation', { code: 'CANCEL_FAILED', message: describe(error) }); }
      }
      return;
    }
    if (message.type === 'conditional-cancel') {
      const request = message.request;
      const validation = validateConditionalCancel(request, {
        hostGeneration: config.hostGeneration, extensionGeneration: generation, connectionId,
        activeBatch, snapshot: progressSnapshot(), humanActive: humanTurn, humanPending,
        promptActive: promptDepth > 0, idle: !ctxRef || ctxRef.isIdle?.() !== false,
        alreadyAccepted: !!request && typeof request === 'object' &&
          lastCancelAcceptedKey === `${String((request as any).batchId)}:${Number((request as any).recovery ?? 0)}`,
      });
      const data = {
        requestId: request && typeof request === 'object' ? String((request as any).id ?? '') : '',
        batchId: request && typeof request === 'object' ? String((request as any).batchId ?? '') : '',
        recovery: request && typeof request === 'object' ? Number((request as any).recovery ?? 0) : 0,
        progressSeq: request && typeof request === 'object' ? Number((request as any).progressSeq ?? -1) : -1,
      };
      if (!validation.accepted) {
        sendEvent('cancel-result', { ...data, accepted: false, reason: validation.reason });
        return;
      }
      lastCancelAcceptedKey = `${data.batchId}:${data.recovery}`;
      sendEvent('cancel-result', { ...data, accepted: true });
      if (ctxRef && typeof ctxRef.abort === 'function') {
        try { ctxRef.abort(); }
        catch (error) {
          sendEvent('cancel-result', { ...data, accepted: false, reason: 'abort-failed' });
          sendEvent('violation', { code: 'CONDITIONAL_CANCEL_FAILED', message: describe(error) });
        }
      }
      return;
    }
    if (message.type === 'shutdown') {
      try { ctxRef?.shutdown?.(); } catch { /* Pi may already be stopping. */ }
      return;
    }
    if (message.type === 'request' && typeof message.id === 'string') {
      void handleRequest(message.id, message.action, message.value);
    }
  }

  async function handleRequest(id: string, action: string, value: any): Promise<void> {
    try {
      let result: unknown;
      if (action === 'model') result = await handleModel(value);
      else throw new Error(`Unknown Pi bridge request: ${action}`);
      send({ type: 'response', id, ok: true, value: result });
    } catch (error) {
      send({ type: 'response', id, ok: false, error: describe(error).slice(0, 400) });
    }
  }

  async function handleModel(request: any): Promise<unknown> {
    if (!ctxRef) throw new Error('The Pi session is not ready');
    const ctx = ctxRef;
    const current = () => currentFor(ctx);
    if (!request || typeof request !== 'object') throw new Error('Invalid model request');
    if (request.action === 'get') return current();
    if (request.action === 'list') {
      const registry = ctx.modelRegistry;
      const available = (registry?.getAvailable?.() ?? []) as any[];
      const allowed = allowedModelIds();
      const models = available.filter(model => !allowed || allowed.has(`${model.provider}/${model.id}`));
      const groups = new Map<string, unknown[]>();
      for (const model of models) {
        if (request.provider && model.provider !== request.provider) continue;
        const list = groups.get(model.provider) ?? [];
        list.push({ id: model.id, name: model.name ?? model.id,
          efforts: model.reasoning && Array.isArray(model.thinkingLevels) ? model.thinkingLevels : [],
          defaultEffort: model.reasoning ? 'medium' : null,
          contextWindow: model.contextWindow ?? null });
        groups.set(model.provider, list);
      }
      return { ...current(), groups: [...groups.entries()].map(([provider, rows]) => ({ provider, models: rows })) };
    }
    if (request.action === 'restore') {
      const saved = readJson<{ sessionId: string; previous: { provider: string; model: string; reasoningEffort?: string } }>(
        join(dir, 'pi-model-previous.json'));
      if (!saved || saved.sessionId !== config.sessionId || !saved.previous) throw new Error('No previous BotMosire model selection');
      return await applyModel(ctx, saved.previous, request);
    }
    if (request.action === 'set') {
      const before = modelSelection(ctx);
      const provider = request.provider ?? before?.provider;
      const id = request.model ?? before?.model;
      if (!provider || !id) throw new Error('Specify both a provider and a model');
      const inherited = provider === before?.provider && id === before?.model ? before?.reasoningEffort : undefined;
      const effort = request.reasoningEffort === undefined ? inherited : request.reasoningEffort ?? undefined;
      const desired = { provider, model: id, ...(effort === undefined || effort === null ? {} : { reasoningEffort: String(effort) }) };
      return await applyModel(ctx, desired, request);
    }
    if (request.action === 'activate' || request.action === 'fallback') {
      if (request.action === 'fallback' && pendingModel()) throw new Error('Pi has a pending model change');
      const desired = request.action === 'activate' ? pendingModel() : request.selection;
      if (!desired || !sameModel(request.expected, modelSelection(ctx))) throw new Error('Model selection changed');
      try {
        return await applyModel(ctx, desired, { apply: 'immediate' });
      } catch (error) {
        if (request.action === 'activate' && ctx.isIdle() && !changingModel &&
            !ctx.hasPendingMessages?.() && !promptDepth && sameModel(pendingModel() ?? null, desired)) {
          rmSync(pendingPath, { force: true });
          reportState();
          tryInject();
        }
        throw error;
      }
    }
    throw new Error('Invalid model operation');
  }

  function allowedModelIds(): Set<string> | undefined {
    const settings = pi.getSettings?.();
    const patterns = settings?.enabledModels;
    if (!Array.isArray(patterns) || !patterns.length) return;
    const allowed = new Set<string>();
    for (const pattern of patterns) {
      const text = String(pattern);
      if (text.includes('*')) {
        const regex = new RegExp('^' + text.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
        for (const model of (ctxRef?.modelRegistry?.getAvailable?.() ?? []) as any[]) {
          if (regex.test(`${model.provider}/${model.id}`) || regex.test(String(model.id))) allowed.add(`${model.provider}/${model.id}`);
        }
      } else if (text.includes('/')) allowed.add(text);
      else {
        for (const model of (ctxRef?.modelRegistry?.getAvailable?.() ?? []) as any[]) {
          if (String(model.id) === text) allowed.add(`${model.provider}/${model.id}`);
        }
      }
    }
    return allowed;
  }

  async function applyModel(ctx: any, desired: ModelSelection, request: { apply?: string }): Promise<unknown> {
    if (changingModel) throw new Error('A Pi model switch is in progress');
    const registry = ctx.modelRegistry;
    const model = registry?.find?.(desired.provider, desired.model);
    if (!model) throw new Error('The selected provider/model is unavailable');
    if (registry.hasConfiguredAuth && !registry.hasConfiguredAuth(model)) {
      throw new Error('The selected provider/model has no configured credentials');
    }
    if (desired.reasoningEffort !== undefined) {
      const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
      if (!levels.includes(desired.reasoningEffort)) throw new Error('Invalid reasoning effort');
    }
    const before = modelSelection(ctx);
    const busy = !ctx.isIdle() || ctx.hasPendingMessages?.() || promptDepth > 0;
    if (busy && request.apply === 'immediate') throw new Error('Pi model changes require an idle session');
    if (busy || request.apply === 'next-turn') {
      durableWrite(pendingPath, { sessionId: config.sessionId, desired });
      reportState();
      return { ...currentFor(ctx), desired, activation: 'next-turn', saved: true };
    }
    changingModel = true;
    try {
      return await commitModel(ctx, model, before, desired);
    } finally { changingModel = false; tryInject(); }
  }

  async function commitModel(ctx: any, model: unknown, before: ModelSelection | null, desired: ModelSelection) {
    if (!sameModel(before, desired)) {
      if (typeof pi.setModel !== 'function') throw new Error('This Pi version cannot change models from an extension');
      const ok = await pi.setModel(model);
      if (!ok) throw new Error('Pi rejected the model selection; credentials may be missing');
    }
    if (desired.reasoningEffort !== undefined && typeof pi.setThinkingLevel === 'function') {
      pi.setThinkingLevel(desired.reasoningEffort);
    }
    durableWrite(join(dir, 'pi-model-previous.json'), { sessionId: config.sessionId, previous: before });
    const after = modelSelection(ctx);
    if (!after || after.provider !== desired.provider || after.model !== desired.model) throw new Error('Pi did not confirm the model change');
    rmSync(pendingPath, { force: true });
    reportState();
    sendEvent('model', { model: after });
    return { ...currentFor(ctx), previous: before, desired: after, activation: 'immediate', saved: true };
  }

  function currentFor(ctx: any) {
    return { sessionId: config.sessionId, next: modelSelection(ctx), lastUsed, pending: pendingModel() ?? null };
  }

  function sameModel(a: { provider: string; model: string; reasoningEffort?: string } | null,
    b: { provider: string; model: string; reasoningEffort?: string } | null): boolean {
    return a?.provider === b?.provider && a?.model === b?.model && a?.reasoningEffort === b?.reasoningEffort;
  }

  function offerKey(offer: Offer): string {
    return `${offer.id}:${offer.recovery ?? 0}`;
  }

  function tryInject(): void {
    if (disposed || !ctxRef || boundError || !connected() || !toolReady || injecting || !pendingOffer) return;
    const ctx = ctxRef;
    const offer = pendingOffer;
    const key = offerKey(offer);
    if (offer.sessionId !== config.sessionId && offer.sessionId !== 'pi:' + config.sessionId) { pendingOffer = undefined; return; }
    if (offer.debug && offer.debug.expiresAt <= Date.now()) { pendingOffer = undefined; return; }
    if (changingModel || pendingModel() || !ctx.isIdle() || ctx.hasPendingMessages?.() || promptDepth > 0) return;
    if (injectedKeys.has(key) || hasInjection(ctx.sessionManager.getEntries(), offer.id, offer.recovery ?? 0)) {
      pendingOffer = undefined;
      return;
    }
    const sessionFile = ctx.sessionManager?.getSessionFile?.();
    if (!sessionFile || !sameFile(sessionFile, config.sessionFile) || ctx.sessionManager.getSessionId() !== config.sessionId) {
      boundError = 'Pi session changed unexpectedly; BotMosire paused delivery';
      sendEvent('violation', { code: 'SESSION_CHANGED', message: boundError });
      pendingOffer = undefined;
      reportState();
      return;
    }
    injecting = true;
    pendingOffer = undefined;
    injectedKeys.add(key);
    const markerPath = join(dir, 'pi-injecting', `${offer.id}-${offer.recovery ?? 0}.json`);
    let marked = false;
    try {
      durableWrite(markerPath, {
        protocol: 1, batchId: offer.id, recovery: offer.recovery ?? 0, generation, connectionId,
        hostGeneration: config.hostGeneration, pid: process.pid, at: Date.now(),
      });
      marked = true;
      send({ type: 'event', event: 'injecting', generation, connectionId, pid: process.pid,
        batchId: offer.id, recovery: offer.recovery ?? 0 });
      const message = {
        customType: 'botmosire-inbox',
        content: (offer.recovery ? `恢复 Inbox 原批次 ${offer.id}。\n` : '') +
          content(offer, { reply: toolName('debug_reply'), panel: toolName('inbox_panel') }),
        display: true,
        details: { protocol: 1, host: 'pi', batchId: offer.id, recovery: offer.recovery ?? 0, generation, connectionId },
      };
      pi.sendMessage(message, { triggerTurn: true, deliverAs: 'followUp' });
    } catch (error) {
      if (marked) rmSync(markerPath, { force: true });
      injectedKeys.delete(key);
      sendEvent('injection-error', { batchId: offer.id, recovery: offer.recovery ?? 0, message: describe(error) });
      reportState();
    } finally {
      injecting = false;
    }
  }

  function requestHeartbeatSoon(): void {
    queueMicrotask(() => {
      if (!disposed) reportState();
    });
  }

  function checkBound(ctx: any): string | undefined {
    const file = ctx.sessionManager?.getSessionFile?.();
    if (!file || !sameFile(file, config.sessionFile)) return 'Pi session file changed unexpectedly';
    if (ctx.sessionManager.getSessionId() !== config.sessionId) return 'Pi session ID changed unexpectedly';
    if (!sameFile(ctx.cwd ?? ctx.sessionManager.getCwd?.(), config.cwd)) return 'Pi working directory changed unexpectedly';
    return undefined;
  }

  const staticTools = new Map(nativeTools(dir).map(tool => [tool.name, tool]));
  function registerOne(rawName: string, description: string, schema: unknown, active = true): void {
    const nativeName = toolName(rawName);
    const definition: Record<string, unknown> = {
      name: nativeName, label: nativeName, description, parameters: schema,
      defaultActive: active,
      async execute(_toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) {
        const cancelled = () => ({ content: [{ type: 'text', text: 'Cancelled' }],
          details: { error: 'CANCELLED' }, isError: true });
        if (signal?.aborted) return cancelled();
        try {
          const abort = signal ? new Promise<never>((_, reject) => {
            signal.addEventListener('abort', () => reject(new Error('Tool execution cancelled')), { once: true });
          }) : undefined;
          const result = await Promise.race([executeTool(dir, rawName, params ?? {}, true), ...(abort ? [abort] : [])]);
          if (signal?.aborted) return cancelled();
          const blocks: Array<Record<string, unknown>> = [{ type: 'text', text: JSON.stringify(result) }];
          const imagePaths: string[] = [];
          if (result && typeof result === 'object' && !Array.isArray(result)) {
            const value = result as { path?: unknown; partPaths?: unknown };
            if ((rawName === 'qq_media_view' || rawName === 'qq_image') && typeof value.path === 'string') imagePaths.push(value.path);
            if ((rawName === 'qq_media_view' || rawName === 'qq_image') && Array.isArray(value.partPaths)) {
              for (const part of value.partPaths) {
                if (part && typeof part === 'object' && typeof (part as { path?: unknown }).path === 'string') {
                  imagePaths.push((part as { path: string }).path);
                }
              }
            }
          }
          for (const path of imagePaths.slice(0, 4)) {
            try {
              const info = statSync(path);
              if (!info.isFile() || info.size > 5 * 1024 * 1024) continue;
              const ext = path.toLowerCase().split('.').pop();
              const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' :
                ext === 'gif' ? 'image/gif' : ext === 'bmp' ? 'image/bmp' : 'image/png';
              blocks.push({ type: 'image', data: readFileSync(path).toString('base64'), mimeType: mime });
            } catch { /* Keep the text result when an image cannot be attached. */ }
          }
          return { content: blocks, details: result };
        } catch (error) {
          const message = describe(error).slice(0, 4000);
          return { content: [{ type: 'text', text: message }], details: { error: message }, isError: true };
        }
      },
    };
    try {
      pi.registerTool(definition);
      toolDefinitions.set(nativeName, { rawName, nativeName, definition });
      if (active) activeTools.add(nativeName);
    } catch (error) {
      sendEvent('violation', { code: 'TOOL_REGISTER_FAILED', message: `${nativeName}: ${describe(error)}` });
    }
  }

  function withdraw(rawName: string): void {
    const nativeName = toolName(rawName);
    const existing = toolDefinitions.get(nativeName);
    if (!existing) return;
    try {
      pi.registerTool({ ...existing.definition, exposure: 'hidden' });
    } catch { /* Withdrawal also removes it from the active set. */ }
    activeTools.delete(nativeName);
    toolDefinitions.delete(nativeName);
    pi.setActiveTools([...activeTools]);
  }

  function refreshPluginTools(): void {
    let key = '';
    try {
      const file = statSync(join(dir, 'plugin-tools.json'), { throwIfNoEntry: false });
      key = file ? `${file.ino}:${file.mtimeMs}` : '';
    } catch { key = ''; }
    if (key === knownCatalog) return;
    knownCatalog = key;
    let catalog: { tools: Array<{ name: string; description: string; inputSchema: unknown }> };
    try { catalog = readPluginCatalog(dir); }
    catch { return; }
    const names = new Set(catalog.tools.map(tool => tool.name));
    for (const rawName of [...pluginDefinitions.keys()]) {
      if (names.has(rawName)) continue;
      withdraw(rawName);
      pluginDefinitions.delete(rawName);
    }
    for (const tool of catalog.tools) {
      const serialized = JSON.stringify(tool);
      const existing = pluginDefinitions.get(tool.name);
      if (existing?.serialized === serialized) continue;
      if (existing) {
        // Pi cannot unregister; hide the old definition and register the new schema.
        try { pi.registerTool({ ...existing.definition, exposure: 'hidden' }); } catch { /* Best effort. */ }
      }
      registerOne(tool.name, tool.description, tool.inputSchema, true);
      pluginDefinitions.set(tool.name, { rawName: tool.name, nativeName: toolName(tool.name),
        definition: toolDefinitions.get(toolName(tool.name))!.definition, serialized });
    }
    // Remove plugin tools that Pi reported hidden from active declarations.
    const present = new Set<string>([...pluginDefinitions.values()].map(item => item.nativeName));
    for (const item of [...toolDefinitions.values()]) {
      if (item.rawName.startsWith('plugin_') && !present.has(item.nativeName)) withdraw(item.rawName);
    }
  }

  function restorePluginTools(): void {
    try {
      const { tools } = readPluginCatalog(dir);
      for (const tool of tools) {
        const serialized = JSON.stringify(tool);
        const existing = pluginDefinitions.get(tool.name);
        if (existing?.serialized === serialized) continue;
        if (existing) {
          try { pi.registerTool({ ...existing.definition, exposure: 'hidden' }); } catch { /* Best effort. */ }
        }
        registerOne(tool.name, tool.description, tool.inputSchema, true);
        pluginDefinitions.set(tool.name, { rawName: tool.name, nativeName: toolName(tool.name),
          definition: toolDefinitions.get(toolName(tool.name))!.definition, serialized });
      }
    } catch { /* Plugin catalog may not exist. */ }
  }

  // Register static BM tools synchronously so they are in the first model request.
  for (const tool of staticTools.values()) {
    const active = !tool.when || tool.when();
    registerOne(tool.rawName, tool.description, tool.inputSchema, active);
  }
  restorePluginTools();
  toolReady = toolDefinitions.size > 0;

  pi.on('session_start', (event: any, ctx: any) => {
    if (disposed) return;
    ctxRef = ctx;
    boundError = checkBound(ctx);
    if (boundError) {
      sendEvent('violation', { code: 'SESSION_CHANGED', message: boundError });
      ctx.ui?.notify?.(`BotMosire: ${boundError}`, 'error');
      // A replacement session is protected by cancelling its switch; if one still happened, stop Pi.
      const reason = event?.reason;
      if (reason && reason !== 'startup' && reason !== 'reload') {
        setTimeout(() => { if (!disposed) ctx.shutdown?.(); }, 10);
      }
    }
    startHeartbeat();
    if (!connected()) connectSocket();
    else reportState();
    if (boundError) reportState();
  });

  pi.on('resources_discover', () => undefined);

  pi.on('session_before_switch', (_event: any, ctx: any) => {
    const message = 'BotMosire manages this bound Pi session. Stop the managed host before /new or /resume.';
    try { ctx.ui?.notify?.(message, 'warning'); } catch { /* UI may be unavailable. */ }
    sendEvent('violation', { code: 'SESSION_SWITCH_BLOCKED', message });
    return { cancel: true };
  });
  pi.on('session_before_fork', (_event: any, ctx: any) => {
    const message = 'BotMosire protects the bound Pi session; /fork and /clone are disabled while managed.';
    try { ctx.ui?.notify?.(message, 'warning'); } catch { /* UI may be unavailable. */ }
    sendEvent('violation', { code: 'SESSION_FORK_BLOCKED', message });
    return { cancel: true };
  });
  pi.on('session_before_tree', (_event: any, ctx: any) => {
    const message = 'BotMosire protects the bound Pi branch; /tree is disabled while managed.';
    try { ctx.ui?.notify?.(message, 'warning'); } catch { /* UI may be unavailable. */ }
    sendEvent('violation', { code: 'SESSION_TREE_BLOCKED', message });
    return { cancel: true };
  });
  pi.on('session_tree', (event: any) => {
    sendEvent('violation', { code: 'BRANCH_CHANGED', message: `Pi branch changed from ${event?.oldLeafId ?? '?'} to ${event?.newLeafId ?? '?'}` });
    reportState();
  });

  pi.on('ui_prompt_start', () => { promptDepth++; reportState(); });
  pi.on('ui_prompt_end', () => { promptDepth = Math.max(0, promptDepth - 1); reportState(); tryInject(); });

  pi.on('input', (event: any) => {
    if (disposed) return;
    if (event?.source !== 'extension') humanPending = true;
  });

  pi.on('before_agent_start', (event: any) => {
    if (disposed) return;
    const now = Date.now();
    const details = event?.messageType === 'custom' ? event.message?.details : undefined;
    if (details && typeof details === 'object' && typeof details.batchId === 'string' && details.host === 'pi') {
      const batchId = details.batchId;
      const recovery = Number(details.recovery ?? 0);
      attempts = [];
      toolStarted = false;
      runBatches.add(`${batchId}:${recovery}`);
      activeBatch = { batchId, recovery };
      humanTurn = false;
      humanPending = false;
      lastCancelAcceptedKey = undefined;
      toolStats = new Map();
      currentToolCalls.clear();
      progress = {
        hostGeneration: config.hostGeneration, generation, batchId, recovery, phase: 'starting',
        startedAt: now, lastProgressAt: now, firstDeltaAt: null, lastDeltaAt: null,
        lastToolStartedAt: null, lastToolEndedAt: null, retryAt: null, progressSeq: 1,
        maxSilenceMs: 0, endedAt: null,
      };
    } else if (event?.messageType === 'user') {
      humanTurn = true;
      humanPending = false;
      activeBatch = null;
      progress = null;
    }
    sendEvent('run-start', { messageType: event?.messageType ?? 'unknown' });
    reportState();
    applyPrompt(event.systemPromptOptions);
  });
  pi.on('agent_start', () => {
    lastTurnOutcome = undefined;
    settleOutcome = undefined;
    sendEvent('agent-start', {});
    reportState();
  });
  pi.on('turn_end', (event: any) => {
    turnCount++;
    lastTurnOutcome = typeof event?.outcome === 'string' ? event.outcome : 'unknown';
    if (lastTurnOutcome === 'error') markRetry();
    sendEvent('turn-end', { outcome: lastTurnOutcome, turnIndex: event?.turnIndex });
    reportState();
  });
  pi.on('agent_before_settle', (event: any) => {
    settleOutcome = typeof event?.outcome === 'string' ? event.outcome : undefined;
    sendEvent('before-settle', { outcome: settleOutcome });
  });
  pi.on('agent_end', () => {
    sendEvent('agent-end', {});
    reportState();
  });
  pi.on('before_provider_request', () => {
    responseStatus = undefined;
    if (disposed || !activeBatch || !progress || humanTurn || currentToolCalls.size ||
        progress.phase === 'compacting' || progress.phase === 'settled') return;
    recordProgress(Date.now(), 'generating');
  });
  pi.on('after_provider_response', (event: any) => {
    if (disposed) return;
    if (typeof event?.status === 'number' && event.status >= 400) {
      responseStatus = event.status;
      markRetry();
    }
  });
  pi.on('message_update', (event: any) => {
    if (disposed || !progress || !activeBatch || humanTurn) return;
    if (event?.message?.role !== 'assistant') return;
    const assistantEvent = event?.assistantMessageEvent;
    const delta = assistantEvent && typeof assistantEvent.delta === 'string' ? assistantEvent.delta : '';
    if (!delta) return;
    const now = Date.now();
    progress.firstDeltaAt ??= now;
    progress.lastDeltaAt = now;
    recordProgress(now, currentToolCalls.size ? 'tool' : 'generating');
  });
  pi.on('agent_settled', (event: any) => {
    const outcome = event?.aborted ? 'aborted' : (settleOutcome ?? lastTurnOutcome ?? 'unknown');
    if (progress && progress.phase !== 'settled') {
      const now = Date.now();
      recordProgress(now, 'settled');
      progress.endedAt = now;
    }
    for (const key of runBatches) {
      const [batchId, recoveryText] = key.split(':');
      const recovery = Number(recoveryText);
      if (appendedTerminals.has(key)) continue;
      const data = {
        protocol: 1, host: 'pi', batchId, recovery, outcome, aborted: event?.aborted === true,
        turns: turnCount, tools: runTools.slice(-256), settledAt: Date.now(),
        attempts, safeToRetry: !toolStarted && !runTools.length && !humanPending && !humanTurn &&
          runBatches.size === 1 && attempts.length > 0 && attempts.every(attempt => !!attempt.failure),
        generation, connectionId, pid: process.pid, hostGeneration: config.hostGeneration,
      };
      try {
        pi.appendEntry('botmosire-turn', data);
        appendedTerminals.add(key);
      } catch (error) {
        sendEvent('terminal-error', { batchId, recovery, message: describe(error) });
      }
      send({ type: 'terminal', batchId, recovery, outcome, aborted: event?.aborted === true,
        tools: data.tools, generation, connectionId, pid: process.pid, hostGeneration: config.hostGeneration });
    }
    runBatches.clear();
    runTools = [];
    turnCount = 0;
    settleOutcome = undefined;
    lastTurnOutcome = undefined;
    currentToolCalls.clear();
    activeBatch = null;
    humanTurn = false;
    humanPending = false;
    lastCancelAcceptedKey = undefined;
    requestHeartbeatSoon();
  });

  pi.on('message_end', (event: any) => {
    const message = event?.message;
    if (message?.role === 'assistant') {
      const selection = modelSelection(ctxRef);
      if (selection && message.provider && message.model) {
        lastUsed = { ...selection, provider: message.provider, model: message.model };
        if (activeBatch && message.stopReason !== 'aborted') {
          const failure = message.stopReason === 'error' ? classifyFailure({ status: responseStatus,
            message: message.errorMessage }) : undefined;
          attempts.push({ at: Date.now(), selection: lastUsed, failure });
          if (attempts.length > 100) attempts.shift();
        }
      }
      if (message.stopReason === 'error') markRetry();
      else if (progress?.phase === 'generating') recordProgress(Date.now(), 'starting');
    }
    if (message?.role !== 'custom' || message?.customType !== 'botmosire-inbox') return;
    const details = message.details;
    if (details && typeof details === 'object' && typeof details.batchId === 'string' && details.host === 'pi') {
      runBatches.add(`${details.batchId}:${Number(details.recovery ?? 0)}`);
      sendEvent('delivered', { batchId: details.batchId, recovery: Number(details.recovery ?? 0) });
    }
    requestHeartbeatSoon();
  });

  pi.on('tool_execution_start', (event: any) => {
    toolStarted = true;
    const now = Date.now();
    const args = event?.args && typeof event.args === 'object' ? event.args : {};
    currentToolCalls.set(String(event?.toolCallId ?? ''), {
      name: String(event?.toolName ?? 'unknown'),
      ...(typeof args.operation === 'string' && /^[a-zA-Z0-9_.:-]{1,100}$/.test(args.operation) ? { operation: args.operation } : {}),
      startedAt: now,
    });
    if (progress && !humanTurn) {
      progress.lastToolStartedAt = now;
      recordProgress(now, 'tool');
    }
  });
  pi.on('tool_execution_end', (event: any) => {
    const now = Date.now();
    const call = currentToolCalls.get(String(event?.toolCallId ?? ''));
    currentToolCalls.delete(String(event?.toolCallId ?? ''));
    const name = call?.name ?? String(event?.toolName ?? 'unknown');
    runTools.push({ name, ...(call?.operation ? { operation: call.operation } : {}), isError: event?.isError === true });
    if (progress && !humanTurn) {
      const duration = Math.max(0, typeof event?.durationMs === 'number' && Number.isFinite(event.durationMs) ?
        event.durationMs : now - (call?.startedAt ?? now));
      const stat = toolStats.get(name) ?? { calls: 0, totalMs: 0, maxMs: 0 };
      stat.calls++;
      stat.totalMs += duration;
      stat.maxMs = Math.max(stat.maxMs, duration);
      toolStats.set(name, stat);
      progress.lastToolEndedAt = now;
      recordProgress(now, currentToolCalls.size ? 'tool' : 'starting');
    }
    sendEvent('tool-end', { toolName: name, operation: call?.operation, isError: event?.isError === true });
  });

  pi.on('model_select', (event: any) => {
    sendEvent('model', { model: modelSelection({ model: event?.model, thinkingLevel: ctxRef?.thinkingLevel }) });
    reportState();
  });
  pi.on('thinking_level_select', () => {
    sendEvent('model', { model: modelSelection(ctxRef) });
    reportState();
  });
  pi.on('session_before_compact', () => {
    if (disposed || !progress || humanTurn) return;
    recordProgress(Date.now(), 'compacting');
  });
  pi.on('session_compact', (event: any) => {
    if (progress && !humanTurn) recordProgress(Date.now(), event?.willRetry ? 'retrying' : 'starting');
    sendEvent('compaction', { reason: event?.reason, willRetry: event?.willRetry });
    reportState();
  });
  pi.on('session_compact_failed', (event: any) => {
    if (progress && !humanTurn) recordProgress(Date.now(), event?.willRetry ? 'retrying' : 'starting');
    sendEvent('compaction-failed', { reason: event?.reason, aborted: event?.aborted === true });
    reportState();
  });

  pi.on('session_shutdown', (event: any) => {
    if (disposed) return;
    activeBatch = null;
    progress = null;
    sendEvent('shutdown', { reason: event?.reason ?? 'quit' });
    if (event?.reason && !['quit', 'reload'].includes(event.reason)) {
      sendEvent('violation', { code: 'SESSION_REPLACED', message: `Pi session ended with reason ${event.reason}` });
    }
    disposed = true;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (injectTimer) clearInterval(injectTimer);
    if (catalogTimer) clearInterval(catalogTimer);
    if (retryTimer) clearTimeout(retryTimer);
    try { socket?.end(); } catch { /* Closing. */ }
    try { socket?.destroy(); } catch { /* Closing. */ }
    socket = undefined;
    ctxRef = undefined;
  });

  injectTimer = setInterval(() => {
    if (!disposed) tryInject();
  }, 100);
  injectTimer.unref?.();
  catalogTimer = setInterval(() => {
    if (disposed) return;
    refreshPluginTools();
    const ready = toolDefinitions.size > 0;
    if (ready !== toolReady) { toolReady = ready; reportState(); }
  }, 250);
  catalogTimer.unref?.();
}

export default function activate(pi: ExtensionApi): void {
  const configPath = process.env.BOTMOSIRE_PI_CONFIG;
  if (!configPath) return;
  let config: BridgeConfig;
  try { config = JSON.parse(readFileSync(configPath, 'utf8')) as BridgeConfig; }
  catch { return; }
  if (!config || config.protocol !== 1 || typeof config.socketPath !== 'string' || typeof config.sessionFile !== 'string' ||
      typeof config.sessionId !== 'string' || typeof config.dir !== 'string') return;
  startExtension(pi, config);
}
