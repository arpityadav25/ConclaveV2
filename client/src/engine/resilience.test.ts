import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../db/index';
import type {
  AgentRecord,
  LedgerItemRecord,
  ModelRecord,
  ModelSwapRecord,
  RequirementRecord,
  RoundAgentOutputRecord,
  RoundRecord,
  TagRecord,
} from '../db/types';
import { validateBackupJson } from '../db/backup';
import { buildModelSwapRecord, stripModelFromAgentsPure } from '../agents/index';
import { buildAgentTurnContext, computeMinimumHandoffTokens, buildOrchestratorUpdateContext } from './context';
import { callAgentModel } from './callAgentModel';
import {
  FAILOVER_TEST_FALLBACK1_ID,
  FAILOVER_TEST_FALLBACK2_ID,
  FAILOVER_TEST_PRIMARY_ID,
} from './testStandIn';
import { estimateTokens } from '../orchestrator/context';
import type { CallModelResult, NormalizedErrorType } from '../providers/types';

function makeModel(overrides: Partial<ModelRecord> = {}): ModelRecord {
  return {
    id: overrides.id ?? 'm1',
    display_name: overrides.display_name ?? 'Model 1',
    provider_type: 'openai_compatible',
    base_url: 'https://api.openai.com/v1',
    model_id: overrides.model_id ?? 'gpt-4o-mini',
    key_last4: '1234',
    has_key: true,
    context_window: overrides.context_window ?? 32_000,
    status: overrides.status ?? 'active',
    cooldown_until: overrides.cooldown_until ?? null,
    last_error: overrides.last_error ?? null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 1,
    updated_at: 1,
  };
}

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: overrides.id ?? 'a1',
    project_id: overrides.project_id ?? 'p1',
    kind: overrides.kind ?? 'agent',
    name: overrides.name ?? 'Architect',
    primary_tag: overrides.primary_tag ?? 'sys-arch',
    secondary_tags: overrides.secondary_tags ?? [],
    model_id: overrides.model_id === undefined ? 'm1' : overrides.model_id,
    fallback_model_ids: overrides.fallback_model_ids ?? [],
    position: overrides.position ?? 1,
    created_at: 1,
    updated_at: 1,
  };
}

function makeTag(): TagRecord {
  return {
    id: 'sys-arch',
    name: 'System Architect',
    category: 'Technical',
    mission: 'Design resilient system boundaries.',
    focus_areas: ['modularity', 'resilience'],
    challenges: ['hidden coupling'],
    out_of_scope: ['implementation code'],
    output_format: 'JSON',
    is_seeded: true,
    updated_at: 1,
  };
}

function makeReq(goal = 'Build a resilient planning tool.'): RequirementRecord {
  return {
    id: 'req-1',
    project_id: 'p1',
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: 'Agent Council Test',
        objective: goal,
        problem: 'Models run out of quota mid-run.',
        intended_outcome: 'Seamless failover with handoff brief.',
      },
      functional_requirements: ['Failover', 'Audit log'],
      non_functional_requirements: [{ category: 'Resilience', items: ['Atomic swaps'] }],
      constraints: ['Local-first browser storage'],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
    created_at: 1,
    updated_at: 2,
    approved_at: 2,
  };
}

function makeLedgerItem(overrides: Partial<LedgerItemRecord>): LedgerItemRecord {
  return {
    id: overrides.id ?? 'obj-1',
    project_id: 'p1',
    type: overrides.type ?? 'objection',
    text: overrides.text ?? 'Open critical objection text',
    author_agent: 'a1',
    author_name: 'Architect',
    round: overrides.round ?? 1,
    severity: overrides.severity ?? 'high',
    status: overrides.status ?? 'open',
    created_at: 1,
    updated_round: overrides.updated_round ?? 1,
  };
}

function makeTurnOutput(
  agentId: string,
  agentName: string,
  marker: string,
  padChars = 0
): RoundAgentOutputRecord {
  return {
    agent_id: agentId,
    agent_name: agentName,
    primary_tag: 'sys-arch',
    position: 1,
    model_used: 'Model 1',
    tokens_in: 100,
    tokens_out: 50,
    latency_ms: 10,
    status: 'valid',
    validation_error: null,
    raw_response: '{}',
    output: {
      agreements: [{ ref: 'prop-1', note: `${marker}${'x'.repeat(padChars)}` }],
      objections: [],
      proposals: [],
      position_changes: [],
    },
    created_at: 1,
  };
}

