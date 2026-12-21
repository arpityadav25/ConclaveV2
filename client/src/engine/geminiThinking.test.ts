import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { db } from '@/db';
import type { AgentRecord, MessageRecord, ModelRecord } from '@/db/types';
import { loadKeyStore, setAccessToken, setModelKey } from '@/vault';
import {
  buildCompletionRequest,
  buildGeminiThinkingConfig,
  formatBudgetExceededLabel,
  formatTokenUsageSummary,
  geminiRejectsMinimalThinkingLevel,
  isGeminiThinkingConfigError,
  isGeminiThoughtOnlyTruncation,
  parseCompletionResponse,
  resolveInitialGeminiThinkingParam,
} from '@/providers/adapters';
import {
  callModel,
  clearGeminiThinkingCache,
  getRememberedGeminiThinkingParam,
} from '@/providers/callModel';
import { AgentDiscussionTab } from '@/pages/collaboration/AgentDiscussionTab';
import { callAgentModel } from './callAgentModel';
import {
  GEMINI_AGENT_TURN_MAX_TOKENS,
  GEMINI_ORCH_UPDATE_MAX_TOKENS,
  MAX_TRUNCATION_RETRIES,
  buildTruncationPauseMessage,
  executeWithTruncationRetries,
  getEscalatedOutputMaxTokens,
  getInitialOutputMaxTokens,
  getThinkingEffortForAttempt,
} from './truncation';
import { GEMINI_FINAL_OUTPUT_MAX_TOKENS, FINAL_OUTPUT_MAX_TOKENS } from './finalOutputLogic';

