import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DshModelObserver } from '../dist/dsh-model-observer.js';
import { activatePendingModel, confirmPendingModel, controlDshModel } from '../dist/dsh-model.js';
import { Inbox } from '../dist/inbox.js';
import { renderQqDebug } from '../dist/qq-debug.js';
import { ModelHealth, classifyFailure, effectiveModel, modelEventPath, recoveryRequest } from '../dist/model-recovery.js';

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bm-model-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const primary = { provider: 'google', model: 'gemini-3.8-flash', reasoningEffort: 'low' };
const stable = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' };

test('classifies wrapped upstream errors without retaining their message', () => {
  const wrapped = (message, code) => ({ code: 'PI_AI_ERROR', message: JSON.stringify({ error: { message, code } }) });
  assert.equal(classifyFailure(wrapped('Invalid token (request id: abc)', '')).kind, 'authentication');
  assert.deepEqual(classifyFailure(wrapped('Missing required thought_signature', 400)), {
    kind: 'history', status: 400, retryAfterMs: undefined,
  });
  assert.deepEqual(classifyFailure({ code: 'AUTH', message: '401: {"message":"Invalid token"}' }),
    { kind: 'authentication', status: 401, retryAfterMs: undefined });
  assert.equal(classifyFailure({ status: 429, providerRetryAfterMs: 4500 }).retryAfterMs, 4500);
  assert.equal(classifyFailure({ code: 'TRANSPORT' }).kind, 'transient');
  assert.equal(classifyFailure({ status: 503 }).kind, 'transient');
  assert.equal(classifyFailure({ status: 400, message: 'Content Exists Risk' }).kind, 'content');
  assert.throws(() => recoveryRequest({ action: 'policy', patch: { routes: {
    google: { route: 'g', revision: 'v1', gateway: 'newapi', credential: 'sk-secret' },
  } } }), /non-secret/);
});

test('deduplicates observed results across supervisor restart and skips a shared failed credential', t => {
  const dir = workspace(t);
  let health = new ModelHealth(dir, 'session');
  const a = { route: 'g', revision: 'v1', gateway: 'relay', credential: 'relay-key-v1' };
  const b = { route: 'd', revision: 'v3', gateway: 'relay', credential: 'relay-key-v1' };
  health.updatePolicy({ routes: { google: a, 'deepseek-official': b } });
  const config = selection => effectiveModel(selection, health.policy, 'profile');
  const event = (id, configuration, outcome, failure, turn = 1) =>
    ({ id, configuration, outcome, failure, session: 'session', turn, step: 1, at: 10_000 });
  const failure = { kind: 'transient' };
  const events = [event('a', config(primary), 'request-failed', failure),
    event('b', config(primary), 'request-ok'), event('c', config(primary), 'completed'),
    event('d', config(stable), 'completed')];
  health.absorb(events, 10_001);
  health = new ModelHealth(dir, 'session');
  health.absorb(events, 10_002);
  const google = health.status(10_002).routes.find(row => row.configuration.provider === 'google');
  assert.equal(google.attempts, 2);
  assert.equal(google.requestSuccessRate, 0.5);
  assert.equal(google.steps, 1);
  assert.equal(google.successfulSteps, 1);
  health.absorb([event('e', config(primary), 'halt', { kind: 'authentication', status: 401 }, 2)], 10_003);
  assert.equal(health.candidate('profile', 10_003), undefined);
  health.updatePolicy({ routes: { google: { ...a, revision: 'v2', credential: 'relay-key-v2' },
    'deepseek-official': { ...b, credential: 'independent' } } });
  assert.equal(health.candidate('profile', 10_003).model, stable.model);
  health.absorb([event('new', config(primary), 'request-ok', undefined, 3)], 10_004);
  assert.deepEqual(health.status(10_004).routes.filter(r => r.configuration.provider === 'google')
    .map(r => r.configuration.revision).sort(), ['v1', 'v2']);
});

