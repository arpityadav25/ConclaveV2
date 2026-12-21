import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  AgentRecord,
  LedgerItemRecord,
  RequirementRecord,
  RoundAgentOutputRecord,
  TagRecord,
} from '../db/types';
import {
  DEFAULT_CONTEXT_WINDOW,
  TEST_MODE_CONTEXT_WINDOW,
  buildAgentTurnContext,
  buildOrchestratorUpdateContext,
  computeMinimumHandoffTokens,
  computeRepairRawCharLimit,
  resolveContextWindow,
} from './context';

const baseAgent: AgentRecord = {
  id: 'a1',
  project_id: 'p1',
  kind: 'agent',
  position: 0,
  name: 'Architect',
  primary_tag: 'arch',
  secondary_tags: [],
  model_id: 'm1',
  created_at: 1,
  updated_at: 1,
};

const tagsMap = new Map<string, TagRecord>([
  [
    'arch',
    {
      id: 'arch',
      name: 'Architect',
      category: 'Technical',
      mission: 'Design resilient system boundaries.',
      focus_areas: ['boundaries'],
      challenges: ['hidden coupling'],
      out_of_scope: ['visual styling'],
      output_format: 'Structured JSON.',
      is_seeded: true,
      updated_at: 1,
    },
  ],
]);

const req: RequirementRecord = {
  id: 'req-1',
  project_id: 'p1',
  version: 1,
  status: 'approved',
  content: {
    project_overview: {
      project_name: 'Agent Council Test',
      objective: 'Build a local-first planning workspace.',
      problem: 'Unstructured debates drift.',
      intended_outcome: 'Clear reviewed development prompt.',
    },
    functional_requirements: ['Support switchable models'],
    non_functional_requirements: [{ category: 'Privacy', items: ['Browser-only IndexedDB'] }],
    constraints: ['No cloud database'],
    assumptions: [],
    open_questions: [],
    important_decisions: [],
  },
  created_at: 1,
  updated_at: 2,
  approved_at: 2,
};

test('buildAgentTurnContext includes shared memory sections and never raw transcript noise', () => {
  const openObj: LedgerItemRecord = {
    id: 'O-001',
    project_id: 'p1',
    type: 'objection',
    text: 'Missing retry bound.',
    author_agent: 'a2',
    author_name: 'Critic',
    round: 1,
    severity: 'high',
    status: 'open',
    created_at: 1,
    updated_round: 1,
    evidence: 'Could loop forever.',
    fix: 'Cap retries at 2.',
    raise_count: 1,
    last_raised_round: 1,
    position_changed_since_last_raise: false,
  };
  const resolvedItem: LedgerItemRecord = {
    id: 'P-001',
    project_id: 'p1',
    type: 'proposal',
    text: 'Resolved old proposal text.',
    author_agent: 'a1',
    author_name: 'Architect',
    round: 1,
    severity: null,
    status: 'accepted',
    created_at: 1,
    updated_round: 2,
  };
  const prevOutputs: RoundAgentOutputRecord[] = [
    {
      agent_id: 'a2',
      agent_name: 'Critic',
      primary_tag: 'Critic',
      model_used: 'M2',
      position: 1,
      status: 'valid',
      output: { agreements: [], objections: [], proposals: [], position_changes: [] },
      validation_error: null,
      raw_response: 'RAW_TRANSCRIPT_SHOULD_NOT_APPEAR',
      tokens_in: 10,
      tokens_out: 10,
      latency_ms: 10,
      created_at: 100,
    },
  ];

  const res = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Stay concise.',
    approvedReq: req,
    ledger: [openObj, resolvedItem],
    latestSummary: 'Rolling summary after round 1.',
    previousRoundOutputs: prevOutputs,
    currentRoundOutputs: [],
    roundNumber: 2,
    maxRounds: 10,
    contextWindow: 16_000,
  });

  assert.equal(res.ok, true);
  if (res.ok) {
    const userMsg = res.messages[1].content;
    assert.ok(userMsg.includes('Build a local-first planning workspace.'));
    assert.ok(userMsg.includes('O-001'));
    assert.ok(userMsg.includes('Rolling summary after round 1.'));
    assert.equal(userMsg.includes('RAW_TRANSCRIPT_SHOULD_NOT_APPEAR'), false);
    assert.equal(res.trim.trimmedPreviousOutputs, false);
  }
});

