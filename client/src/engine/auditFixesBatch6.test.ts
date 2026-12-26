import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { collabRunSettingKey, db } from '@/db';
import type {
  AgentRecord,
  CollabRunRecord,
  FinalOutputRecord,
  LedgerItemRecord,
  ModelRecord,
  ProjectRecord,
  RequirementRecord,
  RoundAgentOutputRecord,
  RoundRecord,
} from '@/db/types';
import type { CallModelResult } from '@/providers/types';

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
        source: url.endsWith('.md?raw') ? 'export default "Test prompt";' : '',
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { applyLedgerOperations, formatLedgerForContext } = await import('./ledger');
const {
  buildFinalOutputPartContext,
  buildUnresolvedLedgerList,
  formatDeterministicUnresolvedList,
} = await import('./finalOutputLogic');
const { generateSingleFinalOutputPart, sanitizeDeliverableLedgerIds } = await import(
  './finalOutputPipeline'
);
const { generateFinalOutput } = await import('./finalOutput');
const { runClaimsAudit } = await import('./claimsAudit');
const { computeProjectTokenTotals, formatProjectTokensLine, getProjectTokenTotals } = await import(
  './projectTokens'
);
const { ENGINE_RULES_VERSION } = await import('./depth');
const { RollingSummaryTab } = await import('@/pages/collaboration/RollingSummaryTab');
const { formatRoundProgressLine } = await import('./progress');
const { getRoundCoverageCheckLine } = await import('./focusedPass');

async function resetDb() {
  await Promise.all([
    db.projects.clear(),
    db.requirements.clear(),
    db.agents.clear(),
    db.models.clear(),
    db.rounds.clear(),
    db.ledger_items.clear(),
    db.messages.clear(),
    db.model_swaps.clear(),
    db.final_outputs.clear(),
    db.settings.clear(),
  ]);
}

function makeAgent(id: string, name: string, kind: 'orchestrator' | 'agent' = 'agent'): AgentRecord {
  return {
    id,
    project_id: 'proj-b6',
    kind,
    name,
    primary_tag: null,
    secondary_tags: [],
    model_id: 'model-b6',
    position: kind === 'orchestrator' ? 0 : 1,
    created_at: 1,
    updated_at: 1,
  };
}

function makeModel(id = 'model-b6'): ModelRecord {
  return {
    id,
    display_name: 'Mock Model B6',
    provider_type: 'openai_compatible',
    base_url: 'https://mock.local',
    model_id: 'mock-v1',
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
  };
}

function makeRunState(overrides: Partial<CollabRunRecord> = {}): CollabRunRecord {
  return {
    project_id: 'proj-b6',
    status: 'ended',
    depth: 'standard',
    min_rounds: 3,
    max_rounds: 5,
    engine_rules_version: ENGINE_RULES_VERSION,
    current_round: 3,
    current_agent_id: null,
    current_agent_name: null,
    end_reason: 'early_exit',
    end_explanation: 'Done.',
    deadlocked_objection_ids: [],
    skipped_agents: [],
    tokens_in: 1000,
    tokens_out: 400,
    tokens_thinking: 100,
    test_mode: false,
    test_scenario: null,
    approved_requirements_id: 'req-b6',
    approved_requirements_version: 1,
    paused_error: null,
    pause_requested: false,
    started_at: 1,
    ended_at: 2,
    updated_at: 2,
    ...overrides,
  };
}

function makeReq(overrides: Partial<RequirementRecord> = {}): RequirementRecord {
  return {
    id: 'req-b6',
    project_id: 'proj-b6',
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: 'Batch 6 Test',
        objective: 'Build a verified brief',
        problem: 'Unchecked prose and ledger bugs',
        intended_outcome: 'Clean final output',
      },
      final_output: {
        deliverable: 'Executive brief',
        structure: 'Summary and recommendations',
        format: 'Markdown',
        confirmed: false,
      },
      functional_requirements: ['Provide clear executive guidance'],
      non_functional_requirements: [],
      constraints: ['No fabricated statistics'],
      assumptions: ['Assumption awaiting owner review'],
      open_questions: [],
      important_decisions: [],
    },
    created_at: 1,
    updated_at: 1,
    approved_at: 1,
    ...overrides,
  };
}

