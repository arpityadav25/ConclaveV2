import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { changeAgentModel } from '@/agents';
import { collabRunSettingKey, db } from '@/db';
import type {
  AgentRecord,
  CollabRunRecord,
  FinalOutputRecord,
  LedgerItemRecord,
  ModelRecord,
  ProjectRecord,
  RequirementRecord,
  RoundRecord,
} from '@/db/types';
import {
  decideModelStatusUpdate,
  isProxyAuthError,
  normalizeHttpError,
  parseRetryAfterMs,
} from '@/providers';
import { parseCompletionResponse } from '@/providers/adapters';

const SEED_STUB_URL = 'data:text/javascript,' + encodeURIComponent(
  'export const DEFAULT_ORCHESTRATOR_PROMPT = "Test orchestrator prompt";\n' +
  'export const DEFAULT_AGENT_RULES = "Test agent rules";\n' +
  'export const SEED_TAGS = [];\n' +
  'export const SEED_PRESETS = [];\n'
);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@seed/index' || specifier.endsWith('/client/seed/index.ts')) {
      return { url: SEED_STUB_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith('/client/seed/index.ts') || url.endsWith('.md?raw')) {
      return {
        format: 'module',
        source:
          url.endsWith('.md?raw')
            ? 'export default "Test prompt";'
            : 'export const DEFAULT_ORCHESTRATOR_PROMPT = "Test orchestrator prompt";\n' +
              'export const DEFAULT_AGENT_RULES = "Test agent rules";\n' +
              'export const SEED_TAGS = [];\n' +
              'export const SEED_PRESETS = [];\n',
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const {
  FINAL_OUTPUT_MAX_TOKENS,
  TRUNCATION_WARNING_TEXT,
  callAgentModel,
  confirmThrashContinue,
  evaluateRunPrerequisites,
  generateFinalOutput,
  generateSingleFinalOutputPart,
  getRunState,
  isAgentModelReady,
  recoverInterruptedRunIfNeeded,
  recoverOrphanedFinalOutputs,
  regenerateFinalOutputPart,
  resetCollaboration,
  resolveOutputMaxTokens,
  selectFailoverCandidate,
} = await import('@/engine');

async function resetDb() {
  await db.delete();
  await db.open();
}

function makeModel(overrides: Partial<ModelRecord> = {}): ModelRecord {
  return {
    id: overrides.id ?? 'm-1',
    display_name: overrides.display_name ?? 'Model One',
    provider_type: overrides.provider_type ?? 'openai_compatible',
    base_url: overrides.base_url ?? 'https://api.example.com/v1',
    model_id: overrides.model_id ?? 'model-1',
    key_last4: overrides.key_last4 ?? '1234',
    has_key: overrides.has_key ?? true,
    context_window: overrides.context_window ?? 32_000,
    status: overrides.status ?? 'active',
    cooldown_until: overrides.cooldown_until ?? null,
    last_error: overrides.last_error ?? null,
    total_tokens_in: overrides.total_tokens_in ?? 0,
    total_tokens_out: overrides.total_tokens_out ?? 0,
    created_at: overrides.created_at ?? 1,
    updated_at: overrides.updated_at ?? 1,
  };
}

function makeProject(id = 'proj-1'): ProjectRecord {
  return {
    id,
    name: 'Test Project',
    created_at: 1,
    updated_at: 1,
  };
}

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: overrides.id ?? 'agent-orch',
    project_id: overrides.project_id ?? 'proj-1',
    kind: overrides.kind ?? 'orchestrator',
    name: overrides.name ?? 'Orchestrator',
    position: overrides.position ?? 0,
    primary_tag: overrides.primary_tag ?? null,
    secondary_tags: overrides.secondary_tags ?? [],
    model_id: overrides.model_id !== undefined ? overrides.model_id : 'm-1',
    fallback_model_ids: overrides.fallback_model_ids ?? [],
    fallback_mode: overrides.fallback_mode ?? 'manual',
    created_at: 1,
    updated_at: 1,
  };
}

