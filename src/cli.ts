#!/usr/bin/env node
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { readStatus, submit, validateCommand } from './control.js';
import { runDebug } from './debug-cli.js';
import { serveMcp } from './mcp.js';
import { supervise } from './supervisor.js';
import { version } from './version.js';
import { roles, runWorker, type Role } from './worker.js';

const help = `
botmosire --version
botmosire [--data-dir DIR] run [--manual-agent]
botmosire [--data-dir DIR] run --dsh-session ID [--dsh-home DIR] [--dsh-profile NAME] [--dsh-port PORT]
botmosire [--data-dir DIR] status
botmosire [--data-dir DIR] debug ask [--request-id ID] [--timeout SECONDS] [--no-wait] QUESTION
botmosire [--data-dir DIR] debug get [--wait] ID | list [--limit LIMIT]
botmosire [--data-dir DIR] inbox panel [LIMIT] | ack REVISION
botmosire [--data-dir DIR] run --onebot-config FILE [DSH options]
botmosire [--data-dir DIR] qq recent [LIMIT] | directories | reply OPERATION SEQUENCE TEXT | send OPERATION private|group PEER TEXT
botmosire [--data-dir DIR] qq history ACCOUNT private|group PEER [--before SEQUENCE | --after SEQUENCE] [--limit N]
botmosire [--data-dir DIR] qq quote SEQUENCE [CONTEXT]
botmosire [--data-dir DIR] qq image SEQUENCE SEGMENT [--node INDEX --image-segment INDEX] [--part N]
botmosire [--data-dir DIR] qq forward SEQUENCE SEGMENT [--offset N] [--limit N]
botmosire [--data-dir DIR] mock publish EVENT_ID MESSAGE
botmosire [--data-dir DIR] mock tool mock.info
botmosire [--data-dir DIR] mock agent-start | agent-stop | finish
`.trim();

function qqCommand(action: string, args: string[]): unknown[] {
  if (action === 'history') {
    const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
      before: { type: 'string' }, after: { type: 'string' }, limit: { type: 'string' },
    } });
    if (positionals.length !== 3) throw new Error('Expected qq history ACCOUNT private|group PEER');
    const [account, kind, peer] = positionals;
    return ['qq-history', { account, kind, peer, before: optionalNumber(values.before), after: optionalNumber(values.after),
      limit: optionalNumber(values.limit) }];
  }
  if (action === 'image' || action === 'forward') {
    const { positionals, values } = parseArgs({ args, allowPositionals: true, options: action === 'image' ? {
      node: { type: 'string' }, 'image-segment': { type: 'string' }, part: { type: 'string' },
    } : { offset: { type: 'string' }, limit: { type: 'string' } } });
    if (positionals.length !== 2) throw new Error(`Expected qq ${action} SEQUENCE SEGMENT`);
    const [sequence, segment] = positionals.map(Number);
    return [`qq-${action}`, { sequence, segment, node: optionalNumber(values.node), part: optionalNumber(values.part),
      imageSegment: optionalNumber(values['image-segment']), offset: optionalNumber(values.offset), limit: optionalNumber(values.limit) }];
  }
  if (action === 'recent' && args.length <= 1) return ['qq-recent', Number(args[0] ?? 10)];
  if (action === 'quote' && args.length <= 2) return ['qq-quote', Number(args[0]), Number(args[1] ?? 3)];
  if (action === 'reply' && args.length === 3) return ['qq-reply', args[0], Number(args[1]), args[2]];
  return [`qq-${action}`, ...args];
}

function optionalNumber(value: unknown): number | undefined {
  return value === undefined ? undefined : Number(value);
}

async function main(args: string[]): Promise<void> {
  let data = process.env.BOTMOSIRE_DATA_DIR ?? '.botmosire';
  if (args[0] === '--data-dir') {
    if (!args[1] || args[1].startsWith('--')) throw new Error('--data-dir needs a path');
    data = args[1];
    args = args.slice(2);
  }
  const dir = resolve(data);
  if (!args.length || args[0] === '--help' || args[0] === '-h') {
    console.log(help);
    return;
  }
  if (args.length === 1 && (args[0] === '--version' || args[0] === '-V')) {
    console.log(version);
    return;
  }
  const [action, arg] = args;
  if (action === '--worker' && process.send && roles.includes(arg as Role)) {
    runWorker(arg as Role, dir, args[2]);
    return;
  }
  if (action === 'run') {
    const { values } = parseArgs({ args: args.slice(1), options: {
      'manual-agent': { type: 'boolean' }, 'dsh-session': { type: 'string' },
      'dsh-home': { type: 'string' }, 'dsh-profile': { type: 'string' }, 'dsh-port': { type: 'string' },
      'onebot-config': { type: 'string' },
    } });
    const sessionId = values['dsh-session'];
    const port = Number(values['dsh-port'] ?? 3080);
    if (sessionId !== undefined && (!sessionId.trim() || sessionId === 'mock-session' || values['manual-agent'])) {
      throw new Error('DSH requires a native session ID and cannot use --manual-agent');
    }
    if (sessionId === undefined && Object.keys(values).some(key => key.startsWith('dsh-'))) {
      throw new Error('DSH options require --dsh-session');
    }
    const profile = values['dsh-profile'] ?? 'web';
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(profile) || !Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error('Invalid DSH profile or port');
    }
    await supervise(dir, process.argv[1], values['manual-agent'] === true, sessionId ? {
      sessionId, profile, port, home: resolve(values['dsh-home'] ?? resolve(dir, 'dsh-home')),
    } : undefined, values['onebot-config'] ? resolve(values['onebot-config']) : undefined);
    return;
  }
  if (action === '--mcp-stdio' && args.length === 1) {
    await serveMcp(dir);
    return;
  }
  if (action === 'status' && args.length === 1) {
    console.log(JSON.stringify(readStatus(dir), null, 2));
    return;
  }
  if (action === 'debug') {
    console.log(JSON.stringify(await runDebug(dir, args.slice(1)), null, 2));
    return;
  }
  if (action === 'mock') {
    console.log(JSON.stringify(await submit(dir, validateCommand(args.slice(1))), null, 2));
    return;
  }
  if (action === 'inbox' && (arg === 'panel' || arg === 'ack') && args.length <= 3) {
    const input = arg === 'panel' ? ['inbox-panel', Number(args[2] ?? 20)] : ['inbox-ack', args[2]];
    console.log(JSON.stringify(await submit(dir, validateCommand(input)), null, 2));
    return;
  }
  if (action === 'qq' && arg) {
    console.log(JSON.stringify(await submit(dir, validateCommand(qqCommand(arg, args.slice(2)))), null, 2));
    return;
  }
  throw new Error(`Invalid command\n${help}`);
}

main(process.argv.slice(2)).catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
