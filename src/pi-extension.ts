import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { piPersona } from './pi-prompt.js';
import { version } from './version.js';
import { executeTool, nativeTools } from './mcp.js';
import { readPluginCatalog } from './plugins.js';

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
  let runBatches = new Set<string>();
  let runTools: Array<{ name: string; operation?: string; isError?: boolean }> = [];
  let turnCount = 0;
  let lastTurnOutcome: string | undefined;
  let settleOutcome: string | undefined;
  let currentToolCalls = new Map<string, { name: string; operation?: string }>();
  let lastState = { busy: false, idle: true };

  const connected = () => !!socket && !socket.destroyed && welcomed;

  function send(value: unknown): boolean {
    if (!socket || socket.destroyed) return false;
    try { socket.write(JSON.stringify(value) + '\n'); return true; }
    catch { return false; }
  }

  function sendEvent(event: string, data: Record<string, unknown> = {}): void {
    send({ type: 'event', event, generation, connectionId, pid: process.pid, ...data });
  }

  function reportState(extra: Record<string, unknown> = {}): void {
    if (!ctxRef) return;
    const idle = !!ctxRef.isIdle() && !ctxRef.hasPendingMessages?.() && promptDepth === 0;
    lastState = { busy: !idle, idle };
    send({ type: 'heartbeat', time: Date.now(), idle, busy: !idle, promptActive: promptDepth > 0,
      toolsReady: toolReady, tools: [...activeTools], model: modelSelection(ctxRef),
      leafId: ctxRef.sessionManager?.getLeafId?.() ?? null, modelControl: true,
      error: boundError, ...extra });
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
    const current = () => ({ sessionId: config.sessionId, next: modelSelection(ctx), lastUsed: modelSelection(ctx), pending: null });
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
      return await applyModel(ctx, saved.previous);
    }
    if (request.action === 'set') {
      if (!ctx.isIdle()) throw new Error('Pi model changes require an idle session; wait for the current turn to finish');
      const before = modelSelection(ctx);
      const provider = request.provider ?? before?.provider;
      const id = request.model ?? before?.model;
      if (!provider || !id) throw new Error('Specify both a provider and a model');
      const inherited = provider === before?.provider && id === before?.model ? before?.reasoningEffort : undefined;
      const effort = request.reasoningEffort === undefined ? inherited : request.reasoningEffort ?? undefined;
      const desired = { provider, model: id, ...(effort === undefined || effort === null ? {} : { reasoningEffort: String(effort) }) };
      return await applyModel(ctx, desired);
    }
    if (request.action === 'fallback') {
      throw new Error('DSH-style model failover is unavailable with the Pi host; use Pi native retries or set a model explicitly');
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

  async function applyModel(ctx: any, desired: { provider: string; model: string; reasoningEffort?: string }): Promise<unknown> {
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
    sendEvent('model', { model: after });
    return { ...currentFor(ctx), previous: before, desired: after, activation: 'immediate', saved: true };
  }

  function currentFor(ctx: any) {
    return { sessionId: config.sessionId, next: modelSelection(ctx), lastUsed: modelSelection(ctx), pending: null };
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
    if (!ctx.isIdle() || ctx.hasPendingMessages?.() || promptDepth > 0) return;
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

  pi.on('before_agent_start', (event: any) => {
    if (disposed) return;
    const details = event?.messageType === 'custom' ? event.message?.details : undefined;
    if (details && typeof details === 'object' && typeof details.batchId === 'string' && details.host === 'pi') {
      runBatches.add(`${details.batchId}:${Number(details.recovery ?? 0)}`);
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
  pi.on('agent_settled', (event: any) => {
    const outcome = event?.aborted ? 'aborted' : (settleOutcome ?? lastTurnOutcome ?? 'unknown');
    for (const key of runBatches) {
      const [batchId, recoveryText] = key.split(':');
      const recovery = Number(recoveryText);
      if (appendedTerminals.has(key)) continue;
      const data = {
        protocol: 1, host: 'pi', batchId, recovery, outcome, aborted: event?.aborted === true,
        turns: turnCount, tools: runTools.slice(-256), settledAt: Date.now(),
        generation, connectionId, pid: process.pid, hostGeneration: config.hostGeneration,
      };
      try {
        pi.appendEntry('botmosire-turn', data);
        appendedTerminals.add(key);
      } catch (error) {
        sendEvent('terminal-error', { batchId, recovery, message: describe(error) });
      }
      send({ type: 'terminal', batchId, recovery, outcome, aborted: event?.aborted === true,
        tools: data.tools, generation, connectionId, pid: process.pid });
    }
    runBatches.clear();
    runTools = [];
    turnCount = 0;
    settleOutcome = undefined;
    lastTurnOutcome = undefined;
    currentToolCalls.clear();
    requestHeartbeatSoon();
  });

  pi.on('message_end', (event: any) => {
    const message = event?.message;
    if (message?.role !== 'custom' || message?.customType !== 'botmosire-inbox') return;
    const details = message.details;
    if (details && typeof details === 'object' && typeof details.batchId === 'string' && details.host === 'pi') {
      runBatches.add(`${details.batchId}:${Number(details.recovery ?? 0)}`);
      sendEvent('delivered', { batchId: details.batchId, recovery: Number(details.recovery ?? 0) });
    }
    requestHeartbeatSoon();
  });

  pi.on('tool_execution_start', (event: any) => {
    const args = event?.args && typeof event.args === 'object' ? event.args : {};
    currentToolCalls.set(String(event?.toolCallId ?? ''), {
      name: String(event?.toolName ?? 'unknown'),
      ...(typeof args.operation === 'string' && /^[a-zA-Z0-9_.:-]{1,100}$/.test(args.operation) ? { operation: args.operation } : {}),
    });
  });
  pi.on('tool_execution_end', (event: any) => {
    const call = currentToolCalls.get(String(event?.toolCallId ?? ''));
    currentToolCalls.delete(String(event?.toolCallId ?? ''));
    runTools.push({ name: call?.name ?? String(event?.toolName ?? 'unknown'),
      ...(call?.operation ? { operation: call.operation } : {}), isError: event?.isError === true });
    sendEvent('tool-end', { toolName: call?.name ?? event?.toolName, operation: call?.operation, isError: event?.isError === true });
  });

  pi.on('model_select', (event: any) => {
    sendEvent('model', { model: modelSelection({ model: event?.model, thinkingLevel: ctxRef?.thinkingLevel }) });
    reportState();
  });
  pi.on('thinking_level_select', () => {
    sendEvent('model', { model: modelSelection(ctxRef) });
    reportState();
  });
  pi.on('session_compact', (event: any) => {
    sendEvent('compaction', { reason: event?.reason, willRetry: event?.willRetry });
  });
  pi.on('session_compact_failed', (event: any) => {
    sendEvent('compaction-failed', { reason: event?.reason, aborted: event?.aborted === true });
  });

  pi.on('session_shutdown', (event: any) => {
    if (disposed) return;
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
