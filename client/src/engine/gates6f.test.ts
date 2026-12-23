import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AgentRecord,
  CollabRunRecord,
  FinalOutputRecord,
  LedgerItemRecord,
  RequirementRecord,
  RequirementsContent,
  RoundRecord,
  TagRecord,
} from '@/db/types';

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

const { DEPTH_PRESETS, ENGINE_RULES_VERSION, clampDepthLimits } = await import('./depth');
const {
  getNextUnsatisfiedRequiredLens,
  isLensGateExhausted,
  listRequirementParts,
} = await import('./focusedPass');
const {
  AGENT_SOURCE_POLICY,
  CLAIMS_AUDIT_PROTOCOL,
  FINAL_OUTPUT_SOURCE_POLICY,
} = await import('./prompts');
const {
  buildAgentTurnContext,
  buildFocusedPassContext,
} = await import('./context');
const { buildFinalOutputPartContext } = await import('./finalOutputLogic');
const {
  checkHedging,
  computeFinalOutputAutoChecks,
  formatAutoChecksLines,
  formatHedgingCheckLine,
} = await import('./deliverableChecks');
const { db, SETTING_KEYS, collabRunSettingKey } = await import('@/db');
const { listDiscussionMessages, listLedgerItems, listRounds, startCollaborationRun } =
  await import('./runner');
const { resetAllRunSnapshotsForTests } = await import('./runStore');
const { loadKeyStore, setModelKey } = await import('@/vault');
const { FinalOutputTab } = await import('@/pages/collaboration/FinalOutputTab');

const REQ_CONTENT: RequirementsContent = {
  project_overview: {
    project_name: 'Navy Brief',
    objective: 'Assess regional naval modernization.',
    problem: 'Need specific grounded analysis.',
    intended_outcome: 'Deliverable covering platforms and agreements.',
  },
  final_output: {
    deliverable: 'Research brief.',
    structure: 'Summary and sections.',
    format: 'Markdown',
    confirmed: true,
  },
  functional_requirements: ['Cover submarine fleets.', 'Cover regional basing agreements.'],
  non_functional_requirements: [],
  constraints: ['Target 1,500 words'],
  assumptions: [],
  open_questions: [],
  important_decisions: [],
};

const P001_TEXT =
  'Baseline brief assesses regional naval modernization, delivers specific grounded analysis covering platforms and agreements, research brief format, submarine fleets, regional basing agreements, and target 1,500 words.';

function makeCoverageCheck() {
  const parts = listRequirementParts(REQ_CONTENT);
  const evidenceByIdx = [
    'regional naval modernization',
    'platforms and agreements',
    'research brief',
    'submarine fleets',
    'regional basing agreements',
    'target 1,500 words',
  ];
  return parts.map((_p, idx) => ({
    part_id: `R${idx + 1}`,
    status: 'covered' as const,
    ledger_ids: ['P-001'],
    evidence: evidenceByIdx[idx] ?? 'Baseline brief',
  }));
}

interface ResponderReq {
  round: number;
  phase: 'agent_turn' | 'cross_review' | 'focused_turn' | 'orchestrator_update' | 'stall_ruling';
  agentId: string;
  lens: 'coverage' | 'premises' | 'assumptions' | 'edge_cases' | 'consistency' | null;
}

