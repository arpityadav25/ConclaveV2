import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

if (!globalThis.crypto) {
  const { webcrypto } = await import('node:crypto');
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto });
}
if (typeof (globalThis as { window?: unknown }).window === 'undefined') {
  Object.defineProperty(globalThis, 'window', {
    value: {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    },
    configurable: true,
  });
}

const SEED_STUB_URL =
  'data:text/javascript,' +
  encodeURIComponent(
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
        source: url.endsWith('.md?raw')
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

const { ENGINE_RULES_VERSION } = await import('./depth');
const { evaluateExit } = await import('./exit');
const {
  FOCUSED_PASS_LENS_ORDER,
  LENS_TAG_HINTS,
  getNextFocusedPassLens,
  hasCompletedCoveragePass,
  selectFocusedPassAgents,
} = await import('./focusedPass');
const { parseAndValidateAgentTurn } = await import('./validation');
const { buildAgentTurnContext, buildFocusedPassContext } = await import('./context');
const { formatRoundProgressLine } = await import('./progress');
const { buildRunFixture, validateRunFixture } = await import('./runFixture');
const { replayFixture } = await import('./testing/replayHarness');
const { db, collabRunSettingKey } = await import('../db');
const {
  requestPause,
  resumeCollaborationRun,
  setCollabTestMode,
  startCollaborationRun,
  stopCollaborationRun,
} = await import('./runner');
const { loadKeyStore, setModelKey } = await import('../vault');

import type {
  AgentRecord,
  FocusedPassLens,
  LedgerItemRecord,
  ModelRecord,
  RequirementRecord,
  RoundAgentOutputRecord,
  RoundRecord,
  TagRecord,
} from '../db/types';
import type { RunFixture } from './runFixture';

function makeAgent(
  id: string,
  name: string,
  pos: number,
  primaryTag: string | null,
  kind: 'orchestrator' | 'agent' = 'agent'
): AgentRecord {
  return {
    id,
    project_id: 'proj-fp',
    kind,
    name,
    primary_tag: primaryTag,
    secondary_tags: [],
    model_id: 'model-1',
    position: pos,
    created_at: 1000,
    updated_at: 1000,
  };
}

function makeRequirement(projectId = 'proj-fp'): RequirementRecord {
  return {
    id: `req-${projectId}`,
    project_id: projectId,
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: 'Focused Pass Test Project',
        objective: 'Validate focused passes and the coverage gate deterministically.',
        problem: 'Minimum rounds repeat redundant full rounds when converged early.',
        intended_outcome: 'Lean targeted passes fill min rounds and guarantee coverage.',
      },
      functional_requirements: [
        'Support coverage, premises, claims, and consistency focused lenses.',
        'Skip orchestrator_update when all focused-pass agents report no_findings.',
      ],
      non_functional_requirements: [
        { category: 'Testing', items: ['Zero network calls in automated tests.'] },
      ],
      constraints: ['Theory and planning only; no code.'],
      assumptions: ['Agents share the approved requirements and ledger.'],
      open_questions: [],
      important_decisions: [],
    },
    approved_at: 1000,
    created_at: 1000,
    updated_at: 1000,
  };
}

function makeOutput(
  agentId: string,
  agentName: string,
  pos: number,
  verdict?: 'approve' | 'object'
): RoundAgentOutputRecord {
  return {
    agent_id: agentId,
    agent_name: agentName,
    primary_tag: 'Researcher',
    position: pos,
    model_used: 'Model 1',
    tokens_in: 120,
    tokens_out: 45,
    latency_ms: 10,
    status: 'valid',
    validation_error: null,
    raw_response: '{}',
    output: {
      agreements: [{ ref: 'P-001', note: 'Solid approach with clear tradeoffs.' }],
      objections: [],
      proposals: [],
      position_changes: [],
      ...(verdict ? { sign_off: { verdict, note: verdict === 'approve' ? 'Approved.' : 'Needs work.' } } : {}),
    },
    created_at: 1000,
  };
}

function emptyFocusedRaw(note = 'Nothing new.'): string {
  return JSON.stringify({
    agreements: [],
    objections: [],
    proposals: [],
    position_changes: [],
    no_findings: true,
    no_findings_note: note,
  });
}

const FP_P001_TEXT =
  'Baseline plan validates focused lenses, skips orchestrator_update when empty, guarantees zero network calls, and stays theory only.';

function emptyCoverageRaw(ledgerId = 'P-001', note = 'All requirement parts covered.'): string {
  return JSON.stringify({
    agreements: [],
    objections: [],
    proposals: [],
    position_changes: [],
    coverage_check: [
      { part_id: 'R1', status: 'covered', ledger_ids: [ledgerId], evidence: 'validates focused lenses' },
      { part_id: 'R2', status: 'covered', ledger_ids: [ledgerId], evidence: 'guarantees zero network calls' },
      { part_id: 'R3', status: 'covered', ledger_ids: [ledgerId], evidence: 'focused lenses' },
      { part_id: 'R4', status: 'covered', ledger_ids: [ledgerId], evidence: 'skips orchestrator_update when empty' },
      { part_id: 'R5', status: 'covered', ledger_ids: [ledgerId], evidence: 'zero network calls' },
      { part_id: 'R6', status: 'covered', ledger_ids: [ledgerId], evidence: 'stays theory only' },
    ],
    no_findings: true,
    no_findings_note: note,
  });
}

