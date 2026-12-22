import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  LedgerHistoryEntry,
  LedgerItemRecord,
  MessageRecord,
  RoundAgentOutputRecord,
  RoundRecord,
} from '../db/types.ts';
import {
  computeRoundProgress,
  detectStall,
  formatRoundProgressLine,
} from './progress.ts';
import { DEPTH_PRESETS } from './depth.ts';
import { formatDiscussionPlainText } from '../utils/textExportFormatters.ts';

function makeItem(overrides: Partial<LedgerItemRecord> & { id: string; type: LedgerItemRecord['type'] }): LedgerItemRecord {
  return {
    project_id: 'proj-prog',
    text: `Text for ${overrides.id}`,
    author_agent: 'agent-1',
    author_name: 'Architect',
    round: 1,
    severity: overrides.type === 'proposal' || overrides.type === 'decision' ? null : 'medium',
    status: overrides.type === 'decision' ? 'active' : 'open',
    created_at: 1000,
    updated_round: 1,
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
    primary_tag: null,
    position: 1,
    model_used: 'test',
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
    id: `proj-prog:r${overrides.number}`,
    project_id: 'proj-prog',
    summary: `Round ${overrides.number} summary`,
    outcome: null,
    status: 'complete',
    step: 'complete',
    end_reason: null,
    max_rounds: 5,
    skipped_agents: [],
    next_agent_position: 0,
    agent_outputs: [],
    started_at: 1000,
    completed_at: 2000,
    ...overrides,
  };
}

test('1. computeRoundProgress counts new, closed, revised, re-raises, and suppressed duplicates accurately', () => {
  const before: LedgerItemRecord[] = [
    makeItem({ id: 'O-001', type: 'objection', severity: 'high', status: 'open' }),
    makeItem({ id: 'O-002', type: 'objection', severity: 'low', status: 'open' }),
    makeItem({ id: 'P-001', type: 'proposal', status: 'open' }),
    makeItem({ id: 'P-002', type: 'proposal', status: 'open' }),
    makeItem({ id: 'I-001', type: 'open_issue', severity: 'medium', status: 'open' }),
  ];

  const after: LedgerItemRecord[] = [
    makeItem({ id: 'O-001', type: 'objection', severity: 'high', status: 'resolved', updated_round: 3 }),
    makeItem({ id: 'O-002', type: 'objection', severity: 'low', status: 'open' }),
    makeItem({ id: 'O-003', type: 'objection', severity: 'critical', status: 'open', round: 3, updated_round: 3 }),
    makeItem({ id: 'O-004', type: 'objection', severity: null, status: 'open', round: 3, updated_round: 3 }),
    makeItem({ id: 'P-001', type: 'proposal', status: 'accepted', updated_round: 3 }),
    makeItem({ id: 'P-002', type: 'proposal', status: 'revised', updated_round: 3 }),
    makeItem({ id: 'P-003', type: 'proposal', status: 'open', round: 3, updated_round: 3 }),
    makeItem({ id: 'I-001', type: 'open_issue', severity: 'medium', status: 'open' }),
    makeItem({ id: 'I-002', type: 'open_issue', severity: 'low', status: 'open', round: 3, updated_round: 3 }),
  ];

  const history: LedgerHistoryEntry[] = [
    { round: 3, action: 'merged_raise', status: 'open', note: 'Repeated objection by Critic', at: 100 },
    {
      round: 3,
      action: 'merged_raise',
      status: 'open',
      note: 'Re-proposed by Critic in round 3 (duplicate suppressed) [jaccard 0.90, overlap 0.95]',
      at: 101,
    },
    // Different round must be ignored
    { round: 2, action: 'merged_raise', status: 'open', note: 'Older re-raise', at: 50 },
  ];

  const progress = computeRoundProgress(3, before, after, history);
  assert.deepEqual(progress.new_objections_by_severity, {
    low: 0,
    medium: 0,
    high: 0,
    critical: 1,
    null: 1,
  });
  assert.equal(progress.new_proposals, 1);
  assert.equal(progress.new_issues, 1);
  assert.equal(progress.reraises, 1);
  assert.equal(progress.duplicates_suppressed, 1);
  assert.deepEqual(progress.closed, {
    objections_resolved: 1,
    objections_withdrawn: 0,
    objections_accepted_risk: 0,
    proposals_accepted: 1,
    proposals_rejected: 0,
    proposals_withdrawn: 0,
  });
  assert.equal(progress.revised_count, 1);
  assert.deepEqual(progress.open_after, {
    objections: 3, // O-002, O-003, O-004
    proposals: 2, // P-002 (revised), P-003 (open)
    issues: 2, // I-001, I-002
  });
  // progress_score = 4 new + 2 closed + 1 revised = 7 (re-raises & suppressed duplicates excluded)
  assert.equal(progress.progress_score, 7);

  // Zero-progress round containing only a re-raise and a duplicate suppression
  const flatHistory: LedgerHistoryEntry[] = [
    { round: 4, action: 'merged_raise', status: 'open', note: 'Repeated objection', at: 200 },
    { round: 4, action: 'merged_raise', status: 'open', note: 'Re-proposed (duplicate suppressed)', at: 201 },
  ];
  const flat = computeRoundProgress(4, after, after, flatHistory);
  assert.equal(flat.progress_score, 0);
  assert.equal(flat.reraises, 1);
  assert.equal(flat.duplicates_suppressed, 1);
  assert.match(
    formatRoundProgressLine(4, flat),
    /^Round 4 progress: 0 new, 0 closed, 1 re-raise, 1 duplicate suppressed, 7 open$/
  );
});

