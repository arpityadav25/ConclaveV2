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
  buildLastRoundReceiptLines,
  buildOrchestratorUpdateContext,
  computeMinimumHandoffTokens,
  MAX_AWAITING_RESPONSE_ITEMS,
  MAX_LAST_ROUND_RECEIPT_LINES,
  MAX_OWN_RAISED_ITEMS,
  computeRepairRawCharLimit,
  getAwaitingResponseItems,
  getAwaitingResponseObjections,
  getOwnOpenRaisedItems,
  resolveContextWindow,
} from './context';
import {
  AGENT_COLLAB_PROTOCOL,
  AGENT_CROSS_REVIEW_FACTUAL_ONE_LINER,
  AGENT_CROSS_REVIEW_NO_RESTATE_OR_DUPLICATE_ONE_LINER,
  AGENT_CROSS_REVIEW_PROTOCOL,
  AGENT_CROSS_REVIEW_REQUIREMENT_CHANGE_ONE_LINER,
  AGENT_FACTUAL_OBJECTION_PROTOCOL,
  AGENT_NO_RESTATE_OR_DUPLICATE_PROTOCOL,
  AGENT_REQUIREMENT_CHANGE_PROTOCOL,
  AGENT_SOURCE_POLICY,
  LEDGER_UPDATE_SCHEMA_HINT,
  ORCHESTRATOR_LEDGER_PROTOCOL,
} from './prompts';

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
    contextWindow: 2_400,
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

test('awaiting-response section lists only unreferenced open objections by other agents in Round 2+ and is non-trimmable', () => {
  const unreferencedObj: LedgerItemRecord = {
    id: 'O-002',
    project_id: 'p1',
    type: 'objection',
    text: 'Unanswered cost objection raised by Critic.',
    author_agent: 'a2',
    author_name: 'Critic',
    round: 1,
    severity: 'high',
    status: 'open',
    created_at: 1,
    updated_round: 1,
  };
  const alreadyReferencedObj: LedgerItemRecord = {
    id: 'O-003',
    project_id: 'p1',
    type: 'objection',
    text: 'Already referenced in previous cross-review.',
    author_agent: 'a2',
    author_name: 'Critic',
    round: 1,
    severity: 'medium',
    status: 'open',
    created_at: 2,
    updated_round: 1,
  };
  const ownObj: LedgerItemRecord = {
    id: 'O-004',
    project_id: 'p1',
    type: 'objection',
    text: 'Own objection should not be listed.',
    author_agent: 'a1',
    author_name: 'Architect',
    round: 1,
    severity: 'medium',
    status: 'open',
    created_at: 3,
    updated_round: 1,
  };
  const prevCross: RoundAgentOutputRecord[] = [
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
        proposals: [],
        position_changes: [{ ref: 'O-003', change: 'revised', note: 'Addressed.' }],
      },
      validation_error: null,
      raw_response: '{}',
      tokens_in: 1,
      tokens_out: 1,
      latency_ms: 1,
      created_at: 100,
    },
  ];

  const awaiting = getAwaitingResponseObjections('a1', [unreferencedObj, alreadyReferencedObj, ownObj], [], prevCross);
  assert.deepEqual(awaiting.map((i) => i.id), ['O-002']);

  // Round 1 does NOT include awaiting-response section
  const r1 = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: [unreferencedObj],
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 1,
    maxRounds: 5,
    contextWindow: 16_000,
  });
  assert.equal(r1.ok, true);
  if (r1.ok) {
    assert.equal(r1.messages[1].content.includes('Items Awaiting Your Response'), false);
  }

  // Round 2 includes awaiting-response block + instruction even under tight trim budget
  const minTokens = computeMinimumHandoffTokens({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: [unreferencedObj, alreadyReferencedObj, ownObj],
    latestSummary: 'Long summary '.repeat(60),
    previousRoundOutputs: [],
    previousRoundCrossReviewOutputs: prevCross,
    currentRoundOutputs: [],
    roundNumber: 2,
    maxRounds: 5,
    handoff: { previousModelName: 'Old Model', step: 'agent_turn' },
  });
  const r2Tight = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: [unreferencedObj, alreadyReferencedObj, ownObj],
    latestSummary: 'Long summary '.repeat(60),
    previousRoundOutputs: [],
    previousRoundCrossReviewOutputs: prevCross,
    currentRoundOutputs: [],
    roundNumber: 2,
    maxRounds: 5,
    contextWindow: Math.ceil((minTokens + 40) / 0.8),
    handoff: { previousModelName: 'Old Model', step: 'agent_turn' },
  });
  assert.equal(r2Tight.ok, true);
  if (r2Tight.ok) {
    const usr = r2Tight.messages[1].content;
    const awaitingBlock = usr.match(/Items Awaiting Your Response[\s\S]*?<\/untrusted_data[^>]*>/)?.[0] ?? '';
    assert.ok(awaitingBlock.includes('Items Awaiting Your Response'));
    assert.ok(awaitingBlock.includes('O-002: Unanswered cost objection raised by Critic.'));
    assert.ok(awaitingBlock.includes('either accept it and propose a concrete fix, or rebut it with evidence'));
    assert.equal(awaitingBlock.includes('O-003: Already referenced'), false);
    assert.equal(awaitingBlock.includes('O-004: Own objection'), false);
    assert.ok(usr.includes('Items You Raised'));
    assert.ok(usr.includes('O-004: Own objection'));
  }
});

