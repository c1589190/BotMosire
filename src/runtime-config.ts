import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { writeJson } from './local.js';
import { defaultStallSilenceSeconds, defaultStallWaitSeconds, type InboxStallSettings, type StallMode } from './responsiveness.js';

export const configScopes = ['inbox', 'onebot', 'dsh', 'debug', 'stickers'] as const;
const maxConfigBytes = 512 * 1024;
export type ConfigScope = typeof configScopes[number];
export type ConfigObject = Record<string, unknown>;
export interface SavedConfig<T> { revision: string; settings: T }
export interface InboxSettings extends InboxStallSettings { lowPriorityIntervalSeconds: number | null }
export interface DshLaunchSettings { home: string; profile: string; port: number }

export const defaultInboxSettings: InboxSettings = {
  lowPriorityIntervalSeconds: 7200,
  stallMode: 'cancel',
  stallWaitSeconds: defaultStallWaitSeconds,
  stallSilenceSeconds: defaultStallSilenceSeconds,
};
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
  stickers: { auto: 'Live: enabled (default false), probability 0..1, mode keyword/random/semantic, cooldownSeconds, maxPerHour, avoidRecent',
    delay: 'minMs and maxMs (0..10000)', overrides: 'Replace map keyed by account, group/private or account:kind:peer; values patch auto',
    embedding: 'Optional loopback /v1/embeddings endpoint, model, dimensions, threshold, margin; null disables' },
  debug: { trustedUsers: 'Live list of QQ user IDs or {account,user} pairs allowed to request private /debug status' },
  inbox: {
    lowPriorityIntervalSeconds: 'live; null disables automatic low-priority delivery',
    stallMode: "live; 'observe' (alert only) or 'cancel' (default, request one conditional cancel for a stalled managed Pi batch)",
    stallWaitSeconds: 'live; immediate Inbox wait threshold in seconds before alert and cancel eligibility',
    stallSilenceSeconds: 'live; managed Pi generation silence threshold in seconds before cancel eligibility',
  },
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

export function inboxSettings(input: ConfigObject, base: Partial<InboxSettings> = {}): InboxSettings {
  configKeys(input, ['lowPriorityIntervalSeconds', 'stallMode', 'stallWaitSeconds', 'stallSilenceSeconds']);
  const fallback: InboxSettings = {
    lowPriorityIntervalSeconds: base.lowPriorityIntervalSeconds === undefined ? defaultInboxSettings.lowPriorityIntervalSeconds :
      base.lowPriorityIntervalSeconds,
    stallMode: base.stallMode ?? defaultInboxSettings.stallMode,
    stallWaitSeconds: base.stallWaitSeconds ?? defaultInboxSettings.stallWaitSeconds,
    stallSilenceSeconds: base.stallSilenceSeconds ?? defaultInboxSettings.stallSilenceSeconds,
  };
  let lowPriorityIntervalSeconds = fallback.lowPriorityIntervalSeconds;
  if (Object.hasOwn(input, 'lowPriorityIntervalSeconds')) {
    const value = input.lowPriorityIntervalSeconds;
    if (value !== null && (typeof value !== 'number' || !Number.isInteger(value) ||
        value < 0 || !Number.isSafeInteger(Date.now() + value * 1000))) throw new Error('Invalid low-priority interval');
    lowPriorityIntervalSeconds = value;
  }
  let stallMode: StallMode = fallback.stallMode;
  if (Object.hasOwn(input, 'stallMode')) {
    if (input.stallMode !== 'observe' && input.stallMode !== 'cancel') throw new Error('Invalid stall mode');
    stallMode = input.stallMode;
  }
  const threshold = (field: 'stallWaitSeconds' | 'stallSilenceSeconds', label: string): number => {
    if (!Object.hasOwn(input, field)) return fallback[field];
    const value = input[field];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 86400) {
      throw new Error(`Invalid ${label}`);
    }
    return value;
  };
  return {
    lowPriorityIntervalSeconds,
    stallMode,
    stallWaitSeconds: threshold('stallWaitSeconds', 'stall wait threshold'),
    stallSilenceSeconds: threshold('stallSilenceSeconds', 'stall silence threshold'),
  };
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
