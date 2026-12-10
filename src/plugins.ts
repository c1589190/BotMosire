import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { SourceEvent } from './inbox.js';
import { configObject } from './runtime-config.js';
import { pluginRequest, pluginTool, publicPluginTool, type PluginRequest, type PluginSpec, type PluginTool } from './plugin-api.js';
import { messageOf, PluginRpc } from './plugin-rpc.js';
import { writeJson } from './local.js';

interface Metadata { tools: PluginTool[]; subscribed: boolean; report?: Record<string, unknown> }
interface PluginRuntime {
  spec: PluginSpec;
  thread: Worker;
  rpc: PluginRpc;
  metadata: Metadata;
  ready: boolean;
  closed: boolean;
  events: SourceEvent[];
  delivering: boolean;
  dropped: number;
  toolCalls: Set<Promise<unknown>>;
  error?: string;
}

const pluginLimit = 8;
const catalogLimit = pluginLimit * 16;

function metadata(value: unknown): Metadata {
  const input = configObject(value);
  if (!Array.isArray(input.tools) || input.tools.length > 16 || typeof input.subscribed !== 'boolean') throw new Error('Invalid plugin metadata');
  const tools = input.tools.map(pluginTool);
  if (new Set(tools.map(tool => tool.name)).size !== tools.length) throw new Error('Duplicate plugin tool');
  const report = input.report === undefined ? undefined : configObject(input.report);
  if (report && Buffer.byteLength(JSON.stringify(report)) > 4096) throw new Error('Plugin status is too large');
  return { tools, subscribed: input.subscribed, report };
}

const catalogPath = (dir: string) => join(dir, 'plugin-tools.json');

export function readPluginCatalog(dir: string): { revision: string; tools: PluginTool[] } {
  try {
    const result = JSON.parse(readFileSync(catalogPath(dir), 'utf8')) as { revision: string; tools: PluginTool[] };
    if (typeof result.revision === 'string' && Array.isArray(result.tools) && result.tools.length <= catalogLimit) return result;
    throw new Error('Invalid plugin tool catalog');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { revision: '', tools: [] };
  }
}

export class Plugins {
  private readonly desired = new Map<string, PluginSpec>();
  private readonly active = new Map<string, PluginRuntime>();
  private readonly errors = new Map<string, string>();
  private revision = 0;
  private busy = false;
  private stopping = false;
  private pending?: Promise<unknown>;

  constructor(private readonly dir: string, private readonly instance: string,
    private readonly dispatch: (plugin: PluginSpec, method: string, value: unknown) => Promise<unknown>) {}

  private get configPath() { return join(this.dir, 'plugins.json'); }

  initialize() {
    this.publishTools();
    try {
      const info = lstatSync(this.configPath);
      if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) || info.size > 300_000) {
        throw new Error('Plugin settings require an owner-only file');
      }
      const entries: unknown = JSON.parse(readFileSync(this.configPath, 'utf8'));
      if (!Array.isArray(entries) || entries.length > pluginLimit) throw new Error('Invalid saved plugins');
      const desired = new Map<string, PluginSpec>();
      for (const entry of entries) {
        const input = configObject(entry);
        const { id, entry: file, config } = pluginRequest({ ...input, action: 'load' });
        if (desired.has(id!)) throw new Error('Duplicate saved plugin ID');
        desired.set(id!, { id: id!, entry: file!, config: config ?? {} });
      }
      for (const [id, plugin] of desired) this.desired.set(id, plugin);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  restore() {
    return this.operation(async () => {
      for (const plugin of this.desired.values()) {
        if (this.stopping) return;
        try { await this.start(plugin); }
        catch (error) { this.errors.set(plugin.id, messageOf(error)); }
      }
    });
  }

  status() {
    return [...new Set([...this.desired.keys(), ...this.active.keys(), ...this.errors.keys()])].map(id => {
      const plugin = this.active.get(id);
      return { id, entry: (plugin?.spec ?? this.desired.get(id))?.entry, enabled: this.desired.has(id),
        ready: plugin?.ready ?? false, tools: plugin?.ready ? plugin.metadata.tools.map(tool => 'bm_' + publicPluginTool(id, tool.name)) : [],
        dropped: plugin?.dropped ?? 0, report: plugin?.ready ? plugin.metadata.report : undefined,
        error: plugin?.error ?? this.errors.get(id) };
    });
  }

  control(request: PluginRequest): Promise<unknown> {
    if (request.action === 'list') return Promise.resolve(this.status());
    return this.operation(async () => {
      const id = request.id!;
      const previous = this.desired.get(id);
      if (request.action === 'unload') {
        const runtime = this.active.get(id);
        this.save(id, undefined);
        this.errors.delete(id);
        if (runtime) await this.retire(runtime);
        return { id, ready: false };
      }
      if (request.action === 'load' && previous) throw new Error('Plugin already loaded. Use reload to replace it');
      if (request.action === 'reload' && !previous) throw new Error('Unknown plugin ID');
      if (!previous && this.desired.size >= pluginLimit) throw new Error('Too many enabled plugins');
      const spec = { id, entry: request.entry ?? previous!.entry, config: request.config ?? previous?.config ?? {} };
      const runtime = this.active.get(id);
      if (runtime) await this.retire(runtime);
      try {
        const candidate = await this.start(spec);
        try { this.save(id, spec); }
        catch (error) { await this.retire(candidate); throw error; }
      } catch (error) {
        if (previous && !this.stopping) {
          try { await this.start(previous); }
          catch (rollback) { this.errors.set(id, messageOf(rollback)); }
        } else this.errors.set(id, messageOf(error));
        throw error;
      }
      return this.status().find(item => item.id === id);
    });
  }