test('2. detectStall no_progress triggers after 2 zero-progress rounds with blocking items, not otherwise', () => {
  const zeroProgress = computeRoundProgress(1, [], [], []);
  const r1 = makeRound({ number: 1, progress: { ...zeroProgress, progress_score: 2 } });
  const r2 = makeRound({ number: 2, progress: { ...zeroProgress, progress_score: 0 } });
  const r3 = makeRound({ number: 3, progress: { ...zeroProgress, progress_score: 0 } });

  const openBlocking: LedgerItemRecord[] = [
    makeItem({ id: 'O-001', type: 'objection', severity: 'medium', status: 'open' }),
    makeItem({ id: 'P-001', type: 'proposal', status: 'open' }),
  ];

  // Below minRounds (standard minRounds = 3)
  assert.equal(
    detectStall([r1, r2], openBlocking, 2, DEPTH_PRESETS.standard).stalled,
    false
  );

  // Only 1 zero-progress round so far
  assert.equal(
    detectStall([r1, r2], openBlocking, 3, DEPTH_PRESETS.standard).stalled,
    false
  );

  // 2 consecutive zero-progress rounds + blocking items open
  const stalled = detectStall([r1, r2, r3], openBlocking, 3, DEPTH_PRESETS.standard);
  assert.equal(stalled.stalled, true);
  assert.equal(stalled.reason, 'no_progress');
  assert.deepEqual(stalled.itemIds, ['O-001', 'P-001']);

  // Low-severity objection only -> nothing blocking
  const lowOnly = [makeItem({ id: 'O-002', type: 'objection', severity: 'low', status: 'open' })];
  assert.equal(
    detectStall([r1, r2, r3], lowOnly, 3, DEPTH_PRESETS.standard).stalled,
    false
  );

  // All items closed -> nothing blocking
  const allClosed = [makeItem({ id: 'O-001', type: 'objection', severity: 'high', status: 'resolved' })];
  assert.equal(
    detectStall([r1, r2, r3], allClosed, 3, DEPTH_PRESETS.standard).stalled,
    false
  );

  // Quick depth with no new medium+ objections meets early_exit -> NOT stalled
  assert.equal(
    detectStall([r1, r2, r3], openBlocking, 3, DEPTH_PRESETS.quick).stalled,
    false
  );

  // Approval-required proposal alone does not block early exit -> NOT stalled
  const approvalOnly = [
    makeItem({ id: 'P-009', type: 'proposal', status: 'open', requires_user_approval: true }),
  ];
  assert.equal(
    detectStall([r1, r2, r3], approvalOnly, 3, DEPTH_PRESETS.standard).stalled,
    false
  );
});

