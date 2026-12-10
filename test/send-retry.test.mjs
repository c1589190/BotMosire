import assert from 'node:assert/strict';
import test from 'node:test';
import { retryDelayMs, shouldRetrySend, SEND_MAX_ATTEMPTS } from '../dist/send-retry.js';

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
  assert.equal(shouldRetrySend({ status: 'SENT', messageId: '-17' }, 1), false);
});

test('an unconfirmed result without a retcode is not retried, so a delivered message cannot duplicate', () => {
  assert.equal(shouldRetrySend({ status: 'UNKNOWN', diagnostic: { stage: 'runtime', code: 'ONEBOT_SOURCE_RESULT_UNAVAILABLE' } }, 1), false);
  assert.equal(shouldRetrySend({ status: 'UNKNOWN', retcode: undefined, diagnostic: { stage: 'provider' } }, 1), false);
});

test('a non-retryable retcode or a transport-stage failure stays a single attempt', () => {
  assert.equal(shouldRetrySend(providerRefusal(1404), 1), false);
  assert.equal(shouldRetrySend({ status: 'UNKNOWN', retcode: 1200, diagnostic: { stage: 'transport' } }, 1), false);
});

test('backoff grows and stays under a second-scale ceiling', () => {
  assert.equal(retryDelayMs(1), 800);
  assert.equal(retryDelayMs(2), 2400);
});
