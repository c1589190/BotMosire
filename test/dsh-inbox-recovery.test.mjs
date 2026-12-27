import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { recoverInboxRequest } from '../dist/dsh-inbox-recovery.js';

function scenario() {
  const batchId = randomUUID();
  const events = [];
  const nodes = [];
  const session = {
    get seq() { return events.length; },
    surface: { nodes },
    eventAt: seq => events[seq],
    append(type, data, options = {}) {
      const event = { type, data, seq: events.length, ...options };
      events.push(event);
      if (event.surfaceOp === 'append') nodes.push(event.seq);
      else if (typeof event.surfaceOp === 'object') {
        nodes.splice(nodes.indexOf(event.surfaceOp.startSeq), 1, event.seq);
      }
      return event;
    },
  };
  const earlier = session.append('user/message', { id: 'human' }, { surfaceOp: 'append' });
  session.append('turn/start', { turn: 2 });
  session.append('step/start', { turn: 2, step: 1 });
  const original = session.append('user/message', {
    id: `botmosire-${batchId}`, source: { kind: 'botmosire-inbox', batchId },
    content: [{ type: 'text', text: 'original inbox text' }],
  }, { surfaceOp: 'append' });
  for (const kind of ['runtime-context', 'skill-catalog', 'time-context']) {
    session.append('user/message', { source: { kind } });
  }
  session.append('assistant/attempt', {});
  return { batchId, events, nodes, session, earlier, original };
}

const refusal = {
  provider: 'deepseek-official', turn: 2, step: 1,
  failure: { status: 400, code: 'INVALID_REQUEST', message: 'Content Exists Risk (request_id: fake)' },
};

test('DSH Inbox recovery replaces only the owned preview once and then pauses', async () => {
  const { batchId, events, nodes, session, earlier, original } = scenario();
  let flushed = 0;
  const pauses = [];
  const recover = () => recoverInboxRequest(refusal, () => ({
    batchId, session, fallback: `仅通知 ${batchId}`, flush: async () => { flushed++; return true; },
  }), pause => pauses.push(pause), () => assert.fail('expected the bridge to handle this refusal'));

  assert.deepEqual(await recover(), { kind: 'retry' });
  assert.equal(flushed, 1);
  const replacement = events.at(-1);
  assert.deepEqual(replacement.sourceEventSeqs, [original.seq]);
  assert.deepEqual(nodes, [earlier.seq, replacement.seq]);
  assert.equal(replacement.data.content[0].text, `仅通知 ${batchId}`);
  assert.doesNotMatch(replacement.data.content[0].text, /original inbox text/);
  assert.equal(events[original.seq].data.content[0].text, 'original inbox text');

  session.append('assistant/attempt', {});
  assert.equal(await recover(), undefined);
  assert.equal(flushed, 1);
  assert.equal(events.filter(event => event.data.source?.contentRiskFallback).length, 1);
  assert.deepEqual(pauses.map(({ at, ...pause }) => pause), [{ batchId, reason: 'CONTENT_RISK' }]);
});

test('DSH Inbox recovery delegates foreign, cancelled and ambiguous failures', async () => {
  const { batchId, nodes, session, original } = scenario();
  const delegate = { kind: 'delegated' };
  const run = (request, id = batchId) => recoverInboxRequest(request, () => ({
    batchId: id, session, async flush() { assert.fail('unexpected flush'); },
  }), () => assert.fail('unexpected pause'), async () => delegate);
  for (const request of [
    { ...refusal, provider: 'another-route' },
    { ...refusal, step: 2 },
    { ...refusal, signal: AbortSignal.abort() },
    { ...refusal, failure: { ...refusal.failure, message: 'Invalid tool schema' } },
  ]) assert.equal(await run(request), delegate);
  assert.equal(await run(refusal, randomUUID()), delegate);

  nodes.splice(nodes.indexOf(original.seq), 1);
  assert.equal(await run(refusal), delegate);
  nodes.push(original.seq);
  session.append('user/message', { id: 'human-2', source: { kind: 'user' } }, { surfaceOp: 'append' });
  assert.equal(await run(refusal), delegate);
});