test('factual-objection protocol constants are appended without changing AGENT_COLLAB_PROTOCOL', () => {
  assert.equal(
    AGENT_COLLAB_PROTOCOL.includes('Factual & Numeric Objections'),
    false,
    'Existing AGENT_COLLAB_PROTOCOL text must remain unchanged'
  );
  assert.ok(AGENT_FACTUAL_OBJECTION_PROTOCOL.includes('concrete estimate'));
  assert.ok(AGENT_FACTUAL_OBJECTION_PROTOCOL.includes('no web access'));
  assert.ok(AGENT_CROSS_REVIEW_FACTUAL_ONE_LINER.includes('estimate'));

  const initial = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: [],
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 2,
    maxRounds: 5,
    contextWindow: 16_000,
    phase: 'agent_turn',
  });
  assert.equal(initial.ok, true);
  if (initial.ok) {
    assert.ok(initial.messages[0].content.includes(AGENT_COLLAB_PROTOCOL));
    assert.ok(initial.messages[0].content.includes(AGENT_FACTUAL_OBJECTION_PROTOCOL));
  }

  const cross = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: [],
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 2,
    maxRounds: 5,
    contextWindow: 16_000,
    phase: 'cross_review',
  });
  assert.equal(cross.ok, true);
  if (cross.ok) {
    assert.ok(cross.messages[0].content.includes(AGENT_FACTUAL_OBJECTION_PROTOCOL));
    assert.ok(cross.messages[0].content.includes(AGENT_REQUIREMENT_CHANGE_PROTOCOL));
    assert.equal(
      cross.messages[0].content.includes(AGENT_CROSS_REVIEW_FACTUAL_ONE_LINER),
      false,
      'Consolidated cross-review prompt must not repeat the factual one-liner'
    );
    assert.equal(
      cross.messages[0].content.includes(AGENT_CROSS_REVIEW_REQUIREMENT_CHANGE_ONE_LINER),
      false,
      'Consolidated cross-review prompt must not repeat the requirement-change one-liner'
    );
  }
  assert.equal(
    AGENT_COLLAB_PROTOCOL.includes('REQUIREMENT CHANGE:'),
    false,
    'Existing AGENT_COLLAB_PROTOCOL text must remain unchanged'
  );
  if (initial.ok) {
    assert.ok(initial.messages[0].content.includes(AGENT_REQUIREMENT_CHANGE_PROTOCOL));
  }
});