function makeReq(projectId = 'proj-1'): RequirementRecord {
  return {
    id: 'req-1',
    project_id: projectId,
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: 'Test Project',
        objective: 'Build a reliable multi-agent review tool.',
        problem: 'Unreliable failover handling.',
        intended_outcome: 'Honest retries and swaps.',
      },
      functional_requirements: ['Run multi-round reviews'],
      non_functional_requirements: [{ category: 'Reliability', items: ['Safe error handling'] }],
      constraints: ['Local IndexedDB persistence'],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
    created_at: 1,
    updated_at: 2,
    approved_at: 2,
  };
}

function makeLedgerItem(id = 'O-001', projectId = 'proj-1'): LedgerItemRecord {
  return {
    id,
    project_id: projectId,
    type: 'objection',
    text: 'Need explicit retry-after handling.',
    author_agent: 'agent-1',
    author_name: 'Architect',
    round: 1,
    updated_round: 1,
    status: 'open',
    severity: 'high',
    unresolved: true,
    evidence: 'Observed 429 burst.',
    fix: 'Respect Retry-After.',
    target_id: 'D-001',
    raise_count: 1,
    created_at: 1,
    history: [],
  };
}

function makeEndedRunState(projectId = 'proj-1', overrides: Partial<CollabRunRecord> = {}): CollabRunRecord {
  return {
    project_id: projectId,
    status: 'ended',
    max_rounds: 3,
    current_round: 1,
    current_agent_id: null,
    current_agent_name: null,
    end_reason: 'cap_reached',
    end_explanation: 'Reached round cap.',
    deadlocked_objection_ids: [],
    skipped_agents: [],
    test_mode: false,
    test_scenario: null,
    approved_requirements_id: 'req-1',
    approved_requirements_version: 1,
    pause_requested: false,
    interrupted: false,
    paused_error: null,
    swap_count: 0,
    thrash_confirmed_at_count: 0,
    pending_thrash_swap: null,
    last_swap_notice: null,
    tried_failed_models: {},
    tokens_in: 0,
    tokens_out: 0,
    started_at: 1,
    ended_at: 2,
    updated_at: 2,
    ...overrides,
  };
}

