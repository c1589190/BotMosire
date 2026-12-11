import { createHmac } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelAgent, ModelSelection } from './dsh-model.js';
import type { RecoverySession } from './dsh-inbox-recovery.js';
import { classifyFailure, effectiveModel, modelEventPath, modelKey, newModelEventId, readModelPolicy,
  type EffectiveModel, type ModelFailure, type ModelObservation } from './model-recovery.js';
import { writeJson } from './local.js';

export interface ObservedAgent extends ModelAgent {
  session: ModelAgent['session'] & RecoverySession;
  status: string;
  cancel(cause: { kind: 'user' }, options?: { keepInbox?: boolean }): void;
}
interface Position { turn: number; step: number }
export interface ModelStep extends Position {
  agent: ObservedAgent;
  modelSelection: ModelSelection;
  signal: AbortSignal;
}
export interface ModelError extends Position {
  agent: ObservedAgent;
  provider: string;
  signal?: AbortSignal;
  failure?: Parameters<typeof classifyFailure>[0];
}
interface RequestStep extends Position {
  configuration?: EffectiveModel;
  failed: number;
  firstFailure?: number;
  latest?: ModelFailure;
  startedAt?: number;
  lastProgress?: number;
  attempt?: string;
  alarm?: NodeJS.Timeout;
  halted: boolean;
}
export type StreamFrame =
  | ({ type: 'start'; attemptId: string } & Position)
  | { type: 'chunk'; attemptId: string; chunk?: { type: string } }
  | { type: 'end'; attemptId: string };

export function trackProfileRevision(home: string, profile: string, key: string): () => string {
  const paths = [join(home, 'profiles', profile, 'cordis.yml'), join(home, 'profiles', profile, 'cordis.patch.yml'),
    join(home, '.credentials.yaml')];
  let fingerprint = '';
  let revision = '';
  return () => {
    const next = paths.map(path => {
      const file = statSync(path, { throwIfNoEntry: false });
      return file ? `${file.ino}:${file.mtimeMs}:${file.size}` : '-';
    }).join('|');
    if (next !== fingerprint || !revision) {
      revision = profileRevision(paths, key);
      fingerprint = next;
    }
    return revision;
  };
}

