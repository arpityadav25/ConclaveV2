import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '@/db';
import type { AgentRecord, ModelRecord } from '@/db/types';
import { loadKeyStore, setAccessToken, setModelKey } from '@/vault';
import {
  NON_CHAT_ID_KEYWORDS,
  VALIDATION_MAX_TOKENS,
  classifyLimitReason,
  clearExpiredCooldowns,
  computeCooldownMs,
  createModelRecord,
  detectNonChatModel,
  formatLocalResetTime,
  humanizeErrorMessage,
  isModelNonChat,
  isModelUsable,
  parseListModelsDetailed,
  parseModelLimitFromError,
  parseRetryWaitFromBodyMs,
  recheckModel,
  resetModelTokenUsage,
  validateAndDiscoverModels,
} from '@/providers';
import { changeAgentModel, updateAgent } from '@/agents';
import {
  hasUsableFallbackModel,
  isAgentModelReady,
  selectFailoverCandidate,
} from '@/engine/failover';

if (typeof globalThis.window === 'undefined') {
  (globalThis as unknown as { window: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } }).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
}

async function resetTestDb() {
  await db.delete();
  await db.open();
  await loadKeyStore();
  await setAccessToken('test-proxy-token-1234');
}

function makeModel(overrides: Partial<ModelRecord> & { id: string; model_id: string }): ModelRecord {
  return {
    display_name: overrides.model_id,
    provider_type: 'openai_compatible',
    base_url: 'https://api.example.com/v1',
    key_last4: '1234',
    has_key: true,
    context_window: 32_000,
    max_output_tokens: null,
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

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: overrides.id ?? 'agent-1',
    project_id: overrides.project_id ?? 'proj-1',
    kind: overrides.kind ?? 'agent',
    name: overrides.name ?? 'Architect',
    primary_tag: null,
    secondary_tags: [],
    model_id: null,
    fallback_model_ids: [],
    fallback_mode: 'manual',
    position: 1,
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

test('detectNonChatModel flags non-chat models by provider metadata first', () => {
  assert.equal(detectNonChatModel('custom-model-a', { type: 'embedding' }).isNonChat, true);
  assert.equal(detectNonChatModel('custom-model-b', { model_type: 'moderation' }).isNonChat, true);
  assert.equal(detectNonChatModel('custom-model-c', { capabilities: ['rerank'] }).isNonChat, true);
  assert.equal(detectNonChatModel('custom-model-d', { capabilities: { chat: false } }).isNonChat, true);
  assert.equal(
    detectNonChatModel('custom-model-e', { capabilities: { image_generation: true, chat: false } }).isNonChat,
    true
  );
  assert.equal(
    detectNonChatModel('custom-model-f', { architecture: { output_modalities: ['image'] } }).isNonChat,
    true
  );
  assert.equal(
    detectNonChatModel('custom-model-g', { architecture: { modality: 'text->embeddings' } }).isNonChat,
    true
  );
  assert.equal(
    detectNonChatModel('custom-model-h', { supportedGenerationMethods: ['embedContent'] }).isNonChat,
    true
  );
  // Genuine chat models pass
  assert.equal(
    detectNonChatModel('llama-3.3-70b-versatile', {
      capabilities: ['chat', 'completion'],
      architecture: { output_modalities: ['text'] },
    }).isNonChat,
    false
  );
  assert.equal(
    detectNonChatModel('gemini-2.5-flash', {
      supportedGenerationMethods: ['generateContent', 'countTokens'],
    }).isNonChat,
    false
  );
});

test('detectNonChatModel flags every required ID keyword', () => {
  for (const keyword of NON_CHAT_ID_KEYWORDS) {
    const id = `provider/my-${keyword}-model-v2`;
    const res = detectNonChatModel(id);
    assert.equal(res.isNonChat, true, `Expected keyword "${keyword}" to flag ${id}`);
    assert.ok(res.reason?.toLowerCase().includes(keyword));
  }
  assert.equal(detectNonChatModel('meta-llama/llama-prompt-guard-2-86m').isNonChat, true);
  assert.equal(detectNonChatModel('qwen/qwen3.8-27b').isNonChat, false);
});

test('parseListModelsDetailed preserves non-chat flags and hides none from metadata list', () => {
  const parsed = parseListModelsDetailed('openai_compatible', {
    data: [
      { id: 'meta-llama/llama-prompt-guard-2-86m' },
      { id: 'custom-scorer', type: 'classifier' },
      { id: 'llama-3.3-70b-versatile' },
    ],
  });
  assert.equal(parsed.length, 3);
  const guard = parsed.find((m) => m.id === 'meta-llama/llama-prompt-guard-2-86m');
  const scorer = parsed.find((m) => m.id === 'custom-scorer');
  const chat = parsed.find((m) => m.id === 'llama-3.3-70b-versatile');
  assert.equal(guard?.isNonChat, true);
  assert.equal(scorer?.isNonChat, true);
  assert.equal(chat?.isNonChat, false);
});

test('non-chat models are blocked from agents, backups, All-models failover, and Orchestrator', async () => {
  await resetTestDb();
  await db.projects.put({ id: 'proj-1', name: 'Test', created_at: 1, updated_at: 1 });
  const guardModel = await createModelRecord({
    displayName: 'Prompt Guard',
    providerType: 'openai_compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    modelId: 'meta-llama/llama-prompt-guard-2-86m',
    apiKey: 'gsk-test-1234',
    contextWindow: 512,
  });
  const chatModel = await createModelRecord({
    displayName: 'Llama Chat',
    providerType: 'openai_compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    modelId: 'llama-3.3-70b-versatile',
    apiKey: 'gsk-test-5678',
    contextWindow: 32_000,
  });

  assert.equal(isModelNonChat(guardModel), true);
  assert.equal(guardModel.status, 'error');
  assert.equal(isModelUsable(guardModel), false);

  const specialist = makeAgent({ id: 'a1', kind: 'agent', name: 'Specialist', model_id: chatModel.id });
  const orchestrator = makeAgent({ id: 'o1', kind: 'orchestrator', name: 'Orchestrator', model_id: chatModel.id });
  await db.agents.bulkPut([specialist, orchestrator]);

  // Blocked primary assignment on agent and orchestrator
  await assert.rejects(
    () => updateAgent(specialist.id, { model_id: guardModel.id }),
    /not a chat model/i
  );
  await assert.rejects(
    () => updateAgent(orchestrator.id, { model_id: guardModel.id }),
    /not a chat model/i
  );
  await assert.rejects(
    () => changeAgentModel(specialist.id, guardModel.id, 'manual'),
    /not a chat model/i
  );
  await assert.rejects(
    () => changeAgentModel(orchestrator.id, guardModel.id, 'manual'),
    /not a chat model/i
  );

  // Blocked backup assignment
  await assert.rejects(
    () => updateAgent(specialist.id, { fallback_model_ids: [guardModel.id] }),
    /not a chat model/i
  );

  // Blocked in manual and All-models failover
  const manualRes = selectFailoverCandidate(
    { model_id: chatModel.id, fallback_model_ids: [guardModel.id], fallback_mode: 'manual' },
    [chatModel, guardModel],
    Date.now(),
    [chatModel.id],
    500
  );
  assert.equal(manualRes.candidate, null);
  assert.equal(manualRes.skipped[0]?.reason, 'not a chat model');

  const allRes = selectFailoverCandidate(
    { model_id: chatModel.id, fallback_model_ids: [], fallback_mode: 'all_models' },
    [chatModel, guardModel],
    Date.now(),
    [chatModel.id],
    500
  );
  assert.equal(allRes.candidate, null);
  assert.equal(allRes.skipped[0]?.reason, 'not a chat model');

  assert.equal(
    hasUsableFallbackModel(
      { model_id: chatModel.id, fallback_model_ids: [], fallback_mode: 'all_models' },
      [chatModel, guardModel]
    ),
    false
  );
  const readiness = isAgentModelReady(
    { model_id: guardModel.id, fallback_model_ids: [], fallback_mode: 'all_models' },
    [guardModel]
  );
  assert.equal(readiness.ready, false);
  assert.match(readiness.reason, /not a chat model/i);
});

test('parseModelLimitFromError extracts max output tokens and context window from provider errors', () => {
  assert.deepEqual(
    parseModelLimitFromError('max_tokens must be less than or equal to 512 for this model'),
    { maxOutputTokens: 512 }
  );
  assert.deepEqual(
    parseModelLimitFromError('max_output_tokens must be <= 4096.'),
    { maxOutputTokens: 4096 }
  );
  assert.deepEqual(
    parseModelLimitFromError('This model supports at most 2048 output tokens.'),
    { maxOutputTokens: 2048 }
  );
  assert.deepEqual(
    parseModelLimitFromError("This model's maximum context length is 8192 tokens."),
    { contextWindow: 8192 }
  );
  assert.deepEqual(
    parseModelLimitFromError('context window cannot exceed 16,384 tokens'),
    { contextWindow: 16384 }
  );
});

test('validation calls use small max_tokens (16), learn limits, and retry when clamped lower', async () => {
  await resetTestDb();
  const capturedBodies: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const envelope = JSON.parse(String(init?.body ?? '{}')) as {
      url: string;
      method: string;
      body?: Record<string, unknown>;
    };
    if (envelope.method === 'GET' && envelope.url.endsWith('/models')) {
      return new Response(
        JSON.stringify({ data: [{ id: 'tiny-chat-model' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    capturedBodies.push(envelope.body ?? {});
    if (capturedBodies.length === 1) {
      return new Response(
        JSON.stringify({
          error: { message: 'max_tokens must be less than or equal to 8 for this model' },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    assert.equal(VALIDATION_MAX_TOKENS, 16);
    const res = await validateAndDiscoverModels({
      providerType: 'openai_compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test-1234',
      modelId: 'tiny-chat-model',
    });
    assert.equal(res.ok, true);
    assert.equal(res.learnedMaxOutputTokens, 8);
    assert.equal(capturedBodies.length, 2);
    assert.equal(capturedBodies[0].max_tokens, 16);
    assert.equal(capturedBodies[1].max_tokens, 8);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('recheckModel stores learned limits, sets status error on failure (never Ready), and clears error on success', async () => {
  await resetTestDb();
  const modelId = 'model-check-1';
  await setModelKey(modelId, 'sk-check-9999');
  await db.models.put(
    makeModel({
      id: modelId,
      model_id: 'custom-chat-model',
      status: 'active',
      last_error: null,
    })
  );

  const originalFetch = globalThis.fetch;
  let shouldPass = false;

  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const envelope = JSON.parse(String(init?.body ?? '{}')) as {
      url: string;
      method: string;
    };
    if (envelope.method === 'GET' && envelope.url.endsWith('/models')) {
      return new Response(
        JSON.stringify({ data: [{ id: 'custom-chat-model' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (!shouldPass) {
      return new Response(
        JSON.stringify({
          error: { message: 'max_tokens must be less than or equal to 512 and context length is 4096' },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    // Failing re-check must NOT stay active ("Ready")
    const failRes = await recheckModel(modelId);
    assert.equal(failRes.ok, false);
    const afterFail = await db.models.get(modelId);
    assert.equal(afterFail?.status, 'error');
    assert.ok(afterFail?.last_error);
    assert.equal(afterFail?.max_output_tokens, 512);
    assert.equal(afterFail?.context_window, 4096);

    // Passing re-check clears old error and restores Ready
    shouldPass = true;
    const okRes = await recheckModel(modelId);
    assert.equal(okRes.ok, true);
    const afterOk = await db.models.get(modelId);
    assert.equal(afterOk?.status, 'active');
    assert.equal(afterOk?.last_error, null);
    assert.equal(afterOk?.cooldown_until, null);
    assert.equal(afterOk?.max_output_tokens, 512);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('limit reason categories separate rate limit, free-tier/daily usage limit, billing, and invalid key', () => {
  const now = new Date('2026-12-20T17:00:00Z').getTime();
  const futureReset = now + 45_000;
  const futureHour = now + 3_600_000;

  // Rate limit with seconds hint — never mentions billing
  const rateWait = parseRetryWaitFromBodyMs('Rate limit reached. Please try again in 12.5s.');
  assert.equal(rateWait, 12_500);
  const rateCat = classifyLimitReason('Rate limit reached. Please try again in 12.5s.', {
    status: 429,
    now,
  });
  assert.equal(rateCat.category, 'rate_limit');
  assert.match(rateCat.message, /rate limit \(resets in about 13 seconds\)/i);
  assert.doesNotMatch(rateCat.message, /billing|credit/i);

  // Rate limit with explicit cooldown timestamp
  const rateAt = classifyLimitReason('429 Too many requests', {
    cooldownUntilMs: futureReset,
    now,
  });
  assert.equal(rateAt.category, 'rate_limit');
  assert.match(rateAt.message, new RegExp(formatLocalResetTime(futureReset).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(rateAt.message, /billing|credit/i);

  // Free-tier / daily usage limit — never mentions billing
  const dailyCat = classifyLimitReason(
    'RESOURCE_EXHAUSTED: Free tier daily quota exceeded (RPD limit reached)',
    { status: 429, cooldownUntilMs: futureHour, now }
  );
  assert.equal(dailyCat.category, 'usage_limit');
  assert.match(dailyCat.message, /daily or free-tier usage limit reached \(available again at /i);
  assert.doesNotMatch(dailyCat.message, /billing|credit/i);

  const humanizedDaily = humanizeErrorMessage('RESOURCE_EXHAUSTED: quota exceeded', undefined, {
    cooldownUntilMs: futureHour,
    now,
  });
  assert.match(humanizedDaily, /daily or free-tier usage limit reached/i);
  assert.doesNotMatch(humanizedDaily, /billing|credit/i);

  // Billing / out of credits — mentions billing only when provider says so
  const billingCat = classifyLimitReason(
    'You exceeded your current quota, please check your plan and billing details.',
    { status: 429, now }
  );
  assert.equal(billingCat.category, 'billing');
  assert.equal(billingCat.message, 'out of credits or billing problem (check your billing)');

  const http402 = classifyLimitReason('Payment required', { status: 402, now });
  assert.equal(http402.category, 'billing');

  // Invalid key
  const authCat = classifyLimitReason('Invalid API key', { status: 401, now });
  assert.equal(authCat.category, 'invalid_key');
  assert.equal(authCat.message, 'invalid key');
  assert.match(humanizeErrorMessage('HTTP 401: Unauthorized'), /invalid key/i);

  // Body retry delay flows into computeCooldownMs
  assert.equal(
    computeCooldownMs('rate_limit', null, now, 'Please try again in 22s'),
    22_000
  );
  assert.equal(
    computeCooldownMs('quota_exhausted', null, now, 'RESOURCE_EXHAUSTED retryDelay: "40s"'),
    40_000
  );
});

test('clearExpiredCooldowns automatically un-pauses models and clears stale error after reset time', async () => {
  await resetTestDb();
  const now = 2_000_000;
  await db.models.put(
    makeModel({
      id: 'm-expired',
      model_id: 'qwen/qwen3.8-27b',
      status: 'exhausted',
      cooldown_until: now - 1000,
      last_error: 'daily or free-tier usage limit reached',
    })
  );
  await db.models.put(
    makeModel({
      id: 'm-active-cd',
      model_id: 'llama-3.3-70b-versatile',
      status: 'exhausted',
      cooldown_until: now + 60_000,
      last_error: 'rate limit (resets in about 60 seconds)',
    })
  );

  const cleared = await clearExpiredCooldowns(now);
  assert.equal(cleared, 1);

  const expired = await db.models.get('m-expired');
  const activeCd = await db.models.get('m-active-cd');
  assert.equal(expired?.status, 'active');
  assert.equal(expired?.cooldown_until, null);
  assert.equal(expired?.last_error, null);
  assert.equal(isModelUsable(expired!, now), true);

  assert.equal(activeCd?.status, 'exhausted');
  assert.equal(isModelUsable(activeCd!, now), false);
});

test('resetModelTokenUsage zeroes cumulative usage counters without altering status or limits', async () => {
  await resetTestDb();
  const now = 3_000_000;
  await db.models.put(
    makeModel({
      id: 'm-usage-reset',
      model_id: 'gemini-2.5-flash',
      status: 'exhausted',
      cooldown_until: now + 60_000,
      last_error: 'rate limit',
      context_window: 128_000,
      max_output_tokens: 8_192,
      total_tokens_in: 159_109,
      total_tokens_out: 26_037,
    })
  );

  const reset = await resetModelTokenUsage('m-usage-reset');
  assert.equal(reset.total_tokens_in, 0);
  assert.equal(reset.total_tokens_out, 0);
  assert.equal(reset.status, 'exhausted');
  assert.equal(reset.cooldown_until, now + 60_000);
  assert.equal(reset.last_error, 'rate limit');
  assert.equal(reset.context_window, 128_000);
  assert.equal(reset.max_output_tokens, 8_192);

  const stored = await db.models.get('m-usage-reset');
  assert.equal(stored?.total_tokens_in, 0);
  assert.equal(stored?.total_tokens_out, 0);
});
