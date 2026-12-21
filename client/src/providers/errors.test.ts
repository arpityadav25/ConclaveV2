import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WAKEUP_RETRY_WINDOW_MS,
  computeCooldownMs,
  humanizeErrorMessage,
  isLocalProviderUrl,
  isModelUsable,
  normalizeHttpError,
  redactSecrets,
  shouldAllowWakeupRetry,
} from './errors.ts';
import { parseCompletionResponse } from './adapters.ts';

test('redactSecrets strips API keys and access tokens from messages', () => {
  const raw = 'Failed with key sk-super-secret-1234 and token tok-abc-9876';
  const redacted = redactSecrets(raw, ['sk-super-secret-1234', 'tok-abc-9876']);
  assert.equal(redacted, 'Failed with key [REDACTED] and token [REDACTED]');
});

test('normalizeHttpError maps HTTP codes and 429 quota vs rate-limit bodies accurately', () => {
  assert.equal(normalizeHttpError(401, '{"error":{"message":"Invalid key"}}').type, 'auth_error');
  assert.equal(normalizeHttpError(403, 'Forbidden').type, 'auth_error');
  assert.equal(normalizeHttpError(402, 'Payment required').type, 'quota_exhausted');
  assert.equal(normalizeHttpError(400, 'Bad prompt').type, 'bad_request');
  assert.equal(normalizeHttpError(503, 'Unavailable').type, 'network_error');

  const rateLimit = normalizeHttpError(429, '{"error":{"message":"Too many requests per minute"}}');
  assert.equal(rateLimit.type, 'rate_limit');

  const quota429 = normalizeHttpError(
    429,
    '{"error":{"message":"You exceeded your current quota, please check your plan and billing details."}}'
  );
  assert.equal(quota429.type, 'quota_exhausted');

  const redactedAuth = normalizeHttpError(401, 'Invalid API key sk-live-secret999', ['sk-live-secret999']);
  assert.doesNotMatch(redactedAuth.message, /sk-live-secret999/);
  assert.match(redactedAuth.message, /\[REDACTED\]/);
});

test('isLocalProviderUrl detects localhost and 127.0.0.1 only', () => {
  assert.equal(isLocalProviderUrl('http://localhost:11434/v1'), true);
  assert.equal(isLocalProviderUrl('http://127.0.0.1:11434/v1'), true);
  assert.equal(isLocalProviderUrl('https://api.openai.com/v1'), false);
  assert.equal(isLocalProviderUrl('https://openrouter.ai/api/v1'), false);
});

test('computeCooldownMs honors Retry-After for rate limits and uses 1h for quota exhaustion', () => {
  assert.equal(computeCooldownMs('quota_exhausted'), 3_600_000);
  assert.equal(computeCooldownMs('rate_limit', '12'), 12_000);
  assert.equal(computeCooldownMs('rate_limit', null), 60_000);
  assert.equal(computeCooldownMs('auth_error'), null);
});

test('isModelUsable treats exhausted models with expired cooldown as usable', () => {
  const now = 1_000_000;
  assert.equal(isModelUsable({ status: 'active', cooldown_until: null }, now), true);
  assert.equal(isModelUsable({ status: 'exhausted', cooldown_until: now - 1 }, now), true);
  assert.equal(isModelUsable({ status: 'exhausted', cooldown_until: now }, now), true);
  assert.equal(isModelUsable({ status: 'exhausted', cooldown_until: now + 5_000 }, now), false);
  assert.equal(isModelUsable({ status: 'exhausted', cooldown_until: null }, now), false);
  assert.equal(isModelUsable({ status: 'error', cooldown_until: null }, now), false);
  assert.equal(isModelUsable({ status: 'error', cooldown_until: now - 5_000 }, now), false);
});

test('shouldAllowWakeupRetry enforces 10-minute cooldown after success or prior wakeup retry', () => {
  const now = 10 * 60 * 1000 + 5000;
  assert.equal(
    shouldAllowWakeupRetry({ lastForwardSuccessAt: null, lastWakeupRetryAt: null, now }),
    true
  );
  assert.equal(
    shouldAllowWakeupRetry({ lastForwardSuccessAt: now - 1000, lastWakeupRetryAt: null, now }),
    false
  );
  assert.equal(
    shouldAllowWakeupRetry({ lastForwardSuccessAt: null, lastWakeupRetryAt: now - 1000, now }),
    false
  );
  assert.equal(
    shouldAllowWakeupRetry({
      lastForwardSuccessAt: now - WAKEUP_RETRY_WINDOW_MS,
      lastWakeupRetryAt: now - WAKEUP_RETRY_WINDOW_MS,
      now,
    }),
    true
  );
});