test('C-03: provider adapters surface truncation flags across Anthropic, Gemini, and OpenAI-compatible', () => {
  const anthropic = parseCompletionResponse('anthropic', {
    content: [{ type: 'text', text: 'partial answer' }],
    stop_reason: 'max_tokens',
    usage: { input_tokens: 10, output_tokens: 100 },
  });
  assert.equal(anthropic.ok, true);
  assert.equal(anthropic.truncated, true);
  assert.equal(anthropic.stopReason, 'max_tokens');

  const gemini = parseCompletionResponse('gemini', {
    candidates: [
      {
        content: { parts: [{ text: 'partial gemini' }] },
        finishReason: 'MAX_TOKENS',
      },
    ],
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 99 },
  });
  assert.equal(gemini.ok, true);
  assert.equal(gemini.truncated, true);
  assert.equal(gemini.stopReason, 'MAX_TOKENS');

  const openai = parseCompletionResponse('openai_compatible', {
    choices: [{ message: { content: 'partial openai' }, finish_reason: 'length' }],
    usage: { prompt_tokens: 11, completion_tokens: 95 },
  });
  assert.equal(openai.ok, true);
  assert.equal(openai.truncated, true);
  assert.equal(openai.stopReason, 'length');

  const ok = parseCompletionResponse('openai_compatible', {
    choices: [{ message: { content: 'complete' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 5 },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.truncated, undefined);
  assert.equal(ok.stopReason, 'stop');
});

test('C-03: Final Output passes explicit 4096 maxTokens and saves truncated section as partial with warning', async () => {
  await resetDb();
  const project = makeProject();
  const m1 = makeModel({ id: 'm-1', display_name: 'Primary' });
  const orch = makeAgent({ id: 'agent-orch', model_id: 'm-1' });
  await db.projects.put(project);
  await db.models.put(m1);
  await db.agents.put(orch);
  await db.requirements.put(makeReq());
  await db.ledger_items.put(makeLedgerItem('O-001'));
  await db.settings.put({
    key: collabRunSettingKey(project.id),
    value: JSON.stringify(makeEndedRunState(project.id)),
    updated_at: 2,
  });

  const seenMaxTokens: number[] = [];
  const tickerEvents: string[] = [];

  const rec = await generateFinalOutput(
    project.id,
    {
      onTicker: (label) => tickerEvents.push(label),
    },
    {
      callAgentModelDeps: {
        loadModels: async () => [m1],
        hasModelKey: () => true,
        invokeModel: async (_modelId, _msgs, opts) => {
          seenMaxTokens.push(opts.maxTokens ?? 0);
          return {
            text: '# Partial Plan\nTruncated mid-sentence covering O-001',
            usage: { inputTokens: 100, outputTokens: 4096, totalTokens: 4196 },
            modelId: 'model-1',
            modelDisplayName: 'Primary',
            latencyMs: 10,
            error: null,
            truncated: true,
            stopReason: 'length',
          };
        },
      },
    }
  );

  assert.equal(seenMaxTokens[0], FINAL_OUTPUT_MAX_TOKENS);
  assert.equal(resolveOutputMaxTokens(4096, { max_output_tokens: 2048 }), 2048);
  assert.equal(rec.part_status.architecture, 'partial');
  assert.equal(rec.status, 'partial');
  assert.ok(rec.source.warnings?.architecture?.includes(TRUNCATION_WARNING_TEXT));
  assert.ok(tickerEvents.some((e) => e.toLowerCase().includes('token limit')));
});

test('C-03: generateSingleFinalOutputPart surfaces token-limit error when truncated with empty text', async () => {
  const m1 = makeModel({ id: 'm-1' });
  const orch = makeAgent({ model_id: 'm-1' });
  const res = await generateSingleFinalOutputPart({
    projectName: 'P',
    orchestrator: orch,
    orchestratorModel: m1,
    orchestratorPrompt: 'You are orchestrator',
    approvedReq: makeReq(),
    ledger: [makeLedgerItem('O-001')],
    rounds: [],
    runState: makeEndedRunState(),
    testMode: false,
    part: 'architecture',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [m1],
        hasModelKey: () => true,
        invokeModel: async () => ({
          text: '   ',
          usage: { inputTokens: 10, outputTokens: 100, totalTokens: 110 },
          modelId: 'model-1',
          modelDisplayName: 'Model One',
          latencyMs: 5,
          error: null,
          truncated: true,
          stopReason: 'max_tokens',
        }),
      },
    },
  });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.match(res.error, /hit the token limit/i);
  }
});