test('3. detectStall deadlock reuses isObjectionDeadlocked including minRounds and severity rules', () => {
  const deadlockedObj = makeItem({
    id: 'O-001',
    type: 'objection',
    severity: 'medium',
    status: 'open',
    raise_count: 2,
    raises_by_agent: { 'agent-1': 2 },
    position_changed_by_agent: { 'agent-1': false },
    position_changed_since_last_raise: false,
  });
  const lowDeadlockedObj = makeItem({
    ...deadlockedObj,
    id: 'O-002',
    severity: 'low',
  });
  const r2 = makeRound({
    number: 2,
    agent_outputs: [
      makeTurn('agent-2', 'Reviewer', {
        agreements: [],
        objections: [],
        proposals: [{ text: 'Revise', rationale: 'Fix', revises: 'O-001' }],
        position_changes: [],
      }),
    ],
  });
  const r3 = makeRound({ number: 3 });

  // Below minRounds (3 for standard) -> not stalled
  assert.equal(detectStall([r2], [deadlockedObj], 2, DEPTH_PRESETS.standard).stalled, false);

  // At round 3 with medium severity -> deadlock
  const res = detectStall([r2, r3], [deadlockedObj], 3, DEPTH_PRESETS.standard);
  assert.equal(res.stalled, true);
  assert.equal(res.reason, 'deadlock');
  assert.deepEqual(res.itemIds, ['O-001']);

  // Low severity objection -> not deadlocked
  assert.equal(detectStall([r2, r3], [lowDeadlockedObj], 3, DEPTH_PRESETS.standard).stalled, false);
});

test('formatDiscussionPlainText prints round progress line and Orchestrator ruling label', () => {
  const r3 = makeRound({
    number: 3,
    progress: {
      new_objections_by_severity: { low: 0, medium: 0, high: 0, critical: 0, null: 0 },
      new_proposals: 0,
      new_issues: 0,
      reraises: 0,
      duplicates_suppressed: 1,
      closed: {
        objections_resolved: 1,
        objections_withdrawn: 0,
        objections_accepted_risk: 0,
        proposals_accepted: 0,
        proposals_rejected: 0,
        proposals_withdrawn: 0,
      },
      revised_count: 0,
      open_after: { objections: 1, proposals: 1, issues: 0 },
      progress_score: 1,
    },
  });
  const msgs: MessageRecord[] = [
    {
      id: 'm1',
      project_id: 'proj-prog',
      channel: 'agent_discussion',
      author: 'orchestrator',
      author_agent_id: 'orchestrator',
      author_name: 'Orchestrator',
      event_kind: 'round_summary',
      content: 'Round 3 Summary\nSummary text.',
      round: 3,
      model_used: 'test-model',
      tokens_in: 100,
      tokens_out: 50,
      created_at: 1000,
      attachment_ids: [],
    },
    {
      id: 'm2',
      project_id: 'proj-prog',
      channel: 'agent_discussion',
      author: 'orchestrator',
      author_agent_id: 'orchestrator',
      author_name: 'Orchestrator',
      turn_phase: 'stall_ruling',
      event_kind: null,
      content: 'Escalated O-001 to user.',
      round: 3,
      model_used: 'test-model',
      tokens_in: 80,
      tokens_out: 40,
      created_at: 2000,
      attachment_ids: [],
    },
  ];
  const text = formatDiscussionPlainText(
    'Demo',
    [{ key: 'r-3', label: 'Round 3', items: msgs }],
    new Map(),
    '2026-12-21',
    { rounds: [r3], ledger: [] }
  );
  assert.match(text, /Round 3 progress: 0 new, 1 closed, 1 duplicate suppressed, 2 open/);
  assert.match(text, /\[Orchestrator \| Orchestrator ruling \|/);
});