test('awaiting-response section caps at 8 items sorted by severity then oldest first and counts toward handoff budget', () => {
  assert.equal(MAX_AWAITING_RESPONSE_ITEMS, 8);
  const makeObj = (
    id: string,
    severity: 'critical' | 'high' | 'medium' | 'low',
    round: number,
    createdAt: number
  ): LedgerItemRecord => ({
    id,
    project_id: 'p1',
    type: 'objection',
    text: `Objection ${id} (${severity}, R${round}).`,
    author_agent: 'a2',
    author_name: 'Critic',
    round,
    severity,
    status: 'open',
    created_at: createdAt,
    updated_round: round,
  });

  const twelve: LedgerItemRecord[] = [
    makeObj('O-012', 'low', 1, 100),
    makeObj('O-011', 'low', 2, 200),
    makeObj('O-010', 'low', 3, 300),
    makeObj('O-009', 'medium', 2, 250),
    makeObj('O-008', 'medium', 1, 150),
    makeObj('O-007', 'medium', 3, 350),
    makeObj('O-006', 'high', 2, 210),
    makeObj('O-005', 'high', 1, 120),
    makeObj('O-004', 'high', 1, 110),
    makeObj('O-003', 'critical', 2, 220),
    makeObj('O-002', 'critical', 1, 130),
    makeObj('O-001', 'critical', 1, 105),
  ];

  const sorted = getAwaitingResponseObjections('a1', twelve, []);
  assert.equal(sorted.length, 12);
  assert.deepEqual(
    sorted.slice(0, 8).map((i) => i.id),
    ['O-001', 'O-002', 'O-003', 'O-004', 'O-005', 'O-006', 'O-008', 'O-009']
  );

  const built = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: twelve,
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 2,
    maxRounds: 5,
    contextWindow: 16_000,
  });
  assert.equal(built.ok, true);
  if (built.ok) {
    const usr = built.messages[1].content;
    const blockMatch = usr.match(/Items Awaiting Your Response[\s\S]*?<\/untrusted_data[^>]*>/);
    assert.ok(blockMatch, 'Items Awaiting Your Response block must exist');
    const block = blockMatch[0];
    const listedIds = [...block.matchAll(/^- (O-\d+):/gm)].map((m) => m[1]);
    assert.deepEqual(listedIds, [
      'O-001',
      'O-002',
      'O-003',
      'O-004',
      'O-005',
      'O-006',
      'O-008',
      'O-009',
    ]);
    assert.ok(block.includes('and 4 more open objections (see ledger)'));
    assert.equal(block.includes('O-007:'), false);
    assert.equal(block.includes('O-012:'), false);
  }

  // Verify capped awaiting block contributes to computeMinimumHandoffTokens
  const minNoAwaiting = computeMinimumHandoffTokens({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: twelve,
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 1,
    maxRounds: 5,
  });
  const minWithAwaiting = computeMinimumHandoffTokens({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: twelve,
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 2,
    maxRounds: 5,
  });
  assert.ok(
    minWithAwaiting > minNoAwaiting,
    `Expected Round 2 minimum handoff tokens (${minWithAwaiting}) > Round 1 (${minNoAwaiting})`
  );
});