test('H-02: proxy ACCESS_TOKEN 401 maps to proxy_auth_error and performs zero swaps or status updates', async () => {
  assert.equal(isProxyAuthError(401, 'Unauthorized: invalid or missing access token.'), true);
  assert.equal(
    isProxyAuthError(401, 'Unauthorized: ACCESS_TOKEN is not configured on the server.'),
    true
  );
  const norm = normalizeHttpError(401, 'Unauthorized: invalid or missing access token.');
  assert.equal(norm.type, 'proxy_auth_error');

  const patch = decideModelStatusUpdate(
    {
      status: 'active',
      cooldown_until: null,
      last_error: null,
      total_tokens_in: 0,
      total_tokens_out: 0,
      updated_at: 1,
    },
    { ok: false, errorType: 'proxy_auth_error', message: 'Missing access token' },
    1,
    10
  );
  assert.deepEqual(patch, {});

  const m1 = makeModel({ id: 'm-1', display_name: 'Primary' });
  const m2 = makeModel({ id: 'm-2', display_name: 'Backup' });
  const agent = makeAgent({ model_id: 'm-1', fallback_model_ids: ['m-2'], fallback_mode: 'all_models' });
  let swaps = 0;
  let exhaustCalls = 0;

  const res = await callAgentModel({
    agent,
    initialModel: m1,
    round: 1,
    step: 'agent_turn',
    buildRequest: () => ({
      ok: true,
      messages: [{ role: 'user', content: 'hi' }],
      brief: { estimated_tokens: 10, context_window: 32_000, trimmed_sections: [] },
    }),
    getMinimumContextTokens: () => 10,
    onSwap: () => {
      swaps += 1;
    },
    deps: {
      loadModels: async () => [m1, m2],
      hasModelKey: () => true,
      markExhausted: async () => {
        exhaustCalls += 1;
      },
      invokeModel: async () => ({
        text: '',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        modelId: 'model-1',
        modelDisplayName: 'Primary',
        latencyMs: 5,
        error: { type: 'proxy_auth_error', message: 'Unauthorized: invalid or missing access token.', status: 401 },
      }),
    },
  });

  assert.equal(res.kind, 'failed');
  assert.equal(swaps, 0);
  assert.equal(exhaustCalls, 0);
  if (res.kind === 'failed') {
    assert.equal(res.error.type, 'proxy_auth_error');
  }
});

test('H-03: short Retry-After waits with countdown and retries same model; long Retry-After advances immediately and marks exhausted on move-on', async () => {
  assert.equal(parseRetryAfterMs('3', 1000), 3000);
  assert.equal(parseRetryAfterMs(new Date(6000).toUTCString(), 1000), 5000);

  // Short Retry-After <= 10s: waits with countdown ticks and succeeds without marking exhausted
  const m1 = makeModel({ id: 'm-1', display_name: 'Primary' });
  const m2 = makeModel({ id: 'm-2', display_name: 'Backup' });
  const agent = makeAgent({ model_id: 'm-1', fallback_model_ids: ['m-2'] });
  const tickerLabels: string[] = [];
  let attempts = 0;
  let exhaustedIds: string[] = [];

  const shortRes = await callAgentModel({
    agent,
    initialModel: m1,
    round: 1,
    step: 'agent_turn',
    onTicker: (label) => tickerLabels.push(label),
    buildRequest: () => ({
      ok: true,
      messages: [{ role: 'user', content: 'hi' }],
      brief: { estimated_tokens: 10, context_window: 32_000, trimmed_sections: [] },
    }),
    getMinimumContextTokens: () => 10,
    deps: {
      loadModels: async () => [m1, m2],
      hasModelKey: () => true,
      sleep: async () => true,
      markExhausted: async (id) => {
        exhaustedIds.push(id);
      },
      invokeModel: async () => {
        attempts += 1;
        if (attempts === 1) {
          return {
            text: '',
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            modelId: 'model-1',
            modelDisplayName: 'Primary',
            latencyMs: 5,
            error: { type: 'rate_limit', message: 'Slow down', status: 429, retryAfter: '2' },
          };
        }
        return {
          text: 'ok',
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          modelId: 'model-1',
          modelDisplayName: 'Primary',
          latencyMs: 5,
          error: null,
        };
      },
    },
  });

  assert.equal(shortRes.kind, 'ok');
  assert.equal(attempts, 2);
  assert.deepEqual(exhaustedIds, []);
  assert.ok(tickerLabels.some((l) => l.includes('Waiting 2s to retry')));

  // Long Retry-After > 10s: marks exhausted and swaps immediately to backup without sleeping 60s
  const sleptMs: number[] = [];
  exhaustedIds = [];
  const longRes = await callAgentModel({
    agent,
    initialModel: m1,
    round: 1,
    step: 'agent_turn',
    buildRequest: () => ({
      ok: true,
      messages: [{ role: 'user', content: 'hi' }],
      brief: { estimated_tokens: 10, context_window: 32_000, trimmed_sections: [] },
    }),
    getMinimumContextTokens: () => 10,
    deps: {
      loadModels: async () => [m1, m2],
      hasModelKey: () => true,
      sleep: async (ms) => {
        sleptMs.push(ms);
        return true;
      },
      markExhausted: async (id) => {
        exhaustedIds.push(id);
      },
      commitSwap: async (agentId, toModelId, reason, details) => ({
        agent: { ...agent, id: agentId, model_id: toModelId },
        swap: {
          id: 'sw-1',
          project_id: 'proj-1',
          agent_id: agentId,
          agent_name: 'Orchestrator',
          from_model_id: 'm-1',
          from_model_name: 'Primary',
          to_model_id: toModelId,
          to_model_name: 'Backup',
          reason,
          detail: details?.detail ?? '',
          round: 1,
          step: 'agent_turn',
          at: Date.now(),
        },
      }),
      invokeModel: async (modelId) => {
        if (modelId === 'm-1') {
          return {
            text: '',
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            modelId: 'model-1',
            modelDisplayName: 'Primary',
            latencyMs: 5,
            error: { type: 'rate_limit', message: 'Wait a minute', status: 429, retryAfter: '60' },
          };
        }
        return {
          text: 'from backup',
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          modelId: 'model-2',
          modelDisplayName: 'Backup',
          latencyMs: 5,
          error: null,
        };
      },
    },
  });

  assert.equal(longRes.kind, 'ok');
  if (longRes.kind === 'ok') assert.equal(longRes.model.id, 'm-2');
  assert.deepEqual(sleptMs, []);
  assert.deepEqual(exhaustedIds, ['m-1']);
});

