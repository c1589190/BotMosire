import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
  sliced?: number;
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
    const { width = 0, height = 0 } = await dimensions(path, signal);
    Object.assign(record, { width, height });
    if (height > sliceHeight && height > width * 2.5) {
      const parts = Math.ceil((height - overlap) / (sliceHeight - overlap));
      if (width * height <= 32_000_000 && parts <= 24) record.sliced = parts;
      else record.splitUnavailable = 'Image exceeds the slicing size limit';
    }
  } catch {
    record.splitUnavailable = 'Image probing requires ffprobe and a readable raster image';
  }
  writeJson(join(dir, 'image.json'), record);
  return record;
}

export async function openQqImage(root: string, locator: string, part: number | undefined, load: () => Promise<Buffer | undefined>, signal?: AbortSignal) {
  const media = join(root, 'media');
  privateDirectory(media);
  const dir = join(media, createHash('sha256').update(locator).digest('hex'));
  privateDirectory(dir);
  const recordPath = join(dir, 'image.json');
  const saved = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, 'utf8')) as ImageRecord : undefined;
  const record = saved && existsSync(saved.path) ? saved : await stageImage(dir, load, signal);
  if (part === undefined) return { ...record, parts: record.sliced ?? 0 };
  if (!record.sliced || part > record.sliced || !record.height) throw new Error(record.splitUnavailable ?? 'Image slice is unavailable');
  const path = join(dir, `part-${part}.png`);
  if (!existsSync(path)) {
    const y = (part - 1) * (sliceHeight - overlap);
    const h = Math.min(sliceHeight, record.height - y);
    const temp = join(dir, randomUUID() + '.png');
    try {
      await runMediaTool('ffmpeg', ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-threads', '1',
        '-i', record.path, '-filter_threads', '1', '-vf', `crop=iw:${h}:0:${y}:exact=1`, '-threads', '1', '-frames:v', '1', temp],
      6000, signal);
      renameSync(temp, path);
    } catch {
      throw new Error('Image slice could not be produced with ffmpeg');
    } finally { rmSync(temp, { force: true }); }
  }
  return { path, part, parts: record.sliced };
}