function makeModel(overrides: Partial<ModelRecord> = {}): ModelRecord {
  return {
    id: 'gem-1',
    display_name: 'Gemini 3.8 Flash',
    provider_type: 'gemini',
    base_url: 'https://generativelanguage.googleapis.com',
    model_id: 'gemini-3.8-flash',
    key_last4: '',
    has_key: false,
    context_window: 128_000,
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
    id: 'orch-1',
    project_id: 'proj-gem',
    name: 'Coordinator',
    kind: 'orchestrator',
    primary_tag: null,
    secondary_tags: [],
    model_id: 'gem-1',
    fallback_mode: 'all_models',
    fallback_model_ids: [],
    position: 0,
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

test('Gemini adapter excludes thought parts, reads thoughtsTokenCount, and keeps non-Gemini unchanged', () => {
  const gemParsed = parseCompletionResponse('gemini', {
    candidates: [
      {
        finishReason: 'MAX_TOKENS',
        content: {
          parts: [
            { text: 'internal chain of thought', thought: true },
            { text: '' },
          ],
        },
      },
    ],
    usageMetadata: {
      promptTokenCount: 5898,
      candidatesTokenCount: 0,
      thoughtsTokenCount: 8192,
    },
  });

  assert.equal(gemParsed.ok, true);
  if (gemParsed.ok) {
    assert.equal(gemParsed.text, '');
    assert.equal(gemParsed.truncated, true);
    assert.equal(gemParsed.usage.inputTokens, 5898);
    assert.equal(gemParsed.usage.outputTokens, 0);
    assert.equal(gemParsed.usage.thinkingTokens, 8192);
    assert.equal(gemParsed.usage.totalTokens, 5898 + 0 + 8192);
    assert.equal(isGeminiThoughtOnlyTruncation(gemParsed), true);
    assert.equal(formatBudgetExceededLabel(gemParsed), 'Model used its whole budget thinking');
  }

  // OpenAI-compatible and Anthropic remain unaffected
  const oaiParsed = parseCompletionResponse('openai_compatible', {
    choices: [{ finish_reason: 'length', message: { content: 'partial' } }],
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
  });
  assert.equal(oaiParsed.ok, true);
  if (oaiParsed.ok) {
    assert.equal(oaiParsed.truncated, true);
    assert.equal(oaiParsed.usage.thinkingTokens, undefined);
    assert.equal(formatBudgetExceededLabel(oaiParsed), 'Output hit the token limit before finishing.');
  }

  const antParsed = parseCompletionResponse('anthropic', {
    stop_reason: 'max_tokens',
    content: [{ type: 'text', text: 'cut off' }],
    usage: { input_tokens: 80, output_tokens: 40 },
  });
  assert.equal(antParsed.ok, true);
  if (antParsed.ok) {
    assert.equal(antParsed.truncated, true);
    assert.equal(antParsed.usage.thinkingTokens, undefined);
  }
});

test('Gemini buildCompletionRequest sets mutually exclusive thinkingConfig and leaves non-Gemini clean', () => {
  assert.equal(resolveInitialGeminiThinkingParam('gemini-3.8-flash'), 'thinkingLevel');
  assert.equal(resolveInitialGeminiThinkingParam('gemini-helium'), 'thinkingLevel');
  assert.equal(resolveInitialGeminiThinkingParam('gemini-2.5-flash'), 'thinkingBudget');
  assert.equal(geminiRejectsMinimalThinkingLevel('gemini-4-argon'), true);
  assert.equal(geminiRejectsMinimalThinkingLevel('gemini-3.8-flash'), false);

  const reqLevel = buildCompletionRequest(
    'gemini',
    'https://generativelanguage.googleapis.com',
    'gemini-3.8-flash',
    'k',
    [{ role: 'user', content: 'hi' }],
    { maxTokens: 8192, thinkingEffort: 'low', geminiThinkingParam: 'thinkingLevel' }
  );
  const levelBody = reqLevel.body as Record<string, unknown>;
  const cfgLevel = (levelBody.generationConfig as Record<string, unknown>)?.thinkingConfig as Record<string, unknown>;
  assert.deepEqual(cfgLevel, { thinkingLevel: 'LOW' });
  assert.equal('thinkingBudget' in cfgLevel, false);

  const reqBudget = buildCompletionRequest(
    'gemini',
    'https://generativelanguage.googleapis.com',
    'gemini-2.5-flash',
    'k',
    [{ role: 'user', content: 'hi' }],
    { maxTokens: 8192, thinkingEffort: 'off', geminiThinkingParam: 'thinkingBudget' }
  );
  const budgetBody = reqBudget.body as Record<string, unknown>;
  const cfgBudget = (budgetBody.generationConfig as Record<string, unknown>)?.thinkingConfig as Record<string, unknown>;
  assert.deepEqual(cfgBudget, { thinkingBudget: 0 });
  assert.equal('thinkingLevel' in cfgBudget, false);

  assert.equal(buildGeminiThinkingConfig('none', 'low'), null);

  const oaiReq = buildCompletionRequest(
    'openai_compatible',
    'https://api.example.com/v1',
    'gpt-test',
    'k',
    [{ role: 'user', content: 'hi' }],
    { maxTokens: 1800, thinkingEffort: 'low' }
  );
  const oaiBody = (oaiReq.body ?? {}) as Record<string, unknown>;
  assert.equal('thinkingConfig' in oaiBody, false);
  assert.equal('thinking' in oaiBody, false);
});

test('Gemini headroom constants and escalation honor model.max_output_tokens cap', () => {
  const gem = makeModel();
  assert.equal(getInitialOutputMaxTokens('agent_turn', gem), GEMINI_AGENT_TURN_MAX_TOKENS);
  assert.equal(getInitialOutputMaxTokens('orchestrator_update', gem), GEMINI_ORCH_UPDATE_MAX_TOKENS);
  assert.equal(getInitialOutputMaxTokens('final_output', gem), GEMINI_FINAL_OUTPUT_MAX_TOKENS);
  assert.ok(GEMINI_AGENT_TURN_MAX_TOKENS >= 8192);
  assert.ok(GEMINI_ORCH_UPDATE_MAX_TOKENS >= 8192);
  assert.ok(GEMINI_FINAL_OUTPUT_MAX_TOKENS >= 16384);

  const cappedGem = makeModel({ max_output_tokens: 12_000 });
  assert.equal(getInitialOutputMaxTokens('final_output', cappedGem), 12_000);
  assert.equal(getEscalatedOutputMaxTokens(8_192, 1, cappedGem), 12_000);
  assert.equal(getEscalatedOutputMaxTokens(8_192, 2, cappedGem), 12_000);

  const oai = makeModel({ provider_type: 'openai_compatible', model_id: 'gpt-4o' });
  assert.equal(getInitialOutputMaxTokens('final_output', oai), FINAL_OUTPUT_MAX_TOKENS);
  assert.equal(getThinkingEffortForAttempt('gemini', 'gemini-3.8-flash', 0), 'low');
  assert.equal(getThinkingEffortForAttempt('gemini', 'gemini-3.8-flash', 1), 'minimal');
  assert.equal(getThinkingEffortForAttempt('gemini', 'gemini-2.5-flash', 1), 'off');
  assert.equal(getThinkingEffortForAttempt('gemini', 'gemini-4-argon', 1), 'low');
  assert.equal(getThinkingEffortForAttempt('openai_compatible', 'gpt-4o', 0), undefined);
});

test('executeWithTruncationRetries escalates budget, lowers thinking effort, disables failover, and succeeds on retry', async () => {
  const model = makeModel({ model_id: 'gemini-3.8-flash' });
  const agent = makeAgent();
  const attempts: Array<{ maxTokens: number; thinkingEffort?: string; disableFailover: boolean }> = [];
  const ticker: string[] = [];

  const outcome = await executeWithTruncationRetries({
    stepKind: 'orchestrator_update',
    stepLabel: 'Orchestrator ledger update',
    agent,
    initialModel: model,
    onTicker: (label) => ticker.push(label),
    invokeAttempt: async ({ maxTokens, thinkingEffort, disableFailover }) => {
      attempts.push({ maxTokens, thinkingEffort, disableFailover });
      if (attempts.length === 1) {
        return {
          kind: 'ok',
          agent,
          model,
          handoffUsed: null,
          swapsPerformed: [],
          attemptsUsed: 1,
          result: {
            text: '',
            truncated: true,
            stopReason: 'MAX_TOKENS',
            usage: { inputTokens: 5898, outputTokens: 0, thinkingTokens: 8000, totalTokens: 13898 },
            modelId: model.id,
            modelDisplayName: model.display_name,
            latencyMs: 120,
            error: null,
          },
        };
      }
      return {
        kind: 'ok',
        agent,
        model,
        handoffUsed: null,
        swapsPerformed: [],
        attemptsUsed: 1,
        result: {
          text: '{"rolling_summary":"ok","operations":[]}',
          truncated: false,
          stopReason: 'STOP',
          usage: { inputTokens: 5900, outputTokens: 180, thinkingTokens: 1200, totalTokens: 7280 },
          modelId: model.id,
          modelDisplayName: model.display_name,
          latencyMs: 140,
          error: null,
        },
      };
    },
  });

  assert.equal(outcome.kind, 'ok');
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], { maxTokens: 8192, thinkingEffort: 'low', disableFailover: false });
  assert.deepEqual(attempts[1], { maxTokens: 16384, thinkingEffort: 'minimal', disableFailover: true });
  assert.ok(ticker.some((t) => t.includes('Retrying with more room')));
  if (outcome.kind === 'ok') {
    assert.equal(outcome.wasTruncated, false);
    assert.equal(outcome.tokensIn, 5898 + 5900);
    assert.equal(outcome.tokensOut, 180);
    assert.equal(outcome.tokensThinking, 9200);
    assert.equal(outcome.tokenBreakdown[0]?.tokens_thinking, 9200);
  }
});

