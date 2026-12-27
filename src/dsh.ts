import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { clearInboxPause, readInboxPause, type InboxPause } from './dsh-inbox-recovery.js';
import type { Batch } from './inbox.js';
import { inboxDelivery } from './inbox-format.js';
import { readDshPresetSelection } from './dsh-operations.js';
import { privateDirectory, writeJson } from './local.js';
import { contextBatchFile, type ContextBatch } from './memory-format.js';
import { version } from './version.js';
import type { DshLaunchSettings } from './runtime-config.js';
import type { BridgeModelRequest, ModelSelection } from './dsh-model.js';
import { modelEventPath, readOptional, type ModelObservation } from './model-recovery.js';
import type { DshModelObserver } from './dsh-model-observer.js';

interface Host {
  id: string;
  node: string;
  entry: string;
  profile: string;
  home: string;
  baseProfile: string;
  version: string;
  nodeVersion: string;
}

export interface DshOptions {
  sessionId: string;
  home: string;
  profile: string;
  port: number;
}

export interface DshReport {
  generation: string;
  sessionId: string;
  time: number;
  ready: boolean;
  busy: boolean;
  mcp: string;
  toolsTransport?: 'native' | 'mcp';
  toolsReady?: boolean;
  missingTools?: string[];
  toolInventoryError?: boolean;
  managementProbe?: 'passed' | 'failed';
  bridgeVersion?: string;
  presentation?: number;
  inboxRecovery?: boolean;
  inboxPausePending?: InboxPause;
  nativePreset?: string;
  preset?: string;
  presets?: { id: string; name?: string; available: boolean }[];
  drained?: string;
  error?: string;
  modelControl?: boolean;
  model?: { next: ModelSelection | null; lastUsed: ModelSelection | null; pending?: ModelSelection | null };
  modelRecovery?: { protocol: number; revision: string; active: ReturnType<DshModelObserver['status']> };
  batch?: { id: string; phase: 'uncertain' | 'accepted' | 'finished' | 'expired'; outcome?: string; turn?: number; endSeq?: number; safeToRetry?: boolean; recovery?: number; tools?: { sequence: number; operation?: string }[] };
}

export const leaseMs = 30000;
const bridgeRecoveryMs = 60000;

export class DshRuntime {
  private child?: ChildProcess;
  private channel?: string;
  private generation?: string;
  private retryAt = 0;
  private nextLease = 0;
  private stopping = false;
  private offered?: string;
  private draining?: string;
  private exit: { code: number | null; signal: string | null } | null = null;
  private activeBridge?: { path: string; version: string };
  private modelPending = false;
  private lastBridgeAt = 0;
  private recovering?: Promise<void>;
  private host?: Host;
  private recoveryCount = 0;
  private recoveryRetryAt = 0;
  private recoveryError?: string;
  starts = 0;

  get pid(): number | null { return this.child?.pid ?? null; }

  constructor(private readonly dir: string, private options: DshOptions, private readonly entry: string) {}

  launchSettings(): DshLaunchSettings {
    const { home, profile, port } = this.options;
    return { home, profile, port };
  }

  setLaunchSettings(settings: DshLaunchSettings): void {
    this.options = { ...this.options, ...settings };
  }

  async modelCommand(value: BridgeModelRequest): Promise<unknown> {
    const channel = this.channel;
    const report = this.report();
    if (!channel || !report?.ready) throw new Error('The bound DSH session is not ready');
    if (!report.modelControl) throw new Error('The active DSH bridge does not support session model control');
    if (this.draining) throw new Error('The DSH session is draining');
    if (this.modelPending) throw new Error('The DSH model control is busy; retry shortly');
    const id = randomUUID();
    const expires = Date.now() + 8500;
    const request = join(channel, 'model-request.json');
    const response = join(channel, 'model-response.json');
    this.modelPending = true;
    try {
      writeJson(request, { id, expires, value });
      while (this.channel === channel && Date.now() < expires) {
        let result: { id: string; ok: boolean; value?: unknown; error?: string };
        try {
          result = JSON.parse(readFileSync(response, 'utf8')) as typeof result;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          await delay(50);
          continue;
        }
        if (result.id === id) {
          if (!result.ok) throw new Error(result.error ?? 'DSH model control failed');
          return result.value;
        }
        await delay(50);
      }
      throw new Error('DSH model control did not confirm the result; read the current selection before retrying');
    } finally {
      this.modelPending = false;
      rmSync(request, { force: true });
      rmSync(response, { force: true });
    }
  }

