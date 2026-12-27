import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Sticker } from './qq-sticker.js';
import type { EmbeddingConfig } from './qq-sticker-settings.js';
import { choose } from './qq-sticker-match.js';

function key(config: EmbeddingConfig, text: string) {
  return createHash('sha256').update(JSON.stringify(['unit-v1', config.endpoint, config.model, config.dimensions, text])).digest('hex');
}
async function embed(config: EmbeddingConfig, input: string[], signal: AbortSignal) {
  const response = await fetch(config.endpoint, { method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: config.model, input }) });
  if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error('Local embedding unavailable'); }
  let size = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of response.body) {
    if ((size += chunk.length) > 4 * 1024 * 1024) throw new Error('Oversized embeddings');
    chunks.push(chunk);
  }
  const { data } = JSON.parse(Buffer.concat(chunks).toString());
  if (!Array.isArray(data) || data.length !== input.length) throw new Error('Missing embeddings');
  return data.sort((a, b) => a.index - b.index).map(({ index, embedding }, i) => {
    if (index !== i || !Array.isArray(embedding) || embedding.length !== config.dimensions || !embedding.every(Number.isFinite)) {
      throw new Error('Invalid embedding');
    }
    const norm = Math.hypot(...embedding);
    if (!norm || !Number.isFinite(norm)) throw new Error('Invalid embedding norm');
    return Float32Array.from(embedding, x => x / norm);
  });
}

export class StickerEmbeddings {
  private busy = false;
  constructor(private db: DatabaseSync) {
    db.exec('CREATE TABLE IF NOT EXISTS sticker_vectors (key TEXT PRIMARY KEY, vector BLOB NOT NULL)');
  }

  async match(config: EmbeddingConfig | null, items: Sticker[], query: string, recent: number[]) {
    if (!config || this.busy || !items.length) return;
    this.busy = true;
    try {
      const signal = AbortSignal.timeout(1600);
      const lines = (s: Sticker) => s.examples.length ? s.examples : s.tags;
      const corpus = new Map<string, Float32Array>();
      const read = this.db.prepare('SELECT vector FROM sticker_vectors WHERE key=?');
      const store = this.db.prepare('INSERT OR REPLACE INTO sticker_vectors VALUES (?,?)');
      const missing: string[] = [];
      for (const text of new Set(items.flatMap(lines))) {
        const bytes = read.get(key(config, text))?.vector;
        if (bytes instanceof Uint8Array && bytes.byteLength === config.dimensions * 4) {
          corpus.set(text, new Float32Array(bytes.slice().buffer));
        } else missing.push(text);
      }
      // Cache only library lines, never the conversation. Do not rank an incomplete corpus.
      const batch = Math.min(32, Math.floor(65536 / config.dimensions));
      while (missing.length) {
        const input = missing.splice(0, batch);
        const vectors = await embed(config, input, signal);
        this.db.exec('BEGIN');
        try {
          input.forEach((text, i) => {
            corpus.set(text, vectors[i]);
            store.run(key(config, text), new Uint8Array(vectors[i].buffer));
          });
          this.db.exec('COMMIT');
        } catch (err) { this.db.exec('ROLLBACK'); throw err; }
      }
      const [vector] = await embed(config, [query.slice(0, 256)], signal);
      const scores = new Map<string, number>();
      for (const [text, value] of corpus) scores.set(text, vector.reduce((sum, x, i) => sum + x * value[i], 0));
      const ranked = items.map(item => ({ item, score: Math.max(...lines(item).map(text => scores.get(text)!)) }))
        .sort((a, b) => b.score - a.score);
      const top = ranked[0];
      const runner = ranked.find(r => r.item.tags[0] !== top.item.tags[0]);
      if (top.score < config.threshold || (runner && top.score - runner.score < config.margin)) return;
      return choose(ranked.filter(r => r.item.tags[0] === top.item.tags[0] && r.score >= config.threshold)
        .slice(0, 5).map(r => r.item), recent);
    } catch { return; } finally { this.busy = false; }
  }
}
