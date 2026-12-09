export type ContextEntry = { seq: number; kind: 'user' | 'assistant' | 'tool'; at: string | null; text: string; truncated: boolean };
export type ContextBatch = { session: string; entries: ContextEntry[]; gaps: number[] };
export const contextLimit = 200;
export const contextEntryLimit = 10240;
export const contextBatchFile = 'memory-context.json';

export function redactMemory(text: string): string {
  return text.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/(Cookie:\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/("(?:password|passwd|token|secret|api[_-]?key)"\s*:\s*")(?:\\.|[^"\\])*(")/gi, '$1[REDACTED]$2')
    .replace(/((?:password|passwd|token|secret|api[_-]?key)\s*[=:]\s*)[^\s,;]+/gi, '$1[REDACTED]');
}
