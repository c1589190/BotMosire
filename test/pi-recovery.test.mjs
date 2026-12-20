import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Inbox } from '../dist/inbox.js';
import { capturePiContextBatch, findPiBatchEvidence, parsePiSession, PiSessionIndex } from '../dist/pi-session.js';
import { cliJson, cliSync, missingPiDependency, setupPiWorkspace, startSupervisor, stopChild, waitStatus } from './fixtures/pi-env.mjs';
import { startPiProvider } from './fixtures/pi-provider.mjs';

function uuid() { return randomUUID(); }
function shortId() { return randomUUID().replaceAll('-', '').slice(0, 8); }

function lastEntryId(path) {
  const lines = readFileSync(path, 'utf8').trim().split('\n');
  return JSON.parse(lines[lines.length - 1]).id ?? null;
}

function appendInboxEntry(path, batchId, recovery = 0, options = {}) {
  const parentId = lastEntryId(path);
  const customId = shortId();
  appendFileSync(path, JSON.stringify({
    type: 'custom_message', id: customId, parentId, timestamp: new Date().toISOString(),
    customType: 'botmosire-inbox', content: `Inbox batch ${batchId}`, display: true,
    details: { protocol: 1, host: 'pi', batchId, recovery, generation: options.extensionGeneration ?? 'extension-old' },
  }) + '\n');
  if (options.terminal) {
    appendFileSync(path, JSON.stringify({
      type: 'custom', id: shortId(), parentId: customId, timestamp: new Date().toISOString(),
      customType: 'botmosire-turn',
      data: { protocol: 1, host: 'pi', batchId, recovery, outcome: options.outcome ?? 'completed',
        aborted: options.outcome === 'aborted', turns: 1, tools: options.tools ?? [],
        settledAt: Date.now(), generation: options.extensionGeneration ?? 'extension-old',
        hostGeneration: options.hostGeneration ?? 'old-host-generation', pid: 1234 },
    }) + '\n');
  }
  return customId;
}

function createInboxBatch(workspace, { accept = false, operation = 'evt' } = {}) {
  const inbox = new Inbox(join(workspace.runtime, 'inbox.sqlite'), `pi:${workspace.sessionId}`, 7200000,
    { host: 'pi', nativeId: workspace.sessionId, path: workspace.sessionFile });
  try {
    const receipt = inbox.ingest({ source: 'mock', id: operation, text: `message ${operation}` });
    const batch = inbox.offer();
    assert.ok(batch);
    if (accept) inbox.accept(batch.id);
    return { batch, receipt };
  } finally {
    inbox.close();
  }
}

function writeIntent(workspace, batch, generation = null) {
  const dir = join(workspace.runtime, 'pi-intents');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${batch.id}-${batch.recovery ?? 0}.json`), JSON.stringify({
    protocol: 1, host: 'pi', batchId: batch.id, recovery: batch.recovery ?? 0,
    sessionId: workspace.sessionId, sessionFile: workspace.sessionFile, generation, createdAt: Date.now(),
  }) + '\n');
}

function writeMarker(workspace, batch, generation = 'old-host-generation', ageMs = 5000) {
  const dir = join(workspace.runtime, 'pi-injecting');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${batch.id}-${batch.recovery ?? 0}.json`), JSON.stringify({
    protocol: 1, batchId: batch.id, recovery: batch.recovery ?? 0, generation: 'extension-old',
    hostGeneration: generation, connectionId: uuid(), pid: 1234, at: Date.now() - ageMs,
  }) + '\n');
}

