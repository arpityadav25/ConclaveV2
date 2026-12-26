import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  LedgerItemRecord,
  RoundAgentOutputRecord,
  RoundRecord,
} from '@/db/types';
import { evaluateExit, DEADLOCK_REPEAT_THRESHOLD } from './exit';
import {
  clampDepthLimits,
  DEPTH_PRESETS,
  ENGINE_RULES_VERSION,
  getBelowPresetMinRoundsNote,
  getEngineRulesVersion,
} from './depth';
import {
  isIdenticalCrossReviewCopy,
  parseAndValidateAgentTurn,
} from './validation';
import { formatLedgerPlainText } from '@/utils/textExportFormatters';
import { callAgentModel } from './callAgentModel';

function makeObjection(overrides: Partial<LedgerItemRecord> = {}): LedgerItemRecord {
  return {
    id: 'O-001',
    project_id: 'proj-er',
    type: 'objection',
    text: 'Missing failure mode analysis.',
    author_agent: 'agent-1',
    author_name: 'Critic',
    round: 1,
    severity: 'medium',
    status: 'open',
    created_at: 1000,
    updated_round: 1,
    target_id: 'P-001',
    evidence: 'Spec lacks retry guidance.',
    fix: 'Add bounded retry policy.',
    raise_count: DEADLOCK_REPEAT_THRESHOLD,
    raises_by_agent: { 'agent-1': DEADLOCK_REPEAT_THRESHOLD },
    position_changed_by_agent: { 'agent-1': false },
    last_raised_round: 2,
    position_changed_since_last_raise: false,
    ...overrides,
  };
}

function makeTurn(
  agentId: string,
  agentName: string,
  output: NonNullable<RoundAgentOutputRecord['output']>
): RoundAgentOutputRecord {
  return {
    agent_id: agentId,
    agent_name: agentName,
    primary_tag: 'Architecture',
    position: 0,
    model_used: 'm1',
    tokens_in: 10,
    tokens_out: 10,
    latency_ms: 10,
    status: 'valid',
    validation_error: null,
    raw_response: JSON.stringify(output),
    output,
    created_at: 1000,
  };
}

function makeRound(overrides: Partial<RoundRecord> & { number: number }): RoundRecord {
  return {
    id: `proj-er-r${overrides.number}`,
    project_id: 'proj-er',
    number: overrides.number,
    summary: 'Summary.',
    outcome: null,
    status: 'complete',
    step: 'complete',
    end_reason: null,
    max_rounds: 8,
    skipped_agents: [],
    next_agent_position: 2,
    agent_outputs: overrides.agent_outputs ?? [],
    cross_review_outputs: overrides.cross_review_outputs ?? [],
    new_objection_severities: overrides.new_objection_severities ?? [],
    started_at: 1000,
    completed_at: 1500,
  };
}

test('1. Deep (min 4): repeated medium objection with real response does NOT deadlock at round 2, deadlocks at round 4', () => {
  const ledger = [makeObjection({ id: 'O-001', severity: 'medium' })];
  const responseTurn = makeTurn('agent-2', 'Architect', {
    agreements: [],
    objections: [
      {
        target: 'O-001',
        text: 'Retry budget is already bounded at the gateway.',
        severity: 'medium',
        evidence: 'Gateway timeout policy caps attempts at 3.',
        fix: 'Reference gateway policy instead of duplicating.',
        repeats: null,
      },
    ],
    proposals: [],
    position_changes: [],
  });

  const opts = { minRounds: DEPTH_PRESETS.deep.minRounds, blockOnOpenItems: true };
  const r2 = evaluateExit(ledger, [makeRound({ number: 2, agent_outputs: [responseTurn] })], 2, 8, opts);
  assert.equal(r2.end, false);
  assert.equal(r2.reason, null);
  assert.deepEqual(r2.deadlockedObjectionIds, []);

  const r4 = evaluateExit(ledger, [makeRound({ number: 4, agent_outputs: [responseTurn] })], 4, 8, opts);
  assert.equal(r4.end, true);
  assert.equal(r4.reason, 'deadlock');
  assert.deepEqual(r4.deadlockedObjectionIds, ['O-001']);
});

