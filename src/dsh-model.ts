import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson } from './local.js';
import { configKeys, configObject } from './runtime-config.js';

export interface ModelSelection { provider: string; model: string; reasoningEffort?: string }
export type ModelRequest =
  | { action: 'get' | 'restore' }
  | { action: 'list'; provider?: string }
  | { action: 'set'; provider?: string; model?: string; reasoningEffort?: string | null };

interface ModelInfo {
  id: string;
  name: string;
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
  session: { id: string; requestHeader?(): { config: ModelSelection } | undefined };
  model?: { current(): ModelSelection | undefined; select(selection: ModelSelection): void };
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 240 &&
    value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
}

export function modelRequest(value: unknown): ModelRequest {
  const input = configObject(value);
  const { action, provider, model, reasoningEffort } = input;
  if (action === 'get' || action === 'restore') {
    configKeys(input, ['action']);
    return { action };
  }
  if (action === 'list' && (provider === undefined || identifier(provider))) {
    configKeys(input, ['action', 'provider']);
    return { action, provider };
  }
  if (action === 'set' && (provider === undefined || identifier(provider)) &&
      (model === undefined || identifier(model)) && (reasoningEffort == null || identifier(reasoningEffort)) &&
      (model !== undefined || reasoningEffort !== undefined)) {
    configKeys(input, ['action', 'provider', 'model', 'reasoningEffort']);
    return { action, provider, model, reasoningEffort };
  }
  throw new Error('Expected get, list, set (with model or reasoningEffort), or restore');
}

function selection(value?: ModelSelection): ModelSelection | null {
  if (!value) return null;
  const { provider, model, reasoningEffort } = value;
  return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
}

function same(left: ModelSelection | null, right: ModelSelection | null): boolean {
  return left?.provider === right?.provider && left?.model === right?.model && left?.reasoningEffort === right?.reasoningEffort;
}

export function currentDshModel(agent: ModelAgent) {
  if (!agent.model) return;
  return { next: selection(agent.model.current()), lastUsed: selection(agent.session.requestHeader?.()?.config) };
}

export async function controlDshModel(agent: ModelAgent, llm: ModelLlm, dir: string, request: ModelRequest,
  flush: () => Promise<boolean>, isCurrent: () => boolean): Promise<unknown> {
  const model = agent.model;
  if (!model) throw new Error('DSH model control is unavailable for this session');
  if (request.action === 'get') return { sessionId: agent.session.id, ...currentDshModel(agent) };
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
    return { sessionId: agent.session.id, ...currentDshModel(agent), groups };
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
  } else throw new Error('Invalid model operation');
  if (!llm.listProviders().some(provider => provider.id === desired.provider) ||
      !(await llm.listModels(desired.provider)).some(item => item.id === desired.model)) {
    throw new Error('The selected provider/model is unavailable');
  }
  await llm.resolveCallConfig(desired);
  if (!isCurrent()) throw new Error('The model control request or session has expired');
  if (!same(before, selection(model.current()))) throw new Error('The session model changed during validation; read it again');
  model.select(desired);
  let saved = false;
  try {
    if (!same(before, desired)) writeJson(undo, { sessionId: agent.session.id, previous: before });
    saved = await flush();
  } catch {
    // Selection may already be visible to the next step; report the uncertainty.
  }
  return { sessionId: agent.session.id, previous: before, ...currentDshModel(agent), saved };
}
