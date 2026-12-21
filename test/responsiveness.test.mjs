import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Inbox } from '../dist/inbox.js';
import { inboxSettings } from '../dist/runtime-config.js';
import { RuntimeMetrics, readMetrics } from '../dist/runtime-metrics.js';
import {
  cancelConfirmTimeoutMs, cancelRecoveryDue, evaluateStall, sanitizeProgressSnapshot, validateConditionalCancel,
} from '../dist/responsiveness.js';
import { renderQqDebug } from '../dist/qq-debug.js';

const start = Date.UTC(2026, 11, 21, 0, 0, 0);

function qqEvent(id, extra = {}) {
  return {
    source: 'onebot:111', id, text: `message ${id}`,
    qq: { account: '111', kind: 'group', peer: '333', sender: '222', messageId: id,
      segments: [{ type: 'text', data: { text: `message ${id}` } }], mentioned: false },
    wake: true, ...extra,
  };
}

test('Inbox status reports shared immediate readiness while fixed clocks exclude low, handled, delayed, and expired work', t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const inbox = new Inbox(':memory:');
  try {
    inbox.ingest(qqEvent('low', { wake: false, priority: 'low' }));
    inbox.ingest(qqEvent('future', { readyAt: start + 5000 }));
    const handled = inbox.ingest(qqEvent('handled')).sequence;
    inbox.confirmPanel({ sequences: [handled] });
    inbox.askDebug('rq-expired', 'expired question', 1);
    t.mock.timers.setTime(start + 2000);
    const ready = inbox.ingest(qqEvent('ready')).sequence;
    inbox.askDebug('rq-pending', 'pending question', 100);
    t.mock.timers.setTime(start + 2300);
    const status = inbox.status();
    assert.equal(status.immediateReady, true);
    assert.equal(status.immediateReadyCount, 2);
    assert.equal(status.oldestReadyAt, start + 2000);
    assert.equal(status.oldestReadyAgeMs, 300);
    assert.equal(status.lowQueued, 1);
    assert.equal(ready > 0, true);
    const offered = inbox.offer();
    assert.ok(offered, 'a ready batch should be offered');
    assert.equal(offered.messages[0].source, 'debug', 'unanswered debug questions keep priority');
    inbox.accept(offered.id);
    inbox.finish(offered.id);
    assert.equal(inbox.status().immediateReadyCount, 1);
  } finally {
    inbox.close();
  }
});

test('Inbox batch stats separate oldest receive wait from turn time and distinguish QQ, debug, and system batches', t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const inbox = new Inbox(':memory:');
  try {
    inbox.ingest(qqEvent('qq-1'));
    t.mock.timers.setTime(start + 1000);
    const batch = inbox.offer();
    assert.equal(batch.id.length, 36);
    t.mock.timers.setTime(start + 3000);
    const waiting = inbox.status();
    assert.equal(waiting.active.kind, 'qq');
    assert.equal(waiting.active.oldestReceivedAt, start);
    assert.equal(waiting.active.waitingMs, 3000);
    assert.equal(waiting.active.queuedMs, null);
    inbox.accept(batch.id);
    const accepted = inbox.status();
    assert.equal(accepted.active.queuedMs, 3000);
    assert.equal(accepted.active.waitingMs, null);
    const stats = inbox.batchStats(batch.id);
    assert.deepEqual(accepted.active.kind, 'qq');
    assert.equal(stats.queuedMs, 3000);
    assert.equal(stats.kind, 'qq');
    const turn = inbox.finish(batch.id, 'completed');
    assert.equal(turn, 0);
    assert.equal(inbox.batchStats(batch.id).outcome, 'completed');

    inbox.ingest({ source: 'mock', id: 'system-1', text: 'system' });
    const system = inbox.offer();
    assert.equal(inbox.batchStats(system.id).kind, 'system');
    inbox.accept(system.id);
    inbox.finish(system.id);

    inbox.askDebug('rq-kind', 'question', 100);
    const debug = inbox.offer();
    assert.equal(inbox.batchStats(debug.id).kind, 'debug');
    inbox.accept(debug.id);
    inbox.finish(debug.id);
  } finally {
    inbox.close();
  }
});

test('Inbox settings accept partial updates and validate stall policy fields', () => {
  const defaults = inboxSettings({}, { lowPriorityIntervalSeconds: null });
  assert.deepEqual(defaults, { lowPriorityIntervalSeconds: null, stallMode: 'cancel',
    stallWaitSeconds: 60, stallSilenceSeconds: 180 });
  const patched = inboxSettings({ stallMode: 'cancel', stallWaitSeconds: 5 }, defaults);
  assert.deepEqual(patched, { lowPriorityIntervalSeconds: null, stallMode: 'cancel',
    stallWaitSeconds: 5, stallSilenceSeconds: 180 });
  assert.throws(() => inboxSettings({ stallMode: 'force' }), /Invalid stall mode/);
  assert.throws(() => inboxSettings({ stallWaitSeconds: -1 }), /Invalid stall wait/);
  assert.throws(() => inboxSettings({ stallSilenceSeconds: 1.5 }), /Invalid stall silence/);
  assert.throws(() => inboxSettings({ unknown: 1 }), /Unknown configuration field/);
});

