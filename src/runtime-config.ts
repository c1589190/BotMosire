import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { writeJson } from './local.js';

export const configScopes = ['inbox', 'onebot', 'dsh', 'debug'] as const;
const maxConfigBytes = 512 * 1024;
export type ConfigScope = typeof configScopes[number];
export type ConfigObject = Record<string, unknown>;
export interface SavedConfig<T> { revision: string; settings: T }
export interface InboxSettings { lowPriorityIntervalSeconds: number | null }
export interface DshLaunchSettings { home: string; profile: string; port: number }
export interface ConfigRequest {
  action: 'get' | 'describe' | 'update' | 'reset';
  scope: ConfigScope;
  patch?: ConfigObject;
  expectedRevision?: string;
}

export function configObject(value: unknown): ConfigObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a configuration object');
  return value as ConfigObject;
}

export function configKeys(value: ConfigObject, allowed: readonly string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error('Unknown configuration field');
}

export const configFields = {
  debug: { trustedUsers: 'Live list of QQ user IDs or {account,user} pairs allowed to request private /debug status' },
  inbox: { lowPriorityIntervalSeconds: 'live; null disables automatic low-priority delivery' },
  onebot: { accounts: 'replace the account list; an empty list disables OneBot',
    peers: 'live; null allows all peers', readOnly: 'live', settleMs: 'live for subsequently received messages',
    account: 'verified reconnection', url: 'verified reconnection', token: 'write-only; verified reconnection' },
  dsh: { home: 'managed DSH restart', profile: 'managed DSH restart', port: 'managed DSH restart' },
} as const;

export function configRequest(value: unknown): ConfigRequest {
  const input = configObject(value);
  configKeys(input, ['action', 'scope', 'patch', 'expectedRevision']);
  const { action, scope, patch, expectedRevision } = input;
  if ((action !== 'get' && action !== 'describe' && action !== 'update' && action !== 'reset') ||
      !configScopes.includes(scope as ConfigScope) || (action !== 'update' && patch !== undefined) ||
      (expectedRevision !== undefined && (typeof expectedRevision !== 'string' || expectedRevision.length > 80 ||
        action === 'get' || action === 'describe'))) throw new Error('Invalid configuration request');
  const validated = action === 'update' ? configObject(patch) : undefined;
  if (validated && !Object.keys(validated).length) throw new Error('Configuration patch is empty');
  return { action, scope: scope as ConfigScope, patch: validated, expectedRevision };
}

export function inboxSettings(input: ConfigObject): InboxSettings {
  configKeys(input, ['lowPriorityIntervalSeconds']);
  const value = input.lowPriorityIntervalSeconds;
  if (value !== null && (typeof value !== 'number' || !Number.isInteger(value) ||
      value < 0 || !Number.isSafeInteger(Date.now() + value * 1000))) throw new Error('Invalid low-priority interval');
  return { lowPriorityIntervalSeconds: value };
}

export function dshLaunchSettings(input: ConfigObject): DshLaunchSettings {
  configKeys(input, ['home', 'profile', 'port']);
  const { home, profile, port } = input;
  if (typeof home !== 'string' || !isAbsolute(home) || home.includes('\0') ||
      typeof profile !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(profile) ||
      typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('Invalid DSH launch settings');
  }
  return { home, profile, port };
}

function configPath(dir: string, scope: ConfigScope): string {
  return join(dir, `runtime-${scope}.json`);
}

export function readConfig<T>(dir: string, scope: ConfigScope): SavedConfig<T> | undefined {
  const path = configPath(dir, scope);
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) || info.size > maxConfigBytes) {
      throw new Error('Runtime configuration must be an owner-only regular file');
    }
    const data = JSON.parse(readFileSync(path, 'utf8')) as SavedConfig<T>;
    if (!data || typeof data.revision !== 'string' || !Object.hasOwn(data, 'settings')) {
      throw new Error('Invalid saved runtime configuration');
    }
    return data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function saveConfig<T>(dir: string, scope: ConfigScope, data: SavedConfig<T>): void {
  if (Buffer.byteLength(JSON.stringify(data)) + 1 > maxConfigBytes) throw new Error('Runtime configuration is too large');
  writeJson(configPath(dir, scope), data);
}
