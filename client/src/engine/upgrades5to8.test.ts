import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  AgentRecord,
  LedgerItemRecord,
  RequirementRecord,
  TagRecord,
} from '../db/types';
import {
  MAX_ROUND_CHANGES_LINES,
  buildAgentTurnContext,
  buildFocusedPassContext,
  buildOrchestratorUpdateContext,
  buildRoundChangesSummaryLines,
  computeMinimumHandoffTokens,
} from './context';
import { shouldSkipCrossReviewForLowChangeRound } from './exit';
import {
  formatLedgerForContext,
  hasRequirementChangePrefix,
  stripRequirementChangePrefix,
} from './ledger';
import {
  AGENT_COLLAB_PROTOCOL,
  AGENT_FOCUSED_PASS_PROTOCOL,
  AGENT_REQUIREMENT_CHANGE_PROTOCOL,
  LEDGER_UPDATE_SCHEMA_HINT,
  ORCHESTRATOR_LEDGER_PROTOCOL,
} from './prompts';
import {
  parseAndValidateAgentTurn,
  parseAndValidateOrchestratorUpdate,
  renderAgentTurnTranscript,
} from './validation';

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

const req: RequirementRecord = {
  id: 'req-1',
  project_id: 'p1',
  version: 1,
  status: 'approved',
  content: {
    project_overview: {
      project_name: 'Demo',
      objective: 'Build a focused planning workspace.',
      problem: 'Hard to align reviewers.',
      intended_outcome: 'Clear decisions.',
    },
    functional_requirements: ['Track ledger items'],
    non_functional_requirements: [],
    constraints: [],
    assumptions: [],
    open_questions: [],
    important_decisions: [],
  },
  created_at: 1,
  updated_at: 1,
  approved_at: 1,
};

function makeItem(overrides: Partial<LedgerItemRecord>): LedgerItemRecord {
  return {
    id: 'P-001',
    project_id: 'p1',
    type: 'proposal',
    text: 'Default ledger entry text.',
    author_agent: 'a1',
    author_name: 'Architect',
    round: 1,
    severity: null,
    status: 'open',
    created_at: 1,
    updated_round: 1,
    ...overrides,
  };
}

test('#5 next_round_focus is documented, parsed, clamped to 280 chars, and shown in Round 2+ context only', () => {
  assert.ok(LEDGER_UPDATE_SCHEMA_HINT.includes('"next_round_focus"'));
  assert.ok(ORCHESTRATOR_LEDGER_PROTOCOL.includes('"next_round_focus"'));

  const longFocus = `Prioritize O-002 and P-005. ${'Keep responses concise. '.repeat(20)}`;
  const valid = parseAndValidateOrchestratorUpdate(
    JSON.stringify({
      ledger_operations: [],
      rolling_summary: 'Summary text.',
      next_round_focus: longFocus,
    }),
    []
  );
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.ok(valid.nextRoundFocus && valid.nextRoundFocus.length <= 280);
    assert.ok(valid.nextRoundFocus?.endsWith('...'));
  }

  const omitted = parseAndValidateOrchestratorUpdate(
    JSON.stringify({ ledger_operations: [], rolling_summary: 'Summary text.' }),
    []
  );
  assert.equal(omitted.ok, true);
  if (omitted.ok) assert.equal(omitted.nextRoundFocus, null);

  const r1 = buildAgentTurnContext({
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
    focusDirective: 'Should not appear on Round 1.',
  });
  assert.equal(r1.ok, true);
  if (r1.ok) {
    assert.equal(r1.messages[1].content.includes("This Round's Focus"), false);
  }

  const r2 = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: [],
    latestSummary: 'Round 1 done.',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 2,
    maxRounds: 5,
    contextWindow: 16_000,
    focusDirective: 'Close O-002 and reach sign-off on P-004.',
  });
  assert.equal(r2.ok, true);
  if (r2.ok) {
    assert.ok(r2.messages[1].content.includes("This Round's Focus"));
    assert.ok(r2.messages[1].content.includes('Close O-002 and reach sign-off on P-004.'));
  }
});

