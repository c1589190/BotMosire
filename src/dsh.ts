import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Batch } from './inbox.js';
import { privateDirectory, writeJson } from './local.js';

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
  error?: string;
  batch?: { id: string; phase: 'uncertain' | 'accepted' | 'finished' | 'expired'; outcome?: string };
}

export const leaseMs = 30000;

export class DshRuntime {
  private child?: ChildProcess;
  private channel?: string;
  private generation?: string;
  private retryAt = 0;
  private nextLease = 0;
  private stopping = false;
  private offered?: string;
  private exit: { code: number | null; signal: string | null } | null = null;

  constructor(private readonly dir: string, private readonly options: DshOptions, private readonly entry: string) {}

  tick(): void {
    if (!this.child && !this.stopping && Date.now() >= this.retryAt) this.start();
    if (this.channel && Date.now() >= this.nextLease) {
      writeJson(join(this.channel, 'lease.json'), { time: Date.now() });
      this.nextLease = Date.now() + 1000;
    }
  }

  private start(): void {
    privateDirectory(this.options.home);
    const generation = randomUUID();
    const channel = join(this.dir, `dsh-${generation}`);
    privateDirectory(channel);
    const intents = join(this.dir, 'dsh-intents');
    privateDirectory(intents);
    const patch = join(channel, 'bridge.yml');
    writeFileSync(patch, JSON.stringify([{ insert: [{
      id: 'botmosire-bridge', name: new URL('./dsh-plugin.js', import.meta.url).href,
      config: { channel, intents, generation, sessionId: this.options.sessionId, dir: this.dir, entry: this.entry },
    }] }]), { mode: 0o600 });

    writeJson(join(channel, 'lease.json'), { time: Date.now() });
    const child = spawn('flock', ['-n', '-F', join(this.options.home, 'botmosire-web.lock'),
      'dsh', '--profile', this.options.profile, '--patch', patch, '--no-open', '--host', '127.0.0.1',
      '--port', String(this.options.port)], {
      env: { ...process.env, DSH_HOME: this.options.home },
      stdio: ['ignore', 'inherit', 'inherit'],
      detached: true,
    });
    this.child = child;
    this.channel = channel;
    this.generation = generation;
    this.offered = undefined;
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

  report(): DshReport | null {
    if (!this.channel) return null;
    try {
      const status = JSON.parse(readFileSync(join(this.channel, 'report.json'), 'utf8')) as DshReport;
      return status.generation === this.generation && status.sessionId === this.options.sessionId &&
        Date.now() - status.time < 5000 ? status : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  status() {
    const report = this.report();
    return { pid: this.child?.pid ?? null, generation: this.generation ?? null, ready: report?.ready === true, report, lastExit: this.exit };
  }

  offer(batch: Batch): void {
    if (!this.channel || this.offered === batch.id) return;
    writeJson(join(this.channel, 'offer.json'), batch);
    this.offered = batch.id;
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
    const child = this.child;
    if (!child?.pid) return;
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