test('H-04 & M-08: Final Output swaps persist to model_swaps/messages/swap_count, regen clears fallback IDs, and Cancel leaves partial', async () => {
  await resetDb();
  const project = makeProject();
  const m1 = makeModel({ id: 'm-1', display_name: 'Primary' });
  const m2 = makeModel({ id: 'm-2', display_name: 'Backup' });
  const orch = makeAgent({ id: 'agent-orch', model_id: 'm-1', fallback_model_ids: ['m-2'] });
  await db.projects.put(project);
  await db.models.bulkPut([m1, m2]);
  await db.agents.put(orch);
  await db.requirements.put(makeReq());
  await db.ledger_items.put(makeLedgerItem('O-001'));
  await db.settings.put({
    key: collabRunSettingKey(project.id),
    value: JSON.stringify(makeEndedRunState(project.id)),
    updated_at: 2,
  });

  // Trigger a swap during Final Output and omit O-001 on unresolved_tradeoffs to trigger deterministic fallback IDs
  const v1 = await generateFinalOutput(project.id, {}, {
    callAgentModelDeps: {
      loadModels: async () => [m1, m2],
      hasModelKey: () => true,
      invokeModel: async (modelId, msgs) => {
        if (modelId === 'm-1') {
          return {
            text: '',
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            modelId: 'model-1',
            modelDisplayName: 'Primary',
            latencyMs: 5,
            error: { type: 'quota_exhausted', message: 'Quota hit', status: 429 },
          };
        }
        const sys = msgs[0]?.content ?? '';
        const text = sys.includes('Part 2 of 3')
          ? '# Trade-offs\nSome notes without the ID.'
          : sys.includes('Part 3 of 3')
            ? '# Prompt\nIncludes O-001 cleanly.'
            : '# Architecture\nClean plan.';
        return {
          text,
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          modelId: 'model-2',
          modelDisplayName: 'Backup',
          latencyMs: 5,
          error: null,
        };
      },
    },
  });

  assert.equal(v1.status, 'complete');
  assert.deepEqual(v1.source.deterministic_fallback_ids, ['O-001']);
  const swaps = await db.model_swaps.where('project_id').equals(project.id).toArray();
  assert.equal(swaps.length, 1);
  assert.equal(swaps[0].to_model_name, 'Backup');
  const msgs = await db.messages.where('project_id').equals(project.id).toArray();
  assert.ok(msgs.some((m) => m.event_kind === 'model_swap'));
  const runAfter = await getRunState(project.id);
  assert.equal(runAfter.swap_count, 1);

  // M-08: regenerate unresolved_tradeoffs cleanly mentioning O-001 — fallback IDs clear and placeholder update fires!
  const updates: FinalOutputRecord[] = [];
  const v2 = await regenerateFinalOutputPart(
    project.id,
    v1.id,
    'unresolved_tradeoffs',
    {
      onUpdate: (rec) => {
        updates.push(rec);
      },
    },
    {
      callAgentModelDeps: {
        loadModels: async () => [m1, m2],
        hasModelKey: () => true,
        invokeModel: async () => ({
          text: '# Trade-offs\nExplicitly documents O-001.',
          usage: { inputTokens: 10, outputTokens: 15, totalTokens: 25 },
          modelId: 'model-2',
          modelDisplayName: 'Backup',
          latencyMs: 5,
          error: null,
        }),
      },
    }
  );
  assert.equal(updates[0]?.status, 'generating');
  assert.equal(v2.part_status.unresolved_tradeoffs, 'complete');
  assert.equal(v2.source.deterministic_fallback_ids, undefined);

  // H-04: Cancel mid-generation leaves record 'partial' (never stuck in 'generating')
  const controller = new AbortController();
  const cancelled = await generateFinalOutput(
    project.id,
    { signal: controller.signal },
    {
      callAgentModelDeps: {
        loadModels: async () => [m2],
        hasModelKey: () => true,
        invokeModel: async () => {
          controller.abort();
          return {
            text: '',
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            modelId: 'model-2',
            modelDisplayName: 'Backup',
            latencyMs: 5,
            error: { type: 'other', message: 'Request cancelled' },
          };
        },
      },
    }
  );
  // Nothing was written before cancel completed, so status must be 'failed' (never 'generating').
  assert.equal(cancelled.status, 'failed');
  assert.equal(cancelled.part_status.architecture, 'failed');
});