function makeObjection(id: string, authorAgent: string, text: string, targetId?: string | null): LedgerItemRecord {
  return {
    id,
    project_id: 'proj-b6',
    type: 'objection',
    text,
    author_agent: authorAgent,
    author_name: authorAgent,
    round: 1,
    severity: 'high',
    status: 'open',
    target_id: targetId ?? null,
    created_at: 1,
    updated_round: 1,
    history: [],
  };
}

function makeProposal(
  id: string,
  text: string,
  status: LedgerItemRecord['status'] = 'open',
  requiresUserApproval = false
): LedgerItemRecord {
  return {
    id,
    project_id: 'proj-b6',
    type: 'proposal',
    text,
    author_agent: 'agent-a',
    author_name: 'Agent A',
    round: 1,
    severity: null,
    status,
    requires_user_approval: requiresUserApproval || undefined,
    created_at: 1,
    updated_round: 1,
    history: [],
  };
}

function makeValidTurn(
  agentId: string,
  output: NonNullable<RoundAgentOutputRecord['output']>
): RoundAgentOutputRecord {
  return {
    agent_id: agentId,
    agent_name: agentId,
    primary_tag: null,
    position: 1,
    model_used: 'Mock Model B6',
    tokens_in: 10,
    tokens_out: 10,
    latency_ms: 1,
    status: 'valid',
    validation_error: null,
    raw_response: '{}',
    output,
    created_at: 1,
  };
}

// 1. Orchestrator 'resolved' citing a requires_user_approval proposal is rejected; normal proposal resolves
test('1. Orchestrator resolved citing requires_user_approval proposal (accepted/revised/batch) is rejected; normal proposal resolves', () => {
  const agents = new Map<string, AgentRecord>([
    ['agent-a', makeAgent('agent-a', 'Agent A')],
    ['agent-b', makeAgent('agent-b', 'Agent B')],
  ]);

  // Case A: cited proposal has requires_user_approval and status 'accepted'
  const resAccepted = applyLedgerOperations(
    'proj-b6',
    2,
    [
      makeObjection('O-001', 'agent-b', 'Timeline conflicts with scope'),
      makeProposal('P-001', 'REQUIREMENT CHANGE: Shift deadline by 2 weeks', 'accepted', true),
    ],
    [{ op: 'update', id: 'O-001', status: 'resolved', text: null, note: 'Resolved via P-001' }],
    agents,
    [],
    100
  );
  const o1Accepted = resAccepted.nextLedger.find((i) => i.id === 'O-001')!;
  assert.equal(o1Accepted.status, 'open');
  assert.ok(
    (o1Accepted.history ?? []).some((h) =>
      h.note.includes('Not resolved: depends on pending user decision P-001')
    )
  );

  // Case B: cited proposal has requires_user_approval and status 'revised'
  const resRevised = applyLedgerOperations(
    'proj-b6',
    2,
    [
      makeObjection('O-001', 'agent-b', 'Timeline conflicts with scope'),
      makeProposal('P-002', 'REQUIREMENT CHANGE: Drop feature X', 'revised', true),
    ],
    [{ op: 'update', id: 'O-001', status: 'resolved', text: null, note: 'Covered by P-002' }],
    agents,
    [],
    100
  );
  const o1Revised = resRevised.nextLedger.find((i) => i.id === 'O-001')!;
  assert.equal(o1Revised.status, 'open');
  assert.ok(
    (o1Revised.history ?? []).some((h) =>
      h.note.includes('Not resolved: depends on pending user decision P-002')
    )
  );

  // Case C: proposal transitioned to 'revised' in same batch with requires_user_approval
  const resBatch = applyLedgerOperations(
    'proj-b6',
    2,
    [
      makeObjection('O-001', 'agent-b', 'Timeline conflicts with scope', 'P-003'),
      makeProposal('P-003', 'REQUIREMENT CHANGE: Reduce test scope', 'open', true),
    ],
    [
      { op: 'update', id: 'P-003', status: 'revised', text: 'REQUIREMENT CHANGE: Reduce test scope further', note: 'Revised scope' },
      { op: 'update', id: 'O-001', status: 'resolved', text: null, note: 'Resolved by revised P-003' },
    ],
    agents,
    [],
    100
  );
  const o1Batch = resBatch.nextLedger.find((i) => i.id === 'O-001')!;
  assert.equal(o1Batch.status, 'open');
  assert.ok(
    (o1Batch.history ?? []).some((h) =>
      h.note.includes('Not resolved: depends on pending user decision P-003')
    )
  );

  // Case D: normal accepted proposal still resolves objection
  const resNormal = applyLedgerOperations(
    'proj-b6',
    2,
    [
      makeObjection('O-001', 'agent-b', 'Add validation check'),
      makeProposal('P-004', 'Add input validation check', 'accepted', false),
    ],
    [{ op: 'update', id: 'O-001', status: 'resolved', text: null, note: 'Resolved via P-004' }],
    agents,
    [],
    100
  );
  const o1Normal = resNormal.nextLedger.find((i) => i.id === 'O-001')!;
  assert.equal(o1Normal.status, 'resolved');
  assert.equal(o1Normal.resolution_pending_decision, undefined);
});

