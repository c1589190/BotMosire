#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { readStatus, submit, validateCommand } from './control.js';
import { readMetrics } from './runtime-metrics.js';
import { runDebug } from './debug-cli.js';
import { readModelHealth } from './model-recovery.js';
import { serveMcp } from './mcp.js';
import { supervise } from './supervisor.js';
import { runUpgrade } from './upgrade.js';
import { readDshOperation } from './dsh-operations.js';
import { readPiOperation } from './pi.js';
import { importBma3Memory } from './memory-sqlite.js';
import { version } from './version.js';
import { roles, runWorker, type Role } from './worker.js';

const help = `
botmosire --version
botmosire [--data-dir DIR] run [--manual-agent]
botmosire [--data-dir DIR] run --dsh-session ID [--dsh-home DIR] [--dsh-profile NAME] [--dsh-port PORT]
botmosire [--data-dir DIR] run --pi-session FILE [--pi-bin PATH] [--pi-cwd DIR] [--pi-agent-dir DIR] [--pi-extension FILE]
botmosire [--data-dir DIR] pi attach
botmosire [--data-dir DIR] status | metrics [SAMPLES]
botmosire [--data-dir DIR] plugins list | load JSON|@FILE | reload ID|JSON|@FILE | unload ID
botmosire [--data-dir DIR] config get|describe|reset SCOPE [REVISION]
botmosire [--data-dir DIR] config update SCOPE JSON|@FILE [REVISION]
botmosire [--data-dir DIR] harness restart [REQUEST_ID] | cancel | operation OPERATION_ID
botmosire [--data-dir DIR] harness preset list | use PRESET [REQUEST_ID] | reset [REQUEST_ID]
botmosire [--data-dir DIR] harness model get | list [PROVIDER] | set JSON | restore [--immediate]
botmosire [--data-dir DIR] harness model health | policy JSON | resume
botmosire [--data-dir DIR] upgrade check | host-prepare HOST_VERSION NODE [PLUGINS_JSON] | host-switch ID | host-rollback
botmosire [--data-dir DIR] upgrade prepare TAG SHA256 [--archive FILE] | runtime TAG | bridge TAG | bundle TAG | status [ID]
botmosire [--data-dir DIR] debug ask [--request-id ID] [--timeout SECONDS] [--no-wait] QUESTION
botmosire [--data-dir DIR] debug get [--wait] ID | list [--limit LIMIT]
botmosire [--data-dir DIR] memory write|search|view|rate|context [JSON]
botmosire [--data-dir DIR] memory import-bma3 MEMORY_DB
botmosire [--data-dir DIR] inbox delivery status|resume [EXPECTED_JSON]
botmosire [--data-dir DIR] inbox panel [LIMIT] [--source SOURCE] [--kind private|group] [--peer PEER] [--batch ID] [--priority immediate|low] [--mentions] [--cursor CURSOR]
botmosire [--data-dir DIR] inbox ack REVISION [--sequences LIST] [--indices LIST] [--range-from N] [--range-to N]
botmosire [--data-dir DIR] inbox ack --sequences LIST
botmosire [--data-dir DIR] inbox ack-scope --through SEQUENCE [--source SOURCE] [--kind private|group] [--peer PEER] [--batch ID] [--priority immediate|low] [--mentions]
botmosire [--data-dir DIR] run --onebot-config FILE [--low-priority-interval SECONDS|off] [DSH options]
botmosire [--data-dir DIR] qq recent [LIMIT] [--view full|compact] | directories | reply OPERATION SEQUENCE TEXT | send OPERATION private|group PEER TEXT [--sticker TAG|--no-sticker]
botmosire [--data-dir DIR] qq capabilities | source-status | operation-status OPERATION | recall OPERATION SEQUENCE
botmosire [--data-dir DIR] qq message JSON | send-forward JSON | upload-file JSON | manage JSON | request-decide JSON
botmosire [--data-dir DIR] qq read TOOL JSON | message-get SEQUENCE [--view full|compact] [--context 0..10] | mentions [JSON] | search [JSON] | signals [JSON]
  JSON for mentions/search/read qq_remote_history/forward: view=full (default) or compact chat text. Do not combine with search compact:true.
botmosire [--data-dir DIR] qq history ACCOUNT private|group PEER [--before SEQUENCE | --after SEQUENCE] [--limit N] [--view full|compact]
botmosire [--data-dir DIR] qq quote SEQUENCE [CONTEXT] [--view full|compact]
botmosire [--data-dir DIR] qq image|file|forward JSON
botmosire [--data-dir DIR] qq sticker-save|sticker-search|sticker-manage|sticker-send JSON
botmosire [--data-dir DIR] qq image SEQUENCE SEGMENT [--node INDEX --image-segment INDEX] [--part N] [--split auto|preview|never]
botmosire [--data-dir DIR] qq forward SEQUENCE SEGMENT [--offset N] [--limit N] [--view full|compact]
botmosire [--data-dir DIR] qq voice SEQUENCE SEGMENT | transcribe SEQUENCE SEGMENT
botmosire [--data-dir DIR] qq file SEQUENCE SEGMENT [--node INDEX --image-segment INDEX] | provider-transcribe SEQUENCE SEGMENT
botmosire [--data-dir DIR] mock publish EVENT_ID MESSAGE
botmosire [--data-dir DIR] mock tool mock.info
botmosire [--data-dir DIR] mock agent-start | agent-stop | finish
`.trim();