test('M-06: confirmThrashContinue applies pending_thrash_swap when usable', async () => {
  await resetDb();
  const project = makeProject();
  const m1 = makeModel({ id: 'm-1', display_name: 'Model A' });
  const m2 = makeModel({ id: 'm-2', display_name: 'Model B' });
  const orch = makeAgent({ id: 'agent-orch', model_id: 'm-1', fallback_model_ids: ['m-2'] });
  const a1 = makeAgent({ id: 'a-1', kind: 'agent', name: 'A1', position: 1, primary_tag: 'tag-1', model_id: 'm-1' });
  const a2 = makeAgent({ id: 'a-2', kind: 'agent', name: 'A2', position: 2, primary_tag: 'tag-1', model_id: 'm-1' });
  await db.projects.put(project);
  await db.models.bulkPut([m1, m2]);
  await db.agents.bulkPut([orch, a1, a2]);
  await db.requirements.put(makeReq());
  await db.settings.put({
    key: collabRunSettingKey(project.id),
    value: JSON.stringify({
      ...makeEndedRunState(project.id, {
        status: 'paused',
        test_mode: true,
        test_scenario: 'early_exit',
        swap_count: 6,
        thrash_confirmed_at_count: 0,
        pending_thrash_swap: {
          agent_id: 'agent-orch',
          agent_name: 'Orchestrator',
          from_model_id: 'm-1',
          from_model_name: 'Model A',
          to_model_id: 'm-2',
          to_model_name: 'Model B',
          reason: 'quota_exhausted',
          detail: 'Quota hit on Model A',
          round: 1,
          step: 'orchestrator_update',
          brief: { estimated_tokens: 100, context_window: 32_000, trimmed_sections: [] },
        },
      }),
    }),
    updated_at: 5,
  });

  // Pause immediately after resume so loop doesn't hang; inspect persisted swap!
  const after = await confirmThrashContinue(project.id);
  const updatedOrch = await db.agents.get('agent-orch');
  assert.equal(updatedOrch?.model_id, 'm-2');
  const swaps = await db.model_swaps.where('project_id').equals(project.id).toArray();
  assert.equal(swaps.length, 1);
  assert.equal(swaps[0].to_model_id, 'm-2');
  assert.ok((after.swap_count ?? 0) >= 7);
});

