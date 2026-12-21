import test from 'node:test';
import assert from 'node:assert/strict';
import type { ModelRecord } from '../db/types';
import {
  FAILOVER_ERROR_TYPES,
  THRASH_GUARD_MAX_SWAPS,
  formatHandoffNotice,
  formatOrchestratorSwapChatNotice,
  formatSkipReasonsMessage,
  isFailoverErrorType,
  selectFailoverCandidate,
  shouldFailoverImmediately,
  shouldPauseForThrashGuard,
  shouldRetryBeforeFailover,
} from './failover';

function makeModel(overrides: Partial<ModelRecord> & { id: string; display_name: string }): ModelRecord {
  return {
    provider_type: 'openai_compatible',
    base_url: 'https://api.openai.com/v1',
    model_id: overrides.id,
    key_last4: '1234',
    has_key: true,
    context_window: 32_000,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

test('FAILOVER_ERROR_TYPES classifies immediate, retried, and non-failover errors accurately', () => {
  assert.deepEqual(
    Array.from(FAILOVER_ERROR_TYPES).sort(),
    ['auth_error', 'network_error', 'quota_exhausted', 'rate_limit']
  );

  assert.equal(isFailoverErrorType('quota_exhausted'), true);
  assert.equal(shouldFailoverImmediately('quota_exhausted'), true);
  assert.equal(shouldRetryBeforeFailover('quota_exhausted'), false);

  assert.equal(isFailoverErrorType('auth_error'), true);
  assert.equal(shouldFailoverImmediately('auth_error'), true);
  assert.equal(shouldRetryBeforeFailover('auth_error'), false);

  assert.equal(isFailoverErrorType('rate_limit'), true);
  assert.equal(shouldFailoverImmediately('rate_limit'), false);
  assert.equal(shouldRetryBeforeFailover('rate_limit'), true);

  assert.equal(isFailoverErrorType('network_error'), true);
  assert.equal(shouldFailoverImmediately('network_error'), false);
  assert.equal(shouldRetryBeforeFailover('network_error'), true);

  assert.equal(isFailoverErrorType('bad_request'), false);
  assert.equal(isFailoverErrorType('other'), false);
});

test('selectFailoverCandidate walks fallbacks in order and returns first usable candidate', () => {
  const now = 100_000;
  const models = [
    makeModel({ id: 'm1', display_name: 'Primary', status: 'exhausted', cooldown_until: now + 60_000 }),
    makeModel({ id: 'm2', display_name: 'Fallback 1' }),
    makeModel({ id: 'm3', display_name: 'Fallback 2' }),
  ];

  const res = selectFailoverCandidate(
    { model_id: 'm1', fallback_model_ids: ['m2', 'm3'] },
    models,
    now,
    ['m1'],
    1_000
  );

  assert.equal(res.candidate?.id, 'm2');
  assert.equal(res.skipped.length, 0);
});

test('selectFailoverCandidate skips current, tried, missing, exhausted (with cooldown end), error, and tiny-context models', () => {
  const now = 1_700_000_000_000;
  const cdSoon = now + 30_000;
  const cdLater = now + 90_000;
  const models = [
    makeModel({ id: 'm-primary', display_name: 'Primary', status: 'exhausted', cooldown_until: cdLater }),
    makeModel({ id: 'm-tried', display_name: 'Tried Model' }),
    makeModel({ id: 'm-exhausted', display_name: 'Exhausted FB', status: 'exhausted', cooldown_until: cdSoon }),
    makeModel({ id: 'm-error', display_name: 'Broken FB', status: 'error' }),
    makeModel({ id: 'm-tiny', display_name: 'Tiny Ctx FB', context_window: 1_000 }), // 80% = 800 < 2000
    makeModel({ id: 'm-good', display_name: 'Good FB', context_window: 16_000 }),
  ];

  const res = selectFailoverCandidate(
    {
      model_id: 'm-primary',
      fallback_model_ids: ['m-primary', 'm-missing', 'm-tried', 'm-exhausted', 'm-error', 'm-tiny', 'm-good'],
    },
    models,
    now,
    ['m-tried'],
    2_000
  );

  assert.equal(res.candidate?.id, 'm-good');
  assert.equal(res.skipped.length, 6);
  assert.equal(res.skipped[0].reason, 'current primary model');
  assert.equal(res.skipped[1].reason, 'model no longer exists');
  assert.equal(res.skipped[2].reason, 'already tried in this step');
  assert.match(res.skipped[3].reason, /^exhausted until /);
  assert.equal(res.skipped[4].reason, 'status: error');
  assert.equal(res.skipped[5].reason, 'context window too small');
  assert.equal(res.earliestCooldownUntil, cdSoon);
});

test('selectFailoverCandidate treats exhausted model with expired cooldown as usable', () => {
  const now = 500_000;
  const models = [
    makeModel({ id: 'm1', display_name: 'Primary', status: 'exhausted', cooldown_until: now + 60_000 }),
    makeModel({ id: 'm2', display_name: 'Recovered FB', status: 'exhausted', cooldown_until: now - 1 }),
  ];

  const res = selectFailoverCandidate(
    { model_id: 'm1', fallback_model_ids: ['m2'] },
    models,
    now,
    ['m1'],
    500
  );

  assert.equal(res.candidate?.id, 'm2');
  assert.equal(res.skipped.length, 0);
});

test('selectFailoverCandidate reports earliest cooldown end when all candidates fail', () => {
  const now = 1_700_000_000_000;
  const cd1 = now + 120_000;
  const cd2 = now + 45_000;
  const models = [
    makeModel({ id: 'm1', display_name: 'Primary', status: 'exhausted', cooldown_until: cd1 }),
    makeModel({ id: 'm2', display_name: 'FB1', status: 'exhausted', cooldown_until: cd2 }),
    makeModel({ id: 'm3', display_name: 'FB2', context_window: 512 }),
  ];

  const res = selectFailoverCandidate(
    { model_id: 'm1', fallback_model_ids: ['m2', 'm3'] },
    models,
    now,
    ['m1'],
    2_000
  );

  assert.equal(res.candidate, null);
  assert.equal(res.earliestCooldownUntil, cd2);

  const msg = formatSkipReasonsMessage('Architect', 'Quota exceeded', res.skipped, res.earliestCooldownUntil);
  assert.match(msg, /FB1 \(exhausted until /);
  assert.match(msg, /FB2 \(context window too small\)/);
  assert.match(msg, /Earliest cooldown ends at /);
});

test('shouldPauseForThrashGuard enforces 6-swap limit until confirmed', () => {
  assert.equal(THRASH_GUARD_MAX_SWAPS, 6);
  assert.equal(shouldPauseForThrashGuard(0, 0), false);
  assert.equal(shouldPauseForThrashGuard(5, 0), false);
  assert.equal(shouldPauseForThrashGuard(6, 0), true);
  assert.equal(shouldPauseForThrashGuard(6, 6), false);
  assert.equal(shouldPauseForThrashGuard(11, 6), false);
  assert.equal(shouldPauseForThrashGuard(12, 6), true);
});

test('formatHandoffNotice and formatOrchestratorSwapChatNotice format clearly and redact secrets', () => {
  const notice = formatHandoffNotice({
    agentName: 'Critic',
    primaryTagName: 'Critic',
    roundNumber: 2,
    step: 'agent_turn',
    previousModelName: 'Primary GPT',
  });
  assert.match(notice, /taking over agent Critic \(Critic\)/i);
  assert.match(notice, /round 2/i);
  assert.match(notice, /do not restart or summarise from scratch/i);

  const chatNotice = formatOrchestratorSwapChatNotice(
    'Model A',
    'Model B',
    'quota_exhausted',
    'HTTP 429 sk-secret-123456',
    ['sk-secret-123456']
  );
  assert.equal(chatNotice.includes('sk-secret-123456'), false);
  assert.match(chatNotice, /Switched orchestrator model from Model A to Model B: quota exhausted/);
  assert.match(chatNotice, /\[REDACTED\]/);
});