test('stops a permanently failing request and cancels bounded backoff while preserving queued input', async t => {
  const dir = workspace(t);
  mkdirSync(modelEventPath(dir));
  new ModelHealth(dir, 'session').updatePolicy({ retries: 2, retryMs: 100 });
  const controller = new AbortController();
  const events = [];
  let cancelled = 0;
  const session = { id: 'session', get seq() { return events.length; }, eventAt: i => events[i] };
  const agent = { session, status: 'running',
    cancel(cause, options) { assert.equal(cause.kind, 'user'); assert.equal(options.keepInbox, true); cancelled++; controller.abort(); } };
  const observe = new DshModelObserver(dir, 'session', () => 'rev', a => a === agent, () => true, () => 'batch');
  t.after(() => observe.close());
  const selected = { agent, turn: 1, step: 1, modelSelection: primary, signal: controller.signal };
  const fail = failure => observe.fail({ ...selected, provider: 'google', failure });
  observe.begin(selected);
  assert.equal(fail({ status: 503, message: 'server error contains private prompt' }), false);
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.equal(cancelled, 1);
  assert.equal(fail({ status: 401 }), false);
  events.push({ seq: events.length, type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } });
  observe.scan(agent);
  const serialized = readdirSync(modelEventPath(dir)).map(file => readFileSync(join(modelEventPath(dir), file), 'utf8')).join('');
  assert.ok(!serialized.includes('private prompt'));
  assert.match(serialized, /"outcome":"halt"/);
  assert.match(serialized, /"outcome":"model-error"/);
});

test('a retry that begins producing output can outlast the backoff deadline', async t => {
  const dir = workspace(t);
  mkdirSync(modelEventPath(dir));
  new ModelHealth(dir, 'session').updatePolicy({ retries: 2, retryMs: 120 });
  let cancelled = false;
  const agent = { session: { id: 'session', seq: 0, eventAt() {} }, status: 'running', cancel() { cancelled = true; } };
  const observer = new DshModelObserver(dir, 'session', () => 'rev', () => true, () => true, () => undefined);
  t.after(() => observer.close());
  observer.begin({ agent, turn: 1, step: 1, modelSelection: primary });
  observer.fail({ agent, turn: 1, step: 1, provider: 'google', failure: { status: 429 } });
  observer.stream(agent, { type: 'start', attemptId: 'retry', turn: 1, step: 1 });
  observer.stream(agent, { type: 'chunk', attemptId: 'retry', chunk: { type: 'text-delta' } });
  await new Promise(resolve => setTimeout(resolve, 160));
  assert.equal(cancelled, false);
});

test('queues a cross-provider choice and applies it from the next durable turn boundary', async t => {
  const dir = workspace(t);
  let current = stable;
  const session = { id: 'session', seq: 1, eventAt: () => ({ seq: 0, type: 'turn/start', data: { turn: 5 } }) };
  const agent = { session, status: 'running', model: { current: () => current, select: selection => { current = selection; } } };
  const llm = { listProviders: () => [{ id: primary.provider }], listModels: async () => [{ id: primary.model }],
    resolveCallConfig: async selection => selection };
  const receipt = await controlDshModel(agent, llm, dir, { action: 'set', ...primary }, async () => true, () => true);
  assert.equal(receipt.activation, 'next-turn');
  assert.deepEqual(receipt.pending, primary);
  assert.deepEqual(current, stable);
  assert.equal(activatePendingModel(agent, dir, 5), undefined);
  const pending = activatePendingModel(agent, dir, 6);
  assert.deepEqual(current, primary);
  await confirmPendingModel(agent, dir, pending, async () => true);
  assert.equal(activatePendingModel(agent, dir, 7), undefined);
});