test('2. repeated LOW objection never deadlocks even after minimum rounds; null severity treated as medium', () => {
  const responseTurn = makeTurn('agent-2', 'Architect', {
    agreements: [{ ref: 'O-001', note: 'Noted, keeping design.' }],
    objections: [],
    proposals: [],
    position_changes: [],
  });

  const lowRes = evaluateExit(
    [makeObjection({ id: 'O-001', severity: 'low' })],
    [makeRound({ number: 4, agent_outputs: [responseTurn] })],
    4,
    8,
    { minRounds: 3, blockOnOpenItems: true }
  );
  assert.equal(lowRes.end, false);
  assert.deepEqual(lowRes.deadlockedObjectionIds, []);

  const nullRes = evaluateExit(
    [makeObjection({ id: 'O-001', severity: null })],
    [makeRound({ number: 4, agent_outputs: [responseTurn] })],
    4,
    8,
    { minRounds: 3 }
  );
  assert.equal(nullRes.end, true);
  assert.equal(nullRes.reason, 'deadlock');
});

test('3. non-author maintained or ignored withdrawn/revised position_changes do NOT trigger deadlock', () => {
  const ledger = [makeObjection({ id: 'O-001', severity: 'high' })];

  for (const change of ['maintained', 'withdrawn', 'revised'] as const) {
    const turn = makeTurn('agent-2', 'Architect', {
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [{ ref: 'O-001', change, note: 'Non-author claim.' }],
    });
    const res = evaluateExit(ledger, [makeRound({ number: 4, agent_outputs: [turn] })], 4, 8, {
      minRounds: 3,
      blockOnOpenItems: true,
    });
    assert.equal(res.end, false, `Expected ${change} from non-author NOT to count as deadlock response`);
    assert.deepEqual(res.deadlockedObjectionIds, []);
  }
});

test('4. genuine non-author response (counter-objection, proposal revises, or agreement) counts and deadlocks after minimum', () => {
  const ledger = [makeObjection({ id: 'O-001', severity: 'high' })];
  const responses: Array<NonNullable<RoundAgentOutputRecord['output']>> = [
    {
      agreements: [],
      objections: [
        {
          target: 'O-001',
          text: 'Counter-objection targeting O-001.',
          severity: 'medium',
          evidence: 'Evidence.',
          fix: 'Fix.',
          repeats: null,
        },
      ],
      proposals: [],
      position_changes: [],
    },
    {
      agreements: [],
      objections: [],
      proposals: [{ text: 'Revise timeout handling', rationale: 'Addresses O-001', revises: 'O-001' }],
      position_changes: [],
    },
    {
      agreements: [{ ref: 'O-001', note: 'Agree this concern matters.' }],
      objections: [],
      proposals: [],
      position_changes: [],
    },
  ];

  for (const output of responses) {
    const res = evaluateExit(
      ledger,
      [makeRound({ number: 3, cross_review_outputs: [makeTurn('agent-2', 'Architect', output)] })],
      3,
      5,
      { minRounds: 3 }
    );
    assert.equal(res.end, true);
    assert.equal(res.reason, 'deadlock');
    assert.deepEqual(res.deadlockedObjectionIds, ['O-001']);
  }
});

test('5. sign_off object requires 12+ non-whitespace chars AND new objection, maintained, or ledger ID', () => {
  const base = { agreements: [], objections: [], proposals: [], position_changes: [] };

  // Fails with empty note
  const rEmpty = parseAndValidateAgentTurn(
    JSON.stringify({ ...base, sign_off: { verdict: 'object', note: '' } }),
    { allowSignOff: true }
  );
  assert.equal(rEmpty.ok, false);

  // Fails with 12+ non-ws chars but no objection / maintained / ID
  const rNoRef = parseAndValidateAgentTurn(
    JSON.stringify({ ...base, sign_off: { verdict: 'object', note: 'Not ready to sign off yet' } }),
    { allowSignOff: true }
  );
  assert.equal(rNoRef.ok, false);

  // Passes with new objection
  const rObj = parseAndValidateAgentTurn(
    JSON.stringify({
      ...base,
      objections: [
        {
          target: 'P-001',
          text: 'Missing timeout bound.',
          severity: 'medium',
          evidence: 'No limit stated.',
          fix: 'Set 30s timeout.',
          repeats: null,
        },
      ],
      sign_off: { verdict: 'object', note: 'Still concerned about timeout.' },
    }),
    { allowSignOff: true }
  );
  assert.equal(rObj.ok, true);

  // Passes with maintained position_change
  const rMaint = parseAndValidateAgentTurn(
    JSON.stringify({
      ...base,
      position_changes: [{ ref: 'O-001', change: 'maintained', note: 'Still open' }],
      sign_off: { verdict: 'object', note: 'Maintaining my open concern.' },
    }),
    { allowSignOff: true }
  );
  assert.equal(rMaint.ok, true);

  // Passes with note containing O-004
  const rId = parseAndValidateAgentTurn(
    JSON.stringify({
      ...base,
      sign_off: { verdict: 'object', note: 'Blocking sign-off until O-004 resolved.' },
    }),
    { allowSignOff: true }
  );
  assert.equal(rId.ok, true);

  // Approve unchanged
  const rApprove = parseAndValidateAgentTurn(
    JSON.stringify({ ...base, sign_off: { verdict: 'approve', note: '' } }),
    { allowSignOff: true }
  );
  assert.equal(rApprove.ok, true);
});

