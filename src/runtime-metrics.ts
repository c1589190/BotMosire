import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJson } from './local.js';
import { recentBatchLimit, sanitizeBatchSummary, type BatchSummary } from './responsiveness.js';

const sampleMs = 5000;
const sampleLimit = 120;
type Stage = 'ingest' | 'queue' | 'lowQueue' | 'turn' | 'onebotWrite';
interface Timing { count: number; meanMs: number; maxMs: number }
interface Proc { pid: number; parent: number; started: number; ticks: number }
export interface ResourceGroup {
  pid: number | null;
  processes: number;
  rssBytes: number | null;
  cpuPercent: number | null;
  restarts: number;
}
export interface MetricsSample {
  at: number;
  instance: string;
  uptimeSeconds: number;
  processes: Record<string, ResourceGroup>;
  queued: number | null;
  timings: Partial<Record<Stage, Timing>>;
}

async function processStats(): Promise<Proc[]> {
  const pids = (await readdir('/proc')).filter(name => /^[1-9][0-9]*$/.test(name));
  const result: Proc[] = [];
  for (let offset = 0; offset < pids.length; offset += 32) {
    const batch = await Promise.all(pids.slice(offset, offset + 32).map(async pid => {
      const stat = await readFile('/proc/' + pid + '/stat', 'utf8').catch(() => '');
      if (!stat) return;
      const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      return { pid: Number(pid), parent: Number(fields[1]), started: Number(fields[19]),
        ticks: Number(fields[11]) + Number(fields[12]) };
    }));
    for (const proc of batch) if (proc) result.push(proc);
  }
  return result;
}

function clockTicks(): number | undefined {
  if (process.platform !== 'linux') return;
  try {
    const ticks = Number(execFileSync('getconf', ['CLK_TCK'], { timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }));
    if (Number.isFinite(ticks) && ticks > 0) return ticks;
  } catch { /* CPU percentage is unavailable on this host. */ }
}

export class RuntimeMetrics {
  private readonly ticksPerSecond = clockTicks();
  private readonly window: MetricsSample[] = [];
  private readonly batches: BatchSummary[] = [];
  private previous = new Map<number, Proc>();
  private previousAt = 0;
  private nextAt = 0;
  private runs = 1;
  private pending?: Promise<void>;
  private timings: Partial<Record<Stage, { count: number; sum: number; max: number }>> = {};

  constructor(private readonly dir: string, private readonly instance: string) {}

  record(stage: Stage, ms: number | null | undefined) {
    if (ms == null || !Number.isFinite(ms) || ms < 0) return;
    const entry = this.timings[stage] ??= { count: 0, sum: 0, max: 0 };
    entry.count++;
    entry.sum += ms;
    entry.max = Math.max(entry.max, ms);
  }

  initialize() {
    try {
      const saved = JSON.parse(readFileSync(join(this.dir, 'metrics.json'), 'utf8')) as {
        runs?: number; samples?: MetricsSample[]; batches?: unknown[];
      };
      if (Array.isArray(saved.samples)) this.window.push(...saved.samples.slice(-sampleLimit));
      if (Array.isArray(saved.batches)) this.batches.push(...saved.batches.slice(-recentBatchLimit)
        .flatMap(item => { const clean = sanitizeBatchSummary(item); return clean ? [clean] : []; }));
      if (Number.isSafeInteger(saved.runs) && saved.runs! > 0) this.runs = saved.runs! + 1;
      else if (this.window.length) this.runs = 2;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('BM metrics history could not be read');
    }
    this.save();
  }

  current() {
    const latest = this.window.at(-1);
    return latest?.instance === this.instance ? latest : null;
  }

  private save() { writeJson(join(this.dir, 'metrics.json'), { runs: this.runs, samples: this.window, batches: this.batches }); }

  recordBatch(summary: BatchSummary): void {
    const clean = sanitizeBatchSummary(summary);
    if (!clean) return;
    this.batches.push(clean);
    while (this.batches.length > recentBatchLimit) this.batches.shift();
    this.save();
  }

