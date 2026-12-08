import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { submit, validateCommand } from './control.js';
import { debugIdPattern, findDebug, listDebug, type DebugRequest } from './debug.js';

export async function runDebug(dir: string, args: string[]): Promise<DebugRequest | DebugRequest[]> {
  const [action, ...options] = args;
  if (action === 'ask') {
    const { values, positionals } = parseArgs({ args: options, allowPositionals: true, options: {
      'request-id': { type: 'string' }, timeout: { type: 'string' }, 'no-wait': { type: 'boolean' },
    } });
    if (positionals.length !== 1) throw new Error('Usage: debug ask [--request-id ID] [--timeout SECONDS] [--no-wait] QUESTION');
    const id = values['request-id'] ?? `rq-${randomUUID()}`;
    const command = validateCommand(['debug-ask', id, positionals[0].trim(), Number(values.timeout ?? 120)]);
    let request: DebugRequest;
    try {
      request = await submit(dir, command) as DebugRequest;
    } catch (error) {
      throw new Error(`Debug request ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return values['no-wait'] || request.status !== 'PENDING' ? request : readRequest(dir, id, true);
  }
  if (action === 'get') {
    const { values, positionals } = parseArgs({ args: options, allowPositionals: true, options: { wait: { type: 'boolean' } } });
    const [id] = positionals;
    if (positionals.length !== 1 || !debugIdPattern.test(id)) throw new Error('Usage: debug get [--wait] ID');
    return readRequest(dir, id, values.wait === true);
  }
  if (action === 'list') {
    const { values } = parseArgs({ args: options, options: { limit: { type: 'string' } } });
    const limit = Number(values.limit ?? 20);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Debug list limit must be from 1 to 100');
    const db = openDatabase(dir);
    try { return listDebug(db, limit); }
    finally { db.close(); }
  }
  throw new Error('Expected debug ask, debug get, or debug list');
}

function openDatabase(dir: string): DatabaseSync {
  const db = new DatabaseSync(join(dir, 'inbox.sqlite'), { readOnly: true });
  db.exec('PRAGMA busy_timeout = 3000');
  return db;
}

async function readRequest(dir: string, id: string, wait: boolean): Promise<DebugRequest> {
  const db = openDatabase(dir);
  try {
    for (;;) {
      const request = findDebug(db, id);
      if (!request) throw new Error(`Unknown debug request: ${id}`);
      if (!wait || request.status !== 'PENDING') return request;
      await delay(Math.max(1, Math.min(200, request.expiresAt - Date.now())));
    }
  } finally {
    db.close();
  }
}