test('runtime metrics retains at most 200 batch summaries without message or tool content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bm-metrics-batches-'));
  try {
    const metrics = new RuntimeMetrics(dir, 'fixture-instance');
    metrics.initialize();
    for (let index = 0; index < 205; index++) {
      metrics.recordBatch({
        id: `batch-${index}`,
        kind: 'qq',
        priority: 'immediate',
        acceptedAt: start + index,
        finishedAt: start + index + 100,
        queuedMs: 10,
        turnMs: 90,
        maxSilenceMs: 40,
        tools: [{ name: 'bm_qq_send', calls: 1, totalMs: 5, maxMs: 5 }],
        outcome: 'completed',
        firstSendMs: 20,
        content: 'must-not-leak-private-message',
      });
    }
    const saved = readMetrics(dir);
    assert.equal(saved.batches.length, 200);
    assert.equal(saved.batches[0].id, 'batch-5');
    assert.equal(saved.batches.at(-1).id, 'batch-204');
    assert.equal(JSON.stringify(saved.batches).includes('must-not-leak-private-message'), false);
    const reloaded = new RuntimeMetrics(dir, 'fixture-instance');
    reloaded.initialize();
    assert.equal(reloaded.recentBatches().length, 200);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stall evaluation distinguishes continuous output, complete silence, virtual clocks, and observe mode', () => {
  const waitSeconds = 60;
  const silenceSeconds = 180;
  const readyCount = 1;
  const oldest = () => 0;

  let continuousRequests = 0;
  for (let now = 0; now <= 735_000; now += 5_000) {
    const lastProgressAt = Math.floor(now / 5_000) * 5_000;
    const decision = evaluateStall({
      now, mode: 'cancel', waitSeconds, silenceSeconds, immediateReadyCount: readyCount,
      oldestReadyAgeMs: oldest() + now, progressKnown: true, phase: 'generating', activeTools: 0,
      silenceMs: now - lastProgressAt, requested: continuousRequests > 0,
    });
    if (decision.eligible) continuousRequests++;
  }
  assert.equal(continuousRequests, 0, 'continuous deltas must never request cancellation');

  let silentRequests = 0;
  let firstEligibleAt = null;
  for (let now = 0; now <= 735_000; now += 1_000) {
    const decision = evaluateStall({
      now, mode: 'cancel', waitSeconds, silenceSeconds, immediateReadyCount: readyCount,
      oldestReadyAgeMs: now, progressKnown: true, phase: 'generating', activeTools: 0,
      silenceMs: now, requested: silentRequests > 0,
    });
    if (decision.eligible) {
      silentRequests++;
      firstEligibleAt ??= now;
    }
  }
  assert.equal(silentRequests, 1);
  assert.equal(firstEligibleAt, 180_000, 'both thresholds must be reached before one request');

  const observe = evaluateStall({
    now: 735_000, mode: 'observe', waitSeconds, silenceSeconds, immediateReadyCount: readyCount,
    oldestReadyAgeMs: 735_000, progressKnown: true, phase: 'generating', activeTools: 0,
    silenceMs: 735_000, requested: false,
  });
  assert.equal(observe.alert, true);
  assert.equal(observe.eligible, false);
  assert.equal(observe.reason, 'observe');

  const tool = evaluateStall({
    now: 735_000, mode: 'cancel', waitSeconds, silenceSeconds, immediateReadyCount: readyCount,
    oldestReadyAgeMs: 735_000, progressKnown: true, phase: 'tool', activeTools: 2,
    silenceMs: 735_000, requested: false,
  });
  assert.equal(tool.eligible, false);
  assert.equal(tool.reason, 'tool-running');
});

