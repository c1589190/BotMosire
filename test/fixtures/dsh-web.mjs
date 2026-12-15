#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

if (process.env.NODE_PATH) throw new Error('DSH inherited the previous host module path');
const patch = process.argv[process.argv.indexOf('--patch') + 1];
const { name, config } = JSON.parse(readFileSync(patch, 'utf8'))[0].insert[0];
const { apply } = await import(name);
const events = join(process.env.DSH_HOME, 'mock-events.json');
const log = existsSync(events) ? JSON.parse(readFileSync(events, 'utf8')) : [];
const busy = join(process.env.DSH_HOME, 'busy');
const end = join(process.env.DSH_HOME, 'finish');
let active;
let preset;
let server;
const disposers = [];

function append(type, data) {
  log.push({ seq: log.length, type, data, surface: 'current', time: Date.now() });
  writeFileSync(events, JSON.stringify(log));
}

let turn;
const session = { id: config.sessionId, get seq() { return log.length; } };
const agent = {
  session,
  ctx: {},
  get status() { return turn !== undefined || existsSync(busy) ? 'running' : 'idle'; },
  followup(input) {
    if (this.status !== 'idle') throw new Error('Session is busy');
    turn = log.length + 1;
    append('turn/start', { turn });
    append('user/message', input);
  },
  cancel() { finish('aborted'); },
};
function finish(kind) {
  if (turn === undefined) return;
  append('turn/end', { turn, reason: { kind } });
  turn = undefined;
}
const timer = setInterval(() => { if (existsSync(end)) finish('completed'); }, 50);
apply({
  effect(setup) { disposers.push(setup()); },
  agents: {
    get: () => active,
    async resume({ setup }) {
      await setup({}, agent);
      active = agent;
      return { agent, async dispose() { active = undefined; } };
    },
  },
  agentPresets: {
    presetForSession() { return 'standard'; },
    async mount(_ctx, id) { preset = id === 'fails-after-restart' ? 'standard' : id; },
    composedPreset() { return preset; },
    async list() { return [{ id: 'standard' }, { id: 'cordis' }, { id: 'fails-after-restart' }, { id: 'broken', broken: 'fixture' }]; },
  },
  sessions: { async flush() { return typeof preset === 'string'; } },
  sessionQuery: {
    async listEvents() { return log; },
    async readEvent({ seq }) { return { target: log[seq] }; },
  },
  mcpManager: {
    register(name, options) {
      server = { name, status: { state: 'connected' } };
      writeFileSync(join(process.env.DSH_HOME, 'mcp-registration.json'), JSON.stringify(options));
      return () => { server = undefined; };
    },
    list() { return server ? [server] : []; },
  },
}, config);
process.once('SIGTERM', async () => {
  clearInterval(timer);
  await Promise.all(disposers.map(dispose => dispose()));
});