function parseOutgoingPrompt(
  system: string,
  user: string,
  orchestratorId: string
): ResponderReq {
  if (system.includes('# Orchestrator Stall-Ruling Protocol')) {
    const m = /Stall Ruling — Round (\d+) of \d+\./.exec(user);
    return { round: m ? Number(m[1]) : 0, phase: 'stall_ruling', agentId: orchestratorId, lens: null };
  }
  if (system.includes('# Orchestrator Ledger-Update Protocol')) {
    const m = /End of Round (\d+) of \d+\./.exec(user);
    return {
      round: m ? Number(m[1]) : 0,
      phase: 'orchestrator_update',
      agentId: orchestratorId,
      lens: null,
    };
  }
  const crMatch =
    /Round (\d+) of \d+ — Cross-Review Phase\. Your agent ID is "([^"]+)"/.exec(user);
  if (crMatch) {
    return { round: Number(crMatch[1]), phase: 'cross_review', agentId: crMatch[2], lens: null };
  }
  if (system.includes('# Focused Pass Protocol')) {
    const fm = /Focused Pass \(([^)]+)\) — Round (\d+) of \d+\. Your agent ID is "([^"]+)"/.exec(
      user
    );
    if (fm) {
      const label = fm[1].toLowerCase();
      const lens: ResponderReq['lens'] = label.includes('coverage')
        ? 'coverage'
        : label.includes('premise')
          ? 'premises'
          : label.includes('assumption')
            ? 'assumptions'
            : label.includes('edge')
              ? 'edge_cases'
              : label.includes('consist')
                ? 'consistency'
                : null;
      return { round: Number(fm[2]), phase: 'focused_turn', agentId: fm[3], lens };
    }
  }
  const fpMatch = /Round (\d+) of \d+\. Your agent ID is "([^"]+)"/.exec(user);
  if (fpMatch) {
    return { round: Number(fpMatch[1]), phase: 'agent_turn', agentId: fpMatch[2], lens: null };
  }
  throw new Error(`Unrecognized prompt in gates6f test:\nSYSTEM: ${system.slice(0, 120)}\nUSER: ${user.slice(0, 160)}`);
}

let runnerSeq = 0;