test('conditional cancel validation rejects stale generations, progress, tools, compaction, retries, human input and settled batches', () => {
  const request = {
    id: randomUUID(), hostGeneration: 'host-1', extensionGeneration: 'ext-1', connectionId: 'conn-1',
    batchId: randomUUID(), recovery: 0, progressSeq: 4,
  };
  const snapshot = sanitizeProgressSnapshot({
    version: 1, hostGeneration: 'host-1', generation: 'ext-1', batchId: request.batchId, recovery: 0,
    phase: 'generating', startedAt: 1000, lastProgressAt: 1500, firstDeltaAt: 1100, lastDeltaAt: 1600,
    lastToolStartedAt: null, lastToolEndedAt: null, retryAt: null, progressSeq: 4,
    activeTools: 0, activeToolNames: [], tools: [], maxSilenceMs: 500, silenceMs: 0, endedAt: null,
  });
  assert.ok(snapshot);
  const base = {
    hostGeneration: 'host-1', extensionGeneration: 'ext-1', connectionId: 'conn-1',
    activeBatch: { batchId: request.batchId, recovery: 0 }, snapshot,
    humanActive: false, humanPending: false, promptActive: false, idle: false,
  };
  assert.deepEqual(validateConditionalCancel(request, base), { accepted: true });
  const reject = (patch, reason) => {
    const result = validateConditionalCancel(request, { ...base, ...patch });
    assert.equal(result.accepted, false);
    if (reason) assert.equal(result.reason, reason);
  };
  reject({ hostGeneration: 'host-2' }, 'host-generation-changed');
  reject({ extensionGeneration: 'ext-2' }, 'extension-generation-changed');
  reject({ connectionId: 'conn-2' }, 'connection-changed');
  reject({ activeBatch: null }, 'no-active-batch');
  reject({ activeBatch: { batchId: randomUUID(), recovery: 0 } }, 'batch-changed');
  reject({ snapshot: null }, 'progress-unknown');
  reject({ idle: true }, 'idle');
  reject({ humanActive: true }, 'human-input');
  reject({ humanPending: true }, 'human-input');
  reject({ promptActive: true }, 'human-prompt');
  reject({ alreadyAccepted: true }, 'already-accepted');
  reject({ snapshot: { ...snapshot, phase: 'tool', activeTools: 2 } }, 'tool-running');
  reject({ snapshot: { ...snapshot, phase: 'starting' } }, 'unknown-phase');
  assert.equal(evaluateStall({ now: 735000, mode: 'cancel', waitSeconds: 60, silenceSeconds: 180,
    immediateReadyCount: 1, oldestReadyAgeMs: 735000, progressKnown: true, phase: 'starting',
    activeTools: 0, silenceMs: 735000, requested: false }).eligible, false);
  reject({ snapshot: { ...snapshot, phase: 'compacting' } }, 'compacting');
  reject({ snapshot: { ...snapshot, phase: 'retrying' } }, 'retrying');
  reject({ snapshot: { ...snapshot, phase: 'human' } }, 'human-input');
  reject({ snapshot: { ...snapshot, phase: 'settled' } }, 'settled');
  reject({ snapshot: { ...snapshot, progressSeq: 5 } }, 'progress-advanced');
  reject({ snapshot: { ...snapshot, progressSeq: 3 } }, 'progress-mismatch');
  assert.equal(sanitizeProgressSnapshot({ ...snapshot, hostGeneration: 'old-host' },
    { hostGeneration: 'host-1', generation: 'ext-1' }), undefined, 'old generation snapshots are ignored');
  assert.equal(sanitizeProgressSnapshot({ ...snapshot, generation: 'old-ext' },
    { hostGeneration: 'host-1', generation: 'ext-1' }), undefined);
  assert.equal(cancelConfirmTimeoutMs, 30_000);
  assert.equal(cancelRecoveryDue(1000, 30_999), false);
  assert.equal(cancelRecoveryDue(1000, 31_000), true);
  assert.equal(cancelRecoveryDue(null, 31_000), false);
});

test('trusted QQ debug renders unknown stages and bounded metadata summaries without private content', () => {
  const text = renderQqDebug({
    version: 'fixture', uptimeSeconds: 120, dsh: { pid: 1, report: null },
    sourceReady: true, queued: 2, paused: false, metrics: null,
    responsiveness: {
      policy: { mode: 'observe', waitSeconds: 60, silenceSeconds: 180 },
      inbox: { immediateReady: true, immediateReadyCount: 1, oldestReadyAt: start, oldestReadyAgeMs: 61000,
        lowQueued: 2, queued: 3 },
      activeBatch: null,
      agent: { status: 'unknown', reason: 'unsupported-bridge' },
      alert: { level: 'warn', reason: 'observe', waitExceeded: true, silenceExceeded: false,
        mode: 'observe', requested: false },
      recovery: null,
      recentBatches: [{
        id: randomUUID(), kind: 'qq', priority: 'immediate', acceptedAt: start, finishedAt: start + 1000,
        queuedMs: 100, turnMs: 900, maxSilenceMs: 500,
        tools: [{ name: 'bm_qq_send', calls: 1, totalMs: 25, maxMs: 25 }],
        outcome: 'completed', firstSendMs: 50,
      }],
    },
  });
  assert.match(text, /Inbox 队列 · 即时就绪 1 · 最老等待 61 秒 · 低优先级积压 2/);
  assert.match(text, /当前阶段 · 未知（unsupported-bridge）/);
  assert.match(text, /停滞提示 · 告警 · observe/);
  assert.match(text, /最近批次 · qq · 排队 100 ms · 回合 900 ms · 最大静默 500 ms · 首发 50 ms · 结算 completed/);
  assert.match(text, /bm_qq_send/);
});
