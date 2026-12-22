import { closeSync, fsyncSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureDshContext, type SessionQuery } from './dsh-context.js';
import { leaseMs, type DshReport } from './dsh.js';
import { readInboxPause, recoverInboxRequest, saveInboxPause, type InboxPause, type RecoverySession } from './dsh-inbox-recovery.js';
import type { Batch } from './inbox.js';
import { writeJson } from './local.js';
import { contextBatchFile } from './memory-format.js';
import { version } from './version.js';
import { existsSync, statSync } from 'node:fs';
import { readPluginCatalog } from './plugins.js';
import { executeTool, nativeToolName, nativeTools } from './mcp.js';
import { activatePendingModel, confirmPendingModel, controlDshModel, currentDshModel, type BridgeModelRequest,
  type ModelAgent, type ModelLlm } from './dsh-model.js';
import { DshModelObserver, trackProfileRevision, type ModelError, type ModelStep, type StreamFrame } from './dsh-model-observer.js';
import { modelRecoveryProtocol } from './model-recovery.js';
import { readMaintenance } from './upgrade.js';

type Session = ModelAgent['session'] & RecoverySession;
interface Agent {
  session: Session;
  status: string;
  ctx?: unknown;
  model?: ModelAgent['model'];
  followup(message: unknown): void;
  cancel(cause: { kind: 'user' }, options?: { keepInbox?: boolean }): void;
}
interface Config {
  sessionId: string;
  channel: string;
  intents: string;
  dir: string;
  entry: string;
  generation: string;
  preset?: string;
  recovery?: { home: string; profile: string };
}
interface Context {
  on?(event: 'agent/request-error', listener: (request: Parameters<typeof recoverInboxRequest>[0] & { agent: Agent },
    next: Parameters<typeof recoverInboxRequest>[3]) => ReturnType<typeof recoverInboxRequest>, options?: { prepend?: boolean }): () => void;
  on?(event: 'agent/pre-step', listener: (event: ModelStep, next: () => Promise<unknown>) => Promise<unknown>): () => void;
  on?(event: 'agent/assistant-stream', listener: (event: { agent: Agent; frame: StreamFrame }) => void): () => void;
  on?(event: 'agent/inbox/claimed', listener: (event: { agent: Agent; turn: number }) => void): () => void;
  effect(setup: () => () => void | Promise<void>): void;
  agents: {
    get(id: string): Agent | undefined;
    resume(options: { resumeSessionId: string; setup(scope: unknown, agent: Agent): Promise<void> }):
      Promise<{ agent?: Agent; dispose(): Promise<void> }>;
  };
  agentPresets: {
    defaultId?: string;
    presetForSession(session: Session): string | undefined;
    mount(scope: unknown, preset: string): Promise<unknown>;
    composedPreset?(scope: unknown): string | undefined;
    list?(): Promise<{ id: string; name?: string; broken?: string }[]>;
  };
  sessions: { flush(session: Session): Promise<boolean> };
  sessionQuery: SessionQuery;
  llm: ModelLlm;
  tools?: {
    setRoot?: unknown;
    getAll?(scope: Agent): readonly { name: string }[];
    execute?(input: { agent: Agent; signal: AbortSignal; calls: {
      type: 'tool-call'; id: string; name: string; arguments: string;
    }[] }): Promise<{ results: { result: { isError: boolean; value?: unknown } }[] }>;
    register(definition: {
      name: string;
      description: string;
      parameters: unknown;
      output: { schema: { type: 'string' }; render(args: unknown, text: string): { type: 'text'; text: string }[] };
      execute(args: unknown): Promise<string>;
    }, options?: { when: () => boolean }): () => void;
  };
  mcpManager?: {
    register(name: string, options: { transport: 'stdio'; command: string; args: string[] }): () => void;
    list(): { name: string; status?: { state?: string } }[];
  };
}

// Only the bma3 preset promises these native tools. Other presets may deliberately omit them.
const bma3Tools = [process.platform === 'win32' ? 'pwsh' : 'bash', 'read_image', 'subagent',
  'send_message', 'list_agents', 'interrupt_agent', 'wait_agent', 'plugin_manager',
  'session_search', 'session_event_search', 'session_event_read', 'session_event_trace', 'session_trace'];

export const name = 'botmosire-bridge';
export const inject = {
  agents: { required: true }, agentPresets: { required: true }, sessions: { required: true },
  sessionQuery: { required: true }, llm: { required: true },
  tools: { required: false }, mcpManager: { required: false },
};

