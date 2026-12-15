import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { DshRuntime } from './dsh.js';
import { lock, privateDirectory, writeJson } from './local.js';
import { readMaintenance } from './upgrade.js';
import { readConfig, saveConfig, type DshLaunchSettings, type SavedConfig } from './runtime-config.js';

export const operationIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export function validPresetId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 &&
    value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
}
type State = 'QUEUED' | 'DRAINING' | 'RESTARTING' | 'ROLLING_BACK' | 'SUCCEEDED' | 'ROLLED_BACK' | 'FAILED';

export interface DshOperationRequest {
  preset?: string | null;
  requestId?: string;
}

interface LaunchChange {
  previous: SavedConfig<DshLaunchSettings | null>;
  previousEffective: DshLaunchSettings;
  next: SavedConfig<DshLaunchSettings | null>;
  effective: DshLaunchSettings;
}

interface Receipt {
  id: string;
  action: 'restart' | 'preset' | 'launch';
  state: State;
  createdAt: number;
  finishedAt?: number;
  previousGeneration: string;
  generation?: string;
  sessionId: string;
  previousSelection: string | null;
  selection?: string | null;
  expectedPreset?: string;
  launch?: LaunchChange;
  preset?: string;
  error?: string;
}

const reconnectMs = 55000;
const drainMs = 150000;

function receiptPath(dir: string, id: string): string {
  if (!operationIdPattern.test(id)) throw new Error('Invalid DSH operation ID');
  return join(dir, 'dsh-operations', id + '.json');
}

export function readDshOperation(dir: string, id: string): Receipt {
  try {
    return JSON.parse(readFileSync(receiptPath(dir, id), 'utf8')) as Receipt;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('DSH operation not found');
    throw error;
  }
}

function selectionPath(dir: string) { return join(dir, 'dsh-preset.json'); }