function normalAgreeRaw(ref = 'P-001', signOff = false): string {
  return JSON.stringify({
    agreements: [{ ref, note: 'Aligned.' }],
    objections: [],
    proposals: [],
    position_changes: [],
    ...(signOff ? { sign_off: { verdict: 'approve', note: 'Ready to conclude.' } } : {}),
  });
}

function makeOrchEmptyRaw(summary = 'Round complete; no new items.'): string {
  return JSON.stringify({
    ledger_operations: [],
    rolling_summary: summary,
  });
}

function makeBaseFixture(configOverrides: Partial<RunFixture['config']> = {}): RunFixture {
  return {
    fixture_version: 1,
    name: 'Focused Pass Fixture',
    exported_at: '2026-12-21T00:00:00.000Z',
    requirements: {
      version: 1,
      content: makeRequirement('fixture').content,
    },
    config: {
      depth: 'standard',
      min_rounds: 3,
      max_rounds: 5,
      token_budget: 200_000,
      block_on_open_items: true,
      require_cross_review_sign_off: true,
      focused_passes_enabled: true,
      min_rounds_mode: 'soft',
      coverage_gate_enabled: true,
      ...configOverrides,
    },
    model_slots: [{ slot: 'model_1', display_name: 'Model 1', context_window: 32_000 }],
    agents: [
      {
        id: 'orch',
        kind: 'orchestrator',
        name: 'Orchestrator',
        position: 0,
        primary_tag: null,
        secondary_tags: [],
        model_slot: 'model_1',
        fallback_model_slots: [],
      },
      {
        id: 'a1',
        kind: 'agent',
        name: 'Req Analyst',
        position: 1,
        primary_tag: 'requirements-analyst',
        secondary_tags: [],
        model_slot: 'model_1',
        fallback_model_slots: [],
      },
      {
        id: 'a2',
        kind: 'agent',
        name: 'Assumption Hunter',
        position: 2,
        primary_tag: 'assumption-hunter',
        secondary_tags: [],
        model_slot: 'model_1',
        fallback_model_slots: [],
      },
    ],
    calls: [],
  };
}

function makeConvergedRound1Calls(): RunFixture['calls'] {
  return [
    {
      round: 1,
      step: 'agent_turns',
      agent_id: 'a1',
      agent_name: 'Req Analyst',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        agreements: [],
        objections: [],
        proposals: [{ text: FP_P001_TEXT, rationale: 'Meets core goals.', revises: null }],
        position_changes: [],
      }),
    },
    {
      round: 1,
      step: 'agent_turns',
      agent_id: 'a2',
      agent_name: 'Assumption Hunter',
      model_slot: 'model_1',
      raw_response: normalAgreeRaw('requirements', false),
    },
    {
      round: 1,
      step: 'cross_review',
      agent_id: 'a1',
      agent_name: 'Req Analyst',
      model_slot: 'model_1',
      raw_response: normalAgreeRaw('P-001', true),
    },
    {
      round: 1,
      step: 'cross_review',
      agent_id: 'a2',
      agent_name: 'Assumption Hunter',
      model_slot: 'model_1',
      raw_response: normalAgreeRaw('P-001', true),
    },
    {
      round: 1,
      step: 'orchestrator_update',
      agent_id: 'orch',
      agent_name: 'Orchestrator',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        ledger_operations: [
          {
            op: 'create',
            type: 'proposal',
            text: FP_P001_TEXT,
            severity: null,
            author: 'a1',
            target: null,
            matches: null,
          },
        ],
        rolling_summary: 'Round 1 baseline proposal agreed by all.',
      }),
    },
  ];
}

async function seedLiveProjectForRunner(projectId: string, depthAgentTags: string[] = ['requirements-analyst', 'assumption-hunter']): Promise<void> {
  await setCollabTestMode(false);
  const now = Date.now();
  await db.projects.put({
    id: projectId,
    name: `Project ${projectId}`,
    created_at: now,
    updated_at: now,
  });
  await db.requirements.put(makeRequirement(projectId));
  const model: ModelRecord = {
    id: `m-${projectId}`,
    display_name: 'Local Mock Model',
    provider_type: 'openai_compatible',
    base_url: 'http://127.0.0.1:0/v1',
    model_id: 'mock-1',
    key_last4: '0000',
    has_key: true,
    context_window: 32_000,
    max_output_tokens: 4_096,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: now,
    updated_at: now,
  };
  await db.models.put(model);
  await loadKeyStore();
  await setModelKey(model.id, 'test-local-key');
  await db.tags.bulkPut(
    depthAgentTags.map((tagId) => ({
      id: tagId,
      name: tagId,
      category: 'Test',
      mission: `Act as ${tagId}.`,
      focus_areas: ['Clarity', 'Completeness'],
      challenges: ['Unstated assumptions'],
      out_of_scope: ['Implementation code'],
      output_format: 'Structured JSON only.',
      is_seeded: false,
      updated_at: now,
    }))
  );
  await db.agents.put({
    id: `orch-${projectId}`,
    project_id: projectId,
    kind: 'orchestrator',
    name: 'Orchestrator',
    primary_tag: null,
    secondary_tags: [],
    model_id: model.id,
    position: 0,
    created_at: now,
    updated_at: now,
  });
  for (let i = 0; i < depthAgentTags.length; i += 1) {
    await db.agents.put({
      id: `a${i + 1}-${projectId}`,
      project_id: projectId,
      kind: 'agent',
      name: `Agent ${i + 1}`,
      primary_tag: depthAgentTags[i],
      secondary_tags: [],
      model_id: model.id,
      position: i + 1,
      created_at: now,
      updated_at: now,
    });
  }
}

function makeOpenAiResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      id: 'mock-resp',
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

