import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { DshRuntime } from '../dist/dsh.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const fixture = new URL('./fixtures/dsh-web.mjs', import.meta.url);
const run = promisify(execFile);
const statusAt = dir => existsSync(join(dir, 'status.json')) ? JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')) : {};

async function until(check, message, timeout = 9000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const ready = check();
    if (ready) return ready;
    await delay(45);
  }
  assert.fail(message);
}

async function close(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit');
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 6500);
  try { await exit; } finally { clearTimeout(timer); }
}

test('runtime accepts external notifications and hot plugins, reports metrics and replies to trusted QQ while DSH is down',
  { timeout: 35000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'bm-extensions-'));
    const home = join(root, 'home');
    const data = join(root, 'data');
    const bin = join(root, 'bin');
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(bin);
    const held = join(home, 'hold');
    writeFileSync(join(bin, 'dsh'), `#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
while (existsSync(${JSON.stringify(held)})) await delay(40);
await import(${JSON.stringify(fixture.href)});
`, { mode: 0o755 });
    const provider = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(provider, 'listening');
    const operations = [];
    let socket;
    provider.on('connection', connection => {
      socket = connection;
      connection.on('message', bytes => {
        const request = JSON.parse(bytes);
        operations.push(request);
        const data = request.action === 'get_login_info' ? { user_id: 111 } :
          request.action === 'send_private_msg' ? { message_id: 900 + operations.length } : {};
        socket.send(JSON.stringify({ echo: request.echo, status: 'ok', retcode: 0, data }));
      });
    });
    const config = join(root, 'onebot.json');
    writeFileSync(config, JSON.stringify({ url: 'ws://127.0.0.1:' + provider.address().port,
      account: '111', peers: ['private:333'] }), { mode: 0o600 });
    const env = { ...process.env, PATH: bin + ':' + process.env.PATH };
    const cmd = async (...argv) => JSON.parse((await run(process.execPath, [cli, '--data-dir', data, ...argv], { env })).stdout);
    async function mcp(method, params) {
      const child = spawn(process.execPath, [cli, '--data-dir', data, '--mcp-stdio'], { stdio: ['pipe', 'pipe', 'inherit'] });
      let stdout = '';
      child.stdout.on('data', value => { stdout += value; });
      child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n');
      const [code] = await once(child, 'close');
      assert.equal(code, 0);
      const { result } = JSON.parse(stdout);
      if (method === 'tools/list') return result.tools.map(tool => tool.name);
      assert.equal(result.isError, undefined, JSON.stringify(result));
      return JSON.parse(result.content[0].text);
    }
    const call = (name, args) => mcp('tools/call', { name, arguments: args });
    const status = () => statusAt(data);
    const publish = (id, sender, message) => socket.send(JSON.stringify({
      post_type: 'message', message_type: 'private', self_id: 111, user_id: sender, message_id: id, message,
    }));
    const owner = spawn(process.execPath, [cli, '--data-dir', data, 'run', '--dsh-home', home,
      '--dsh-session', 'extension-session', '--onebot-config', config], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let errorOutput = '';
    owner.stderr.on('data', text => { errorOutput += text; });
    try {
      const first = await until(() => status().onebot?.ready && status().processes.agent?.ready && status(), 'fixture starts');
      await until(() => status().metrics?.processes.source.rssBytes > 0, 'first process sample');
      assert.ok((await call('metrics', { limit: 1 })).sample.processes.supervisor.rssBytes > 0);
      const settings = await call('bm_config', { action: 'get', scope: 'debug' });
      await call('bm_config', { action: 'update', scope: 'debug',
        expectedRevision: settings.revision, patch: { trustedUsers: [{ account: '111', user: '222' }] } });

      writeFileSync(held, '');
      process.kill(first.processes.agent.pid, 'SIGKILL');
      await until(() => status().processes.agent?.ready === false, 'DSH unavailable');
      publish(1, 222, '/debug');
      const reply = await until(() => operations.find(entry => entry.action === 'send_private_msg'), 'direct status without DSH');
      assert.equal(reply.params.user_id, 222);
      assert.match(reply.params.message[0].data.text, /BotMosire.*\nDSH (已停机|桥接未就绪或失联).*\nOneBot 在线.*\n资源采样/s);
      publish(1, 222, '/debug');
      publish(2, 222, 'ordinary message outside peer scope');
      await call('bm_config', { action: 'update', scope: 'debug', patch: { trustedUsers: [] } });
      publish(3, 222, '/debug');
      await delay(250);
      assert.equal(operations.filter(entry => entry.action === 'send_private_msg').length, 1);
      assert.equal(status().inbox.queued, 0);

      const avatar = join(root, 'avatar.png');
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==';
      writeFileSync(avatar, Buffer.from(png, 'base64'));
      const edit = { operation: 'fixture-avatar', account: '111', action: 'set_qq_avatar', params: { file: avatar } };
      const receipt = await call('qq_manage', edit);
      assert.equal(receipt.status, 'APPLIED');
      assert.match(receipt.parts[0].data.sha256, /^[a-f0-9]{64}$/);
      assert.deepEqual(await call('qq_manage', edit), receipt);
      assert.deepEqual(operations.filter(entry => entry.action === 'set_qq_avatar').map(entry => entry.params),
        [{ file: 'base64://' + png }]);

      const token = 'fixture-web-token-secret';
      const secondToken = 'fixture-second-token-secret';
      const httpSetup = join(root, 'http.json');
      writeFileSync(httpSetup, JSON.stringify({ id: 'web', entry: 'inbox-http', config: { port: 0, publishers: [
        { id: 'site', token }, { id: 'second', token: secondToken, delivery: 'record' },
      ] } }), { mode: 0o600 });
      const web = await cmd('plugins', 'load', '@' + httpSetup);
      assert.equal(web.ready, true);
      assert.ok(!JSON.stringify(await cmd('plugins', 'list')).includes(token));
      const endpoint = 'http://127.0.0.1:' + web.report.port + web.report.endpoint;
      const post = (authorization, body) => fetch(endpoint, {
        method: 'POST', headers: { authorization: 'Bearer ' + authorization, 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(3000),
      });
      assert.equal((await post('unsupported-web-token', { id: 'fix', text: 'notice' })).status, 401);
      const body = { id: 'web-1', text: 'offline web notification' };
      assert.equal((await post(token, { ...body, delivery: 'record' })).status, 400);
      const firstPost = await post(token, body);
      assert.equal(firstPost.status, 202);
      const firstReceipt = await firstPost.json();
      assert.deepEqual(await (await post(token, body)).json(), { ...firstReceipt, duplicate: true });
      const second = await (await post(secondToken, body)).json();
      assert.notEqual(second.sequence, firstReceipt.sequence);
      await cmd('plugins', 'unload', 'web');
      await assert.rejects(post(token, body));
      assert.equal((await cmd('inbox', 'panel', '--source', 'plugin:web:site')).entries.length, 1);

      const helper = join(root, 'value.mjs');
      const entry = join(root, 'listener.mjs');
      writeFileSync(helper, 'export default "v1";\n');
      writeFileSync(entry, `import version from './value.mjs';
export function activate(ctx) {
  const unsubscribe = ctx.onebot.subscribe(async event => {
    if (event.text === 'fixture-event') {
      await ctx.inbox.publish({ id: event.id, text: version + ' copy', delivery: 'digest' });
    }
  });
  const unregister = ctx.tools.register({
    name: 'check', description: 'Check plugin health',
    inputSchema: { type: 'object', properties: { clear: { type: 'boolean' } }, required: [] },
  }, async args => {
    const source = await ctx.onebot.call('qq_source_status');
    const panel = await ctx.inbox.panel({ limit: 10, source: 'plugin:notify' });
    const confirmation = args.clear && await ctx.inbox.ack({ sequences: panel.entries.map(event => event.sequence) });
    return { version, account: source.account, count: panel.entries.length, confirmation };
  });
  return () => { unregister(); unsubscribe(); };
}
`);
      assert.equal((await call('plugins', { action: 'load', id: 'notify', entry })).ready, true);
      assert.ok((await mcp('tools/list')).includes('plugin_notify_check'));
      assert.deepEqual(await call('plugin_notify_check', {}), { version: 'v1', account: '111', count: 0 });
      publish(4, 333, 'fixture-event');
      publish(4, 333, 'fixture-event');
      await until(() => status().inbox.queued === 3, 'one event and one plugin publication');
      const checked = await call('plugin_notify_check', { clear: true });
      assert.equal(checked.count, 1);
      assert.equal(checked.confirmation.acknowledged.length, 1);
      writeFileSync(helper, 'export default "v2";\n');
      await cmd('plugins', 'reload', 'notify');
      assert.equal((await call('plugin_notify_check', {})).version, 'v2');
      await assert.rejects(cmd('plugins', 'reload', JSON.stringify({ id: 'notify', entry: join(root, 'missing.mjs') })));
      assert.equal((await call('plugin_notify_check', {})).version, 'v2');
      await call('plugins', { action: 'unload', id: 'notify' });
      assert.ok(!(await mcp('tools/list')).includes('plugin_notify_check'));

      rmSync(held);
      writeFileSync(join(home, 'finish'), '');
      await until(() => status().processes.agent?.ready && status().inbox.completed > 0, 'same DSH session consumes backlog');
      const log = JSON.parse(readFileSync(join(home, 'mock-events.json'), 'utf8'));
      const text = log.filter(event => event.type === 'user/message').flatMap(event => event.data.content);
      assert.equal(text.filter(part => part.text?.includes(body.text)).length, 1);
      assert.equal(status().processes.agent.report.sessionId, 'extension-session');
      await until(() => JSON.parse(readFileSync(join(data, 'metrics.json'), 'utf8')).samples
        .some(sample => sample.timings.ingest?.count > 0), 'durable ingest time is sampled');
      assert.ok((await cmd('metrics', '2')).recent.length >= 2);
    } catch (error) {
      if (errorOutput) console.error(errorOutput);
      throw error;
    } finally {
      await close(owner);
      for (const client of provider.clients) client.terminate();
      await new Promise(resolve => provider.close(resolve));
      rmSync(root, { recursive: true, force: true });
    }
  });

