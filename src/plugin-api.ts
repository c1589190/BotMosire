import { isAbsolute } from 'node:path';
import type { SourceEvent } from './inbox.js';
import { configKeys, configObject } from './runtime-config.js';
import type { InboxSelection, PanelRequest } from './inbox-panel.js';

export interface PluginPublication {
  id: string;
  text: string;
  channel?: string;
  delivery?: 'wake' | 'digest' | 'record';
}
export interface PluginReceipt { sequence: number; duplicate: boolean }
export interface PluginSchema {
  type: 'object';
  properties: Record<string, unknown>;
  additionalProperties: false;
  required: string[];
}
export interface PluginTool { name: string; description: string; inputSchema: PluginSchema }
export interface PluginSpec { id: string; entry: string; config: Record<string, unknown> }
export interface PluginRequest {
  action: 'list' | 'load' | 'reload' | 'unload';
  id?: string;
  entry?: string;
  config?: Record<string, unknown>;
}
type Dispose = () => void;
export interface PluginContext {
  readonly id: string;
  readonly config: Readonly<Record<string, unknown>>;
  inbox: {
    publish(event: PluginPublication): Promise<PluginReceipt>;
    status(): Promise<unknown>;
    panel(query?: Partial<PanelRequest>): Promise<unknown>;
    ack(selection: InboxSelection): Promise<unknown>;
  };
  onebot: {
    subscribe(handler: (event: SourceEvent) => void | Promise<void>): Dispose;
    call(name: string, args?: Record<string, unknown>): Promise<unknown>;
  };
  tools: {
    register(tool: PluginTool, handler: (args: Record<string, unknown>) => unknown): Dispose;
  };
  report(status: Record<string, unknown>): void;
}

export const pluginId = /^[a-z][a-z0-9-]{0,23}$/;
export const pluginToolName = /^plugin_[a-z0-9_]{1,24}_[a-z][a-z0-9_]{0,23}$/;
const publicationChannel = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,47}$/;

export function publicPluginTool(id: string, name: string): string {
  return 'plugin_' + id.replaceAll('-', '_') + '_' + name;
}

export function pluginRequest(value: unknown): PluginRequest {
  const input = configObject(value);
  configKeys(input, ['action', 'id', 'entry', 'config']);
  const { action, id, entry, config } = input;
  if (action === 'list' && Object.keys(input).length === 1) return { action };
  if (typeof id !== 'string' || !pluginId.test(id)) throw new Error('Invalid plugin ID');
  if (action === 'unload' && entry === undefined && config === undefined) return { action, id };
  if ((action === 'load' || action === 'reload') &&
      (action === 'reload' && entry === undefined || typeof entry === 'string' &&
        (entry === 'inbox-http' || (isAbsolute(entry) && !entry.includes('\0') && /\.(?:mjs|js)$/.test(entry))))) {
    const settings = config === undefined ? undefined : configObject(config);
    if (settings && Buffer.byteLength(JSON.stringify(settings)) > 32_768) throw new Error('Plugin settings are too large');
    return { action, id, entry: entry as string | undefined, config: settings };
  }
  throw new Error('Expected plugins list, load, reload or unload');
}

export function pluginPublication(value: unknown): PluginPublication {
  const input = configObject(value);
  configKeys(input, ['id', 'text', 'channel', 'delivery']);
  const { id, text, channel, delivery = 'wake' } = input;
  if (typeof id !== 'string' || !id.trim() || id.length > 256 ||
      typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 12_000 ||
      (channel !== undefined && (typeof channel !== 'string' || !publicationChannel.test(channel))) ||
      (delivery !== 'wake' && delivery !== 'digest' && delivery !== 'record')) throw new Error('Invalid Inbox publication');
  return { id, text, channel, delivery };
}

export function pluginTool(value: unknown): PluginTool {
  const tool = configObject(value);
  const { name, description } = tool;
  const schema = configObject(tool.inputSchema);
  const properties = configObject(schema.properties);
  const required = schema.required ?? [];
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,23}$/.test(name) ||
      typeof description !== 'string' || !description.trim() || description.length > 1200 ||
      schema.type !== 'object' || !Array.isArray(required) ||
      !required.every(key => typeof key === 'string' && Object.hasOwn(properties, key)) ||
      Buffer.byteLength(JSON.stringify(properties)) > 4096) throw new Error('Invalid plugin tool definition');
  return { name, description, inputSchema: { type: 'object', properties, additionalProperties: false, required } };
}
