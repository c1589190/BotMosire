import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/dsh-web.mjs', import.meta.url));

test('operator debug questions reach the bound DSH session and persist replies', { timeout: 25000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'botmosire-debug-test-'));
  const home = join(root, 'home');
  const runtime = join(root, 'runtime');
  const bin = join(root, 'bin');
  const busy = join(home, 'busy');
  const events = join(home, 'mock-events.json');
  for (const dir of [home, bin]) mkdirSync(dir, { mode: 0o700 });
  symlinkSync(fixture, join(bin, 'dsh'));
  writeFileSync(busy, '');

  function launch(args, data) {
    const call = mkdtempSync(join(root, 'call-'));
    const stdout = join(call, 'out');
    const stderr = join(call, 'err');
    const output = openSync(stdout, 'w');
    const diagnostics = openSync(stderr, 'w');
    let input = 'ignore';
    try {
      if (data) {
        const path = join(call, 'in');
        writeFileSync(path, JSON.stringify(data) + '\n');
        input = openSync(path, 'r');
      }
      const child = spawn(process.execPath, [cli, '--data-dir', runtime, ...args], {
        stdio: [input, output, diagnostics], env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      return { child, stdout, stderr };
    } finally {
      if (input !== 'ignore') closeSync(input);
      closeSync(output);
      closeSync(diagnostics);
    }
  }

  async function call(args, data, error) {
    const { child, stdout, stderr } = launch(args, data);
    try {
      const [code] = await once(child, 'exit', { signal: AbortSignal.timeout(10000) });
      if (error) {
        assert.equal(code, 1);
        assert.match(readFileSync(stderr, 'utf8'), error);
        return;
      }
      assert.equal(code, 0, readFileSync(stderr, 'utf8'));
      return JSON.parse(readFileSync(stdout, 'utf8'));
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }

  function sessionMessages() {
    if (!existsSync(events)) return [];
    return JSON.parse(readFileSync(events, 'utf8')).filter(event => event.type === 'user/message');
  }

  async function statusWhen(predicate) {
    const path = join(runtime, 'status.json');
    for (let i = 0; i < 140; i++) {
      if (existsSync(path)) {
        const status = JSON.parse(readFileSync(path, 'utf8'));
        if (predicate(status)) return status;
      }
      await delay(50);
    }
    assert.fail('Timed out waiting for status');
  }

  const run = ['run', '--dsh-home', home, '--dsh-session', 'native-debug-session'];
  let owner = launch(run).child;
  async function stopOwner() {
    if (owner.exitCode !== null || owner.signalCode !== null) return;
    const stopped = once(owner, 'exit', { signal: AbortSignal.timeout(6000) });
    owner.kill('SIGTERM');
    try { assert.deepEqual(await stopped, [0, null]); }
    finally { if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL'); }
  }

  const ask = (id, question, seconds, noWait = true) => call(['debug', 'ask', '--request-id', id,
    '--timeout', String(seconds), ...(noWait ? ['--no-wait'] : []), question]);
  const reply = async (id, text) => (await call(['--mcp-stdio'], {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'debug_reply', arguments: { requestId: id, text } },
  })).result;

  try {
    const initial = await statusWhen(s => s.processes.agent?.ready && s.processes.agent.report.busy);
    const expired = await ask('rq-expired', 'This must not reach DSH', 2);
    assert.equal(expired.status, 'PENDING');
    await statusWhen(s => s.inbox?.active?.count === 1);
    assert.equal((await call(['debug', 'get', '--wait', expired.requestId])).status, 'EXPIRED');
    await statusWhen(s => s.inbox?.lastFinished?.outcome === 'expired');
    assert.deepEqual(sessionMessages(), []);
    assert.equal((await reply(expired.requestId, 'too late')).isError, true);

    const waiting = ask('rq-live', '请报告当前会话状态', 15, false);
    await statusWhen(s => s.inbox?.active?.count === 1);
    const repeated = await ask('rq-live', '请报告当前会话状态', 15);
    assert.equal(repeated.status, 'PENDING');
    await call(['debug', 'ask', '--no-wait', '--request-id', 'rq-live', 'other'], undefined, /already used/);
    assert.deepEqual(await call(['qq', 'recent']), []);
    process.kill(initial.processes.agent.pid, 'SIGKILL');
    await statusWhen(s => s.processes.agent?.ready && s.processes.agent.generation !== initial.processes.agent.generation);
    rmSync(busy);
    await statusWhen(s => s.inbox?.active?.acceptedAt);
    const [injected] = sessionMessages();
    assert.equal(sessionMessages().length, 1);
    assert.equal(injected.data.source.kind, 'botmosire-inbox');
    const prompt = JSON.parse(injected.data.content[0].text);
    assert.equal(prompt.requestId, 'rq-live');
    assert.equal(prompt.question, '请报告当前会话状态');
    assert.match(prompt.instructions, /debug_reply/);

    const answer = await reply(prompt.requestId, '原会话已恢复');
    assert.equal(answer.isError, undefined);
    assert.deepEqual(await reply(prompt.requestId, '原会话已恢复'), answer);
    assert.equal((await reply(prompt.requestId, '不能覆盖')).isError, true);
    const answered = await waiting;
    assert.equal(answered.status, 'ANSWERED');
    assert.equal(answered.answer, '原会话已恢复');
    writeFileSync(join(home, 'finish'), '');
    await statusWhen(s => s.inbox?.lastFinished?.outcome === 'completed');

    await stopOwner();
    assert.deepEqual(await call(['debug', 'get', prompt.requestId]), answered);
    owner = launch(run).child;
    await statusWhen(s => s.instance !== initial.instance && s.processes.agent?.ready);
    assert.deepEqual(await call(['debug', 'get', prompt.requestId]), answered);
    const history = await call(['--mcp-stdio'], {
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'debug_history', arguments: { limit: 1 } },
    });
    const summaries = JSON.parse(history.result.content[0].text);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].questionPreview, '请报告当前会话状态');
    assert.equal(summaries[0].answerPreview, '原会话已恢复');
    assert.deepEqual((await call(['debug', 'list'])).map(request => request.status), ['ANSWERED', 'EXPIRED']);
    assert.equal(sessionMessages().length, 1);
  } finally {
    try { await stopOwner(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
});
