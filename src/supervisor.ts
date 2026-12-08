import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WorkerProcess } from './child.js';
import { requestPattern, validateCommand, type Command, type Reply } from './control.js';
import { DshRuntime, type DshOptions } from './dsh.js';
import type { Batch, Inbox, Outbound, SourceEvent } from './inbox.js';
import { defaultLowPriorityMs } from './inbox-schedule.js';
import type { BoardMessage } from './message-board.js';
import type { OneBot, QqTarget, SendResult } from './onebot.js';
import { lock, privateDirectory, writeJson } from './local.js';
import { readMaintenance, type Maintenance } from './upgrade.js';
import { version } from './version.js';
import { roles, type Role } from './worker.js';

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class Supervisor {
  private readonly instance = randomUUID();
  private readonly channel: string;
  private readonly workers = new Map<Role, WorkerProcess>();
  private readonly retryAt = new Map<Role, number>();
  private readonly failures = new Map<Role, number>();
  private readonly lastExit: Partial<Record<Role, { code: number | null; signal: string | null }>> = {};
  private lastStatus = '';
  private stopping = false;
  private agentEnabled = true;
  private needsOffer = true;
  private current: { id: string; generation: string } | null = null;
  private inboxStatus: ReturnType<Inbox['status']> | null = null;
  private lastError: string | null = null;
  private readonly dsh?: DshRuntime;
  private dshBatch: Batch | null = null;
  private sourceStatus: ReturnType<OneBot['status']> | null = null;
  private readonly mediaRequests = new Set<Promise<void>>();
  private maintenance: Maintenance | null = null;

  constructor(private readonly dir: string, private readonly entry: string, private readonly manual: boolean,
    private readonly dshOptions?: DshOptions, private readonly onebotConfig?: string,
    private readonly lowIntervalMs: number | null = defaultLowPriorityMs) {
    this.channel = join(dir, `control-${this.instance}`);
    if (dshOptions) this.dsh = new DshRuntime(dir, dshOptions, entry);
  }

  async run(): Promise<void> {
    privateDirectory(this.dir);
    const release = lock(join(this.dir, 'supervisor.lock'));
    const stop = () => { this.stopping = true; };
    try {
      privateDirectory(this.channel);
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
      this.saveStatus();
      while (!this.stopping) {
        try {
          this.maintenance = readMaintenance(this.dir);
          this.startWorkers();
          await this.receiveCommands();
          if (!this.stopping && this.onebotConfig) await this.pollOneBot();
          if (!this.stopping && this.workers.get('inbox')?.ready) this.dsh?.tick();
          if (!this.stopping) await (this.dsh ? this.dispatchDsh(this.dsh) : this.dispatch());
          const inbox = this.workers.get('inbox');
          this.inboxStatus = inbox?.ready ? await inbox.call<ReturnType<Inbox['status']>>('status') : null;
          const lowDue = this.inboxStatus?.nextLowAt;
          if (this.inboxStatus?.immediateReady || (typeof lowDue === 'number' && lowDue <= Date.now() &&
              (!this.dsh || this.dsh.report()?.busy === false))) this.needsOffer = true;
        } catch (error) {
          this.lastError = describe(error);
        }
        this.saveStatus();
        await delay(this.lastError ? 150 : 60);
      }
    } finally {
      this.stopping = true;
      try {
        const stops = await Promise.allSettled([this.dsh?.stop(), ...[...this.workers.values()].map(worker => worker.stop())]);
        if (stops.some(stop => stop.status === 'rejected')) throw new Error('Could not stop all workers');
        this.saveStatus();
      } finally {
        process.off('SIGTERM', stop);
        process.off('SIGINT', stop);
        rmSync(this.channel, { recursive: true, force: true });
        release();
      }
    }
  }

  private startWorkers(): void {
    for (const role of roles) {
      if (role === 'agent' && (this.dsh || !this.agentEnabled)) continue;
      if (this.workers.has(role) || Date.now() < (this.retryAt.get(role) ?? 0)) continue;
      const worker = new WorkerProcess(role, this.entry, this.dir, exited => {
        if (this.workers.get(role) !== exited) return;
        this.workers.delete(role);
        this.lastExit[role] = { code: exited.child.exitCode, signal: exited.child.signalCode };
        if (role === 'agent') this.current = null;
        this.needsOffer = true;
        const count = Date.now() - exited.started > 5000 ? 1 : (this.failures.get(role) ?? 0) + 1;
        this.failures.set(role, count);
        this.retryAt.set(role, Date.now() + Math.min(2000, 100 * 2 ** Math.min(count, 5)));
      }, role === 'inbox' ? this.dshOptions?.sessionId : role === 'source' ? this.onebotConfig : undefined,
      role === 'inbox' ? this.lowIntervalMs : undefined);
      this.workers.set(role, worker);
    }
  }

  private worker(role: Role): WorkerProcess {
    const child = this.workers.get(role);
    if (!child?.ready) throw new Error(`${role} is not ready`);
    return child;
  }

  private async dispatch(): Promise<void> {
    const agent = this.workers.get('agent');
    const inbox = this.workers.get('inbox');
    if (!agent?.ready || !inbox?.ready) return;
    if (this.current) {
      if (!this.manual) await this.finishBatch();
      return;
    }
    if (!this.needsOffer || this.maintenance) return;
    const batch = await inbox.call<Batch | null>('offer');
    if (!batch) {
      this.needsOffer = false;
      return;
    }
    if (!agent.ready || this.stopping) return;
    const accepted = await agent.call<{ batchId: string }>('offer', batch);
    if (accepted.batchId !== batch.id) throw new Error('Agent accepted a different batch');
    if (this.workers.get('agent') !== agent) return;
    await inbox.call('accept', batch.id);
    if (this.workers.get('agent') !== agent) return;
    this.current = { id: batch.id, generation: agent.generation };
    if (!this.manual) await this.finishBatch();
  }

  private async finishBatch(): Promise<string> {
    const agent = this.worker('agent');
    const inbox = this.worker('inbox');
    const batch = this.current;
    if (!batch || batch.generation !== agent.generation) throw new Error('No active simulated run');
    const finished = await agent.call<{ batchId: string }>('finish', batch.id);
    if (finished.batchId !== batch.id) throw new Error('Agent finished a different batch');
    this.current = null;
    this.needsOffer = true;
    await inbox.call('finish', { id: batch.id, outcome: 'completed' });
    return batch.id;
  }

  private async dispatchDsh(dsh: DshRuntime): Promise<void> {
    const inbox = this.workers.get('inbox');
    const report = dsh.report();
    if (this.current?.generation !== report?.generation) this.current = null;
    if (!inbox?.ready || !report?.ready) return;
    if (!this.dshBatch && this.maintenance && this.inboxStatus?.active) {
      this.dshBatch = await inbox.call<Batch | null>('active');
    }
    if (!this.dshBatch && !this.maintenance && this.needsOffer) {
      this.dshBatch = await inbox.call<Batch | null>('offer', !report.busy);
      this.needsOffer = this.dshBatch !== null;
    }
    const batch = this.dshBatch;
    if (!batch) return;
    dsh.offer(batch);
    const evidence = report.batch;
    if (!evidence || evidence.id !== batch.id || evidence.phase === 'uncertain') return;
    if (evidence.phase !== 'expired') {
      if (!this.current || this.current.generation !== report.generation) {
        await inbox.call('accept', batch.id);
        this.current = { id: batch.id, generation: report.generation };
      }
      if (evidence.phase === 'accepted') return;
      await inbox.call('finish', { id: batch.id, outcome: evidence.outcome ?? 'unknown' });
    } else {
      await inbox.call('skip-expired-debug', batch.id);
    }
    dsh.clearOffer();
    this.dshBatch = null;
    this.current = null;
    this.needsOffer = true;
  }

  private async execute(command: Command): Promise<unknown> {
    switch (command[0]) {
      case 'upgrade-reload-bridge': {
        const report = this.dsh?.report();
        const inbox = await this.worker('inbox').call<ReturnType<Inbox['status']>>('status');
        if (!this.dsh || readMaintenance(this.dir)?.id !== command[1] ||
            report?.ready !== true || report.busy || inbox.active || this.mediaRequests.size) {
          throw new Error('DSH bridge reload requires an idle maintenance window');
        }
        await this.dsh.restartBridge();
        this.needsOffer = true;
        return { restarted: true };
      }
      case 'publish': {
        const [, id, text] = command;
        const event = await this.worker('source').call<SourceEvent>('event', { id, text });
        const receipt = await this.worker('inbox').call('ingest', event);
        this.needsOffer = true;
        return receipt;
      }
      case 'tool':
        return this.worker('source').call('tool', command[1]);
      case 'debug-ask': {
        if (!this.dsh) throw new Error('Debug questions require a bound DSH Web session');
        const request = await this.worker('inbox').call('debug-ask', command.slice(1));
        this.needsOffer = true;
        return request;
      }
      case 'debug-reply':
        return this.worker('inbox').call('debug-reply', command.slice(1));
      case 'qq-recent':
        return this.worker('inbox').call('recent', command[1]);
      case 'qq-history':
        return this.worker('inbox').call('history', command[1]);
      case 'qq-quote':
        return this.worker('inbox').call('quote', command.slice(1));
      case 'inbox-panel':
        return this.worker('inbox').call('panel', command[1]);
      case 'inbox-ack':
        return this.worker('inbox').call('panel-ack', command[1]);
      case 'inbox-ack-scope':
        return this.worker('inbox').call('panel-ack-scope', command[1]);
      case 'qq-image':
      case 'qq-forward':
      case 'qq-voice':
      case 'qq-transcribe': {
        if (!this.onebotConfig) throw new Error('OneBot is not configured');
        const query = command[1];
        const message = await this.worker('inbox').call<BoardMessage>('qq-message', query.sequence);
        return this.worker('source').call(command[0].slice(3), { message, query });
      }
      case 'qq-directories':
        if (!this.onebotConfig) throw new Error('OneBot is not configured');
        return this.worker('source').call('directories');
      case 'qq-reply': {
        const target = await this.worker('inbox').call<QqTarget>('target', command[2]);
        return this.sendQq(command[1], target, command[3]);
      }
      case 'qq-send': {
        const [, operation, kind, peer, body] = command;
        const existing = await this.worker('inbox').call<Outbound | null>('lookup-send', operation);
        const account = existing?.target.account ?? (await this.worker('source').call<ReturnType<OneBot['status']>>('status')).account;
        if (!account) throw new Error('OneBot account not ready');
        return this.sendQq(operation, { account, kind, peer }, body);
      }
      case 'dsh-cancel':
        if (!this.dsh) throw new Error('DSH Web is not configured');
        this.dsh.cancel();
        return { requested: true };
      case 'agent-stop':
        if (this.dsh) throw new Error('This command is for the simulated Agent');
        this.agentEnabled = false;
        await this.workers.get('agent')?.stop();
        return { enabled: false };
      case 'agent-start':
        if (this.dsh) throw new Error('This command is for the simulated Agent');
        this.agentEnabled = true;
        this.retryAt.delete('agent');
        return { enabled: true };
      case 'finish':
        return { batchId: await this.finishBatch() };
    }
  }

  private async pollOneBot(): Promise<void> {
    const source = this.workers.get('source');
    const inbox = this.workers.get('inbox');
    this.sourceStatus = source?.ready ? await source.call<ReturnType<OneBot['status']>>('status') : null;
    if (!source?.ready || !inbox?.ready || !this.sourceStatus?.buffered) return;
    const events = await source.call<SourceEvent[]>('events');
    for (const event of events) await inbox.call('ingest', event);
    if (events.length) {
      this.needsOffer = true;
      await source.call('confirm-events', events.length);
    }
  }

  private async sendQq(operation: string, target: QqTarget, body: string): Promise<Outbound> {
    if (!this.onebotConfig) throw new Error('OneBot is not configured');
    const inbox = this.worker('inbox');
    const intent = await inbox.call<{ fresh: boolean; record: Outbound }>('begin-send', { operation, target, text: body });
    if (!intent.fresh) return intent.record;
    const source = this.workers.get('source');
    let result: SendResult = { status: 'FAILED_BEFORE_SEND' };
    if (source?.ready) {
      try { result = await source.call<SendResult>('send', { target, text: body }); }
      catch { result = { status: 'UNKNOWN' }; }
    }
    return inbox.call('finish-send', { operation, result });
  }

  private async receiveCommands(): Promise<void> {
    const commands = readdirSync(this.channel).filter(name => requestPattern.test(name)).slice(0, this.onebotConfig ? 1 : 16);
    for (const name of commands) {
      if (this.stopping) return;
      const path = join(this.channel, name);
      let raw: string;
      try {
        raw = readFileSync(path, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      rmSync(path, { force: true });
      try {
        const command = validateCommand(JSON.parse(raw));
        if (command[0] === 'qq-image' || command[0] === 'qq-forward' || command[0] === 'qq-voice' || command[0] === 'qq-transcribe') {
          if (this.mediaRequests.size >= 2) throw new Error('QQ media reader is busy. Retry shortly.');
          const operation = this.respond(name, command).catch(error => { this.lastError = describe(error); });
          this.mediaRequests.add(operation);
          void operation.then(() => this.mediaRequests.delete(operation));
        } else {
          await this.respond(name, command);
        }
      } catch (error) {
        this.writeReply(name, { ok: false, error: describe(error) });
      }
    }
  }

  private async respond(name: string, command: Command): Promise<void> {
    let reply: Reply;
    try { reply = { ok: true, value: await this.execute(command) }; }
    catch (error) { reply = { ok: false, error: describe(error) }; }
    this.writeReply(name, reply);
  }

  private writeReply(name: string, reply: Reply): void {
    if (!this.stopping) writeJson(join(this.channel, name.replace(/\.request$/, '.response')), reply);
  }

  private saveStatus(): void {
    const processes = Object.fromEntries(roles.map(role => {
      const worker = this.workers.get(role);
      return [role, role === 'agent' && this.dsh ? this.dsh.status() :
        worker ? { pid: worker.child.pid ?? null, generation: worker.generation, ready: worker.ready } : null];
    }));
    const status = {
      version,
      maintenance: this.maintenance && { id: this.maintenance.id, draining: !!this.inboxStatus?.active ||
        this.dsh?.report()?.busy !== false || this.mediaRequests.size > 0 },
      instance: this.instance,
      state: this.stopping ? 'stopped' : 'running',
      pid: process.pid,
      processes,
      agentEnabled: this.agentEnabled,
      agentRun: this.current,
      inbox: this.inboxStatus,
      onebot: this.sourceStatus,
      lastError: this.lastError,
      lastExit: this.lastExit,
    };
    const serialized = JSON.stringify(status);
    if (serialized === this.lastStatus) return;
    writeJson(join(this.dir, 'status.json'), status);
    this.lastStatus = serialized;
  }
}

export async function supervise(dir: string, entry: string, manual: boolean, dsh?: DshOptions, onebotConfig?: string,
  lowIntervalMs?: number | null): Promise<void> {
  await new Supervisor(dir, entry, manual, dsh, onebotConfig, lowIntervalMs).run();
}