// 1. converged signal
test('1. evaluateExit exposes converged when only minRounds blocks, and false when blockers exist', () => {
  const r1: RoundRecord = {
    id: 'r1',
    project_id: 'proj-fp',
    number: 1,
    summary: 'All settled.',
    outcome: null,
    status: 'complete',
    step: 'complete',
    end_reason: null,
    max_rounds: 5,
    skipped_agents: [],
    next_agent_position: 3,
    agent_outputs: [makeOutput('a1', 'A1', 1), makeOutput('a2', 'A2', 2)],
    cross_review_outputs: [makeOutput('a1', 'A1', 1, 'approve'), makeOutput('a2', 'A2', 2, 'approve')],
    new_objection_severities: [],
    started_at: 1,
    completed_at: 2,
  };
  const baseOpts = { minRounds: 3, blockOnOpenItems: true, requireCrossReviewSignOff: true };

  // Only minRounds blocks -> end: false, converged: true
  const onlyMin = evaluateExit([], [r1], 1, 5, baseOpts);
  assert.equal(onlyMin.end, false);
  assert.equal(onlyMin.reason, null);
  assert.equal(onlyMin.converged, true);

  // Open objection blocks -> end: false, converged: false
  const openObj: LedgerItemRecord = {
    id: 'O-001',
    project_id: 'proj-fp',
    type: 'objection',
    text: 'Missing fallback.',
    author_agent: 'a1',
    author_name: 'A1',
    round: 1,
    severity: 'medium',
    status: 'open',
    created_at: 1,
    updated_round: 1,
  };
  const withBlocker = evaluateExit([openObj], [r1], 1, 5, baseOpts);
  assert.equal(withBlocker.end, false);
  assert.equal(withBlocker.converged, false);

  // Waived minRounds allows early_exit with custom explanation
  const waived = evaluateExit([], [r1], 1, 5, {
    ...baseOpts,
    minRoundsWaived: true,
    minRoundsWaivedExplanation: 'Focused pass (coverage) found nothing new; ended before the minimum of 3 rounds.',
  });
  assert.equal(waived.end, true);
  assert.equal(waived.reason, 'early_exit');
  assert.equal(waived.converged, true);
  assert.match(waived.explanation, /ended before the minimum of 3 rounds/);
});

// 2. Deep (strict, min 4): converged at R2 -> R3 coverage, R4 premises; both empty -> early_exit at R4, no orchestrator_update for R3/R4
test('2. Deep strict honors min 4 via lean R3 coverage and R4 premises with zero orchestrator calls', async () => {
  const fixture = makeBaseFixture({
    depth: 'deep',
    min_rounds: 4,
    max_rounds: 8,
    token_budget: 500_000,
    min_rounds_mode: 'strict',
  });
  fixture.calls = [
    // R1: creates an open medium objection so convergence happens at R2
    { round: 1, step: 'agent_turns', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: normalAgreeRaw('requirements') },
    { round: 1, step: 'agent_turns', agent_id: 'a2', agent_name: 'Assumption Hunter', model_slot: 'model_1', raw_response: normalAgreeRaw('requirements') },
    { round: 1, step: 'cross_review', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: normalAgreeRaw('requirements', true) },
    {
      round: 1,
      step: 'cross_review',
      agent_id: 'a2',
      agent_name: 'Assumption Hunter',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        agreements: [],
        objections: [
          {
            target: 'requirements',
            text: 'Need recovery plan.',
            severity: 'medium',
            evidence: 'No fallback defined yet.',
            fix: 'Document recovery steps.',
            repeats: null,
          },
        ],
        proposals: [],
        position_changes: [],
        sign_off: { verdict: 'object', note: 'Need recovery plan before exit.' },
      }),
    },
    {
      round: 1,
      step: 'orchestrator_update',
      agent_id: 'orch',
      agent_name: 'Orchestrator',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        ledger_operations: [
          { op: 'create', type: 'objection', text: 'Need recovery plan.', severity: 'medium', author: 'a2', target: 'requirements', matches: null },
          { op: 'create', type: 'proposal', text: FP_P001_TEXT, severity: null, author: 'a1', target: null, matches: null },
        ],
        rolling_summary: 'R1 raised O-001 and proposed P-001.',
      }),
    },
    // R2: resolves O-001, accepts P-001, both approve -> converged!
    { round: 2, step: 'agent_turns', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: normalAgreeRaw('O-001') },
    { round: 2, step: 'agent_turns', agent_id: 'a2', agent_name: 'Assumption Hunter', model_slot: 'model_1', raw_response: normalAgreeRaw('O-001') },
    { round: 2, step: 'cross_review', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: normalAgreeRaw('O-001', true) },
    {
      round: 2,
      step: 'cross_review',
      agent_id: 'a2',
      agent_name: 'Assumption Hunter',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        agreements: [],
        objections: [],
        proposals: [],
        position_changes: [{ ref: 'O-001', change: 'withdrawn', note: 'Recovery plan documented.' }],
        sign_off: { verdict: 'approve', note: 'Resolved; ready to conclude.' },
      }),
    },
    {
      round: 2,
      step: 'orchestrator_update',
      agent_id: 'orch',
      agent_name: 'Orchestrator',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        ledger_operations: [
          { op: 'update', id: 'P-001', status: 'accepted', text: null, note: 'Accepted baseline recovery design.' },
          { op: 'update', id: 'O-001', status: 'withdrawn', text: null, note: 'Withdrawn by author after recovery plan documented.' },
        ],
        rolling_summary: 'R2 closed O-001 and accepted baseline P-001; converged.',
      }),
    },
    // R3: focused coverage (1 agent: a1) -> valid coverage_check citing P-001, empty
    { round: 3, step: 'focused_turns', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: emptyCoverageRaw('P-001', 'Coverage looks complete.') },
    // R4: focused premises (up to 2 agents: a2 first by tag hint, then a1) -> both empty
    { round: 4, step: 'focused_turns', agent_id: 'a2', agent_name: 'Assumption Hunter', model_slot: 'model_1', raw_response: emptyFocusedRaw('Premises hold.') },
    { round: 4, step: 'focused_turns', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: emptyFocusedRaw('No hidden premises.') },
  ];

  const res = await replayFixture(fixture);
  assert.equal(res.exhausted, false, `Unexpected exhaustion paused=${JSON.stringify(res.runState.paused_error)}`);
  assert.equal(res.mismatches.length, 0, JSON.stringify(res.mismatches));
  assert.equal(res.runState.status, 'ended', `paused=${JSON.stringify(res.runState.paused_error)}`);
  assert.equal(res.endReason, 'early_exit');
  assert.equal(res.rounds.length, 4);

  const r3 = res.rounds.find((r) => r.number === 3)!;
  const r4 = res.rounds.find((r) => r.number === 4)!;
  assert.equal(r3.kind, 'focused');
  assert.equal(r3.lens, 'coverage');
  assert.equal(r3.agent_outputs.length, 1);
  assert.equal(r3.raw_response, undefined, 'R3 must skip orchestrator_update');
  assert.equal(r3.progress?.progress_score, 0);

  assert.equal(r4.kind, 'focused');
  assert.equal(r4.lens, 'premises');
  assert.equal(r4.agent_outputs.length, 2);
  assert.equal(r4.raw_response, undefined, 'R4 must skip orchestrator_update');
  assert.equal(r4.summary, 'Focused pass (premises): nothing new');

  assert.match(formatRoundProgressLine(3, r3.progress!, { kind: r3.kind, lens: r3.lens }), /^Focused pass \(Coverage\): /);
});

