import type { QqTarget } from './onebot.js';
import { configKeys, configObject, type ConfigObject } from './runtime-config.js';

export interface AutoPolicy {
  enabled: boolean; probability: number; mode: 'random' | 'keyword' | 'semantic';
  cooldownSeconds: number; maxPerHour: number; avoidRecent: number;
}
export interface EmbeddingConfig { endpoint: string; model: string; dimensions: number; threshold: number; margin: number }
export interface StickerSettings {
  auto: AutoPolicy;
  delay: { minMs: number; maxMs: number };
  overrides: Record<string, Partial<AutoPolicy>>;
  embedding: EmbeddingConfig | null;
}
export const defaultStickers: StickerSettings = {
  auto: { enabled: false, probability: .08, mode: 'keyword', cooldownSeconds: 120, maxPerHour: 10, avoidRecent: 8 },
  delay: { minMs: 300, maxMs: 800 }, overrides: {}, embedding: null,
};
function integer(value: unknown, max: number) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
}
function fraction(value: unknown) { return typeof value === 'number' && value >= 0 && value <= 1; }
function policy(value: unknown) {
  const input = configObject(value);
  configKeys(input, Object.keys(defaultStickers.auto));
  const p = { ...defaultStickers.auto, ...input };
  if (typeof p.enabled !== 'boolean' || !fraction(p.probability) || !['random','keyword','semantic'].includes(p.mode) ||
      !integer(p.cooldownSeconds, 86400) || !integer(p.maxPerHour, 3600) || !integer(p.avoidRecent, 100)) throw new Error('Invalid sticker auto policy');
  return input as Partial<AutoPolicy>;
}

export function stickerSettings(patch: ConfigObject, base = defaultStickers): StickerSettings {
  configKeys(patch, ['auto','delay','overrides','embedding']);
  const auto = { ...base.auto, ...('auto' in patch ? policy(patch.auto) : {}) };
  const times = 'delay' in patch ? configObject(patch.delay) : {};
  configKeys(times, ['minMs', 'maxMs']);
  const delay = { ...base.delay, ...times };
  if (!integer(delay.minMs, 10000) || !integer(delay.maxMs, 10000) || delay.minMs > delay.maxMs) throw new Error('Invalid sticker delay');
  const overrides: StickerSettings['overrides'] = {};
  for (const [key, value] of Object.entries('overrides' in patch ? configObject(patch.overrides) : base.overrides)) {
    if (!/^(?:[1-9]\d{0,23}(?::(?:group|private):[1-9]\d{0,23})?|group|private)$/.test(key)) throw new Error('Invalid sticker override key');
    overrides[key] = policy(value);
  }
  let embedding = base.embedding;
  if (patch.embedding === null) embedding = null;
  else if ('embedding' in patch) {
    const input = configObject(patch.embedding);
    configKeys(input, ['endpoint','model','dimensions','threshold','margin']);
    const { endpoint, model, dimensions = 512, threshold = .72, margin = .08 } = input;
    if (typeof endpoint !== 'string' || !/^http:\/\/(127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/v1\/embeddings$/.test(endpoint) ||
        !URL.canParse(endpoint) || typeof model !== 'string' || !model.trim() || model.length > 128 ||
        typeof dimensions !== 'number' || !integer(dimensions, 4096) || !dimensions || !fraction(threshold) || !fraction(margin)) {
      throw new Error('Invalid local sticker embedding configuration');
    }
    embedding = { endpoint, model, dimensions, threshold: Number(threshold), margin: Number(margin) };
  }
  return { auto, delay, overrides, embedding };
}

export function effectiveAuto(settings: StickerSettings, { account, kind, peer }: QqTarget): AutoPolicy {
  const { overrides, auto } = settings;
  const result = { ...auto, ...overrides[account], ...overrides[kind], ...overrides[`${account}:${kind}:${peer}`] };
  result.enabled &&= auto.enabled;
  return result;
}