function qqCommand(action: string, args: string[]): unknown[] {
  if (['message', 'mentions', 'search', 'signals'].includes(action) && args.length <= 1) return [`qq-${action}`, JSON.parse(args[0] ?? '{}')];
  if ((action === 'manage' || action === 'request-decide' || action === 'upload-file' || action === 'message-action') && args.length === 1) return [`qq-${action}`, JSON.parse(args[0])];
  if (action === 'read' && args.length === 2) return ['qq-read', { ...JSON.parse(args[1]), tool: args[0] }];
  if (action === 'message-get' || action === 'recent' || action === 'quote') {
    const { positionals: pos, values } = parseArgs({ args, allowPositionals: true, options: {
      view: { type: 'string' }, context: { type: 'string' },
    } });
    if (values.context !== undefined && (action !== 'message-get' || !/^\d+$/.test(values.context))) {
      throw new Error(`Invalid qq ${action} context`);
    }
    if (action === 'message-get' && pos.length === 1) {
      return ['qq-message-get', Number(pos[0]), values.view, optionalNumber(values.context)];
    }
    if (action === 'recent' && pos.length <= 1) return ['qq-recent', Number(pos[0] ?? 10), values.view];
    if (action === 'quote' && pos.length >= 1 && pos.length <= 2) return ['qq-quote', Number(pos[0]), Number(pos[1] ?? 3), values.view];
    throw new Error(`Invalid qq ${action} arguments`);
  }
  if (action.startsWith('sticker-') && args.length === 1) return [`qq-${action}`, JSON.parse(args[0])];
  if (action === 'send-forward' && args.length === 1) return ['qq-send-forward', JSON.parse(args[0])];
  if (action === 'recall' && args.length === 2) return ['qq-recall', args[0], Number(args[1])];

  if (action === 'history') {
    const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
      before: { type: 'string' }, after: { type: 'string' }, limit: { type: 'string' }, view: { type: 'string' },
    } });
    if (positionals.length !== 3) throw new Error('Expected qq history ACCOUNT private|group PEER');
    const [account, kind, peer] = positionals;
    return ['qq-history', { account, kind, peer, view: values.view, before: optionalNumber(values.before), after: optionalNumber(values.after),
      limit: optionalNumber(values.limit) }];
  }
  if (action === 'image' || action === 'file' || action === 'forward') {
    if (args.length === 1 && args[0].trimStart().startsWith('{')) return [`qq-${action}`, JSON.parse(args[0])];
    const { positionals, values } = parseArgs({ args, allowPositionals: true, options: action !== 'forward' ? {
      node: { type: 'string' }, 'image-segment': { type: 'string' }, part: { type: 'string' }, split: { type: 'string' },
    } : { offset: { type: 'string' }, limit: { type: 'string' }, view: { type: 'string' } } });
    if (positionals.length !== 2) throw new Error(`Expected qq ${action} SEQUENCE SEGMENT`);
    const [sequence, segment] = positionals.map(Number);
    return [`qq-${action}`, { sequence, segment, node: optionalNumber(values.node), part: optionalNumber(values.part),
      imageSegment: optionalNumber(values['image-segment']), split: values.split,
      offset: optionalNumber(values.offset), limit: optionalNumber(values.limit), view: values.view }];
  }
  if ((action === 'voice' || action === 'transcribe' || action === 'provider-transcribe') && args.length === 2) {
    return [`qq-${action}`, { sequence: Number(args[0]), segment: Number(args[1]) }];
  }
  if (action === 'reply' || action === 'send') {
    const count = action === 'reply' ? 3 : 4;
    const [operation, dest, peer] = args;
    const options = args.slice(count);
    const sticker = options.length === 0 ? undefined : options.length === 1 && options[0] === '--no-sticker' ? false :
      options.length === 2 && options[0] === '--sticker' ? options[1] : null;
    if (sticker === null || args.length < count) throw new Error('Expected QQ text and optional --sticker TAG or --no-sticker');
    return ['qq-message', { operation, ...(action === 'reply' ? { sequence: Number(dest) } : { kind: dest, peer }), text: args[count - 1], sticker }];
  }
  return [`qq-${action}`, ...args];
}

