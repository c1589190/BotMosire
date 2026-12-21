export type StallMode = 'observe' | 'cancel';

export const defaultStallWaitSeconds = 60;
export const defaultStallSilenceSeconds = 180;
export const cancelConfirmTimeoutMs = 30_000;
export const recentBatchLimit = 200;

export interface InboxStallSettings {
  stallMode: StallMode;
  stallWaitSeconds: number;
  stallSilenceSeconds: number;
}

export interface PiCapabilities {
  progress?: number;
  cancel?: string;
}

export type ProgressPhase = 'starting' | 'generating' | 'tool' | 'retrying' | 'compacting' | 'human' | 'settled';

export const progressPhases: readonly ProgressPhase[] = [
  'starting', 'generating', 'tool', 'retrying', 'compacting', 'human', 'settled',
];

export interface PiProgressSnapshot {
  version: 1;
  hostGeneration: string;
  generation: string;
  batchId: string;
  recovery: number;
  phase: ProgressPhase;
  startedAt: number;
  lastProgressAt: number;
  firstDeltaAt: number | null;
  lastDeltaAt: number | null;
  lastToolStartedAt: number | null;
  lastToolEndedAt: number | null;
  retryAt: number | null;
  progressSeq: number;
  activeTools: number;
  activeToolNames: string[];
  tools: ToolSummary[];
  maxSilenceMs: number;
  silenceMs: number;
  endedAt: number | null;
}

export interface ToolSummary {
  name: string;
  calls: number;
  totalMs: number;
  maxMs: number;
}

export interface BatchSummary {
  id: string;
  kind: 'qq' | 'debug' | 'system';
  priority: 'immediate' | 'low';
  acceptedAt: number | null;
  finishedAt: number;
  queuedMs: number | null;
  turnMs: number | null;
  maxSilenceMs: number | null;
  tools: ToolSummary[];
  outcome: string;
  firstSendMs: number | null;
  recovery?: number;
}

export interface ConditionalCancelRequest {
  id: string;
  hostGeneration: string;
  extensionGeneration: string;
  connectionId: string;
  batchId: string;
  recovery: number;
  progressSeq: number;
}

export interface CancelValidationState {
  hostGeneration: string;
  extensionGeneration: string;
  connectionId: string;
  activeBatch: { batchId: string; recovery: number } | null;
  snapshot: PiProgressSnapshot | null;
  humanActive: boolean;
  humanPending: boolean;
  promptActive: boolean;
  idle: boolean;
  alreadyAccepted?: boolean;
}

export type CancelValidation = { accepted: true } | { accepted: false; reason: string };

export interface StallEvaluationInput {
  now: number;
  mode: StallMode;
  waitSeconds: number;
  silenceSeconds: number;
  immediateReadyCount: number;
  oldestReadyAgeMs: number | null;
  progressKnown: boolean;
  phase: string | null;
  activeTools: number;
  silenceMs: number | null;
  requested: boolean;
}

export interface StallEvaluation {
  alert: boolean;
  eligible: boolean;
  waitExceeded: boolean;
  silenceExceeded: boolean;
  reason: string;
}

export interface PendingRecovery {
  pending: true;
  batchId: string;
  recovery: number;
  requestedAt: number;
  acceptedAt: number | null;
  reason: string;
  hint: string;
}

export interface ResponsivenessStatus {
  policy: { mode: StallMode; waitSeconds: number; silenceSeconds: number };
  inbox: {
    immediateReady: boolean;
    immediateReadyCount: number;
    oldestReadyAt: number | null;
    oldestReadyAgeMs: number | null;
    lowQueued: number;
    queued: number;
  };
  activeBatch: null | {
    id: string;
    recovery: number;
    kind: 'qq' | 'debug' | 'system';
    priority: 'immediate' | 'low';
    acceptedAt: string | null;
    queuedMs: number | null;
    waitingMs: number | null;
    oldestReceivedAt: number | null;
    oldestReadyAt: number | null;
    elapsedMs: number | null;
  };
  agent: {
    status: 'available' | 'unknown';
    reason?: string;
    batchId?: string;
    recovery?: number;
    phase?: ProgressPhase;
    progressSeq?: number;
    startedAt?: number;
    lastProgressAt?: number;
    firstDeltaAt?: number | null;
    lastDeltaAt?: number | null;
    lastToolStartedAt?: number | null;
    lastToolEndedAt?: number | null;
    retryAt?: number | null;
    activeTools?: number;
    toolNames?: string[];
    tools?: ToolSummary[];
    silenceMs?: number | null;
    maxSilenceMs?: number | null;
    progressAgeMs?: number | null;
    endedAt?: number | null;
  };
  alert: {
    level: 'none' | 'warn' | 'cancel-requested' | 'cancel-rejected' | 'pending-recovery';
    reason?: string;
    waitExceeded: boolean;
    silenceExceeded: boolean;
    mode: StallMode;
    requested?: boolean;
    since?: number | null;
  };
  recovery: null | PendingRecovery;
  recentBatches: BatchSummary[];
}