// 2. Author withdraws/revises objection while open requires_user_approval proposal references it
test('2. Author closure linked to open requires_user_approval proposal sets resolution_pending_decision, history note, context tag, and caveats entry', () => {
  const agents = new Map<string, AgentRecord>([
    ['agent-a', makeAgent('agent-a', 'Agent A')],
    ['agent-b', makeAgent('agent-b', 'Agent B')],
  ]);

  // 2a. Proposal text references O-001
  const viaText = applyLedgerOperations(
    'proj-b6',
    2,
    [
      makeObjection('O-001', 'agent-b', 'Original concern about scope'),
      makeProposal('P-004', 'REQUIREMENT CHANGE: Address O-001 by widening budget', 'open', true),
    ],
    [{ op: 'update', id: 'O-001', status: 'withdrawn', text: null, note: 'Withdrawing objection' }],
    agents,
    [
      makeValidTurn('agent-b', {
        agreements: [],
        objections: [],
        proposals: [],
        position_changes: [{ ref: 'O-001', change: 'withdrawn', note: 'Withdrawn pending approval' }],
      }),
    ],
    200
  );
  const o1Text = viaText.nextLedger.find((i) => i.id === 'O-001')!;
  assert.equal(o1Text.status, 'withdrawn');
  assert.deepEqual(o1Text.resolution_pending_decision, ['P-004']);
  assert.ok(
    (o1Text.history ?? []).some((h) => h.note === 'Closed on the basis of pending user decision P-004')
  );
  const ctxText = formatLedgerForContext(viaText.nextLedger);
  assert.ok(ctxText.includes('[closed pending decision P-004]'));
  const unresolvedList = formatDeterministicUnresolvedList(buildUnresolvedLedgerList(viaText.nextLedger));
  assert.ok(unresolvedList.includes('Closed pending your decision on P-004'));

  // 2b. Proposal agent rationale references O-002
  const viaRationale = applyLedgerOperations(
    'proj-b6',
    2,
    [
      makeObjection('O-002', 'agent-b', 'Concern about latency target'),
      makeProposal('P-005', 'REQUIREMENT CHANGE: Relax latency SLA to 500ms', 'open', true),
    ],
    [{ op: 'update', id: 'O-002', status: 'resolved', text: null, note: 'Author revised position' }],
    agents,
    [
      makeValidTurn('agent-a', {
        agreements: [],
        objections: [],
        proposals: [
          {
            text: 'REQUIREMENT CHANGE: Relax latency SLA to 500ms',
            rationale: 'Directly resolves O-002 if owner approves',
            revises: null,
          },
        ],
        position_changes: [],
      }),
      makeValidTurn('agent-b', {
        agreements: [],
        objections: [],
        proposals: [],
        position_changes: [{ ref: 'O-002', change: 'revised', note: 'Revised based on P-005' }],
      }),
    ],
    200
  );
  const o2 = viaRationale.nextLedger.find((i) => i.id === 'O-002')!;
  assert.equal(o2.status, 'resolved');
  assert.deepEqual(o2.resolution_pending_decision, ['P-005']);
  assert.ok(
    (o2.history ?? []).some((h) => h.note === 'Closed on the basis of pending user decision P-005')
  );

  // 2c. Without such a proposal -> no annotation
  const clean = applyLedgerOperations(
    'proj-b6',
    2,
    [
      makeObjection('O-003', 'agent-b', 'Minor wording objection'),
      makeProposal('P-006', 'Clarify wording in intro', 'accepted', false),
    ],
    [{ op: 'update', id: 'O-003', status: 'withdrawn', text: null, note: 'Withdrawn cleanly' }],
    agents,
    [
      makeValidTurn('agent-b', {
        agreements: [],
        objections: [],
        proposals: [],
        position_changes: [{ ref: 'O-003', change: 'withdrawn', note: 'No longer needed' }],
      }),
    ],
    200
  );
  const o3 = clean.nextLedger.find((i) => i.id === 'O-003')!;
  assert.equal(o3.status, 'withdrawn');
  assert.equal(o3.resolution_pending_decision, undefined);
  assert.ok(!(o3.history ?? []).some((h) => h.note.includes('pending user decision')));
  assert.ok(!formatLedgerForContext(clean.nextLedger).includes('[closed pending decision'));
});