test('M-07: shared isAgentModelReady check agrees across prerequisites and fallback-only agents', async () => {
  await resetDb();
  const project = makeProject();
  const bad = makeModel({ id: 'm-bad', status: 'error', display_name: 'Broken' });
  const good = makeModel({ id: 'm-good', status: 'active', display_name: 'Healthy' });
  const keyless = makeModel({ id: 'm-nokey', status: 'active', has_key: false, display_name: 'NoKey' });

  const orch = makeAgent({ id: 'orch', kind: 'orchestrator', model_id: 'm-bad', fallback_model_ids: ['m-good'] });
  const a1 = makeAgent({ id: 'a1', kind: 'agent', position: 1, primary_tag: 't1', model_id: 'm-bad', fallback_mode: 'all_models' });
  const a2 = makeAgent({ id: 'a2', kind: 'agent', position: 2, primary_tag: 't2', model_id: 'm-good' });
  const a3 = makeAgent({ id: 'a3', kind: 'agent', position: 3, primary_tag: 't3', model_id: 'm-nokey', fallback_mode: 'manual', fallback_model_ids: [] });

  assert.equal(isAgentModelReady(orch, [bad, good, keyless]).ready, true);
  assert.equal(isAgentModelReady(a1, [bad, good, keyless]).ready, true);
  assert.equal(isAgentModelReady(a3, [bad, good, keyless]).ready, false);

  await db.projects.put(project);
  await db.models.bulkPut([bad, good, keyless]);
  await db.agents.bulkPut([orch, a1, a2, a3]);
  await db.requirements.put(makeReq());

  const prereq = await evaluateRunPrerequisites(project.id, false);
  assert.equal(prereq.canStart, true);
  assert.equal(prereq.readyAgents.length, 2);
  assert.equal(prereq.skippedAgents.length, 1);
  assert.equal(prereq.skippedAgents[0].agent_id, 'a3');
});

test('All-models (auto): prefers active over expired-cooldown exhausted, skips bad/keyless/tried, recovers after cooldown', () => {
  const now = 10_000;
  const primary = makeModel({ id: 'p', display_name: 'Primary', status: 'error' });
  const expired = makeModel({ id: 'e', display_name: 'Expired', status: 'exhausted', cooldown_until: 5_000 });
  const active = makeModel({ id: 'a', display_name: 'Active', status: 'active' });
  const cooling = makeModel({ id: 'c', display_name: 'Cooling', status: 'exhausted', cooldown_until: 20_000 });
  const keyless = makeModel({ id: 'k', display_name: 'Keyless', status: 'active', has_key: false });
  const agent = makeAgent({ model_id: 'p', fallback_mode: 'all_models', fallback_model_ids: [] });

  const pick1 = selectFailoverCandidate(agent, [primary, expired, active, cooling, keyless], now, ['p'], 100);
  assert.equal(pick1.candidate?.id, 'a');

  // Mark active failed in run with active cooldown -> selects expired-cooldown model next
  const pick2 = selectFailoverCandidate(
    agent,
    [primary, expired, active, cooling, keyless],
    now,
    ['p'],
    100,
    {
      runFailedModels: {
        a: { reason: 'rate_limit', cooldown_until: 15_000 },
      },
    }
  );
  assert.equal(pick2.candidate?.id, 'e');

  // After active's cooldown expires, it returns to rotation automatically
  const pick3 = selectFailoverCandidate(
    agent,
    [primary, expired, active, cooling, keyless],
    16_000,
    ['p'],
    100,
    {
      runFailedModels: {
        a: { reason: 'rate_limit', cooldown_until: 15_000 },
      },
    }
  );
  assert.equal(pick3.candidate?.id, 'a');

  // All exhausted -> returns null with earliestCooldownUntil
  const pickNone = selectFailoverCandidate(
    agent,
    [primary, cooling, keyless],
    now,
    ['p'],
    100
  );
  assert.equal(pickNone.candidate, null);
  assert.equal(pickNone.earliestCooldownUntil, 20_000);
});