const toolNamePattern = /^[A-Za-z0-9_.:/-]{1,80}$/;
const idPattern = /^[A-Za-z0-9_.:-]{1,100}$/;

function finiteTime(value: unknown, allowZero = true): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= (allowZero ? 0 : 1);
}

function optionalTime(value: unknown): value is number | null {
  return value === null || value === undefined || finiteTime(value);
}

function sanitizeToolName(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const name = value.trim();
  return toolNamePattern.test(name) ? name : undefined;
}

export function sanitizeCapabilities(value: unknown): PiCapabilities | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const input = value as Record<string, unknown>;
  const result: PiCapabilities = {};
  if (typeof input.progress === 'number' && Number.isInteger(input.progress) && input.progress >= 1 && input.progress <= 99) {
    result.progress = input.progress;
  }
  if (typeof input.cancel === 'string' && input.cancel.length > 0 && input.cancel.length <= 40) {
    result.cancel = input.cancel;
  }
  return Object.keys(result).length ? result : undefined;
}

export function sanitizeProgressSnapshot(value: unknown,
  expected?: { hostGeneration?: string; generation?: string }): PiProgressSnapshot | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const input = value as Record<string, unknown>;
  if (input.version !== 1 || typeof input.hostGeneration !== 'string' || typeof input.generation !== 'string' ||
      typeof input.batchId !== 'string' || !idPattern.test(input.batchId)) return;
  if (expected?.hostGeneration && input.hostGeneration !== expected.hostGeneration) return;
  if (expected?.generation && input.generation !== expected.generation) return;
  if (typeof input.recovery !== 'number' || !Number.isSafeInteger(input.recovery) || input.recovery < 0) return;
  if (typeof input.phase !== 'string' || !progressPhases.includes(input.phase as ProgressPhase)) return;
  if (!finiteTime(input.startedAt) || !finiteTime(input.lastProgressAt) ||
      !finiteTime(input.progressSeq, false) || !Number.isSafeInteger(input.progressSeq)) return;
  for (const field of ['firstDeltaAt', 'lastDeltaAt', 'lastToolStartedAt', 'lastToolEndedAt', 'retryAt', 'endedAt'] as const) {
    if (!optionalTime(input[field])) return;
  }
  if (typeof input.maxSilenceMs !== 'number' || !Number.isFinite(input.maxSilenceMs) || input.maxSilenceMs < 0 ||
      typeof input.silenceMs !== 'number' || !Number.isFinite(input.silenceMs) || input.silenceMs < 0) return;
  if (typeof input.activeTools !== 'number' || !Number.isSafeInteger(input.activeTools) ||
      input.activeTools < 0 || input.activeTools > 100) return;
  const activeToolNames = Array.isArray(input.activeToolNames) ?
    input.activeToolNames.slice(0, 100).flatMap(name => {
      const clean = sanitizeToolName(name);
      return clean ? [clean] : [];
    }) : [];
  const tools: ToolSummary[] = Array.isArray(input.tools) ? input.tools.slice(0, 64).flatMap(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    const name = sanitizeToolName(row.name);
    if (!name || typeof row.calls !== 'number' || !Number.isSafeInteger(row.calls) || row.calls < 1 ||
        typeof row.totalMs !== 'number' || !Number.isFinite(row.totalMs) || row.totalMs < 0 ||
        typeof row.maxMs !== 'number' || !Number.isFinite(row.maxMs) || row.maxMs < 0) return [];
    return [{ name, calls: row.calls, totalMs: row.totalMs, maxMs: row.maxMs }];
  }) : [];
  return {
    version: 1,
    hostGeneration: input.hostGeneration,
    generation: input.generation,
    batchId: input.batchId,
    recovery: input.recovery,
    phase: input.phase as ProgressPhase,
    startedAt: input.startedAt,
    lastProgressAt: input.lastProgressAt,
    firstDeltaAt: input.firstDeltaAt as number | null,
    lastDeltaAt: input.lastDeltaAt as number | null,
    lastToolStartedAt: input.lastToolStartedAt as number | null,
    lastToolEndedAt: input.lastToolEndedAt as number | null,
    retryAt: input.retryAt as number | null,
    progressSeq: input.progressSeq,
    activeTools: input.activeTools,
    activeToolNames,
    tools,
    maxSilenceMs: input.maxSilenceMs,
    silenceMs: input.silenceMs,
    endedAt: (input.endedAt ?? null) as number | null,
  };
}

