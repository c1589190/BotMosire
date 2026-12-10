import { closeSync, fsyncSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureDshContext, type SessionQuery } from './dsh-context.js';
import { leaseMs, type DshReport } from './dsh.js';
import { readInboxPause, recoverInboxRequest, saveInboxPause, type InboxPause, type RecoverySession } from './dsh-inbox-recovery.js';
import type { Batch } from './inbox.js';
import { writeJson } from './local.js';
import { contextBatchFile } from './memory-format.js';
import { version } from './version.js';
import { statSync } from 'node:fs';
import { readPluginCatalog } from './plugins.js';
import { executeTool, nativeToolName, nativeTools } from './mcp.js';
import { controlDshModel, currentDshModel, type ModelAgent, type ModelLlm, type ModelRequest } from './dsh-model.js';

type Session = ModelAgent['session'] & RecoverySession;
interface Agent {
  session: Session;
  status: string;
  ctx?: unknown;
  model?: ModelAgent['model'];
  followup(message: unknown): void;
  cancel(cause: { kind: 'user' }): void;
}
interface Config {
  sessionId: string;
  channel: string;
  intents: string;
  dir: string;
  entry: string;
  generation: string;
  preset?: string;
}
interface Context {
  on?(event: 'agent/request-error', listener: (request: Parameters<typeof recoverInboxRequest>[0] & { agent: Agent },
    next: Parameters<typeof recoverInboxRequest>[3]) => ReturnType<typeof recoverInboxRequest>): () => void;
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

async function findEvidence(ctx: Context, sessionId: string, batchId: string, floor: number): Promise<DshReport['batch']> {
  const records = await ctx.sessionQuery.listEvents(sessionId);
  for (const record of records) {
    if (record.seq < floor || record.type !== 'user/message') continue;
    const event = (await ctx.sessionQuery.readEvent({ sessionId, seq: record.seq, before: 0, after: 0 })).target;
    if (event.data.id !== `botmosire-${batchId}`) continue;

    const start = records.findLast(candidate => candidate.seq >= floor && candidate.seq < record.seq && candidate.type === 'turn/start');
    const end = records.find(candidate => candidate.seq > record.seq && candidate.type === 'turn/end');
    if (start && end && !records.some(candidate => candidate.type === 'turn/start' && candidate.seq > record.seq && candidate.seq < end.seq)) {
      const boundary = (await ctx.sessionQuery.readEvent({ sessionId, seq: start.seq, before: 0, after: 0 })).target;
      const terminal = (await ctx.sessionQuery.readEvent({ sessionId, seq: end.seq, before: 0, after: 0 })).target;
      if (boundary.data.turn !== undefined && boundary.data.turn === terminal.data.turn) {
        return { id: batchId, phase: 'finished', outcome: terminal.data.reason?.kind ?? 'unknown' };
      }
    }
    return { id: batchId, phase: 'accepted' };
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
      }, when && { when });
    const refresh = () => {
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

  const stopRecovery = ctx.on?.('agent/request-error', (request, next) =>
    recoverInboxRequest(request, () => {
      const agent = request.agent;
      if (disposed || agent.session.id !== config.sessionId || ctx.agents.get(config.sessionId) !== agent) return;
      const offer = read<Batch>(inChannel('offer.json'));
      if (!offer || offer.sessionId !== config.sessionId || offer.debug) return;
      return { session: agent.session, batchId: offer.id, flush: () => ctx.sessions.flush(agent.session) };
    }, pause => {
      pendingPause = pause;
      tools.refresh?.();
      persistPause();
      console.warn(`BotMosire Inbox delivery paused after repeated Content Exists Risk: ${pause.batchId}`);
    }, next));
  const nativePreset = (agent: Agent) => ctx.agentPresets.presetForSession(agent.session) ?? ctx.agentPresets.defaultId;
  const effectivePreset = (agent: Agent) => agent.ctx && ctx.agentPresets.composedPreset ?
    ctx.agentPresets.composedPreset(agent.ctx) : mountedPreset;

  const modelRequestPath = inChannel('model-request.json');
  function handleModelControl(agent: Agent): void {
    if (modelControlBusy || !agent.model || !ctx.llm) return;
    const request = read<{ id: string; expires: number; value: ModelRequest }>(modelRequestPath);
    if (!request || lastModelControl === request.id || request.expires <= Date.now()) return;
    lastModelControl = request.id;
    modelControlBusy = true;
    const live = () => !disposed && request.expires > Date.now() &&
      ctx.agents.get(config.sessionId) === agent && read<{ id: string }>(modelRequestPath)?.id === request.id;
    const reply = (result: { ok: true; value: unknown } | { ok: false; error: string }) => {
      if (live()) writeJson(inChannel('model-response.json'), { id: request.id, ...result });
    };
    void controlDshModel(agent, ctx.llm, config.dir, request.value, () => ctx.sessions.flush(agent.session), live)
      .then(value => reply({ ok: true, value }), error => reply({ ok: false,
        error: error instanceof Error ? error.message.slice(0, 300) : 'DSH model operation failed' }))
      .catch(() => undefined).finally(() => { modelControlBusy = false; });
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

      const drainId = read<{ id: string }>(inChannel('drain.json'))?.id;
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

      if (scannedBatch !== offer.id) {
        scannedBatch = offer.id;
        scannedSeq = undefined;
        progress = undefined;
      }
      if (progress?.phase === 'finished') return;
      const path = join(config.intents, `${offer.id}.json`);
      const intent = read<{ floor: number }>(path);
      if (intent) {
        if (scannedSeq === agent.session.seq) return;
        const seq = agent.session.seq;
        const evidence = await findEvidence(ctx, config.sessionId, offer.id, intent.floor);
        if (evidence && !await ctx.sessions.flush(agent.session)) throw new Error('DSH storage did not acknowledge flush');
        progress = evidence ?? { id: offer.id, phase: 'uncertain' };
        scannedSeq = seq;
        return;
      }
      if (offer.acceptedAt) {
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
            qq: event.qq && { account: event.qq.account, kind: event.qq.kind, peer: event.qq.peer, sender: event.qq.sender,
              mentioned: event.qq.mentioned, replyId: event.qq.replyId,
              attachments: event.qq.segments.flatMap((entry, segment) =>
                ['image', 'forward', 'record', 'file', 'video'].includes(entry.type) ? [{ segment, type: entry.type }] : []) } })).join('\n');
        agent.followup({
          id: `botmosire-${offer.id}`, role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: 'botmosire-inbox', batchId: offer.id },
        });
      }
    } catch {
      issue = agent ? 'DSH_BRIDGE_ERROR' : 'DSH_SESSION_UNAVAILABLE';
    } finally {
      working = false;
      if (!disposed) {
        const toolsState = tools.state();
        writeJson(inChannel('report.json'), {
          generation: config.generation, sessionId: config.sessionId, time: Date.now(),
          ready: agent?.session.id === config.sessionId && !issue, busy: agent?.status === 'running',
          // Older runtime and upgrade readers use mcp as the tool-readiness field.
          mcp: toolsState,
          toolsTransport: tools.transport,
          toolsReady: toolsState === 'connected',
          bridgeVersion: version,
          inboxRecovery: !!stopRecovery,
          inboxPausePending: pendingPause,
          nativePreset: agent && nativePreset(agent),
          preset: agent && effectivePreset(agent),
          presets,
          modelControl: !!agent?.model && !!ctx.llm,
          model: agent && currentDshModel(agent),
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
    tools.dispose();
    await resume?.dispose();
  });
  run();
}
