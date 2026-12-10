import assert from 'node:assert/strict';
import test from 'node:test';
import { jitteredDelayMs, retryDelayMs, shouldRetrySend, SEND_MAX_ATTEMPTS } from '../dist/send-retry.js';

const providerRefusal = (retcode) => ({
  status: 'UNKNOWN', retcode,
  diagnostic: { action: 'send_group_msg', stage: 'provider', code: 'PROVIDER_REPORTED_FAILURE', message: '发送消息失败' },
});

test('a provider rate-limit refusal is retried until the attempts run out', () => {
  for (let attempt = 1; attempt < SEND_MAX_ATTEMPTS; attempt += 1) {
    assert.equal(shouldRetrySend(providerRefusal(1200), attempt), true);
  }
  assert.equal(shouldRetrySend(providerRefusal(1200), SEND_MAX_ATTEMPTS), false);
});

test('a delivered message is never retried', () => {
  assert.equal(shouldRetrySend({ status: 'SENT', messageId: '-17', retcode: 1200, diagnostic: { stage: 'provider' } }, 1), false);
});

test('an unconfirmed result without a retcode is not retried, so a delivered message cannot duplicate', () => {
  assert.equal(shouldRetrySend({ status: 'UNKNOWN', diagnostic: { stage: 'runtime', code: 'ONEBOT_SOURCE_RESULT_UNAVAILABLE' } }, 1), false);
  assert.equal(shouldRetrySend({ status: 'UNKNOWN', retcode: undefined, diagnostic: { stage: 'provider' } }, 1), false);
});

test('only an explicit provider-stage refusal is retried', () => {
  assert.equal(shouldRetrySend(providerRefusal(1404), 1), false);
  assert.equal(shouldRetrySend({ status: 'UNKNOWN', retcode: 1200, diagnostic: { stage: 'transport' } }, 1), false);
  assert.equal(shouldRetrySend({ status: 'UNKNOWN', retcode: 1200 }, 1), false);
});

test('a status other than UNKNOWN stays a single attempt even with a retryable retcode', () => {
  assert.equal(shouldRetrySend({ status: 'FAILED_BEFORE_SEND', retcode: 1200, diagnostic: { stage: 'provider' } }, 1), false);
});

test('backoff grows, and jitter keeps every delay inside the intended band', () => {
  assert.equal(retryDelayMs(1), 800);
  assert.equal(retryDelayMs(2), 2400);
  assert.equal(jitteredDelayMs(1, () => 0), 640);
  assert.equal(jitteredDelayMs(1, () => 1), 960);
  assert.equal(jitteredDelayMs(2, () => 0.5), 2400);
});