export function sanitizeBatchSummary(value: unknown): BatchSummary | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const input = value as Record<string, unknown>;
  if (typeof input.id !== 'string' || !idPattern.test(input.id)) return;
  if (input.kind !== 'qq' && input.kind !== 'debug' && input.kind !== 'system') return;
  if (input.priority !== 'immediate' && input.priority !== 'low') return;
  if (!(input.acceptedAt === null || finiteTime(input.acceptedAt)) || !finiteTime(input.finishedAt)) return;
  if (!(input.queuedMs === null || (typeof input.queuedMs === 'number' && Number.isFinite(input.queuedMs) && input.queuedMs >= 0))) return;
  if (!(input.turnMs === null || (typeof input.turnMs === 'number' && Number.isFinite(input.turnMs) && input.turnMs >= 0))) return;
  if (!(input.maxSilenceMs === null || (typeof input.maxSilenceMs === 'number' && Number.isFinite(input.maxSilenceMs) && input.maxSilenceMs >= 0))) return;
  if (!(input.firstSendMs === null || (typeof input.firstSendMs === 'number' && Number.isFinite(input.firstSendMs) && input.firstSendMs >= 0))) return;
  if (typeof input.outcome !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(input.outcome)) return;
  const tools: ToolSummary[] = Array.isArray(input.tools) ? input.tools.slice(0, 64).flatMap(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    const name = sanitizeToolName(row.name);
    if (!name || typeof row.calls !== 'number' || !Number.isSafeInteger(row.calls) || row.calls < 1 ||
        typeof row.totalMs !== 'number' || !Number.isFinite(row.totalMs) || row.totalMs < 0 ||
        typeof row.maxMs !== 'number' || !Number.isFinite(row.maxMs) || row.maxMs < 0) return [];
    return [{ name, calls: row.calls, totalMs: row.totalMs, maxMs: row.maxMs }];
  }) : [];
  return {
    id: input.id,
    kind: input.kind,
    priority: input.priority,
    acceptedAt: input.acceptedAt as number | null,
    finishedAt: input.finishedAt,
    queuedMs: input.queuedMs as number | null,
    turnMs: input.turnMs as number | null,
    maxSilenceMs: input.maxSilenceMs as number | null,
    tools,
    outcome: input.outcome,
    firstSendMs: input.firstSendMs as number | null,
    ...(typeof input.recovery === 'number' && Number.isSafeInteger(input.recovery) && input.recovery >= 0 ?
      { recovery: input.recovery } : {}),
  };
}

