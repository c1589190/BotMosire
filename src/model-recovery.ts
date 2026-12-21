import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelSelection } from './dsh-model.js';
import { writeJson } from './local.js';
import { configKeys, configObject } from './runtime-config.js';

export const modelRecoveryProtocol = 1;
const period = 86_400_000;
const samples = 100;

export type FailureKind = 'authentication' | 'history' | 'rate-limit' | 'transient' | 'content' | 'other';
export interface ModelFailure { kind: FailureKind; contentStage?: 'input' | 'output'; status?: number; retryAfterMs?: number }
export interface ModelRoute { route: string; revision: string; gateway: string; credential: string }
export interface EffectiveModel extends ModelSelection, ModelRoute {}
export interface ModelPolicy {
  enabled: boolean;
  pinned: boolean;
  retries: number;
  retryMs: number;
  cooldownMs: number;
  routes: Record<string, ModelRoute>;
  candidates: ModelSelection[];
}
export const defaultModelPolicy: ModelPolicy = {
  enabled: true, pinned: false, retries: 2, retryMs: 45_000, cooldownMs: 600_000, routes: {}, candidates: [],
};
export type ModelRecoveryRequest = { action: 'health' | 'resume' } | { action: 'policy'; patch: Partial<ModelPolicy> };

function label(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/.test(value);
}

function alias(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(value) &&
    !/^(?:sk-|AIza)/i.test(value);
}

export function sameSelection(a: ModelSelection | null | undefined, b: ModelSelection | null | undefined): boolean {
  return a?.provider === b?.provider && a?.model === b?.model && a?.reasoningEffort === b?.reasoningEffort;
}

export function recoveryRequest(value: unknown): ModelRecoveryRequest {
  const request = configObject(value);
  if (request.action === 'health' || request.action === 'resume') {
    configKeys(request, ['action']);
    return { action: request.action };
  }
  if (request.action !== 'policy') throw new Error('Expected health, policy or resume');
  configKeys(request, ['action', 'patch']);
  const input = configObject(request.patch);
  configKeys(input, Object.keys(defaultModelPolicy));
  if (!Object.keys(input).length) throw new Error('Expected a model policy update');
  const patch: Partial<ModelPolicy> = {};
  for (const key of ['enabled', 'pinned'] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'boolean') throw new Error('Expected a boolean for ' + key);
    patch[key] = input[key];
  }
  for (const [key, min, max] of [['retries', 0, 10], ['retryMs', 100, 300_000], ['cooldownMs', 100, period]] as const) {
    const n = input[key];
    if (n === undefined) continue;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) throw new Error('Invalid ' + key);
    patch[key] = n;
  }
  if (input.candidates !== undefined) {
    if (!Array.isArray(input.candidates) || input.candidates.length > 16) throw new Error('Invalid candidate list');
    patch.candidates = input.candidates.map(candidate => {
      const entry = configObject(candidate);
      configKeys(entry, ['provider', 'model', 'reasoningEffort']);
      const { provider, model, reasoningEffort } = entry;
      if (!label(provider) || !label(model) || (reasoningEffort !== undefined && !label(reasoningEffort))) {
        throw new Error('Invalid model candidate');
      }
      return { provider, model, reasoningEffort };
    });
  }
  if (input.routes !== undefined) {
    const entries = Object.entries(configObject(input.routes));
    if (entries.length > 32) throw new Error('Invalid model routes');
    patch.routes = Object.fromEntries(entries.map(([provider, value]) => {
      const entry = configObject(value);
      configKeys(entry, ['route', 'revision', 'gateway', 'credential']);
      const { route, revision, gateway, credential } = entry;
      if (![provider, route, revision, gateway, credential].every(alias)) throw new Error('Expected non-secret route aliases');
      return [provider, { route, revision, gateway, credential } as ModelRoute];
    }));
  }
  return { action: 'policy', patch };
}