export function readDshPresetSelection(dir: string): string | undefined {
  try {
    const { preset } = JSON.parse(readFileSync(selectionPath(dir), 'utf8')) as { preset: string };
    if (!validPresetId(preset)) throw new Error('Invalid DSH preset selection');
    return preset;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

function setSelection(dir: string, preset: string | null): void {
  const path = selectionPath(dir);
  if (preset === null) rmSync(path, { force: true });
  else writeJson(path, { preset });
}

async function waitFor<T>(test: () => T | undefined, timeout: number, signal: AbortSignal, error: string): Promise<T> {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    signal.throwIfAborted();
    const value = test();
    if (value !== undefined) return value;
    await delay(100, undefined, { signal });
  }
  throw new Error(error);
}

export class DshOperations {
  private pending?: Promise<void>;
  private readonly stopSignal = new AbortController();

  constructor(private readonly dir: string, private readonly dsh: DshRuntime, private readonly canRestart: (id: string) => boolean) {}

  private get activePath() { return join(this.dir, 'dsh-operations', 'active.json'); }
  private get maintenancePath() { return join(this.dir, 'maintenance.json'); }

  private acquire(): () => void {
    const directory = join(this.dir, 'upgrade');
    privateDirectory(directory);
    return lock(join(directory, 'operation.lock'));
  }

  private save(receipt: Receipt): void { writeJson(receiptPath(this.dir, receipt.id), receipt); }

  private clear(id: string): void {
    this.dsh.clearDrain();
    if (readMaintenance(this.dir)?.id === id) rmSync(this.maintenancePath, { force: true });
    rmSync(this.activePath, { force: true });
  }

  recoverInterrupted(): void {
    if (!existsSync(this.activePath)) return;
    const unlock = this.acquire();
    try {
      const { id } = JSON.parse(readFileSync(this.activePath, 'utf8')) as { id: string };
      const receipt = readDshOperation(this.dir, id);
      if (receipt.state === 'RESTARTING' || receipt.state === 'ROLLING_BACK') {
        if (receipt.action === 'preset') setSelection(this.dir, receipt.previousSelection);
        if (receipt.launch && readConfig(this.dir, 'dsh')?.revision === receipt.launch.next.revision) {
          saveConfig(this.dir, 'dsh', receipt.launch.previous);
        }
      }
      if (!['SUCCEEDED', 'ROLLED_BACK', 'FAILED'].includes(receipt.state)) {
        this.save({ ...receipt, state: 'FAILED', finishedAt: Date.now(), error: 'The BotMosire supervisor was interrupted' });
      }
      this.clear(id);
    } finally {
      unlock();
    }
  }

  launchChange(next: SavedConfig<DshLaunchSettings | null>, effective: DshLaunchSettings): Receipt {
    const previous = readConfig<DshLaunchSettings | null>(this.dir, 'dsh') ?? { revision: 'startup', settings: null };
    return this.enqueue({}, { previous, previousEffective: this.dsh.launchSettings(), next, effective });
  }

  activeLaunch(): string | undefined {
    if (!this.pending || !existsSync(this.activePath)) return;
    const { id } = JSON.parse(readFileSync(this.activePath, 'utf8')) as { id: string };
    if (readDshOperation(this.dir, id).action === 'launch') return id;
  }

  enqueue(request: DshOperationRequest, launch?: LaunchChange): Receipt {
    const id = request.requestId ?? randomUUID();
    const path = receiptPath(this.dir, id);
    if (existsSync(path)) {
      const saved = readDshOperation(this.dir, id);
      if (saved.launch || saved.selection !== request.preset) throw new Error('DSH operation ID already used for a different request');
      return saved;
    }
    if (this.pending) throw new Error('Another DSH operation is in progress');
    const unlock = this.acquire();
    try {
      if (readMaintenance(this.dir)) throw new Error('Another maintenance operation is in progress');
      const report = this.dsh.report();
      if (!report?.ready || report.mcp !== 'connected') throw new Error('The bound DSH session is not ready');
      const expectedPreset = request.preset === null ? report.nativePreset : request.preset ?? (launch ? report.preset : undefined);
      if (request.preset !== undefined && (!expectedPreset ||
          !report.presets?.some(row => row.id === expectedPreset && row.available))) {
        throw new Error('The requested DSH preset is missing or unavailable');
      }
      privateDirectory(join(this.dir, 'dsh-operations'));
      const receipt: Receipt = { id, action: launch ? 'launch' : request.preset === undefined ? 'restart' : 'preset', state: 'QUEUED',
        createdAt: Date.now(), previousGeneration: report.generation, sessionId: report.sessionId,
        previousSelection: readDshPresetSelection(this.dir) ?? null, selection: request.preset, expectedPreset, launch };
      this.save(receipt);
      writeJson(this.activePath, { id });
      writeJson(this.maintenancePath, { id, until: Date.now() + drainMs + reconnectMs * 2 + 20000 });
      this.pending = delay(0).then(() => this.execute(receipt)).finally(() => {
        try { this.clear(id); } finally {
          unlock();
          this.pending = undefined;
        }
      });
      // Execute records operational failures. A storage failure must surface rather than leaving a rejected Promise.
      void this.pending.catch(error => console.error('DSH operation could not persist its result:', error));
      return receipt;
    } catch (error) {
      try {
        if (existsSync(path) && !this.pending) {
          const receipt = readDshOperation(this.dir, id);
          this.save({ ...receipt, state: 'FAILED', finishedAt: Date.now(), error: String(error) });
          this.clear(id);
        }
      } finally {
        unlock();
      }
      throw error;
    }
  }

  private async execute(initial: Receipt): Promise<void> {
    const signal = this.stopSignal.signal;
    const receipt = { ...initial };
    const stage = (state: State) => {
      receipt.state = state;
      this.save(receipt);
    };
    const finish = (state: State, error?: string) => {
      receipt.finishedAt = Date.now();
      receipt.error = error;
      stage(state);
    };
    const waitReady = (oldGeneration: string | null, expected?: string) => waitFor(() => {
      const report = this.dsh.report();
      if (!report || report.generation === oldGeneration || report.sessionId !== initial.sessionId) return;
      if (report.error === 'DSH_PRESET_MISMATCH') throw new Error('DSH restored the session with a different preset');
      if (report.ready && report.mcp === 'connected' && report.toolsReady !== false && (!expected || report.preset === expected)) return report;
    }, reconnectMs, signal, 'The new DSH process did not restore the session and MCP');
    let applied = false;
    try {
      stage('DRAINING');
      await waitFor(() => {
        const report = this.dsh.report();
        if (report?.generation !== receipt.previousGeneration) return;
        this.dsh.requestDrain(receipt.id);
        if (report.drained === receipt.id && !report.busy && this.canRestart(receipt.id)) return true;
      }, drainMs, signal, 'The bound DSH session did not drain');
      stage('RESTARTING');
      if (initial.action === 'preset') {
        setSelection(this.dir, initial.selection ?? null);
        applied = true;
      }
      if (initial.launch) {
        this.dsh.setLaunchSettings(initial.launch.effective);
        applied = true;
      }
      await this.dsh.restart(signal);
      const report = await waitReady(initial.previousGeneration, initial.expectedPreset);
      if (initial.launch) saveConfig(this.dir, 'dsh', initial.launch.next);
      receipt.generation = report.generation;
      receipt.preset = report.preset;
      finish('SUCCEEDED');
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (applied) {
        stage('ROLLING_BACK');
        try {
          const generation = this.dsh.status().generation;
          if (initial.launch) {
            this.dsh.setLaunchSettings(initial.launch.previousEffective);
            if (readConfig(this.dir, 'dsh')?.revision === initial.launch.next.revision) saveConfig(this.dir, 'dsh', initial.launch.previous);
          } else setSelection(this.dir, initial.previousSelection);
          if (!signal.aborted) {
            await this.dsh.restart(signal);
            const report = await waitReady(generation, initial.launch ? initial.expectedPreset : initial.previousSelection ?? undefined);
            receipt.generation = report.generation;
            receipt.preset = report.preset;
            finish('ROLLED_BACK', reason);
            return;
          }
        } catch (rollback) {
          finish('FAILED', reason + '. Rollback: ' + String(rollback));
          return;
        }
      }
      finish('FAILED', reason);
    }
  }

  async shutdown(): Promise<void> {
    this.stopSignal.abort();
    await this.pending?.catch(() => undefined);
  }
}