test('6. isIdenticalCrossReviewCopy detects canonical JSON copies and near-duplicates, but allows maintained turns', () => {
  const phase1Obj = {
    agreements: [],
    objections: [
      {
        target: 'P-001',
        text: 'Require strict TLS certificate pinning on all outbound webhook delivery endpoints',
        severity: 'high' as const,
        evidence: 'Webhook calls carry customer billing payloads over public internet',
        fix: 'Pin server certificates and rotate quarterly with overlap window',
        repeats: null,
      },
    ],
    proposals: [],
    position_changes: [],
  };
  const firstPass = {
    status: 'valid' as const,
    raw_response: JSON.stringify(phase1Obj, null, 2),
    output: phase1Obj,
  };

  // Reordered keys + extra whitespace
  const reordered = `{
    "position_changes": [],
    "proposals": [],
    "objections": [{
      "repeats": null,
      "fix": "  Pin server certificates   and rotate quarterly with overlap window ",
      "evidence": "Webhook calls carry customer billing payloads over public internet",
      "severity": "high",
      "text": "Require strict TLS certificate pinning   on all outbound webhook delivery endpoints",
      "target": "P-001"
    }],
    "agreements": []
  }`;
  assert.equal(isIdenticalCrossReviewCopy(reordered, firstPass), true);

  // Lightly reworded Phase 1 objection, no agreements/position_changes
  const nearCopy = JSON.stringify({
    agreements: [],
    objections: [
      {
        target: 'P-001',
        text: 'Require strict TLS certificate pinning on all outbound webhook endpoints',
        severity: 'high',
        evidence: 'Webhook calls carry customer billing payloads over public internet',
        fix: 'Pin server certificates and rotate quarterly with overlap',
        repeats: null,
      },
    ],
    proposals: [],
    position_changes: [],
    sign_off: { verdict: 'object', note: 'Still blocked until P-001 adds pinning.' },
  });
  assert.equal(isIdenticalCrossReviewCopy(nearCopy, firstPass), true);

  // Legitimate maintained position_change -> NOT a copy
  const maintainedTurn = JSON.stringify({
    agreements: [],
    objections: [],
    proposals: [],
    position_changes: [
      { ref: 'O-001', change: 'maintained', note: 'TLS pinning objection still unresolved.' },
    ],
    sign_off: { verdict: 'object', note: 'Maintaining O-001 pending revision.' },
  });
  assert.equal(isIdenticalCrossReviewCopy(maintainedTurn, firstPass), false);
});

test('7. clampDepthLimits enforces floor 2 and max >= min', () => {
  const minOne = clampDepthLimits({ depth: 'deep', minRounds: 1, maxRounds: 5 });
  assert.equal(minOne.minRounds, 2);
  assert.equal(minOne.maxRounds, 5);

  const maxBelowMin = clampDepthLimits({ depth: 'standard', minRounds: 5, maxRounds: 3 });
  assert.equal(maxBelowMin.maxRounds, 3);
  assert.equal(maxBelowMin.minRounds, 3);

  const bothOne = clampDepthLimits({ depth: 'quick', minRounds: 1, maxRounds: 1 });
  assert.equal(bothOne.minRounds, 2);
  assert.equal(bothOne.maxRounds, 2);
});