// 3. Standard (soft, min 3): converged at R1 -> R2 coverage empty -> early_exit at R2 with "ended before the minimum"
test('3. Standard soft ends at R2 after empty coverage pass with "ended before the minimum"', async () => {
  const fixture = makeBaseFixture({
    depth: 'standard',
    min_rounds: 3,
    max_rounds: 5,
    min_rounds_mode: 'soft',
  });
  fixture.calls = [
    ...makeConvergedRound1Calls(),
    { round: 2, step: 'focused_turns', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: emptyCoverageRaw('P-001', 'No coverage gaps.') },
  ];

  const res = await replayFixture(fixture);
  assert.equal(res.exhausted, false);
  assert.equal(res.mismatches.length, 0);
  assert.equal(res.endReason, 'early_exit');
  assert.equal(res.rounds.length, 2);
  assert.equal(res.rounds[1].kind, 'focused');
  assert.equal(res.rounds[1].lens, 'coverage');
  assert.equal(res.rounds[1].raw_response, undefined);

  const exitMsg = res.messages.find((m) => m.event_kind === 'exit');
  assert.ok(exitMsg);
  assert.match(exitMsg.content, /ended before the minimum of 3 rounds/i);
});

// 4. Focused pass with findings creates ledger items, next round is normal, cannot early_exit until resolved
test('4. Focused pass with findings runs orchestrator_update (no cross-review), creates items, and resumes normal rounds', async () => {
  const fixture = makeBaseFixture({
    depth: 'standard',
    min_rounds: 3,
    max_rounds: 5,
    min_rounds_mode: 'soft',
  });
  fixture.calls = [
    ...makeConvergedRound1Calls(),
    // R2 coverage pass emits a proposal!
    {
      round: 2,
      step: 'focused_turns',
      agent_id: 'a1',
      agent_name: 'Req Analyst',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        agreements: [],
        objections: [],
        proposals: [{ text: 'Add rollback checklist.', rationale: 'Missing operational coverage.', revises: null }],
        position_changes: [],
        coverage_check: [
          { part_id: 'R1', status: 'covered', ledger_ids: ['P-001'], evidence: 'validates focused lenses' },
          { part_id: 'R2', status: 'partial', ledger_ids: ['P-001'] },
          { part_id: 'R3', status: 'covered', ledger_ids: ['P-001'], evidence: 'focused lenses' },
          { part_id: 'R4', status: 'covered', ledger_ids: ['P-001'], evidence: 'skips orchestrator_update when empty' },
          { part_id: 'R5', status: 'covered', ledger_ids: ['P-001'], evidence: 'zero network calls' },
          { part_id: 'R6', status: 'covered', ledger_ids: ['P-001'], evidence: 'stays theory only' },
        ],
      }),
    },
    {
      round: 2,
      step: 'orchestrator_update',
      agent_id: 'orch',
      agent_name: 'Orchestrator',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        ledger_operations: [
          { op: 'create', type: 'proposal', text: 'Add rollback checklist.', severity: null, author: 'a1', target: null, matches: null },
        ],
        rolling_summary: 'R2 focused coverage pass added P-002.',
      }),
    },
    // R3 MUST be a normal round; both agents agree on P-002 and sign off approve -> exits cleanly
    { round: 3, step: 'agent_turns', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: normalAgreeRaw('P-002') },
    { round: 3, step: 'agent_turns', agent_id: 'a2', agent_name: 'Assumption Hunter', model_slot: 'model_1', raw_response: normalAgreeRaw('P-002') },
    { round: 3, step: 'cross_review', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: normalAgreeRaw('P-002', true) },
    { round: 3, step: 'cross_review', agent_id: 'a2', agent_name: 'Assumption Hunter', model_slot: 'model_1', raw_response: normalAgreeRaw('P-002', true) },
    { round: 3, step: 'orchestrator_update', agent_id: 'orch', agent_name: 'Orchestrator', model_slot: 'model_1', raw_response: makeOrchEmptyRaw('R3 accepted P-002; complete.') },
  ];

  const res = await replayFixture(fixture);
  assert.equal(res.exhausted, false, `Unexpected exhaustion paused=${JSON.stringify(res.runState.paused_error)}`);
  assert.equal(res.mismatches.length, 0, JSON.stringify(res.mismatches));
  assert.equal(res.endReason, 'early_exit');
  assert.equal(res.rounds.length, 3);
  assert.equal(res.rounds[1].kind, 'focused');
  assert.equal(res.rounds[1].cross_review_outputs, undefined);
  assert.equal(res.rounds[2].kind, 'normal');
  const p2 = res.ledger.find((i) => i.id === 'P-002');
  assert.ok(p2, 'Focused coverage pass must create P-002');
  assert.equal(p2.status, 'accepted');
});