function okResult(model: ModelRecord, text = 'ok'): CallModelResult {
  return {
    text,
    usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    error: null,
    modelId: model.id,
    modelDisplayName: model.display_name,
    latencyMs: 5,
  };
}

function errResult(
  model: ModelRecord,
  type: NormalizedErrorType,
  message: string
): CallModelResult {
  return {
    text: '',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    error: { type, message },
    modelId: model.id,
    modelDisplayName: model.display_name,
    latencyMs: 5,
  };
}

test('buildAgentTurnContext handoff prepends notice and trims strictly in 4-step order', () => {
  const tagsById = new Map<string, TagRecord>([['sys-arch', makeTag()]]);
  const agent = makeAgent({ id: 'a1', name: 'Architect' });
  const approvedReq = makeReq('CRITICAL_GOAL_KEEP_ME');
  const openObj = makeLedgerItem({ id: 'obj-open', text: 'OPEN_OBJECTION_KEEP_ME', status: 'open' });
  const resolvedDec = makeLedgerItem({
    id: 'dec-resolved',
    type: 'decision',
    status: 'superseded',
    severity: null,
    updated_round: 2,
    text: `RESOLVED_LEDGER_TRIM_ME_${'R'.repeat(1600)}`,
  });
  const longSummary = `SUMMARY_TRIM_ME_${'S'.repeat(2400)}`;
  const otherPrev = makeTurnOutput('a2', 'Critic', 'OTHER_OUTPUT_TRIM_ME_', 2200);
  const ownOlder = makeTurnOutput('a1', 'Architect', 'OWN_OLDER_TRIM_ME_', 1800);
  const ownRecent = makeTurnOutput('a1', 'Architect', 'OWN_RECENT_KEEP_ME_', 60);

  const baseInput = {
    agent,
    tagsById,
    agentRules: 'ROLE_RULE_KEEP_ME',
    approvedReq,
    ledger: [openObj, resolvedDec],
    latestSummary: longSummary,
    previousRoundOutputs: [otherPrev, ownRecent],
    currentRoundOutputs: [],
    roundNumber: 3,
    maxRounds: 10,
    handoff: {
      previousModelName: 'Old Primary',
      step: 'agent_turn' as const,
      agentOwnOutputs: [ownOlder, ownRecent],
    },
  };

  // Large window: handoff notice present, nothing trimmed
  const full = buildAgentTurnContext({ ...baseInput, contextWindow: 32_000 });
  assert.equal(full.ok, true);
  if (full.ok) {
    assert.ok(full.messages[1].content.includes('Old Primary'));
    assert.ok(full.messages[1].content.includes('OTHER_OUTPUT_TRIM_ME_'));
    assert.ok(full.messages[1].content.includes('RESOLVED_LEDGER_TRIM_ME_'));
    assert.ok(full.messages[1].content.includes('OWN_OLDER_TRIM_ME_'));
    assert.ok(full.messages[1].content.includes('OWN_RECENT_KEEP_ME_'));
    assert.deepEqual(full.trim.trimmedSections, []);
  }

  // Tight window: verify progressive trimming
  const minTokens = computeMinimumHandoffTokens(baseInput);
  assert.ok(minTokens > 0);

  const tightWindow = Math.ceil((minTokens + 150) / 0.8);
  const trimmed = buildAgentTurnContext({ ...baseInput, contextWindow: tightWindow });
  assert.equal(trimmed.ok, true);
  if (trimmed.ok) {
    assert.equal(trimmed.trim.trimmedOtherOutputs, true);
    assert.equal(trimmed.trim.trimmedResolvedLedger, true);
    assert.equal(trimmed.trim.trimmedSummary, true);
    assert.equal(trimmed.trim.trimmedAgentOlderOutputs, true);
    assert.deepEqual(trimmed.trim.trimmedSections, [
      "other agents' previous outputs",
      'resolved/superseded ledger entries',
      'rolling summary detail (omitted)',
      'last-round changes summary',
      "agent's own older outputs",
    ]);
    // Must NEVER trim these
    assert.ok(trimmed.messages[0].content.includes('ROLE_RULE_KEEP_ME'));
    assert.ok(trimmed.messages[1].content.includes('CRITICAL_GOAL_KEEP_ME'));
    assert.ok(trimmed.messages[1].content.includes('OPEN_OBJECTION_KEEP_ME'));
    assert.ok(trimmed.messages[1].content.includes('OWN_RECENT_KEEP_ME_'));
    // Trimmed content removed
    assert.ok(!trimmed.messages[1].content.includes('OTHER_OUTPUT_TRIM_ME_'));
    assert.ok(!trimmed.messages[1].content.includes('RESOLVED_LEDGER_TRIM_ME_'));
    assert.ok(!trimmed.messages[1].content.includes('OWN_OLDER_TRIM_ME_'));
  }

  // Too small even after all 4 trims -> ok: false
  const impossible = buildAgentTurnContext({ ...baseInput, contextWindow: 100 });
  assert.equal(impossible.ok, false);
});