function sessionTypes(path) {
  return readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

test('Pi session evidence follows batch identity, recovery rounds, and the active branch', () => {
  const root = mkdtempSync(join(tmpdir(), 'botmosire-pi-session-'));
  try {
    const path = join(root, 'session.jsonl');
    const batchId = uuid();
    const otherBatch = uuid();
    const abandonedBatch = uuid();
    const lines = [
      { type: 'session', version: 3, id: 'evidence', timestamp: new Date().toISOString(), cwd: root },
      { type: 'message', id: 'm1', parentId: null, timestamp: new Date().toISOString(),
        message: { role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: Date.now() } },
      { type: 'message', id: 'm2', parentId: 'm1', timestamp: new Date().toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], stopReason: 'stop', timestamp: Date.now() } },
      { type: 'custom_message', id: 'c1', parentId: 'm2', timestamp: new Date().toISOString(),
        customType: 'botmosire-inbox', content: 'recovery 1', display: true,
        details: { batchId, recovery: 1, host: 'pi' } },
      { type: 'custom', id: 't0', parentId: 'c1', timestamp: new Date().toISOString(),
        customType: 'botmosire-turn', data: { batchId, recovery: 0, outcome: 'completed' } },
      // An abandoned branch entry must not count as accepted on the active branch.
      { type: 'custom_message', id: 'c3', parentId: 'm1', timestamp: new Date().toISOString(),
        customType: 'botmosire-inbox', content: 'abandoned', display: true,
        details: { batchId: abandonedBatch, recovery: 0, host: 'pi' } },
      { type: 'custom_message', id: 'c2', parentId: 't0', timestamp: new Date().toISOString(),
        customType: 'botmosire-inbox', content: 'other', display: true,
        details: { batchId: otherBatch, recovery: 0, host: 'pi' } },
    ];
    writeFileSync(path, lines.map(line => JSON.stringify(line)).join('\n') + '\n', { mode: 0o600 });
    const info = parsePiSession(path);
    const recovery = findPiBatchEvidence(info, batchId, 1);
    assert.equal(recovery.present, true);
    assert.equal(recovery.onBranch, true);
    assert.equal(recovery.customEntry.entry.id, 'c1');
    // A terminal from recovery round 0 must not complete recovery round 1.
    assert.equal(recovery.terminal, undefined);
    assert.equal(findPiBatchEvidence(info, batchId, 0).present, false);
    const other = findPiBatchEvidence(info, otherBatch, 0);
    assert.equal(other.present, true);
    assert.equal(other.onBranch, true);
    const abandoned = findPiBatchEvidence(info, abandonedBatch, 0);
    assert.equal(abandoned.present, true);
    assert.equal(abandoned.onBranch, false);
    assert.equal(abandoned.customEntry, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Pi session entries map to stable memory context events and redact secrets', () => {
  const root = mkdtempSync(join(tmpdir(), 'botmosire-pi-context-'));
  try {
    const path = join(root, 'session.jsonl');
    const now = Date.now();
    const lines = [
      { type: 'session', version: 3, id: 'context', timestamp: new Date().toISOString(), cwd: root },
      { type: 'message', id: 'm1', parentId: null, timestamp: new Date(now).toISOString(),
        message: { role: 'user', content: [{ type: 'text', text: 'Authorization: Bearer super-secret-token' }], timestamp: now } },
      { type: 'message', id: 'm2', parentId: 'm1', timestamp: new Date(now + 1).toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }], stopReason: 'stop', timestamp: now + 1 } },
      { type: 'message', id: 'm3', parentId: 'm2', timestamp: new Date(now + 2).toISOString(),
        message: { role: 'toolResult', toolName: 'bash', content: [{ type: 'text', text: 'tool output' }], isError: false, timestamp: now + 2 } },
      { type: 'custom_message', id: 'm4', parentId: 'm3', timestamp: new Date(now + 3).toISOString(),
        customType: 'botmosire-inbox', content: 'inbox content', display: true, details: { batchId: uuid(), recovery: 0, host: 'pi' } },
      { type: 'compaction', id: 'm5', parentId: 'm4', timestamp: new Date(now + 4).toISOString(),
        summary: 'compacted summary', firstKeptEntryId: 'm2', tokensBefore: 1000 },
      { type: 'custom', id: 'm6', parentId: 'm5', timestamp: new Date(now + 5).toISOString(),
        customType: 'botmosire-turn', data: { batchId: uuid(), recovery: 0 } },
    ];
    writeFileSync(path, lines.map(line => JSON.stringify(line)).join('\n') + '\n', { mode: 0o600 });
    const info = parsePiSession(path);
    const first = capturePiContextBatch(info, 'pi:context', 0);
    assert.deepEqual(first.batch.entries.map(entry => entry.kind), ['user', 'assistant', 'tool', 'user', 'assistant']);
    assert.deepEqual(first.batch.entries.map(entry => entry.seq), [2, 3, 4, 5, 6]);
    assert.doesNotMatch(first.batch.entries[0].text, /super-secret-token/);
    assert.match(first.batch.entries[0].text, /REDACTED/);
    const repeat = capturePiContextBatch(info, 'pi:context', first.through);
    assert.equal(repeat.batch.entries.length, 0);
    assert.equal(repeat.through, first.through);
    appendFileSync(path, JSON.stringify({ type: 'message', id: 'm7', parentId: 'm6', timestamp: new Date(now + 6).toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: 'later' }], timestamp: now + 6 } }) + '\n');
    const next = capturePiContextBatch(parsePiSession(path), 'pi:context', first.through);
    assert.deepEqual(next.batch.entries.map(entry => [entry.seq, entry.text]), [[8, 'later']]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Pi index reuses idle snapshots and handles split UTF-8 rows, replacement and truncation', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-index-'));
  try {
    const path = join(root, 'session.jsonl');
    const seed = JSON.stringify({ type: 'session', version: 3, id: 'sample', cwd: root }) + '\n' +
      JSON.stringify({ type: 'message', id: 'first', message: { role: 'user', content: 'start' } }) + '\n';
    writeFileSync(path, seed);
    const index = new PiSessionIndex(path);
    const first = index.read().entries[0];
    const before = index.evidence('batch', 0);
    assert.equal(index.evidence('batch', 0), before);
    const row = Buffer.from(JSON.stringify({ type: 'custom_message', id: 'next', parentId: 'first',
      customType: 'botmosire-inbox', details: { batchId: 'batch', recovery: 0 }, content: '消息' }) + '\n');
    const split = row.indexOf('消') + 1;
    appendFileSync(path, row.subarray(0, split));
    assert.equal(index.evidence('batch', 0).present, false);
    appendFileSync(path, row.subarray(split));
    assert.equal(index.read().entries[0], first);
    assert.equal(index.evidence('batch', 0).customEntry.entry.content, '消息');
    index.discardThrough(3);
    assert.equal(index.read().entries[1].entry.content, undefined);
    assert.equal(index.evidence('batch', 0).onBranch, true);
    writeFileSync(path + '.new', seed + row.toString().replace('batch"', 'other"'));
    renameSync(path + '.new', path);
    assert.equal(index.evidence('batch', 0).present, false);
    assert.equal(index.evidence('other', 0).present, true);
    writeFileSync(path, seed);
    assert.equal(index.evidence('other', 0).present, false);
    writeFileSync(path, seed.replace('sample', 'broken'));
    assert.throws(() => index.read(), /binding changed/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Pi recovery preserves a frozen batch before injection and finishes persisted terminal evidence',
  { skip: missingPiDependency(), timeout: 90000 }, async () => {
  const provider = await startPiProvider();
  let workspace;
  let supervisor;
  try {
    // Row 1: frozen batch with an intent but no injecting marker is provably not injected and is delivered once.
    workspace = await setupPiWorkspace(provider.url, { sessionId: 'recover-before' });
    provider.requests.length = 0;
    const { batch } = createInboxBatch(workspace, { operation: 'before-injection' });
    writeIntent(workspace, batch, uuid());
    provider.enqueue({ text: 'delivered once', delayMs: 750 });
    supervisor = startSupervisor(workspace);
    const done = await waitStatus(workspace.runtime, s => s.inbox?.completed === 1, 'pre-injection recovery');
    assert.equal(done.inbox.lastFinished.id, batch.id);
    assert.equal(done.inbox.lastFinished.outcome, 'completed');
    const entries = sessionTypes(workspace.sessionFile);
    assert.equal(entries.filter(entry => entry.type === 'custom_message' && entry.details?.batchId === batch.id).length, 1);
    assert.equal(provider.requests.length, 1);
    await stopChild(supervisor.child, 'SIGTERM');
    supervisor = undefined;
    workspace.cleanup();
    workspace = undefined;

    // Row 3: custom message and terminal entry exist, Inbox was never accepted or finished.
    workspace = await setupPiWorkspace(provider.url, { sessionId: 'recover-terminal' });
    provider.requests.length = 0;
    const second = createInboxBatch(workspace, { operation: 'terminal-persisted' });
    appendInboxEntry(workspace.sessionFile, second.batch.id, 0, { terminal: true, outcome: 'completed' });
    supervisor = startSupervisor(workspace);
    const finished = await waitStatus(workspace.runtime, s => s.inbox?.completed === 1, 'terminal evidence recovery');
    assert.equal(finished.inbox.lastFinished.id, second.batch.id);
    assert.equal(finished.inbox.lastFinished.outcome, 'completed');
    assert.equal(provider.requests.length, 0, 'persisted terminal evidence must not re-inject');
    assert.equal(sessionTypes(workspace.sessionFile)
      .filter(entry => entry.type === 'custom_message' && entry.details?.batchId === second.batch.id).length, 1);
    await stopChild(supervisor.child, 'SIGTERM');
    supervisor = undefined;
    workspace.cleanup();
    workspace = undefined;

    // Row 5: terminal evidence file exists but Inbox finish was lost.
    workspace = await setupPiWorkspace(provider.url, { sessionId: 'recover-finish' });
    provider.requests.length = 0;
    const third = createInboxBatch(workspace, { accept: true, operation: 'finish-lost' });
    appendInboxEntry(workspace.sessionFile, third.batch.id, 0, { terminal: false });
    mkdirSync(join(workspace.runtime, 'pi-evidence'), { recursive: true, mode: 0o700 });
    writeFileSync(join(workspace.runtime, 'pi-evidence', `${third.batch.id}-0.json`), JSON.stringify({
      protocol: 1, host: 'pi', batchId: third.batch.id, recovery: 0, outcome: 'completed',
    }));
    supervisor = startSupervisor(workspace);
    const idempotent = await waitStatus(workspace.runtime, s => s.inbox?.completed === 1, 'idempotent finish');
    assert.equal(idempotent.inbox.lastFinished.id, third.batch.id);
    assert.equal(idempotent.inbox.lastFinished.outcome, 'completed');
    assert.equal(provider.requests.length, 0);
  } finally {
    await stopChild(supervisor?.child);
    await provider.close();
    workspace?.cleanup();
  }
});

test('Pi recovery pauses uncertain injection and accepted turns instead of replaying them',
  { skip: missingPiDependency(), timeout: 90000 }, async () => {
  const provider = await startPiProvider();
  let workspace;
  let supervisor;
  try {
    // Row 2: writing the intent and injecting marker without a session entry cannot prove non-injection.
    workspace = await setupPiWorkspace(provider.url, { sessionId: 'recover-injection' });
    provider.requests.length = 0;
    const unknown = createInboxBatch(workspace, { operation: 'injection-unknown' });
    writeIntent(workspace, unknown.batch, 'old-host-generation');
    writeMarker(workspace, unknown.batch, 'old-host-generation', 5000);
    supervisor = startSupervisor(workspace);
    const paused = await waitStatus(workspace.runtime, s => s.inboxDelivery?.state === 'paused' &&
      s.inboxDelivery.pause?.reason === 'INJECTION_UNKNOWN', 'injection pause');
    assert.equal(paused.inboxDelivery.pause.batchId, unknown.batch.id);
    assert.equal(provider.requests.length, 0);
    assert.equal(sessionTypes(workspace.sessionFile)
      .filter(entry => entry.type === 'custom_message' && entry.details?.batchId === unknown.batch.id).length, 0);
    // A stale expectation cannot acknowledge a different batch.
    const stale = cliSync(workspace.runtime, ['inbox', 'delivery', 'resume',
      JSON.stringify({ batchId: uuid(), generation: paused.inboxDelivery.pause.generation })]);
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /different Inbox batch/);
    const expected = { batchId: unknown.batch.id, generation: paused.inboxDelivery.pause.generation, recovery: 0 };
    for (const fields of [undefined, {}, { ...expected, recovery: undefined }, { ...expected, generation: undefined },
      { ...expected, batchId: undefined }, { ...expected, recovery: 1 }]) {
      const rejected = cliSync(workspace.runtime, ['inbox', 'delivery', 'resume', ...(fields ? [JSON.stringify(fields)] : [])]);
      assert.equal(rejected.status, 1, JSON.stringify(fields));
      assert.equal(cliJson(workspace.runtime, ['inbox', 'delivery', 'status']).pause.batchId, unknown.batch.id);
    }
    const pausePath = join(workspace.runtime, 'pi-pause.json');
    const savedPause = readFileSync(pausePath);
    cliJson(workspace.runtime, ['inbox', 'delivery', 'resume', JSON.stringify(expected)]);
    const reviewed = await waitStatus(workspace.runtime, s => s.inbox?.completed === 1, 'reviewed batch close');
    assert.equal(reviewed.inbox.lastFinished.outcome, 'reviewed');
    // Restore the exact disk state after Inbox commit but before pause cleanup.
    await stopChild(supervisor.child, 'SIGKILL');
    writeFileSync(pausePath, savedPause);
    supervisor = startSupervisor(workspace);
    await waitStatus(workspace.runtime, s => s.inboxDelivery?.state === 'active' && !existsSync(pausePath), 'review cleanup');
    assert.equal(provider.requests.length, 0);
    provider.enqueue({ text: 'next works' });
    cliSync(workspace.runtime, ['mock', 'publish', 'after-injection-resume', 'Next message']);
    await waitStatus(workspace.runtime, s => s.inbox?.completed === 2, 'delivery after resume');
    await stopChild(supervisor.child, 'SIGTERM');
    supervisor = undefined;
    workspace.cleanup();
    workspace = undefined;

    // Row 4: accepted turn with a persisted custom message and no terminal evidence is paused after a crash.
    workspace = await setupPiWorkspace(provider.url, { sessionId: 'recover-accepted' });
    provider.requests.length = 0;
    supervisor = startSupervisor(workspace);
    await waitStatus(workspace.runtime, s => s.processes?.agent?.ready && s.inbox?.binding?.key === 'pi:recover-accepted', 'startup');
    provider.enqueue({ delayMs: 15000, text: 'never completes' });
    cliSync(workspace.runtime, ['mock', 'publish', 'mid-turn-crash', 'Kill Pi after acceptance']);
    const running = await waitStatus(workspace.runtime, s => s.inbox?.active?.acceptedAt && s.processes?.agent?.report?.busy,
      'busy accepted batch');
    const batchId = running.inbox.active.id;
    const piPid = running.processes.agent.pid;
    process.kill(piPid, 'SIGKILL');
    const uncertain = await waitStatus(workspace.runtime, s => s.inboxDelivery?.state === 'paused' &&
      s.inboxDelivery.pause?.reason === 'TERMINAL_UNKNOWN', 'terminal unknown pause', 25000);
    assert.equal(uncertain.inboxDelivery.pause.batchId, batchId);
    const customCount = sessionTypes(workspace.sessionFile)
      .filter(entry => entry.type === 'custom_message' && entry.details?.batchId === batchId).length;
    assert.equal(customCount, 1);
    assert.equal(sessionTypes(workspace.sessionFile)
      .filter(entry => entry.type === 'custom' && entry.customType === 'botmosire-turn' && entry.data?.batchId === batchId).length, 0);
    const staleTurn = cliSync(workspace.runtime, ['inbox', 'delivery', 'resume', JSON.stringify({
      batchId, generation: uuid(),
    })]);
    assert.notEqual(staleTurn.status, 0);
    assert.match(staleTurn.stderr, /previous Pi generation|different Inbox batch/);
    cliJson(workspace.runtime, ['inbox', 'delivery', 'resume', JSON.stringify({
      batchId, generation: uncertain.inboxDelivery.pause.generation, recovery: 0,
    })]);
    const closed = await waitStatus(workspace.runtime, s => s.inbox?.completed === 1, 'accepted batch review close');
    assert.equal(closed.inbox.lastFinished.outcome, 'reviewed');
    provider.enqueue({ text: 'after reviewed' });
    cliSync(workspace.runtime, ['mock', 'publish', 'after-terminal-resume', 'Continue after review']);
    await waitStatus(workspace.runtime, s => s.inbox?.completed === 2, 'next batch after reviewed');
    assert.equal(sessionTypes(workspace.sessionFile)
      .filter(entry => entry.type === 'custom_message' && entry.details?.batchId === batchId).length, 1,
      'reviewed batch is never re-injected');
  } finally {
    await stopChild(supervisor?.child);
    await provider.close();
    workspace?.cleanup();
  }
});