test('8. engine_rules_version stamps 7, reads absent as 1, and export header shows it only when present', () => {
  assert.equal(ENGINE_RULES_VERSION, 16);
  assert.equal(getEngineRulesVersion({ engine_rules_version: 2 }), 2);
  assert.equal(getEngineRulesVersion({ engine_rules_version: 3 }), 3);
  assert.equal(getEngineRulesVersion({ engine_rules_version: 4 }), 4);
  assert.equal(getEngineRulesVersion({ engine_rules_version: 5 }), 5);
  assert.equal(getEngineRulesVersion({ engine_rules_version: 6 }), 6);
  assert.equal(getEngineRulesVersion({ engine_rules_version: 7 }), 7);
  assert.equal(getEngineRulesVersion({ engine_rules_version: 8 }), 8);
  assert.equal(getEngineRulesVersion({ engine_rules_version: 9 }), 9);
  assert.equal(getEngineRulesVersion({}), 1);
  assert.equal(getEngineRulesVersion(undefined), 1);

  const sampleItems: LedgerItemRecord[] = [
    {
      id: 'D-001',
      project_id: 'proj-er',
      type: 'decision',
      text: 'Use Dexie locally.',
      author_agent: 'orchestrator',
      author_name: 'Orchestrator',
      round: 1,
      severity: null,
      status: 'active',
      created_at: 1000,
      updated_round: 1,
    },
  ];
  const withoutVersion = formatLedgerPlainText('Demo', sampleItems, '2026-12-21');
  assert.doesNotMatch(withoutVersion, /Engine rules:/);

  const withVersion = formatLedgerPlainText('Demo', sampleItems, '2026-12-21', {
    engineRulesVersion: 2,
  });
  assert.match(withVersion, /Engine rules: v2/);
});

test('9. getBelowPresetMinRoundsNote returns note only when minRounds is below preset minimum', () => {
  assert.equal(getBelowPresetMinRoundsNote('deep', 4), null);
  assert.equal(getBelowPresetMinRoundsNote('deep', 5), null);
  assert.match(
    getBelowPresetMinRoundsNote('deep', 2) ?? '',
    /Below the Deep preset minimum of 4/
  );
  assert.equal(getBelowPresetMinRoundsNote('standard', 3), null);
  assert.match(
    getBelowPresetMinRoundsNote('standard', 2) ?? '',
    /Below the Standard preset minimum of 3/
  );
  assert.equal(getBelowPresetMinRoundsNote('quick', 2), null);
});

test('10. callAgentModel clarifies context-window detail message while preserving quota_exhausted swap reason (per 3-file cap)', async () => {
  let recordedReason = '';
  let recordedDetail = '';
  const tiny = {
    id: 'm1',
    display_name: 'Tiny',
    provider_type: 'openai_compatible' as const,
    base_url: 'https://example.com',
    model_id: 'tiny',
    key_last4: '1234',
    has_key: true,
    context_window: 4000,
    status: 'active' as const,
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 1,
    updated_at: 1,
  };
  const backup = { ...tiny, id: 'm2', display_name: 'Big', model_id: 'big', context_window: 32000 };
  const agent = {
    id: 'a1',
    project_id: 'proj-er',
    kind: 'agent' as const,
    name: 'Analyst',
    primary_tag: null,
    secondary_tags: [],
    model_id: 'm1',
    fallback_model_ids: ['m2'],
    fallback_mode: 'manual' as const,
    position: 0,
    created_at: 1,
    updated_at: 1,
  };

  await callAgentModel({
    agent,
    initialModel: tiny,
    round: 1,
    step: 'agent_turn',
    buildRequest: (m) =>
      m.id === 'm1'
        ? { ok: false, error: 'Prompt exceeds context window' }
        : { ok: true, messages: [{ role: 'user', content: 'hi' }] },
    getMinimumContextTokens: () => 100,
    deps: {
      loadModels: async () => [tiny, backup],
      commitSwap: async (agentId, newModelId, reason, details) => {
        recordedReason = reason;
        recordedDetail = details.detail ?? '';
        return {
          agent: { ...agent, id: agentId, model_id: newModelId },
          swap: {
            id: 'sw-1',
            project_id: 'proj-er',
            agent_id: agentId,
            agent_name: agent.name,
            from_model_id: 'm1',
            from_model_name: tiny.display_name,
            to_model_id: newModelId,
            to_model_name: backup.display_name,
            reason,
            detail: details.detail ?? '',
            round: 1,
            step: 'agent_turn',
            at: 1,
          },
        };
      },
      invokeModel: async () => ({
        text: '{}',
        modelDisplayName: backup.display_name,
        modelId: backup.model_id,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        latencyMs: 5,
        error: null,
      }),
    },
  });

  assert.equal(recordedReason, 'quota_exhausted');
  assert.match(recordedDetail, /Prompt exceeds model context window on Tiny/);
});