test('callAgentModel fails over immediately on quota_exhausted and auth_error (1 attempt)', async () => {
  for (const errorType of ['quota_exhausted', 'auth_error'] as const) {
    const m1 = makeModel({ id: 'm1', display_name: 'Primary' });
    const m2 = makeModel({ id: 'm2', display_name: 'Fallback 1' });
    const models = [m1, m2];
    const agent = makeAgent({ model_id: 'm1', fallback_model_ids: ['m2'] });
    const calls: string[] = [];
    const recordedSwaps: ModelSwapRecord[] = [];
    let handoffSeen: string | null = null;

    const res = await callAgentModel({
      agent,
      initialModel: m1,
      round: 2,
      step: 'agent_turn',
      secrets: ['sk-super-secret-token'],
      buildRequest: (model, handoff) => {
        if (handoff) handoffSeen = handoff.fromModelName;
        return { ok: true, messages: [{ role: 'user', content: `call ${model.id}` }] };
      },
      getMinimumContextTokens: () => 50,
      deps: {
        loadModels: async () => models,
        invokeModel: async (modelId) => {
          calls.push(modelId);
          if (modelId === 'm1') {
            return errResult(m1, errorType, `Provider failed with sk-super-secret-token`);
          }
          return okResult(m2, '{"agreements":[]}');
        },
        commitSwap: async (agentId, newModelId, reason, details) => {
          const from = models.find((m) => m.id === agent.model_id) ?? null;
          const to = models.find((m) => m.id === newModelId) ?? null;
          const swap = buildModelSwapRecord(agent, from, to, newModelId, reason, details, `sw-${recordedSwaps.length + 1}`);
          recordedSwaps.push(swap);
          return { agent: { ...agent, model_id: newModelId }, swap };
        },
        sleep: async () => true,
        now: () => 10_000,
      },
    });

    assert.equal(res.kind, 'ok');
    assert.deepEqual(calls, ['m1', 'm2']); // exactly 1 attempt on m1, no retries
    assert.equal(handoffSeen, 'Primary');
    assert.equal(recordedSwaps.length, 1);
    assert.equal(recordedSwaps[0].reason, errorType);
    assert.ok(!recordedSwaps[0].detail.includes('sk-super-secret-token'));
    assert.ok(recordedSwaps[0].detail.includes('[REDACTED]'));
  }
});

test('callAgentModel retries rate_limit and network_error up to 2 retries before failover', async () => {
  await db.delete();
  await db.open();
  for (const errorType of ['rate_limit', 'network_error'] as const) {
    const m1 = makeModel({ id: 'm1', display_name: 'Primary' });
    const m2 = makeModel({ id: 'm2', display_name: 'Fallback 1' });
    await db.models.bulkPut([m1, m2]);
    const models = [m1, m2];
    const agent = makeAgent({ model_id: 'm1', fallback_model_ids: ['m2'] });
    const calls: string[] = [];

    const res = await callAgentModel({
      agent,
      initialModel: m1,
      round: 1,
      step: 'agent_turn',
      buildRequest: () => ({ ok: true, messages: [{ role: 'user', content: 'hi' }] }),
      getMinimumContextTokens: () => 50,
      deps: {
        loadModels: async () => models,
        invokeModel: async (modelId) => {
          calls.push(modelId);
          if (modelId === 'm1') return errResult(m1, errorType, `${errorType} hit`);
          return okResult(m2, 'recovered');
        },
        commitSwap: async (_id, newModelId, reason, details) => {
          const swap = buildModelSwapRecord(agent, m1, m2, newModelId, reason, details, 'sw-1');
          return { agent: { ...agent, model_id: newModelId }, swap };
        },
        sleep: async () => true,
        now: () => 10_000,
      },
    });

    assert.equal(res.kind, 'ok');
    assert.deepEqual(calls, ['m1', 'm1', 'm1', 'm2']); // 1 initial + 2 retries = 3 calls <= 4 HTTP cap
    const storedM1 = await db.models.get('m1');
    if (errorType === 'rate_limit') {
      assert.equal(storedM1?.status, 'exhausted');
    } else {
      assert.equal(storedM1?.status, 'active');
    }
  }
});

