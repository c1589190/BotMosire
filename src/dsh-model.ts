import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson } from './local.js';
import { configKeys, configObject } from './runtime-config.js';
import { readOptional, sameSelection } from './model-recovery.js';
import type { RecoverySession } from './dsh-inbox-recovery.js';

export interface ModelSelection { provider: string; model: string; reasoningEffort?: string }
export type ModelRequest =
  | { action: 'get' }
  | { action: 'restore'; apply?: 'immediate' | 'next-turn' }
  | { action: 'list'; provider?: string }
  | { action: 'set'; provider?: string; model?: string; reasoningEffort?: string | null; apply?: 'immediate' | 'next-turn' };
export type BridgeModelRequest = ModelRequest | { action: 'fallback'; selection: ModelSelection;
  expected?: ModelSelection; input?: { modalities: string[]; tokens: number } };

interface ModelInfo {
  id: string;
  name: string;
  inputModalities?: readonly string[];
  context?: { contextWindow: number };
  reasoning?: { efforts: { id: string }[]; defaultEffort?: string };
}

export interface ModelLlm {
  listProviders(): { id: string }[];
  listModels(provider: string): Promise<ModelInfo[]>;
  resolveModelInfo(provider: string, model: string): Promise<ModelInfo>;
  resolveCallConfig(selection: ModelSelection): Promise<ModelSelection>;
}

export interface ModelAgent {
  status?: string;
  session: { id: string; requestHeader?(): { config: ModelSelection } | undefined } & Partial<RecoverySession>;
  model?: { current(): ModelSelection | undefined; select(selection: ModelSelection): void };
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 240 &&
    value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
}

export function modelRequest(value: unknown): ModelRequest {
  const input = configObject(value);
  const { action, provider, model, reasoningEffort, apply } = input;
  if (apply !== undefined && apply !== 'immediate' && apply !== 'next-turn') throw new Error('Invalid model activation time');
  if (action === 'get') {
    configKeys(input, ['action']);
    return { action };
  }
  if (action === 'restore') {
    configKeys(input, ['action', 'apply']);
    return { action, apply };
  }
  if (action === 'list' && (provider === undefined || identifier(provider))) {
    configKeys(input, ['action', 'provider']);
    return { action, provider };
  }
  if (action === 'set' && (provider === undefined || identifier(provider)) &&
      (model === undefined || identifier(model)) && (reasoningEffort == null || identifier(reasoningEffort)) &&
      (model !== undefined || reasoningEffort !== undefined)) {
    configKeys(input, ['action', 'provider', 'model', 'reasoningEffort', 'apply']);
    return { action, provider, model, reasoningEffort, apply };
  }
  throw new Error('Expected get, list, set (with model or reasoningEffort), or restore');
}

function selection(value?: ModelSelection): ModelSelection | null {
  if (!value) return null;
  const { provider, model, reasoningEffort } = value;
  return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
}

interface PendingModel {
  sessionId: string;
  afterTurn: number | null;
  selection: ModelSelection;
  previous: ModelSelection | null;
}

const pendingPath = (dir: string) => join(dir, 'dsh-model-pending.json');

function readPending(agent: ModelAgent, dir: string): PendingModel | undefined {
  const pending = readOptional<PendingModel>(pendingPath(dir));
  if (pending?.sessionId === agent.session.id) return pending;
}

export function lastTurn(session: ModelAgent['session']): number | null {
  for (let seq = (session.seq ?? 0) - 1; seq >= 0; seq--) {
    const event = session.eventAt?.(seq);
    if (!event) return null;
    if (event.type === 'turn/start' || event.type === 'turn/end') return event.data.turn ?? null;
  }
  return null;
}

export function currentDshModel(agent: ModelAgent, dir?: string) {
  if (!agent.model) return;
  return { next: selection(agent.model.current()), lastUsed: selection(agent.session.requestHeader?.()?.config),
    pending: dir ? readPending(agent, dir)?.selection ?? null : null };
}

export function activatePendingModel(agent: ModelAgent, dir: string, newTurn?: number): PendingModel | undefined {
  const model = agent.model;
  const pending = readPending(agent, dir);
  if (!model || !pending || (newTurn === undefined ? agent.status !== 'idle' :
    pending.afterTurn !== null && newTurn <= pending.afterTurn)) return;
  const current = selection(model.current());
  if (!sameSelection(current, pending.selection) && !sameSelection(current, pending.previous)) {
    rmSync(pendingPath(dir), { force: true });
    return;
  }
  if (!sameSelection(current, pending.selection)) model.select(pending.selection);
  return pending;
}

export async function confirmPendingModel(agent: ModelAgent, dir: string, pending: PendingModel,
  flush: () => Promise<boolean>): Promise<void> {
  if (!await flush()) throw new Error('DSH did not persist the pending model selection');
  const latest = readPending(agent, dir);
  if (latest && JSON.stringify(latest) === JSON.stringify(pending) && sameSelection(agent.model?.current(), pending.selection)) {
    rmSync(pendingPath(dir), { force: true });
  }
}