test('awaiting section includes other agents open proposals without a stance, shares cap of 8, and counts in minimum handoff tokens', () => {
  const makeObj = (id: string, severity: 'critical' | 'high' | 'medium' | 'low', round: number, createdAt: number): LedgerItemRecord => ({
    id,
    project_id: 'p1',
    type: 'objection',
    text: `Objection ${id} text`,
    author_agent: 'a2',
    author_name: 'Critic',
    target_id: 'P-001',
    round,
    severity,
    status: 'open',
    created_at: createdAt,
    updated_round: round,
  });
  const makeProp = (
    id: string,
    authorAgent: string,
    authorName: string,
    round: number,
    createdAt: number,
    status: 'open' | 'accepted' = 'open'
  ): LedgerItemRecord => ({
    id,
    project_id: 'p1',
    type: 'proposal',
    text: `Proposal ${id} checklist`,
    author_agent: authorAgent,
    author_name: authorName,
    target_id: null,
    round,
    severity: null,
    status,
    created_at: createdAt,
    updated_round: round,
  });

  // Agent a1 already took a stance on P-001 in Round 1 (NOT in Round 2 prevOutputs!)
  const r1OwnTurn: RoundAgentOutputRecord = {
    agent_id: 'a1',
    agent_name: 'Architect',
    primary_tag: 'Architect',
    position: 0,
    model_used: 'M1',
    tokens_in: 1,
    tokens_out: 1,
    latency_ms: 1,
    status: 'valid',
    validation_error: null,
    raw_response: '{}',
    output: {
      agreements: [{ ref: 'P-001', note: 'Agreed in round 1' }],
      objections: [],
      proposals: [],
      position_changes: [],
    },
    created_at: 100,
  };

  // Objections (5) + proposals awaiting a1 (5) = 10 total -> capped at 8 (5 obj + oldest 3 prop)
  const ledger: LedgerItemRecord[] = [
    makeProp('P-007', 'a2', 'Critic', 3, 350),
    makeProp('P-006', 'a3', 'Researcher', 3, 300),
    makeProp('P-005', 'a2', 'Critic', 2, 250),
    makeProp('P-004', 'a3', 'Researcher', 2, 200),
    makeProp('P-003', 'a2', 'Critic', 1, 150),
    makeProp('P-002', 'a1', 'Architect', 1, 140), // own proposal -> excluded
    makeProp('P-001', 'a2', 'Critic', 1, 130), // already agreed in R1 -> excluded
    makeProp('P-008', 'a2', 'Critic', 1, 120, 'accepted'), // closed -> excluded
    makeObj('O-005', 'low', 1, 105),
    makeObj('O-004', 'medium', 1, 104),
    makeObj('O-003', 'high', 2, 103),
    makeObj('O-002', 'high', 1, 102),
    makeObj('O-001', 'critical', 1, 101),
  ];

  const awaiting = getAwaitingResponseItems('a1', ledger, [], [], [r1OwnTurn]);
  assert.deepEqual(
    awaiting.map((i) => i.id),
    ['O-001', 'O-002', 'O-003', 'O-004', 'O-005', 'P-003', 'P-004', 'P-005', 'P-006', 'P-007']
  );

  const built = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger,
    latestSummary: '',
    previousRoundOutputs: [],
    agentHistoryOutputs: [r1OwnTurn],
    currentRoundOutputs: [],
    roundNumber: 3,
    maxRounds: 5,
    contextWindow: 16_000,
  });
  assert.equal(built.ok, true);
  if (built.ok) {
    const usr = built.messages[1].content;
    const blockMatch = usr.match(/Items Awaiting Your Response[\s\S]*?<\/untrusted_data[^>]*>/);
    assert.ok(blockMatch);
    const block = blockMatch[0];
    assert.ok(block.includes('For each listed proposal, state agree, object, or propose a revision.'));
    assert.ok(block.includes('- P-003 (by Critic): Proposal P-003 checklist'));
    assert.ok(block.includes('- P-004 (by Researcher): Proposal P-004 checklist'));
    assert.ok(block.includes('- P-005 (by Critic): Proposal P-005 checklist'));
    assert.equal(block.includes('P-001 (by'), false);
    assert.equal(block.includes('P-002 (by'), false);
    assert.equal(block.includes('P-006 (by'), false);
    assert.equal(block.includes('P-007 (by'), false);
    assert.ok(block.includes('and 2 more open proposals (see ledger)'));
    const itemLines = block.match(/^- (O-\d+|P-\d+)/gm) ?? [];
    assert.equal(itemLines.length, 8);
  }

  // Both objections and proposals omitted -> "and N more open items (see ledger)"
  const manyObjAndProp: LedgerItemRecord[] = [
    ...Array.from({ length: 9 }, (_, i) => makeObj(`O-10${i}`, 'high', 1, 100 + i)),
    makeProp('P-101', 'a2', 'Critic', 1, 200),
    makeProp('P-102', 'a2', 'Critic', 2, 201),
  ];
  const mixed = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: manyObjAndProp,
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 2,
    maxRounds: 5,
    contextWindow: 16_000,
  });
  assert.equal(mixed.ok, true);
  if (mixed.ok) {
    assert.ok(mixed.messages[1].content.includes('and 3 more open items (see ledger)'));
  }

  // Proposals contribute to computeMinimumHandoffTokens
  const propOnlyLedger = [
    makeProp('P-001', 'a2', 'Critic', 1, 100),
    makeProp('P-002', 'a3', 'Researcher', 1, 101),
  ];
  const minR1 = computeMinimumHandoffTokens({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: propOnlyLedger,
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 1,
    maxRounds: 5,
  });
  const minR2Unanswered = computeMinimumHandoffTokens({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: propOnlyLedger,
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 2,
    maxRounds: 5,
  });
  assert.ok(
    minR2Unanswered > minR1,
    `Expected Round 2 minimum handoff tokens with unanswered proposals (${minR2Unanswered}) > Round 1 (${minR1})`
  );
});