// 5. Coverage gate: converged with min satisfied and no coverage pass -> forced coverage pass runs before exit
test('5. Coverage gate forces one coverage pass when min rounds already satisfied, and skips if already run', async () => {
  const fixture = makeBaseFixture({
    depth: 'standard',
    min_rounds: 2,
    max_rounds: 5,
    min_rounds_mode: 'soft',
    coverage_gate_enabled: true,
    focused_passes_enabled: false,
  });
  fixture.calls = [
    ...makeConvergedRound1Calls(),
    // R2 normal (because focused_passes_enabled is false), still converged at min=2
    { round: 2, step: 'agent_turns', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: normalAgreeRaw('P-001') },
    { round: 2, step: 'agent_turns', agent_id: 'a2', agent_name: 'Assumption Hunter', model_slot: 'model_1', raw_response: normalAgreeRaw('P-001') },
    { round: 2, step: 'cross_review', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: normalAgreeRaw('P-001', true) },
    { round: 2, step: 'cross_review', agent_id: 'a2', agent_name: 'Assumption Hunter', model_slot: 'model_1', raw_response: normalAgreeRaw('P-001', true) },
    { round: 2, step: 'orchestrator_update', agent_id: 'orch', agent_name: 'Orchestrator', model_slot: 'model_1', raw_response: makeOrchEmptyRaw('R2 still converged.') },
    // R3 forced coverage pass -> valid coverage_check -> exits!
    { round: 3, step: 'focused_turns', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: emptyCoverageRaw('P-001', 'Coverage verified.') },
  ];

  const res = await replayFixture(fixture);
  assert.equal(res.exhausted, false, `Unexpected exhaustion paused=${JSON.stringify(res.runState.paused_error)}`);
  assert.equal(res.endReason, 'early_exit');
  assert.equal(res.rounds.length, 3);
  assert.equal(res.rounds[2].kind, 'focused');
  assert.equal(res.rounds[2].lens, 'coverage');
  assert.equal(hasCompletedCoveragePass(res.rounds), true);

  // Verify hasCompletedCoveragePass already suppresses a second gate pass
  assert.equal(
    getNextFocusedPassLens(res.rounds, { forceCoverage: false }),
    'premises'
  );
});

// 6. Lens rotation order, tag-hint selection, avoiding same agent twice in a row
test('6. Lens rotation order, tag-hint priority, and avoiding previous focused-pass agent', () => {
  assert.deepEqual(FOCUSED_PASS_LENS_ORDER, ['coverage', 'premises', 'claims', 'consistency']);
  assert.deepEqual(LENS_TAG_HINTS.coverage, ['requirements-analyst', 'researcher', 'product-strategist', 'qa-test-planner']);
  assert.deepEqual(LENS_TAG_HINTS.premises, ['assumption-hunter', 'critic', 'risk-analyst', 'edge-case-finder']);
  assert.deepEqual(LENS_TAG_HINTS.claims, ['fact-checker', 'source-evaluator', 'researcher', 'legal-compliance-reviewer']);
  assert.deepEqual(LENS_TAG_HINTS.consistency, ['system-architect', 'editor', 'synthesizer', 'qa-test-planner']);

  const rounds: RoundRecord[] = [];
  const next1 = getNextFocusedPassLens(rounds);
  assert.equal(next1, 'coverage');
  const lenses: string[] = [];
  let prevLens: FocusedPassLens = next1;
  for (let i = 1; i <= 5; i += 1) {
    lenses.push(prevLens);
    rounds.push({
      id: `r${i}`,
      project_id: 'proj-fp',
      number: i,
      summary: '',
      outcome: null,
      status: 'complete',
      step: 'complete',
      kind: 'focused',
      lens: prevLens,
      end_reason: null,
      max_rounds: 8,
      skipped_agents: [],
      next_agent_position: 1,
      agent_outputs: [],
      new_objection_severities: [],
      started_at: 1,
      completed_at: 2,
    });
    prevLens = getNextFocusedPassLens(rounds);
  }
  assert.deepEqual(lenses, ['coverage', 'premises', 'claims', 'consistency', 'coverage']);

  const team = [
    makeAgent('a1', 'Req', 1, 'requirements-analyst'),
    makeAgent('a2', 'Res', 2, 'researcher'),
    makeAgent('a3', 'Assump', 3, 'assumption-hunter'),
    makeAgent('a4', 'Fact', 4, 'fact-checker'),
  ];
  // Coverage picks 1 agent, preferring requirements-analyst
  assert.deepEqual(selectFocusedPassAgents(team, 'coverage').map((a) => a.id), ['a1']);
  // Coverage avoiding a1 picks researcher a2 instead
  assert.deepEqual(selectFocusedPassAgents(team, 'coverage', ['a1']).map((a) => a.id), ['a2']);
  // Claims picks fact-checker a4 and researcher a2 (up to 2)
  assert.deepEqual(selectFocusedPassAgents(team, 'claims').map((a) => a.id), ['a4', 'a2']);
  // Fallback rotation avoids previous agent when no tags match
  const genericTeam = [
    makeAgent('g1', 'G1', 1, 'devops'),
    makeAgent('g2', 'G2', 2, 'copywriter'),
    makeAgent('g3', 'G3', 3, 'editor'),
  ];
  const covFallback = selectFocusedPassAgents(genericTeam, 'coverage', ['g1']);
  assert.equal(covFallback.length, 1);
  assert.notEqual(covFallback[0].id, 'g1');
});

