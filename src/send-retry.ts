import type { SendResult } from './onebot.js';

/** Provider retcodes that mean "this attempt was refused, retrying later is safe". */
export const SEND_RETRY_CODES: ReadonlySet<number> = new Set([1200]);
/** Total attempts per outbound operation, including the first one. */
export const SEND_MAX_ATTEMPTS = 3;

/** Backoff between attempts: 800 ms, then 2.4 s. */
export function retryDelayMs(attempt: number): number {
  return 800 * 3 ** Math.max(0, attempt - 1);
}

/**
 * Only an explicit provider refusal with a retryable retcode is retried. Anything else — a delivered
 * message, an unconfirmed result without a retcode, or a transport failure — may already have reached
 * the peer, so retrying it would risk duplicate messages.
 */
export function shouldRetrySend(result: SendResult, attempt: number, maxAttempts = SEND_MAX_ATTEMPTS): boolean {
  if (attempt >= maxAttempts) return false;
  if (result.status !== 'UNKNOWN') return false;
  const code = result.retcode;
  if (typeof code !== 'number' || !SEND_RETRY_CODES.has(code)) return false;
  return result.diagnostic?.stage === 'provider';
}

/** ±20% jitter so several sources refused in the same second do not retry in lockstep. */
export function jitteredDelayMs(attempt: number, random: () => number = Math.random): number {
  return Math.round(retryDelayMs(attempt) * (0.8 + random() * 0.4));
}
