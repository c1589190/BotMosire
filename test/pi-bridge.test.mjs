import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { cliJson, cliSync, missingPiDependency, setupPiWorkspace, startSupervisor, stopChild, waitFor, waitStatus } from './fixtures/pi-env.mjs';
import { startPiProvider } from './fixtures/pi-provider.mjs';

function sessionEntries(path) {
  return readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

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
  await once(server, 'listening');
  return {
    url: `ws://127.0.0.1:${server.address().port}/`,
    calls,
    async close() {
      for (const client of server.clients) client.terminate();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

test('Pi bridge defers busy batches, runs debug/cancel/tools, hot-reloads plugins, and controls the model/restart',
  { skip: missingPiDependency(), timeout: 120000 }, async () => {
  const provider = await startPiProvider();
  const onebot = await startOneBot(10001);
  let workspace;
  let supervisor;
  try {
    workspace = await setupPiWorkspace(provider.url, { sessionId: 'pi-bridge' });
    provider.requests.length = 0;
    const onebotConfig = join(workspace.root, 'onebot.json');
    writeFileSync(onebotConfig, JSON.stringify({ url: onebot.url, account: '10001' }), { mode: 0o600 });
    writeFileSync(join(workspace.cwd, 'systemprompt.md'), 'BM_CUSTOM_PERSONA');
    writeFileSync(join(workspace.cwd, 'AGENTS.md'), 'BM_WORKSPACE_INSTRUCTIONS');
    supervisor = startSupervisor(workspace, ['--onebot-config', onebotConfig]);
    const initial = await waitStatus(workspace.runtime, s => s.processes?.agent?.ready &&
      s.onebot?.ready && s.inbox?.binding?.key === 'pi:pi-bridge', 'Pi bridge startup');
    assert.equal(initial.inboxDelivery.state, 'active');

    // Busy input stays queued and is never merged into the human or previous batch turn.
    provider.enqueue({ delayMs: 700, text: 'first answer' });
    provider.enqueue({ text: 'second answer' });
    cliSync(workspace.runtime, ['mock', 'publish', 'busy-1', 'first inbox message']);
    const busy = await waitStatus(workspace.runtime, s => s.inbox?.active?.acceptedAt && s.processes?.agent?.report?.busy, 'first busy batch');
    assert.equal(busy.inbox.active.count, 1);
    cliSync(workspace.runtime, ['mock', 'publish', 'busy-2', 'second inbox message']);
    const queued = await waitStatus(workspace.runtime, s => s.inbox?.queued === 1, 'second message queued');
    assert.equal(queued.inbox.active.count, 1, 'second message must not enter the active batch');
    await waitStatus(workspace.runtime, s => s.inbox?.completed === 2, 'both busy batches');
    assert.equal(provider.requests.length, 2);
    const firstPrompt = JSON.stringify(provider.requests[0].body.messages.filter(m => m.role === 'system'));
    assert.match(firstPrompt, /BM_CUSTOM_PERSONA/);
    assert.equal(firstPrompt.match(/BM_WORKSPACE_INSTRUCTIONS/g)?.length, 1);
    assert.doesNotMatch(firstPrompt, /You are a coding assistant running inside pi/);
    assert.doesNotMatch(JSON.stringify(provider.requests[0].body.messages), /second inbox message/);
    assert.match(JSON.stringify(provider.requests[1].body.messages), /second inbox message/);
    const customEntries = sessionEntries(workspace.sessionFile)
      .filter(entry => entry.type === 'custom_message' && entry.customType === 'botmosire-inbox');
    assert.equal(customEntries.length, 2);
    assert.equal(new Set(customEntries.map(entry => entry.details.batchId)).size, 2);

    // Debug questions use the same injection and bm_debug_reply tool.
    provider.enqueue({ toolCalls: [{ id: 'call_debug', name: 'bm_debug_reply',
      args: { requestId: 'pi-debug-1', text: 'Pi is healthy' } }] });
    provider.enqueue({ text: 'Debug answered' });
    const asked = cliJson(workspace.runtime, ['debug', 'ask', '--no-wait', '--request-id', 'pi-debug-1', 'Status?']);
    assert.equal(asked.status, 'PENDING');
    const answer = await waitFor(() => {
      const value = cliJson(workspace.runtime, ['debug', 'get', 'pi-debug-1']);
      return value.status === 'ANSWERED' ? value : undefined;
    }, 'debug answer', 15000);
    assert.equal(answer.answer, 'Pi is healthy');
    await waitStatus(workspace.runtime, s => s.inbox?.completed === 3, 'debug batch completion');

    // Cancellation aborts the active Pi turn and records the terminal outcome.
    provider.enqueue({ delayMs: 15000, text: 'slow answer' });
    cliSync(workspace.runtime, ['mock', 'publish', 'cancel-pi', 'Cancel this turn']);
    await waitStatus(workspace.runtime, s => s.inbox?.active?.acceptedAt && s.processes?.agent?.report?.busy, 'cancel busy');
    assert.deepEqual(cliJson(workspace.runtime, ['harness', 'cancel']), { requested: true });
    const cancelled = await waitStatus(workspace.runtime, s => s.inbox?.completed === 4, 'cancelled batch');
    assert.equal(cancelled.inbox.lastFinished.outcome, 'aborted');

    // Plugin tools are registered, called through the shared dispatcher, and withdrawn on unload.
    const pluginFile = join(workspace.root, 'notify.mjs');
    writeFileSync(pluginFile, `
      export function activate(ctx) {
        return ctx.tools.register({
          name: 'notify', description: 'Publish a notification to the Inbox.',
          inputSchema: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } }, required: ['id', 'text'] },
        }, ({ id, text }) => ctx.inbox.publish({ id, text, delivery: 'record' }));
      }
    `, { mode: 0o600 });
    cliSync(workspace.runtime, ['plugins', 'load', JSON.stringify({ id: 'sample', entry: pluginFile })]);
    await waitStatus(workspace.runtime, s => s.processes?.agent?.report?.tools?.includes('bm_plugin_sample_notify'), 'plugin tool registration');
    provider.enqueue({ toolCalls: [{ id: 'call_plugin', name: 'bm_plugin_sample_notify',
      args: { id: 'plugin-note-1', text: 'from plugin tool' } }] });
    provider.enqueue({ text: 'Plugin called' });
    cliSync(workspace.runtime, ['mock', 'publish', 'plugin-call', 'Call the plugin tool']);
    const pluginDone = await waitStatus(workspace.runtime, s => s.inbox?.completed === 5, 'plugin tool batch');
    const pluginRequest = provider.requests.at(-1).body;
    assert.ok(pluginRequest.messages.some(message => message.role === 'tool' &&
      String(message.content).includes('"duplicate":false')), JSON.stringify(pluginRequest.messages.slice(-2)));
    const pluginTerminal = sessionEntries(workspace.sessionFile).findLast(entry => entry.type === 'custom' &&
      entry.customType === 'botmosire-turn' && entry.data?.batchId === pluginDone.inbox.lastFinished.id);
    assert.ok(pluginTerminal.data.tools.some(tool => tool.name === 'bm_plugin_sample_notify'));
    cliSync(workspace.runtime, ['plugins', 'unload', 'sample']);
    await waitStatus(workspace.runtime, s => !s.processes?.agent?.report?.tools?.includes('bm_plugin_sample_notify'), 'plugin tool withdrawal');
    provider.enqueue({ text: 'After unload' });
    cliSync(workspace.runtime, ['mock', 'publish', 'after-unload', 'After plugin unload']);
    await waitStatus(workspace.runtime, s => s.inbox?.completed === 6, 'after plugin unload');
    assert.equal(provider.requests.at(-1).body.tools.some(tool => tool.function.name === 'bm_plugin_sample_notify'), false);

    // QQ tools use the existing Inbox outbound ledger and send once per operation.
    provider.enqueue({ toolCalls: [
      { id: 'call_send_1', name: 'bm_qq_send', args: { operation: 'pi-qq-op-1', kind: 'private', peer: '10002', text: 'hello qq' } },
      { id: 'call_send_2', name: 'bm_qq_send', args: { operation: 'pi-qq-op-1', kind: 'private', peer: '10002', text: 'hello qq' } },
    ] });
    provider.enqueue({ text: 'QQ sent' });
    cliSync(workspace.runtime, ['mock', 'publish', 'qq-send', 'Send QQ']);
    const qqDone = await waitStatus(workspace.runtime, s => s.inbox?.completed === 7, 'QQ send batch');
    assert.equal(onebot.calls.filter(call => call.action === 'send_private_msg').length, 1);
    const outbound = cliJson(workspace.runtime, ['qq', 'operation-status', 'pi-qq-op-1']);
    assert.equal(outbound.status, 'SENT');
    const qqTerminal = sessionEntries(workspace.sessionFile).findLast(entry => entry.type === 'custom' &&
      entry.customType === 'botmosire-turn' && entry.data?.batchId === qqDone.inbox.lastFinished.id);
    assert.ok(qqTerminal.data.tools.some(tool => tool.operation === 'pi-qq-op-1'));

    // Pi model control uses the native registry and reports DSH-only capabilities clearly.
    const model = cliJson(workspace.runtime, ['harness', 'model', 'get']);
    assert.deepEqual(model.next, { provider: 'mock', model: 'mock-model' });
    const listed = cliJson(workspace.runtime, ['harness', 'model', 'list']);
    assert.ok(listed.groups.some(group => group.provider === 'mock' && group.models.some(item => item.id === 'mock-model')));
    const set = cliJson(workspace.runtime, ['harness', 'model', 'set', '{"provider":"mock","model":"mock-model"}']);
    assert.equal(set.saved, true);
    assert.equal(cliJson(workspace.runtime, ['harness', 'model', 'restore']).next.model, 'mock-model');
    const missing = cliSync(workspace.runtime, ['harness', 'model', 'set', '{"provider":"mock","model":"missing"}']);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /unavailable/);
    const health = cliSync(workspace.runtime, ['harness', 'model', 'health']);
    assert.notEqual(health.status, 0);
    assert.match(health.stderr, /unavailable with the Pi host/);
    const presets = cliSync(workspace.runtime, ['harness', 'preset', 'list']);
    assert.notEqual(presets.status, 0);
    assert.match(presets.stderr, /unavailable with the Pi host/);

    // Self-restart returns an operation ID, finishes the tool turn, then restarts the host.
    const restartId = randomUUID();
    const beforeRestart = cliJson(workspace.runtime, ['status']);
    provider.enqueue({ toolCalls: [{ id: 'call_restart', name: 'bm_harness_lifecycle',
      args: { action: 'restart', requestId: restartId } }] });
    provider.enqueue({ text: 'Restart requested' });
    cliSync(workspace.runtime, ['mock', 'publish', 'self-restart', 'Restart after this tool']);
    const requested = await waitStatus(workspace.runtime, s => s.inbox?.completed === 8, 'restart tool batch');
    assert.equal(requested.inbox.lastFinished.outcome, 'completed');
    const restarted = await waitStatus(workspace.runtime, s => s.processes?.agent?.ready &&
      s.processes.agent.generation !== beforeRestart.processes.agent.generation, 'Pi restart', 30000);
    assert.notEqual(restarted.processes.agent.pid, beforeRestart.processes.agent.pid);
    const operation = cliJson(workspace.runtime, ['harness', 'operation', restartId]);
    assert.equal(operation.state, 'SUCCEEDED');
    assert.equal(operation.generation, restarted.processes.agent.generation);
    const toolResult = sessionEntries(workspace.sessionFile).findLast(entry => entry.type === 'message' &&
      entry.message?.role === 'toolResult' && entry.message?.toolName === 'bm_harness_lifecycle');
    assert.match(JSON.stringify(toolResult.message.content), /QUEUED/);
    provider.enqueue({ text: 'After restart' });
    cliSync(workspace.runtime, ['mock', 'publish', 'after-restart', 'After external restart']);
    await waitStatus(workspace.runtime, s => s.inbox?.completed === 9, 'delivery after restart');

    const maintenance = randomUUID();
    writeFileSync(join(workspace.runtime, 'maintenance.json'), JSON.stringify({ id: maintenance, until: Date.now() + 45000 }));
    const drained = await waitStatus(workspace.runtime, s => s.maintenance?.draining === false, 'idle Pi maintenance');
    assert.notEqual(cliSync(workspace.runtime, ['--reload-upgrade-bridge', randomUUID()]).status, 0);
    cliJson(workspace.runtime, ['--reload-upgrade-bridge', maintenance], { timeout: 30000 });
    const upgraded = await waitStatus(workspace.runtime, s => s.processes.agent.ready &&
      s.processes.agent.generation !== drained.processes.agent.generation, 'upgrade Pi bridge');
    assert.equal(upgraded.processes.source.pid, drained.processes.source.pid);
    assert.equal(upgraded.processes.agent.report.bridgeVersion, upgraded.version);
    assert.equal(upgraded.processes.agent.report.sessionId, workspace.sessionId);
  } finally {
    await stopChild(supervisor?.child);
    await onebot.close();
    await provider.close();
    workspace?.cleanup();
  }
});