export function modelPolicyPath(dir: string) { return join(dir, 'model-policy.json'); }
export function modelEventPath(dir: string) { return join(dir, 'model-events'); }
export function modelHealthPath(dir: string) { return join(dir, 'model-health.json'); }

export function readOptional<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

export function readModelPolicy(dir: string, session?: string): ModelPolicy {
  return readOptional<ModelPolicy>(modelPolicyPath(dir)) ??
    (session?.startsWith('pi:') ? { ...defaultModelPolicy, enabled: false } : defaultModelPolicy);
}

export function effectiveModel(selection: ModelSelection, policy: ModelPolicy, profileRevision: string): EffectiveModel | undefined {
  if (!label(selection.provider) || !label(selection.model) ||
      (selection.reasoningEffort !== undefined && !label(selection.reasoningEffort))) return;
  const { provider, model, reasoningEffort } = selection;
  const route = Object.hasOwn(policy.routes, provider) ? policy.routes[provider] : undefined;
  return { provider, model, reasoningEffort, ...(route ?? {
    route: provider, revision: profileRevision, gateway: provider + ':' + profileRevision, credential: provider + ':' + profileRevision,
  }) };
}

export function modelKey(value: EffectiveModel): string {
  return JSON.stringify([value.provider, value.route, value.revision, value.model, value.reasoningEffort ?? null]);
}

export function classifyFailure(failure: { code?: string; status?: number; message?: string; providerRetryAfterMs?: number }): ModelFailure {
  let status = failure.status;
  let message = typeof failure.message === 'string' ? failure.message.slice(0, 8192) : '';
  const prefixed = /^\s*(?:HTTP\s+)?([1-5]\d{2})\s*:\s*/i.exec(message);
  if (prefixed) {
    status ??= Number(prefixed[1]);
    message = message.slice(prefixed[0].length);
  }
  try {
    const envelope = JSON.parse(message);
    const parsed = envelope?.error ?? envelope;
    if (parsed && typeof parsed === 'object') {
      if (!status && Number.isInteger(parsed.code)) status = parsed.code;
      if (typeof parsed.message === 'string') message = parsed.message;
    }
  } catch { /* Some adapters return a plain-text error. */ }
  if (status !== undefined && (!Number.isInteger(status) || status < 100 || status > 599)) status = undefined;
  const retryAfterMs = typeof failure.providerRetryAfterMs === 'number' && Number.isFinite(failure.providerRetryAfterMs) &&
    failure.providerRetryAfterMs > 0 ? Math.min(failure.providerRetryAfterMs, 30 * period) : undefined;
  const code = failure.code ?? '';
  let kind: FailureKind = 'other';
  if (/^(?:Content Exists Risk(?:\s*\(request_id:[^)]+\))?|(?:Input|Output) data may contain inappropriate content\.?)$/i.test(message.trim()) ||
      /CONTENT_FILTER|CONTENT_POLICY|SAFETY_BLOCK/.test(code)) kind = 'content';
  else if (/\b(?:thought_signature|thoughtSignature)\b/i.test(message) && /missing|required|invalid|not valid/i.test(message)) {
    kind = 'history';
  } else if (status === 401 || /^(?:UNAUTHENTICATED|INVALID_API_KEY|INVALID_CREDENTIAL|INVALID_TOKEN|AUTH|AUTHENTICATION_ERROR)$/.test(code) ||
      /^\s*(?:invalid (?:token|api[ _-]?key)|incorrect api key)\b/i.test(message)) kind = 'authentication';
  else if (status === 429 || /\brate limit(?:ed| exceeded)?\b|too many requests/i.test(message) || /RATE_LIMIT|TOO_MANY_REQUESTS|RESOURCE_EXHAUSTED/.test(code)) kind = 'rate-limit';
  else if (/^(?:overloaded|request timed out|connection error|fetch failed|service unavailable)\b/i.test(message) || (status !== undefined && status >= 500) || status === 408 || /TIMEOUT|NETWORK|CONNECTION|TRANSPORT|EMPTY_RESPONSE|OVERLOADED|UNAVAILABLE|SERVER/.test(code)) {
    kind = 'transient';
  }
  if (kind === 'content' && /^(?:Input |Output |Content Exists Risk)/i.test(message.trim())) {
    return { kind, status, retryAfterMs, contentStage: /^Output /i.test(message.trim()) ? 'output' : 'input' };
  }
  return { kind, status, retryAfterMs };
}