test('no-restate/duplicate protocol constants are appended without changing existing protocol text', () => {
  assert.equal(
    AGENT_COLLAB_PROTOCOL.includes('Avoiding Restated Proposals'),
    false,
    'Existing AGENT_COLLAB_PROTOCOL text must remain unchanged'
  );
  assert.equal(
    AGENT_CROSS_REVIEW_PROTOCOL.includes('call out a duplicate'),
    false,
    'Existing AGENT_CROSS_REVIEW_PROTOCOL text must remain unchanged'
  );
  assert.ok(AGENT_NO_RESTATE_OR_DUPLICATE_PROTOCOL.includes('Do NOT restate an item already in the ledger'));
  assert.ok(AGENT_NO_RESTATE_OR_DUPLICATE_PROTOCOL.includes('add an entry in "agreements" referencing its ID'));
  assert.ok(AGENT_NO_RESTATE_OR_DUPLICATE_PROTOCOL.includes('use "proposals" only for ideas not yet in the ledger'));
  assert.ok(AGENT_NO_RESTATE_OR_DUPLICATE_PROTOCOL.includes('do NOT file a new concern in "objections"'));
  assert.ok(AGENT_NO_RESTATE_OR_DUPLICATE_PROTOCOL.includes('reference the duplicate objection ID in "position_changes"'));
  assert.ok(AGENT_CROSS_REVIEW_NO_RESTATE_OR_DUPLICATE_ONE_LINER.includes('Do NOT restate an existing ledger item'));
  assert.ok(AGENT_CROSS_REVIEW_NO_RESTATE_OR_DUPLICATE_ONE_LINER.includes('"position_changes"'));

  const initial = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: [],
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 1,
    maxRounds: 5,
    contextWindow: 16_000,
    phase: 'agent_turn',
  });
  assert.equal(initial.ok, true);
  if (initial.ok) {
    assert.ok(initial.messages[0].content.includes(AGENT_COLLAB_PROTOCOL));
    assert.ok(initial.messages[0].content.includes(AGENT_NO_RESTATE_OR_DUPLICATE_PROTOCOL));
    assert.equal(
      initial.messages[0].content.includes(AGENT_CROSS_REVIEW_NO_RESTATE_OR_DUPLICATE_ONE_LINER),
      false
    );
  }

  const cross = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: [],
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 2,
    maxRounds: 5,
    contextWindow: 16_000,
    phase: 'cross_review',
  });
  assert.equal(cross.ok, true);
  if (cross.ok) {
    assert.ok(cross.messages[0].content.includes(AGENT_NO_RESTATE_OR_DUPLICATE_PROTOCOL));
    assert.equal(
      cross.messages[0].content.includes(AGENT_CROSS_REVIEW_NO_RESTATE_OR_DUPLICATE_ONE_LINER),
      false,
      'Consolidated cross-review prompt must not repeat the no-restate one-liner'
    );
  }
});