// 3. Sanitizer on real sentences
test('3. sanitizeDeliverableLedgerIds removes parenthesized/bracketed ledger ID groups and tidies spacing', () => {
  const s1 = sanitizeDeliverableLedgerIds(
    'Per established open-source defense pillars (P-001), the Information Fusion Centre ... acts as a central hub'
  );
  assert.equal(
    s1.text,
    'Per established open-source defense pillars, the Information Fusion Centre ... acts as a central hub'
  );
  assert.deepEqual(s1.sanitizedIds, ['P-001']);
  assert.deepEqual(s1.remainingIds, []);

  const s2 = sanitizeDeliverableLedgerIds(
    'moving beyond static hull counts (O-003) to evaluate'
  );
  assert.equal(s2.text, 'moving beyond static hull counts to evaluate');
  assert.deepEqual(s2.sanitizedIds, ['O-003']);
  assert.deepEqual(s2.remainingIds, []);

  const s3 = sanitizeDeliverableLedgerIds(
    'Align metrics (P-001, P-003) with risk notes [O-003] , clearly .'
  );
  assert.equal(s3.text, 'Align metrics with risk notes, clearly.');
  assert.deepEqual(s3.sanitizedIds, ['P-001', 'P-003', 'O-003']);
  assert.deepEqual(s3.remainingIds, []);
});