export async function controlDshModel(agent: ModelAgent, llm: ModelLlm, dir: string, request: BridgeModelRequest,
  flush: () => Promise<boolean>, isCurrent: () => boolean): Promise<unknown> {
  const model = agent.model;
  if (!model) throw new Error('DSH model control is unavailable for this session');
  if (request.action === 'get') return { sessionId: agent.session.id, ...currentDshModel(agent, dir) };
  if (request.action === 'list') {
    const providers = llm.listProviders().filter(provider => !request.provider || provider.id === request.provider);
    if (!providers.length && request.provider) throw new Error('Unknown DSH provider');
    const groups = await Promise.all(providers.map(async ({ id }) => {
      try {
        const models = await Promise.all((await llm.listModels(id)).map(async ({ id: model, name }) => {
          try {
            const { context, reasoning } = await llm.resolveModelInfo(id, model);
            return { id: model, name, efforts: reasoning?.efforts.map(effort => effort.id) ?? [],
              defaultEffort: reasoning?.defaultEffort ?? null, contextWindow: context?.contextWindow ?? null };
          } catch {
            return { id: model, name, error: 'Model capability lookup failed' };
          }
        }));
        return { provider: id, models };
      } catch {
        return { provider: id, models: [], error: 'Model catalog is unavailable for this provider' };
      }
    }));
    return { sessionId: agent.session.id, ...currentDshModel(agent, dir), groups };
  }
  const before = selection(model.current());
  const undo = join(dir, 'dsh-model-previous.json');
  let desired: ModelSelection;
  if (request.action === 'restore') {
    let previous: { sessionId: string; previous: ModelSelection | null };
    try {
      previous = JSON.parse(readFileSync(undo, 'utf8')) as typeof previous;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('No previous BotMosire model selection');
      throw error;
    }
    if (previous.sessionId !== agent.session.id || !previous.previous) throw new Error('No previous BotMosire model selection');
    desired = previous.previous;
  } else if (request.action === 'set') {
    const provider = request.provider ?? before?.provider;
    const target = request.model ?? before?.model;
    if (!provider || !target) throw new Error('Specify both a provider and a model');
    const inherited = provider === before?.provider && target === before.model ? before.reasoningEffort : undefined;
    const effort = request.reasoningEffort === undefined ? inherited : request.reasoningEffort ?? undefined;
    desired = { provider, model: target, ...(effort === undefined ? {} : { reasoningEffort: effort }) };
  } else if (request.action === 'fallback') {
    if (request.expected && !sameSelection(before, request.expected)) throw new Error('The session model changed before recovery');
    desired = selection(request.selection)!;
    if (request.input) {
      const info = await llm.resolveModelInfo(desired.provider, desired.model);
      if ((info.context?.contextWindow !== undefined && request.input.tokens >= info.context.contextWindow) ||
          request.input.modalities.some(mode => mode !== 'text' && !info.inputModalities?.includes(mode))) {
        throw new Error('The fallback cannot accept the current context');
      }
    }
  } else throw new Error('Invalid model operation');
  if (!llm.listProviders().some(provider => provider.id === desired.provider) ||
      !(await llm.listModels(desired.provider)).some(item => item.id === desired.model)) {
    throw new Error('The selected provider/model is unavailable');
  }
  await llm.resolveCallConfig(desired);
  if (!isCurrent()) throw new Error('The model control request or session has expired');
  if (!sameSelection(before, selection(model.current()))) throw new Error('The session model changed during validation; read it again');
  if (request.action === 'fallback' && agent.status !== 'idle') throw new Error('The previous turn is still running');
  const deferred = request.action !== 'fallback' && request.apply !== 'immediate' && agent.status === 'running' &&
    (request.apply === 'next-turn' || desired.provider !== before?.provider || desired.model !== before?.model);
  if (deferred) {
    const afterTurn = lastTurn(agent.session);
    if (afterTurn === null) throw new Error('DSH did not expose the current turn boundary');
    if (!sameSelection(before, desired)) writeJson(undo, { sessionId: agent.session.id, previous: before });
    writeJson(pendingPath(dir), { sessionId: agent.session.id, afterTurn, selection: desired, previous: before }, true);
    return { sessionId: agent.session.id, previous: before, desired, ...currentDshModel(agent, dir),
      activation: 'next-turn', saved: true };
  }
  model.select(desired);
  let saved = false;
  try {
    if (request.action !== 'fallback' && !sameSelection(before, desired)) writeJson(undo, { sessionId: agent.session.id, previous: before });
    saved = await flush();
    if (saved) rmSync(pendingPath(dir), { force: true });
  } catch {
    // Selection may already be visible to the next step; report the uncertainty.
  }
  return { sessionId: agent.session.id, previous: before, desired, ...currentDshModel(agent, dir), activation: 'immediate', saved };
}