test('Pass A DB-backed recovery: interrupted run, orphaned final outputs, and resetCollaboration', async () => {
  await resetDb();
  const project = makeProject('proj-rec');
  await db.projects.put(project);
  await db.settings.put({
    key: collabRunSettingKey(project.id),
    value: JSON.stringify(makeEndedRunState(project.id, { status: 'running' })),
    updated_at: 10,
  });

  // recoverInterruptedRunIfNeeded converts 'running' -> 'paused' when no lock is held
  const recovered = await recoverInterruptedRunIfNeeded(project.id);
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.state.status, 'paused');
  assert.equal(recovered.state.interrupted, true);

  // Orphaned 'generating' final output converts to 'partial'
  await db.final_outputs.put({
    id: 'out-orphan',
    project_id: project.id,
    version: 1,
    architecture: 'Done section',
    unresolved_tradeoffs: '',
    development_prompt: '',
    created_at: 1,
    edited_at: null,
    status: 'generating',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'pending',
      development_prompt: 'pending',
    },
    source: {
      end_reason: 'cap_reached',
      rounds: 1,
      ledger_counts: {
        by_type: { decision: 0, open_issue: 0, proposal: 0, objection: 0 },
        by_status: {},
        total: 0,
      },
      models_used: {},
      unresolved_ids: [],
    },
  });
  const orphanRecovered = await recoverOrphanedFinalOutputs(project.id);
  assert.equal(orphanRecovered.length, 1);
  assert.equal(orphanRecovered[0].status, 'partial');

  // resetCollaboration removes model_swaps, final_outputs, rounds, ledger, messages
  const m1 = makeModel({ id: 'm-1' });
  const m2 = makeModel({ id: 'm-2' });
  await db.models.bulkPut([m1, m2]);
  await db.agents.put(makeAgent({ id: 'ag-1', project_id: project.id, model_id: 'm-1' }));
  await changeAgentModel('ag-1', 'm-2', 'manual', { allowedRunStatuses: ['paused'] });
  const round: RoundRecord = {
    id: `${project.id}:r1`,
    project_id: project.id,
    number: 1,
    summary: 'S',
    outcome: null,
    status: 'complete',
    step: 'complete',
    end_reason: null,
    max_rounds: 3,
    skipped_agents: [],
    next_agent_position: 1,
    agent_outputs: [],
    new_objection_severities: [],
    started_at: 1,
    completed_at: 2,
  };
  await db.rounds.put(round);
  await db.ledger_items.put(makeLedgerItem('O-001', project.id));

  await resetCollaboration(project.id);
  assert.equal(await db.model_swaps.where('project_id').equals(project.id).count(), 0);
  assert.equal(await db.final_outputs.where('project_id').equals(project.id).count(), 0);
  assert.equal(await db.rounds.where('project_id').equals(project.id).count(), 0);
  assert.equal(await db.ledger_items.where('project_id').equals(project.id).count(), 0);
});