function read<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function claim(path: string, parent: string, floor: number): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    writeFileSync(fd, JSON.stringify({ floor }));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const dir = openSync(parent, 'r');
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
  return true;
}

function inboxMessageId(batch: Batch) {
  return `botmosire-${batch.id}${batch.recovery ? '-model-recovery' : ''}`;
}

async function findEvidence(ctx: Context, sessionId: string, batch: Batch, floor: number): Promise<DshReport['batch']> {
  const records = await ctx.sessionQuery.listEvents(sessionId);
  for (const record of records) {
    if (record.seq < floor || record.type !== 'user/message') continue;
    const event = (await ctx.sessionQuery.readEvent({ sessionId, seq: record.seq, before: 0, after: 0 })).target;
    if (event.data.id !== inboxMessageId(batch)) continue;

    const start = records.findLast(candidate => candidate.seq >= floor && candidate.seq < record.seq && candidate.type === 'turn/start');
    const end = records.find(candidate => candidate.seq > record.seq && candidate.type === 'turn/end');
    if (start && end && !records.some(candidate => candidate.type === 'turn/start' && candidate.seq > record.seq && candidate.seq < end.seq)) {
      const boundary = (await ctx.sessionQuery.readEvent({ sessionId, seq: start.seq, before: 0, after: 0 })).target;
      const terminal = (await ctx.sessionQuery.readEvent({ sessionId, seq: end.seq, before: 0, after: 0 })).target;
      if (boundary.data.turn !== undefined && boundary.data.turn === terminal.data.turn) {
        const slice = records.filter(item => item.seq > start.seq && item.seq < end.seq);
        const retryableEnding = ['aborted', 'error'].includes(terminal.data.reason?.kind ?? '');
        let safeToRetry = retryableEnding && !batch.recovery && !batch.debug &&
          !slice.some(item => ['assistant/message', 'tool/call', 'tool/result'].includes(item.type));
        for (const row of safeToRetry ? slice.filter(item => item.type === 'user/message' && item.seq !== record.seq) : []) {
          const data = (await ctx.sessionQuery.readEvent({ sessionId, seq: row.seq, before: 0, after: 0 })).target.data;
          const source = (data as { source?: { kind?: string } }).source?.kind;
          if (!source || !['runtime-context', 'skill-catalog', 'time-context'].includes(source)) safeToRetry = false;
        }
        const tools: { sequence: number; operation?: string }[] = [];
        for (const row of retryableEnding ? slice.filter(item => item.type === 'tool/call').slice(-24) : []) {
          const data = (await ctx.sessionQuery.readEvent({ sessionId, seq: row.seq, before: 0, after: 0 })).target.data as
            { name?: string; arguments?: string };
          let operation: string | undefined;
          if (data.name?.startsWith('bm_qq_') && typeof data.arguments === 'string') {
            try {
              const arg = JSON.parse(data.arguments)?.operation;
              if (typeof arg === 'string' && /^[a-zA-Z0-9_.:-]{1,100}$/.test(arg)) operation = arg;
            } catch { /* A logged tool call may have invalid arguments. */ }
          }
          tools.push({ sequence: row.seq, operation });
        }
        return { id: batch.id, phase: 'finished', outcome: terminal.data.reason?.kind ?? 'unknown',
          turn: Number(boundary.data.turn), endSeq: end.seq, safeToRetry, recovery: batch.recovery, tools };
      }
    }
    return { id: batch.id, phase: 'accepted', recovery: batch.recovery };
  }
}