export interface ModelObservation {
  id: string;
  session: string;
  turn: number;
  step?: number;
  at: number;
  configuration?: EffectiveModel;
  outcome: 'request-ok' | 'request-failed' | 'completed' | 'model-error' | 'tool-error' | 'cancelled' | 'other' | 'halt';
  failure?: ModelFailure;
  batchId?: string;
  endSeq?: number;
  input?: { modalities: string[]; tokens: number };
}

interface RouteHistory {
  configuration: EffectiveModel;
  attempts: ModelObservation[];
  turns: ModelObservation[];
}

export interface ModelIncident {
  id: string;
  session: string;
  turn: number;
  batchId?: string;
  failure: ModelFailure;
  failed?: EffectiveModel;
  input?: ModelObservation['input'];
  tried: string[];
  candidate?: EffectiveModel;
  candidateConfirmed?: boolean;
  candidateConfirmedAt?: number;
  controlAttempts?: number;
  controlError?: 'unconfirmed' | 'unavailable' | 'selection-changed';
  resumeRequested?: boolean;
  phase: 'stopping' | 'switching' | 'paused' | 'recovered';
  at: number;
}

interface HealthState {
  version: number;
  session: string;
  routes: Record<string, RouteHistory>;
  miscellaneous: ModelObservation[];
  incident?: ModelIncident;
  cooldowns: { model: EffectiveModel; session: string; kind: FailureKind; until: number }[];
  preferred?: ModelSelection;
  applied?: ModelSelection;
}

export class ModelHealth {
  private data: HealthState;
  policy: ModelPolicy;

  constructor(private readonly dir: string, private readonly session: string) {
    this.policy = readModelPolicy(dir, session);
    const saved = readOptional<HealthState>(modelHealthPath(dir));
    this.data = saved?.version === modelRecoveryProtocol && saved.session === session ? saved : {
      version: modelRecoveryProtocol, session, routes: {}, miscellaneous: [], cooldowns: [],
    };
  }

  get incident() { return this.data.incident; }
  get preferred() { return this.data.preferred; }
  get current() { return this.data.applied; }

  updatePolicy(patch: Partial<ModelPolicy>) {
    const policy = { ...this.policy, ...patch };
    writeJson(modelPolicyPath(this.dir), policy, true);
    this.policy = policy;
  }

  select(preferred: ModelSelection, applied?: ModelSelection) {
    this.data.preferred = preferred;
    this.data.applied = applied;
    this.save();
  }

  applied(selection: ModelSelection) { this.data.applied = selection; this.save(); }

  save() { writeJson(modelHealthPath(this.dir), this.data, true); }