  recentBatches(limit = recentBatchLimit): BatchSummary[] {
    return limit > 0 ? this.batches.slice(-limit) : [];
  }

  tick(roots: Record<string, number | null>, restarts: Record<string, number>, queued?: number) {
    const at = Date.now();
    if (this.pending || at < this.nextAt) return;
    this.nextAt = at + sampleMs;
    this.pending = this.sample(at, roots, restarts, queued)
      .catch(error => console.error('BM metrics:', error instanceof Error ? error.message : String(error)))
      .finally(() => { this.pending = undefined; });
  }

  async drain() { await this.pending; }

  private async sample(at: number, roots: Record<string, number | null>, restarts: Record<string, number>, queued?: number) {
    const started = performance.now();
    const stats = process.platform === 'linux' ? await processStats().catch(() => []) : [];
    const processes = new Map(stats.map(proc => [proc.pid, proc]));
    const children = new Map<number, Proc[]>();
    for (const proc of stats) {
      const group = children.get(proc.parent) ?? [];
      group.push(proc);
      children.set(proc.parent, group);
    }

    const otherRoots = new Set(Object.values(roots));
    const groups = await Promise.all(Object.entries(roots).map(async ([name, pid]) => {
      const members: Proc[] = [];
      const root = pid && processes.get(pid);
      if (root) members.push(root);
      for (let i = 0; i < members.length; i++) {
        for (const child of children.get(members[i].pid) ?? []) {
          if (!otherRoots.has(child.pid)) members.push(child);
        }
      }
      const memory = await Promise.all(members.map(async proc => {
        const status = await readFile('/proc/' + proc.pid + '/status', 'utf8').catch(() => '');
        const rss = /^VmRSS:\s+(\d+) kB/m.exec(status)?.[1];
        return rss === undefined ? null : Number(rss) * 1024;
      }));
      let delta = 0;
      let comparable = false;
      for (const proc of members) {
        const old = this.previous.get(proc.pid);
        if (old?.started !== proc.started) continue;
        delta += Math.max(0, proc.ticks - old.ticks);
        comparable = true;
      }
      const hz = this.ticksPerSecond;
      const elapsed = started - this.previousAt;
      const metrics: ResourceGroup = {
        pid, processes: members.length, restarts: name === 'supervisor' ? this.runs - 1 : restarts[name] ?? 0,
        rssBytes: memory.some(value => value !== null) ? memory.reduce<number>((total, value) => total + (value ?? 0), 0) :
          pid === process.pid ? process.memoryUsage.rss() : null,
        cpuPercent: comparable && hz && elapsed > 0 ? Math.round((delta / hz / (elapsed / 1000)) * 1000) / 10 : null,
      };
      return [name, metrics] as const;
    }));
    this.previous = processes;
    this.previousAt = started;
    const timings = Object.fromEntries(Object.entries(this.timings).map(([stage, item]) => [stage, {
      count: item.count, meanMs: Math.round(item.sum / item.count), maxMs: Math.round(item.max),
    }]));
    this.timings = {};
    this.window.push({ at, instance: this.instance, uptimeSeconds: Math.floor(process.uptime()),
      processes: Object.fromEntries(groups), queued: queued ?? null, timings });
    if (this.window.length > sampleLimit) this.window.shift();
    this.save();
  }
}

export function readMetrics(dir: string, limit = 12) {
  try {
    const { samples, batches } = JSON.parse(readFileSync(join(dir, 'metrics.json'), 'utf8')) as {
      samples: MetricsSample[]; batches?: unknown[];
    };
    return {
      sample: samples.at(-1) ?? null,
      recent: samples.slice(-limit),
      batches: Array.isArray(batches) ? batches.slice(-recentBatchLimit)
        .flatMap(item => { const clean = sanitizeBatchSummary(item); return clean ? [clean] : []; }) : [],
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { sample: null, recent: [], batches: [] };
  }
}