test('callAgentModel respects abort, bad_request, no fallbacks, pre-flight, and canSwapGuard', async () => {
  const m1 = makeModel({ id: 'm1', display_name: 'Primary' });
  const m2 = makeModel({ id: 'm2', display_name: 'Fallback 1' });

  // Abort never fails over
  const controller = new AbortController();
  let swapCalled = false;
  const abortRes = await callAgentModel({
    agent: makeAgent({ model_id: 'm1', fallback_model_ids: ['m2'] }),
    initialModel: m1,
    round: 1,
    step: 'agent_turn',
    signal: controller.signal,
    buildRequest: () => ({ ok: true, messages: [{ role: 'user', content: 'hi' }] }),
    getMinimumContextTokens: () => 50,
    deps: {
      loadModels: async () => [m1, m2],
      invokeModel: async () => {
        controller.abort();
        return errResult(m1, 'quota_exhausted', 'Request cancelled');
      },
      commitSwap: async () => {
        swapCalled = true;
        throw new Error('Should not swap');
      },
    },
  });
  assert.equal(abortRes.kind, 'aborted');
  assert.equal(swapCalled, false);

  // bad_request does not fail over
  const badReqRes = await callAgentModel({
    agent: makeAgent({ model_id: 'm1', fallback_model_ids: ['m2'] }),
    initialModel: m1,
    round: 1,
    step: 'agent_turn',
    buildRequest: () => ({ ok: true, messages: [{ role: 'user', content: 'hi' }] }),
    getMinimumContextTokens: () => 50,
    deps: {
      loadModels: async () => [m1, m2],
      invokeModel: async () => errResult(m1, 'bad_request', 'Invalid JSON schema'),
      commitSwap: async () => {
        throw new Error('Should not swap');
      },
    },
  });
  assert.equal(badReqRes.kind, 'failed');
  if (badReqRes.kind === 'failed') assert.equal(badReqRes.error.type, 'bad_request');

  // No fallbacks -> Stage 3 failed behavior
  const noFbRes = await callAgentModel({
    agent: makeAgent({ model_id: 'm1', fallback_model_ids: [] }),
    initialModel: m1,
    round: 1,
    step: 'agent_turn',
    buildRequest: () => ({ ok: true, messages: [{ role: 'user', content: 'hi' }] }),
    getMinimumContextTokens: () => 50,
    deps: {
      loadModels: async () => [m1],
      invokeModel: async () => errResult(m1, 'quota_exhausted', 'Quota hit'),
      commitSwap: async () => {
        throw new Error('Should not swap');
      },
    },
  });
  assert.equal(noFbRes.kind, 'failed');

  // Pre-flight check skips exhausted primary with 0 calls
  const exhaustedM1 = makeModel({ id: 'm1', status: 'exhausted', cooldown_until: 99_999 });
  const preflightCalls: string[] = [];
  const preflightRes = await callAgentModel({
    agent: makeAgent({ model_id: 'm1', fallback_model_ids: ['m2'] }),
    initialModel: exhaustedM1,
    round: 2,
    step: 'agent_turn',
    buildRequest: () => ({ ok: true, messages: [{ role: 'user', content: 'hi' }] }),
    getMinimumContextTokens: () => 50,
    deps: {
      loadModels: async () => [exhaustedM1, m2],
      invokeModel: async (modelId) => {
        preflightCalls.push(modelId);
        return okResult(m2, 'ok');
      },
      commitSwap: async (_id, newModelId, reason, details) => ({
        agent: makeAgent({ model_id: newModelId, fallback_model_ids: ['m2'] }),
        swap: buildModelSwapRecord(makeAgent({ model_id: 'm1' }), exhaustedM1, m2, newModelId, reason, details, 'sw-pre'),
      }),
      now: () => 10_000,
    },
  });
  assert.equal(preflightRes.kind, 'ok');
  assert.deepEqual(preflightCalls, ['m2']);

  // canSwapGuard returning false stops swap before commit
  let guardSwapped = false;
  const guardRes = await callAgentModel({
    agent: makeAgent({ model_id: 'm1', fallback_model_ids: ['m2'] }),
    initialModel: m1,
    round: 1,
    step: 'agent_turn',
    canSwapGuard: () => false,
    buildRequest: () => ({ ok: true, messages: [{ role: 'user', content: 'hi' }] }),
    getMinimumContextTokens: () => 50,
    deps: {
      loadModels: async () => [m1, m2],
      invokeModel: async () => errResult(m1, 'quota_exhausted', 'Quota hit'),
      commitSwap: async () => {
        guardSwapped = true;
        throw new Error('Should not commit');
      },
    },
  });
  assert.equal(guardRes.kind, 'aborted');
  assert.equal(guardSwapped, false);
});