// 4. Deliverable with "as agreed in P-001" triggers one retry and records remaining_ids without failing
test('4. Standalone ledger IDs in deliverable trigger one retry and record remaining_ids without failing output', async () => {
  let calls = 0;
  const invokeModel = async (): Promise<CallModelResult> => {
    calls += 1;
    return {
      text: 'The plan follows the revised approach as agreed in P-001 and includes (O-003).',
      usage: { inputTokens: 100, outputTokens: 50, thinkingTokens: 10, totalTokens: 160 },
      modelId: 'model-b6',
      modelDisplayName: 'Mock Model B6',
      latencyMs: 5,
      error: null,
    };
  };

  const res = await generateSingleFinalOutputPart({
    projectName: 'Batch 6 Test',
    orchestrator: makeAgent('orch', 'Orchestrator', 'orchestrator'),
    orchestratorModel: makeModel(),
    orchestratorPrompt: 'Test prompt',
    approvedReq: makeReq(),
    ledger: [makeProposal('P-001', 'Use modular design', 'accepted')],
    rounds: [],
    runState: makeRunState(),
    testMode: false,
    part: 'architecture',
    mode: 'document',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel,
      },
    },
  });

  assert.equal(res.ok, true);
  assert.equal(calls, 2);
  if (res.ok) {
    assert.ok(!res.text.includes('(O-003)'));
    assert.ok(res.text.includes('as agreed in P-001'));
    assert.deepEqual(res.sanitizedIds, ['O-003']);
    assert.deepEqual(res.remainingIds, ['P-001']);
    assert.equal(res.tokensIn, 200);
    assert.equal(res.tokensOut, 100);
    assert.equal(res.tokensThinking, 20);
  }
});

// 5. Non-deliverable parts are NOT sanitized
test('5. Parts other than the deliverable are not sanitized for ledger IDs', async () => {
  let calls = 0;
  const invokeModel = async (): Promise<CallModelResult> => {
    calls += 1;
    return {
      text: 'Open objection O-001 (P-001) remains unresolved and needs review.',
      usage: { inputTokens: 50, outputTokens: 25, totalTokens: 75 },
      modelId: 'model-b6',
      modelDisplayName: 'Mock Model B6',
      latencyMs: 5,
      error: null,
    };
  };

  const res = await generateSingleFinalOutputPart({
    projectName: 'Batch 6 Test',
    orchestrator: makeAgent('orch', 'Orchestrator', 'orchestrator'),
    orchestratorModel: makeModel(),
    orchestratorPrompt: 'Test prompt',
    approvedReq: makeReq(),
    ledger: [makeObjection('O-001', 'agent-a', 'Scope concern', 'P-001')],
    rounds: [],
    runState: makeRunState(),
    testMode: false,
    part: 'unresolved_tradeoffs',
    mode: 'document',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel,
      },
    },
  });

  assert.equal(res.ok, true);
  assert.equal(calls, 1);
  if (res.ok) {
    assert.ok(res.text.includes('(P-001)'));
    assert.equal(res.sanitizedIds, undefined);
    assert.equal(res.remainingIds, undefined);
  }
});

// 6. Writer prompt contains ledger-ID ban in both modes; software_build Part 1 has unconfirmed notice rule
test('6. Deliverable writer prompt bans internal ledger IDs in both modes and includes unconfirmed notice rule in software_build', () => {
  const baseInput = {
    part: 'architecture' as const,
    orchestrator: makeAgent('orch', 'Orchestrator', 'orchestrator'),
    orchestratorPrompt: 'Test prompt',
    projectName: 'Batch 6 Test',
    approvedReq: makeReq(),
    ledger: [makeProposal('P-001', 'Use modular design', 'accepted')],
    rounds: [],
    runState: makeRunState(),
    contextWindow: 32_000,
  };

  const docCtx = buildFinalOutputPartContext({ ...baseInput, mode: 'document' });
  const swCtx = buildFinalOutputPartContext({ ...baseInput, mode: 'software_build' });
  assert.equal(docCtx.ok, true);
  assert.equal(swCtx.ok, true);
  if (docCtx.ok && swCtx.ok) {
    const docSys = docCtx.messages[0].content;
    const swSys = swCtx.messages[0].content;
    const ban =
      'Do not write internal ledger ids (D-###, P-###, O-###, I-###) anywhere in the deliverable text. Describe the decision in plain words instead.';
    assert.ok(docSys.includes(ban));
    assert.ok(swSys.includes(ban));
    assert.ok(!docSys.includes('citing ledger D-### IDs only where helpful'));
    assert.ok(!swSys.includes('citing ledger D-### IDs)'));
    assert.ok(docSys.includes('Unconfirmed requirements notice (REQUIRED at the very top of the Final deliverable)'));
    assert.ok(swSys.includes('Unconfirmed requirements notice (REQUIRED at the very top of the Final deliverable)'));
  }
});