// 7. Validation: no_findings accepted; empty without no_findings invalid; sign_off in focused turn rejected
test('7. Focused pass validation accepts no_findings, rejects empty arrays without it, and rejects sign_off', () => {
  const validEmpty = parseAndValidateAgentTurn(emptyFocusedRaw('Checked everything.'), {
    allowSignOff: false,
    isFocusedPass: true,
  });
  assert.equal(validEmpty.ok, true);
  if (validEmpty.ok) {
    assert.equal(validEmpty.output.no_findings, true);
    assert.equal(validEmpty.output.no_findings_note, 'Checked everything.');
  }

  const missingFlag = parseAndValidateAgentTurn(
    JSON.stringify({ agreements: [], objections: [], proposals: [], position_changes: [] }),
    { allowSignOff: false, isFocusedPass: true }
  );
  assert.equal(missingFlag.ok, false);

  const withSignOff = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      no_findings: true,
      sign_off: { verdict: 'approve', note: 'Trying to sign off.' },
    }),
    { allowSignOff: false, isFocusedPass: true }
  );
  assert.equal(withSignOff.ok, false);
  if (!withSignOff.ok) {
    assert.ok(withSignOff.errors.some((e) => /sign_off/i.test(e)));
  }
});

// 8. Lean context: no previous-round outputs, no awaiting lists, smaller than normal agent context
test('8. Focused pass context omits previous outputs & awaiting lists and is smaller than normal context', () => {
  const agent = makeAgent('a1', 'Req Analyst', 1, 'requirements-analyst');
  const tagsById = new Map<string, TagRecord>([
    [
      'requirements-analyst',
      {
        id: 'requirements-analyst',
        name: 'Requirements Analyst',
        category: 'Planning',
        mission: 'Inspect requirements thoroughly.',
        focus_areas: ['Completeness', 'Edge cases'],
        challenges: ['Ambiguous scope'],
        out_of_scope: ['Implementation code'],
        output_format: 'Structured JSON only.',
        is_seeded: true,
        updated_at: 1,
      },
    ],
  ]);
  const approvedReq = makeRequirement();
  const ledger: LedgerItemRecord[] = [
    {
      id: 'P-001',
      project_id: 'proj-fp',
      type: 'proposal',
      text: 'Adopt modular architecture with strict separation of concerns.',
      author_agent: 'a2',
      author_name: 'Architect',
      round: 1,
      severity: null,
      status: 'open',
      created_at: 1,
      updated_round: 1,
    },
  ];
  const prevOutputs = [
    makeOutput('a1', 'Req Analyst', 1),
    makeOutput('a2', 'Architect', 2),
  ];
  const normal = buildAgentTurnContext({
    agent,
    tagsById,
    agentRules: 'Follow all collaboration rules carefully.',
    approvedReq,
    ledger,
    latestSummary: 'Round 1 summarized baseline architecture and open proposal P-001.',
    previousRoundOutputs: prevOutputs,
    previousRoundCrossReviewOutputs: prevOutputs,
    currentRoundOutputs: prevOutputs.slice(0, 1),
    roundNumber: 2,
    maxRounds: 5,
    contextWindow: 32_000,
    phase: 'agent_turn',
  });
  const focused = buildFocusedPassContext({
    agent,
    tagsById,
    agentRules: 'Follow all collaboration rules carefully.',
    approvedReq,
    ledger,
    latestSummary: 'Round 1 summarized baseline architecture and open proposal P-001.',
    lens: 'coverage',
    roundNumber: 2,
    maxRounds: 5,
    contextWindow: 32_000,
  });

  assert.equal(normal.ok, true);
  assert.equal(focused.ok, true);
  if (normal.ok && focused.ok) {
    const focusedUser = focused.messages[1].content;
    assert.ok(!focusedUser.includes('Previous Round Structured Outputs'));
    assert.ok(!focusedUser.includes('awaiting your response'));
    assert.ok(!focusedUser.includes('Own open raised items'));
    const normalTokens = normal.trim.estimatedTokens;
    const focusedTokens = focused.trim.estimatedTokens;
    console.log(`[TOKEN_COMPARE] normal_agent_turn=${normalTokens} focused_pass=${focusedTokens} savings=${normalTokens - focusedTokens}`);
    assert.ok(
      focusedTokens < normalTokens,
      `Expected focused context (${focusedTokens}) < normal context (${normalTokens})`
    );
  }
});