test('executeWithTruncationRetries exhausts 2 retries and builds thought-only pause message with no swap or failover', async () => {
  const model = makeModel({ id: 'gem-1', model_id: 'gemini-helium' });
  const backup = makeModel({ id: 'gem-2', display_name: 'Backup Gem', model_id: 'gemini-3.7-flash' });
  const agent = makeAgent({ model_id: 'gem-1', fallback_mode: 'all_models' });

  let swapCalls = 0;
  let markExhaustedCalls = 0;
  let failedInRunCalls = 0;
  let getSwapStateCalls = 0;
  const seenBudgets: number[] = [];

  const outcome = await executeWithTruncationRetries({
    stepKind: 'orchestrator_update',
    stepLabel: 'Orchestrator ledger update',
    agent,
    initialModel: model,
    invokeAttempt: async ({ maxTokens, thinkingEffort, disableFailover }) => {
      seenBudgets.push(maxTokens);
      return callAgentModel({
        agent,
        initialModel: model,
        round: 1,
        step: 'orchestrator_update',
        maxTokens,
        thinkingEffort,
        disableFailover,
        buildRequest: () => ({ ok: true, messages: [{ role: 'user', content: 'update' }] }),
        getMinimumContextTokens: () => 50,
        getSwapState: async () => {
          getSwapStateCalls += 1;
          return { swapCount: 0, confirmedAtCount: 0 };
        },
        onModelFailedInRun: async () => {
          failedInRunCalls += 1;
        },
        onSwap: async () => {
          swapCalls += 1;
        },
        deps: {
          loadModels: async () => [model, backup],
          hasModelKey: () => true,
          markExhausted: async () => {
            markExhaustedCalls += 1;
          },
          invokeModel: async () => ({
            text: '',
            truncated: true,
            stopReason: 'MAX_TOKENS',
            usage: {
              inputTokens: 5898,
              outputTokens: 0,
              thinkingTokens: maxTokens,
              totalTokens: 5898 + maxTokens,
            },
            modelId: model.id,
            modelDisplayName: model.display_name,
            latencyMs: 50,
            error: null,
          }),
        },
      });
    },
  });

  assert.equal(outcome.kind, 'ok');
  assert.deepEqual(seenBudgets, [8192, 16384, 32768]);
  assert.equal(swapCalls, 0);
  assert.equal(markExhaustedCalls, 0);
  assert.equal(failedInRunCalls, 0);
  assert.equal(getSwapStateCalls, 0);

  if (outcome.kind === 'ok') {
    assert.equal(outcome.exhaustedRetries, true);
    assert.equal(outcome.retriesUsed, MAX_TRUNCATION_RETRIES);
    assert.equal(outcome.thoughtOnly, true);
    const msg = buildTruncationPauseMessage({
      stepLabel: 'Orchestrator ledger update',
      budgetUsed: outcome.budgetUsed,
      tokensOut: outcome.lastTokensOut,
      tokensThinking: outcome.lastTokensThinking,
      thoughtOnly: outcome.thoughtOnly,
    });
    assert.match(msg, /Model used its whole budget thinking/);
    assert.match(msg, /32,768/);
    assert.match(msg, /thinking tokens/);
  }
});