test('an Inbox batch gets one recovery identity and preserves original events for review across reopen', t => {
  const dir = workspace(t);
  const path = join(dir, 'inbox.sqlite');
  let inbox = new Inbox(path, 'session');
  const first = inbox.ingest({ source: 'mock', id: 'one', text: 'original' });
  const batch = inbox.offer();
  inbox.accept(batch.id);
  assert.equal(inbox.prepareModelRecovery(batch.id, 'incident-1'), true);
  inbox = new Inbox(path, 'session');
  const retry = inbox.activeBatch();
  assert.equal(retry.id, batch.id);
  assert.equal(retry.recovery, 1);
  assert.equal(retry.messages[0].sequence, first.sequence);
  assert.equal(inbox.prepareModelRecovery(batch.id, 'incident-1'), true);
  assert.equal(inbox.prepareModelRecovery(batch.id, 'incident-2'), false);
  inbox.reviewModelBatch({ id: batch.id, turn: 7, endSeq: 42, reason: 'authentication' });
  assert.equal(inbox.activeBatch(), null);
  assert.equal(inbox.status().modelReview[0].outstanding, 1);
  assert.equal(inbox.status().modelReview[0].evidence.endSeq, 42);
  assert.equal(inbox.recent(1)[0].text, 'original');
  assert.equal(inbox.panel({ limit: 10 }).total, 0);
  assert.equal(inbox.panel({ batchId: batch.id, limit: 10 }).entries[0].sequence, first.sequence);
});

test('fallback honors candidate ordering, pinned policy and the per-incident switch limit', t => {
  const dir = workspace(t);
  const older = { provider: 'other', model: 'older' };
  const health = new ModelHealth(dir, 'session');
  const cfg = selection => effectiveModel(selection, health.policy, 'revision');
  const observe = (id, selection, outcome, at, failure) =>
    ({ id, configuration: cfg(selection), outcome, session: 'session', turn: 1, at, failure });
  health.absorb([
    observe('a', older, 'completed', 1_000),
    observe('b', stable, 'completed', 2_000),
    observe('c', primary, 'halt', 3_000, { kind: 'rate-limit', status: 429, retryAfterMs: 30_000 }),
  ], 3_001);
  assert.equal(health.candidate('revision', 3_002).model, stable.model);
  health.updatePolicy({ candidates: [older, stable] });
  assert.equal(health.candidate('revision', 3_003).model, older.model);
  assert.equal(health.candidate('new-revision', 3_003), undefined);
  health.updatePolicy({ pinned: true });
  assert.equal(health.candidate('revision', 3_003), undefined);
  health.updatePolicy({ pinned: false });
  health.incident.tried.push('first', 'second');
  assert.equal(health.candidate('revision', 3_003), undefined);
});

test('tool errors and user cancellation do not count as a model request failure', t => {
  const dir = workspace(t);
  mkdirSync(modelEventPath(dir));
  const events = [];
  const record = (type, data) => events.push({ seq: events.length, type, data });
  const session = { id: 'session', get seq() { return events.length; }, eventAt: i => events[i] };
  const agent = { session, status: 'running', cancel() { assert.fail('Unexpected cancellation'); } };
  const observer = new DshModelObserver(dir, session.id, () => 'rev', () => true, () => true, () => undefined);
  t.after(() => observer.close());
  observer.begin({ agent, turn: 1, step: 1, modelSelection: primary });
  record('assistant/message', { turn: 1, step: 1, message: { source: primary } });
  record('tool/result', { turn: 1, step: 1, message: { isError: true } });
  record('turn/end', { turn: 1, reason: { kind: 'completed' } });
  observer.scan(agent);
  observer.begin({ agent, turn: 2, step: 1, modelSelection: primary });
  record('turn/end', { turn: 2, reason: { kind: 'aborted' } });
  observer.scan(agent);
  const health = new ModelHealth(dir, session.id);
  health.absorb(readdirSync(modelEventPath(dir)).map(file => JSON.parse(readFileSync(join(modelEventPath(dir), file)))));
  const result = health.status().routes[0];
  assert.equal(result.requestSuccessRate, 1);
  assert.equal(result.modelErrors, 0);
  assert.equal(result.toolErrors, 1);
  assert.equal(result.cancellations, 1);
});

test('trusted QQ status can describe model recovery with the host offline', () => {
  const status = renderQqDebug({ version: 'fixture', uptimeSeconds: 200, dsh: { pid: null, report: null },
    sourceReady: true, queued: 13, paused: true, metrics: null,
    modelIncident: { phase: 'paused', failure: { kind: 'authentication', status: 401 } } });
  assert.match(status, /OneBot 在线.*Inbox 待办 13/);
  assert.match(status, /自动投递暂停.*鉴权 HTTP 401/);
});
