import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Inbox } from '../dist/inbox.js';
import { capturePiContextBatch, findPiBatchEvidence, parsePiSession, PiSessionIndex } from '../dist/pi-session.js';
import { cliJson, cliSync, missingPiDependency, setupPiWorkspace, startSupervisor, stopChild, waitStatus } from './fixtures/pi-env.mjs';
import { WebSocketServer } from 'ws';
import { startPiProvider } from './fixtures/pi-provider.mjs';


async function startOneBot(account) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const calls = [];
  server.on('connection', socket => {
    socket.on('message', raw => {
      const message = JSON.parse(raw);
      calls.push(message);
      socket.send(JSON.stringify({ echo: message.echo, status: 'ok', retcode: 0,
        data: { message_id: 800 + calls.length, user_id: account } }));
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.once('listening', resolve); });
  return {
    url: `ws://127.0.0.1:${server.address().port}/`,
    calls,
    async close() {
      for (const client of server.clients) client.terminate();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

function writeCancelMarker(workspace, batch, value = {}) {
  const dir = join(workspace.runtime, 'pi-cancel-requests');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const requestedAt = value.requestedAt ?? Date.now() - 32_000;
  const acceptedAt = value.acceptedAt ?? Date.now() - 31_000;
  writeFileSync(join(dir, `${batch.id}-${batch.recovery ?? 0}.json`), JSON.stringify({
    protocol: 1, host: 'pi', batchId: batch.id, recovery: batch.recovery ?? 0,
    requestId: uuid(), hostGeneration: uuid(), extensionGeneration: uuid(), connectionId: uuid(),
    progressSeq: 3, state: 'ACCEPTED', requestedAt, acceptedAt, ...value,
  }) + '\n', { mode: 0o600 });
}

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
        customType: 'botmosire-inbox', content: JSON.stringify({ source: 'mock', text: 'legacy', batchId }), display: true,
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

test('Pi observe mode alerts without cancelling and cancel mode aborts after a QQ send without replaying it',
  { skip: missingPiDependency(), timeout: 90000 }, async () => {
  const provider = await startPiProvider();
  const onebot = await startOneBot(10001);
  let workspace;
  let supervisor;
  try {
    workspace = await setupPiWorkspace(provider.url, { sessionId: 'pi-cancel-send' });
    const onebotConfig = join(workspace.root, 'onebot.json');
    writeFileSync(onebotConfig, JSON.stringify({ url: onebot.url, account: '10001' }), { mode: 0o600 });
    supervisor = startSupervisor(workspace, ['--onebot-config', onebotConfig]);
    await waitStatus(workspace.runtime, s => s.processes?.agent?.ready && s.onebot?.ready &&
      s.inbox?.binding?.key === 'pi:pi-cancel-send', 'cancel startup');
    const initial = cliJson(workspace.runtime, ['config', 'get', 'inbox']);
    const observing = cliJson(workspace.runtime, ['config', 'update', 'inbox',
      '{"stallMode":"observe","stallWaitSeconds":1,"stallSilenceSeconds":1}', initial.revision]);

    provider.enqueue({ delayMs: 4000, text: 'observe only' });
    cliSync(workspace.runtime, ['mock', 'publish', 'observe-batch', 'observe this turn']);
    const observeActive = await waitStatus(workspace.runtime, s => s.inbox?.active?.acceptedAt &&
      s.inbox.binding.key === 'pi:pi-cancel-send', 'observe active');
    const observeBatch = observeActive.inbox.active.id;
    cliSync(workspace.runtime, ['mock', 'publish', 'observe-queued', 'queued during observe']);
    const observed = await waitStatus(workspace.runtime, s => s.inbox?.active?.id === observeBatch &&
      s.responsiveness?.alert?.level === 'warn' && s.responsiveness.alert.reason === 'observe' &&
      s.responsiveness.alert.waitExceeded, 'observe alert', 8000);
    assert.equal(observed.inboxDelivery.state, 'active');
    assert.equal(existsSync(join(workspace.runtime, 'pi-cancel-requests', `${observeBatch}-0.json`)), false,
      'observe mode must not persist a cancel request');
    assert.equal(existsSync(join(workspace.runtime, 'pi-pause.json')), false);
    cliJson(workspace.runtime, ['harness', 'cancel']);
    await waitStatus(workspace.runtime, s => s.inbox?.completed === 1 && s.inbox.lastFinished.outcome === 'aborted',
      'manual cancel cleanup');
    await waitStatus(workspace.runtime, s => s.inbox?.completed === 2, 'queued batch after manual cancel', 15000);

    const cancelling = cliJson(workspace.runtime, ['config', 'update', 'inbox',
      '{"stallMode":"cancel","stallWaitSeconds":1,"stallSilenceSeconds":1}', observing.revision]);
    assert.equal(cancelling.settings.stallMode, 'cancel');
    provider.enqueue({ toolCalls: [{ id: 'send-before-cancel', name: 'bm_qq_send',
      args: { operation: 'cancel-send-op', kind: 'private', peer: '10002', text: 'sent before cancel' } }] });
    provider.enqueue({ delayMs: 15000, text: 'this turn must be cancelled' });
    provider.enqueue({ text: 'next batch after cancel' });
    cliSync(workspace.runtime, ['mock', 'publish', 'cancel-send-1', 'send then stall']);
    const active = await waitStatus(workspace.runtime, s => s.inbox?.active?.acceptedAt &&
      s.inbox.active.count === 1, 'cancel send active');
    const cancelledBatch = active.inbox.active.id;
    const pausePath = join(workspace.runtime, 'pi-pause.json');
    writeFileSync(pausePath, JSON.stringify({ batchId: cancelledBatch, recovery: 0, generation: randomUUID(),
      reason: 'BRANCH_CHANGED', at: Date.now() }), { mode: 0o600 });
    cliSync(workspace.runtime, ['mock', 'publish', 'cancel-send-2', 'queued immediately ready']);
    await waitStatus(workspace.runtime, s => s.inboxDelivery?.state === 'paused' &&
      s.inbox?.oldestReadyAgeMs > 1500 && s.responsiveness?.agent?.silenceMs > 1500,
      'paused delivery remains untouched past both cancellation thresholds', 8000);
    assert.equal(existsSync(join(workspace.runtime, 'pi-cancel-requests', `${cancelledBatch}-0.json`)), false);
    rmSync(pausePath);
    await waitStatus(workspace.runtime, s => s.inbox?.lastFinished?.id === cancelledBatch &&
      s.inbox.lastFinished.outcome === 'aborted', 'conditional cancel settlement', 12000);
    await waitStatus(workspace.runtime, s => s.inbox?.completed === 4, 'next batch after conditional cancel', 15000);
    assert.equal(onebot.calls.filter(call => call.action === 'send_private_msg').length, 1,
      'a send before cancellation must be dispatched once');
    assert.equal(cliJson(workspace.runtime, ['qq', 'operation-status', 'cancel-send-op']).status, 'SENT');
    const entries = sessionTypes(workspace.sessionFile);
    assert.equal(entries.filter(entry => entry.type === 'custom_message' &&
      entry.details?.batchId === cancelledBatch).length, 1);
    assert.equal(entries.filter(entry => entry.type === 'custom' && entry.customType === 'botmosire-turn' &&
      entry.data?.batchId === cancelledBatch).length, 1);
    assert.equal(existsSync(join(workspace.runtime, 'pi-pause.json')), false);
    assert.equal(existsSync(join(workspace.runtime, 'pi-cancel-requests', `${cancelledBatch}-0.json`)), false);
    const metrics = cliJson(workspace.runtime, ['metrics', '10']);
    const summary = metrics.batches.find(batch => batch.id === cancelledBatch);
    assert.ok(summary);
    assert.equal(summary.outcome, 'aborted');
    assert.ok(summary.firstSendMs !== null && summary.firstSendMs >= 0);
    assert.ok(summary.tools.some(tool => tool.name === 'bm_qq_send' && tool.calls === 1));
    assert.ok(summary.maxSilenceMs !== null && summary.maxSilenceMs >= 500);

    // A response that finishes near the cancel decision still settles exactly once and schedules the next batch.
    const raceConfig = cliJson(workspace.runtime, ['config', 'update', 'inbox',
      '{"stallMode":"cancel","stallWaitSeconds":0,"stallSilenceSeconds":0}', cancelling.revision]);
    assert.equal(raceConfig.settings.stallWaitSeconds, 0);
    provider.enqueue({ delayMs: 450, text: 'race answer' });
    provider.enqueue({ text: 'race next answer' });
    cliSync(workspace.runtime, ['mock', 'publish', 'race-1', 'race turn']);
    const raceActive = await waitStatus(workspace.runtime, s => s.inbox?.active?.acceptedAt &&
      s.inbox.active.count === 1, 'race active');
    const raceBatch = raceActive.inbox.active.id;
    await new Promise(resolve => setTimeout(resolve, 350));
    cliSync(workspace.runtime, ['mock', 'publish', 'race-2', 'race queued immediate']);
    await waitStatus(workspace.runtime, s => s.inbox?.lastFinished?.id === raceBatch, 'race settled', 12000);
    const raceFinished = await waitStatus(workspace.runtime, s => s.inbox?.lastFinished?.id === raceBatch,
      'race outcome');
    assert.ok(['completed', 'aborted'].includes(raceFinished.inbox.lastFinished.outcome));
    await waitStatus(workspace.runtime, s => s.inbox?.completed === 6, 'race next batch', 15000);
    const raceEntries = sessionTypes(workspace.sessionFile);
    assert.equal(raceEntries.filter(entry => entry.type === 'custom' && entry.customType === 'botmosire-turn' &&
      entry.data?.batchId === raceBatch).length, 1, 'terminal evidence must be appended once');
    assert.equal(raceEntries.filter(entry => entry.type === 'custom_message' &&
      entry.details?.batchId === raceBatch).length, 1, 'race batch must not be re-injected');
  } finally {
    await stopChild(supervisor?.child);
    await onebot.close();
    await provider.close();
    workspace?.cleanup();
  }
});

test('Pi cancel recovery checks terminal evidence after restart and exposes a recovery hint when terminal evidence is missing',
  { skip: missingPiDependency(), timeout: 90000 }, async () => {
  const provider = await startPiProvider();
  let workspace;
  let supervisor;
  try {
    // Restart with a persisted cancel marker and existing terminal evidence: settle once from evidence.
    workspace = await setupPiWorkspace(provider.url, { sessionId: 'pi-cancel-restart' });
    provider.requests.length = 0;
    const persisted = createInboxBatch(workspace, { accept: true, operation: 'restart-terminal' });
    appendInboxEntry(workspace.sessionFile, persisted.batch.id, 0, { terminal: true, outcome: 'completed' });
    writeCancelMarker(workspace, persisted.batch);
    supervisor = startSupervisor(workspace);
    const settled = await waitStatus(workspace.runtime, s => s.inbox?.completed === 1, 'restart terminal settle');
    assert.equal(settled.inbox.lastFinished.id, persisted.batch.id);
    assert.equal(settled.inbox.lastFinished.outcome, 'completed');
    assert.equal(provider.requests.length, 0, 'terminal evidence must not re-inject');
    assert.equal(existsSync(join(workspace.runtime, 'pi-pause.json')), false);
    assert.equal(existsSync(join(workspace.runtime, 'pi-cancel-requests', `${persisted.batch.id}-0.json`)), false);
    assert.equal(sessionTypes(workspace.sessionFile).filter(entry => entry.type === 'custom_message' &&
      entry.details?.batchId === persisted.batch.id).length, 1);
    provider.enqueue({ text: 'after restart terminal' });
    cliSync(workspace.runtime, ['mock', 'publish', 'after-restart-terminal', 'next after persisted terminal']);
    await waitStatus(workspace.runtime, s => s.inbox?.completed === 2, 'next batch after restart');
    await stopChild(supervisor.child);
    supervisor = undefined;
    workspace.cleanup();
    workspace = undefined;

    // Missing terminal evidence past 30 seconds pauses with a queryable pending recovery hint.
    workspace = await setupPiWorkspace(provider.url, { sessionId: 'pi-cancel-missing' });
    provider.requests.length = 0;
    const missing = createInboxBatch(workspace, { accept: true, operation: 'missing-terminal' });
    appendInboxEntry(workspace.sessionFile, missing.batch.id, 0, { terminal: false });
    writeCancelMarker(workspace, missing.batch);
    supervisor = startSupervisor(workspace);
    const paused = await waitStatus(workspace.runtime, s => s.inboxDelivery?.state === 'paused' &&
      s.responsiveness?.recovery?.pending === true &&
      s.responsiveness.recovery.batchId === missing.batch.id, 'cancel recovery pause');
    assert.match(paused.responsiveness.recovery.hint, /inbox delivery resume/);
    assert.match(paused.responsiveness.recovery.hint, new RegExp(missing.batch.id));
    assert.equal(paused.inboxDelivery.pause.batchId, missing.batch.id);
    const delivery = cliJson(workspace.runtime, ['inbox', 'delivery', 'status']);
    assert.equal(delivery.state, 'paused');
    assert.equal(delivery.pendingRecovery.batchId, missing.batch.id);
    assert.match(delivery.pendingRecovery.hint, /inbox delivery resume/);
    assert.equal(provider.requests.length, 0);
    assert.equal(sessionTypes(workspace.sessionFile).filter(entry => entry.type === 'custom_message' &&
      entry.details?.batchId === missing.batch.id).length, 1);
    const expected = { batchId: missing.batch.id, generation: paused.inboxDelivery.pause.generation, recovery: 0 };
    cliJson(workspace.runtime, ['inbox', 'delivery', 'resume', JSON.stringify(expected)]);
    const reviewed = await waitStatus(workspace.runtime, s => s.inbox?.completed === 1 &&
      s.inboxDelivery?.state === 'active', 'cancel recovery reviewed');
    assert.equal(reviewed.inbox.lastFinished.outcome, 'reviewed');
    provider.enqueue({ text: 'after reviewed cancel' });
    cliSync(workspace.runtime, ['mock', 'publish', 'after-missing-review', 'next after reviewed cancel']);
    await waitStatus(workspace.runtime, s => s.inbox?.completed === 2, 'next batch after review');
    assert.equal(sessionTypes(workspace.sessionFile).filter(entry => entry.type === 'custom_message' &&
      entry.details?.batchId === missing.batch.id).length, 1, 'reviewed batch is never re-injected');
  } finally {
    await stopChild(supervisor?.child);
    await provider.close();
    workspace?.cleanup();
  }
});