test('callAgentModel with disableFailover: true never swaps, marks exhausted, or cascades in all_models mode', async () => {
  const m1 = makeModel({ id: 'gem-1', display_name: 'Primary' });
  const m2 = makeModel({ id: 'gem-2', display_name: 'Backup' });
  const agent = makeAgent({ model_id: 'gem-1', fallback_mode: 'all_models' });

  let swaps = 0;
  let exhausted = 0;
  let failedInRun = 0;
  let thrashChecks = 0;

  const res = await callAgentModel({
    agent,
    initialModel: m1,
    round: 1,
    step: 'orchestrator_update',
    maxTokens: 16384,
    thinkingEffort: 'minimal',
    disableFailover: true,
    buildRequest: () => ({ ok: true, messages: [{ role: 'user', content: 'hi' }] }),
    getMinimumContextTokens: () => 20,
    getSwapState: async () => {
      thrashChecks += 1;
      return { swapCount: 0, confirmedAtCount: 0 };
    },
    onModelFailedInRun: async () => {
      failedInRun += 1;
    },
    onSwap: async () => {
      swaps += 1;
    },
    deps: {
      loadModels: async () => [m1, m2],
      hasModelKey: () => true,
      markExhausted: async () => {
        exhausted += 1;
      },
      sleep: async () => true,
      invokeModel: async () => ({
        text: '',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        modelId: m1.id,
        modelDisplayName: m1.display_name,
        latencyMs: 10,
        error: { type: 'quota_exhausted', message: 'Quota exceeded', status: 429 },
      }),
    },
  });

  assert.equal(res.kind, 'failed');
  assert.equal(res.model?.id, 'gem-1');
  assert.equal(swaps, 0);
  assert.equal(exhausted, 0);
  assert.equal(failedInRun, 0);
  assert.equal(thrashChecks, 0);
});