test('#6 no_new_points is accepted on normal turns, normalized when findings exist, rejected if non-boolean, and hinted on Round 2+', () => {
  const quiet = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      no_new_points: true,
    })
  );
  assert.equal(quiet.ok, true);
  if (quiet.ok) {
    assert.equal(quiet.output.no_new_points, true);
    assert.equal(renderAgentTurnTranscript(quiet.output), 'Aligned with current ledger — no new points.');
  }

  const withProposal = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [{ text: 'Add timeout cap.', rationale: 'Avoid hangs.', revises: null }],
      position_changes: [],
      no_new_points: true,
    })
  );
  assert.equal(withProposal.ok, true);
  if (withProposal.ok) {
    assert.equal(withProposal.output.no_new_points, false);
    assert.equal(withProposal.output.proposals.length, 1);
    assert.ok(withProposal.output.warnings?.some((w: string) => w.includes('no_new_points')));
  }

  const badType = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      no_new_points: 'yes',
    })
  );
  assert.equal(badType.ok, false);

  const r2 = buildAgentTurnContext({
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
  assert.equal(r2.ok, true);
  if (r2.ok) assert.ok(r2.messages[1].content.includes('"no_new_points": true'));

  const r1 = buildAgentTurnContext({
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
  assert.equal(r1.ok, true);
  if (r1.ok) assert.equal(r1.messages[1].content.includes('"no_new_points": true'), false);
});

test('#7 formatLedgerForContext compacts older closed items when currentRound >= 3 while preserving recent closed and open detail', () => {
  const ledger: LedgerItemRecord[] = [
    makeItem({ id: 'O-003', type: 'objection', status: 'open', severity: 'high', text: 'Live concern text', round: 3, updated_round: 3 }),
    makeItem({ id: 'P-002', status: 'accepted', text: 'Recent accepted proposal from R3', round: 2, updated_round: 3 }),
    makeItem({ id: 'P-001', status: 'accepted', text: 'Very long older accepted proposal text that should be compacted away', round: 1, updated_round: 1 }),
    makeItem({ id: 'O-001', type: 'objection', status: 'resolved', text: 'Old resolved objection text that should be compacted', round: 1, updated_round: 1 }),
  ];

  const legacy = formatLedgerForContext(ledger);
  assert.ok(legacy.includes('Very long older accepted proposal text'));
  assert.equal(legacy.includes('Closed earlier'), false);

  const compact = formatLedgerForContext(ledger, { currentRound: 4 });
  assert.ok(compact.includes('Live concern text'));
  assert.ok(compact.includes('Recent accepted proposal from R3'));
  assert.ok(compact.includes('Closed earlier (before R3): P-001 (accepted, R1); O-001 (resolved, R1)'));
  assert.equal(compact.includes('Very long older accepted proposal text'), false);
});

test('#8 buildRoundChangesSummaryLines shows only items opened or updated in previous round and renders in context', () => {
  const ledger: LedgerItemRecord[] = [
    makeItem({ id: 'P-001', status: 'accepted', round: 1, updated_round: 1, text: 'Untouched old item' }),
    makeItem({ id: 'P-002', status: 'revised', round: 1, updated_round: 2, text: 'Updated in round 2' }),
    makeItem({ id: 'O-003', type: 'objection', severity: 'high', status: 'open', round: 2, updated_round: 2, text: 'Newly opened in round 2' }),
    ...Array.from({ length: 10 }, (_, idx) =>
      makeItem({ id: `P-10${idx}`, status: 'open', round: 2, updated_round: 2, text: `Extra item ${idx}` })
    ),
  ];

  assert.deepEqual(buildRoundChangesSummaryLines({ roundNumber: 1, ledger }), []);

  const lines = buildRoundChangesSummaryLines({ roundNumber: 3, ledger });
  assert.equal(lines.length, MAX_ROUND_CHANGES_LINES);
  assert.ok(lines.some((l) => l.includes('Newly opened O-003')));
  assert.equal(lines.some((l) => l.includes('P-001')), false);

  const smallLines = buildRoundChangesSummaryLines({ roundNumber: 3, ledger: ledger.slice(0, 3) });
  assert.equal(smallLines.length, 2);
  assert.ok(smallLines.some((l) => l.includes('Newly opened O-003')));
  assert.ok(smallLines.some((l) => l.includes('Updated P-002 (proposal -> revised)')));

  const ctx = buildAgentTurnContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger: ledger.slice(0, 3),
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 3,
    maxRounds: 6,
    contextWindow: 16_000,
  });
  assert.equal(ctx.ok, true);
  if (ctx.ok) {
    assert.ok(ctx.messages[1].content.includes('What Changed in Round 2'));
    assert.ok(ctx.messages[1].content.includes('Newly opened O-003'));
    assert.ok(ctx.messages[1].content.includes('Updated P-002'));
  }
});