test('callAgentModel pauses on thrash guard at 6 swaps', async () => {
  const m1 = makeModel({ id: 'm1', display_name: 'Primary' });
  const m2 = makeModel({ id: 'm2', display_name: 'Fallback 1' });
  const res = await callAgentModel({
    agent: makeAgent({ model_id: 'm1', fallback_model_ids: ['m2'] }),
    initialModel: m1,
    round: 3,
    step: 'agent_turn',
    getSwapState: () => ({ swapCount: 6, confirmedAtCount: 0 }),
    buildRequest: () => ({ ok: true, messages: [{ role: 'user', content: 'hi' }] }),
    getMinimumContextTokens: () => 50,
    deps: {
      loadModels: async () => [m1, m2],
      invokeModel: async () => errResult(m1, 'quota_exhausted', 'Quota hit'),
      commitSwap: async () => {
        throw new Error('Should pause before swap');
      },
    },
  });
  assert.equal(res.kind, 'thrash_guard');
  if (res.kind === 'thrash_guard') {
    assert.equal(res.pendingSwap.to_model_id, 'm2');
  }
});

test('failover, all_exhausted, and orchestrator_failover stand-in paths behave as designed', async () => {
  const now = 50_000;
  const primary = makeModel({ id: FAILOVER_TEST_PRIMARY_ID, display_name: 'Test Primary (Quota Fail)' });
  const fb1 = makeModel({ id: FAILOVER_TEST_FALLBACK1_ID, display_name: 'Test Fallback 1 (Usable)' });
  const fb2 = makeModel({ id: FAILOVER_TEST_FALLBACK2_ID, display_name: 'Test Fallback 2 (Backup)' });

  // Scenario 1: failover (primary quota -> fb1 succeeds)
  const agent = makeAgent({
    id: 'agent-1',
    name: 'Architect',
    model_id: primary.id,
    fallback_model_ids: [fb1.id, fb2.id],
  });
  const swaps1: ModelSwapRecord[] = [];
  const res1 = await callAgentModel({
    agent,
    initialModel: primary,
    round: 1,
    step: 'agent_turn',
    buildRequest: () => ({ ok: true, messages: [{ role: 'user', content: 'turn' }] }),
    getMinimumContextTokens: () => 50,
    deps: {
      loadModels: async () => [primary, fb1, fb2],
      invokeModel: async (id) =>
        id === primary.id
          ? errResult(primary, 'quota_exhausted', 'Simulated quota exhaustion')
          : okResult(fb1, 'ok'),
      commitSwap: async (_id, newId, reason, details) => {
        const swap = buildModelSwapRecord(agent, primary, fb1, newId, reason, details, 's1');
        swaps1.push(swap);
        return { agent: { ...agent, model_id: newId }, swap };
      },
      now: () => now,
    },
  });
  assert.equal(res1.kind, 'ok');
  assert.equal(res1.model.id, fb1.id);
  assert.equal(swaps1.length, 1);

  // Scenario 2: all_exhausted (primary + fb1 + fb2 all exhausted -> skip reasons + earliest cooldown)
  const coolingFb1 = makeModel({ ...fb1, status: 'exhausted', cooldown_until: now + 120_000 });
  const coolingFb2 = makeModel({ ...fb2, status: 'exhausted', cooldown_until: now + 60_000 });
  const res2 = await callAgentModel({
    agent,
    initialModel: primary,
    round: 1,
    step: 'agent_turn',
    buildRequest: () => ({ ok: true, messages: [{ role: 'user', content: 'turn' }] }),
    getMinimumContextTokens: () => 50,
    deps: {
      loadModels: async () => [primary, coolingFb1, coolingFb2],
      invokeModel: async () => errResult(primary, 'quota_exhausted', 'Simulated quota exhaustion'),
      commitSwap: async () => {
        throw new Error('No candidate should commit');
      },
      now: () => now,
    },
  });
  assert.equal(res2.kind, 'all_exhausted');
  if (res2.kind === 'all_exhausted') {
    assert.equal(res2.skipped.length, 2);
    assert.equal(res2.earliestCooldownUntil, now + 60_000);
    assert.ok(res2.error.message.includes('Test Fallback 1'));
  }

  // Scenario 3: orchestrator_failover (orchestrator context builder + swap onto fb1)
  const orch = makeAgent({
    id: 'orch-1',
    kind: 'orchestrator',
    name: 'Orchestrator',
    model_id: primary.id,
    fallback_model_ids: [fb1.id],
  });
  const round: RoundRecord = {
    id: 'p1:r1',
    project_id: 'p1',
    number: 1,
    summary: '',
    outcome: null,
    status: 'in_progress',
    step: 'orchestrator_update',
    end_reason: null,
    max_rounds: 10,
    skipped_agents: [],
    next_agent_position: 1,
    agent_outputs: [makeTurnOutput('a1', 'Architect', 'round-1-output')],
    started_at: 1,
    completed_at: null,
  };
  let orchHandoffIncluded = false;
  const res3 = await callAgentModel({
    agent: orch,
    initialModel: primary,
    round: 1,
    step: 'orchestrator_update',
    buildRequest: (model, handoff) => {
      const ctx = buildOrchestratorUpdateContext({
        orchestrator: orch,
        orchestratorPrompt: 'Coordinate the council.',
        approvedReq: makeReq(),
        ledger: [],
        previousSummary: '',
        round,
        contextWindow: model.context_window,
        handoff: handoff
          ? { previousModelName: handoff.fromModelName, step: 'orchestrator_update' }
          : null,
      });
      if (!ctx.ok) return { ok: false, error: ctx.error };
      if (handoff) orchHandoffIncluded = ctx.messages[1].content.includes('Test Primary (Quota Fail)');
      return { ok: true, messages: ctx.messages };
    },
    getMinimumContextTokens: () => estimateTokens('minimum'),
    deps: {
      loadModels: async () => [primary, fb1],
      invokeModel: async (id) =>
        id === primary.id
          ? errResult(primary, 'quota_exhausted', 'Simulated orchestrator quota exhaustion')
          : okResult(fb1, '{}'),
      commitSwap: async (_id, newId, reason, details) => ({
        agent: { ...orch, model_id: newId },
        swap: buildModelSwapRecord(orch, primary, fb1, newId, reason, details, 's3'),
      }),
      now: () => now,
    },
  });
  assert.equal(res3.kind, 'ok');
  assert.equal(res3.model.id, fb1.id);
  assert.equal(orchHandoffIncluded, true);
});