test('DSH supervision distinguishes a busy bridge from persistent heartbeat loss and respects maintenance',
  { timeout: 16000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'bm-dsh-stale-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    symlinkSync(fileURLToPath(fixture), join(bin, 'dsh'));
    const originalPath = process.env.PATH;
    process.env.PATH = bin + ':' + originalPath;
    let runtime;
    try {
      const home = join(root, 'home');
      mkdirSync(home, { mode: 0o700 });
      writeFileSync(join(home, 'busy'), '');
      runtime = new DshRuntime(root, { home, profile: 'web', port: 0, sessionId: 'stale-session' }, cli);
      runtime.tick();
      const initial = await until(() => runtime.report()?.busy && runtime.status(), 'busy bridge reports healthy');
      runtime.tick(true);
      assert.equal(runtime.pid, initial.pid);
      process.kill(initial.pid, 'SIGSTOP');
      const future = Date.now() + 65000;
      await delay(100);
      runtime.tick(false, future);
      assert.equal(runtime.status().recovery.count, 0);
      runtime.tick(true, future);
      assert.equal(runtime.status().recovery.count, 1);
      await until(() => runtime.pid === null && runtime.status().recovery.active === false, 'stopped bridge is recovered');
      await delay(2100);
      runtime.tick();
      const recovered = await until(() => runtime.report()?.ready && runtime.status(), 'bridge comes back');
      assert.notEqual(recovered.generation, initial.generation);
      assert.equal(recovered.report.sessionId, 'stale-session');
    } finally {
      await runtime?.stop();
      process.env.PATH = originalPath;
      rmSync(root, { recursive: true, force: true });
    }
  });