test('Items You Raised lists only agent own open objections and proposals, respects cap and order, omits when empty, and counts in handoff tokens', () => {
  assert.equal(MAX_OWN_RAISED_ITEMS, 8);

  const makeItem = (
    id: string,
    type: 'objection' | 'proposal' | 'open_issue' | 'decision',
    authorAgent: string,
    status: LedgerItemRecord['status'],
    round: number,
    createdAt: number,
    severity: LedgerItemRecord['severity'] = type === 'objection' ? 'medium' : null
  ): LedgerItemRecord => ({
    id,
    project_id: 'p1',
    type,
    text: `Item ${id} (${type}, ${status})`,
    author_agent: authorAgent,
    author_name: authorAgent === 'a1' ? 'Architect' : 'Critic',
    round,
    severity,
    status,
    created_at: createdAt,
    updated_round: round,
  });

  // 1) Does not appear when agent has no own open objections/proposals
  const emptyForAgentLedger: LedgerItemRecord[] = [
    makeItem('O-001', 'objection', 'a2', 'open', 1, 100, 'high'), // other agent
    makeItem('P-001', 'proposal', 'a2', 'open', 1, 101), // other agent
    makeItem('O-002', 'objection', 'a1', 'resolved', 1, 102, 'high'), // own but resolved
    makeItem('P-002', 'proposal', 'a1', 'accepted', 1, 103), // own but accepted
    makeItem('I-001', 'open_issue', 'a1', 'open', 1, 104, 'medium'), // open_issue excluded
    makeItem('D-001', 'decision', 'a1', 'active', 1, 105), // decision excluded
  ];

  assert.deepEqual(getOwnOpenRaisedItems('a1', emptyForAgentLedger), []);
  const noOwnBuilt = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: emptyForAgentLedger,
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 2,
    maxRounds: 5,
    contextWindow: 16_000,
  });
  assert.equal(noOwnBuilt.ok, true);
  if (noOwnBuilt.ok) {
    assert.equal(noOwnBuilt.messages[1].content.includes('Items You Raised'), false);
    assert.equal(
      noOwnBuilt.messages[1].content.includes("never use another item's ID for your own item"),
      false
    );
  }

  // 2) Respects order (own open objections by severity then oldest, then own open proposals oldest first) and cap of 8
  const mixedLedger: LedgerItemRecord[] = [
    ...emptyForAgentLedger,
    makeItem('P-015', 'proposal', 'a1', 'open', 3, 500),
    makeItem('P-014', 'proposal', 'a1', 'open', 2, 400),
    makeItem('P-013', 'proposal', 'a1', 'open', 1, 300),
    makeItem('P-012', 'proposal', 'a1', 'open', 1, 200),
    makeItem('P-011', 'proposal', 'a1', 'open', 1, 150),
    makeItem('O-015', 'objection', 'a1', 'open', 2, 260, 'low'),
    makeItem('O-014', 'objection', 'a1', 'open', 1, 240, 'medium'),
    makeItem('O-013', 'objection', 'a1', 'open', 2, 220, 'high'),
    makeItem('O-012', 'objection', 'a1', 'open', 1, 210, 'high'),
    makeItem('O-011', 'objection', 'a1', 'open', 1, 205, 'critical'),
  ];

  const ordered = getOwnOpenRaisedItems('a1', mixedLedger);
  assert.deepEqual(
    ordered.map((i) => i.id),
    ['O-011', 'O-012', 'O-013', 'O-014', 'O-015', 'P-011', 'P-012', 'P-013', 'P-014', 'P-015']
  );

  // Appears in Round 1 as well as Round 2+ and survives trimming
  const r1Own = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: mixedLedger,
    latestSummary: 'Long summary detail '.repeat(60),
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 1,
    maxRounds: 5,
    contextWindow: 16_000,
  });
  assert.equal(r1Own.ok, true);
  if (r1Own.ok) {
    const usr = r1Own.messages[1].content;
    const match = usr.match(/Items You Raised[\s\S]*?<\/untrusted_data[^>]*>/);
    assert.ok(match, 'Items You Raised block must appear in Round 1 when agent has own open items');
    const block = match[0];
    assert.ok(
      block.includes("Refer to items only by the exact IDs shown; never use another item's ID for your own item.")
    );
    const listedIds = [...block.matchAll(/^- ([OP]-\d+):/gm)].map((m) => m[1]);
    assert.deepEqual(listedIds, [
      'O-011',
      'O-012',
      'O-013',
      'O-014',
      'O-015',
      'P-011',
      'P-012',
      'P-013',
    ]);
    assert.ok(block.includes('and 2 more open items you raised (see ledger)'));
    // Must not include other agents' items, closed items, or omitted items beyond 8
    assert.equal(block.includes('O-001:'), false);
    assert.equal(block.includes('P-001:'), false);
    assert.equal(block.includes('O-002:'), false);
    assert.equal(block.includes('P-002:'), false);
    assert.equal(block.includes('P-014:'), false);
    assert.equal(block.includes('P-015:'), false);
  }

  // 3) Counted in computeMinimumHandoffTokens and preserved under tight trim budget
  const minWithoutOwn = computeMinimumHandoffTokens({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: [],
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 1,
    maxRounds: 5,
  });
  const minWithOwn = computeMinimumHandoffTokens({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: mixedLedger,
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 1,
    maxRounds: 5,
  });
  assert.ok(
    minWithOwn > minWithoutOwn,
    `Expected minimum handoff tokens with Items You Raised (${minWithOwn}) > empty (${minWithoutOwn})`
  );

  const tightOwn = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: mixedLedger,
    latestSummary: 'Long summary detail '.repeat(80),
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 1,
    maxRounds: 5,
    contextWindow: Math.ceil((minWithOwn + 40) / 0.8),
    handoff: { previousModelName: 'Old Model', step: 'agent_turn' },
  });
  assert.equal(tightOwn.ok, true);
  if (tightOwn.ok) {
    assert.equal(tightOwn.trim.trimmedSummary, true);
    assert.ok(tightOwn.messages[1].content.includes('Items You Raised'));
    assert.ok(tightOwn.messages[1].content.includes('- O-011:'));
  }
});