test('parseCompletionResponse validates envelope and safety blocks for OpenAI-compatible responses', () => {
  const ok = parseCompletionResponse('openai_compatible', {
    choices: [{ message: { content: ' hello ' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.text, 'hello');
    assert.equal(ok.usage.totalTokens, 15);
  }

  const emptyValid = parseCompletionResponse('openai_compatible', {
    choices: [{ message: { content: '' }, finish_reason: 'stop' }],
  });
  assert.equal(emptyValid.ok, true);
  if (emptyValid.ok) assert.equal(emptyValid.text, '');

  const missingChoices = parseCompletionResponse('openai_compatible', { usage: {} });
  assert.equal(missingChoices.ok, false);
  if (!missingChoices.ok) assert.equal(missingChoices.error.type, 'other');

  const filtered = parseCompletionResponse('openai_compatible', {
    choices: [{ message: { content: '' }, finish_reason: 'content_filter' }],
  });
  assert.equal(filtered.ok, false);
  if (!filtered.ok) assert.equal(filtered.error.type, 'other');
});

test('parseCompletionResponse validates envelope and safety blocks for Anthropic responses', () => {
  const ok = parseCompletionResponse('anthropic', {
    content: [{ type: 'text', text: 'world' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 4, output_tokens: 6 },
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.text, 'world');
    assert.equal(ok.usage.totalTokens, 10);
  }

  const emptyValid = parseCompletionResponse('anthropic', { content: [], stop_reason: 'end_turn' });
  assert.equal(emptyValid.ok, true);
  if (emptyValid.ok) assert.equal(emptyValid.text, '');

  const missingContent = parseCompletionResponse('anthropic', { stop_reason: 'end_turn' });
  assert.equal(missingContent.ok, false);
  if (!missingContent.ok) assert.equal(missingContent.error.type, 'other');

  const refused = parseCompletionResponse('anthropic', {
    content: [{ type: 'text', text: '' }],
    stop_reason: 'refusal',
  });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.error.type, 'other');
});

test('parseCompletionResponse validates envelope and safety blocks for Gemini responses', () => {
  const ok = parseCompletionResponse('gemini', {
    candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 5 },
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.text, 'hi');
    assert.equal(ok.usage.totalTokens, 5);
  }

  const emptyValid = parseCompletionResponse('gemini', {
    candidates: [{ content: { parts: [{ text: '' }] }, finishReason: 'STOP' }],
  });
  assert.equal(emptyValid.ok, true);
  if (emptyValid.ok) assert.equal(emptyValid.text, '');

  const missingCandidates = parseCompletionResponse('gemini', {});
  assert.equal(missingCandidates.ok, false);
  if (!missingCandidates.ok) assert.equal(missingCandidates.error.type, 'other');

  const safetyFinish = parseCompletionResponse('gemini', {
    candidates: [{ finishReason: 'SAFETY' }],
  });
  assert.equal(safetyFinish.ok, false);
  if (!safetyFinish.ok) assert.equal(safetyFinish.error.type, 'other');

  const promptBlocked = parseCompletionResponse('gemini', {
    promptFeedback: { blockReason: 'SAFETY' },
    candidates: [],
  });
  assert.equal(promptBlocked.ok, false);
  if (!promptBlocked.ok) assert.equal(promptBlocked.error.type, 'other');
});

test('humanizeErrorMessage translates technical errors into calm plain-English messages', () => {
  assert.match(humanizeErrorMessage('Failed to reach upstream provider.'), /Couldn't connect/i);
  assert.match(humanizeErrorMessage('ERR_INVALID_IP_ADDRESS: Invalid IP'), /Couldn't connect/i);
  assert.match(humanizeErrorMessage('Provider returned HTTP 401: Unauthorized'), /API key|invalid key/i);
  assert.match(humanizeErrorMessage('429 Too many requests'), /rate limit/i);
  assert.match(humanizeErrorMessage('You exceeded your current quota, check billing'), /out of credits or billing problem/i);
  assert.match(humanizeErrorMessage('Invalid ACCESS_TOKEN supplied'), /access token/i);
  assert.match(humanizeErrorMessage('Request timed out after 30s'), /took too long/i);
  assert.match(humanizeErrorMessage('{"raw":"error"}'), /could not complete/i);
  assert.equal(humanizeErrorMessage('bad_request: Please enter a shorter title.'), 'Please enter a shorter title.');
  assert.equal(humanizeErrorMessage(''), 'Something went wrong. Please try again.');
});