// 9. Pause/resume at 'focused_turns' completes once with no duplicate calls; stop works
test('9. Pause and resume during focused_turns completes once with no duplicate calls, and stop halts cleanly', async () => {
  const projectId = 'proj-fp-pause-resume';
  await seedLiveProjectForRunner(projectId);
  const origFetch = globalThis.fetch;
  const focusedCalls: string[] = [];

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const system = body.messages?.[0]?.content ?? '';
    const user = body.messages?.[1]?.content ?? '';
    if (system.includes('# Focused Pass Protocol')) {
      const m = /Your agent ID is "([^"]+)"/.exec(user);
      focusedCalls.push(m ? m[1] : 'unknown');
      return makeOpenAiResponse(emptyFocusedRaw('Checked.'));
    }
    if (system.includes('# Orchestrator Ledger-Update Protocol')) {
      return makeOpenAiResponse(makeOrchEmptyRaw('R1 converged.'));
    }
    return makeOpenAiResponse(normalAgreeRaw('requirements', system.includes('# Cross-Review Protocol')));
  }) as typeof globalThis.fetch;

  try {
    // Seed a paused run directly at R2 focused_turns (premises, 2 agents) with a1 already saved
    const now = Date.now();
    await db.rounds.put({
      id: `${projectId}:r1`,
      project_id: projectId,
      number: 1,
      summary: 'R1 complete.',
      outcome: null,
      status: 'complete',
      step: 'complete',
      kind: 'normal',
      end_reason: null,
      max_rounds: 5,
      skipped_agents: [],
      next_agent_position: 3,
      agent_outputs: [makeOutput(`a1-${projectId}`, 'Agent 1', 1), makeOutput(`a2-${projectId}`, 'Agent 2', 2)],
      cross_review_outputs: [
        makeOutput(`a1-${projectId}`, 'Agent 1', 1, 'approve'),
        makeOutput(`a2-${projectId}`, 'Agent 2', 2, 'approve'),
      ],
      new_objection_severities: [],
      started_at: now,
      completed_at: now,
    });
    await db.rounds.put({
      id: `${projectId}:r2`,
      project_id: projectId,
      number: 2,
      summary: '',
      outcome: null,
      status: 'in_progress',
      step: 'focused_turns',
      kind: 'focused',
      lens: 'premises',
      focus_agent_ids: [`a1-${projectId}`, `a2-${projectId}`],
      end_reason: null,
      max_rounds: 5,
      skipped_agents: [],
      next_agent_position: 2,
      agent_outputs: [makeOutput(`a1-${projectId}`, 'Agent 1', 1)],
      new_objection_severities: [],
      started_at: now,
      completed_at: null,
    });
    await db.settings.put({
      key: collabRunSettingKey(projectId),
      value: JSON.stringify({
        project_id: projectId,
        status: 'paused',
        depth: 'standard',
        min_rounds: 3,
        max_rounds: 5,
        engine_rules_version: ENGINE_RULES_VERSION,
        focused_passes_enabled: true,
        min_rounds_mode: 'soft',
        coverage_gate_enabled: true,
        token_budget: 200_000,
        current_round: 2,
        tokens_in: 0,
        tokens_out: 0,
        skipped_agents: [],
        approved_requirements_id: `req-${projectId}`,
        approved_requirements_version: 1,
        started_at: now,
        updated_at: now,
      }),
      updated_at: now,
    });

    // Save outputRec with no_findings for a1 so round completes cleanly
    await db.rounds.update(`${projectId}:r2`, {
      agent_outputs: [
        {
          ...makeOutput(`a1-${projectId}`, 'Agent 1', 1),
          output: { agreements: [], objections: [], proposals: [], position_changes: [], no_findings: true },
        },
      ],
    });

    const resumed = await resumeCollaborationRun(projectId);
    assert.equal(resumed.status, 'ended', `paused=${JSON.stringify(resumed.paused_error)}`);
    assert.equal(resumed.end_reason, 'early_exit');
    // a1 was already persisted, so ONLY a2 ran for R2 (then R3 coverage gate ran a1 once)
    assert.equal(focusedCalls.filter((id) => id === `a2-${projectId}`).length, 1);

    // Pause + Stop smoke check during an idle/paused run
    await requestPause(projectId);
    await stopCollaborationRun(projectId);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// 10. Quick unchanged; flag-less runs unchanged; maxRounds and token budget prevent focused passes
test('10. Quick, flag-less runs, maxRounds, and tokenBudget do not trigger focused passes', async () => {
  // Quick unchanged
  const quickFix = makeBaseFixture({
    depth: 'quick',
    min_rounds: 2,
    max_rounds: 3,
    token_budget: 0,
    block_on_open_items: false,
    require_cross_review_sign_off: false,
    focused_passes_enabled: false,
    coverage_gate_enabled: false,
  });
  quickFix.calls = [
    { round: 1, step: 'agent_turns', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: normalAgreeRaw('requirements') },
    { round: 1, step: 'agent_turns', agent_id: 'a2', agent_name: 'Assumption Hunter', model_slot: 'model_1', raw_response: normalAgreeRaw('requirements') },
    { round: 1, step: 'orchestrator_update', agent_id: 'orch', agent_name: 'Orchestrator', model_slot: 'model_1', raw_response: makeOrchEmptyRaw('R1') },
    { round: 2, step: 'agent_turns', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: normalAgreeRaw('requirements') },
    { round: 2, step: 'agent_turns', agent_id: 'a2', agent_name: 'Assumption Hunter', model_slot: 'model_1', raw_response: normalAgreeRaw('requirements') },
    { round: 2, step: 'orchestrator_update', agent_id: 'orch', agent_name: 'Orchestrator', model_slot: 'model_1', raw_response: makeOrchEmptyRaw('R2') },
  ];
  const quickRes = await replayFixture(quickFix);
  assert.equal(quickRes.endReason, 'early_exit');
  assert.ok(quickRes.rounds.every((r) => r.kind !== 'focused'));

  // Flag-less run (legacy fixture with no focused/coverage flags)
  const legacyFix = makeBaseFixture({
    depth: 'standard',
    min_rounds: 2,
    max_rounds: 5,
  });
  delete legacyFix.config.focused_passes_enabled;
  delete legacyFix.config.min_rounds_mode;
  delete legacyFix.config.coverage_gate_enabled;
  legacyFix.calls = [
    ...makeConvergedRound1Calls(),
    { round: 2, step: 'agent_turns', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: normalAgreeRaw('P-001') },
    { round: 2, step: 'agent_turns', agent_id: 'a2', agent_name: 'Assumption Hunter', model_slot: 'model_1', raw_response: normalAgreeRaw('P-001') },
    { round: 2, step: 'cross_review', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: normalAgreeRaw('P-001', true) },
    { round: 2, step: 'cross_review', agent_id: 'a2', agent_name: 'Assumption Hunter', model_slot: 'model_1', raw_response: normalAgreeRaw('P-001', true) },
    { round: 2, step: 'orchestrator_update', agent_id: 'orch', agent_name: 'Orchestrator', model_slot: 'model_1', raw_response: makeOrchEmptyRaw('R2') },
  ];
  const legacyRes = await replayFixture(legacyFix);
  assert.equal(legacyRes.endReason, 'early_exit');
  assert.equal(legacyRes.rounds.length, 2);
  assert.ok(legacyRes.rounds.every((r) => r.kind !== 'focused'));

  // maxRounds = 2 with required coverage lens schedules Round 3 beyond round cap when converged (Batch 6J Part 2)
  const capFix = makeBaseFixture({
    min_rounds: 2,
    max_rounds: 2,
    focused_passes_enabled: false,
    coverage_gate_enabled: true,
  });
  capFix.calls = [
    ...makeConvergedRound1Calls(),
    { round: 2, step: 'agent_turns', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: normalAgreeRaw('P-001') },
    { round: 2, step: 'agent_turns', agent_id: 'a2', agent_name: 'Assumption Hunter', model_slot: 'model_1', raw_response: normalAgreeRaw('P-001') },
    { round: 2, step: 'cross_review', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: normalAgreeRaw('P-001', true) },
    { round: 2, step: 'cross_review', agent_id: 'a2', agent_name: 'Assumption Hunter', model_slot: 'model_1', raw_response: normalAgreeRaw('P-001', true) },
    { round: 2, step: 'orchestrator_update', agent_id: 'orch', agent_name: 'Orchestrator', model_slot: 'model_1', raw_response: makeOrchEmptyRaw('R2 converged at max.') },
  ];
  const capRes = await replayFixture(capFix);
  assert.equal(capRes.rounds.length, 3);
  assert.equal(capRes.rounds[2].kind, 'focused');
  assert.equal(capRes.rounds[2].lens, 'coverage');
  assert.equal(capRes.rounds[2].beyond_round_cap, true);

  // Exhausted token budget prevents focused pass
  const budgetFix = makeBaseFixture({ min_rounds: 3, max_rounds: 5, token_budget: 100 });
  budgetFix.calls = makeConvergedRound1Calls();
  const budgetRes = await replayFixture(budgetFix);
  assert.equal(budgetRes.endReason, 'budget_reached');
  assert.equal(budgetRes.rounds.length, 1);
});

// 11. Replay fixture export/validation round-trip with focused_turns steps
test('11. buildRunFixture and validateRunFixture accept focused_turns steps and optional config flags', async () => {
  const fixture = makeBaseFixture({ depth: 'standard', min_rounds: 3, max_rounds: 5, min_rounds_mode: 'soft' });
  fixture.calls = [
    ...makeConvergedRound1Calls(),
    { round: 2, step: 'focused_turns', agent_id: 'a1', agent_name: 'Req Analyst', model_slot: 'model_1', raw_response: emptyCoverageRaw('P-001', 'All clear.') },
  ];
  const valid = validateRunFixture(fixture);
  assert.equal(valid.ok, true);

  const replayed = await replayFixture(fixture);
  const exported = buildRunFixture({
    projectName: 'Focused Round-Trip',
    runState: replayed.runState,
    requirements: replayed.requirements,
    agents: replayed.agents,
    rounds: replayed.rounds,
    messages: replayed.messages,
    models: replayed.models,
    ledger: replayed.ledger,
    exportedAt: '2026-12-21T00:00:00.000Z',
  });
  assert.equal(exported.fixture_version, 1);
  assert.equal(exported.incomplete, undefined, 'Empty focused round without orchestrator_update must not mark fixture incomplete');
  assert.ok(exported.calls.some((c) => c.step === 'focused_turns'));
  assert.equal(exported.config.focused_passes_enabled, true);
  assert.equal(exported.config.coverage_gate_enabled, true);
  assert.equal(exported.config.min_rounds_mode, 'soft');
  assert.equal(validateRunFixture(exported).ok, true);
});

// 12. ENGINE_RULES_VERSION === 16
test('12. ENGINE_RULES_VERSION is 16', () => {
  assert.equal(ENGINE_RULES_VERSION, 16);
});