// 7. RollingSummaryTab renders progress, coverage, and consistency lines
test('7. RollingSummaryTab renders progress, coverage check, and consistency note lines', () => {
  const focusedRound: RoundRecord = {
    id: 'proj-b6:r2',
    project_id: 'proj-b6',
    number: 2,
    summary: 'Coverage review wrapped up cleanly.',
    outcome: null,
    status: 'complete',
    step: 'complete',
    end_reason: null,
    max_rounds: 5,
    skipped_agents: [],
    next_agent_position: 0,
    kind: 'focused',
    lens: 'coverage',
    progress: {
      new_objections_by_severity: { low: 0, medium: 0, high: 0, critical: 0, null: 0 },
      new_proposals: 1,
      new_issues: 0,
      reraises: 0,
      duplicates_suppressed: 1,
      closed: {
        objections_resolved: 0,
        objections_withdrawn: 0,
        objections_accepted_risk: 0,
        proposals_accepted: 1,
        proposals_rejected: 0,
        proposals_withdrawn: 0,
      },
      revised_count: 0,
      open_after: { objections: 0, proposals: 1, issues: 0 },
      progress_score: 2,
    },
    consistency_note: 'Summary mentioned 2 closed items but ledger shows 1.',
    agent_outputs: [
      makeValidTurn('agent-a', {
        agreements: [],
        objections: [],
        proposals: [],
        position_changes: [],
        coverage_check: [
          { part_id: 'R1', status: 'covered', ledger_ids: ['P-001'] },
          { part_id: 'R2', status: 'partial', ledger_ids: ['P-001'] },
        ],
      }),
    ],
    started_at: 1,
    completed_at: 2,
  };

  const expectedProgress = formatRoundProgressLine(2, focusedRound.progress!, {
    kind: focusedRound.kind,
    lens: focusedRound.lens,
  });
  const expectedCoverage = getRoundCoverageCheckLine(focusedRound)!;

  const html = renderToStaticMarkup(
    React.createElement(RollingSummaryTab, {
      projectName: 'Batch 6 Test',
      rounds: [focusedRound],
      latestSummaryRound: focusedRound,
    })
  );

  assert.ok(html.includes(expectedProgress));
  assert.ok(html.includes(expectedCoverage));
  assert.ok(html.includes('Consistency note: Summary mentioned 2 closed items but ledger shows 1.'));
});