  tick(allowRecovery = true, now = Date.now()): void {
    if (!this.child && !this.stopping && !this.recovering && now >= this.retryAt) this.start();
    if (this.channel && now >= this.nextLease) {
      writeJson(join(this.channel, 'lease.json'), { time: now });
      this.nextLease = now + 1000;
    }
    const child = this.child;
    if (!child || this.stopping) return;
    if (this.report(now)) {
      this.lastBridgeAt = now;
      this.recoveryError = undefined;
      return;
    }
    if (!allowRecovery || this.recovering || now < this.recoveryRetryAt || now - this.lastBridgeAt < bridgeRecoveryMs) return;
    this.recoveryCount++;
    this.recoveryRetryAt = now + Math.min(300000, bridgeRecoveryMs * this.recoveryCount);
    this.recovering = this.stopProcessGroup(child)
      .catch(error => { this.recoveryError = error instanceof Error ? error.message : String(error); })
      .finally(() => { this.recovering = undefined; });
  }

  private start(): void {
    privateDirectory(this.options.home);
    privateDirectory(modelEventPath(this.dir));
    const revisionKey = join(this.dir, 'model-revision-key');
    try { writeFileSync(revisionKey, randomUUID(), { mode: 0o600, flag: 'wx' }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const bridge = this.bridge();
    this.host = this.selectedHost();
    const profile = this.host?.profile ?? this.options.profile;
    const executable = this.host ? [this.host.node, this.host.entry] : ['dsh'];
    const generation = randomUUID();
    const channel = join(this.dir, `dsh-${generation}`);
    privateDirectory(channel);
    const intents = join(this.dir, 'dsh-intents');
    privateDirectory(intents);
    const patch = join(channel, 'bridge.yml');
    writeFileSync(patch, JSON.stringify([{ insert: [{
      id: 'botmosire-bridge', name: pathToFileURL(bridge.path).href,
      config: { channel, intents, generation, sessionId: this.options.sessionId, dir: this.dir, entry: this.entry,
        preset: readDshPresetSelection(this.dir), recovery: { home: this.options.home, profile } },
    }] }]), { mode: 0o600 });

    writeJson(join(channel, 'lease.json'), { time: Date.now() });
    // A pnpm launcher's NODE_PATH can resolve the previous host's plugins first.
    const env: NodeJS.ProcessEnv = { ...process.env, DSH_HOME: this.options.home };
    delete env.NODE_PATH;
    if (this.host) env.PATH = dirname(this.host.node) + ':' + process.env.PATH;
    const child = spawn('flock', ['-n', '-F', join(this.options.home, 'botmosire-web.lock'),
      ...executable, '--profile', profile, '--patch', patch, '--no-open', '--host', '127.0.0.1',
      '--port', String(this.options.port)], {
      env,
      stdio: ['ignore', 'inherit', 'inherit'],
      detached: true,
    });
    this.child = child;
    this.starts++;
    this.lastBridgeAt = Date.now();
    this.activeBridge = bridge;
    this.channel = channel;
    this.generation = generation;
    this.offered = undefined;
    this.draining = undefined;
    this.nextLease = Date.now() + 1000;
    child.once('close', (code, signal) => {
      this.exit = { code, signal };
      this.child = undefined;
      this.channel = undefined;
      this.retryAt = Date.now() + 2000;
      rmSync(channel, { recursive: true, force: true });
    });
    child.once('error', error => console.error(`DSH launch failed: ${error.message}`));
  }

  report(now = Date.now()): DshReport | null {
    if (!this.channel) return null;
    try {
      const status = JSON.parse(readFileSync(join(this.channel, 'report.json'), 'utf8')) as DshReport;
      if (status.generation !== this.generation || status.sessionId !== this.options.sessionId || !(now - status.time < 5000)) return null;
      return status.presentation === 1 ? status : { ...status, ready: false, error: 'DSH_INBOX_BRIDGE_UPDATE_REQUIRED' };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  status() {
    const report = this.report();
    return { launch: this.launchSettings(), host: this.host ?? null, pid: this.child?.pid ?? null, generation: this.generation ?? null, ready: report?.ready === true, report,
      bridge: this.activeBridge ?? null, lastExit: this.exit,
      recovery: { count: this.recoveryCount, active: !!this.recovering, error: this.recoveryError } };
  }

  deliveryStatus(report = this.report()) {
    try {
      const pause = readInboxPause(this.dir);
      if (pause) return { state: 'paused', pause, persisted: true } as const;
      if (report?.inboxPausePending) return { state: 'paused', pause: report.inboxPausePending, persisted: false } as const;
      return { state: 'active', recoveryAvailable: report?.inboxRecovery === true } as const;
    } catch {
      return { state: 'error', reason: 'PAUSE_STATE_UNAVAILABLE' } as const;
    }
  }

  resumeDelivery() {
    const status = this.deliveryStatus();
    if (status.state === 'paused' && !status.persisted) throw new Error('Inbox pause is waiting for storage. Retry after it is saved.');
    if (status.state === 'error') throw new Error('Could not read the saved Inbox pause.');
    if (status.state === 'paused') clearInboxPause(this.dir);
    return { state: 'active', resumedBatch: status.state === 'paused' ? status.pause.batchId : null };
  }

  private selectedHost(): Host | undefined {
    const path = join(this.dir, 'dsh-host.json');
    let host: Host | null;
    try { host = JSON.parse(readFileSync(path, 'utf8')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (!host) return;
    if (host.home !== this.options.home || host.baseProfile !== this.options.profile) {
      throw new Error('Roll back the managed DSH host before changing its home or base profile');
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(host.profile) ||
        ![host.node, host.entry].every(file => isAbsolute(file) && statSync(file).isFile())) {
      throw new Error('Invalid DSH host selection');
    }
    return host;
  }

  private bridge(): { path: string; version: string } {
    try {
      const bridge = JSON.parse(readFileSync(join(this.dir, 'dsh-bridge.json'), 'utf8')) as { path: string; version: string };
      if (typeof bridge.path !== 'string' || !isAbsolute(bridge.path) || typeof bridge.version !== 'string' ||
          !statSync(bridge.path).isFile()) throw new Error('Invalid DSH bridge selection');
      return bridge;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' ||
          (error as NodeJS.ErrnoException).path !== join(this.dir, 'dsh-bridge.json')) throw error;
      return { path: fileURLToPath(new URL('./dsh-plugin.js', import.meta.url)), version };
    }
  }

  async restart(signal?: AbortSignal): Promise<void> {
    this.bridge();
    await this.stop();
    signal?.throwIfAborted();
    this.stopping = false;
    this.retryAt = 0;
    this.tick();
  }

  requestDrain(id: string): void {
    if (!this.channel || this.draining === id) return;
    writeJson(join(this.channel, 'drain.json'), { id });
    this.draining = id;
  }

  clearDrain(): void {
    if (this.channel && this.draining) rmSync(join(this.channel, 'drain.json'), { force: true });
    this.draining = undefined;
  }

  pendingMemoryContext(): { batch: ContextBatch; collected(): void } | undefined {
    if (!this.channel) return;
    const path = join(this.channel, contextBatchFile);
    try {
      const batch = JSON.parse(readFileSync(path, 'utf8')) as ContextBatch;
      return { batch, collected: () => rmSync(path, { force: true }) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  modelEvents() {
    const dir = modelEventPath(this.dir);
    let names: string[];
    try { names = readdirSync(dir); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    return names.filter(name => /^(?:\d{16}-[a-f0-9-]{36}|(?:step|end)-\d+-\d+)\.json$/.test(name)).slice(0, 256)
      .flatMap(name => {
        const path = join(dir, name);
        const value = readOptional<ModelObservation>(path);
        return value ? [{ value, accept: () => rmSync(path, { force: true }) }] : [];
      }).sort((a, b) => a.value.at - b.value.at);
  }

  offer(batch: Batch, report: DshReport): void {
    if (report.presentation !== 1 || report.generation !== this.generation) return;
    const offered = batch.id + ':' + (batch.recovery ?? 0);
    if (!this.channel || this.offered === offered) return;
    writeJson(join(this.channel, 'offer.json'), inboxDelivery(batch, report.toolsTransport));
    this.offered = offered;
  }

  clearOffer(): void {
    if (this.channel) rmSync(join(this.channel, 'offer.json'), { force: true });
    this.offered = undefined;
  }

  cancel(): void {
    if (!this.channel || !this.report()?.ready) throw new Error('DSH session is not ready');
    writeJson(join(this.channel, 'cancel.json'), { id: randomUUID() });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.recovering;
    if (this.child) await this.stopProcessGroup(this.child);
  }

  private async stopProcessGroup(child: ChildProcess): Promise<void> {
    if (!child.pid) return;
    const group = child.pid;
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      try {
        process.kill(-group, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      const attempts = signal === 'SIGTERM' ? 80 : 20;
      for (let attempt = 0; attempt < attempts && this.child === child; attempt++) await delay(50);
      if (this.child !== child) return;
    }
    throw new Error('Could not stop the DSH process group');
  }
}
