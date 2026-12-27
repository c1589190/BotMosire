import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateDirectory, writeJson } from './local.js';
import { fetchQqMedia, runMediaTool } from './qq-media-io.js';

const byteLimit = 12 * 1024 * 1024;
const sliceHeight = 1600;
const overlap = 48;

function fileFormat(data: Buffer): string | undefined {
  if (data.length < 12) return;
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpg';
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (/^GIF8[79]a$/.test(data.toString('ascii', 0, 6))) return 'gif';
  if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'webp';
}

export async function fetchQqImage(value: unknown, deadline: AbortSignal): Promise<Buffer | undefined> {
  const bytes = await fetchQqMedia(value, deadline, byteLimit);
  return bytes && fileFormat(bytes) ? bytes : undefined;
}

interface ImageRecord {
  path: string;
  width?: number;
  height?: number;
  splitUnavailable?: string;
}

async function dimensions(path: string, signal?: AbortSignal): Promise<Pick<ImageRecord, 'width' | 'height'>> {
  const probe = `${path}.${randomUUID()}.json`;
  const fd = openSync(probe, 'wx', 0o600);
  try {
    await runMediaTool('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe',
      '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', path], 2500, signal, fd);
    const stream = (JSON.parse(readFileSync(probe, 'utf8')) as { streams?: { width: number; height: number }[] }).streams?.[0];
    if (!stream || !Number.isInteger(stream.width) || !Number.isInteger(stream.height) || stream.width <= 0 || stream.height <= 0) {
      throw new Error('Image dimensions are unavailable');
    }
    return { width: stream.width, height: stream.height };
  } finally {
    closeSync(fd);
    rmSync(probe, { force: true });
  }
}

// Validate the snapshot, never the original user-controlled path. Keep animation bytes intact.
export async function verifySticker(path: string, bytes: Buffer) {
  const format = fileFormat(bytes);
  if (!format) throw new Error('Unsupported sticker format');
  const { width, height } = await dimensions(path);
  if (!width || !height || width * height > 40_000_000) throw new Error('Invalid sticker dimensions');
  await runMediaTool('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file,pipe',
    '-threads', '1', '-i', path, '-map', '0:v:0', '-f', 'null', '-'], 4500);
  return { format, width, height };
}

async function stageImage(dir: string, load: () => Promise<Buffer | undefined>, signal?: AbortSignal): Promise<ImageRecord> {
  const bytes = await load();
  const format = bytes && fileFormat(bytes);
  if (!bytes || !format || bytes.length > byteLimit) throw new Error('QQ did not provide a downloadable supported image');
  const path = join(dir, `original.${format}`);
  const temp = join(dir, randomUUID() + '.tmp');
  try {
    writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
  const record: ImageRecord = { path };
  try {
    Object.assign(record, await dimensions(path, signal));
  } catch {
    record.splitUnavailable = 'Image probing requires ffprobe and a readable raster image';
  }
  writeJson(join(dir, 'image.json'), record);
  return record;
}

async function createSlices(dir: string, record: ImageRecord, height: number, pages: number[], signal?: AbortSignal) {
  const partPath = (part: number) => join(dir, `part-${part}.png`);
  const missing = pages.filter(part => !existsSync(partPath(part)));
  if (missing.length) {
    const temporary = mkdtempSync(join(dir, '.slice-'));
    try {
      const inputs = missing.length === 1 ? ['[0:v]'] : missing.map(part => `[input${part}]`);
      const crops = missing.map((part, i) => {
        const y = (part - 1) * (sliceHeight - overlap);
        return `${inputs[i]}crop=iw:${Math.min(sliceHeight, height - y)}:0:${y}:exact=1[page${part}]`;
      });
      if (missing.length > 1) crops.unshift(`[0:v]split=${missing.length}${inputs.join('')}`);
      const outputs = missing.flatMap(part => ['-map', `[page${part}]`, '-frames:v', '1', '-threads', '1',
        join(temporary, `part-${part}.png`)]);
      await runMediaTool('ffmpeg', ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-threads', '1',
        '-i', record.path, '-filter_complex_threads', '1', '-filter_complex', crops.join(';'), ...outputs], 8000, signal);
      for (const part of missing) renameSync(join(temporary, `part-${part}.png`), partPath(part));
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  }
  return pages.map(part => ({ part, path: partPath(part) }));
}

export async function openQqImage(root: string, locator: string, part: number | undefined, load: () => Promise<Buffer | undefined>,
    signal?: AbortSignal, split: 'auto' | 'never' | 'preview' = 'auto') {
  const media = join(root, 'media');
  privateDirectory(media);
  const dir = join(media, createHash('sha256').update(locator).digest('hex'));
  privateDirectory(dir);
  const recordPath = join(dir, 'image.json');
  const saved = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, 'utf8')) as ImageRecord : undefined;
  const record = saved && existsSync(saved.path) ? saved : await stageImage(dir, load, signal);
  const { path, width, height } = record;
  if (split === 'never' && part === undefined) return { path, width, height, parts: 0, partPaths: [] };
  let splitUnavailable = record.splitUnavailable;
  let parts = 0;
  if (width && height && height > sliceHeight && height > width) {
    const count = Math.ceil((height - overlap) / (sliceHeight - overlap));
    if (width * height <= 32_000_000 && count <= 24) parts = count;
    else splitUnavailable = 'Image exceeds the slicing size limit';
  }
  if (part !== undefined && (part < 1 || part > parts)) throw new Error(splitUnavailable ?? 'Image slice is unavailable');
  if (split === 'preview' && parts && part === undefined) {
    const thumbnail = join(dir, 'preview.png');
    if (!existsSync(thumbnail)) {
      const temp = join(dir, `${randomUUID()}.png`);
      try {
        await runMediaTool('ffmpeg', ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-threads', '1',
          '-i', path, '-vf', 'scale=1024:1536:force_original_aspect_ratio=decrease', '-frames:v', '1', '-threads', '1', temp], 8000, signal);
        renameSync(temp, thumbnail);
      } finally { rmSync(temp, { force: true }); }
    }
    return { path: thumbnail, width, height, preview: true, parts, partPaths: [] };
  }
  if (height && parts) {
    const pages = part === undefined ? Array.from({ length: parts }, (_, index) => index + 1) : [part];
    try {
      const partPaths = await createSlices(dir, record, height, pages, signal);
      if (part !== undefined) return { path: partPaths[0].path, part, parts };
      return { path, width, height, sliced: parts, parts, partPaths };
    } catch {
      splitUnavailable = 'Image slices could not be produced with ffmpeg';
      if (part !== undefined) throw new Error(splitUnavailable);
    }
  }
  return { path, width, height, parts: 0, partPaths: [], splitUnavailable };
}
