import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateDirectory, writeJson } from './local.js';
import { fetchQqMedia, runMediaTool } from './qq-media-io.js';

export const voiceByteLimit = 8 * 1024 * 1024;
const maxDurationMs = 120000;
const asrUrl = 'https://api.deepseek.com/v1/tools/asr';

interface VoiceFile { path: string; durationMs: number }
interface Transcript { requestId?: string; text: string; durationMs: number; language?: string }

function audioFormat(bytes: Buffer): string | undefined {
  if (bytes.length < 12) return;
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE') return 'wav';
  if (bytes.toString('ascii', 0, 4) === 'OggS') return 'ogg';
  if (bytes.toString('ascii', 0, 4) === 'fLaC') return 'flac';
  if (bytes.toString('ascii', 0, 5) === '#!AMR') return 'amr';
  if (bytes.toString('ascii', 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) return 'mp3';
  if (bytes.toString('ascii', 4, 8) === 'ftyp') return 'mov';
}

export async function fetchQqVoice(value: unknown, signal: AbortSignal): Promise<Buffer | undefined> {
  const bytes = await fetchQqMedia(value, signal, voiceByteLimit);
  return bytes && audioFormat(bytes) ? bytes : undefined;
}

// FFmpeg writes 16 kHz mono signed PCM, so each millisecond contains 32 bytes.
function wavDurationMs(wav: Buffer): number {
  for (let offset = 12; offset + 8 <= wav.length;) {
    const size = wav.readUInt32LE(offset + 4);
    if (size > wav.length - offset - 8) break;
    if (wav.toString('ascii', offset, offset + 4) === 'data' && size > 0) return Math.ceil(size / 32);
    offset += 8 + size + (size % 2);
  }
  throw new Error('QQ voice has no decodable audio');
}

export async function prepareVoice(root: string, locator: string, load: () => Promise<Buffer | undefined>, signal: AbortSignal): Promise<VoiceFile> {
  const media = join(root, 'media');
  privateDirectory(media);
  const dir = join(media, createHash('sha256').update(locator).digest('hex'));
  privateDirectory(dir);
  const path = join(dir, 'voice.wav');
  if (existsSync(path)) return { path, durationMs: wavDurationMs(readFileSync(path)) };

  const bytes = await load();
  const format = bytes && audioFormat(bytes);
  if (!bytes || !format) throw new Error('OneBot did not return decodable voice bytes or a supported QQ download URL');
  const scratch = mkdtempSync(join(dir, '.decode-'));
  try {
    const input = join(scratch, 'source');
    const output = join(scratch, 'voice.wav');
    writeFileSync(input, bytes, { mode: 0o600, flag: 'wx' });
    // Read slightly over the provider limit so oversized audio is reported instead of silently clipped.
    await runMediaTool('ffmpeg', ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe',
      '-f', format, '-i', input, '-map', '0:a:0', '-t', '120.1', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', output],
    8000, signal);
    const durationMs = wavDurationMs(readFileSync(output));
    if (durationMs > maxDurationMs) throw new Error('QQ voice exceeds the 120-second ASR limit');
    renameSync(output, path);
    return { path, durationMs };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

export function asrKey(): string {
  const key = process.env.BOTMOSIRE_ASR_API_KEY?.trim() || process.env.DEEPSEEK_API_KEY?.trim();
  if (!key) throw new Error('Configure BOTMOSIRE_ASR_API_KEY or DEEPSEEK_API_KEY to transcribe QQ voice');
  return key;
}

export async function transcribeWav(wav: Buffer, key: string, signal: AbortSignal, fetchAsr: typeof fetch = fetch): Promise<Transcript> {
  if (wav.length > voiceByteLimit || wavDurationMs(wav) > maxDurationMs) throw new Error('QQ voice exceeds the ASR input limits');
  const body = new FormData();
  body.set('file', new Blob([Uint8Array.from(wav)], { type: 'audio/wav' }), 'voice.wav');
  let response: Response;
  try {
    response = await fetchAsr(asrUrl, {
      method: 'POST', headers: { Authorization: 'Bearer ' + key }, body,
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(36000)]),
    });
  } catch {
    throw new Error('DeepSeek ASR request failed or timed out');
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('DeepSeek ASR returned HTTP ' + response.status);
  }
  const result = await response.json().catch(() => null) as
    { request_id?: unknown; text?: unknown; duration_ms?: unknown; language?: unknown } | null;
  if (typeof result?.text !== 'string' || typeof result.duration_ms !== 'number' ||
      !Number.isFinite(result.duration_ms) || result.duration_ms < 0) {
    throw new Error('DeepSeek ASR did not return a transcript and duration');
  }
  return { text: result.text, durationMs: result.duration_ms,
    requestId: typeof result.request_id === 'string' ? result.request_id : undefined,
    language: typeof result.language === 'string' ? result.language : undefined };
}

export async function transcribeVoice(voice: VoiceFile, signal: AbortSignal): Promise<Transcript> {
  const cached = voice.path + '.transcript.json';
  if (existsSync(cached)) return JSON.parse(readFileSync(cached, 'utf8')) as Transcript;
  const result = await transcribeWav(readFileSync(voice.path), asrKey(), signal);
  writeJson(cached, result);
  return result;
}