test('LEDGER_UPDATE_SCHEMA_HINT and ORCHESTRATOR_LEDGER_PROTOCOL document provisional_id', () => {
  assert.ok(LEDGER_UPDATE_SCHEMA_HINT.includes('"provisional_id"'));
  assert.ok(ORCHESTRATOR_LEDGER_PROTOCOL.includes('"provisional_id"'));
  assert.ok(ORCHESTRATOR_LEDGER_PROTOCOL.includes('NEW-P1'));
});

test('factual objection protocol and source policy align on illustrative estimates vs cited figures', () => {
  assert.ok(AGENT_FACTUAL_OBJECTION_PROTOCOL.includes('illustrative estimate'));
  assert.ok(AGENT_FACTUAL_OBJECTION_PROTOCOL.includes('never invent cited stats'));
  assert.ok(AGENT_SOURCE_POLICY.includes('illustrative planning estimates'));
  assert.ok(AGENT_SOURCE_POLICY.includes('cited figures, uncertainty margins'));
});

test('buildLastRoundReceiptLines reports status changes, ignored non-author notes, and duplicate matches (Round 2+ only)', () => {
  const tagsMap = new Map<string, TagRecord>([
    [
      'arch',
      {
        id: 'arch',
        name: 'Architect',
        category: 'Technical',
        mission: 'Design cleanly.',
        focus_areas: ['boundaries'],
        challenges: ['over-engineering'],
        out_of_scope: ['visual styling'],
        output_format: 'Structured JSON.',
        is_seeded: true,
        updated_at: 1,
      },
    ],
  ]);

  const ledger: LedgerItemRecord[] = [
    {
      id: 'P-001',
      project_id: 'p1',
      type: 'proposal',
      text: 'Cache API responses for ten minutes',
      author_agent: 'a1',
      author_name: 'Architect',
      round: 1,
      severity: null,
      status: 'accepted',
      created_at: 1,
      updated_round: 1,
    },
    {
      id: 'O-001',
      project_id: 'p1',
      type: 'objection',
      text: 'Retries can storm the downstream service',
      author_agent: 'a1',
      author_name: 'Architect',
      round: 1,
      severity: 'high',
      status: 'resolved',
      created_at: 2,
      updated_round: 1,
    },
    {
      id: 'O-002',
      project_id: 'p1',
      type: 'objection',
      text: 'Need explicit export file limit',
      author_agent: 'a2',
      author_name: 'Critic',
      round: 1,
      severity: 'medium',
      status: 'open',
      created_at: 3,
      updated_round: 1,
    },
    {
      id: 'P-002',
      project_id: 'p1',
      type: 'proposal',
      text: 'Add automated daily database backups with retention checks',
      author_agent: 'a2',
      author_name: 'Critic',
      round: 1,
      severity: null,
      status: 'open',
      created_at: 4,
      updated_round: 1,
    },
  ];

  const prevOutputs: RoundAgentOutputRecord[] = [
    {
      agent_id: 'a1',
      agent_name: 'Architect',
      primary_tag: 'arch',
      model_used: 'm1',
      position: 0,
      status: 'valid',
      output: {
        agreements: [],
        objections: [],
        proposals: [
          {
            text: 'Add automated daily database backups with retention checks',
            rationale: 'Prevent data loss',
            revises: null,
          },
        ],
        position_changes: [{ ref: 'O-002', change: 'withdrawn', note: 'Handled' }],
      },
      validation_error: null,
      raw_response: '{}',
      tokens_in: 10,
      tokens_out: 10,
      latency_ms: 10,
      created_at: 5,
    },
  ];

  assert.deepEqual(
    buildLastRoundReceiptLines({
      agentId: 'a1',
      agentName: 'Architect',
      roundNumber: 1,
      ledger,
      previousRoundOutputs: prevOutputs,
    }),
    []
  );

  const lines = buildLastRoundReceiptLines({
    agentId: 'a1',
    agentName: 'Architect',
    roundNumber: 2,
    ledger,
    previousRoundOutputs: prevOutputs,
  });
  assert.ok(lines.length <= MAX_LAST_ROUND_RECEIPT_LINES);
  assert.ok(lines.some((l) => l.includes('P-001') && l.includes('accepted')));
  assert.ok(lines.some((l) => l.includes('O-001') && l.includes('resolved')));
  assert.ok(lines.some((l) => l.includes('O-002') && l.includes('ignored') && l.includes('author')));
  assert.ok(lines.some((l) => l.includes('P-002') && l.includes('duplicate')));

  const ctx = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger,
    latestSummary: '',
    previousRoundOutputs: prevOutputs,
    currentRoundOutputs: [],
    roundNumber: 2,
    maxRounds: 5,
    contextWindow: 16_000,
    phase: 'agent_turn',
  });
  assert.equal(ctx.ok, true);
  if (ctx.ok) {
    assert.ok(ctx.messages[1].content.includes('Last Round Update on Your Items'));
    assert.ok(ctx.messages[1].content.includes('O-002'));
  }
});