  private operation<T>(work: () => Promise<T>): Promise<T> {
    if (this.stopping || this.busy) return Promise.reject(new Error('Plugin lifecycle is busy'));
    this.busy = true;
    const pending = work().finally(() => { this.busy = false; this.pending = undefined; });
    this.pending = pending;
    return pending;
  }

  private save(id: string, value?: PluginSpec) {
    const next = [...this.desired.values()].filter(entry => entry.id !== id);
    if (value) next.push(value);
    writeJson(this.configPath, next);
    if (value) this.desired.set(id, value);
    else this.desired.delete(id);
  }

  private async start(spec: PluginSpec): Promise<PluginRuntime> {
    if (spec.entry !== 'inbox-http') {
      const file = lstatSync(spec.entry);
      if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o022)) {
        throw new Error('Use an owner-controlled JavaScript plugin file');
      }
    }
    const thread = new Worker(new URL('./plugin-worker.js', import.meta.url), { workerData: spec, execArgv: [] });
    const rpc = new PluginRpc(thread, async (method, value) => {
      if (runtime.closed || this.stopping) throw new Error('Plugin worker is closed');
      if (method === 'metadata') {
        runtime.metadata = metadata(value);
        if (runtime.ready) this.publishTools();
        return;
      }
      return this.dispatch(spec, method, value);
    });
    const runtime: PluginRuntime = {
      spec, thread, rpc, metadata: { tools: [], subscribed: false }, ready: false, closed: false,
      events: [], delivering: false, dropped: 0, toolCalls: new Set(),
    };
    thread.on('error', error => { runtime.error = messageOf(error); });
    thread.once('exit', code => {
      runtime.closed = true;
      rpc.close(runtime.error ?? 'Plugin worker exited (' + code + ')');
      if (this.active.get(spec.id) !== runtime) return;
      this.active.delete(spec.id);
      if (runtime.ready) {
        this.errors.set(spec.id, runtime.error ?? 'Plugin worker exited (' + code + ')');
        this.publishTools();
      }
    });
    try {
      runtime.metadata = metadata(await rpc.request('start', undefined, 8000));
      if (runtime.closed || this.stopping) throw new Error('Plugin activation was interrupted');
      runtime.ready = true;
      this.active.set(spec.id, runtime);
      this.publishTools();
      this.errors.delete(spec.id);
      return runtime;
    } catch (error) {
      await this.retire(runtime);
      throw error;
    }
  }

  private publishTools() {
    const tools = [...this.active.values()].filter(plugin => plugin.ready).flatMap(plugin =>
      plugin.metadata.tools.map(tool => ({ ...tool, name: publicPluginTool(plugin.spec.id, tool.name) })));
    writeJson(catalogPath(this.dir), { revision: this.instance + ':' + ++this.revision, tools });
  }

  async call(name: string, args: Record<string, unknown>) {
    for (const plugin of this.active.values()) {
      const tool = plugin.metadata.tools.find(tool => publicPluginTool(plugin.spec.id, tool.name) === name);
      if (!plugin.ready || !tool) continue;
      if (Object.keys(args).some(key => !Object.hasOwn(tool.inputSchema.properties, key)) ||
          tool.inputSchema.required.some(key => !Object.hasOwn(args, key))) throw new Error('Invalid plugin tool arguments');
      if (plugin.toolCalls.size >= 8) throw new Error('Plugin tool is busy');
      const task = plugin.rpc.request('tool', { name: tool.name, args }, 90000);
      plugin.toolCalls.add(task);
      try { return await task; }
      finally { plugin.toolCalls.delete(task); }
    }
    throw new Error('Plugin tool is unavailable');
  }

  emit(event: SourceEvent) {
    for (const plugin of this.active.values()) {
      if (!plugin.ready || !plugin.metadata.subscribed) continue;
      if (plugin.events.length >= 32) { plugin.dropped++; continue; }
      plugin.events.push(event);
      if (!plugin.delivering) void this.deliver(plugin);
    }
  }

  private async deliver(plugin: PluginRuntime) {
    plugin.delivering = true;
    try {
      while (plugin.ready && plugin.events.length) {
        const event = plugin.events.shift()!;
        try { await plugin.rpc.request('event', event); }
        catch (error) { if (plugin.ready) plugin.error = messageOf(error); }
      }
    } finally { plugin.delivering = false; }
  }

  private async retire(runtime: PluginRuntime) {
    const visible = this.active.get(runtime.spec.id) === runtime;
    runtime.ready = false;
    runtime.events.length = 0;
    if (visible) {
      this.active.delete(runtime.spec.id);
      this.publishTools();
    }
    if (runtime.closed) return;
    const calls = [...runtime.toolCalls];
    if (calls.length) {
      let timer: NodeJS.Timeout | undefined;
      try { await Promise.race([Promise.allSettled(calls), new Promise(resolve => { timer = setTimeout(resolve, 2000); })]); }
      finally { clearTimeout(timer); }
    }
    try { await runtime.rpc.request('stop', undefined, 3000); }
    catch { /* The thread is terminated even if its disposer stalls. */ }
    finally {
      runtime.closed = true;
      runtime.rpc.close();
      await runtime.thread.terminate();
    }
  }

  async shutdown() {
    this.stopping = true;
    await this.pending?.catch(() => undefined);
    await Promise.allSettled([...this.active.values()].map(runtime => this.retire(runtime)));
  }
}