test('buildAgentTurnContext trims in strict order: previous outputs, resolved ledger, summary', () => {
  const openObj: LedgerItemRecord = {
    id: 'O-001',
    project_id: 'p1',
    type: 'objection',
    text: 'Keep this open objection untouched.',
    author_agent: 'a2',
    author_name: 'Critic',
    round: 1,
    severity: 'critical',
    status: 'open',
    created_at: 1,
    updated_round: 1,
    evidence: 'Critical evidence.',
    fix: 'Critical fix.',
  };
  const resolvedItems: LedgerItemRecord[] = Array.from({ length: 12 }, (_, idx) => ({
    id: `P-${String(idx + 1).padStart(3, '0')}`,
    project_id: 'p1',
    type: 'proposal',
    text: `Resolved proposal ${idx + 1} `.repeat(4),
    author_agent: 'a1',
    author_name: 'Architect',
    round: 1,
    severity: null,
    status: 'accepted',
    created_at: 1,
    updated_round: 2,
  }));
  const prevOutputs: RoundAgentOutputRecord[] = [
    {
      agent_id: 'a2',
      agent_name: 'Critic',
      primary_tag: 'Critic',
      model_used: 'M2',
      position: 1,
      status: 'valid',
      output: {
        agreements: [{ ref: 'P-001', note: 'x'.repeat(800) }],
        objections: [],
        proposals: [],
        position_changes: [],
      },
      validation_error: null,
      raw_response: '{}',
      tokens_in: 10,
      tokens_out: 10,
      latency_ms: 10,
      created_at: 100,
    },
  ];
  const longSummary = 'Rolling summary detail '.repeat(45);

  const res = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: [openObj, ...resolvedItems],
    latestSummary: longSummary,
    previousRoundOutputs: prevOutputs,
    currentRoundOutputs: [],
    roundNumber: 2,
    maxRounds: 10,
    contextWindow: 1_800,
  });

  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.trim.trimmedPreviousOutputs, true);
    assert.ok(res.messages[1].content.includes('Keep this open objection untouched.'));
    assert.ok(res.messages[1].content.includes('Build a local-first planning workspace.'));
  }
});

test('buildAgentTurnContext refuses to trim approved requirements or open objections and returns clear error', () => {
  const hugeReq: RequirementRecord = {
    ...req,
    content: {
      ...req.content,
      project_overview: {
        ...req.content.project_overview,
        objective: 'Important requirement text. '.repeat(200),
      },
    },
  };
  const res = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: hugeReq,
    ledger: [],
    latestSummary: 'Short.',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 1,
    maxRounds: 10,
    contextWindow: 500,
  });

  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.match(res.error, /Context too small for this model/i);
  }
});

test('resolveContextWindow returns consistent values for test mode, valid model, and fallback', () => {
  assert.equal(resolveContextWindow({ context_window: 8_000 }, true), TEST_MODE_CONTEXT_WINDOW);
  assert.equal(resolveContextWindow({ context_window: 64_000 }, false), 64_000);
  assert.equal(resolveContextWindow({ context_window: 0 }, false), DEFAULT_CONTEXT_WINDOW);
  assert.equal(resolveContextWindow(null, false), DEFAULT_CONTEXT_WINDOW);
});

test('computeRepairRawCharLimit sizes raw quote from 80% context budget', () => {
  const large = computeRepairRawCharLimit(10_000, 'sys', 'hdr');
  assert.ok(large > 25_000);
  const tiny = computeRepairRawCharLimit(100, 'x'.repeat(500), 'hdr');
  assert.equal(tiny, 0);
});