test('audit fix #1: REQUIREMENT CHANGE prefix order is clarified and detected defensively after Resolves <ID>:', () => {
  assert.ok(ORCHESTRATOR_LEDGER_PROTOCOL.includes('REQUIREMENT CHANGE: Resolves <objection id>:'));
  assert.ok(ORCHESTRATOR_LEDGER_PROTOCOL.includes('Objections ready for a resolution proposal'));
  assert.equal(hasRequirementChangePrefix('REQUIREMENT CHANGE: Resolves O-001: Raise cap'), true);
  assert.equal(hasRequirementChangePrefix('Resolves O-001: REQUIREMENT CHANGE: Raise cap'), true);
  assert.equal(hasRequirementChangePrefix('Resolves O-001: Clarify scope'), false);
  assert.equal(
    stripRequirementChangePrefix('Resolves O-001: REQUIREMENT CHANGE: Raise cap'),
    'Resolves O-001: Raise cap'
  );
});

test('audit fixes #2 & #3: Step 4 trimming reports dropped blocks and computeMinimumHandoffTokens excludes them', () => {
  const ledger: LedgerItemRecord[] = [
    ...Array.from({ length: 8 }, (_, idx) =>
      makeItem({
        id: `P-20${idx}`,
        status: 'accepted',
        round: 2,
        updated_round: 2,
        author_agent: 'a1',
        author_name: 'Architect',
        text: `Recent accepted change number ${idx} with enough descriptive text to occupy tokens in the prompt`,
      })
    ),
  ];

  const base = {
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger,
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 3,
    maxRounds: 6,
  };

  const full = buildAgentTurnContext({ ...base, contextWindow: 16_000 });
  assert.equal(full.ok, true);
  assert.ok(full.ok);
  assert.ok(full.messages[1].content.includes('What Changed in Round 2'));
  assert.ok(full.messages[1].content.includes('Last Round Update on Your Items'));

  const minTokens = computeMinimumHandoffTokens(base);
  assert.ok(minTokens < full.trim.estimatedTokens);

  // Pick a window whose 80% budget fits without the optional round-summary blocks,
  // but forces Step 4 to trim roundChangesBlock and/or receiptBlock.
  const tightWindow = Math.ceil((minTokens + 15) / 0.8);
  const tight = buildAgentTurnContext({ ...base, contextWindow: tightWindow });
  assert.equal(tight.ok, true);
  assert.ok(tight.ok);
  assert.equal(tight.trim.trimmedRoundChanges, true);
  assert.ok(tight.trim.trimmedSections.includes('last-round changes summary'));
});

test('audit fixes #5 & #7: orchestrator/focused contexts compact older closed items and protocol notes no_new_points', () => {
  assert.ok(AGENT_COLLAB_PROTOCOL.includes('optional "no_new_points"'));

  const ledger: LedgerItemRecord[] = [
    makeItem({
      id: 'P-001',
      status: 'accepted',
      round: 1,
      updated_round: 1,
      text: 'Very old accepted proposal body that should compact out at round 4',
    }),
    makeItem({
      id: 'O-002',
      type: 'objection',
      status: 'open',
      severity: 'medium',
      round: 4,
      updated_round: 4,
      text: 'Current open concern',
    }),
  ];

  const orch = buildOrchestratorUpdateContext({
    orchestrator: { ...baseAgent, id: 'orch', kind: 'orchestrator', name: 'Coordinator' },
    orchestratorPrompt: 'Lead cleanly.',
    approvedReq: req,
    ledger,
    previousSummary: 'Summary.',
    round: {
      id: 'r4',
      project_id: 'p1',
      number: 4,
      max_rounds: 6,
      outcome: null,
      end_reason: null,
      skipped_agents: [],
      next_agent_position: 0,
      kind: 'normal',
      status: 'in_progress',
      step: 'orchestrator_update',
      agent_outputs: [],
      summary: '',
      started_at: 1,
      completed_at: null,
    },
    contextWindow: 16_000,
  });
  assert.equal(orch.ok, true);
  if (orch.ok) {
    assert.ok(orch.messages[1].content.includes('Closed earlier (before R3)'));
    assert.equal(
      orch.messages[1].content.includes('Very old accepted proposal body that should compact out'),
      false
    );
  }

  const focused = buildFocusedPassContext({
    agent: baseAgent,
    tagsById: tagsMap,
    agentRules: 'Rule.',
    approvedReq: req,
    ledger,
    latestSummary: 'Summary.',
    lens: 'claims',
    roundNumber: 4,
    maxRounds: 6,
    contextWindow: 16_000,
  });
  assert.equal(focused.ok, true);
  if (focused.ok) {
    assert.ok(focused.messages[1].content.includes('Closed earlier (before R3)'));
    assert.equal(
      focused.messages[1].content.includes('Very old accepted proposal body that should compact out'),
      false
    );
  }
});

