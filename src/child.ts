import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Role } from './worker.js';

type Pending = { settle: (error: Error | null, value?: unknown) => void };

export class WorkerProcess {
  readonly generation = randomUUID();
  readonly child: ChildProcess;
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  readonly started = Date.now();
  ready = false;
  exited = false;

  constructor(readonly role: Role, entry: string, dir: string, onExit: (child: WorkerProcess) => void, sessionId?: string,
    lowIntervalMs?: number | null, binding?: { host: 'mock' | 'dsh' | 'pi'; nativeId: string; path?: string }) {
    const options = lowIntervalMs === undefined ? [] : [lowIntervalMs === null ? 'off' : String(lowIntervalMs)];
    const metadata = binding ? ['--binding-host', binding.host, '--binding-native-id', binding.nativeId, '--binding-path', binding.path ?? ''] : [];
    if (metadata.length && lowIntervalMs === undefined) options.push('');
    this.child = fork(entry, ['--data-dir', dir, '--worker', role, sessionId ?? '', ...options, ...metadata], {
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    const gone = () => {
      if (this.exited) return;
      this.ready = false;
      this.exited = true;
      for (const request of this.pending.values()) request.settle(new Error(`${role} exited`));
      onExit(this);
    };
    this.child.once('exit', gone);
    this.child.on('error', error => {
      if (!this.child.pid) gone();
      for (const request of this.pending.values()) request.settle(error);
    });
    this.child.on('disconnect', () => {
      this.ready = false;
      for (const request of this.pending.values()) request.settle(new Error(`${role} disconnected`));
    });
    this.child.on('message', (message: { id?: number; ready?: boolean; value?: unknown; error?: string }) => {
      if (this.exited) return;
      if (message.ready) this.ready = true;
      if (message.id !== undefined) {
        this.pending.get(message.id)?.settle(message.error ? new Error(message.error) : null, message.value);
      }
    });
  }

  call<T>(action: string, payload?: unknown): Promise<T> {
    if (!this.ready || !this.child.connected) return Promise.reject(new Error(`${this.role} is not ready`));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timeout = action === 'prepare-onebot-settings' ? 7500 : action === 'manage' ? 34000 : action === 'query' || action === 'send-forward' ? 14000 : action === 'transcribe' ? 64000 : action === 'image' || action === 'file' || action === 'group-file' || action === 'provider-transcribe' || action === 'voice' ? 30000 : action === 'forward' ? 22000 :
        action === 'send' || action === 'recall' || action === 'directories' || action === 'capabilities' ? 5500 : 3000;
      const timer = setTimeout(() => settle(new Error(`${this.role} RPC timed out: ${action}`)), timeout);
      const settle: Pending['settle'] = (error, value) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(value as T);
      };
      this.pending.set(id, { settle });
      this.child.send({ id, action, payload }, error => {
        if (error) settle(error);
      });
    });
  }

  async stop(): Promise<void> {
    if (this.exited) return;
    this.child.kill('SIGTERM');
    for (let attempt = 0; attempt < 30 && !this.exited; attempt++) {
      if (attempt === 20) this.child.kill('SIGKILL');
      await delay(50);
    }
    if (!this.exited) throw new Error(`Could not stop ${this.role}`);
  }
}