test('stripModelFromAgentsPure clears primary and fallback references without touching unrelated models', () => {
  const agents = [
    makeAgent({ id: 'a1', model_id: 'm-del', fallback_model_ids: ['m-keep', 'm-del'] }),
    makeAgent({ id: 'a2', model_id: 'm-keep', fallback_model_ids: ['m-del', 'm-other'] }),
    makeAgent({ id: 'a3', model_id: 'm-keep', fallback_model_ids: ['m-other'] }),
  ];
  const changed = stripModelFromAgentsPure(agents, 'm-del', 999);
  assert.equal(changed.length, 2);
  assert.equal(changed[0].id, 'a1');
  assert.equal(changed[0].model_id, null);
  assert.deepEqual(changed[0].fallback_model_ids, ['m-keep']);
  assert.equal(changed[1].id, 'a2');
  assert.equal(changed[1].model_id, 'm-keep');
  assert.deepEqual(changed[1].fallback_model_ids, ['m-other']);
});

test('validateBackupJson accepts v1, v2, v3, and v4 backup payloads and rejects invalid model_swaps', () => {
  const baseData = { projects: [], agents: [], tags: [], settings: [] };
  for (const version of [1, 2, 3, 4] as const) {
    const raw = JSON.stringify({
      schema: 'agent-council-backup',
      version,
      exported_at: '2026-12-19T00:00:00.000Z',
      includes_vault: false,
      data: version === 4 ? { ...baseData, model_swaps: [] } : baseData,
    });
    const res = validateBackupJson(raw);
    assert.equal(res.ok, true, `expected v${version} to be valid`);
  }

  const badSwaps = validateBackupJson(
    JSON.stringify({
      schema: 'agent-council-backup',
      version: 4,
      exported_at: '2026-12-19T00:00:00.000Z',
      includes_vault: false,
      data: { ...baseData, model_swaps: 'not-an-array' },
    })
  );
  assert.equal(badSwaps.ok, false);
});