test('buildAgentTurnContext cross_review replaces previous+earlier sections with All Agent Outputs This Round and appends protocol', () => {
  const prevRoundOutputs: RoundAgentOutputRecord[] = [
    {
      agent_id: 'a2',
      agent_name: 'Critic',
      primary_tag: 'Critic',
      model_used: 'M2',
      position: 1,
      status: 'valid',
      output: {
        agreements: [{ ref: 'P-OLD', note: 'SHOULD_NOT_APPEAR_FROM_PREV_ROUND' }],
        objections: [],
        proposals: [],
        position_changes: [],
      },
      validation_error: null,
      raw_response: '{}',
      tokens_in: 10,
      tokens_out: 10,
      latency_ms: 10,
      created_at: 100,
    },
  ];
  const currentRoundOutputs: RoundAgentOutputRecord[] = [
    {
      agent_id: 'a1',
      agent_name: 'Architect',
      primary_tag: 'Architect',
      model_used: 'M1',
      position: 0,
      status: 'valid',
      output: {
        agreements: [],
        objections: [],
        proposals: [{ text: 'CURRENT_TURN_PROPOSAL_A1', rationale: 'Solid', revises: null }],
        position_changes: [],
      },
      validation_error: null,
      raw_response: '{}',
      tokens_in: 10,
      tokens_out: 10,
      latency_ms: 10,
      created_at: 200,
    },
    {
      agent_id: 'a2',
      agent_name: 'Critic',
      primary_tag: 'Critic',
      model_used: 'M2',
      position: 1,
      status: 'valid',
      output: {
        agreements: [],
        objections: [],
        proposals: [{ text: 'CURRENT_TURN_PROPOSAL_A2', rationale: 'Balanced', revises: null }],
        position_changes: [],
      },
      validation_error: null,
      raw_response: '{}',
      tokens_in: 10,
      tokens_out: 10,
      latency_ms: 10,
      created_at: 201,
    },
  ];

  const built = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Stay concise.',
    approvedReq: req,
    ledger: [],
    latestSummary: 'Summary after round 1.',
    previousRoundOutputs: prevRoundOutputs,
    currentRoundOutputs,
    roundNumber: 2,
    maxRounds: 5,
    contextWindow: 16_000,
    phase: 'cross_review',
  });

  assert.equal(built.ok, true);
  if (built.ok) {
    const sys = built.messages[0].content;
    const usr = built.messages[1].content;
    assert.ok(sys.includes('# Collaboration Protocol (Fixed Contract)'));
    assert.ok(sys.includes('# Cross-Review Protocol'));
    assert.ok(sys.includes('"sign_off"'));
    assert.ok(usr.includes('4. All Agent Outputs This Round'));
    assert.equal(usr.includes('Previous Round Structured Outputs'), false);
    assert.equal(usr.includes('Earlier Agent Outputs in Round'), false);
    assert.equal(usr.includes('SHOULD_NOT_APPEAR_FROM_PREV_ROUND'), false);
    assert.ok(usr.includes('CURRENT_TURN_PROPOSAL_A1'));
    assert.ok(usr.includes('CURRENT_TURN_PROPOSAL_A2'));
    assert.ok(usr.includes('Summary after round 1.'));
  }

  // Minimum handoff tokens includes All Agent Outputs This Round and fails cleanly when window is too small
  const minTokens = computeMinimumHandoffTokens({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Stay concise.',
    approvedReq: req,
    ledger: [],
    latestSummary: 'Summary after round 1.',
    previousRoundOutputs: prevRoundOutputs,
    currentRoundOutputs,
    roundNumber: 2,
    maxRounds: 5,
    phase: 'cross_review',
  });
  assert.ok(minTokens > 0);
  const tooTight = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Stay concise.',
    approvedReq: req,
    ledger: [],
    latestSummary: 'Summary after round 1.',
    previousRoundOutputs: prevRoundOutputs,
    currentRoundOutputs,
    roundNumber: 2,
    maxRounds: 5,
    contextWindow: minTokens, // 80% budget < minTokens
    phase: 'cross_review',
  });
  assert.equal(tooTight.ok, false);
});