// 8. Final output & claims audit persist token usage; getProjectTokenTotals sums + marks partial; page line renders
test('8. Final output and claims audit persist tokens, getProjectTokenTotals aggregates and marks partial, and CollaborationPage renders the line', async () => {
  await resetDb();
  const project: ProjectRecord = {
    id: 'proj-b6',
    name: 'Batch 6 Test',
    created_at: 1,
    updated_at: 1,
  };
  await db.projects.put(project);
  await db.models.put(makeModel());
  await db.agents.put(makeAgent('orch', 'Orchestrator', 'orchestrator'));
  await db.requirements.put(makeReq());
  await db.ledger_items.put(makeProposal('P-001', 'Use modular brief structure', 'accepted'));
  await db.settings.put({
    key: collabRunSettingKey('proj-b6'),
    value: JSON.stringify(makeRunState({ tokens_in: 1000, tokens_out: 400, tokens_thinking: 100 })),
    updated_at: 2,
  });
  await db.messages.put({
    id: 'msg-chat-1',
    project_id: 'proj-b6',
    channel: 'orchestrator',
    author: 'orchestrator',
    content: 'Interview reply',
    round: null,
    model_used: 'Mock Model B6',
    tokens_in: 80,
    tokens_out: 40,
    created_at: 1,
    attachment_ids: [],
  });

  let callIdx = 0;
  const invokeModel = async (): Promise<CallModelResult> => {
    callIdx += 1;
    // Calls 1..3: final output parts; Call 4: claims audit valid JSON
    if (callIdx <= 3) {
      return {
        text: `Generated section ${callIdx} with clean prose.`,
        usage: { inputTokens: 100, outputTokens: 50, thinkingTokens: 10, totalTokens: 160 },
        modelId: 'model-b6',
        modelDisplayName: 'Mock Model B6',
        latencyMs: 5,
        error: null,
      };
    }
    return {
      text: JSON.stringify({
        summary: 'No major claims flagged.',
        items: [],
      }),
      usage: { inputTokens: 60, outputTokens: 30, thinkingTokens: 5, totalTokens: 95 },
      modelId: 'model-b6',
      modelDisplayName: 'Mock Model B6',
      latencyMs: 5,
      error: null,
    };
  };

  const out = await generateFinalOutput(
    'proj-b6',
    {},
    {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel,
      },
    },
    { mode: 'document' }
  );
  assert.equal(out.status, 'complete');
  assert.deepEqual(out.source.token_usage?.architecture, {
    tokens_in: 100,
    tokens_out: 50,
    tokens_thinking: 10,
  });
  assert.equal(out.claims_audit?.tokens_in, 60);
  assert.equal(out.claims_audit?.tokens_out, 30);
  assert.equal(out.claims_audit?.tokens_thinking, 5);

  const totals = await getProjectTokenTotals('proj-b6');
  assert.equal(totals.run, 1500);
  assert.equal(totals.finalOutput, 480);
  assert.equal(totals.claimsAudit, 95);
  assert.equal(totals.orchestratorChat, 120);
  assert.equal(totals.total, 2195);
  assert.equal(totals.partial, false);
  assert.equal(
    formatProjectTokensLine(totals),
    'Project tokens: 2,195 (run 1,500, final output 480, claims audit 95, chat 120)'
  );

  // Repair + fallback claims audit still records accumulated tokens
  let auditAttempt = 0;
  const fallbackAudit = await runClaimsAudit(
    'proj-b6',
    out.id,
    {},
    {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async () => {
          auditAttempt += 1;
          return {
            text: 'not-json',
            usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
            modelId: 'model-b6',
            modelDisplayName: 'Mock Model B6',
            latencyMs: 5,
            error: null,
          };
        },
      },
    }
  );
  assert.equal(auditAttempt, 2);
  assert.equal(fallbackAudit.status, 'fallback');
  assert.equal(fallbackAudit.tokens_in, 40);
  assert.equal(fallbackAudit.tokens_out, 20);

  // Legacy output missing token_usage marks total as partial
  const legacy: FinalOutputRecord = {
    ...out,
    id: 'out-legacy',
    version: 2,
    source: {
      ...out.source,
      token_usage: undefined,
    },
    claims_audit: undefined,
  };
  const partialTotals = computeProjectTokenTotals({
    runState: makeRunState({ tokens_in: 500, tokens_out: 100, tokens_thinking: 0 }),
    finalOutputs: [legacy],
  });
  assert.equal(partialTotals.partial, true);
  assert.equal(
    formatProjectTokensLine(partialTotals),
    'Project tokens: 600 (run 600, final output 0, claims audit 0) · partial'
  );

  // Verify CollaborationPage wires formatProjectTokensLine + getProjectTokenTotals
  const collabSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'client/src/pages/CollaborationPage.tsx'),
    'utf8'
  );
  assert.match(collabSrc, /getProjectTokenTotals\(projectId\)/);
  assert.match(collabSrc, /formatProjectTokensLine\(projectTokenTotals\)/);
});

// 9. ENGINE_RULES_VERSION is 16
test('9. ENGINE_RULES_VERSION is 16', () => {
  assert.equal(ENGINE_RULES_VERSION, 16);
});