test('callModel retries once without thinkingConfig on HTTP 400 and remembers per model', async () => {
  clearGeminiThinkingCache();
  await loadKeyStore();
  await setAccessToken('test-proxy-token');
  await setModelKey('gem-level-test', 'test-gem-key-1');
  await setModelKey('gem-budget-test', 'test-gem-key-2');
  await db.models.clear();
  await db.models.put(
    makeModel({ id: 'gem-level-test', model_id: 'gemini-3.8-flash-test', has_key: true })
  );
  await db.models.put(
    makeModel({ id: 'gem-budget-test', model_id: 'gemini-2.5-flash-test', has_key: true })
  );

  const origWindow = (globalThis as { window?: unknown }).window;
  const origFetch = globalThis.fetch;
  const seenBodies: Array<Record<string, unknown>> = [];

  (globalThis as { window?: unknown }).window = globalThis;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const rawBody = init?.body ? JSON.parse(String(init.body)) : {};
    // Proxy wraps upstream request under body or direct payload
    const innerBody = (rawBody.body ?? rawBody) as Record<string, unknown>;
    seenBodies.push(innerBody);
    const genCfg = innerBody.generationConfig as Record<string, unknown> | undefined;
    if (genCfg && 'thinkingConfig' in genCfg) {
      assert.equal(
        isGeminiThinkingConfigError(400, 'Invalid JSON payload received. Unknown name "thinkingConfig"'),
        true
      );
      return new Response(
        JSON.stringify({
          error: { message: 'Unknown name "thinkingConfig" at generation_config' },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [
          { finishReason: 'STOP', content: { parts: [{ text: '{"ok":true}' }] } },
        ],
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 10,
          thoughtsTokenCount: 25,
          totalTokenCount: 135,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    // 1) thinkingLevel model: 1st request includes thinkingLevel, gets 400, retries ONCE without it
    const r1 = await callModel('gem-level-test', [{ role: 'user', content: 'hi' }], {
      maxTokens: 8192,
      thinkingEffort: 'low',
    });
    assert.equal(r1.error, null);
    assert.equal(r1.text, '{"ok":true}');
    assert.equal(r1.usage.thinkingTokens, 25);
    assert.equal(seenBodies.length, 2);
    assert.deepEqual(
      (seenBodies[0].generationConfig as Record<string, unknown>).thinkingConfig,
      { thinkingLevel: 'LOW' }
    );
    assert.equal(
      'thinkingConfig' in (seenBodies[1].generationConfig as Record<string, unknown>),
      false
    );
    assert.equal(getRememberedGeminiThinkingParam('gemini-3.8-flash-test'), 'none');

    // Model must remain active (400 thinking fallback is not a model failure)
    const savedModel = await db.models.get('gem-level-test');
    assert.equal(savedModel?.status, 'active');

    // 2) Next call on same model omits thinkingConfig immediately (no 400 round-trip)
    const r2 = await callModel('gem-level-test', [{ role: 'user', content: 'again' }], {
      maxTokens: 8192,
      thinkingEffort: 'low',
    });
    assert.equal(r2.error, null);
    assert.equal(seenBodies.length, 3);
    assert.equal(
      'thinkingConfig' in (seenBodies[2].generationConfig as Record<string, unknown>),
      false
    );

    // 3) gemini-2.5 model starts with thinkingBudget, falls back once, remembers 'none'
    const r3 = await callModel('gem-budget-test', [{ role: 'user', content: 'hi' }], {
      maxTokens: 8192,
      thinkingEffort: 'low',
    });
    assert.equal(r3.error, null);
    assert.equal(seenBodies.length, 5);
    assert.deepEqual(
      (seenBodies[3].generationConfig as Record<string, unknown>).thinkingConfig,
      { thinkingBudget: 512 }
    );
    assert.equal(
      'thinkingConfig' in (seenBodies[4].generationConfig as Record<string, unknown>),
      false
    );
    assert.equal(getRememberedGeminiThinkingParam('gemini-2.5-flash-test'), 'none');
  } finally {
    globalThis.fetch = origFetch;
    if (origWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = origWindow;
    }
    clearGeminiThinkingCache();
  }
});

test('AgentDiscussionTab displays thinking tokens separately when present', () => {
  assert.equal(
    formatTokenUsageSummary({ tokensIn: 5898, tokensOut: 0, tokensThinking: 1800 }),
    '5898 in / 0 out / 1800 thinking'
  );
  assert.equal(
    formatTokenUsageSummary({ tokensIn: 5898, tokensOut: 246, tokensThinking: 0 }),
    '5898 in / 246 out'
  );

  const agentMsg: MessageRecord = {
    id: 'm-1',
    project_id: 'p-1',
    channel: 'agent_discussion',
    author: 'agent',
    author_agent_id: 'a-1',
    author_name: 'Architect',
    content: 'Invalid structured response — skipped.',
    round: 1,
    model_used: 'gemini-3.8-flash',
    tokens_in: 5898,
    tokens_out: 0,
    tokens_thinking: 1800,
    latency_ms: 420,
    invalid_turn: true,
    created_at: 1,
    attachment_ids: [],
    token_breakdown: [
      { model: 'gemini-3.8-flash', tokens_in: 5898, tokens_out: 0, tokens_thinking: 1800, role: 'initial' },
    ],
  };

  const coordMsg: MessageRecord = {
    id: 'm-2',
    project_id: 'p-1',
    channel: 'agent_discussion',
    author: 'orchestrator',
    author_agent_id: 'orchestrator',
    author_name: 'Orchestrator',
    event_kind: 'warning',
    content: 'Model used its whole budget thinking on Orchestrator ledger update.',
    round: 1,
    model_used: 'gemini-helium',
    tokens_in: 5898,
    tokens_out: 0,
    tokens_thinking: 8192,
    latency_ms: 500,
    created_at: 2,
    attachment_ids: [],
  };

  const html = renderToStaticMarkup(
    React.createElement(AgentDiscussionTab, {
      projectName: 'Test Project',
      loading: false,
      discRoundFilter: 'all',
      onRoundFilterChange: () => {},
      discAgentFilter: 'all',
      onAgentFilterChange: () => {},
      roundNumbers: [1],
      discussionAuthors: ['Architect'],
      allMessages: [agentMsg, coordMsg],
      groupedMessages: [{ key: 'r1', label: 'Round 1', items: [agentMsg, coordMsg] }],
      roundOutputLookup: new Map(),
      expandedRawIds: new Set<string>(),
      onToggleRaw: () => {},
    })
  );

  assert.ok(html.includes('5898 in / 0 out / 1800 thinking'));
  assert.ok(html.includes('5898 in / 0 out / 8192 thinking'));
});
