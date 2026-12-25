import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  CollabRunRecord,
  LedgerItemRecord,
  RequirementsContent,
  RoundRecord,
} from '../db/types';
import { MAX_EXTENDED_ROUNDS_LIMIT, assessCapReachedStatus } from './exit';

function makeRunState(overrides: Partial<CollabRunRecord> = {}): CollabRunRecord {
  return {
    project_id: 'proj-1',
    status: 'ended',
    depth: 'standard',
    min_rounds: 3,
    max_rounds: 6,
    current_round: 6,
    current_agent_id: null,
    current_agent_name: null,
    end_reason: 'cap_reached',
    end_explanation: 'Reached maximum round cap (6 rounds).',
    deadlocked_objection_ids: [],
    skipped_agents: [],
    tokens_in: 1000,
    tokens_out: 500,
    test_mode: false,
    test_scenario: null,
    approved_requirements_id: 'req-1',
    approved_requirements_version: 1,
    paused_error: null,
    pause_requested: false,
    started_at: 1000,
    ended_at: 2000,
    updated_at: 2000,
    ...overrides,
  };
}

function makeItem(overrides: Partial<LedgerItemRecord>): LedgerItemRecord {
  return {
    id: 'O-001',
    project_id: 'proj-1',
    type: 'objection',
    text: 'Open issue description.',
    author_agent: 'agent-1',
    author_name: 'Critic',
    round: 2,
    severity: 'medium',
    status: 'open',
    created_at: 1000,
    updated_round: 2,
    ...overrides,
  };
}

function makeFocusedRound(
  number: number,
  lens: 'coverage' | 'premises' | 'claims' | 'consistency',
  status: 'valid' | 'invalid' = 'valid'
): RoundRecord {
  return {
    id: `proj-1:r${number}`,
    project_id: 'proj-1',
    number,
    kind: 'focused',
    lens,
    summary: `Focused ${lens}`,
    outcome: null,
    status: 'complete',
    step: 'complete',
    next_agent_position: 1,
    agent_outputs: [
      {
        agent_id: 'agent-1',
        agent_name: 'Reviewer',
        primary_tag: null,
        model_used: 'Model 1',
        position: 0,
        status,
        output:
          status === 'valid'
            ? {
                agreements: [],
                objections: [],
                proposals: [],
                position_changes: [],
                no_findings: true,
              }
            : null,
        validation_error: status === 'invalid' ? 'bad' : null,
        raw_response: '{}',
        tokens_in: 10,
        tokens_out: 10,
        latency_ms: 20,
        created_at: 1000,
      },
    ],
    end_reason: null,
    max_rounds: 6,
    skipped_agents: [],
    new_objection_severities: [],
    started_at: 900,
    completed_at: 1000,
  };
}

function makeReq(functional: string[]): RequirementsContent {
  return {
    project_overview: {
      project_name: 'Test Project',
      objective: 'Test objective',
      problem: 'Test problem',
      intended_outcome: 'Test outcome',
    },
    functional_requirements: functional,
    non_functional_requirements: [],
    constraints: [],
    assumptions: [],
    open_questions: [],
    important_decisions: [],
  };
}

test('assessCapReachedStatus returns none when end_reason is not cap_reached', () => {
  const res = assessCapReachedStatus({
    runState: makeRunState({ end_reason: 'early_exit' }),
    ledger: [makeItem({ id: 'O-001', severity: 'high' })],
    rounds: [],
  });
  assert.equal(res.severity, 'none');
  assert.equal(res.canExtend, false);
  assert.equal(res.recommendedExtraRounds, 0);
  assert.equal(res.headline, '');
});

test('assessCapReachedStatus returns none when cap_reached has zero open items and all required lenses satisfied', () => {
  const res = assessCapReachedStatus({
    runState: makeRunState({ required_lenses: ['premises', 'claims'] }),
    ledger: [
      makeItem({ id: 'O-001', status: 'resolved' }),
      makeItem({ id: 'P-001', type: 'proposal', status: 'accepted', severity: null }),
    ],
    rounds: [makeFocusedRound(4, 'premises'), makeFocusedRound(5, 'claims')],
  });
  assert.equal(res.severity, 'none');
  assert.equal(res.missingRequiredLenses.length, 0);
  assert.equal(res.canExtend, false);
});

test('assessCapReachedStatus returns housekeeping when only one open non-approval proposal remains', () => {
  const res = assessCapReachedStatus({
    runState: makeRunState({ required_lenses: [] }),
    ledger: [
      makeItem({ id: 'P-001', type: 'proposal', status: 'open', severity: null }),
    ],
    rounds: [],
  });
  assert.equal(res.severity, 'housekeeping');
  assert.equal(res.openProposalCount, 1);
  assert.equal(res.canExtend, true);
  assert.equal(res.recommendedExtraRounds, 2);
  assert.deepEqual(res.details, ['1 open suggestion awaiting consensus']);
});