export function validateConditionalCancel(request: unknown, state: CancelValidationState): CancelValidation {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return { accepted: false, reason: 'invalid-request' };
  const value = request as Partial<ConditionalCancelRequest>;
  if (typeof value.id !== 'string' || !idPattern.test(value.id) ||
      typeof value.hostGeneration !== 'string' || typeof value.extensionGeneration !== 'string' ||
      typeof value.connectionId !== 'string' || typeof value.batchId !== 'string' || !idPattern.test(value.batchId) ||
      typeof value.recovery !== 'number' || !Number.isSafeInteger(value.recovery) || value.recovery < 0 ||
      typeof value.progressSeq !== 'number' || !Number.isSafeInteger(value.progressSeq) || value.progressSeq < 0) {
    return { accepted: false, reason: 'invalid-request' };
  }
  if (value.hostGeneration !== state.hostGeneration) return { accepted: false, reason: 'host-generation-changed' };
  if (value.extensionGeneration !== state.extensionGeneration) return { accepted: false, reason: 'extension-generation-changed' };
  if (value.connectionId !== state.connectionId) return { accepted: false, reason: 'connection-changed' };
  if (!state.activeBatch) return { accepted: false, reason: 'no-active-batch' };
  if (state.activeBatch.batchId !== value.batchId || state.activeBatch.recovery !== value.recovery) {
    return { accepted: false, reason: 'batch-changed' };
  }
  if (!state.snapshot || state.snapshot.batchId !== value.batchId ||
      state.snapshot.recovery !== value.recovery ||
      state.snapshot.hostGeneration !== state.hostGeneration ||
      state.snapshot.generation !== state.extensionGeneration) {
    return { accepted: false, reason: 'progress-unknown' };
  }
  if (state.idle) return { accepted: false, reason: 'idle' };
  if (state.promptActive) return { accepted: false, reason: 'human-prompt' };
  if (state.humanActive || state.humanPending) return { accepted: false, reason: 'human-input' };
  if (state.alreadyAccepted) return { accepted: false, reason: 'already-accepted' };
  if (state.snapshot.phase === 'tool' || state.snapshot.activeTools > 0) return { accepted: false, reason: 'tool-running' };
  if (state.snapshot.phase === 'compacting') return { accepted: false, reason: 'compacting' };
  if (state.snapshot.phase === 'retrying') return { accepted: false, reason: 'retrying' };
  if (state.snapshot.phase === 'human') return { accepted: false, reason: 'human-input' };
  if (state.snapshot.phase === 'settled') return { accepted: false, reason: 'settled' };
  if (!isProgressSilencePhase(state.snapshot.phase)) {
    return { accepted: false, reason: 'unknown-phase' };
  }
  if (state.snapshot.progressSeq !== value.progressSeq) {
    return { accepted: false, reason: state.snapshot.progressSeq > value.progressSeq ? 'progress-advanced' : 'progress-mismatch' };
  }
  return { accepted: true };
}

export function evaluateStall(input: StallEvaluationInput): StallEvaluation {
  const waitMs = input.waitSeconds * 1000;
  const silenceMs = input.silenceSeconds * 1000;
  const waitExceeded = input.immediateReadyCount > 0 && input.oldestReadyAgeMs !== null &&
    input.oldestReadyAgeMs >= waitMs;
  const silenceExceeded = input.silenceMs !== null && input.silenceMs >= silenceMs;
  const base = { alert: waitExceeded, waitExceeded, silenceExceeded };
  if (!waitExceeded) return { ...base, eligible: false, reason: 'wait-threshold' };
  if (input.mode !== 'cancel') return { ...base, eligible: false, reason: 'observe' };
  if (input.requested) return { ...base, eligible: false, reason: 'already-requested' };
  if (!input.progressKnown) return { ...base, eligible: false, reason: 'unknown-progress' };
  if (!isProgressSilencePhase(input.phase)) {
    return { ...base, eligible: false, reason: input.phase === 'tool' || input.activeTools > 0 ? 'tool-running' :
      input.phase === 'compacting' ? 'compacting' : input.phase === 'retrying' ? 'retrying' :
        input.phase === 'human' ? 'human-input' : 'inactive-phase' };
  }
  if (input.activeTools > 0) return { ...base, eligible: false, reason: 'tool-running' };
  if (!silenceExceeded) return { ...base, eligible: false, reason: 'silence-threshold' };
  return { ...base, eligible: true, reason: 'stall' };
}

export function cancelRecoveryDue(acceptedAt: number | null | undefined, now = Date.now()): boolean {
  return typeof acceptedAt === 'number' && Number.isFinite(acceptedAt) && now - acceptedAt >= cancelConfirmTimeoutMs;
}

export function formatRecoveryHint(batchId: string, recovery: number, generation?: string | null): string {
  const expected = JSON.stringify({ batchId, generation: generation ?? '<generation>', recovery });
  return `Inspect Pi session entries and pi-evidence for batch ${batchId}, check QQ operation-status records, ` +
    `then run inbox delivery resume '${expected}'`;
}

export function isProgressSilencePhase(phase: ProgressPhase | string | null | undefined): boolean {
  return phase === 'generating';
}
