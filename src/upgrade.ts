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
    const status = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')) as { host?: string };
    if (status.host === 'pi') {
      throw new Error('Managed host upgrades are unavailable with the Pi host in this release; stop the instance and follow the documented upgrade steps');
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('unavailable with the Pi host')) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    const { stdout } = await execute('python3', [helper, '--data-dir', dir, ...args], { timeout: 110000, maxBuffer: 512 * 1024 });
    return JSON.parse(stdout);
  } catch (error) {
    const failure = error as Error & { stderr?: string };
    throw new Error(failure.stderr?.trim().slice(0, 1000) || failure.message);
  }
}
