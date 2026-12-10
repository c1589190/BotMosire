import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { pluginTool, type PluginContext, type PluginSpec, type PluginTool } from './plugin-api.js';
import type { SourceEvent } from './inbox.js';
import { messageOf, PluginRpc } from './plugin-rpc.js';

const spec = workerData as PluginSpec;
if (!parentPort) throw new Error('Plugin requires a worker thread');
const listeners = new Set<(event: SourceEvent) => void | Promise<void>>();
const tools = new Map<string, { definition: PluginTool; execute: (args: Record<string, unknown>) => unknown }>();
let dispose: (() => void | Promise<void>) | undefined;
let active = false;
let stopping = false;
let report: Record<string, unknown> | undefined;

function publishMetadata() {
  if (active && !stopping) void rpc.request('metadata', metadata()).catch(error => console.error('BM plugin metadata:', messageOf(error)));
}

function metadata() {
  return { tools: [...tools.values()].map(tool => tool.definition), subscribed: listeners.size > 0, report };
}

const context: PluginContext = {
  id: spec.id, config: spec.config,
  inbox: {
    publish: event => rpc.request('inbox.publish', event),
    status: () => rpc.request('inbox.status'),
    panel: query => rpc.request('inbox.panel', query ?? {}),
    ack: selection => rpc.request('inbox.ack', selection),
  },
  onebot: {
    subscribe(handler) {
      if (stopping || listeners.size >= 16 || typeof handler !== 'function') throw new Error('Cannot add OneBot subscription');
      listeners.add(handler);
      publishMetadata();
      return () => { listeners.delete(handler); publishMetadata(); };
    },
    call: (name, args) => rpc.request('onebot.call', { name, args: args ?? {} }, 75000),
  },
  tools: {
    register(definition, execute) {
      const tool = pluginTool(definition);
      if (stopping || tools.has(tool.name) || tools.size >= 16 || typeof execute !== 'function') throw new Error('Cannot add plugin tool');
      tools.set(tool.name, { definition: tool, execute });
      publishMetadata();
      return () => {
        if (tools.get(tool.name)?.definition !== tool) return;
        tools.delete(tool.name);
        publishMetadata();
      };
    },
  },
  report(status) {
    if (stopping || Buffer.byteLength(JSON.stringify(status)) > 4096) throw new Error('Invalid plugin status');
    report = status;
    publishMetadata();
  },
};

const rpc = new PluginRpc(parentPort, async (method, value) => {
  if (method === 'start') {
    const entry = spec.entry === 'inbox-http' ? new URL('./plugins/inbox-http.js', import.meta.url).href : pathToFileURL(spec.entry).href;
    const plugin = await import(entry) as { activate?: (ctx: PluginContext) => unknown };
    if (typeof plugin.activate !== 'function') throw new Error('Plugin must export activate(ctx)');
    const cleanup = await plugin.activate(context);
    if (cleanup !== undefined && typeof cleanup !== 'function') throw new Error('Plugin activate must return a disposer or undefined');
    dispose = cleanup as typeof dispose;
    active = true;
    return metadata();
  }
  if (method === 'stop') {
    stopping = true;
    await dispose?.();
    return;
  }
  if (!active || stopping) throw new Error('Plugin is inactive');
  if (method === 'event') {
    const results = await Promise.allSettled([...listeners].map(handler => Promise.resolve().then(() => handler(value as SourceEvent))));
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) throw new Error(failures.map(result => messageOf(result.reason)).join(' / '));
    return;
  }
  if (method === 'tool') {
    const { name, args } = value as { name: string; args: Record<string, unknown> };
    const tool = tools.get(name);
    if (!tool) throw new Error('Plugin tool is unavailable');
    const result = await tool.execute(args);
    return result ?? null;
  }
  throw new Error('Unknown plugin entry point');
});