function optionalNumber(value: unknown): number | undefined {
  return value === undefined ? undefined : Number(value);
}

function inboxCommand(action: string, args: string[]): unknown[] {
  if (action === 'delivery' && (args.length === 1 || args.length === 2)) {
    if (args[0] !== 'status' && args[0] !== 'resume') throw new Error('Expected inbox delivery status or resume');
    if (args.length === 2) {
      if (args[0] !== 'resume') throw new Error('Status does not accept an expected batch');
      return ['inbox-delivery', args[0], JSON.parse(args[1])];
    }
    return ['inbox-delivery', args[0]];
  }
  if (action === 'ack') {
    const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
      indices: { type: 'string' }, sequences: { type: 'string' }, 'range-from': { type: 'string' }, 'range-to': { type: 'string' },
    } });
    if (positionals.length > 1 || (!positionals.length && values.sequences === undefined)) {
      throw new Error('Expected inbox ack REVISION or inbox ack --sequences LIST');
    }
    return ['inbox-ack', { revision: positionals[0], indices: values.indices?.split(',').map(Number),
      sequences: values.sequences?.split(',').map(Number), rangeFrom: optionalNumber(values['range-from']),
      rangeTo: optionalNumber(values['range-to']) }];
  }
  if (action !== 'panel' && action !== 'ack-scope') throw new Error('Expected inbox delivery, panel, ack, or ack-scope');
  const { positionals, values } = parseArgs({ args, allowPositionals: action === 'panel', options: {
    source: { type: 'string' }, kind: { type: 'string' }, peer: { type: 'string' }, batch: { type: 'string' },
    priority: { type: 'string' }, mentions: { type: 'boolean' },
    cursor: { type: 'string' }, through: { type: 'string' },
  } });
  const filter = { source: values.source, kind: values.kind, peer: values.peer, batchId: values.batch,
    priority: values.priority, mentionsOnly: values.mentions };
  if (action === 'ack-scope' && values.cursor === undefined) return ['inbox-ack-scope', { ...filter, through: optionalNumber(values.through) }];
  if (action !== 'panel' || positionals.length > 1 || values.through !== undefined) throw new Error('Invalid Inbox panel or bulk confirmation options');
  return ['inbox-panel', { ...filter, limit: optionalNumber(positionals[0]), cursor: values.cursor }];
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
    let host: 'mock' | 'dsh' | 'pi' | undefined;
    let nativeId = '';
    let sessionPath: string | undefined;
    for (let i = 4; i < args.length; i++) {
      if (args[i] === '--binding-host') host = args[++i] as typeof host;
      else if (args[i] === '--binding-native-id') nativeId = args[++i] ?? '';
      else if (args[i] === '--binding-path') sessionPath = args[++i] || undefined;
    }
    runWorker(arg as Role, dir, args[2], args[3], host && nativeId ? { host, nativeId, path: sessionPath } : undefined);
    return;
  }
  if (action === 'run') {
    const { values } = parseArgs({ args: args.slice(1), options: {
      'manual-agent': { type: 'boolean' }, 'dsh-session': { type: 'string' },
      'dsh-home': { type: 'string' }, 'dsh-profile': { type: 'string' }, 'dsh-port': { type: 'string' },
      'pi-session': { type: 'string' }, 'pi-bin': { type: 'string' }, 'pi-cwd': { type: 'string' },
      'pi-agent-dir': { type: 'string' }, 'pi-extension': { type: 'string' },
      'onebot-config': { type: 'string' }, 'low-priority-interval': { type: 'string' },
    } });
    const sessionId = values['dsh-session'];
    const piSession = values['pi-session'];
    const port = Number(values['dsh-port'] ?? 3080);
    const piFlags = Object.keys(values).filter(key => key.startsWith('pi-'));
    if (sessionId !== undefined && piSession !== undefined) {
      throw new Error('Select either --dsh-session or --pi-session, not both');
    }
    if (piSession !== undefined && values['manual-agent']) {
      throw new Error('Pi requires a persisted session file and cannot use --manual-agent');
    }
    if (piSession === undefined && piFlags.length) throw new Error('Pi options require --pi-session');
    if (sessionId !== undefined && (!sessionId.trim() || sessionId === 'mock-session' || values['manual-agent'])) {
      throw new Error('DSH requires a native session ID and cannot use --manual-agent');
    }
    if (sessionId === undefined && Object.keys(values).some(key => key.startsWith('dsh-'))) {
      throw new Error('DSH options require --dsh-session');
    }
    if (piSession !== undefined && !piSession.trim()) throw new Error('--pi-session needs a session file path');
    const profile = values['dsh-profile'] ?? 'web';
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(profile) || !Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error('Invalid DSH profile or port');
    }
    const lowInterval = values['low-priority-interval'];
    const lowIntervalMs = lowInterval === 'off' ? null : lowInterval === undefined ? undefined : Number(lowInterval) * 1000;
    if (typeof lowIntervalMs === 'number' && (!/^\d+$/.test(lowInterval ?? '') ||
        !Number.isSafeInteger(Date.now() + lowIntervalMs))) throw new Error('Invalid low-priority interval');
    const piOptions = piSession ? {
      sessionFile: resolve(piSession),
      bin: values['pi-bin'] ?? process.env.BOTMOSIRE_PI_BIN ?? 'pi',
      ...(values['pi-cwd'] ? { cwd: resolve(values['pi-cwd']) } : {}),
      ...(values['pi-agent-dir'] ? { agentDir: resolve(values['pi-agent-dir']) } : {}),
      ...(values['pi-extension'] ? { extension: resolve(values['pi-extension']) } : {}),
    } : undefined;
    await supervise(dir, process.argv[1], values['manual-agent'] === true, sessionId ? {
      sessionId, profile, port, home: resolve(values['dsh-home'] ?? resolve(dir, 'dsh-home')),
    } : undefined, values['onebot-config'] ? resolve(values['onebot-config']) : undefined, lowIntervalMs, piOptions);
    return;
  }
  if (action === 'pi' && arg === 'attach' && args.length === 2) {
    const status = readStatus(dir) as { host?: string; state?: string; processes?: { agent?: { tmuxSocket?: string; ready?: boolean } } };
    if (status.host !== 'pi') throw new Error('The configured runtime host is not Pi');
    if (status.state !== 'running' || !status.processes?.agent?.ready) {
      throw new Error('The Pi host is not ready in this runtime directory');
    }
    const tmuxSocket = status.processes?.agent?.tmuxSocket;
    if (!tmuxSocket) throw new Error('The Pi host is not running in this runtime directory');
    const result = spawnSync('tmux', ['-S', tmuxSocket, '-f', '/dev/null', 'attach-session', '-t', 'botmosire-pi'], {
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    return;
  }
  if (action === '--mcp-stdio' && args.length === 1) {
    await serveMcp(dir);
    return;
  }
  if (action === 'metrics' && args.length <= 2) {
    const limit = Number(arg ?? 12);
    if (!Number.isInteger(limit) || limit < 1 || limit > 120) throw new Error('Expected 1 to 120 metrics samples');
    console.log(JSON.stringify(readMetrics(dir, limit), null, 2));
    return;
  }
  if (action === 'status' && args.length === 1) {
    console.log(JSON.stringify(readStatus(dir), null, 2));
    return;
  }
  if (action === 'plugins') {
    const [, operation, body] = args;
    let request: unknown;
    if (operation === 'list' && args.length === 2) request = { action: operation };
    else if ((operation === 'reload' || operation === 'unload') && body && args.length === 3 && /^[a-z][a-z0-9-]*$/.test(body)) {
      request = { action: operation, id: body };
    } else if ((operation === 'load' || operation === 'reload') && body && args.length === 3) {
      const json = JSON.parse(body.startsWith('@') ? readFileSync(body.slice(1), 'utf8') : body);
      request = { ...json, action: operation };
    } else throw new Error('Expected plugins list, load, reload or unload');
    console.log(JSON.stringify(await submit(dir, validateCommand(['plugins', request])), null, 2));
    return;
  }
  if (action === 'config') {
    const [, operation, scope, input, revision] = args;
    let request: unknown;
    if (operation === 'update' && input && args.length <= 5) {
      const patch = JSON.parse(input.startsWith('@') ? readFileSync(input.slice(1), 'utf8') : input);
      request = { action: operation, scope, patch, expectedRevision: revision };
    } else if (operation !== 'update' && args.length <= 4) {
      request = { action: operation, scope, expectedRevision: input };
    } else throw new Error('Expected config get, describe, update, or reset');
    console.log(JSON.stringify(await submit(dir, validateCommand(['runtime-config', request])), null, 2));
    return;
  }
  if (action === 'debug') {
    console.log(JSON.stringify(await runDebug(dir, args.slice(1)), null, 2));
    return;
  }
  if (action === 'upgrade') {
    console.log(JSON.stringify(await runUpgrade(dir, args.slice(1)), null, 2));
    return;
  }
  if (action === 'memory') {
    if (arg === 'import-bma3' && args.length === 3) {
      console.log(JSON.stringify(await importBma3Memory(dir, resolve(args[2])), null, 2));
    } else if (arg && args.length <= 3) {
      const input = validateCommand(['memory', arg, JSON.parse(args[2] ?? '{}')]);
      console.log(JSON.stringify(await submit(dir, input), null, 2));
    } else throw new Error('Expected a memory operation');
    return;
  }
  if (action === 'harness') {
    const [, command, subcommand, preset, requestId] = args;
    let result: unknown;
    if (command === 'model' && subcommand === 'health' && args.length === 3) {
      result = readModelHealth(dir);
    } else if (command === 'operation' && args.length === 3) {
      try { result = readDshOperation(dir, subcommand); }
      catch (error) {
        const pi = readPiOperation(dir, subcommand);
        if (!pi) throw error;
        result = pi;
      }
    }
    else {
      let input: unknown[];
      if (command === 'model' && subcommand === 'policy' && args.length === 4) {
        input = ['model-recovery', { action: subcommand, patch: JSON.parse(preset) }];
      } else if (command === 'model' && subcommand === 'resume' && args.length === 3) {
        input = ['model-recovery', { action: subcommand }];
      } else if (command === 'model' && (subcommand === 'get' || subcommand === 'restore') && args.length === 3) {
        input = ['dsh-model', { action: subcommand }];
      } else if (command === 'model' && subcommand === 'restore' && preset === '--immediate' && args.length === 4) {
        input = ['dsh-model', { action: subcommand, apply: 'immediate' }];
      } else if (command === 'model' && subcommand === 'list' && args.length <= 4) {
        input = ['dsh-model', { action: subcommand, provider: preset }];
      } else if (command === 'model' && subcommand === 'set' && args.length === 4) {
        input = ['dsh-model', { ...JSON.parse(preset), action: subcommand }];
      } else if (command === 'cancel' && args.length === 2) input = ['dsh-cancel'];
      else if (command === 'restart' && args.length <= 3) input = ['dsh-operation', { requestId: subcommand }];
      else if (command === 'preset' && subcommand === 'list' && args.length === 3) input = ['dsh-preset-list'];
      else if (command === 'preset' && subcommand === 'use' && args.length >= 4 && args.length <= 5) {
        input = ['dsh-operation', { preset, requestId }];
      } else if (command === 'preset' && subcommand === 'reset' && args.length <= 4) {
        input = ['dsh-operation', { preset: null, requestId: preset }];
      } else throw new Error('Expected harness restart, operation, preset, or model');
      result = await submit(dir, validateCommand(input));
    }
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (action === '--upgrade-host' && args.length === 3) {
    console.log(JSON.stringify(await submit(dir, validateCommand(['upgrade-host', arg, args[2]]))));
    return;
  }
  if (action === '--reload-upgrade-bridge' && args.length === 2) {
    console.log(JSON.stringify(await submit(dir, validateCommand(['upgrade-reload-bridge', arg]))));
    return;
  }
  if (action === 'mock') {
    console.log(JSON.stringify(await submit(dir, validateCommand(args.slice(1))), null, 2));
    return;
  }
  if (action === 'inbox' && arg) {
    const input = inboxCommand(arg, args.slice(2));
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