test('buildAgentTurnContext cross_review trims resolved ledger and summary but keeps All Agent Outputs This Round', () => {
  const resolvedItems: LedgerItemRecord[] = Array.from({ length: 15 }, (_, idx) => ({
    id: `P-${String(idx + 1).padStart(3, '0')}`,
    project_id: 'p1',
    type: 'proposal',
    text: `Resolved item ${idx + 1} `.repeat(5),
    author_agent: 'a1',
    author_name: 'Architect',
    round: 1,
    severity: null,
    status: 'accepted',
    created_at: 1,
    updated_round: 2,
  }));
  const currentRoundOutputs: RoundAgentOutputRecord[] = [
    {
      agent_id: 'a2',
      agent_name: 'Critic',
      primary_tag: 'Critic',
      model_used: 'M2',
      position: 1,
      status: 'valid',
      output: {
        agreements: [{ ref: 'P-001', note: 'MUST_SURVIVE_TRIM' }],
        objections: [],
        proposals: [],
        position_changes: [],
      },
      validation_error: null,
      raw_response: '{}',
      tokens_in: 10,
      tokens_out: 10,
      latency_ms: 10,
      created_at: 100,
    },
  ];
  const minTokens = computeMinimumHandoffTokens({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: resolvedItems,
    latestSummary: 'S '.repeat(250),
    previousRoundOutputs: [],
    currentRoundOutputs,
    roundNumber: 2,
    maxRounds: 5,
    phase: 'cross_review',
  });
  const tightWindow = Math.ceil((minTokens + 50) / 0.8);
  const built = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: resolvedItems,
    latestSummary: 'Summary detail '.repeat(40),
    previousRoundOutputs: [],
    currentRoundOutputs,
    roundNumber: 2,
    maxRounds: 5,
    contextWindow: tightWindow,
    phase: 'cross_review',
  });
  assert.equal(built.ok, true);
  if (built.ok) {
    assert.equal(built.trim.trimmedResolvedLedger, true);
    assert.ok(built.messages[1].content.includes('MUST_SURVIVE_TRIM'));
  }
});

test('buildOrchestratorUpdateContext labels initial and cross-review phases when cross-review outputs exist', () => {
  const orchAgent: AgentRecord = { ...baseAgent, id: 'orch', kind: 'orchestrator', name: 'Orchestrator', primary_tag: null };
  const turn: RoundAgentOutputRecord = {
    agent_id: 'a1',
    agent_name: 'Architect',
    primary_tag: 'Architect',
    model_used: 'M1',
    position: 0,
    status: 'valid',
    output: { agreements: [], objections: [], proposals: [{ text: 'INITIAL_PROP', rationale: 'why', revises: null }], position_changes: [] },
    validation_error: null,
    raw_response: '{}',
    tokens_in: 1,
    tokens_out: 1,
    latency_ms: 1,
    created_at: 1,
  };
  const crossTurn: RoundAgentOutputRecord = {
    ...turn,
    output: { agreements: [], objections: [], proposals: [], position_changes: [], sign_off: { verdict: 'approve', note: 'LGTM' } },
  };
  const built = buildOrchestratorUpdateContext({
    orchestrator: orchAgent,
    orchestratorPrompt: 'Coordinate.',
    approvedReq: req,
    ledger: [],
    previousSummary: '',
    round: {
      id: 'p1:r1',
      project_id: 'p1',
      number: 1,
      summary: '',
      outcome: null,
      status: 'in_progress',
      step: 'orchestrator_update',
      end_reason: null,
      max_rounds: 5,
      skipped_agents: [],
      next_agent_position: 2,
      agent_outputs: [turn],
      cross_review_outputs: [crossTurn],
      started_at: 1,
      completed_at: null,
    },
    contextWindow: 16_000,
  });
  assert.equal(built.ok, true);
  if (built.ok) {
    assert.ok(built.messages[0].content.includes('Initial Agent Turns'));
    assert.ok(built.messages[1].content.includes('Phase 1 — Initial Agent Turns (Round 1)'));
    assert.ok(built.messages[1].content.includes('Phase 2 — Cross-Review Turns (Round 1)'));
    assert.ok(built.messages[1].content.includes('LGTM'));
  }
});
