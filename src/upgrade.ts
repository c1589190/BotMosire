import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export interface Maintenance { id: string; until: number }

export function readMaintenance(dir: string): Maintenance | null {
  try {
    const value = JSON.parse(readFileSync(join(dir, 'maintenance.json'), 'utf8')) as Maintenance;
    return /^[a-f0-9-]{36}$/.test(value.id) && Number.isSafeInteger(value.until) && value.until > Date.now() ? value : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

const execute = promisify(execFile);
const helper = fileURLToPath(new URL('../scripts/upgrade.py', import.meta.url));

export async function runUpgrade(dir: string, args: string[]): Promise<unknown> {
  try {
    const { stdout } = await execute('python3', [helper, '--data-dir', dir, ...args], { timeout: 110000, maxBuffer: 512 * 1024 });
    return JSON.parse(stdout);
  } catch (error) {
    const failure = error as Error & { stderr?: string };
    throw new Error(failure.stderr?.trim().slice(0, 1000) || failure.message);
  }
}