  absorb(items: ModelObservation[], now = Date.now()) {
    if (!items.length) return;
    for (const item of items) {
      if (item.session !== this.session || item.at < now - period) continue;
      if (item.outcome === 'halt' && item.failure) {
        const previous = this.data.incident;
        if (previous?.id === item.id || this.data.miscellaneous.some(observed => observed.id === item.id)) continue;
        const sameIncident = previous?.phase === 'recovered' && ((previous.batchId !== undefined && previous.batchId === item.batchId) ||
          (previous.candidate && item.configuration && modelKey(previous.candidate) === modelKey(item.configuration) &&
            !this.hasSuccess(previous.candidate, previous.at)));
        const tried = sameIncident ? previous.tried : [];
        this.data.incident = { id: item.id, session: this.session, turn: item.turn, batchId: item.batchId,
          failure: item.failure, failed: item.configuration, input: item.input, tried, phase: 'stopping', at: item.at };
        this.add(this.data.miscellaneous, item);
        if (item.configuration) {
          const { kind, retryAfterMs } = item.failure;
          const until = kind === 'authentication' || kind === 'history' ? Number.MAX_SAFE_INTEGER :
            item.at + Math.max(this.policy.cooldownMs, retryAfterMs ?? 0);
          this.data.cooldowns.push({ model: item.configuration, session: this.session, kind, until });
        }
        continue;
      }
      if (!item.configuration) {
        this.add(this.data.miscellaneous, item);
        continue;
      }
      const key = modelKey(item.configuration);
      const route = this.data.routes[key] ??= {configuration: item.configuration, attempts: [], turns: []};
      this.add(item.outcome.startsWith('request-') ? route.attempts : route.turns, item);
      if (item.outcome === 'completed') this.data.cooldowns = this.data.cooldowns.filter(entry =>
        entry.until <= item.at || !this.sameFailureScope(entry, item.configuration!));
    }
    for (const [key, record] of Object.entries(this.data.routes)) {
      record.attempts = record.attempts.filter(item => item.at >= now - period);
      record.turns = record.turns.filter(item => item.at >= now - period);
      if (!record.attempts.length && !record.turns.length) delete this.data.routes[key];
    }
    const latest = Object.entries(this.data.routes).sort(([, a], [, b]) =>
      Math.max(b.attempts.at(-1)?.at ?? 0, b.turns.at(-1)?.at ?? 0) - Math.max(a.attempts.at(-1)?.at ?? 0, a.turns.at(-1)?.at ?? 0));
    this.data.routes = Object.fromEntries(latest.slice(0, 64));
    this.data.miscellaneous = this.data.miscellaneous.filter(item => item.at >= now - period);
    this.data.cooldowns = this.data.cooldowns.filter(entry => entry.until > now).slice(-256);
    this.save();
  }

  private add(list: ModelObservation[], item: ModelObservation) {
    if (list.some(old => old.id === item.id)) return;
    list.push(item);
    list.sort((a, b) => a.at - b.at);
    if (list.length > samples) list.splice(0, list.length - samples);
  }

  private hasSuccess(candidate: EffectiveModel, since: number) {
    return this.data.routes[modelKey(candidate)]?.turns.some(item => item.outcome === 'completed' && item.at > since);
  }

  candidate(revision: string, now = Date.now()) {
    const incident = this.incident;
    if (!incident || !this.policy.enabled || this.policy.pinned || incident.tried.length >= 2) return;
    const eligible = Object.values(this.data.routes).flatMap(({ configuration, turns }) => {
      const current = effectiveModel(configuration, this.policy, revision);
      const success = turns.findLast(item => item.outcome === 'completed' && item.at >= now - period);
      if (!current || !success || modelKey(current) !== modelKey(configuration) || incident.tried.includes(modelKey(current)) ||
          this.blocked(current, now)) return [];
      return [{ configuration, at: success.at }];
    });
    for (const choice of this.policy.candidates) {
      const result = eligible.find(entry => sameSelection(entry.configuration, choice));
      if (result) return result.configuration;
    }
    return eligible.sort((a, b) => b.at - a.at)[0]?.configuration;
  }

  private blocked(candidate: EffectiveModel, now: number) {
    return this.data.cooldowns.some(entry => entry.until > now && this.sameFailureScope(entry, candidate));
  }

  private sameFailureScope(entry: HealthState['cooldowns'][number], candidate: EffectiveModel) {
    if (entry.kind === 'history') return entry.session === this.session && entry.model.provider === candidate.provider &&
      entry.model.route === candidate.route && entry.model.revision === candidate.revision && entry.model.model === candidate.model;
    if (entry.kind === 'authentication') return entry.model.credential === candidate.credential;
    return entry.model.gateway === candidate.gateway;
  }