test('Pi terminal evidence covers retry success and exhausted retries without advancing the Inbox twice',
  { skip: missingPiDependency(), timeout: 60000 }, async () => {
  const provider = await startPiProvider();
  let workspace;
  let supervisor;
  try {
    workspace = await setupPiWorkspace(provider.url, { sessionId: 'pi-retry',
      retry: { enabled: true, maxRetries: 2, baseDelayMs: 50, maxAgentDelayMs: 300, provider: { maxRetries: 0 } } });
    provider.requests.length = 0;
    supervisor = startSupervisor(workspace);
    await waitStatus(workspace.runtime, s => s.processes?.agent?.ready && s.inbox?.binding?.key === 'pi:pi-retry', 'retry startup');

    provider.enqueue({ status: 503, error: 'overloaded' });
    provider.enqueue({ text: 'Recovered after retry' });
    cliSync(workspace.runtime, ['mock', 'publish', 'retry-ok', 'Retry succeeds']);
    const recovered = await waitStatus(workspace.runtime, s => s.inbox?.completed === 1, 'retry success');
    assert.equal(recovered.inbox.lastFinished.outcome, 'completed');
    assert.equal(provider.requests.length, 2);
    const afterSuccess = sessionTypes(workspace.sessionFile);
    assert.equal(afterSuccess.filter(entry => entry.type === 'custom' && entry.customType === 'botmosire-turn' &&
      entry.data?.outcome === 'completed').length, 1);

    provider.enqueue({ status: 503, error: 'overloaded' });
    provider.enqueue({ status: 503, error: 'overloaded' });
    provider.enqueue({ status: 503, error: 'overloaded' });
    cliSync(workspace.runtime, ['mock', 'publish', 'retry-fail', 'Retries exhausted']);
    const failed = await waitStatus(workspace.runtime, s => s.inbox?.completed === 2, 'retry exhaustion');
    assert.equal(failed.inbox.lastFinished.outcome, 'error');
    const afterFailure = sessionTypes(workspace.sessionFile);
    const terminalEntries = afterFailure.filter(entry => entry.type === 'custom' && entry.customType === 'botmosire-turn');
    assert.equal(terminalEntries.length, 2);
    assert.equal(terminalEntries.at(-1).data.outcome, 'error');
    assert.equal(terminalEntries.at(-1).data.batchId, failed.inbox.lastFinished.id);
  } finally {
    await stopChild(supervisor?.child);
    await provider.close();
    workspace?.cleanup();
  }
});