function profileRevision(paths: string[], key: string): string {
  const hmac = createHmac('sha256', key);
  for (const file of paths) {
    try { hmac.update(file).update(readFileSync(file)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  // The envelope is local to the instance and keyed. Neither file contents nor environment secrets are reported.
  for (const name of Object.keys(process.env).filter(name => /(?:API_KEY|API_BASE|BASE_URL|_PROXY)$/.test(name)).sort()) {
    hmac.update(JSON.stringify([name, process.env[name]]));
  }
  return hmac.digest('hex').slice(0, 24);
}

export class DshModelObserver {
  private step?: RequestStep;
  private turn?: { id: number; cursor: number; models: Map<string, EffectiveModel>; failed?: ModelFailure; toolError?: boolean; succeeded?: boolean };

  constructor(private readonly dir: string, private readonly sessionId: string, private readonly revision: () => string,
    private readonly isLive: (agent: ObservedAgent) => boolean, private readonly canHalt: () => boolean,
    private readonly batchForTurn: (agent: ObservedAgent, turn: number) => string | undefined) {}

  begin({ agent, turn, step, modelSelection }: ModelStep) {
    if (!this.isLive(agent)) return;
    this.scan(agent);
    if (this.step?.turn === turn && this.step.step === step) return;
    this.stopAlarm();
    const configuration = effectiveModel(modelSelection, readModelPolicy(this.dir), this.revision());
    this.turn ??= { id: turn, cursor: Math.max(0, agent.session.seq - 1), models: new Map() };
    if (this.turn.id !== turn) this.turn = { id: turn, cursor: Math.max(0, agent.session.seq - 1), models: new Map() };
    if (configuration) this.turn.models.set(modelKey(configuration), configuration);
    this.step = { turn, step, configuration, failed: 0, halted: false };
  }

  stream(agent: ObservedAgent, frame: StreamFrame) {
    const step = this.step;
    if (!step || !this.isLive(agent)) return;
    if (frame.type === 'start' && frame.turn === step.turn && frame.step === step.step) {
      step.attempt = frame.attemptId;
      step.startedAt = Date.now();
      step.lastProgress = step.startedAt;
      const prepared = agent.session.requestHeader?.()?.config;
      const configuration = step.configuration;
      if (configuration && prepared?.provider === configuration.provider && prepared.model === configuration.model) {
        step.configuration = { ...configuration, reasoningEffort: prepared.reasoningEffort };
        if (this.turn?.id === step.turn) {
          this.turn.models.delete(modelKey(configuration));
          this.turn.models.set(modelKey(step.configuration), step.configuration);
        }
      }
    } else if (frame.type === 'chunk' && frame.attemptId === step.attempt &&
        frame.chunk && ['text-delta', 'reasoning-delta', 'tool-call-delta'].includes(frame.chunk.type)) {
      step.lastProgress = Date.now();
      // Productive streaming can outlast the backoff budget. Reassess if this attempt actually fails.
      this.stopAlarm();
    } else if (frame.type === 'end' && frame.attemptId === step.attempt) this.scan(agent);
  }

  fail({ agent, turn, step, provider, signal, failure }: ModelError): boolean {
    if (!this.isLive(agent) || signal?.aborted || !failure) return false;
    let active = this.step;
    if (!active || active.turn !== turn || active.step !== step) {
      // Older DSH variants can deliver failures without the selection hook.
      // The provider alone cannot establish the identity of a captured request.
      this.turn = { id: turn, cursor: Math.max(0, agent.session.seq - 1), models: new Map() };
      active = this.step = { turn, step, failed: 0, halted: false };
    }
    const kind = classifyFailure(failure);
    const now = Date.now();
    const configuration = active.configuration?.provider === provider ? active.configuration : undefined;
    if (this.turn?.id === turn) this.turn.failed = kind;
    this.emit({ turn, step, configuration, outcome: 'request-failed', failure: kind }, now);
    if (kind.kind === 'content') {
      this.stopAlarm();
      active.failed = 0;
      active.firstFailure = undefined;
      active.latest = undefined;
      return false;
    }
    const policy = readModelPolicy(this.dir);
    if (!policy.enabled || !this.canHalt()) return false;
    active.failed++;
    active.latest = kind;
    active.firstFailure ??= now;
    const remaining = active.firstFailure + policy.retryMs - now;
    if (kind.kind === 'authentication' || kind.kind === 'history' || active.failed > policy.retries ||
        (kind.retryAfterMs ?? 0) >= remaining) return this.halt(agent, active, signal);
    if (!active.alarm) {
      active.alarm = setTimeout(() => {
        try { this.scan(agent); this.halt(agent, active, signal); }
        catch { console.error('BotMosire could not record model recovery'); }
      }, remaining);
      active.alarm.unref();
    }
    return false;
  }

  private halt(agent: ObservedAgent, step: RequestStep, signal?: AbortSignal) {
    if (this.step !== step || step.halted || !step.latest || signal?.aborted || !this.canHalt() ||
        !this.isLive(agent) || agent.status !== 'running' || !readModelPolicy(this.dir).enabled) return false;
    step.halted = true;
    const batchId = this.batchForTurn(agent, step.turn);
    try {
      this.emit({ turn: step.turn, step: step.step, configuration: step.configuration, outcome: 'halt',
        failure: step.latest, batchId, input: visibleInput(agent.session) });
    } catch (error) {
      step.halted = false;
      throw error;
    }
    this.stopAlarm();
    agent.cancel({ kind: 'user' }, { keepInbox: true });
    return true;
  }

  scan(agent: ObservedAgent) {
    const turn = this.turn;
    const session = agent.session;
    if (!turn || !session.eventAt || !this.isLive(agent)) return;
    for (; turn.cursor < session.seq; turn.cursor++) {
      const event = session.eventAt(turn.cursor);
      if (!event || event.data.turn !== turn.id) continue;
      if (event.type === 'tool/result') {
        const result = event.data as { message?: { isError?: boolean; content?: { type?: string; text?: string }[] } };
        if (result.message?.isError || result.message?.content?.some(part => {
          if (part.type !== 'text' || !part.text) return false;
          try {
            const status = JSON.parse(part.text)?.status;
            return typeof status === 'string' && /^(?:FAILED(?:_[A-Z_]+)?|UNKNOWN)$/.test(status);
          } catch { return false; }
        })) turn.toolError = true;
      }
      const step = this.step;
      if (event.type === 'assistant/message' && step && step.step === event.data.step && step.turn === turn.id) {
        if ((event.data as { interrupted?: boolean }).interrupted) continue;
        const actual = (event.data as { message?: { source?: ModelSelection } }).message?.source;
        const configured = step.configuration;
        const header = session.requestHeader?.()?.config;
        const selection = actual && header && actual.provider === header.provider && actual.model === header.model ? header : actual;
        const configuration = configured && selection?.provider === configured.provider && selection.model === configured.model ?
          { ...configured, reasoningEffort: selection.reasoningEffort ?? configured.reasoningEffort } : configured;
        if (configuration && configured) {
          turn.models.delete(modelKey(configured));
          turn.models.set(modelKey(configuration), configuration);
        }
        this.emit({ turn: turn.id, step: event.data.step, configuration, outcome: 'request-ok' }, undefined,
          `step-${turn.id}-${event.seq}`);
        this.stopAlarm();
        turn.succeeded = true;
        turn.failed = undefined;
        this.step = undefined;
      }
      if (event.type === 'turn/end') {
        const reason = (event.data as { reason?: { kind?: string } }).reason?.kind;
        const outcome = reason === 'completed' && turn.succeeded ? turn.toolError ? 'tool-error' : 'completed' :
          this.step?.halted || (reason === 'error' && turn.failed) ? 'model-error' : reason === 'aborted' ? 'cancelled' : 'other';
        const configuration = turn.models.size === 1 ? turn.models.values().next().value : undefined;
        this.emit({ turn: turn.id, configuration, outcome, failure: turn.failed, endSeq: event.seq }, undefined,
          `end-${turn.id}-${event.seq}`);
        this.stopAlarm();
        this.step = undefined;
        this.turn = undefined;
        break;
      }
    }
  }

  status() {
    const step = this.step;
    if (!step) return null;
    const { turn, step: index, failed, startedAt, lastProgress, configuration, halted } = step;
    return { turn, step: index, failed, startedAt, lastProgress, configuration, halted };
  }

  close() { this.stopAlarm(); }

  private stopAlarm() {
    clearTimeout(this.step?.alarm);
    if (this.step) this.step.alarm = undefined;
  }

  private emit(row: Omit<ModelObservation, 'at' | 'id' | 'session'>, at = Date.now(), id = newModelEventId(at)) {
    writeJson(join(modelEventPath(this.dir), `${id}.json`), { ...row, session: this.sessionId, at, id }, row.outcome === 'halt');
  }
}

function visibleInput(session: RecoverySession) {
  if (!session.eventAt || !session.surface) return undefined;
  const modalities = new Set(['text']);
  let estimate = 0;
  let lastReported = 0;
  for (const seq of session.surface.nodes) {
    const data = session.eventAt(seq)?.data as { content?: unknown[]; message?: { content?: unknown[] };
      usage?: { inputTokens?: number } } | undefined;
    if (data?.usage?.inputTokens && Number.isFinite(data.usage.inputTokens)) lastReported = data.usage.inputTokens;
    const content = data?.message?.content ?? data?.content;
    if (!Array.isArray(content)) continue;
    for (const item of content) {
      if (typeof item !== 'object' || item === null) continue;
      const block = item as { type?: string; text?: string; arguments?: string };
      if (block.type && ['image', 'audio', 'video', 'pdf', 'document'].includes(block.type)) modalities.add(block.type);
      for (const text of [block.text, block.arguments]) {
        if (typeof text !== 'string') continue;
        estimate += text.length / 3 + (Buffer.byteLength(text) - text.length) / 2;
      }
    }
  }
  // Rough context floor. The harness still validates and compacts the actual request.
  return { modalities: [...modalities], tokens: Math.max(lastReported, Math.ceil(estimate)) };
}