test('assessCapReachedStatus excludes proposals awaiting user approval and escalated items', () => {
  const res = assessCapReachedStatus({
    runState: makeRunState({ required_lenses: [] }),
    ledger: [
      makeItem({
        id: 'P-001',
        type: 'proposal',
        status: 'open',
        severity: null,
        requires_user_approval: true,
      }),
      makeItem({
        id: 'O-001',
        type: 'objection',
        status: 'open',
        severity: 'high',
        escalated: true,
      }),
    ],
    rounds: [],
  });
  assert.equal(res.severity, 'none');
  assert.equal(res.openProposalCount, 0);
  assert.equal(res.openObjectionCount, 0);
});

test('assessCapReachedStatus flags needs_more_rounds for open concerns, issues, multiple proposals, and missing lenses', () => {
  const res = assessCapReachedStatus({
    runState: makeRunState({ required_lenses: ['premises', 'claims'] }),
    ledger: [
      makeItem({ id: 'O-001', type: 'objection', status: 'open', severity: 'high' }),
      makeItem({ id: 'O-002', type: 'objection', status: 'open', severity: 'medium' }),
      makeItem({ id: 'I-001', type: 'open_issue', status: 'open', severity: null }),
      makeItem({ id: 'P-001', type: 'proposal', status: 'open', severity: null }),
      makeItem({ id: 'P-002', type: 'proposal', status: 'revised', severity: null }),
    ],
    rounds: [makeFocusedRound(4, 'premises')],
  });
  assert.equal(res.severity, 'needs_more_rounds');
  assert.equal(res.openObjectionCount, 2);
  assert.equal(res.openHighObjectionCount, 1);
  assert.equal(res.openIssueCount, 1);
  assert.equal(res.openProposalCount, 2);
  assert.deepEqual(res.missingRequiredLenses, ['claims']);
  assert.equal(res.recommendedExtraRounds, 3);
  assert.equal(res.canExtend, true);
  assert.deepEqual(res.details, [
    '2 open concerns (1 high priority)',
    '1 open question',
    '2 open suggestions awaiting consensus',
    '1 missing focused review (Claims)',
  ]);
});

test('assessCapReachedStatus skips coverage lens when requirements have fewer than 2 coverage parts', () => {
  const req = makeReq(['Only one single substantive requirement item']);
  req.project_overview.objective = '';
  req.project_overview.problem = '';
  req.project_overview.intended_outcome = '';
  const res = assessCapReachedStatus({
    runState: makeRunState({ required_lenses: ['coverage'] }),
    ledger: [],
    rounds: [],
    approvedReq: req,
  });
  assert.equal(res.severity, 'none');
  assert.deepEqual(res.missingRequiredLenses, []);
});

test('assessCapReachedStatus clamps recommendedExtraRounds and disables extend at MAX_EXTENDED_ROUNDS_LIMIT', () => {
  const nearCap = assessCapReachedStatus({
    runState: makeRunState({ max_rounds: MAX_EXTENDED_ROUNDS_LIMIT - 1, required_lenses: ['claims', 'premises'] }),
    ledger: [makeItem({ id: 'O-001', severity: 'critical' })],
    rounds: [],
  });
  assert.equal(nearCap.severity, 'needs_more_rounds');
  assert.equal(nearCap.canExtend, true);
  assert.equal(nearCap.recommendedExtraRounds, 1);

  const atCap = assessCapReachedStatus({
    runState: makeRunState({ max_rounds: MAX_EXTENDED_ROUNDS_LIMIT, required_lenses: ['claims'] }),
    ledger: [makeItem({ id: 'O-001', severity: 'critical' })],
    rounds: [],
  });
  assert.equal(atCap.severity, 'needs_more_rounds');
  assert.equal(atCap.canExtend, false);
  assert.equal(atCap.recommendedExtraRounds, 0);
  assert.match(atCap.headline, /extended limit/i);
});

test('assessCapReachedStatus treats exhausted invalid lens attempts as satisfied', () => {
  const res = assessCapReachedStatus({
    runState: makeRunState({ required_lenses: ['premises'] }),
    ledger: [],
    rounds: [
      makeFocusedRound(4, 'premises', 'invalid'),
      makeFocusedRound(5, 'premises', 'invalid'),
    ],
  });
  assert.equal(res.severity, 'none');
  assert.deepEqual(res.missingRequiredLenses, []);
});