function registerBridgeTools(ctx: Context, config: Config) {
  if (ctx.tools) {
    const registry = ctx.tools;
    const disposers: (() => void)[] = [];
    const extensions = new Map<string, { serialized: string; unregister: () => void }>();
    let lastCatalog = '';
    const dispose = () => {
      for (const item of extensions.values()) item.unregister();
      extensions.clear();
      for (const unregister of disposers.reverse()) unregister();
    };
    const register = (rawName: string, description: string, parameters: unknown, when?: () => boolean) =>
      registry.register({
        name: nativeToolName(rawName), description, parameters,
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        async execute(args) { return JSON.stringify(await executeTool(config.dir, rawName, args, true)); },
      }, when && !registry.setRoot ? { when } : undefined);
    // RC2 dropped register(definition, { when }). Keep conditional tools out
    // of its registry until the source is available.
    const conditional = nativeTools(config.dir).filter(tool => registry.setRoot && tool.when);
    const visible = new Map<string, () => void>();
    disposers.push(() => { for (const remove of visible.values()) remove(); });
    const refresh = () => {
      for (const tool of conditional) {
        const remove = visible.get(tool.name);
        if (tool.when!()) {
          if (!remove) visible.set(tool.name, register(tool.rawName, tool.description, tool.inputSchema));
        } else if (remove) {
          remove();
          visible.delete(tool.name);
        }
      }
      const file = statSync(join(config.dir, 'plugin-tools.json'), { throwIfNoEntry: false });
      const key = file ? file.ino + ':' + file.mtimeMs : '';
      if (key === lastCatalog) return;
      const { tools } = readPluginCatalog(config.dir);
      const names = new Set(tools.map(tool => tool.name));
      for (const [name, item] of extensions) {
        if (!names.has(name)) { item.unregister(); extensions.delete(name); }
      }
      for (const tool of tools) {
        const serialized = JSON.stringify(tool);
        const previous = extensions.get(tool.name);
        if (previous?.serialized === serialized) continue;
        previous?.unregister();
        extensions.delete(tool.name);
        extensions.set(tool.name, { serialized, unregister: register(tool.name, tool.description, tool.inputSchema) });
      }
      lastCatalog = key;
    };
    try {
      for (const tool of nativeTools(config.dir)) {
        if (registry.setRoot && tool.when) continue;
        disposers.push(register(tool.rawName, tool.description, tool.inputSchema, tool.when));
      }
      refresh();
    } catch (error) {
      dispose();
      throw error;
    }
    return { transport: 'native' as const, state: () => 'connected', name: nativeToolName, dispose, refresh };
  }
  const manager = ctx.mcpManager;
  if (!manager) throw new Error('BotMosire requires the DSH tool registry or MCP manager');
  const dispose = manager.register('botmosire', {
    transport: 'stdio', command: process.execPath,
    args: [config.entry, '--data-dir', config.dir, '--mcp-stdio'],
  });
  return { transport: 'mcp' as const, name: (raw: string) => 'mcp__botmosire__' + raw, dispose,
    refresh: undefined, state: () => manager.list().find(server => server.name === 'botmosire')?.status?.state ?? 'unknown' };
}

