import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { cliJson, cliSync, missingPiDependency, setupPiWorkspace, startSupervisor, stopChild, waitStatus } from './fixtures/pi-env.mjs';
import { startPiProvider } from './fixtures/pi-provider.mjs';

test('Pi queues tool changes, fails over once, and never repeats a tool batch',
  { skip: missingPiDependency(), timeout: 65000 }, async () => {
  const provider = await startPiProvider();
  let workspace, supervisor;
  try {
    workspace = await setupPiWorkspace(provider.url, { sessionId: 'models', retry: { enabled: false, provider: { maxRetries: 0 } } });
    const path = join(workspace.agentDir, 'models.json');
    const config = JSON.parse(readFileSync(path));
    const mock = config.providers.mock;
    config.providers.backup = { ...mock, models: [{ ...mock.models[0], id: 'backup-model' }] };
    writeFileSync(path, JSON.stringify(config));
    const { runtime } = workspace;
    const model = (...args) => cliJson(runtime, ['harness', 'model', ...args]);
    const publish = name => cliJson(runtime, ['mock', 'publish', name, name]);
    supervisor = startSupervisor(workspace);
    await waitStatus(runtime, s => s.processes?.agent?.report?.modelRecovery, 'Pi model capability');
    provider.requests.length = 0;
    assert.equal(model('health').policy.enabled, false);
    provider.enqueue({ toolCalls: [{ id: 'switch', name: 'bm_harness_model',
      args: { action: 'set', provider: 'backup', model: 'backup-model' } }] });
    provider.enqueue({ delayMs: 700, text: 'queued' });
    publish('select');
    await waitStatus(runtime, s => s.processes.agent.report.model?.pending?.provider === 'backup', 'pending');
    assert.notEqual(cliSync(runtime, ['harness', 'model', 'restore', '--immediate']).status, 0);
    await waitStatus(runtime, s => s.inbox.completed === 1 && s.processes.agent.report.model.next.provider === 'backup', 'activated');
    assert.deepEqual(provider.requests.map(r => r.body.model), ['mock-model', 'mock-model']);
    publish('warm');
    await waitStatus(runtime, s => s.inbox.completed === 2, 'backup success');
    assert.equal(model('restore').next.provider, 'mock');
    model('policy', '{"enabled":true}');
    provider.enqueue({ status: 503, error: 'overloaded' });
    provider.enqueue({ text: 'recovered' });
    publish('fail');
    await waitStatus(runtime, s => s.inbox.completed === 3 || s.modelRecovery?.incident?.phase === 'paused', 'failover');
    const health = model('health');
    assert.equal(health.incident?.phase, 'recovered', JSON.stringify(health));
    assert.deepEqual(provider.requests.slice(-2).map(r => r.body.model), ['mock-model', 'backup-model']);
    assert.match(JSON.stringify(provider.requests.at(-1).body), /恢复 Inbox 原批次/);
    model('policy', '{"pinned":true}');
    provider.enqueue({ toolCalls: [{ id: 'health', name: 'bm_harness_model', args: { action: 'health' } }] });
    provider.enqueue({ status: 503, error: 'overloaded' });
    publish('review');
    await waitStatus(runtime, s => s.modelRecovery?.incident?.phase === 'paused', 'manual recovery');
    assert.equal(cliJson(runtime, ['status']).inbox.lastFinished.outcome, 'model-review');
    model('resume');
    publish('fresh');
    await waitStatus(runtime, s => s.inbox.completed === 5, 'resume');
    assert.equal(provider.requests.length, 8);
    provider.enqueue({ status: 400, error: 'Output data may contain inappropriate content.' });
    publish('content');
    await waitStatus(runtime, s => s.inbox.completed === 6, 'content rejection');
    const backup = model('health').routes.find(route => route.configuration.provider === 'backup');
    assert.equal(backup.lastFailure.kind, 'content');
    assert.equal(backup.lastFailure.contentStage, 'output');
    assert.equal(provider.requests.length, 9);
    writeFileSync(join(runtime, 'pi-model-pending.json'), JSON.stringify({ sessionId: 'models',
      desired: { provider: 'gone', model: 'missing' } }));
    publish('still-active');
    await waitStatus(runtime, s => s.inbox.completed === 7, 'invalid pending model cleared');
    assert.equal(model('get').pending, null);
    assert.equal(provider.requests.at(-1).body.model, 'backup-model');
  } finally {
    await stopChild(supervisor?.child);
    await provider.close();
    workspace?.cleanup();
  }
});
