import { messageEffects } from './qq-management.js';
import type { QqSignal } from './qq-events.js';
import type { ManagementCommand, ProviderMessageEffect, ProviderUpload, RequestDecision } from './qq-management.js';
import { encodeLocalFile, prepareParts, type WireSegment } from './qq-outbound.js';
import { debugSettings, isQqDebug, renderQqDebug, trustedDebug, type DebugSettings } from './qq-debug.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WorkerProcess } from './child.js';
import { requestPattern, validateCommand, type Command, type Reply } from './control.js';
import { DshRuntime, type DshOptions, type DshReport } from './dsh.js';
import { DshOperations } from './dsh-operations.js';
import { PiOperations, PiRuntime, type PiCancelRequestFile, type PiOptions, type PiReport } from './pi.js';
import type { Batch, Inbox, Outbound, SourceEvent } from './inbox.js';
import { defaultLowPriorityMs } from './inbox-schedule.js';
import type { BoardMessage } from './message-board.js';
import { readOneBotAccounts, type OneBot, type OneBotConfig, type QqTarget, type SendResult } from './onebot.js';
import { describeOneBot, patchOneBot } from './onebot-reload.js';
import { lock, privateDirectory, writeJson } from './local.js';
import {
  configFields, defaultInboxSettings, dshLaunchSettings, inboxSettings, readConfig, saveConfig,
  type ConfigRequest, type ConfigScope, type DshLaunchSettings, type InboxSettings, type SavedConfig,
} from './runtime-config.js';
import {
  cancelConfirmTimeoutMs, cancelRecoveryDue, evaluateStall, formatRecoveryHint, isProgressSilencePhase,
  recentBatchLimit, type BatchSummary, type ConditionalCancelRequest, type PendingRecovery,
  type PiProgressSnapshot, type ResponsivenessStatus, type StallMode,
} from './responsiveness.js';
import { readMaintenance, type Maintenance } from './upgrade.js';
import { version } from './version.js';
import { Plugins } from './plugins.js';
import { pluginPublication, type PluginSpec } from './plugin-api.js';
import { qqToolCommand } from './mcp.js';
import { stickerPath, withStickerFile, type Sticker, type StickerFile, type StickerRequest } from './qq-sticker.js';
import type { StickerIntent, StickerWork } from './qq-sticker-queue.js';
import { RuntimeMetrics } from './runtime-metrics.js';
import { observePiTerminal } from './pi-model-recovery.js';
import { ModelHealth, modelKey, modelRecoveryProtocol, sameSelection } from './model-recovery.js';
import type { ModelSelection } from './dsh-model.js';
import { roles, type Role } from './worker.js';

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class Supervisor {
  private readonly instance = randomUUID();
  private readonly channel: string;
  private readonly metrics: RuntimeMetrics;
  private readonly plugins: Plugins;
  private readonly starts = new Map<Role, number>();
  private readonly workers = new Map<Role, WorkerProcess>();
  private readonly retryAt = new Map<Role, number>();
  private readonly failures = new Map<Role, number>();
  private readonly lastExit: Partial<Record<Role, { code: number | null; signal: string | null }>> = {};
  private lastStatus = '';
  private stopping = false;
  private agentEnabled = true;
  private nextUpgradeCheck = 0;
  private needsOffer = true;
  private current: { id: string; generation: string } | null = null;
  private inboxStatus: ReturnType<Inbox['status']> | null = null;
  private lastError: string | null = null;
  private readonly dsh?: DshRuntime;
  private readonly dshOperations?: DshOperations;
  private readonly pi?: PiRuntime;
  private readonly piOperations?: PiOperations;
  private piBatch: Batch | null = null;
  private reviewingPi = false;
  private piUncertainSince: number | null = null;
  private modelHealth?: ModelHealth;
  private modelSwitch?: Promise<void>;
  private dshBatch: Batch | null = null;
  private sourceStatus: ReturnType<OneBot['status']> | null = null;
  private readonly mediaRequests = new Set<Promise<void>>();
  private stickerWork?: Promise<void>;
  private maintenance: Maintenance | null = null;
  private nextContextSync = 0;
  private contextSyncError: string | null = null;
  private readonly configurationWork = new Set<Promise<void>>();
  private readonly configuring = new Set<ConfigScope>();
  private inboxConfig?: SavedConfig<InboxSettings | null>;
  private sourceConfig?: SavedConfig<OneBotConfig[] | null>;
  private sourceStartup: OneBotConfig[] = [];
  private debugConfig?: SavedConfig<DebugSettings | null>;
  private readonly debugReplies = new Map<string, Promise<void>>();

  constructor(private readonly dir: string, private readonly entry: string, private readonly manual: boolean,
    private readonly dshOptions?: DshOptions, private readonly onebotConfig?: string,
    private readonly lowIntervalMs: number | null = defaultLowPriorityMs,
    private readonly piOptions?: PiOptions) {
    if (dshOptions && piOptions) throw new Error('Select either the DSH or Pi host, not both');
    this.channel = join(dir, `control-${this.instance}`);
    this.metrics = new RuntimeMetrics(dir, this.instance);
    this.plugins = new Plugins(dir, this.instance, (plugin, method, value) => this.pluginCall(plugin, method, value));
    if (dshOptions) {
      this.dsh = new DshRuntime(dir, dshOptions, entry);
      this.dshOperations = new DshOperations(dir, this.dsh, id =>
        this.maintenance?.id === id && this.inboxStatus !== null && !this.inboxStatus.active &&
        !this.dshBatch && this.mediaRequests.size === 0);
    }
    if (piOptions) {
      this.pi = new PiRuntime(dir, piOptions, entry);
      this.piOperations = new PiOperations(dir, this.pi, id =>
        this.piOperations?.active() === id && this.maintenance === null && this.inboxStatus !== null &&
        !this.inboxStatus.active && !this.piBatch && this.mediaRequests.size === 0 &&
        this.pi?.report()?.ready === true && this.pi?.report()?.busy === false);
    }
  }

  async run(): Promise<void> {
    privateDirectory(this.dir);
    let release: (() => void) | undefined;
    const stop = () => { this.stopping = true; };
    try {
      release = lock(join(this.dir, 'supervisor.lock'));
    } catch (error) {
      // PiRuntime validates and locks its session in the constructor; release it without touching status.
      await this.pi?.stop();
      throw error;
    }
    try {
      privateDirectory(this.channel);
      this.inboxConfig = readConfig(this.dir, 'inbox');
      this.debugConfig = readConfig(this.dir, 'debug');
      this.sourceConfig = readConfig(this.dir, 'onebot');
      this.sourceStartup = this.onebotConfig ? readOneBotAccounts(this.onebotConfig) : [];
      this.dshOperations?.recoverInterrupted();
      this.piOperations?.recoverInterrupted();
      if (this.pi) this.modelHealth = new ModelHealth(this.dir, this.pi.bindingKey);
      else if (this.dshOptions) this.modelHealth = new ModelHealth(this.dir, this.dshOptions.sessionId);
      const launch = readConfig<DshLaunchSettings | null>(this.dir, 'dsh')?.settings;
      if (launch) this.dsh?.setLaunchSettings(launch);
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
      this.metrics.initialize();
      try { this.plugins.initialize(); }
      catch (error) { this.lastError = describe(error); }
      let pluginsStarted = false;
      this.saveStatus();
      while (!this.stopping) {
        try {
          this.maintenance = readMaintenance(this.dir);
          if (!this.maintenance) this.dsh?.clearDrain();
          this.startWorkers();
          if (!pluginsStarted && this.workers.get('inbox')?.ready) {
            pluginsStarted = true;
            void this.plugins.restore().catch(error => { this.lastError = describe(error); });
          }
          await this.receiveCommands();
          if (!this.stopping) await this.pollOneBot();
          if (!this.stopping && this.workers.get('inbox')?.ready) {
            this.dsh?.tick(!this.maintenance);
            this.pi?.tick(!this.maintenance && !this.piOperations?.active());
          }
          if (!this.stopping && this.dsh && this.modelHealth) {
            const events = this.dsh.modelEvents();
            this.modelHealth.absorb(events.map(event => event.value));
            for (const event of events) event.accept();
          }
          if (!this.stopping && (this.dsh || this.pi) && !this.maintenance && Date.now() >= this.nextUpgradeCheck) {
            this.nextUpgradeCheck = Date.now() + 1000;
            await this.collectUpgradeResults().catch(error => { this.lastError = describe(error); });
          }
          if (!this.stopping) await (this.pi ? this.dispatchPi(this.pi) : this.dsh ? this.dispatchDsh(this.dsh) : this.dispatch());
          if (!this.stopping && (this.dsh || this.pi)) await this.syncMemoryContext();
          const inbox = this.workers.get('inbox');
          this.inboxStatus = inbox?.ready ? await inbox.call<ReturnType<Inbox['status']>>('status') : null;
          if (!this.stopping) this.monitorPiStall();
          if ((this.inboxStatus?.nextStickerAt ?? Infinity) <= Date.now()) this.dispatchSticker();
          const lowDue = this.inboxStatus?.nextLowAt;
          if (this.inboxStatus?.immediateReady || (typeof lowDue === 'number' && lowDue <= Date.now() &&
              (!this.dsh && !this.pi || this.agentBusy() === false))) this.needsOffer = true;
        } catch (error) {
          this.lastError = describe(error);
        }
        this.sampleMetrics();
        this.saveStatus();
        await delay(this.lastError ? 150 : 60);
      }
    } finally {
      this.stopping = true;
      try {
        await this.dshOperations?.shutdown();
        await this.piOperations?.shutdown();
        await this.metrics.drain();
        await this.plugins.shutdown();
        await Promise.allSettled([...this.debugReplies.values(), this.stickerWork]);
        const stops = await Promise.allSettled([this.dsh?.stop(), this.pi?.stop(), ...[...this.workers.values()].map(worker => worker.stop())]);
        await Promise.allSettled([...this.configurationWork, this.modelSwitch]);
        if (stops.some(stop => stop.status === 'rejected')) throw new Error('Could not stop all workers');
        this.saveStatus();
      } finally {
        process.off('SIGTERM', stop);
        process.off('SIGINT', stop);
        rmSync(this.channel, { recursive: true, force: true });
        release?.();
      }
    }
  }

  private startWorkers(): void {
    for (const role of roles) {
      if (role === 'agent' && (this.dsh || this.pi || !this.agentEnabled)) continue;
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
      }, role === 'inbox' ? (this.pi ? this.pi.bindingKey : this.dshOptions?.sessionId) :
        role === 'source' ? this.onebotConfig : undefined,
      role === 'inbox' ? this.effectiveLowInterval : undefined,
      role === 'inbox' && this.pi ? { host: 'pi' as const, nativeId: this.pi.info.id, path: this.pi.info.path } : undefined);
      this.workers.set(role, worker);
      this.starts.set(role, (this.starts.get(role) ?? 0) + 1);
    }
  }

  private worker(role: Role): WorkerProcess {
    const child = this.workers.get(role);
    if (!child?.ready) throw new Error(`${role} is not ready`);
    return child;
  }

  private async collectUpgradeResults(): Promise<void> {
    const pending = join(this.dir, 'upgrade', 'pending');
    let files: string[];
    try { files = readdirSync(pending); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const file of files) {
      if (!/^[a-f0-9-]{36}\.json$/.test(file)) continue;
      const path = join(pending, file);
      const { id, phase, state } = JSON.parse(readFileSync(path, 'utf8'));
      await this.ingest({ source: 'botmosire-upgrade', id, wake: true,
        text: `Host operation ${phase} ${id} finished with state ${state}. Check harness_upgrade status with this operation ID.` });
      rmSync(path, { force: true });
    }
  }

  private async syncMemoryContext(): Promise<void> {
    const inbox = this.workers.get('inbox');
    if (!inbox?.ready || Date.now() < this.nextContextSync) return;
    this.nextContextSync = Date.now() + 1000;
    try {
      const pending = this.dsh?.pendingMemoryContext() ?? this.pi?.pendingMemoryContext();
      if (!pending) return;
      await inbox.call('memory-context-append', pending.batch);
      pending.collected();
      this.contextSyncError = null;
    } catch (error) {
      this.contextSyncError = describe(error);
    }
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
    await this.acceptBatch(inbox, batch);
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
    await this.finishRecordedBatch(inbox, batch.id, 'completed');
    return batch.id;
  }

  private async dispatchDsh(dsh: DshRuntime): Promise<void> {
    const inbox = this.workers.get('inbox');
    const report = dsh.report();
    if (this.current?.generation !== report?.generation) this.current = null;
    if (!inbox?.ready || !report?.ready) return;
    const incident = this.modelHealth?.incident;
    const currentModel = report.model?.next;
    if (this.modelHealth && report.modelRecovery?.protocol === modelRecoveryProtocol && currentModel) {
      if (!this.modelHealth.preferred) this.modelHealth.select(currentModel, currentModel);
      else if (!sameSelection(this.modelHealth.current, currentModel)) this.modelHealth.applied(currentModel);
    }
    const paused = dsh.deliveryStatus(report).state !== 'active' || !!incident && incident.phase !== 'recovered';
    if (!this.dshBatch && (this.maintenance || paused) && this.inboxStatus?.active) {
      this.dshBatch = await inbox.call<Batch | null>('active');
    }
    if (!this.dshBatch && !this.maintenance && !paused && this.needsOffer) {
      this.dshBatch = await inbox.call<Batch | null>('offer', !report.busy);
      this.needsOffer = this.dshBatch !== null;
    }
    const batch = this.dshBatch;
    if (batch) dsh.offer(batch, report);
    if (incident && incident.phase !== 'recovered' &&
        await this.recoverDshModel(dsh, report, inbox, batch)) return;
    if (!batch) return;
    const evidence = report.batch;
    if (!evidence || evidence.id !== batch.id || (evidence.recovery ?? 0) !== (batch.recovery ?? 0)) return;
    if (evidence.phase === 'uncertain') {
      if (!batch.recovery || report.busy) return;
      await inbox.call('model-review', { id: batch.id, turn: incident?.turn, reason: 'unconfirmed-recovery' });
    } else if (evidence.phase !== 'expired') {
      if (!this.current || this.current.generation !== report.generation) {
        await this.acceptBatch(inbox, batch);
        this.current = { id: batch.id, generation: report.generation };
      }
      if (evidence.phase === 'accepted') return;
      await this.finishRecordedBatch(inbox, batch.id, evidence.outcome ?? 'unknown');
    } else {
      await inbox.call('skip-expired-debug', batch.id);
    }
    dsh.clearOffer();
    this.dshBatch = null;
    this.current = null;
    this.needsOffer = true;
  }

  private async recoverDshModel(dsh: DshRuntime, report: DshReport, inbox: WorkerProcess, batch: Batch | null): Promise<boolean> {
    const health = this.modelHealth!;
    const incident = health.incident!;
    // During a staged bridge upgrade, the old bridge retains its existing delivery behavior.
    if (report.modelRecovery?.protocol !== modelRecoveryProtocol) return true;
    if (this.maintenance || this.modelSwitch) return true;
    const evidence = report.batch;
    const ownedBatch = batch && incident.batchId === batch.id && batch.recoveryOwner !== incident.id;
    const finished = ownedBatch && evidence?.id === batch.id && evidence.turn === incident.turn &&
      evidence.phase === 'finished' && (evidence.recovery ?? 0) === (batch.recovery ?? 0);
    if (ownedBatch && finished && !batch.acceptedAt) {
      await this.acceptBatch(inbox, batch);
      this.dshBatch = await inbox.call<Batch | null>('active');
    }
    if (report.busy) return true;
    // An interrupted generation might leave no terminal event. Preserve its batch for review.
    const uncertain = ownedBatch && evidence?.id === batch.id && evidence.phase === 'uncertain';
    if (ownedBatch && !finished && !uncertain) return true;
    if (ownedBatch && (uncertain || !evidence?.safeToRetry)) {
      await inbox.call('model-review', { id: batch.id, turn: incident.turn, endSeq: evidence?.endSeq,
        reason: incident.failure.kind, tools: evidence?.tools });
      dsh.clearOffer();
      this.dshBatch = null;
      this.current = null;
      this.needsOffer = true;
    }
    if (incident.phase === 'paused' && !incident.resumeRequested) return true;
    if (dsh.deliveryStatus(report).state !== 'active') return true;
    const current = report.model?.next;
    const selected = current && (incident.resumeRequested || (incident.candidateConfirmed && incident.candidate && sameSelection(current, incident.candidate)));
    if (selected) {
      if (this.dshBatch?.id === incident.batchId && this.dshBatch && !this.dshBatch.recovery) {
        if (!await inbox.call<boolean>('prepare-model-recovery', { id: this.dshBatch.id, incident: incident.id })) return true;
        this.dshBatch = await inbox.call<Batch | null>('active');
      }
      incident.phase = 'recovered';
      delete incident.resumeRequested;
      health.applied(current);
      if (this.dshBatch) dsh.offer(this.dshBatch, report);
      this.needsOffer = true;
      return true;
    }
    if (incident.candidateConfirmed) {
      if (report.time > (incident.candidateConfirmedAt ?? report.time) + 1000) {
        incident.phase = 'paused';
        incident.controlError = 'selection-changed';
        health.save();
      }
      return true;
    }
    const candidate = incident.candidate ?? health.candidate(report.modelRecovery.revision);
    if (!candidate || !current) {
      incident.phase = 'paused';
      health.save();
      return true;
    }
    const key = modelKey(candidate);
    if (!incident.tried.includes(key)) incident.tried.push(key);
    incident.candidate = candidate;
    incident.phase = 'switching';
    incident.controlAttempts = (incident.controlAttempts ?? 0) + 1;
    health.save();
    this.modelSwitch = dsh.modelCommand({ action: 'fallback', selection: candidate, expected: current, input: incident.input })
      .then(value => {
        const result = value as { saved?: boolean };
        if (!result.saved) {
          incident.controlError = 'unconfirmed';
          return;
        }
        if (health.incident !== incident) return;
        incident.candidateConfirmed = true;
        incident.candidateConfirmedAt = Date.now();
        delete incident.controlError;
      })
      .catch(() => { incident.controlError = 'unavailable'; })
      .finally(() => {
        if (health.incident !== incident) return;
        if (!incident.candidateConfirmed && (incident.controlAttempts ?? 0) >= 2) {
          incident.phase = 'stopping';
          delete incident.candidate;
          delete incident.controlAttempts;
        }
        health.save();
      }).catch(error => { this.lastError = describe(error); }).finally(() => { this.modelSwitch = undefined; });
    return true;
  }

  private hostKind(): 'mock' | 'dsh' | 'pi' {
    return this.pi ? 'pi' : this.dsh ? 'dsh' : 'mock';
  }

  private agentReport(): DshReport | PiReport | null {
    return this.pi?.report() ?? this.dsh?.report() ?? null;
  }

  private agentBusy(): boolean {
    return this.agentReport()?.busy !== false;
  }

  private piOutcome(value: unknown): string {
    const text = typeof value === 'string' ? value : 'unknown';
    return /^[a-z][a-z0-9-]{0,39}$/.test(text) ? text : 'unknown';
  }

  private pausePi(pi: PiRuntime, batch: Batch, reason: 'INJECTION_UNKNOWN' | 'TERMINAL_UNKNOWN' | 'BRANCH_CHANGED' | 'SESSION_CHANGED', evidence: Record<string, unknown>): void {
    if (pi.readPause()) return;
    pi.pause({ batchId: batch.id, recovery: batch.recovery ?? 0, reason,
      generation: pi.report()?.generation ?? null, evidence });
  }

  private finishPiBatch(pi: PiRuntime, batch: Batch): void {
    pi.clearOffer();
    pi.clearBatchFiles(batch);
    this.piBatch = null;
    this.current = null;
    this.piUncertainSince = null;
    this.needsOffer = true;
  }

  private async recoverPiModel(pi: PiRuntime, inbox: WorkerProcess, batch: Batch | null,
    terminal?: Record<string, unknown>): Promise<boolean> {
    const health = this.modelHealth!;
    if (batch && terminal) observePiTerminal(health, batch, terminal);
    const incident = health.incident;
    if (!incident || incident.phase === 'recovered') return false;
    const report = pi.report();
    const current = report?.model?.next;
    if (this.maintenance || this.modelSwitch || !current || !report?.ready || !report.idle || !report.modelRecovery) return true;
    if (batch && terminal && (terminal.safeToRetry !== true || batch.recovery || batch.debug ||
        !Array.isArray(terminal.tools) || terminal.tools.length)) {
      await inbox.call('model-review', { id: batch.id, turn: incident.turn, reason: incident.failure.kind,
        tools: terminal.tools });
      this.finishPiBatch(pi, batch);
      return true;
    }
    if (incident.phase === 'paused' && !incident.resumeRequested) return true;
    if (incident.resumeRequested || (incident.candidate && sameSelection(current, incident.candidate))) {
      if (batch && batch.id === incident.batchId && !batch.recovery) {
        if (!await inbox.call<boolean>('prepare-model-recovery', { id: batch.id, incident: incident.id })) return true;
        pi.clearBatchFiles(batch);
        pi.clearOffer();
        this.piBatch = await inbox.call<Batch | null>('active');
      }
      incident.phase = 'recovered';
      delete incident.resumeRequested;
      health.applied(current);
      this.needsOffer = true;
      return true;
    }
    if (incident.candidateConfirmed) {
      incident.phase = 'paused';
      incident.controlError = 'selection-changed';
      health.save();
      return true;
    }
    const candidate = health.policy.enabled && !health.policy.pinned && (incident.candidate ?? health.candidate('pi'));
    if (!candidate || !sameSelection(current, incident.failed)) {
      incident.phase = 'paused';
      health.save();
      return true;
    }
    incident.phase = 'switching';
    incident.candidate = candidate;
    if (!incident.tried.includes(modelKey(candidate))) incident.tried.push(modelKey(candidate));
    health.save();
    this.modelSwitch = pi.modelCommand({ action: 'fallback', selection: candidate, expected: current })
      .then(value => {
        if (!sameSelection((value as { next?: ModelSelection }).next, candidate)) throw new Error('Unconfirmed Pi model');
        incident.candidateConfirmed = true;
      }).catch(() => {
        incident.controlError = 'unavailable';
        delete incident.candidate;
      }).finally(() => { this.modelSwitch = undefined; health.save(); })
      .catch(error => { this.lastError = describe(error); });
    return true;
  }

  private async dispatchPi(pi: PiRuntime): Promise<void> {
    const inbox = this.workers.get('inbox');
    if (!inbox?.ready) return;
    const report = pi.report();
    let batch = this.piBatch ?? await inbox.call<Batch | null>('active');
    if (!this.piBatch && batch) this.piBatch = batch;
    const pause = pi.readPause();
    if (pause) {
      // A crash after Inbox committed the review may leave only its pause file behind.
      const last = this.inboxStatus?.lastFinished;
      if (!batch && !this.reviewingPi && last?.id === pause.batchId && last.outcome === 'reviewed') {
        pi.clearPause();
        this.needsOffer = true;
      }
      return;
    }
    const health = this.modelHealth!;
    const current = report?.model?.next;
    if (report?.ready && current && !this.modelSwitch) {
      if (!health.preferred) health.select(current, current);
      else if (!sameSelection(health.current, current)) health.applied(current);
      if (report.idle && report.model?.pending && !this.maintenance && !this.piOperations?.active()) {
        this.modelSwitch = pi.modelCommand({ action: 'activate', expected: current })
          .then(value => {
            const next = (value as { next: ModelSelection }).next;
            health.select(next, next);
          }).catch(error => { this.lastError = describe(error); }).finally(() => { this.modelSwitch = undefined; });
        return;
      }
    }
    if (this.modelSwitch) return;
    // Pair the committed recovery round with its original incident across restarts.
    if ((!batch || (batch.recovery && batch.recoveryOwner === health.incident?.id)) &&
        await this.recoverPiModel(pi, inbox, batch)) return;
    if (batch) {
      const evidence = pi.evidence(batch);
      if (evidence.present && !evidence.onBranch) {
        this.pausePi(pi, batch, 'BRANCH_CHANGED', {
          customEntryId: evidence.customEntry?.entry.id ?? null, leafId: evidence.leafId ?? null,
          pauseGeneration: report?.generation ?? null,
        });
        return;
      }
      if (evidence.customEntry) {
        const intent = pi.readIntent(batch);
        const intentGeneration = typeof intent?.generation === 'string' ? intent.generation : null;
        const persisted = pi.readTerminalEvidence(batch);
        if (!batch.acceptedAt) {
          await this.acceptBatch(inbox, batch);
          this.piUncertainSince = null;
        }
        if (!this.current) this.current = { id: batch.id, generation: report?.generation ?? 'pi' };
        if (persisted) {
          if (await this.recoverPiModel(pi, inbox, batch, persisted)) return;
          await this.finishRecordedBatch(inbox, batch.id, this.piOutcome(persisted.outcome), {
            progress: pi.report()?.progress ?? null,
            tools: Array.isArray(persisted.tools) ? persisted.tools : [],
            recovery: batch.recovery ?? 0,
          });
          this.finishPiBatch(pi, batch);
          return;
        }
        if (evidence.terminal) {
          const data = evidence.terminal.entry.data && typeof evidence.terminal.entry.data === 'object' &&
            !Array.isArray(evidence.terminal.entry.data) ? evidence.terminal.entry.data as Record<string, unknown> : {};
          const outcome = this.piOutcome(data.outcome);
          pi.writeTerminalEvidence(batch, {
            outcome, aborted: data.aborted === true,
            customEntryId: evidence.customEntry.entry.id ?? null,
            terminalEntryId: evidence.terminal.entry.id ?? null,
            attempts: data.attempts, settledAt: data.settledAt, safeToRetry: data.safeToRetry === true,
            terminalLine: evidence.terminal.line,
            branchLeafId: evidence.leafId ?? null,
            turns: typeof data.turns === 'number' ? data.turns : null,
            tools: Array.isArray(data.tools) ? data.tools.slice(-256) : [],
            generation: typeof data.generation === 'string' ? data.generation : null,
            hostGeneration: typeof data.hostGeneration === 'string' ? data.hostGeneration : null,
            recordedAt: Date.now(),
          });
          if (await this.recoverPiModel(pi, inbox, batch, data)) return;
          await this.finishRecordedBatch(inbox, batch.id, outcome, {
            progress: pi.report()?.progress ?? null,
            tools: Array.isArray(data.tools) ? data.tools : [],
            recovery: batch.recovery ?? 0,
          });
          this.finishPiBatch(pi, batch);
          return;
        }
        if (!report?.ready) {
          if (report?.generation && intentGeneration && report.generation !== intentGeneration) {
            this.pausePi(pi, batch, 'TERMINAL_UNKNOWN', {
              customEntryId: evidence.customEntry.entry.id ?? null, leafId: evidence.leafId ?? null,
              intentGeneration, pauseGeneration: report.generation, reason: 'host-generation-changed',
            });
            return;
          }
          this.piUncertainSince ??= Date.now();
          if (Date.now() - this.piUncertainSince >= 2000) {
            this.pausePi(pi, batch, 'TERMINAL_UNKNOWN', {
              customEntryId: evidence.customEntry.entry.id ?? null, leafId: evidence.leafId ?? null,
              intentGeneration, pauseGeneration: report?.generation ?? null, reason: 'host-unavailable',
            });
          }
          return;
        }
        if (intentGeneration && report.generation !== intentGeneration) {
          this.pausePi(pi, batch, 'TERMINAL_UNKNOWN', {
            customEntryId: evidence.customEntry.entry.id ?? null, leafId: evidence.leafId ?? null,
            intentGeneration, pauseGeneration: report.generation, reason: 'host-generation-changed',
          });
          return;
        }
        if (!report.busy) {
          this.pausePi(pi, batch, 'TERMINAL_UNKNOWN', {
            customEntryId: evidence.customEntry.entry.id ?? null, leafId: evidence.leafId ?? null,
            intentGeneration, pauseGeneration: report.generation,
            extensionGeneration: report.extensionGeneration ?? null, reason: 'settled-without-terminal-evidence',
          });
          return;
        }
        this.piUncertainSince = null;
        return;
      }
      if (evidence.present) {
        this.pausePi(pi, batch, 'BRANCH_CHANGED', {
          customEntryId: null, leafId: evidence.leafId ?? null, reason: 'entry-outside-active-branch',
        });
        return;
      }
      const intent = pi.readIntent(batch);
      const marker = pi.readInjectingMarker(batch);
      if (!marker && batch.debug && batch.debug.expiresAt <= Date.now()) {
        await inbox.call('skip-expired-debug', batch.id);
        this.finishPiBatch(pi, batch);
        return;
      }
      if (marker) {
        const markerAt = typeof marker.at === 'number' ? marker.at : 0;
        const markerGeneration = typeof marker.hostGeneration === 'string' ? marker.hostGeneration : null;
        const age = Date.now() - markerAt;
        const generationChanged = !!report?.ready && !!markerGeneration && report.generation !== markerGeneration;
        if (age >= 2000 || generationChanged) {
          this.pausePi(pi, batch, 'INJECTION_UNKNOWN', {
            intentGeneration: intent?.generation ?? null, markerGeneration, markerAt: markerAt || null,
            pauseGeneration: report?.generation ?? null, ageMs: age,
          });
        }
        return;
      }
      if (!report?.ready || report.busy) return;
      if (this.piOperations?.active() || this.maintenance) return;
      if (pi.deliveryStatus(report).state !== 'active') return;
      // Round one inherits acceptance. Only its committed recovery owner authorizes a new injection.
      if (batch.acceptedAt && !(batch.recovery === 1 && batch.recoveryOwner &&
          batch.recoveryOwner === health.incident?.id && health.incident.phase === 'recovered')) {
        this.pausePi(pi, batch, 'TERMINAL_UNKNOWN', { reason: 'accepted-entry-missing' });
        return;
      }
      if (intent?.generation !== report.generation) {
        pi.writeIntent(batch, { leafId: report.leafId ?? null, sessionLeaf: report.leafId ?? null });
      }
      pi.offer(batch);
      this.piUncertainSince = null;
      return;
    }
    if (!this.needsOffer || this.maintenance || this.piOperations?.active()) return;
    if (!report?.ready || report.busy || !report.toolsReady) return;
    if (pi.deliveryStatus(report).state !== 'active') return;
    const offered = await inbox.call<Batch | null>('offer', true);
    if (!offered) {
      this.needsOffer = false;
      return;
    }
    this.piBatch = offered;
    pi.writeIntent(offered, { leafId: report.leafId ?? null, sessionLeaf: report.leafId ?? null });
    pi.offer(offered);
  }

  private async acceptBatch(inbox: WorkerProcess, batch: Batch) {
    const queued = await inbox.call<number | null>('accept', batch.id);
    this.metrics.record(batch.low ? 'lowQueue' : 'queue', queued);
  }

  private async finishRecordedBatch(inbox: WorkerProcess, id: string, outcome: string,
    details?: { progress?: PiProgressSnapshot | null; tools?: unknown[]; recovery?: number }) {
    const elapsed = await inbox.call<number | null>('finish', { id, outcome });
    this.metrics.record('turn', elapsed);
    try {
      const stats = await inbox.call<{
        kind: 'qq' | 'debug' | 'system'; priority: 'immediate' | 'low'; acceptedAt: number | null;
        finishedAt: number | null; queuedMs: number | null; outcome: string | null;
      }>('batch-stats', id);
      const operations = Array.isArray(details?.tools) ? details!.tools.flatMap(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
        const operation = (item as { operation?: unknown }).operation;
        return typeof operation === 'string' ? [operation] : [];
      }) : [];
      const firstSendAt = operations.length ?
        await inbox.call<number | null>('first-send', operations) : null;
      const progress = details?.progress && details.progress.batchId === id ? details.progress : null;
      const summary: BatchSummary = {
        id, kind: stats.kind, priority: stats.priority, acceptedAt: stats.acceptedAt,
        finishedAt: stats.finishedAt ?? Date.now(), queuedMs: stats.queuedMs, turnMs: elapsed,
        maxSilenceMs: progress?.maxSilenceMs ?? null, tools: progress?.tools ?? [],
        outcome: /^[a-z][a-z0-9-]{0,39}$/.test(outcome) ? outcome : 'unknown',
        firstSendMs: firstSendAt !== null && stats.acceptedAt !== null ?
          Math.max(0, firstSendAt - stats.acceptedAt) : null,
        ...(details?.recovery ? { recovery: details.recovery } : {}),
      };
      this.metrics.recordBatch(summary);
    } catch (error) {
      this.lastError = describe(error);
    }
  }

  private piProgressForBatch(pi: PiRuntime, batch: Batch | null,
    now = Date.now()): ResponsivenessStatus['agent'] {
    const report = pi.report(now);
    if (!report || !report.ready) {
      return { status: 'unknown', reason: report?.progressStatus === 'stale' ? 'stale-bridge' : 'bridge-disconnected' };
    }
    if (report.progressStatus !== 'available' || !report.progress) {
      return { status: 'unknown', reason: report.progressStatus === 'unsupported' ? 'unsupported-bridge' :
        report.progressStatus ?? 'no-progress-events' };
    }
    const progress = report.progress;
    if (!batch || progress.batchId !== batch.id || progress.recovery !== (batch.recovery ?? 0)) {
      return { status: 'unknown', reason: batch ? 'batch-mismatch' : 'no-active-batch' };
    }
    const silenceMs = isProgressSilencePhase(progress.phase) ? Math.max(0, now - progress.lastProgressAt) : 0;
    return {
      status: 'available', batchId: progress.batchId, recovery: progress.recovery, phase: progress.phase,
      progressSeq: progress.progressSeq, startedAt: progress.startedAt, lastProgressAt: progress.lastProgressAt,
      firstDeltaAt: progress.firstDeltaAt, lastDeltaAt: progress.lastDeltaAt,
      lastToolStartedAt: progress.lastToolStartedAt, lastToolEndedAt: progress.lastToolEndedAt, retryAt: progress.retryAt,
      activeTools: progress.activeTools, toolNames: progress.activeToolNames, tools: progress.tools,
      silenceMs, maxSilenceMs: progress.maxSilenceMs, progressAgeMs: report.heartbeatAgeMs ?? null,
      endedAt: progress.endedAt,
    };
  }

  private monitorPiStall(now = Date.now()): void {
    const pi = this.pi;
    const batch = this.piBatch;
    if (!pi || !batch) return;
    let marker: PiCancelRequestFile | undefined;
    try { marker = pi.readCancelRequest(batch); }
    catch (error) { this.lastError = describe(error); return; }
    if (marker) {
      if (marker.state === 'REQUESTED') {
        const result = pi.readCancelResult(marker.requestId);
        if (result) {
          pi.clearCancelResult(marker.requestId);
          if (result.accepted) {
            marker.state = 'ACCEPTED';
            marker.acceptedAt = result.at;
            delete marker.rejectedAt;
            delete marker.reason;
          } else {
            marker.state = 'REJECTED';
            marker.rejectedAt = result.at;
            marker.reason = result.reason ?? 'rejected';
          }
          pi.writeCancelRequest(batch, marker);
        } else if (now - marker.requestedAt >= cancelConfirmTimeoutMs) {
          marker.state = 'PENDING_RECOVERY';
          marker.reason = 'cancel-result-missing';
          pi.writeCancelRequest(batch, marker);
          this.pausePi(pi, batch, 'TERMINAL_UNKNOWN', {
            reason: 'cancel-result-missing', cancelRequestId: marker.requestId,
            requestedAt: marker.requestedAt, progressSeq: marker.progressSeq,
          });
          return;
        }
      }
      if (marker.state === 'ACCEPTED' && cancelRecoveryDue(marker.acceptedAt, now)) {
        marker.state = 'PENDING_RECOVERY';
        marker.reason = 'cancel-terminal-missing';
        pi.writeCancelRequest(batch, marker);
        this.pausePi(pi, batch, 'TERMINAL_UNKNOWN', {
          reason: 'cancel-terminal-missing', cancelRequestId: marker.requestId,
          requestedAt: marker.requestedAt, acceptedAt: marker.acceptedAt ?? null,
          progressSeq: marker.progressSeq,
        });
      }
      return;
    }
    if (this.maintenance || this.piOperations?.active() || this.reviewingPi) return;
    const policy = this.effectiveInboxSettings();
    if (policy.stallMode !== 'cancel') return;
    const agent = this.piProgressForBatch(pi, batch, now);
    if (agent.status !== 'available') return;
    const report = pi.report(now);
    if (!report?.ready || report.busy !== true || !report.generation ||
        !report.extensionGeneration || !report.connectionId) return;
    if (pi.deliveryStatus(report).state !== 'active') return;
    if (report.capabilities?.progress !== 1 || report.capabilities?.cancel !== 'conditional') return;
    const progress = report.progress;
    if (!progress || progress.batchId !== batch.id || progress.recovery !== (batch.recovery ?? 0)) return;
    const evaluation = evaluateStall({
      now, mode: policy.stallMode, waitSeconds: policy.stallWaitSeconds, silenceSeconds: policy.stallSilenceSeconds,
      immediateReadyCount: this.inboxStatus?.immediateReadyCount ?? 0,
      oldestReadyAgeMs: this.inboxStatus?.oldestReadyAgeMs ?? null,
      progressKnown: true, phase: progress.phase, activeTools: progress.activeTools,
      silenceMs: agent.silenceMs ?? null, requested: false,
    });
    if (!evaluation.eligible) return;
    const request: ConditionalCancelRequest = {
      id: randomUUID(), hostGeneration: report.generation,
      extensionGeneration: report.extensionGeneration, connectionId: report.connectionId,
      batchId: batch.id, recovery: batch.recovery ?? 0, progressSeq: progress.progressSeq,
    };
    const file: PiCancelRequestFile = {
      protocol: 1, host: 'pi', batchId: batch.id, recovery: batch.recovery ?? 0,
      requestId: request.id, hostGeneration: request.hostGeneration,
      extensionGeneration: request.extensionGeneration, connectionId: request.connectionId,
      progressSeq: request.progressSeq, state: 'REQUESTED', requestedAt: now,
    };
    try {
      pi.writeCancelRequest(batch, file);
      pi.conditionalCancel(request);
    } catch (error) {
      file.state = 'REJECTED';
      file.rejectedAt = Date.now();
      file.reason = 'send-failed';
      try { pi.writeCancelRequest(batch, file); } catch { /* Best effort. */ }
      this.lastError = describe(error);
    }
  }

  private responsivenessStatus(now = Date.now()): ResponsivenessStatus {
    const policy = this.effectiveInboxSettings();
    const inbox = this.inboxStatus;
    const active = inbox?.active as null | {
      id: string; acceptedAt: string | null; count: number; priority?: string; kind?: 'qq' | 'debug' | 'system';
      oldestReceivedAt?: number | null; oldestReadyAt?: number | null; queuedMs?: number | null; waitingMs?: number | null;
    };
    let activeBatch: ResponsivenessStatus['activeBatch'] = null;
    if (active) {
      const acceptedMs = typeof active.acceptedAt === 'string' ? Date.parse(active.acceptedAt) : NaN;
      activeBatch = {
        id: active.id, recovery: this.piBatch?.id === active.id ? this.piBatch.recovery ?? 0 : 0,
        kind: active.kind ?? (active.priority === 'low' ? 'qq' : 'system'),
        priority: active.priority === 'low' ? 'low' : 'immediate',
        acceptedAt: active.acceptedAt, queuedMs: active.queuedMs ?? null,
        waitingMs: active.waitingMs ?? null, oldestReceivedAt: active.oldestReceivedAt ?? null,
        oldestReadyAt: active.oldestReadyAt ?? null,
        elapsedMs: Number.isFinite(acceptedMs) ? Math.max(0, now - acceptedMs) : null,
      };
    }
    const agent: ResponsivenessStatus['agent'] = this.pi ?
      this.piProgressForBatch(this.pi, this.piBatch, now) : { status: 'unknown', reason: 'host-not-supported' };
    let marker: PiCancelRequestFile | undefined;
    if (this.pi && this.piBatch) {
      try { marker = this.pi.readCancelRequest(this.piBatch); }
      catch (error) { this.lastError = describe(error); }
    }
    let pause;
    if (this.pi) {
      try { pause = this.pi.readPause(); }
      catch (error) { this.lastError = describe(error); }
    }
    const evaluation = evaluateStall({
      now, mode: policy.stallMode, waitSeconds: policy.stallWaitSeconds, silenceSeconds: policy.stallSilenceSeconds,
      immediateReadyCount: inbox?.immediateReadyCount ?? 0, oldestReadyAgeMs: inbox?.oldestReadyAgeMs ?? null,
      progressKnown: agent.status === 'available', phase: agent.phase ?? null,
      activeTools: agent.activeTools ?? 0, silenceMs: agent.silenceMs ?? null, requested: !!marker,
    });
    let recovery: ResponsivenessStatus['recovery'] = null;
    const pauseReason = pause && pause.evidence && typeof (pause.evidence as { reason?: unknown }).reason === 'string' ?
      String((pause.evidence as { reason?: unknown }).reason) : undefined;
    if (pause && (marker?.state === 'PENDING_RECOVERY' || marker?.state === 'ACCEPTED' ||
        marker?.state === 'REQUESTED' || (pauseReason && pauseReason.includes('cancel')))) {
      recovery = {
        pending: true, batchId: pause.batchId, recovery: pause.recovery,
        requestedAt: marker?.requestedAt ?? pause.at, acceptedAt: marker?.acceptedAt ?? null,
        reason: pauseReason ?? pause.reason,
        hint: formatRecoveryHint(pause.batchId, pause.recovery, pause.generation),
      };
    }
    let level: ResponsivenessStatus['alert']['level'] = 'none';
    let reason: string | undefined;
    let since: number | null | undefined;
    if (recovery) {
      level = 'pending-recovery'; reason = recovery.reason; since = recovery.acceptedAt ?? recovery.requestedAt;
    } else if (marker?.state === 'REJECTED') {
      level = 'cancel-rejected'; reason = marker.reason; since = marker.rejectedAt ?? marker.requestedAt;
    } else if (marker && (marker.state === 'REQUESTED' || marker.state === 'ACCEPTED' || marker.state === 'PENDING_RECOVERY')) {
      level = 'cancel-requested'; reason = marker.state === 'ACCEPTED' ? 'awaiting-terminal' : 'requested';
      since = marker.acceptedAt ?? marker.requestedAt;
    } else if (evaluation.alert) {
      level = 'warn'; reason = evaluation.reason;
    }
    return {
      policy: { mode: policy.stallMode as StallMode, waitSeconds: policy.stallWaitSeconds, silenceSeconds: policy.stallSilenceSeconds },
      inbox: {
        immediateReady: (inbox?.immediateReadyCount ?? 0) > 0,
        immediateReadyCount: inbox?.immediateReadyCount ?? 0,
        oldestReadyAt: inbox?.oldestReadyAt ?? null, oldestReadyAgeMs: inbox?.oldestReadyAgeMs ?? null,
        lowQueued: inbox?.lowQueued ?? 0, queued: inbox?.queued ?? 0,
      },
      activeBatch, agent,
      alert: {
        level, ...(reason ? { reason } : {}), waitExceeded: evaluation.waitExceeded,
        silenceExceeded: evaluation.silenceExceeded, mode: policy.stallMode as StallMode,
        requested: !!marker, ...(since !== undefined ? { since } : {}),
      },
      recovery,
      recentBatches: this.metrics.recentBatches(recentBatchLimit),
    };
  }

  private piDeliveryStatus() {
    const pi = this.pi!;
    const base = pi.deliveryStatus();
    const incident = this.modelHealth?.incident;
    if (base.state === 'active' && incident && incident.phase !== 'recovered') {
      return { ...base, state: 'paused' as const, reason: 'model-recovery', incident };
    }
    let marker: PiCancelRequestFile | undefined;
    let pause;
    try {
      marker = this.piBatch ? pi.readCancelRequest(this.piBatch) : undefined;
      pause = pi.readPause();
    } catch { /* Status reports the base pause state. */ }
    const pauseReason = pause && pause.evidence && typeof (pause.evidence as { reason?: unknown }).reason === 'string' ?
      String((pause.evidence as { reason?: unknown }).reason) : undefined;
    const pending = marker && (marker.state === 'ACCEPTED' || marker.state === 'PENDING_RECOVERY' || marker.state === 'REQUESTED') &&
      (pause || marker.state === 'PENDING_RECOVERY' ||
        (marker.state === 'ACCEPTED' && cancelRecoveryDue(marker.acceptedAt, Date.now())) ||
        (marker.state === 'REQUESTED' && Date.now() - marker.requestedAt >= cancelConfirmTimeoutMs));
    if (!pending && !(pause && pauseReason && pauseReason.includes('cancel'))) return base;
    const batchId = pause?.batchId ?? marker?.batchId ?? this.piBatch?.id;
    const recoveryRound = pause?.recovery ?? marker?.recovery ?? this.piBatch?.recovery ?? 0;
    if (!batchId) return base;
    const reason = pauseReason ?? marker?.reason ?? (marker?.state === 'ACCEPTED' ? 'awaiting-terminal' : 'cancel-requested');
    return {
      ...base,
      pendingRecovery: {
        batchId, recovery: recoveryRound,
        requestedAt: marker?.requestedAt ?? pause?.at ?? Date.now(),
        acceptedAt: marker?.acceptedAt ?? null, reason,
        hint: formatRecoveryHint(batchId, recoveryRound, pause?.generation ?? marker?.hostGeneration),
      },
    };
  }

  private async ingest(event: SourceEvent, inbox = this.worker('inbox')) {
    const started = performance.now();
    const receipt = await inbox.call<{ sequence: number; duplicate: boolean }>('ingest', event);
    if (!receipt.duplicate) this.metrics.record('ingest', performance.now() - started);
    this.needsOffer = true;
    return receipt;
  }

  private async execute(command: Command): Promise<unknown> {
    switch (command[0]) {
      case 'plugins': return this.plugins.control(command[1]);
      case 'plugin-call': return this.plugins.call(command[1], command[2]);
      case 'runtime-config': return this.configure(command[1]);
      case 'model-recovery': {
        const health = this.modelHealth;
        if (!health) throw new Error('No managed Agent host is configured');
        const request = command[1];
        if (request.action === 'policy') {
          if (this.pi && (request.patch.retries !== undefined || request.patch.retryMs !== undefined)) {
            throw new Error('Configure native Pi retry limits in Pi settings.json');
          }
          health.updatePolicy(request.patch);
        }
        if (request.action === 'resume' && this.pi) {
          const report = this.pi.report();
          if (!report?.ready || !report.idle || !report.model?.next || !report.modelRecovery || this.maintenance ||
              this.modelSwitch || this.pi.deliveryStatus().state !== 'active') throw new Error('Pi is not ready to resume');
          health.resume(report.model.next, 'pi');
          this.needsOffer = true;
        } else if (request.action === 'resume') {
          const report = this.dsh?.report();
          if (!report?.ready || !report.model?.next || !report.modelRecovery || this.maintenance ||
              this.dsh?.deliveryStatus(report).state !== 'active') throw new Error('The DSH session is not ready to resume');
          health.resume(report.model.next, report.modelRecovery.revision);
          this.needsOffer = true;
        }
        return health.status();
      }
      case 'dsh-model': {
        if (this.pi) {
          const request = command[1];
          if (request.action === 'set' || request.action === 'restore') {
            if (this.piOperations?.active()) throw new Error('A Pi restart is in progress');
          }
          if (this.modelSwitch || this.maintenance) throw new Error('A model switch or maintenance is in progress');
          const result = await this.pi.modelCommand(request as unknown as Record<string, unknown>);
          const receipt = result as { saved?: boolean; desired?: ModelSelection; next?: ModelSelection };
          if (receipt.saved && receipt.desired) this.modelHealth?.select(receipt.desired, receipt.next);
          return result;
        }
        if (!this.dsh) throw new Error('DSH Web is not configured');
        if (readMaintenance(this.dir)) throw new Error('Another maintenance operation is in progress');
        if (this.modelSwitch) throw new Error('A model recovery switch is applying. Retry shortly.');
        const request = command[1];
        const result = await this.dsh.modelCommand(request);
        if (request.action === 'set' || request.action === 'restore') {
          const receipt = result as { desired?: ModelSelection; next?: ModelSelection; saved?: boolean };
          if (receipt.saved && (receipt.desired ?? receipt.next)) {
            this.modelHealth?.select((receipt.desired ?? receipt.next)!, receipt.next);
            if (this.modelHealth?.incident?.phase === 'switching' || this.modelHealth?.incident?.phase === 'stopping') {
              this.modelHealth.incident.resumeRequested = true;
              this.modelHealth.save();
            }
          }
        }
        return result;
      }
      case 'memory': return this.worker('inbox').call('memory', command.slice(1));
      case 'upgrade-host': {
        const [, operation, phase] = command;
        if (!this.dsh || readMaintenance(this.dir)?.id !== operation) throw new Error('Missing host maintenance window');
        if (phase === 'drain') this.dsh.requestDrain(operation);
        if (phase === 'stop') {
          const report = this.dsh.report();
          if (this.dshBatch || this.inboxStatus?.active || this.mediaRequests.size || report?.busy) {
            throw new Error('Cannot stop an active DSH host');
          }
          await this.dsh.stop();
        }
        if (phase === 'start') {
          if (this.dsh.pid) throw new Error('Previous DSH process is still running');
          await this.dsh.restart();
        }
        return { phase };
      }
      case 'upgrade-reload-bridge': {
        const report = this.dsh?.report();
        const inbox = await this.worker('inbox').call<ReturnType<Inbox['status']>>('status');
        if (this.pi) {
          if (readMaintenance(this.dir)?.id !== command[1] || this.pi.report()?.idle !== true || inbox.active ||
              this.piOperations?.active() || this.mediaRequests.size) throw new Error('Pi reload requires an idle maintenance window');
          await this.pi.reloadSelection();
          this.needsOffer = true;
          return { restarted: true };
        }
        if (!this.dsh || readMaintenance(this.dir)?.id !== command[1] ||
            report?.ready !== true || report.busy || inbox.active || this.mediaRequests.size) {
          throw new Error('DSH bridge reload requires an idle maintenance window');
        }
        await this.dsh.restart();
        this.needsOffer = true;
        return { restarted: true };
      }
      case 'dsh-operation': {
        if (this.pi) {
          const request = command[1];
          if (request.preset !== undefined) {
            throw new Error('DSH presets are unavailable with the Pi host');
          }
          if (!this.piOperations) throw new Error('Pi host is not ready');
          return this.piOperations.enqueue(request.requestId);
        }
        if (!this.dshOperations) throw new Error('DSH Web is not configured');
        const receipt = this.dshOperations.enqueue(command[1]);
        this.maintenance = readMaintenance(this.dir);
        return receipt;
      }
      case 'dsh-preset-list': {
        if (this.pi) throw new Error('DSH presets are unavailable with the Pi host');
        const report = this.dsh?.report();
        if (!report?.presets) throw new Error('DSH preset inventory is not ready');
        return { sessionId: report.sessionId, nativePreset: report.nativePreset, preset: report.preset, presets: report.presets };
      }
      case 'publish': {
        const [, id, text] = command;
        const event = await this.worker('source').call<SourceEvent>('event', { id, text });
        return this.ingest(event);
      }
      case 'tool':
        return this.worker('source').call('tool', command[1]);
      case 'debug-ask': {
        if (!this.dsh && !this.pi) throw new Error('Debug questions require a bound Agent session');
        const request = await this.worker('inbox').call('debug-ask', command.slice(1));
        this.needsOffer = true;
        return request;
      }
      case 'debug-history':
        return this.worker('inbox').call('debug-history', command[1]);
      case 'debug-reply':
        return this.worker('inbox').call('debug-reply', command.slice(1));
      case 'qq-recent':
        return this.worker('inbox').call('recent', command.slice(1));
      case 'qq-signals':
      case 'qq-search':
      case 'qq-mentions':
        return this.worker('inbox').call(command[0].slice(3), command[1]);
      case 'qq-message-get':
        return this.worker('inbox').call('qq-message-get', command.slice(1));
      case 'qq-history':
        return this.worker('inbox').call('history', command[1]);
      case 'qq-quote':
        return this.worker('inbox').call('quote', command.slice(1));
      case 'inbox-delivery':
        if (this.pi) {
          if (command[1] === 'status') return this.piDeliveryStatus();
          if (this.reviewingPi) throw new Error('A Pi review is already in progress');
          const pause = this.pi.validateReview(command[2]);
          this.reviewingPi = true;
          try {
            const inbox = this.worker('inbox');
            const active = await inbox.call<Batch | null>('active');
            if (!active || active.id !== pause.batchId || (active.recovery ?? 0) !== pause.recovery) {
              throw new Error('Inbox batch changed during Pi review');
            }
            if (!active.acceptedAt) await this.acceptBatch(inbox, active);
            await this.finishRecordedBatch(inbox, active.id, 'reviewed', {
              progress: this.pi.report()?.progress ?? null, tools: [], recovery: active.recovery ?? 0,
            });
            this.finishPiBatch(this.pi, active);
            this.pi.clearPause();
            return { state: 'active', host: 'pi', resumedBatch: active.id,
              pause: { reason: pause.reason, generation: pause.generation, recovery: pause.recovery } };
          } finally { this.reviewingPi = false; }
        }
        if (!this.dsh) return { state: 'active', recoveryAvailable: false };
        if (command[1] === 'status') return this.deliveryStatus();
        this.needsOffer = true;
        return this.dsh.resumeDelivery();
      case 'inbox-panel':
        return this.worker('inbox').call('panel', command[1]);
      case 'inbox-ack':
        return this.worker('inbox').call('panel-ack', command[1]);
      case 'inbox-ack-scope':
        return this.worker('inbox').call('panel-ack-scope', command[1]);
      case 'qq-sticker-send': return this.sendSticker(command[1]);
      case 'qq-sticker-save': case 'qq-sticker-search': case 'qq-sticker-manage': case 'qq-sticker-view': {
        const query = command[1];
        const target = await this.stickerTarget(query);
        const inbox = this.worker('inbox');
        if (command[0] === 'qq-sticker-save') {
          const path = query.path ?? (await this.execute(validateCommand(['qq-image', { ...query, split: 'never' }])) as { path: string }).path;
          return withStickerFile(this.dir, path, (file, temporary) => inbox.call('sticker-save', { target, query, file, temporary }));
        }
        if (command[0] === 'qq-sticker-view') {
          const item = await inbox.call<Sticker>('sticker-get', [target, query.stickerId]);
          return { path: stickerPath(this.dir, item), width: item.width, height: item.height, parts: 0, partPaths: [] };
        }
        return inbox.call(command[0].slice(3), [target, query]);
      }
      case 'qq-file':
      case 'qq-provider-transcribe':
      case 'qq-image':
      case 'qq-forward':
      case 'qq-voice':
      case 'qq-transcribe': {
        if (!this.sourceEnabled) throw new Error('OneBot is not configured');
        const query = command[1];
        if ('group' in query) return this.worker('source').call('group-file', query);
        const message = await this.worker('inbox').call<BoardMessage>('qq-message', query.sequence);
        return this.worker('source').call(command[0].slice(3), { message, query });
      }
      case 'qq-capabilities':
      case 'qq-source-status':
        if (!this.sourceEnabled) throw new Error('OneBot is not configured');
        return this.worker('source').call(command[0] === 'qq-capabilities' ? 'capabilities' : 'status');
      case 'qq-operation-status':
        return this.worker('inbox').call('operation-status', command[1]);
      case 'qq-recall': {
        const [, operation, sequence] = command;
        const message = await this.worker('inbox').call<BoardMessage>('qq-message', sequence);
        if (message.direction !== 'outbound') throw new Error('Recall expects a confirmed outgoing message');
        const { account, kind, peer, messageId } = message.qq;
        return this.sendQq(operation, { account, kind, peer }, '', undefined, { recall: { sequence, messageId } });
      }
      case 'qq-request-decide': {
        const { operation, sequence, approve, reason } = command[1];
        const request = await this.worker('inbox').call<QqSignal>('request', sequence);
        const { account, flag, group, user, subType, type } = request;
        if (!flag || (type !== 'friend' && type !== 'group') || !user ||
            (type === 'group' && (!group || (subType !== 'add' && subType !== 'invite')))) {
          throw new Error('QQ request does not carry a usable approval reference');
        }
        const target: QqTarget = { account, kind: type === 'group' ? 'group' : 'private', peer: group ?? user };
        if (type === 'friend' && reason !== undefined) throw new Error('OneBot friend decisions do not accept a rejection reason');
        const action = type === 'group' ? 'set_group_add_request' : 'set_friend_add_request';
        const params: RequestDecision['params'] = type === 'group' ?
          { flag, approve, sub_type: subType!, reason: reason ?? '' } : { flag, approve };
        return this.sendQq(operation, target, '[' + action + ']', [
          { type: 'operation', data: { action, sequence, approve, reason } },
        ], { management: { action, params } });
      }
      case 'qq-message-action': {
        const { operation, sequence, action, emoji } = command[1];
        const { qq } = await this.worker('inbox').call<BoardMessage>('qq-message', sequence);
        const { account, kind, peer, messageId } = qq;
        if ((action === 'feature' || action === 'unfeature') && kind !== 'group') {
          throw new Error('Featuring messages requires a group');
        }
        const effect = messageEffects[action];
        const params: ProviderMessageEffect['params'] = { message_id: messageId };
        if (emoji !== undefined) params.emoji_id = emoji;
        return this.sendQq(operation, { account, kind, peer }, '[' + effect + ']',
          [{ type: 'operation', data: { effect, sequence, emoji } }], { management: { action: effect, params } });
      }
      case 'qq-upload-file': {
        const { operation, account, kind, peer, path, name, folder } = command[1];
        const target = await this.selectTarget(operation, kind, peer, account);
        const file = await encodeLocalFile(path);
        const action = kind === 'group' ? 'upload_group_file' : 'upload_private_file';
        const params = { [kind === 'group' ? 'group_id' : 'user_id']: peer, name, ...(folder ? { folder_id: folder } : {}) };
        const parts = [{ type: 'file', data: { ...params, sha256: file.sha256, size: file.size } }];
        return this.sendQq(operation, target, '[file upload]', parts,
          { management: { action, params: { ...params, file: file.payload } } });
      }
      case 'qq-manage': {
        const request = command[1];
        const { operation, account, action, params } = request;
        const kind = typeof params.group_id === 'string' ? 'group' : 'private';
        const peer = String(params.group_id ?? params.user_id ?? account ?? '');
        const target = await this.selectTarget(operation, kind, peer, account);
        if (!target.peer) target.peer = target.account;
        if (action === 'set_qq_avatar') {
          const file = await encodeLocalFile(String(params.file));
          return this.sendQq(operation, target, '[set_qq_avatar]', [
            { type: 'operation', data: { action, sha256: file.sha256, size: file.size } },
          ], { management: { ...request, params: { file: file.payload } } });
        }
        return this.sendQq(operation, target, '[' + action + ']', [{ type: 'operation', data: { action, params } }],
          { management: request });
      }
      case 'qq-send-forward': {
        const { operation, account, kind, peer, sequences, merged } = command[1];
        const target = await this.selectTarget(operation, kind, peer, account);
        const ids: string[] = [];
        for (const sequence of sequences) {
          const { qq } = await this.worker('inbox').call<BoardMessage>('qq-message', sequence);
          if (qq.account !== target.account || qq.recalled) throw new Error('Forward expects available messages from the selected account');
          ids.push(qq.messageId);
        }
        return this.sendQq(operation, target, '[forward]', [{ type: 'forward', data: { sequences, merged } }],
          { forward: { ids, merged } });
      }
      case 'qq-message': {
        const { operation, sequence, account, kind, peer, parts } = command[1];
        const target = sequence !== undefined ? await this.worker('inbox').call<QqTarget>('target', sequence) :
          await this.selectTarget(operation, kind!, peer!, account);
        if (target.kind !== 'group' && parts.some(part => part.type === 'at')) throw new Error('Native mentions require a group');
        const prepared = await prepareParts(parts, async reference => {
          const { qq } = await this.worker('inbox').call<BoardMessage>('qq-message', reference);
          if (qq.account !== target.account || qq.kind !== target.kind || qq.peer !== target.peer) {
            throw new Error('Quote must belong to the selected account and conversation');
          }
          return qq.messageId;
        });
        const text = parts.filter(p => p.type === 'text').map(p => p.value).join(' ');
        const chat = text && parts.every(p => ['text','at','reply'].includes(p.type)) ? { text, sticker: command[1].sticker } : undefined;
        return this.sendQq(operation, target, prepared.text, prepared.history, { wire: prepared.wire, sequence, sticker: { chat } });
      }
      case 'qq-read': {
        if (!this.sourceEnabled) throw new Error('OneBot is not configured');
        const { events, ...page } = await this.worker('source')
          .call<{ events?: SourceEvent[] } & Record<string, unknown>>('query', command[1]);
        const inbox = this.worker('inbox');
        const stored = events ? await inbox.call('import-history', events) : undefined;
        if (command[1].tool === 'qq_remote_history' && command[1].view === 'compact') {
          const { messages, ...metadata } = page;
          const text = await inbox.call('remote-preview', { messages, stored });
          return { ...metadata, text, stored };
        }
        return stored ? { ...page, stored } : page;
      }
      case 'qq-directories':
        if (!this.sourceEnabled) throw new Error('OneBot is not configured');
        return this.worker('source').call('directories');
      case 'qq-reply': {
        const target = await this.worker('inbox').call<QqTarget>('target', command[2]);
        return this.sendQq(command[1], target, command[3], undefined, { sequence: command[2], sticker: { chat: { text: command[3] } } });
      }
      case 'qq-send': {
        const [, operation, kind, peer, body] = command;
        return this.sendQq(operation, await this.selectTarget(operation, kind, peer), body, undefined, { sticker: { chat: { text: body } } });
      }
      case 'dsh-cancel':
        if (this.pi) return this.pi.cancel();
        if (!this.dsh) throw new Error('No managed Agent host is configured');
        this.dsh.cancel();
        return { requested: true };
      case 'agent-stop':
        if (this.dsh || this.pi) throw new Error('This command is for the simulated Agent');
        this.agentEnabled = false;
        await this.workers.get('agent')?.stop();
        return { enabled: false };
      case 'agent-start':
        if (this.dsh || this.pi) throw new Error('This command is for the simulated Agent');
        this.agentEnabled = true;
        this.retryAt.delete('agent');
        return { enabled: true };
      case 'finish':
        return { batchId: await this.finishBatch() };
    }
  }

  private effectiveInboxSettings(): InboxSettings {
    const saved = this.inboxConfig?.settings;
    const baselineLow = this.lowIntervalMs === null ? null : Math.round(this.lowIntervalMs / 1000);
    return {
      lowPriorityIntervalSeconds: saved?.lowPriorityIntervalSeconds !== undefined ?
        saved.lowPriorityIntervalSeconds : baselineLow,
      stallMode: saved?.stallMode ?? defaultInboxSettings.stallMode,
      stallWaitSeconds: saved?.stallWaitSeconds ?? defaultInboxSettings.stallWaitSeconds,
      stallSilenceSeconds: saved?.stallSilenceSeconds ?? defaultInboxSettings.stallSilenceSeconds,
    };
  }

  private get effectiveLowInterval(): number | null {
    const seconds = this.effectiveInboxSettings().lowPriorityIntervalSeconds;
    return seconds === null ? null : seconds * 1000;
  }

  private get effectiveSources(): OneBotConfig[] { return this.sourceConfig?.settings ?? this.sourceStartup; }
  private get sourceEnabled(): boolean { return this.effectiveSources.length > 0; }

  private async configure(request: ConfigRequest): Promise<unknown> {
    const { action, scope, patch, expectedRevision } = request;
    if (action === 'describe') return { scope, fields: configFields[scope] };
    if (scope === 'stickers') return this.worker('inbox').call('sticker-config', request);
    if (scope === 'debug') {
      const revision = this.debugConfig?.revision ?? 'startup';
      if (action !== 'get') {
        if (expectedRevision !== undefined && expectedRevision !== revision) throw new Error('Configuration revision changed; read the scope again');
        const next = { revision: randomUUID(), settings: patch ? debugSettings(patch) : null };
        saveConfig(this.dir, scope, next);
        this.debugConfig = next;
      }
      return { scope, revision: this.debugConfig?.revision ?? revision,
        settings: this.debugConfig?.settings ?? { trustedUsers: [] }, applying: false };
    }
    if (scope === 'dsh') return this.configureDsh(request);
    const inbox = scope === 'inbox';
    const current = inbox ? this.inboxConfig : this.sourceConfig;
    const revision = current?.revision ?? 'startup';
    const snapshot = (applying: boolean) => inbox ? {
      scope, revision: this.inboxConfig?.revision ?? 'startup',
      settings: this.effectiveInboxSettings(), applying,
    } : {
      scope, revision: this.sourceConfig?.revision ?? 'startup', settings: describeOneBot(this.effectiveSources), applying,
    };
    if (action === 'get') return snapshot(this.configuring.has(scope));
    if (expectedRevision !== undefined && expectedRevision !== revision) throw new Error('Configuration revision changed; read the scope again');
    if (this.configuring.has(scope)) throw new Error('Configuration is already being applied for this scope');
    if (readMaintenance(this.dir)) throw new Error('Another maintenance operation is in progress');
    this.configuring.add(scope);
    const nextRevision = randomUUID();
    try {
      if (inbox) {
        const worker = this.worker('inbox');
        const next = { revision: nextRevision,
          settings: patch ? inboxSettings(patch, this.effectiveInboxSettings()) : null };
        saveConfig(this.dir, scope, next);
        this.inboxConfig = next;
        const confirmed = await this.applyPersisted(worker, 'low-priority-interval', this.effectiveLowInterval);
        this.needsOffer = true;
        return snapshot(!confirmed);
      }
      const worker = this.worker('source');
      const next = { revision: nextRevision, settings: patch ? patchOneBot(this.effectiveSources, patch) : null };
      try {
        await worker.call('prepare-onebot-settings', next.settings ?? this.sourceStartup);
        if (this.stopping || readMaintenance(this.dir)) throw new Error('Maintenance started before OneBot configuration could be committed');
        saveConfig(this.dir, scope, next);
        this.sourceConfig = next;
      } catch (error) {
        await worker.call('discard-onebot-settings').catch(() => undefined);
        throw error;
      }
      const confirmed = await this.applyPersisted(worker, 'commit-onebot-settings');
      return snapshot(!confirmed);
    } finally {
      this.configuring.delete(scope);
    }
  }

  private configureDsh({ action, expectedRevision, patch }: ConfigRequest): unknown {
    if (this.pi) throw new Error('DSH launch configuration is unavailable with the Pi host');
    if (!this.dsh || !this.dshOperations || !this.dshOptions) throw new Error('DSH Web is not configured');
    const { home, profile, port } = this.dshOptions;
    const startup = { home, profile, port };
    const saved = readConfig<DshLaunchSettings | null>(this.dir, 'dsh');
    const revision = saved?.revision ?? 'startup';
    const current = saved?.settings ?? startup;
    if (action === 'get') {
      const operationId = this.dshOperations.activeLaunch();
      return { scope: 'dsh', revision, settings: current, applying: !!operationId, operationId };
    }
    if (expectedRevision !== undefined && expectedRevision !== revision) throw new Error('Configuration revision changed; read the scope again');
    const settings = patch ? dshLaunchSettings({ ...current, ...patch }) : null;
    const receipt = this.dshOperations.launchChange({ revision: randomUUID(), settings }, settings ?? startup);
    this.maintenance = readMaintenance(this.dir);
    return receipt;
  }

  private async applyPersisted(worker: WorkerProcess, action: string, payload?: unknown): Promise<boolean> {
    try {
      await worker.call(action, payload);
      return true;
    } catch {
      // A replacement worker loads the committed settings at startup.
      await worker.stop();
      return false;
    }
  }

  private async pollOneBot(): Promise<void> {
    const source = this.workers.get('source');
    const inbox = this.workers.get('inbox');
    this.sourceStatus = source?.ready ? await source.call<ReturnType<OneBot['status']>>('status') : null;
    if (!source?.ready || !inbox?.ready || !this.sourceStatus?.buffered) return;
    const events = await source.call<SourceEvent[]>('events');
    let accepted = 0;
    for (const event of events) {
      if (event.qq && isQqDebug(event.qq)) {
        if (!this.scheduleDebug(event.qq)) break;
        accepted++;
        continue;
      }
      const receipt = await this.ingest(event, inbox);
      accepted++;
      if (!receipt.duplicate && event.direction !== 'outbound') {
        const signal = event.signal && { ...event.signal, flag: undefined };
        this.plugins.emit({ ...event, signal, sequence: receipt.sequence });
      }
    }
    if (accepted) await source.call('confirm-events', accepted);
  }

  private scheduleDebug(message: NonNullable<SourceEvent['qq']>): boolean {
    const { account, peer, sender, messageId } = message;
    if (!trustedDebug(this.debugConfig?.settings, account, sender)) return true;
    const operation = 'debug:' + createHash('sha256').update(JSON.stringify([account, peer, messageId])).digest('hex');
    if (this.debugReplies.has(operation)) return true;
    if (this.debugReplies.size >= 8) return false;
    const reply = this.replyDebug(operation, { account, kind: 'private', peer })
      .catch(error => { this.lastError = describe(error); })
      .finally(() => { this.debugReplies.delete(operation); });
    this.debugReplies.set(operation, reply);
    return true;
  }

  private async replyDebug(operation: string, target: QqTarget) {
    if (await this.worker('inbox').call('lookup-send', operation)) return;
    if (!trustedDebug(this.debugConfig?.settings, target.account, target.peer)) return;
    const source = this.sourceStatus as (ReturnType<OneBot['status']> & { accounts?: ReturnType<OneBot['status']>[] }) | null;
    const selected = source?.accounts?.find(account => account.account === target.account) ?? source;
    const text = renderQqDebug({ version, uptimeSeconds: process.uptime(), dsh: this.dsh?.status(),
      pi: this.pi?.status(),
      sourceReady: selected?.ready === true, queued: this.inboxStatus?.queued,
      paused: (this.pi ? this.piDeliveryStatus().state === 'paused' : this.dsh?.deliveryStatus().state === 'paused') ||
        this.modelHealth?.incident?.phase === 'paused',
      modelIncident: this.modelHealth?.incident, metrics: this.metrics.current(),
      responsiveness: this.responsivenessStatus() });
    await this.sendQq(operation, target, text, undefined, { debug: true });
  }

  private async pluginCall(plugin: PluginSpec, method: string, value: unknown): Promise<unknown> {
    switch (method) {
      case 'inbox.publish': {
        const { id, text, channel, delivery } = pluginPublication(value);
        const source = 'plugin:' + plugin.id + (channel ? ':' + channel : '');
        return this.ingest({ source, id, text, wake: delivery === 'wake', priority: delivery === 'digest' ? 'low' : undefined });
      }
      case 'inbox.status': return this.worker('inbox').call('status');
      case 'inbox.panel': return this.execute(validateCommand(['inbox-panel', value]));
      case 'inbox.ack': return this.execute(validateCommand(['inbox-ack', value]));
      case 'onebot.call': {
        const { name, args } = value as { name: string; args: unknown };
        if (typeof name !== 'string') throw new Error('Expected QQ tool name');
        return this.execute(qqToolCommand(name, args));
      }
      default: throw new Error('Unknown plugin API method');
    }
  }

  private async sendSticker(query: StickerRequest) {
    const target = await this.stickerTarget(query);
    const inbox = this.worker('inbox');
    const { operation, path, tag, id, sequence } = query;
    const direct = 'direct:' + createHash('sha256').update(JSON.stringify({ path, id, tag })).digest('hex');
    const existing = await inbox.call<Outbound | null>('sticker-previous', [operation, target, direct]);
    if (existing) return existing;
    if (path) return withStickerFile(this.dir, path, (file, _temp, bytes) =>
      this.sendStickerBytes(operation!, target, file, 'base64://' + bytes.toString('base64'), { direct }, sequence));
    const item = await inbox.call<Sticker>(id ? 'sticker-get' : 'sticker-select', [target, id ?? tag]);
    return this.sendSavedSticker(operation!, target, item, { id: item.id, direct }, sequence);
  }

  private sendStickerBytes(operation: string, target: QqTarget, file: StickerFile, payload: string, sticker: StickerIntent, sequence?: number) {
    const wire = [{ type: 'image', data: { subType: 1, file: payload } }];
    const history = [{ type: 'image', data: { subType: 1, sha256: file.sha256, size: file.size } }];
    return this.sendQq(operation, target, '[表情包]', history, { wire, sequence, sticker });
  }

  private async sendSavedSticker(operation: string, target: QqTarget, item: Sticker, intent: StickerIntent, sequence?: number) {
    const file = await encodeLocalFile(stickerPath(this.dir, item)).catch(() => { throw new Error('Sticker file unavailable'); });
    if (file.sha256 !== item.sha256) throw new Error('Sticker file changed');
    return this.sendStickerBytes(operation, target, item, file.payload, intent, sequence);
  }

  private dispatchSticker() {
    if (this.stopping || this.maintenance || this.piOperations?.active() || this.stickerWork || this.mediaRequests.size >= 2) return;
    const run = this.processSticker().catch(error => { this.lastError = describe(error); });
    this.stickerWork = run;
    this.mediaRequests.add(run);
    void run.then(() => { this.mediaRequests.delete(run); this.stickerWork = undefined; });
  }

  private async processSticker() {
    const inbox = this.worker('inbox');
    const task = await inbox.call<StickerWork | undefined>('sticker-next');
    if (!task || this.stopping || this.maintenance) return;
    const { operation, parent, target, item } = task;
    const config = this.effectiveSources.find(c => c.account === target.account || !c.account);
    if (!config || config.readOnly || (config.peers && !config.peers.includes(`${target.kind}:${target.peer}`))) {
      await inbox.call('sticker-skip', [operation, 'ACCOUNT_OR_PEER_DISABLED']);
      return;
    }
    if (!this.workers.get('source')?.ready) return;
    try { await this.sendSavedSticker(operation, target, item, { parent, id: item.id }); }
    catch {
      // Conditional update: a registered child is never retried or reported as skipped.
      await inbox.call('sticker-skip', [operation, 'STICKER_UNAVAILABLE']);
    }
  }

  private async stickerTarget(query: StickerRequest): Promise<QqTarget> {
    if (query.sequence !== undefined) return this.worker('inbox').call('target', query.sequence);
    if (query.account) return { account: query.account, kind: query.kind!, peer: query.peer! };
    return this.selectTarget(query.operation ?? '', query.kind!, query.peer!);
  }

  private async selectTarget(operation: string, kind: QqTarget['kind'], peer: string, requested?: string): Promise<QqTarget> {
    const existing = await this.worker('inbox').call<Outbound | null>('lookup-send', operation);
    const account = requested ?? existing?.target.account ??
      (await this.worker('source').call<ReturnType<OneBot['status']>>('status')).account;
    if (!account) throw new Error('Select an account or wait for the OneBot login');
    return { account, kind, peer };
  }

  private async sendQq(operation: string, target: QqTarget, body: string, parts?: WireSegment[], dispatch?: {
    sequence?: number;
    wire?: WireSegment[];
    sticker?: StickerIntent;
    debug?: boolean;
    recall?: { sequence: number; messageId: string };
    forward?: { ids: string[]; merged: boolean };
    management?: ManagementCommand | RequestDecision | ProviderUpload | ProviderMessageEffect;
  }): Promise<Outbound> {
    const { wire, recall, forward, management } = dispatch ?? {};
    if (!this.sourceEnabled) throw new Error('OneBot is not configured');
    const inbox = this.worker('inbox');
    const source = this.workers.get('source');
    if (source?.ready) {
      const state = await source.call<ReturnType<OneBot['status']> & { accounts?: ReturnType<OneBot['status']>[] }>('status');
      const accounts = state.accounts ?? [state];
      if (accounts.every(item => item.account !== target.account && item.expectedAccount !== target.account)) {
        const existing = await inbox.call<Outbound | null>('lookup-send', operation);
        if (!existing || existing.target.account !== target.account) throw new Error('Requested OneBot account is unavailable');
      }
    }
    const intent = await inbox.call<{ fresh: boolean; record: Outbound }>('begin-send', { operation, target, text: body, parts, recallOf: recall?.sequence, sequence: dispatch?.sequence, sticker: dispatch?.sticker });
    if (!intent.fresh) return intent.record;
    let result: SendResult = {
      status: 'FAILED_BEFORE_SEND', diagnostic: { stage: 'before-send', code: 'ONEBOT_SOURCE_NOT_READY' },
    };
    if (source?.ready) {
      const started = performance.now();
      try {
        result = recall ? await source.call<SendResult>('recall', { target, id: recall.messageId }) :
          management ? await source.call<SendResult>('manage', { target, request: management }) :
          forward ? await source.call<SendResult>('send-forward', { target, ...forward }) :
            await source.call<SendResult>('send', { target, text: body, parts: wire, debug: dispatch?.debug });
      }
      catch { result = { status: 'UNKNOWN', diagnostic: { stage: 'runtime', code: 'ONEBOT_SOURCE_RESULT_UNAVAILABLE' } }; }
      this.metrics.record('onebotWrite', performance.now() - started);
    }
    return inbox.call('finish-send', { operation, result, chat: dispatch?.sticker?.chat });
  }

  private async receiveCommands(): Promise<void> {
    const commands = readdirSync(this.channel).filter(name => requestPattern.test(name)).slice(0, this.sourceEnabled ? 1 : 16);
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
        if (command[0] === 'runtime-config' || command[0] === 'dsh-model' || command[0] === 'plugins' || command[0] === 'plugin-call') {
          if (this.configurationWork.size >= 8) throw new Error('Configuration control is busy');
          const operation = this.respond(name, command).catch(error => { this.lastError = describe(error); });
          this.configurationWork.add(operation);
          void operation.then(() => this.configurationWork.delete(operation));
        } else if (command[0].startsWith('qq-sticker-') || command[0] === 'qq-read' || command[0] === 'qq-request-decide' || command[0] === 'qq-upload-file' || command[0] === 'qq-message-action' || command[0] === 'qq-manage' || command[0] === 'qq-send-forward' || command[0] === 'qq-file' || command[0] === 'qq-provider-transcribe' || command[0] === 'qq-image' || command[0] === 'qq-forward' || command[0] === 'qq-voice' || command[0] === 'qq-transcribe') {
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

  private sampleMetrics(): void {
    const roots: Record<string, number | null> = { supervisor: process.pid };
    const restarts: Record<string, number> = {};
    for (const role of roles) {
      roots[role] = this.workers.get(role)?.child.pid ?? null;
      restarts[role] = Math.max(0, (this.starts.get(role) ?? 0) - 1);
    }
    if (this.dsh) {
      roots.agent = this.dsh.pid;
      restarts.agent = Math.max(0, this.dsh.starts - 1);
    }
    if (this.pi) {
      roots.agent = this.pi.metricsPid;
      restarts.agent = Math.max(0, this.pi.startsCount - 1);
    }
    this.metrics.tick(roots, restarts, this.inboxStatus?.queued);
  }

  private deliveryStatus() {
    if (this.pi) return this.piDeliveryStatus();
    const native = this.dsh?.deliveryStatus();
    const incident = this.modelHealth?.incident;
    if (native?.state === 'active' && incident?.phase === 'paused') {
      return { state: 'paused', reason: 'MODEL_RECOVERY', modelRecovery: incident };
    }
    return native && { ...native, modelRecovery: incident ?? null };
  }

  private saveStatus(): void {
    const processes = Object.fromEntries(roles.map(role => {
      const worker = this.workers.get(role);
      return [role, role === 'agent' && this.pi ? this.pi.status() :
        role === 'agent' && this.dsh ? this.dsh.status() :
        worker ? { pid: worker.child.pid ?? null, generation: worker.generation, ready: worker.ready } : null];
    }));
    const status = {
      version,
      host: this.hostKind(),
      maintenance: this.maintenance && { id: this.maintenance.id, draining: !!this.inboxStatus?.active ||
        this.agentBusy() || !!this.piOperations?.active() || this.mediaRequests.size > 0 },
      instance: this.instance,
      state: this.stopping ? 'stopped' : 'running',
      pid: process.pid,
      processes,
      metrics: this.metrics.current(),
      plugins: this.plugins.status(),
      agentEnabled: this.agentEnabled,
      agentRun: this.current,
      inbox: this.inboxStatus,
      inboxDelivery: this.deliveryStatus(),
      responsiveness: this.responsivenessStatus(),
      modelRecovery: this.modelHealth?.status(),
      onebot: this.sourceStatus,
      onebotConfigured: this.sourceEnabled,
      lastError: this.lastError,
      contextSyncError: this.contextSyncError,
      lastExit: this.lastExit,
    };
    const serialized = JSON.stringify(status);
    if (serialized === this.lastStatus) return;
    writeJson(join(this.dir, 'status.json'), status);
    this.lastStatus = serialized;
  }
}

export async function supervise(dir: string, entry: string, manual: boolean, dsh?: DshOptions, onebotConfig?: string,
  lowIntervalMs?: number | null, pi?: PiOptions): Promise<void> {
  await new Supervisor(dir, entry, manual, dsh, onebotConfig, lowIntervalMs, pi).run();
}