  resume(configuration: ModelSelection, revision: string) {
    if (this.incident?.phase !== 'paused') throw new Error('Model recovery is not paused');
    const selected = effectiveModel(configuration, this.policy, revision);
    if (selected) this.data.cooldowns = this.data.cooldowns.filter(entry => !this.sameFailureScope(entry, selected));
    this.incident.resumeRequested = true;
    this.incident.at = Date.now();
    this.incident.tried = [];
    this.save();
  }

  status(now = Date.now()) { return summarize(this.data, this.policy, now); }
}

function summarize(data: HealthState | undefined, policy: ModelPolicy, now: number) {
  const routes = Object.values(data?.routes ?? {}).map(({ configuration, attempts, turns }) => {
    const recent = attempts.filter(row => row.at >= now - period);
    const recentTurns = turns.filter(row => row.at >= now - period);
    const successful = recent.filter(row => row.outcome === 'request-ok').length;
    const completed = recentTurns.filter(row => row.outcome === 'completed').length;
    const modelErrors = recentTurns.filter(row => row.outcome === 'model-error').length;
    const steps = new Map<string, boolean>();
    for (const row of recent) {
      const step = `${row.turn}:${row.step}`;
      steps.set(step, !!steps.get(step) || row.outcome === 'request-ok');
    }
    const successfulSteps = [...steps.values()].filter(Boolean).length;
    const failures: Partial<Record<FailureKind, number>> = {};
    for (const { failure } of recent) if (failure) failures[failure.kind] = (failures[failure.kind] ?? 0) + 1;
    return { configuration, attempts: recent.length, successful, requestSuccessRate: recent.length ? successful / recent.length : null,
      steps: steps.size, successfulSteps, turns: recentTurns.length, completed, modelErrors,
      turnSuccessRate: completed + modelErrors ? completed / (completed + modelErrors) : null,
      toolErrors: recentTurns.filter(row => row.outcome === 'tool-error').length,
      cancellations: recentTurns.filter(row => row.outcome === 'cancelled').length,
      otherTurnOutcomes: recentTurns.filter(row => row.outcome === 'other').length, failures,
      lastSuccessAt: recentTurns.findLast(row => row.outcome === 'completed')?.at ?? null,
      lastFailure: recent.findLast(row => row.failure)?.failure ?? null };
  });
  const unassigned: Record<string, number> = {};
  for (const { outcome, at } of data?.miscellaneous ?? []) if (at >= now - period && outcome !== 'halt') {
    unassigned[outcome] = (unassigned[outcome] ?? 0) + 1;
  }
  const cooldowns = data?.cooldowns.filter(entry => entry.until > now)
    .map(entry => ({ ...entry, until: entry.until === Number.MAX_SAFE_INTEGER ? null : entry.until })) ?? [];
  return { policy, routes, unassigned, cooldowns, incident: data?.incident ?? null, preferred: data?.preferred ?? null,
    applied: data?.applied ?? null };
}

export function readModelHealth(dir: string) {
  const data = readOptional<HealthState>(modelHealthPath(dir));
  const policy = readModelPolicy(dir, data?.session);
  const summary = summarize(data, policy, Date.now());
  const runtime = readOptional<{ processes?: { agent?: { report?: {
    model?: { next?: ModelSelection; pending?: ModelSelection; lastUsed?: ModelSelection };
    modelRecovery?: { protocol: number }; time?: number;
  } } } }>(join(dir, 'status.json'));
  const report = runtime?.processes?.agent?.report;
  return { ...summary, current: report?.model?.next ?? summary.applied, pending: report?.model?.pending ?? null,
    lastUsed: report?.model?.lastUsed ?? null, observationAvailable: report?.modelRecovery?.protocol === modelRecoveryProtocol,
    lastReportAt: report?.time ?? null };
}

export function newModelEventId(now: number) { return `${String(now).padStart(16, '0')}-${randomUUID()}`; }
