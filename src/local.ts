import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { fsyncSync, closeSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';

export function lock(path: string): () => void {
  const fd = openSync(path, 'a', 0o600);
  // The child locks the inherited open file description. We retain it until shutdown.
  const result = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
  if (result.status === 0) return () => closeSync(fd);

  closeSync(fd);
  if (result.error) throw result.error;
  if (result.status === 1) throw new Error(`Runtime already owned: ${path}`);
  throw new Error(`flock failed: ${result.stderr?.toString().trim() || result.signal}`);
}

export function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) {
    throw new Error(`Runtime directory must be private and owned by the current user: ${path}`);
  }
}

export function writeJson(path: string, data: unknown, durable = false): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(data) + '\n', { mode: 0o600, flag: 'wx' });
    if (durable) syncPath(temporary);
    renameSync(temporary, path);
    if (durable) syncPath(dirname(path));
  } finally {
    rmSync(temporary, { force: true });
  }
}

function syncPath(path: string): void {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}