export function apply(ctx: Context, config: Config): void {
  const inChannel = (file: string) => join(config.channel, file);
  const captureContext = captureDshContext(ctx.sessionQuery, config.sessionId, inChannel(contextBatchFile));
  const tools = registerBridgeTools(ctx, config);
  let disposed = false;
  let contextError = false;
  let working = false;
  let checkedAgent: Agent | undefined;
  let probeAfter = 0;
  let managementProbe: 'passed' | 'failed' | undefined;
  let resume: Awaited<ReturnType<Context['agents']['resume']>> | undefined;
  let tryResumeAfter = 0;
  let lastCancel: string | undefined;
  let progress: DshReport['batch'];
  let scannedSeq: number | undefined;
  let scannedBatch: string | undefined;
  let mountedPreset: string | undefined;
  let presets: DshReport['presets'];
  let nextInventory = 0;
  let refreshingInventory = false;
  let drained: string | undefined;
  let lastModelControl: string | undefined;
  let modelControlBusy = false;
  let pendingPause: InboxPause | undefined;

  function persistPause(): void {
    if (!pendingPause) return;
    try {
      saveInboxPause(config.dir, pendingPause);
      pendingPause = undefined;
    } catch {
      // Keep delivery paused in this process and retry while the bridge is alive.
    }
  }

  const liveAgent = (agent: ModelAgent) => !disposed && agent.session.id === config.sessionId &&
    ctx.agents.get(config.sessionId) === agent;
  const revision = config.recovery && trackProfileRevision(config.recovery.home, config.recovery.profile,
    readFileSync(join(config.dir, 'model-revision-key'), 'utf8'));
  function activeBatchFor(agent: ModelAgent, turn: number) {
    const offer = read<Batch>(inChannel('offer.json'));
    if (!offer || offer.sessionId !== config.sessionId) return;
    for (let seq = (agent.session.seq ?? 0) - 1; seq >= 0; seq--) {
      const event = agent.session.eventAt?.(seq);
      if (!event || event.type === 'turn/start' || event.type === 'turn/end') return;
      if (event.type === 'user/message' && event.data.id === inboxMessageId(offer)) {
        while (--seq >= 0) {
          const start = agent.session.eventAt?.(seq);
          if (!start || start.type === 'turn/end') return;
          if (start.type === 'turn/start') return start.data.turn === turn ? offer.id : undefined;
        }
      }
    }
  }
  const observer = revision && ctx.on ? new DshModelObserver(config.dir, config.sessionId, revision, liveAgent,
    () => !disposed && !readMaintenance(config.dir),
    activeBatchFor) : undefined;
  const stopStream = observer && ctx.on?.('agent/assistant-stream', ({ agent, frame }) => observer.stream(agent, frame));
  let claimedModel: ReturnType<typeof activatePendingModel>;
  const stopClaimed = ctx.on?.('agent/inbox/claimed', ({ agent, turn }) => {
    if (liveAgent(agent) && !readMaintenance(config.dir)) claimedModel = activatePendingModel(agent, config.dir, turn) ?? claimedModel;
  });
  const stopStep = ctx.on?.('agent/pre-step', async (event, next) => {
    if (liveAgent(event.agent)) {
      if (claimedModel) {
        await confirmPendingModel(event.agent, config.dir, claimedModel, () => ctx.sessions.flush(event.agent.session));
        claimedModel = undefined;
      }
      observer?.begin(event);
    }
    return next();
  });
  const stopRecovery = ctx.on?.('agent/request-error', (request, next) => {
    try {
      if (observer?.fail(request as ModelError)) return Promise.resolve(undefined);
    } catch { console.error('BotMosire could not observe the model failure'); }
    return recoverInboxRequest(request, () => {
      const agent = request.agent;
      if (disposed || agent.session.id !== config.sessionId || ctx.agents.get(config.sessionId) !== agent) return;
      if (modelControlBusy) return;
      const offer = read<Batch>(inChannel('offer.json'));
      if (!offer || offer.sessionId !== config.sessionId || offer.debug) return;
      return { session: agent.session, batchId: offer.id, flush: () => ctx.sessions.flush(agent.session) };
    }, pause => {
      pendingPause = pause;
      tools.refresh?.();
      persistPause();
      console.warn(`BotMosire Inbox delivery paused after repeated Content Exists Risk: ${pause.batchId}`);
    }, next);
  }, { prepend: true });
  const nativePreset = (agent: Agent) => ctx.agentPresets.presetForSession(agent.session) ?? ctx.agentPresets.defaultId;
  const effectivePreset = (agent: Agent) => agent.ctx && ctx.agentPresets.composedPreset ?
    ctx.agentPresets.composedPreset(agent.ctx) : mountedPreset;

  let inventory: { agent: Agent; until: number; missing?: string[] } | undefined;
  function checkTools(agent: Agent) {
    if (inventory?.agent === agent && Date.now() < inventory.until) return inventory.missing;
    let missing: string[] | undefined;
    try {
      const definitions = ctx.tools?.getAll?.(agent);
      if (definitions) {
        const visible = new Set(definitions.map(tool => tool.name));
        missing = bma3Tools.filter(name => !visible.has(name));
      }
    } catch { /* The scoped registry may be unavailable while DSH mounts plugins. */ }
    inventory = { agent, until: Date.now() + 3000, missing };
    return missing;
  }

  const modelRequestPath = inChannel('model-request.json');
  function handleModelControl(agent: Agent): void {
    if (modelControlBusy || !agent.model || !ctx.llm) return;
    const request = read<{ id: string; expires: number; value: BridgeModelRequest }>(modelRequestPath);
    if (!request || lastModelControl === request.id || request.expires <= Date.now()) return;
    lastModelControl = request.id;
    modelControlBusy = true;
    const live = () => !disposed && request.expires > Date.now() &&
      ctx.agents.get(config.sessionId) === agent && read<{ id: string }>(modelRequestPath)?.id === request.id &&
      (request.value.action !== 'fallback' || !readMaintenance(config.dir));
    const reply = (result: { ok: true; value: unknown } | { ok: false; error: string }) => {
      if (live()) writeJson(inChannel('model-response.json'), { id: request.id, ...result });
    };
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('DSH model validation timed out')), Math.max(1, request.expires - Date.now()));
      timer.unref();
    });
    const apply = controlDshModel(agent, ctx.llm, config.dir, request.value, () => ctx.sessions.flush(agent.session), live);
    void Promise.race([apply, deadline])
      .then(value => reply({ ok: true, value }), error => reply({ ok: false,
        error: error instanceof Error ? error.message.slice(0, 300) : 'DSH model operation failed' }))
      .catch(() => undefined).finally(() => { clearTimeout(timer); modelControlBusy = false; });
  }

  async function tick(): Promise<void> {
    if (disposed || working) return;
    working = true;
    let agent: Agent | undefined;
    let issue: string | undefined;
    try {
      tools.refresh?.();
      persistPause();
      const lease = read<{ time: number }>(inChannel('lease.json'));
      if (!lease || Date.now() - lease.time >= leaseMs) {
        process.kill(process.pid, 'SIGTERM');
        return;
      }
      if (!refreshingInventory && Date.now() >= nextInventory && ctx.agentPresets.list) {
        nextInventory = Date.now() + 3000;
        refreshingInventory = true;
        void ctx.agentPresets.list().then(rows => {
          presets = rows.map(row => ({ id: row.id, name: row.name, available: !row.broken }));
        }).catch(() => { presets = undefined; }).finally(() => { refreshingInventory = false; });
      }
      agent = ctx.agents.get(config.sessionId);
      if (!agent && Date.now() >= tryResumeAfter) {
        tryResumeAfter = Date.now() + 2000;
        resume = await ctx.agents.resume({
          resumeSessionId: config.sessionId,
          async setup(scope, restored) {
            const preset = config.preset ?? nativePreset(restored);
            if (preset) await ctx.agentPresets.mount(scope, preset);
            mountedPreset = preset;
          },
        });
        if (disposed) { await resume.dispose(); return; }
        agent = resume.agent ?? ctx.agents.get(config.sessionId);
      }
      if (!agent || agent.session.id !== config.sessionId) return;
      if (config.preset && effectivePreset(agent) !== config.preset) {
        issue = 'DSH_PRESET_MISMATCH';
        return;
      }

      if (ctx.tools?.execute && checkedAgent !== agent && agent.status === 'idle' && Date.now() >= probeAfter) {
        probeAfter = Date.now() + 5000;
        const upgrade = existsSync(join(config.dir, 'upgrade.json'));
        try {
          const response = await ctx.tools.execute({
            agent, signal: AbortSignal.timeout(5000),
            calls: [{ type: 'tool-call', id: 'bm-probe-' + config.generation,
              name: nativeToolName(upgrade ? 'harness_upgrade' : 'harness_status'),
              arguments: upgrade ? '{"action":"status"}' : '{}' }],
          });
          const result = response.results[0]?.result;
          const value = !result?.isError && typeof result?.value === 'string' && JSON.parse(result.value);
          if (upgrade ? !Array.isArray(value) : value?.processes?.agent?.generation !== config.generation) {
            throw new Error('Unexpected management response');
          }
          checkedAgent = agent;
          managementProbe = 'passed';
        } catch { managementProbe = 'failed'; }
      }

      const drainId = read<{ id: string }>(inChannel('drain.json'))?.id;
      if (observer) observer.scan(agent);
      if (!drainId && agent.status === 'idle' && !modelControlBusy && !readMaintenance(config.dir)) {
        const pending = activatePendingModel(agent, config.dir);
        if (pending) await confirmPendingModel(agent, config.dir, pending, () => ctx.sessions.flush(agent!.session));
      }
      if (!drainId) handleModelControl(agent);
      if (!drainId || agent.status !== 'idle') drained = undefined;
      else if (drained !== drainId && await ctx.sessions.flush(agent.session) && agent.status === 'idle') drained = drainId;
      if (agent.status === 'idle' && !drainId) {
        void captureContext(agent.session.seq, () => disposed).catch(() => {
          if (contextError) return;
          contextError = true;
          console.error('BotMosire could not read DSH context. Retrying when idle.');
        });
      }

      const cancel = read<{ id: string }>(inChannel('cancel.json'));
      if (cancel && cancel.id !== lastCancel && /^[a-f0-9-]{36}$/.test(cancel.id)) {
        lastCancel = cancel.id;
        if (claim(inChannel(`cancel-${cancel.id}`), config.channel, agent.session.seq) && agent.status === 'running') {
          agent.cancel({ kind: 'user' });
        }
      }
      const offer = read<Batch>(inChannel('offer.json'));
      if (!offer || offer.sessionId !== config.sessionId || !/^[a-f0-9-]{36}$/.test(offer.id)) {
        progress = undefined;
        scannedBatch = undefined;
        return;
      }

      const messageId = inboxMessageId(offer);
      if (scannedBatch !== messageId) {
        scannedBatch = messageId;
        scannedSeq = undefined;
        progress = undefined;
      }
      if (progress?.phase === 'finished') return;
      const path = join(config.intents, `${offer.id}${offer.recovery ? '-model-recovery' : ''}.json`);
      const intent = read<{ floor: number }>(path);
      if (intent) {
        if (scannedSeq === agent.session.seq) return;
        const seq = agent.session.seq;
        const evidence = await findEvidence(ctx, config.sessionId, offer, intent.floor);
        if (evidence && !await ctx.sessions.flush(agent.session)) throw new Error('DSH storage did not acknowledge flush');
        progress = evidence ?? { id: offer.id, phase: 'uncertain', recovery: offer.recovery };
        scannedSeq = seq;
        return;
      }
      if (offer.acceptedAt && !offer.recovery) {
        progress = { id: offer.id, phase: 'uncertain' };
        return;
      }
      if (offer.debug && offer.debug.expiresAt <= Date.now()) {
        progress = { id: offer.id, phase: 'expired' };
        return;
      }
      if (offer.debug && tools.state() !== 'connected') return;
      if (pendingPause || readInboxPause(config.dir)) return;
      if (agent.status === 'idle' && claim(path, config.intents, agent.session.seq)) {
        const text = offer.debug
          ? JSON.stringify({ source: 'debug', requestId: offer.debug.requestId, question: offer.messages[0].text,
            instructions: `Answer this operator question by calling ${tools.name('debug_reply')} with this requestId and your answer as text.` })
          : offer.low ? JSON.stringify({ source: 'inbox', priority: 'low', batchId: offer.id, ...offer.low,
            instructions: `Low-priority digest. Use ${tools.name('inbox_panel')} with this batchId if you need to review individual entries.` })
          : offer.messages.map(event => JSON.stringify({ source: event.source, id: event.id, sequence: event.sequence, text: event.text,
            autoInjection: event.autoInjection,
            qq: event.qq && { account: event.qq.account, kind: event.qq.kind, peer: event.qq.peer, sender: event.qq.sender,
              mentioned: event.qq.mentioned, replyId: event.qq.replyId,
              attachments: event.qq.segments.flatMap((entry, segment) =>
                ['image', 'forward', 'record', 'file', 'video'].includes(entry.type) ? [{ segment, type: entry.type }] : []) } })).join('\n');
        agent.followup({
          id: messageId, role: 'user',
          content: [{ type: 'text', text: offer.recovery ? `恢复 Inbox 原批次 ${offer.id}。上次模型请求中止。\n${text}` : text }],
          source: { kind: 'botmosire-inbox', batchId: offer.id, ...(offer.recovery ? { modelRecovery: true } : {}) },
        });
      }
    } catch {
      issue = agent ? 'DSH_BRIDGE_ERROR' : 'DSH_SESSION_UNAVAILABLE';
    } finally {
      working = false;
      if (!disposed) {
        const toolsState = tools.state();
        const preset = agent && effectivePreset(agent);
        const needsInventory = agent && (preset ?? nativePreset(agent)) === 'bma3';
        const missingTools = agent && needsInventory ? checkTools(agent) : undefined;
        writeJson(inChannel('report.json'), {
          generation: config.generation, sessionId: config.sessionId, time: Date.now(),
          ready: agent?.session.id === config.sessionId && !issue, busy: agent?.status === 'running',
          // Older runtime and upgrade readers use mcp as the tool-readiness field.
          mcp: toolsState,
          toolsTransport: tools.transport,
          toolsReady: toolsState === 'connected' && (!needsInventory || missingTools?.length === 0),
          missingTools,
          toolInventoryError: needsInventory && !missingTools ? true : undefined,
          managementProbe: checkedAgent === agent && agent ? managementProbe : managementProbe === 'failed' ? 'failed' : undefined,
          bridgeVersion: version,
          inboxRecovery: !!stopRecovery,
          inboxPausePending: pendingPause,
          nativePreset: agent && nativePreset(agent),
          preset,
          presets,
          modelControl: !!agent?.model && !!ctx.llm,
          model: agent && currentDshModel(agent, config.dir),
          modelRecovery: observer && revision ? { protocol: modelRecoveryProtocol, revision: revision(), active: observer.status() } : undefined,
          drained: agent?.status === 'idle' ? drained : undefined,
          error: issue, batch: progress,
        } satisfies DshReport);
      }
    }
  }

  const run = () => { void tick().catch(() => console.error('BotMosire bridge could not write its status')); };
  const timer = setInterval(run, 200);
  ctx.effect(() => async () => {
    disposed = true;
    clearInterval(timer);
    stopRecovery?.();
    stopStep?.();
    stopClaimed?.();
    stopStream?.();
    observer?.close();
    tools.dispose();
    await resume?.dispose();
  });
  run();
}
