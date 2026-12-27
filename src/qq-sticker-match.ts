import type { Sticker } from './qq-sticker.js';

const aliases = [
  ['大笑', '哈哈哈', '笑死', '绷不住', '笑不活了'], ['无语', '服了', '翻白眼', '不知道说什么'],
  ['震惊', '惊讶', '真的假的', '不会吧'], ['晚安', '早点休息', '快去睡', '睡觉'],
  ['委屈', '哭哭', '难过'], ['安慰', '抱抱', '摸摸头'], ['点赞', '厉害', '佩服'], ['同意', '收到', '好的'],
];
function normalize(s: string) {
  return s.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu, '').replace(/([哈嘻嘿啊哦呜])\1{2,}/gu, '$1$1$1');
}
function intent(s: string) { return aliases.find(group => group.includes(s))?.[0] ?? s; }
export function ambiguous(text: string) {
  return /没哭|别哭|不想笑|不好笑|不是|别笑|不要|故障|重启|报警|报错|讣告|去世/.test(text);
}
function pairs(text: string) {
  const chars = Array.from(text);
  return new Set(chars.slice(1).map((c, i) => chars[i] + c));
}

export function rankStickers(items: Sticker[], text: string) {
  const query = normalize(text.slice(0, 512));
  if (!query) return [];
  const grams = pairs(query);
  const words = new Set(aliases.filter(group => group.some(word => query.includes(word))).map(group => group[0]));
  function score(value: string, weight: number) {
    const term = normalize(value);
    if (!term) return 0;
    if (term === query) return weight;
    if (term.length < 2 || query.length < 2) return 0;
    if (words.has(intent(term))) return weight * .95;
    if (query.includes(term) || term.includes(query)) return weight * .85;
    const other = pairs(term);
    let overlap = 0;
    for (const pair of other) if (grams.has(pair)) overlap++;
    return overlap < 2 ? 0 : weight * 2 * overlap / (grams.size + other.size);
  }
  return items.map(item => {
    const values = [...item.tags.map(tag => ({ score: score(tag, 1), intent: intent(normalize(tag)) })),
      ...[...item.examples, item.description].map(value => ({ score: score(value, value === item.description ? .68 : .9),
        intent: intent(normalize(item.tags[0])) }))];
    return { item, ...values.sort((a, b) => b.score - a.score)[0] };
  }).filter(r => r.score >= .5).sort((a, b) => b.score - a.score);
}

export function choose(items: Sticker[], recent: number[], random = Math.random) {
  const weights = items.map(item => recent.includes(item.id) ? .12 : 1);
  let value = random() * weights.reduce((a, b) => a + b, 0);
  return items.find((_, i) => (value -= weights[i]) < 0);
}

export function matchSticker(items: Sticker[], text: string, recent: number[], random = Math.random) {
  const ranked = rankStickers(items, text);
  const top = ranked[0];
  if (!top || ranked.some(r => r.intent !== top.intent && top.score - r.score < .04)) return;
  return choose(ranked.filter(r => r.intent === top.intent && r.score >= top.score - .1).slice(0, 5).map(r => r.item), recent, random);
}