async function runWithResponder(
  options: {
    depth?: 'quick' | 'standard' | 'deep';
    minRounds?: number;
    maxRounds?: number;
    focusedPassesEnabled?: boolean;
    minRoundsMode?: 'soft' | 'strict';
    coverageGateEnabled?: boolean;
  },
  respond: (req: ResponderReq) => string
) {
  if (typeof (globalThis as { window?: unknown }).window === 'undefined') {
    Object.defineProperty(globalThis, 'window', {
      value: {
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
      },
      configurable: true,
    });
  }

  runnerSeq += 1;
  const projectId = `gates6f-test-${runnerSeq}`;
  resetAllRunSnapshotsForTests();

  await db.transaction(
    'rw',
    [
      db.projects,
      db.requirements,
      db.agents,
      db.rounds,
      db.ledger_items,
      db.messages,
      db.model_swaps,
      db.final_outputs,
      db.settings,
    ],
    async () => {
      await db.projects.delete(projectId);
      await db.requirements.where('project_id').equals(projectId).delete();
      await db.agents.where('project_id').equals(projectId).delete();
      await db.rounds.where('project_id').equals(projectId).delete();
      await db.ledger_items.where('project_id').equals(projectId).delete();
      await db.messages.where('project_id').equals(projectId).delete();
      await db.model_swaps.where('project_id').equals(projectId).delete();
      await db.final_outputs.where('project_id').equals(projectId).delete();
      await db.settings.delete(collabRunSettingKey(projectId));
    }
  );

  const now = Date.now();
  await loadKeyStore();
  const modelId = `${projectId}:m1`;
  await db.models.put({
    id: modelId,
    display_name: 'Test Model',
    provider_type: 'openai_compatible',
    base_url: 'http://127.0.0.1:0/v1',
    model_id: 'm1',
    key_last4: '0000',
    has_key: true,
    context_window: 32_000,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: now,
    updated_at: now,
  });
  await setModelKey(modelId, 'test-key');

  await db.projects.put({
    id: projectId,
    name: 'Gates6F Test',
    created_at: now,
    updated_at: now,
  });
  await db.requirements.put({
    id: `req-${projectId}`,
    project_id: projectId,
    version: 1,
    status: 'approved',
    created_by: 'user',
    content: JSON.parse(JSON.stringify(REQ_CONTENT)),
    created_at: now,
    updated_at: now,
    approved_at: now,
  });
  await db.agents.bulkPut([
    {
      id: 'orch',
      project_id: projectId,
      kind: 'orchestrator',
      name: 'Orchestrator',
      primary_tag: null,
      secondary_tags: [],
      model_id: modelId,
      position: 0,
      created_at: now,
      updated_at: now,
    },
    {
      id: 'a1',
      project_id: projectId,
      kind: 'agent',
      name: 'Researcher',
      primary_tag: 'researcher',
      secondary_tags: [],
      model_id: modelId,
      position: 1,
      created_at: now,
      updated_at: now,
    },
    {
      id: 'a2',
      project_id: projectId,
      kind: 'agent',
      name: 'Critic',
      primary_tag: 'critic',
      secondary_tags: [],
      model_id: modelId,
      position: 2,
      created_at: now,
      updated_at: now,
    },
  ]);
  await db.settings.put({
    key: SETTING_KEYS.COLLAB_TEST_MODE,
    value: 'false',
    updated_at: now,
  });

  let lastReq: ResponderReq | null = null;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const sys = body.messages?.[0]?.content ?? '';
    const usr = body.messages?.[1]?.content ?? '';
    const req =
      usr.includes('# JSON Schema Validation Errors') && lastReq
        ? lastReq
        : parseOutgoingPrompt(sys, usr, 'orch');
    lastReq = req;
    const content = respond(req);
    return new Response(
      JSON.stringify({
        id: 'chatcmpl-6f',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  let finalState: CollabRunRecord;
  try {
    finalState = await startCollaborationRun(projectId, {
      depth: options.depth ?? 'deep',
      minRounds: options.minRounds ?? 2,
      maxRounds: options.maxRounds ?? 6,
      tokenBudget: 500_000,
      focusedPassesEnabled: options.focusedPassesEnabled,
      minRoundsMode: options.minRoundsMode,
      coverageGateEnabled: options.coverageGateEnabled,
    });
  } finally {
    globalThis.fetch = origFetch;
  }

  const rounds = await listRounds(projectId);
  const ledger = await listLedgerItems(projectId);
  const messages = await listDiscussionMessages(projectId);
  return { runState: finalState, rounds, ledger, messages };
}

const VALID_COV_JSON = JSON.stringify({
  agreements: [],
  objections: [],
  proposals: [],
  position_changes: [],
  no_findings: true,
  no_findings_note: 'All requirement parts covered.',
  coverage_check: makeCoverageCheck(),
});

const EMPTY_FOCUSED_JSON = JSON.stringify({
  agreements: [],
  objections: [],
  proposals: [],
  position_changes: [],
  no_findings: true,
  no_findings_note: 'No new findings.',
});

const SIGN_OFF_APPROVE_P1 = JSON.stringify({
  agreements: [{ ref: 'P-001', note: 'Solid baseline.' }],
  objections: [],
  proposals: [],
  position_changes: [],
  sign_off: { verdict: 'approve', note: 'Approved.' },
});

const CROSS_REVIEW_APPROVE_P1 = JSON.stringify({
  agreements: [{ ref: 'P-001', note: 'Cross-review confirmed.' }],
  objections: [],
  proposals: [],
  position_changes: [],
  sign_off: { verdict: 'approve', note: 'Cross-review approved.' },
});

const PROPOSE_P1 = JSON.stringify({
  agreements: [],
  objections: [],
  proposals: [{ text: P001_TEXT, target: 'R1' }],
  position_changes: [],
});

const ORCH_ACCEPT_P1 = JSON.stringify({
  ledger_operations: [
    { op: 'create', type: 'proposal', text: P001_TEXT, severity: null, author: 'a1', target: null, evidence: null, fix: null, matches: null },
    { op: 'update', id: 'P-001', status: 'accepted', text: null, note: 'Accepted.' },
  ],
  rolling_summary: 'P-001 accepted.',
});

const ORCH_NOOP = JSON.stringify({
  ledger_operations: [],
  rolling_summary: 'No changes.',
});

function makeAgent(id: string, kind: 'orchestrator' | 'agent' = 'agent'): AgentRecord {
  return {
    id,
    project_id: 'p-6f',
    kind,
    name: kind === 'orchestrator' ? 'Orchestrator' : 'Analyst',
    primary_tag: null,
    secondary_tags: [],
    model_id: 'm1',
    position: 0,
    created_at: 1,
    updated_at: 1,
  };
}

function makeReqRecord(): RequirementRecord {
  return {
    id: 'r-6f',
    project_id: 'p-6f',
    version: 1,
    status: 'approved',
    created_by: 'user',
    content: REQ_CONTENT,
    created_at: 1,
    updated_at: 1,
    approved_at: 1,
  };
}

function makeRunState(depth: 'quick' | 'standard' | 'deep' = 'deep'): CollabRunRecord {
  return {
    project_id: 'p-6f',
    status: 'ended',
    depth,
    min_rounds: 2,
    max_rounds: 6,
    token_budget: 500_000,
    current_round: 3,
    current_agent_id: null,
    current_agent_name: null,
    end_reason: 'early_exit',
    end_explanation: 'Done',
    deadlocked_objection_ids: [],
    skipped_agents: [],
    tokens_in: 100,
    tokens_out: 100,
    test_mode: false,
    test_scenario: null,
    approved_requirements_id: 'r-6f',
    approved_requirements_version: 1,
    paused_error: null,
    pause_requested: false,
    engine_rules_version: ENGINE_RULES_VERSION,
    started_at: 1,
    ended_at: 2,
    updated_at: 2,
  };
}

test('1. Deep requires premises after coverage before early_exit (empty exits; findings resume normal rounds without re-gating premises)', async () => {
  // Case A: empty premises pass exits immediately after coverage + premises
  const resEmpty = await runWithResponder({ depth: 'deep', minRounds: 2, maxRounds: 6 }, (req) => {
    if (req.phase === 'agent_turn') return req.round === 1 && req.agentId === 'a1' ? PROPOSE_P1 : SIGN_OFF_APPROVE_P1;
    if (req.phase === 'cross_review') return CROSS_REVIEW_APPROVE_P1;
    if (req.phase === 'focused_turn') return req.lens === 'coverage' ? VALID_COV_JSON : EMPTY_FOCUSED_JSON;
    return req.round === 1 ? ORCH_ACCEPT_P1 : ORCH_NOOP;
  });
  const focusedLensesEmpty = resEmpty.rounds
    .filter((r) => r.kind === 'focused')
    .map((r) => r.lens);
  assert.deepEqual(focusedLensesEmpty, ['coverage', 'premises']);
  assert.equal(resEmpty.runState.status, 'ended');
  assert.equal(resEmpty.runState.end_reason, 'early_exit');

  // Case B: premises pass with finding -> next round normal, resolved -> NO second premises pass
  const PREMISES_FINDING = JSON.stringify({
    agreements: [],
    objections: [
      {
        text: 'Word count limit conflicts with exhaustive platform tables.',
        severity: 'high',
        evidence: '1,500 words is tight for full fleet lists.',
        fix: 'Prioritize top platforms.',
        target: 'P-001',
      },
    ],
    proposals: [],
    position_changes: [],
  });
  const ORCH_CREATE_O1 = JSON.stringify({
    ledger_operations: [
      {
        op: 'create',
        type: 'objection',
        text: 'Word count limit conflicts with exhaustive platform tables.',
        severity: 'high',
        author: 'a2',
        target: 'P-001',
        evidence: '1,500 words is tight for full fleet lists.',
        fix: 'Prioritize top platforms.',
        matches: null,
      },
    ],
    rolling_summary: 'Premises pass raised O-001.',
  });
  const WITHDRAW_O1 = JSON.stringify({
    agreements: [{ ref: 'P-001', note: 'Agreed on prioritized list.' }],
    objections: [],
    proposals: [],
    position_changes: [{ ref: 'O-001', change: 'withdrawn', note: 'Withdrawing O-001.' }],
    sign_off: { verdict: 'approve', note: 'Approved.' },
  });
  const ORCH_RESOLVE_O1 = JSON.stringify({
    ledger_operations: [
      { op: 'update', id: 'O-001', status: 'withdrawn', text: null, note: 'Withdrawn by author.' },
    ],
    rolling_summary: 'O-001 withdrawn.',
  });

  let premisesRoundNum = 0;
  const resFinding = await runWithResponder({ depth: 'deep', minRounds: 2, maxRounds: 8 }, (req) => {
    if (req.phase === 'focused_turn') {
      if (req.lens === 'coverage') return VALID_COV_JSON;
      premisesRoundNum = req.round;
      return req.agentId === 'a2' ? PREMISES_FINDING : EMPTY_FOCUSED_JSON;
    }
    if (req.phase === 'orchestrator_update') {
      if (req.round === 1) return ORCH_ACCEPT_P1;
      if (premisesRoundNum > 0 && req.round === premisesRoundNum) return ORCH_CREATE_O1;
      if (premisesRoundNum > 0 && req.round === premisesRoundNum + 1) return ORCH_RESOLVE_O1;
      return ORCH_NOOP;
    }
    if (req.phase === 'agent_turn') {
      if (req.round === 1 && req.agentId === 'a1') return PROPOSE_P1;
      if (premisesRoundNum > 0 && req.round === premisesRoundNum + 1 && req.agentId === 'a2') {
        return WITHDRAW_O1;
      }
      return SIGN_OFF_APPROVE_P1;
    }
    if (req.phase === 'cross_review') return CROSS_REVIEW_APPROVE_P1;
    return ORCH_NOOP;
  });

  const lenses = resFinding.rounds.filter((r) => r.kind === 'focused').map((r) => r.lens);
  assert.equal(lenses.filter((l) => l === 'premises').length, 1);
  // After the premises focused pass, the next round is a normal round
  const premisesRound = resFinding.rounds.find((r) => r.kind === 'focused' && r.lens === 'premises');
  assert.ok(premisesRound);
  const afterPremises = resFinding.rounds.find((r) => r.number === premisesRound!.number + 1);
  assert.ok(afterPremises && afterPremises.kind !== 'focused');
  assert.equal(resFinding.runState.status, 'ended');
  assert.equal(resFinding.runState.end_reason, 'early_exit');
});

test('2. Deep: premises completed earlier as minimum-round filler is not repeated at the gate', async () => {
  const res = await runWithResponder({ depth: 'deep', minRounds: 4, maxRounds: 8 }, (req) => {
    if (req.phase === 'agent_turn') return req.round === 1 && req.agentId === 'a1' ? PROPOSE_P1 : SIGN_OFF_APPROVE_P1;
    if (req.phase === 'cross_review') return CROSS_REVIEW_APPROVE_P1;
    if (req.phase === 'focused_turn') return req.lens === 'coverage' ? VALID_COV_JSON : EMPTY_FOCUSED_JSON;
    return req.round === 1 ? ORCH_ACCEPT_P1 : ORCH_NOOP;
  });
  const focusedLenses = res.rounds.filter((r) => r.kind === 'focused').map((r) => r.lens);
  assert.ok(focusedLenses.includes('coverage'));
  assert.equal(focusedLenses.filter((l) => l === 'premises').length, 1);
  assert.equal(res.runState.status, 'ended');
  assert.equal(res.runState.end_reason, 'early_exit');
});

test('3. Two invalid premises attempts waive the gate with warning and end normally', async () => {
  const res = await runWithResponder({ depth: 'deep', minRounds: 2, maxRounds: 8 }, (req) => {
    if (req.phase === 'agent_turn') return req.round === 1 && req.agentId === 'a1' ? PROPOSE_P1 : SIGN_OFF_APPROVE_P1;
    if (req.phase === 'cross_review') return CROSS_REVIEW_APPROVE_P1;
    if (req.phase === 'focused_turn') {
      if (req.lens === 'coverage') return VALID_COV_JSON;
      return 'not valid json at all';
    }
    return req.round === 1 ? ORCH_ACCEPT_P1 : ORCH_NOOP;
  });
  const premisesRounds = res.rounds.filter((r) => r.kind === 'focused' && r.lens === 'premises');
  assert.equal(premisesRounds.length, 2);
  assert.equal(isLensGateExhausted(res.rounds, 'premises'), true);
  assert.equal(res.runState.status, 'ended');
  assert.equal(res.runState.end_reason, 'early_exit');
  assert.ok(
    res.messages.some((m) => m.content.includes('Premises check could not be completed'))
  );
});

test('4. Preset requiredLenses and legacy coverageGateEnabled mapping behave as specified', () => {
  assert.deepEqual(DEPTH_PRESETS.quick.requiredLenses, []);
  assert.deepEqual(DEPTH_PRESETS.standard.requiredLenses, ['coverage']);
  assert.deepEqual(DEPTH_PRESETS.deep.requiredLenses, ['coverage', 'premises']);

  assert.deepEqual(clampDepthLimits({ depth: 'deep' }).requiredLenses, ['coverage', 'premises']);
  assert.deepEqual(clampDepthLimits({ depth: 'standard' }).requiredLenses, ['coverage']);
  assert.deepEqual(clampDepthLimits({ depth: 'quick' }).requiredLenses, []);

  // Legacy configs specifying only coverageGateEnabled
  assert.deepEqual(
    clampDepthLimits({ depth: 'deep', coverageGateEnabled: true }).requiredLenses,
    ['coverage']
  );
  assert.deepEqual(
    clampDepthLimits({ depth: 'deep', coverageGateEnabled: false }).requiredLenses,
    []
  );
  assert.equal(clampDepthLimits({ depth: 'deep', coverageGateEnabled: false }).coverageGateEnabled, false);
});

test('5. Gate order runs coverage first, then premises, tracking attempts per lens', () => {
  const mkRound = (number: number, lens: 'coverage' | 'premises', valid: boolean): RoundRecord => ({
    id: `r-${number}`,
    project_id: 'p',
    number,
    summary: '',
    outcome: null,
    status: 'complete',
    step: 'complete',
    end_reason: null,
    max_rounds: 8,
    skipped_agents: [],
    next_agent_position: 0,
    kind: 'focused',
    lens,
    agent_outputs: [
      {
        agent_id: 'a1',
        agent_name: 'A1',
        primary_tag: null,
        position: 1,
        model_used: 'm',
        tokens_in: 1,
        tokens_out: 1,
        latency_ms: 1,
        status: valid ? 'valid' : 'invalid',
        validation_error: valid ? null : 'err',
        raw_response: '{}',
        output: valid
          ? {
              agreements: [],
              objections: [],
              proposals: [],
              position_changes: [],
              sign_off: null,
              ...(lens === 'coverage' ? { coverage_check: makeCoverageCheck() } : {}),
            }
          : null,
        created_at: number,
      },
    ],
    started_at: number,
    completed_at: number,
  });

  const required = ['coverage', 'premises'] as const;
  assert.equal(getNextUnsatisfiedRequiredLens([], required), 'coverage');
  assert.equal(getNextUnsatisfiedRequiredLens([mkRound(2, 'coverage', false)], required), 'coverage');
  assert.equal(
    getNextUnsatisfiedRequiredLens([mkRound(2, 'coverage', false), mkRound(3, 'coverage', false)], required),
    'premises'
  );
  assert.equal(
    getNextUnsatisfiedRequiredLens(
      [mkRound(2, 'coverage', true), mkRound(3, 'premises', false)],
      required
    ),
    'premises'
  );
  assert.equal(
    getNextUnsatisfiedRequiredLens(
      [mkRound(2, 'coverage', true), mkRound(3, 'premises', false), mkRound(4, 'premises', false)],
      required
    ),
    null
  );
});

test('6. New source policy texts appear across agent and both final-output modes; old wording removed; claims audit updated', () => {
  assert.equal(AGENT_SOURCE_POLICY.includes('Treat every specific figure'), false);
  assert.ok(AGENT_SOURCE_POLICY.includes('name the concrete platforms, programmes, agreements'));
  assert.ok(FINAL_OUTPUT_SOURCE_POLICY.includes('inherent uncertainty margins'));
  assert.ok(CLAIMS_AUDIT_PROTOCOL.includes('Do not flag general disclaimers, caveats, or standard terminology'));

  const agent = makeAgent('a1');
  const orch = makeAgent('orch', 'orchestrator');
  const req = makeReqRecord();
  const ledger: LedgerItemRecord[] = [];
  const tags = new Map<string, TagRecord>();

  const normalCtx = buildAgentTurnContext({
    agent,
    tagsById: tags,
    agentRules: 'Rules',
    approvedReq: req,
    ledger,
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 1,
    maxRounds: 5,
    contextWindow: 32_000,
  });
  const crossCtx = buildAgentTurnContext({
    agent,
    tagsById: tags,
    agentRules: 'Rules',
    approvedReq: req,
    ledger,
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 1,
    maxRounds: 5,
    contextWindow: 32_000,
    phase: 'cross_review',
  });
  const focusedCtx = buildFocusedPassContext({
    agent,
    tagsById: tags,
    agentRules: 'Rules',
    approvedReq: req,
    ledger,
    latestSummary: '',
    lens: 'premises',
    roundNumber: 2,
    maxRounds: 5,
    contextWindow: 32_000,
  });

  for (const ctx of [normalCtx, crossCtx, focusedCtx]) {
    assert.equal(ctx.ok, true);
    if (!ctx.ok) continue;
    const text = ctx.messages.map((m) => m.content).join('\n');
    assert.ok(text.includes('name the concrete platforms, programmes, agreements'));
    assert.equal(text.includes('Treat every specific figure'), false);
  }

  for (const mode of ['software_build', 'document'] as const) {
    const foCtx = buildFinalOutputPartContext({
      part: 'architecture',
      mode,
      orchestrator: orch,
      orchestratorPrompt: 'Orch',
      projectName: 'Navy Brief',
      approvedReq: req,
      ledger,
      rounds: [],
      runState: makeRunState('deep'),
      contextWindow: 32_000,
    });
    assert.equal(foCtx.ok, true);
    if (!foCtx.ok) continue;
    const text = foCtx.messages.map((m) => m.content).join('\n');
    assert.ok(text.includes('Write concrete, specific content'));
    assert.equal(text.includes('Treat every specific figure'), false);
  }
});

test('7. checkHedging counts known phrases, enforces 10/1000 threshold, renders in SSR Automatic checks and text export', () => {
  const sample =
    'These open-source estimates carry inherent uncertainty margins and rely on public domain figures that remain approximate and unverified. Some analysts dismiss them as think-tank speculation, approximately twice what others report.';
  const res = checkHedging(sample);
  // open-source(1), estimates(2), inherent(3), uncertainty margins(4), public domain(5), approximate(6), unverified(7), think-tank speculation(8), approximately(9)
  assert.equal(res.count, 9);
  assert.equal(res.status, 'high');

  const filler = 'Navy deployed Type 26 frigates and Scorpene submarines across the Indo-Pacific region. '.repeat(20);
  const low = checkHedging(`${filler} One approximate date.`);
  assert.equal(low.count, 1);
  assert.equal(low.status, 'ok');
  assert.ok(formatHedgingCheckLine(low).includes('ok'));

  const record: FinalOutputRecord = {
    id: 'fo-1',
    project_id: 'p-6f',
    version: 1,
    mode: 'document',
    architecture: sample,
    unresolved_tradeoffs: '',
    development_prompt: '',
    created_at: 1,
    edited_at: null,
    source: {
      end_reason: 'early_exit',
      rounds: 3,
      ledger_counts: {
        by_type: { decision: 0, objection: 0, open_issue: 0, proposal: 0 },
        by_status: {},
        total: 0,
      },
      models_used: {},
      unresolved_ids: [],
      sanitized_ids: { architecture: [] },
      remaining_ids: { architecture: [] },
    },
    status: 'complete',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'complete',
    },
    claims_audit: {
      status: 'complete',
      source: 'model',
      generated_at: 1,
      items: [],
      summary: 'No issues.',
    },
  };
  record.auto_checks = computeFinalOutputAutoChecks(record, REQ_CONTENT, 100);
  assert.equal(record.auto_checks.hedging?.status, 'high');

  const lines = formatAutoChecksLines(record.auto_checks);
  assert.ok(lines.some((l) => l.startsWith('Hedging phrases:') && l.includes('per 1,000 words: high')));

  const html = renderToStaticMarkup(
    React.createElement(FinalOutputTab, {
      projectId: 'p-6f',
      projectName: 'Navy Brief',
      runState: makeRunState('deep'),
      ledger: [],
      rounds: [],
      modelSwaps: [],
      outputs: [record],
      approvedReq: makeReqRecord(),
      collabTestMode: true,
      hasOrchestratorModel: true,
      onRefresh: async () => {},
    })
  );
  assert.ok(html.includes('Hedging phrases:'));
  assert.ok(html.includes('per 1,000 words: high'));
  assert.ok(html.includes('notice-warn'));
});

test('8. ENGINE_RULES_VERSION is 13', () => {
  assert.equal(ENGINE_RULES_VERSION, 13);
});
