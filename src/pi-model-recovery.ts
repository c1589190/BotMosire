import type { Batch } from './inbox.js';
import type { ModelSelection } from './dsh-model.js';
import { effectiveModel, type ModelFailure, type ModelHealth, type ModelObservation } from './model-recovery.js';

// Only terminal records on the active Pi branch are eligible for recovery.
export function observePiTerminal(health: ModelHealth, batch: Batch, terminal: Record<string, unknown>) {
  const id = `${batch.id}:${batch.recovery ?? 0}`;
  if (health.incident?.id === id) return;
  const attempts = Array.isArray(terminal.attempts) ? terminal.attempts.slice(-100) : [];
  const observations: ModelObservation[] = [];
  const turn = Number(terminal.settledAt ?? terminal.recordedAt);
  if (!Number.isSafeInteger(turn)) return;
  const base = { session: batch.sessionId, turn, batchId: batch.id };
  let step = 0;
  for (const [index, attempt] of attempts.entries()) {
    if (!attempt?.selection || !Number.isSafeInteger(attempt.at)) continue;
    const configuration = effectiveModel(attempt.selection as ModelSelection, health.policy, 'pi');
    if (!configuration) continue;
    const failure: ModelFailure | undefined = attempt.failure;
    observations.push({ ...base, id: `${id}:request:${index}`, step, at: attempt.at, configuration,
      outcome: failure ? 'request-failed' : 'request-ok', failure });
    if (!failure) step++;
  }
  const last = observations.at(-1);
  const failed = terminal.outcome === 'error' && last?.failure;
  const tools = Array.isArray(terminal.tools) ? terminal.tools : [];
  const end: ModelObservation = { ...base, id: `${id}:turn`, at: turn, configuration: last?.configuration,
    outcome: terminal.aborted || terminal.outcome === 'aborted' ? 'cancelled' : failed ? 'model-error' :
      tools.some(tool => tool?.isError) ? 'tool-error' : terminal.outcome === 'completed' ? 'completed' : 'other' };
  observations.push(end);
  if (health.policy.enabled && end.outcome === 'model-error' && failed &&
      ['authentication', 'rate-limit', 'transient', 'history'].includes(failed.kind)) {
    observations.push({ ...end, id, outcome: 'halt', failure: failed });
  }
  health.absorb(observations);
}