test('medium workflow fixes: prompt guards, off-lens coverage_check warning, and author-resolved housekeeping cross-review skip', () => {
  assert.ok(AGENT_COLLAB_PROTOCOL.includes('No process actions'));
  assert.ok(AGENT_REQUIREMENT_CHANGE_PROTOCOL.includes('not for supporting guidelines'));
  assert.equal(
    AGENT_FOCUSED_PASS_PROTOCOL.includes('"position_changes":[],"no_findings":false,"coverage_check"'),
    false
  );

  const offLens = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      no_findings: true,
      coverage_check: [{ part_id: 'R1', status: 'covered', ledger_ids: ['P-001'] }],
    }),
    { isFocusedPass: true, focusedLens: 'premises' }
  );
  assert.equal(offLens.ok, true);
  if (offLens.ok) {
    assert.equal(offLens.output.coverage_check, undefined);
    assert.ok(
      (offLens.output.warnings ?? []).some((w) => w.includes('Ignored "coverage_check"'))
    );
  }

  const skipRes = shouldSkipCrossReviewForLowChangeRound({
    roundNumber: 8,
    testMode: false,
    ledger: [
      makeItem({
        id: 'O-003',
        type: 'objection',
        status: 'open',
        author_agent: 'a2',
        author_name: 'Skeptic',
        round: 6,
        updated_round: 6,
      }),
      makeItem({
        id: 'P-007',
        type: 'proposal',
        status: 'open',
        requires_user_approval: true,
        author_agent: 'a1',
        author_name: 'Writer',
        round: 7,
        updated_round: 7,
      }),
    ],
    priorRounds: [
      {
        id: 'r7',
        project_id: 'p1',
        number: 7,
        max_rounds: 8,
        outcome: null,
        end_reason: null,
        skipped_agents: [],
        next_agent_position: 0,
        kind: 'normal',
        status: 'complete',
        step: 'complete',
        summary: '',
        started_at: 1,
        completed_at: 2,
        agent_outputs: [],
        cross_review_outputs: [
          {
            agent_id: 'a1',
            agent_name: 'Writer',
            primary_tag: 'Writer',
            model_used: 'M1',
            position: 0,
            status: 'valid',
            output: {
              agreements: [],
              objections: [],
              proposals: [],
              position_changes: [],
              sign_off: { verdict: 'approve', note: 'OK' },
            },
            validation_error: null,
            raw_response: '{}',
            tokens_in: 1,
            tokens_out: 1,
            latency_ms: 1,
            created_at: 1,
          },
        ],
      },
    ],
    phase1Outputs: [
      {
        agent_id: 'a1',
        agent_name: 'Writer',
        primary_tag: 'Writer',
        model_used: 'M1',
        position: 0,
        status: 'valid',
        output: {
          agreements: [{ ref: 'P-007', note: 'Endorse' }],
          objections: [],
          proposals: [],
          position_changes: [],
          no_new_points: true,
        },
        validation_error: null,
        raw_response: '{}',
        tokens_in: 1,
        tokens_out: 1,
        latency_ms: 1,
        created_at: 1,
      },
      {
        agent_id: 'a2',
        agent_name: 'Skeptic',
        primary_tag: 'Critic',
        model_used: 'M2',
        position: 1,
        status: 'valid',
        output: {
          agreements: [{ ref: 'P-007', note: 'Endorse' }],
          objections: [],
          proposals: [],
          position_changes: [
            { ref: 'O-003', change: 'revised', note: 'Resolved by consensus adoption of P-007.' },
          ],
        },
        validation_error: null,
        raw_response: '{}',
        tokens_in: 1,
        tokens_out: 1,
        latency_ms: 1,
        created_at: 1,
      },
    ],
  });
  assert.equal(skipRes.skip, true);
});
