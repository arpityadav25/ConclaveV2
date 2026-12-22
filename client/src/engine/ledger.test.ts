import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentRecord, LedgerItemRecord, RoundAgentOutputRecord, RoundRecord } from '../db/types';
import {
  applyLedgerOperations,
  autoAcceptAgreedProposals,
  checkSummaryLedgerConsistency,
  enforceRequirementChangeApprovalFlags,
  ensureObjectionCoverage,
  ensureProposalCoverage,
  getOpenAuthorObjectionIdsForRound,
  getRaisesByAgent,
  type LedgerOperation,
  markUnresolvedItemsOnRunEnd,
  NEEDS_USER_APPROVAL_HISTORY_NOTE,
  nextLedgerId,
} from './ledger';
import { evaluateExit } from './exit';
import { getAwaitingResponseObjections } from './context';

const agentsMap = new Map<string, AgentRecord>([
  [
    'a1',
    {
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
    },
  ],
  [
    'a2',
    {
      id: 'a2',
      project_id: 'p1',
      kind: 'agent',
      position: 1,
      name: 'Critic',
      primary_tag: 'critic',
      secondary_tags: [],
      model_id: 'm2',
      created_at: 1,
      updated_at: 1,
    },
  ],
]);

test('nextLedgerId generates sequential prefixed IDs per type', () => {
  assert.equal(nextLedgerId([], 'proposal'), 'P-001');
  assert.equal(nextLedgerId([], 'objection'), 'O-001');
  assert.equal(nextLedgerId([], 'open_issue'), 'I-001');
  assert.equal(nextLedgerId([], 'decision'), 'D-001');

  const existing: LedgerItemRecord[] = [
    {
      id: 'P-004',
      project_id: 'p1',
      type: 'proposal',
      text: 'Test',
      author_agent: 'a1',
      author_name: 'Architect',
      round: 1,
      severity: null,
      status: 'open',
      created_at: 1,
      updated_round: 1,
    },
  ];
  assert.equal(nextLedgerId(existing, 'proposal'), 'P-005');
  assert.equal(nextLedgerId(existing, 'objection'), 'O-001');
});

test('applyLedgerOperations rejects unknown IDs on update and creates code-generated IDs', () => {
  const res = applyLedgerOperations(
    'p1',
    1,
    [],
    [
      { op: 'update', id: 'P-999', status: 'accepted', text: null, note: null },
      {
        op: 'create',
        type: 'proposal',
        text: 'Use strict schema validation',
        severity: null,
        author: 'a1',
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
    ],
    agentsMap,
    [],
    1000
  );

  assert.equal(res.rejectedOps.length, 1);
  assert.match(res.rejectedOps[0], /P-999/);
  assert.deepEqual(res.appliedCreates, ['P-001']);
  assert.equal(res.nextLedger[0].id, 'P-001');
  assert.equal(res.nextLedger[0].author_name, 'Architect');
});

test('matched objection increments raise_count and flips position_changed_since_last_raise only when target or position changed', () => {
  const round1 = applyLedgerOperations(
    'p1',
    1,
    [],
    [
      {
        op: 'create',
        type: 'proposal',
        text: 'Single file design',
        severity: null,
        author: 'a1',
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
      {
        op: 'create',
        type: 'objection',
        text: 'Too brittle',
        severity: 'high',
        author: 'a2',
        target: 'P-001',
        evidence: 'Hard to test',
        fix: 'Split into pure modules',
        matches: null,
      },
    ],
    agentsMap,
    [],
    1000
  );

  // Repeat without changing target or reporting position_changes -> stays false
  const round2 = applyLedgerOperations(
    'p1',
    2,
    round1.nextLedger,
    [
      {
        op: 'create',
        type: 'objection',
        text: 'Still too brittle',
        severity: 'high',
        author: 'a2',
        target: 'P-001',
        evidence: 'Still one file',
        fix: 'Split modules',
        matches: 'O-001',
      },
    ],
    agentsMap,
    [],
    2000
  );

  const o2 = round2.nextLedger.find((i) => i.id === 'O-001');
  assert.equal(o2?.raise_count, 2);
  assert.equal(o2?.last_raised_round, 2);
  assert.equal(o2?.position_changed_since_last_raise, false);

  // Repeat in round 3 WITH target revised in same batch -> flips true
  const turnWithRevision: RoundAgentOutputRecord[] = [
    {
      agent_id: 'a1',
      agent_name: 'Architect',
      primary_tag: 'Architecture',
      model_used: 'M1',
      position: 0,
      status: 'valid',
      output: {
        agreements: [],
        objections: [],
        proposals: [],
        position_changes: [{ ref: 'P-001', change: 'revised', note: 'Modularized' }],
      },
      validation_error: null,
      raw_response: '{}',
      tokens_in: 1,
      tokens_out: 1,
      latency_ms: 1,
      created_at: 3000,
    },
  ];
  const round3 = applyLedgerOperations(
    'p1',
    3,
    round2.nextLedger,
    [
      {
        op: 'create',
        type: 'objection',
        text: 'Double-checking split',
        severity: 'medium',
        author: 'a2',
        target: 'P-001',
        evidence: 'Verify exports',
        fix: 'Add barrel index',
        matches: 'O-001',
      },
      {
        op: 'update',
        id: 'P-001',
        status: 'revised',
        text: 'Modularized design',
        note: 'Split into engine files',
      },
    ],
    agentsMap,
    turnWithRevision,
    3000
  );

  const o3 = round3.nextLedger.find((i) => i.id === 'O-001');
  assert.equal(o3?.raise_count, 3);
  assert.equal(o3?.position_changed_since_last_raise, true);
});

test('markUnresolvedItemsOnRunEnd flags still-open items without altering status enums', () => {
  const ledger: LedgerItemRecord[] = [
    {
      id: 'O-001',
      project_id: 'p1',
      type: 'objection',
      text: 'Open objection',
      author_agent: 'a2',
      author_name: 'Critic',
      round: 1,
      severity: 'high',
      status: 'open',
      created_at: 1,
      updated_round: 1,
    },
    {
      id: 'O-002',
      project_id: 'p1',
      type: 'objection',
      text: 'Resolved objection',
      author_agent: 'a2',
      author_name: 'Critic',
      round: 1,
      severity: 'low',
      status: 'resolved',
      created_at: 1,
      updated_round: 2,
    },
    {
      id: 'D-001',
      project_id: 'p1',
      type: 'decision',
      text: 'Active decision',
      author_agent: 'orchestrator',
      author_name: 'Orchestrator',
      round: 1,
      severity: null,
      status: 'active',
      created_at: 1,
      updated_round: 1,
    },
  ];

  const { nextLedger, unresolvedIds } = markUnresolvedItemsOnRunEnd(ledger, 3, 5000);
  assert.deepEqual(unresolvedIds, ['O-001']);
  assert.equal(nextLedger.find((i) => i.id === 'O-001')?.status, 'open');
  assert.equal(nextLedger.find((i) => i.id === 'O-001')?.unresolved, true);
  assert.equal(nextLedger.find((i) => i.id === 'O-002')?.unresolved, undefined);
  assert.equal(nextLedger.find((i) => i.id === 'D-001')?.unresolved, undefined);
});

test('raises_by_agent tracks per-agent counts separately and falls back for legacy records', () => {
  const round1 = applyLedgerOperations(
    'p1',
    1,
    [],
    [
      {
        op: 'create',
        type: 'objection',
        text: 'Missing timeout',
        severity: 'high',
        author: 'a2',
        target: null,
        evidence: 'No timeout specified',
        fix: 'Add 30s timeout',
        matches: null,
      },
    ],
    agentsMap,
    [],
    1000
  );
  assert.deepEqual(round1.nextLedger[0].raises_by_agent, { a2: 1 });

  // Echo by a different agent (a1) increments total raise_count to 2, keeps a2 at 1 and sets a1 to 1
  const round2 = applyLedgerOperations(
    'p1',
    2,
    round1.nextLedger,
    [
      {
        op: 'create',
        type: 'objection',
        text: 'Agree timeout is missing',
        severity: 'high',
        author: 'a1',
        target: null,
        evidence: 'Confirmed in spec',
        fix: 'Add timeout',
        matches: 'O-001',
      },
    ],
    agentsMap,
    [],
    2000
  );
  const echoed = round2.nextLedger.find((i) => i.id === 'O-001');
  assert.equal(echoed?.raise_count, 2);
  assert.deepEqual(echoed?.raises_by_agent, { a2: 1, a1: 1 });

  // Legacy record without raises_by_agent falls back to { [author_agent]: raise_count }
  const legacy: LedgerItemRecord = {
    ...round1.nextLedger[0],
    raises_by_agent: undefined,
    raise_count: 3,
  };
  assert.deepEqual(getRaisesByAgent(legacy), { a2: 3 });
});

test('false-deadlock guard counts repeated objection at most once per agent per round', () => {
  // Round 1: a2 creates O-001
  const round1 = applyLedgerOperations(
    'p1',
    1,
    [],
    [
      {
        op: 'create',
        type: 'objection',
        text: 'Missing timeout',
        severity: 'high',
        author: 'a2',
        target: 'P-001',
        evidence: 'No bound',
        fix: 'Add 30s timeout',
        matches: null,
      },
    ],
    agentsMap,
    [],
    1000
  );
  assert.equal(round1.nextLedger[0].raise_count, 1);
  assert.deepEqual(round1.nextLedger[0].raises_by_agent, { a2: 1 });

  // Same Round 1 again: a2 re-references O-001 (e.g. from cross-review) -> must stay at 1!
  const sameRoundRepeat = applyLedgerOperations(
    'p1',
    1,
    round1.nextLedger,
    [
      {
        op: 'create',
        type: 'objection',
        text: 'Still missing timeout',
        severity: 'high',
        author: 'a2',
        target: 'P-001',
        evidence: 'No bound',
        fix: 'Add 30s timeout',
        matches: 'O-001',
      },
    ],
    agentsMap,
    [],
    1500
  );
  assert.equal(sameRoundRepeat.nextLedger[0].raise_count, 1);
  assert.deepEqual(sameRoundRepeat.nextLedger[0].raises_by_agent, { a2: 1 });

  // Round 2: a2 repeats O-001 TWICE in one batch (normal turn + cross-review) -> counts once (2, NOT 3)
  // and a1 echoes it twice in Round 2 -> counts once (total 3, a2: 2, a1: 1)
  const round2 = applyLedgerOperations(
    'p1',
    2,
    sameRoundRepeat.nextLedger,
    [
      {
        op: 'create',
        type: 'objection',
        text: 'Timeout still missing (normal turn)',
        severity: 'high',
        author: 'a2',
        target: 'P-001',
        evidence: 'Still missing',
        fix: 'Add 30s timeout',
        matches: 'O-001',
      },
      {
        op: 'create',
        type: 'objection',
        text: 'Timeout still missing (cross-review)',
        severity: 'high',
        author: 'a2',
        target: 'P-001',
        evidence: 'Still missing',
        fix: 'Add 30s timeout',
        matches: 'O-001',
      },
      {
        op: 'create',
        type: 'objection',
        text: 'Echo normal',
        severity: 'high',
        author: 'a1',
        target: 'P-001',
        evidence: 'Agreed',
        fix: 'Add 30s timeout',
        matches: 'O-001',
      },
      {
        op: 'create',
        type: 'objection',
        text: 'Echo cross-review',
        severity: 'high',
        author: 'a1',
        target: 'P-001',
        evidence: 'Agreed',
        fix: 'Add 30s timeout',
        matches: 'O-001',
      },
    ],
    agentsMap,
    [],
    2000
  );
  const o = round2.nextLedger.find((i) => i.id === 'O-001');
  assert.equal(o?.raise_count, 3);
  assert.deepEqual(o?.raises_by_agent, { a2: 2, a1: 1 });
});

function makeTurn(
  agentId: string,
  agentName: string,
  output: NonNullable<RoundAgentOutputRecord['output']>,
  status: 'valid' | 'invalid' = 'valid'
): RoundAgentOutputRecord {
  return {
    agent_id: agentId,
    agent_name: agentName,
    primary_tag: 'Tag',
    position: 0,
    model_used: 'M1',
    tokens_in: 1,
    tokens_out: 1,
    latency_ms: 1,
    status,
    validation_error: status === 'invalid' ? 'bad json' : null,
    raw_response: '{}',
    output: status === 'valid' ? output : null,
    created_at: 1000,
  };
}

function makeRoundRecord(
  number: number,
  agentOutputs: RoundAgentOutputRecord[],
  crossReviewOutputs: RoundAgentOutputRecord[] = []
): RoundRecord {
  return {
    id: `p1:r${number}`,
    project_id: 'p1',
    number,
    summary: '',
    outcome: null,
    status: 'complete',
    step: 'complete',
    end_reason: null,
    max_rounds: 5,
    skipped_agents: [],
    next_agent_position: agentOutputs.length,
    agent_outputs: agentOutputs,
    cross_review_outputs: crossReviewOutputs,
    started_at: 1000,
    completed_at: 2000,
  };
}

test('autoAcceptAgreedProposals accepts unanimously agreed proposals and leaves partial/blocked/objections untouched', () => {
  const baseLedger: LedgerItemRecord[] = [
    {
      id: 'P-001',
      project_id: 'p1',
      type: 'proposal',
      text: 'All agree across rounds.',
      author_agent: 'a1',
      author_name: 'Architect',
      round: 1,
      severity: null,
      status: 'open',
      created_at: 100,
      updated_round: 1,
      history: [],
    },
    {
      id: 'P-002',
      project_id: 'p1',
      type: 'proposal',
      text: 'Partial agreement only.',
      author_agent: 'a1',
      author_name: 'Architect',
      round: 1,
      severity: null,
      status: 'open',
      created_at: 101,
      updated_round: 1,
      history: [],
    },
    {
      id: 'P-003',
      project_id: 'p1',
      type: 'proposal',
      text: 'Agreed earlier but blocked by open objection.',
      author_agent: 'a1',
      author_name: 'Architect',
      round: 1,
      severity: null,
      status: 'open',
      created_at: 102,
      updated_round: 1,
      history: [],
    },
    {
      id: 'P-004',
      project_id: 'p1',
      type: 'proposal',
      text: 'Agent a2 agreed in R1 then revised position in R2.',
      author_agent: 'a1',
      author_name: 'Architect',
      round: 1,
      severity: null,
      status: 'open',
      created_at: 103,
      updated_round: 1,
      history: [],
    },
    {
      id: 'O-001',
      project_id: 'p1',
      type: 'objection',
      text: 'Blocks P-003.',
      author_agent: 'a2',
      author_name: 'Critic',
      round: 2,
      severity: 'high',
      status: 'open',
      target_id: 'P-003',
      created_at: 104,
      updated_round: 2,
      history: [],
    },
  ];

  const r1 = makeRoundRecord(1, [
    makeTurn('a1', 'Architect', { agreements: [], objections: [], proposals: [], position_changes: [] }),
    makeTurn('a2', 'Critic', {
      agreements: [
        { ref: 'P-001', note: 'Agree R1' },
        { ref: 'P-002', note: 'Agree R1' },
        { ref: 'P-003', note: 'Agree R1' },
        { ref: 'P-004', note: 'Agree R1' },
      ],
      objections: [],
      proposals: [],
      position_changes: [],
    }),
    makeTurn('a3', 'Researcher', {
      agreements: [
        { ref: 'P-003', note: 'Agree R1' },
        { ref: 'P-004', note: 'Agree R1' },
      ],
      objections: [],
      proposals: [],
      position_changes: [],
    }),
  ]);

  const r2Turns = [
    makeTurn('a1', 'Architect', { agreements: [], objections: [], proposals: [], position_changes: [] }),
    makeTurn('a2', 'Critic', {
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [{ ref: 'P-004', change: 'revised', note: 'Need tweak' }],
    }),
    makeTurn('a3', 'Researcher', {
      agreements: [{ ref: 'P-001', note: 'Agree R2' }],
      objections: [],
      proposals: [],
      position_changes: [],
    }),
  ];

  const res = autoAcceptAgreedProposals(baseLedger, 2, [r1], r2Turns, 5000);
  assert.deepEqual(res.acceptedProposalIds, ['P-001']);
  const p1 = res.nextLedger.find((i) => i.id === 'P-001');
  assert.equal(p1?.status, 'accepted');
  assert.equal(p1?.updated_round, 2);
  assert.ok(p1?.history?.some((h) => h.note === 'accepted: all agents agreed (round 2)'));
  assert.equal(res.nextLedger.find((i) => i.id === 'P-002')?.status, 'open');
  assert.equal(res.nextLedger.find((i) => i.id === 'P-003')?.status, 'open');
  assert.equal(res.nextLedger.find((i) => i.id === 'P-004')?.status, 'open');
  assert.equal(res.nextLedger.find((i) => i.id === 'O-001')?.status, 'open');
});

test('ensureObjectionCoverage creates a missed objection once and skips merged or already-created ones', () => {
  const existingObj: LedgerItemRecord = {
    id: 'O-001',
    project_id: 'p1',
    type: 'objection',
    text: 'Existing timeout objection',
    author_agent: 'a2',
    author_name: 'Critic',
    round: 1,
    severity: 'high',
    status: 'open',
    target_id: 'P-001',
    raise_count: 2,
    raises_by_agent: { a2: 2 },
    position_changed_by_agent: { a2: false },
    last_raised_round: 2,
    created_at: 100,
    updated_round: 2,
    history: [],
  };

  const turns: RoundAgentOutputRecord[] = [
    makeTurn('a2', 'Critic', {
      agreements: [],
      objections: [
        // Covered by merge into O-001
        {
          target: 'P-001',
          text: 'Existing timeout objection',
          severity: 'high',
          evidence: 'Still open',
          fix: 'Add 30s timeout',
          repeats: 'O-001',
        },
        // Missed by orchestrator (repeated identically in cross-review below!)
        {
          target: 'P-002',
          text: 'Researcher cost gap missing baseline estimate',
          severity: 'medium',
          evidence: 'No figure provided',
          fix: 'Add estimated weekly range',
          repeats: null,
        },
      ],
      proposals: [],
      position_changes: [],
    }),
    // Duplicate of same missed objection in cross-review phase
    makeTurn('a2', 'Critic', {
      agreements: [],
      objections: [
        {
          target: 'P-002',
          text: 'Researcher cost gap missing baseline estimate',
          severity: 'medium',
          evidence: 'No figure provided',
          fix: 'Add estimated weekly range',
          repeats: null,
        },
      ],
      proposals: [],
      position_changes: [],
    }),
  ];

  const targetProp: LedgerItemRecord = {
    id: 'P-002',
    project_id: 'p1',
    type: 'proposal',
    text: 'Initial researcher cost proposal',
    author_agent: 'a1',
    author_name: 'Architect',
    round: 1,
    severity: null,
    status: 'open',
    created_at: 100,
    updated_round: 1,
    history: [],
  };

  const cov = ensureObjectionCoverage(
    'p1',
    2,
    [existingObj, targetProp],
    [],
    agentsMap,
    turns,
    { mergedObjections: ['O-001'], appliedCreates: [] },
    9999
  );
  assert.deepEqual(cov.addedIds, ['O-002']);
  assert.equal(cov.addedObjections.length, 1);
  assert.equal(cov.addedObjections[0].severity, 'medium');
  assert.ok(cov.note?.includes('O-002'));
  const created = cov.nextLedger.find((i) => i.id === 'O-002');
  assert.equal(created?.author_agent, 'a2');
  assert.equal(created?.target_id, 'P-002');
  assert.equal(created?.evidence, 'No figure provided');
  assert.equal(created?.fix, 'Add estimated weekly range');
  assert.equal(cov.nextLedger.length, 3);
});

test('autoAcceptAgreedProposals handles invalid current-round turns, silent agents, and objection stance with no ledger item', () => {
  const proposals: LedgerItemRecord[] = [
    {
      id: 'P-001',
      project_id: 'p1',
      type: 'proposal',
      text: 'All valid agents agreed (a2 valid in R1, invalid in R2).',
      author_agent: 'a1',
      author_name: 'Architect',
      round: 1,
      severity: null,
      status: 'open',
      created_at: 100,
      updated_round: 1,
      history: [],
    },
    {
      id: 'P-002',
      project_id: 'p1',
      type: 'proposal',
      text: 'Agent a2 valid in R1 objected without ledger item, invalid in R2.',
      author_agent: 'a1',
      author_name: 'Architect',
      round: 1,
      severity: null,
      status: 'open',
      created_at: 101,
      updated_round: 1,
      history: [],
    },
    {
      id: 'P-003',
      project_id: 'p1',
      type: 'proposal',
      text: 'Agent a3 remained silent.',
      author_agent: 'a1',
      author_name: 'Architect',
      round: 1,
      severity: null,
      status: 'open',
      created_at: 102,
      updated_round: 1,
      history: [],
    },
  ];

  const r1 = makeRoundRecord(1, [
    makeTurn('a1', 'Architect', { agreements: [], objections: [], proposals: [], position_changes: [] }),
    makeTurn('a2', 'Critic', {
      agreements: [
        { ref: 'P-001', note: 'Agree R1' },
        { ref: 'P-003', note: 'Agree R1' },
      ],
      objections: [
        {
          target: 'P-002',
          text: 'Unrecorded objection stance.',
          severity: 'high',
          evidence: 'Gap.',
          fix: 'Fix.',
          repeats: null,
        },
      ],
      proposals: [],
      position_changes: [],
    }),
    makeTurn('a3', 'Researcher', {
      agreements: [
        { ref: 'P-001', note: 'Agree R1' },
        { ref: 'P-002', note: 'Agree R1' },
      ],
      objections: [],
      proposals: [],
      position_changes: [],
    }),
  ]);

  const r2Turns = [
    makeTurn('a1', 'Architect', { agreements: [], objections: [], proposals: [], position_changes: [] }),
    // a2 is invalid in R2 -> keeps latest valid stance from R1!
    makeTurn('a2', 'Critic', { agreements: [], objections: [], proposals: [], position_changes: [] }, 'invalid'),
    makeTurn('a3', 'Researcher', {
      agreements: [{ ref: 'P-001', note: 'Re-agree R2' }],
      objections: [],
      proposals: [],
      position_changes: [],
    }),
  ];

  const res = autoAcceptAgreedProposals(proposals, 2, [r1], r2Turns, 5000);
  assert.deepEqual(res.acceptedProposalIds, ['P-001']);
  assert.equal(res.nextLedger.find((i) => i.id === 'P-001')?.status, 'accepted');
  assert.equal(
    res.nextLedger.find((i) => i.id === 'P-002')?.status,
    'open',
    'Unrecorded objection stance from R1 must block acceptance even when a2 turn is invalid in R2'
  );
  assert.equal(
    res.nextLedger.find((i) => i.id === 'P-003')?.status,
    'open',
    'Silent agent a3 must keep P-003 open'
  );
});

test('ensureObjectionCoverage is idempotent, skips merged repeats, and keeps distinct same-target objections', () => {
  const existingObj: LedgerItemRecord = {
    id: 'O-001',
    project_id: 'p1',
    type: 'objection',
    text: 'Timeout missing',
    author_agent: 'a2',
    author_name: 'Critic',
    round: 1,
    severity: 'high',
    status: 'open',
    target_id: 'P-001',
    raise_count: 2,
    raises_by_agent: { a2: 2 },
    position_changed_by_agent: { a2: false },
    last_raised_round: 2,
    created_at: 100,
    updated_round: 2,
    history: [
      {
        round: 2,
        action: 'merged_raise',
        status: 'open',
        note: 'Re-raised by Critic (agent raise #2, total #2, position changed: no)',
        at: 200,
      },
    ],
  };

  const turns: RoundAgentOutputRecord[] = [
    makeTurn('a2', 'Critic', {
      agreements: [],
      objections: [
        // Already merged into O-001 (structured raise recorded in R2)
        {
          target: 'P-001',
          text: 'Timeout missing still',
          severity: 'high',
          evidence: 'Unchanged.',
          fix: 'Add 30s timeout.',
          repeats: 'O-001',
        },
        // Distinct objection #1 on P-001 (covered by orchestrator op below)
        {
          target: 'P-001',
          text: 'Retry backoff is unbounded',
          severity: 'medium',
          evidence: 'Could spike load.',
          fix: 'Add exponential backoff cap.',
          repeats: null,
        },
        // Distinct objection #2 on P-001 (missed by orchestrator — must NOT be swallowed by #1!)
        {
          target: 'P-001',
          text: 'Circuit breaker threshold is undefined',
          severity: 'high',
          evidence: 'Cascading failures possible.',
          fix: 'Trip after 5 consecutive failures.',
          repeats: null,
        },
      ],
      proposals: [],
      position_changes: [],
    }),
  ];

  const ops = [
    {
      op: 'create' as const,
      type: 'objection' as const,
      text: 'Retry backoff is unbounded',
      severity: 'medium' as const,
      author: 'a2',
      target: 'P-001',
      evidence: 'Could spike load.',
      fix: 'Add exponential backoff cap.',
      matches: null,
    },
  ];

  const applied = applyLedgerOperations('p1', 2, [existingObj], ops, agentsMap, turns, 300);
  const firstRun = ensureObjectionCoverage(
    'p1',
    2,
    applied.nextLedger,
    ops,
    agentsMap,
    turns,
    applied,
    301
  );
  assert.deepEqual(firstRun.addedIds, ['O-003']);
  assert.equal(
    firstRun.nextLedger.find((i) => i.id === 'O-003')?.text,
    'Circuit breaker threshold is undefined'
  );

  // Running a SECOND time on the exact same round with empty appliedResult creates NOTHING new (idempotent)
  const secondRun = ensureObjectionCoverage(
    'p1',
    2,
    firstRun.nextLedger,
    [],
    agentsMap,
    turns,
    { mergedObjections: [], appliedCreates: [] },
    302
  );
  assert.deepEqual(secondRun.addedIds, []);
  assert.equal(secondRun.note, null);
  assert.equal(secondRun.nextLedger.length, firstRun.nextLedger.length);
});

test('ensureObjectionCoverage dedupes when existing item has no target and backfills target_id idempotently', () => {
  const existingNoTarget: LedgerItemRecord = {
    id: 'O-001',
    project_id: 'p1',
    type: 'objection',
    text: 'Cooking time estimate exceeds 30 minutes.',
    author_agent: 'a2',
    author_name: 'Critic',
    target_id: null,
    round: 1,
    severity: 'high',
    status: 'open',
    raise_count: 1,
    raises_by_agent: { a2: 1 },
    position_changed_since_last_raise: false,
    position_changed_by_agent: { a2: false },
    created_at: 100,
    updated_round: 1,
    history: [
      {
        round: 1,
        action: 'created',
        status: 'open',
        note: 'Initial objection',
        at: 100,
      },
    ],
  };

  const turns: RoundAgentOutputRecord[] = [
    makeTurn('a2', 'Critic', {
      agreements: [],
      objections: [
        {
          target: 'P-001',
          text: 'Cooking time estimate exceeds 30 minutes.',
          severity: 'high',
          evidence: 'Prep + simmer takes ~50 minutes.',
          fix: 'Use pre-cooked grains or simplify steps.',
          repeats: null,
        },
        {
          target: 'P-001',
          text: 'Protein per meal falls below 25g target.',
          severity: 'medium',
          evidence: 'Current portions yield ~18g.',
          fix: 'Add beans or tofu.',
          repeats: null,
        },
      ],
      proposals: [],
      position_changes: [],
    }),
  ];

  const targetProp: LedgerItemRecord = {
    id: 'P-001',
    project_id: 'p1',
    type: 'proposal',
    text: 'Meal plan schedule',
    author_agent: 'a1',
    author_name: 'Architect',
    round: 1,
    severity: null,
    status: 'open',
    created_at: 100,
    updated_round: 1,
    history: [],
  };

  const firstRun = ensureObjectionCoverage(
    'p1',
    2,
    [existingNoTarget, targetProp],
    [],
    agentsMap,
    turns,
    { mergedObjections: [], appliedCreates: [] },
    200
  );

  assert.deepEqual(firstRun.addedIds, ['O-002']);
  assert.equal(firstRun.nextLedger.length, 3);
  assert.equal(firstRun.nextLedger.find((i) => i.id === 'O-001')?.target_id, 'P-001');
  assert.equal(firstRun.nextLedger.find((i) => i.id === 'O-002')?.target_id, 'P-001');

  const secondRun = ensureObjectionCoverage(
    'p1',
    2,
    firstRun.nextLedger,
    [],
    agentsMap,
    turns,
    { mergedObjections: [], appliedCreates: [] },
    201
  );
  assert.deepEqual(secondRun.addedIds, []);
  assert.equal(secondRun.nextLedger.length, 3);
});

test('non-author withdrawal on an objection is ignored for status, adds history note, and does not count as a deadlock response', () => {
  const existingObj: LedgerItemRecord = {
    id: 'O-001',
    project_id: 'p1',
    type: 'objection',
    text: 'Cooking time estimate exceeds 30 minutes.',
    author_agent: 'a2',
    author_name: 'Critic',
    target_id: 'P-001',
    round: 1,
    severity: 'high',
    status: 'open',
    raise_count: 2,
    raises_by_agent: { a2: 2 },
    position_changed_since_last_raise: false,
    position_changed_by_agent: { a2: false },
    created_at: 100,
    updated_round: 2,
    history: [
      {
        round: 1,
        action: 'created',
        status: 'open',
        note: 'Initial objection',
        at: 100,
      },
      {
        round: 2,
        action: 'merged_raise',
        status: 'open',
        note: 'Re-raised by Critic (agent raise #2, total #2, position changed: no)',
        at: 200,
      },
    ],
  };

  const nonAuthorTurn = makeTurn('a1', 'Architect', {
    agreements: [],
    objections: [],
    proposals: [],
    position_changes: [
      {
        ref: 'O-001',
        change: 'withdrawn',
        note: 'Withdrawing my original budget objection',
      },
    ],
  });

  const applied = applyLedgerOperations(
    'p1',
    2,
    [existingObj],
    [
      {
        op: 'update',
        id: 'O-001',
        status: 'withdrawn',
        text: null,
        note: 'Analyst withdrew O-001',
      },
    ],
    agentsMap,
    [nonAuthorTurn],
    250
  );

  const o1After = applied.nextLedger.find((i) => i.id === 'O-001');
  assert.ok(o1After);
  assert.equal(o1After.status, 'open');
  assert.ok(
    (o1After.history ?? []).some((h) => h.note === 'withdrawal ignored: not raised by Architect')
  );
  assert.ok(applied.rejectedOps.length > 0);
  assert.deepEqual(getAwaitingResponseObjections('a1', [o1After], [nonAuthorTurn]), []);
  assert.equal(
    evaluateExit([o1After], [makeRoundRecord(2, [nonAuthorTurn])], 2, 5).reason,
    'early_exit'
  );
  assert.deepEqual(
    evaluateExit([o1After], [makeRoundRecord(2, [nonAuthorTurn])], 2, 5).deadlockedObjectionIds,
    []
  );

  // Author withdrawal plus Orchestrator update transitions O-001 to withdrawn
  const authorTurn = makeTurn('a2', 'Critic', {
    agreements: [],
    objections: [],
    proposals: [],
    position_changes: [
      {
        ref: 'O-001',
        change: 'withdrawn',
        note: 'Prep step simplified, withdrawing concern',
      },
    ],
  });

  const authorApplied = applyLedgerOperations(
    'p1',
    3,
    [o1After],
    [
      {
        op: 'update',
        id: 'O-001',
        status: 'withdrawn',
        text: null,
        note: 'Critic withdrew O-001',
      },
    ],
    agentsMap,
    [authorTurn],
    300
  );

  assert.equal(authorApplied.nextLedger.find((i) => i.id === 'O-001')?.status, 'withdrawn');
});

test('ensureObjectionCoverage pairs reworded Orchestrator create op by author, target, and severity', () => {
  const turns = [
    makeTurn('a2', 'Critic', {
      agreements: [],
      objections: [
        {
          target: 'P-001',
          text: 'Weeknight cooking time exceeds thirty minutes once prep and cleanup are included.',
          severity: 'high',
          evidence: 'Timed recipe run',
          fix: 'Simplify prep',
          repeats: null,
        },
      ],
      proposals: [],
      position_changes: [],
    }),
  ];

  const ops = [
    {
      op: 'create' as const,
      type: 'objection' as const,
      text: 'Cooking time exceeds 30 min',
      author: 'a2',
      target: 'P-001',
      severity: 'high' as const,
      matches: null,
      evidence: '',
      fix: '',
    },
  ];

  const applied = applyLedgerOperations('p1', 1, [], ops, agentsMap, turns, 100);
  const firstRun = ensureObjectionCoverage(
    'p1',
    1,
    applied.nextLedger,
    ops,
    agentsMap,
    turns,
    { mergedObjections: applied.mergedObjections, appliedCreates: applied.appliedCreates },
    101
  );

  assert.deepEqual(firstRun.addedIds, []);
  assert.equal(firstRun.nextLedger.length, 1);
  assert.equal(firstRun.nextLedger[0].text, 'Cooking time exceeds 30 min');

  const secondWithOps = ensureObjectionCoverage(
    'p1',
    1,
    firstRun.nextLedger,
    ops,
    agentsMap,
    turns,
    { mergedObjections: applied.mergedObjections, appliedCreates: applied.appliedCreates },
    102
  );
  assert.deepEqual(secondWithOps.addedIds, []);
  assert.equal(secondWithOps.nextLedger.length, 1);

  const secondEmptyOps = ensureObjectionCoverage(
    'p1',
    1,
    firstRun.nextLedger,
    [],
    agentsMap,
    turns,
    { mergedObjections: [], appliedCreates: [] },
    103
  );
  assert.deepEqual(secondEmptyOps.addedIds, []);
  assert.equal(secondEmptyOps.nextLedger.length, 1);
});

test('ensureObjectionCoverage consumes paired create op once when agent raises two objections on same target and severity', () => {
  const turns = [
    makeTurn('a2', 'Critic', {
      agreements: [],
      objections: [
        {
          target: 'P-001',
          text: 'Weeknight cooking time exceeds thirty minutes once prep is counted.',
          severity: 'high',
          evidence: '',
          fix: '',
          repeats: null,
        },
        {
          target: 'P-001',
          text: 'Grocery cost exceeds the weekly household budget.',
          severity: 'high',
          evidence: '',
          fix: '',
          repeats: null,
        },
      ],
      proposals: [],
      position_changes: [],
    }),
  ];

  const ops = [
    {
      op: 'create' as const,
      type: 'objection' as const,
      text: 'Cooking time too long',
      author: 'a2',
      target: 'P-001',
      severity: 'high' as const,
      matches: null,
      evidence: '',
      fix: '',
    },
  ];

  const applied = applyLedgerOperations('p1', 1, [], ops, agentsMap, turns, 100);
  const firstRun = ensureObjectionCoverage(
    'p1',
    1,
    applied.nextLedger,
    ops,
    agentsMap,
    turns,
    { mergedObjections: applied.mergedObjections, appliedCreates: applied.appliedCreates },
    101
  );

  assert.deepEqual(firstRun.addedIds, ['O-002']);
  assert.equal(firstRun.nextLedger.length, 2);
  assert.equal(firstRun.nextLedger.find((i) => i.id === 'O-001')?.text, 'Cooking time too long');
  assert.equal(
    firstRun.nextLedger.find((i) => i.id === 'O-002')?.text,
    'Grocery cost exceeds the weekly household budget.'
  );

  const secondRun = ensureObjectionCoverage(
    'p1',
    1,
    firstRun.nextLedger,
    ops,
    agentsMap,
    turns,
    { mergedObjections: applied.mergedObjections, appliedCreates: applied.appliedCreates },
    102
  );
  assert.deepEqual(secondRun.addedIds, []);
  assert.equal(secondRun.nextLedger.length, 2);
});

test('ensureObjectionCoverage does not pair when severity or author differs, and handles null wildcard target rule', () => {
  const diffSeverityAndAuthorTurns = [
    makeTurn('a2', 'Critic', {
      agreements: [],
      objections: [
        {
          target: 'P-001',
          text: 'Reworded concern with high severity',
          severity: 'high',
          evidence: '',
          fix: '',
          repeats: null,
        },
      ],
      proposals: [],
      position_changes: [],
    }),
  ];

  const ops = [
    {
      op: 'create' as const,
      type: 'objection' as const,
      text: 'Short note medium',
      author: 'a2',
      target: 'P-001',
      severity: 'medium' as const,
      matches: null,
      evidence: '',
      fix: '',
    },
    {
      op: 'create' as const,
      type: 'objection' as const,
      text: 'Short note other author',
      author: 'a1',
      target: 'P-001',
      severity: 'high' as const,
      matches: null,
      evidence: '',
      fix: '',
    },
  ];

  const applied = applyLedgerOperations('p1', 1, [], ops, agentsMap, diffSeverityAndAuthorTurns, 100);
  const res = ensureObjectionCoverage(
    'p1',
    1,
    applied.nextLedger,
    ops,
    agentsMap,
    diffSeverityAndAuthorTurns,
    { mergedObjections: applied.mergedObjections, appliedCreates: applied.appliedCreates },
    101
  );
  assert.deepEqual(res.addedIds, ['O-003']);

  // Wildcard: op.target = null pairs with obj.target = 'P-001'
  const wildcardTurns = [
    makeTurn('a2', 'Critic', {
      agreements: [],
      objections: [
        {
          target: 'P-001',
          text: 'Detailed phrasing of the prep bottleneck',
          severity: 'medium',
          evidence: '',
          fix: '',
          repeats: null,
        },
      ],
      proposals: [],
      position_changes: [],
    }),
  ];
  const wildcardOps = [
    {
      op: 'create' as const,
      type: 'objection' as const,
      text: 'Prep bottleneck',
      author: 'a2',
      target: null,
      severity: 'medium' as const,
      matches: null,
      evidence: '',
      fix: '',
    },
  ];
  const wildcardApplied = applyLedgerOperations('p1', 1, [], wildcardOps, agentsMap, wildcardTurns, 200);
  const wildcardRes = ensureObjectionCoverage(
    'p1',
    1,
    wildcardApplied.nextLedger,
    wildcardOps,
    agentsMap,
    wildcardTurns,
    { mergedObjections: wildcardApplied.mergedObjections, appliedCreates: wildcardApplied.appliedCreates },
    201
  );
  assert.deepEqual(wildcardRes.addedIds, []);
  assert.equal(wildcardRes.nextLedger.length, 1);

  // Both null: must NOT pair
  const bothNullTurns = [
    makeTurn('a2', 'Critic', {
      agreements: [],
      objections: [
        {
          target: '',
          text: 'Completely separate general risk about vendor lock-in',
          severity: 'medium',
          evidence: '',
          fix: '',
          repeats: null,
        },
      ],
      proposals: [],
      position_changes: [],
    }),
  ];
  const bothNullOps = [
    {
      op: 'create' as const,
      type: 'objection' as const,
      text: 'Different general concern',
      author: 'a2',
      target: null,
      severity: 'medium' as const,
      matches: null,
      evidence: '',
      fix: '',
    },
  ];
  const bothNullApplied = applyLedgerOperations('p1', 1, [], bothNullOps, agentsMap, bothNullTurns, 300);
  const bothNullRes = ensureObjectionCoverage(
    'p1',
    1,
    bothNullApplied.nextLedger,
    bothNullOps,
    agentsMap,
    bothNullTurns,
    { mergedObjections: bothNullApplied.mergedObjections, appliedCreates: bothNullApplied.appliedCreates },
    301
  );
  assert.deepEqual(bothNullRes.addedIds, ['O-002']);
  assert.equal(bothNullRes.nextLedger.length, 2);
});

test('ensureProposalCoverage creates consensus proposal from >=2 distinct agents, skips singles/existing, caps at 2, and is idempotent', () => {
  const existingAccepted: LedgerItemRecord = {
    id: 'P-001',
    project_id: 'p1',
    type: 'proposal',
    text: 'Batch cook grains on Sunday afternoon',
    author_agent: 'a1',
    author_name: 'Architect',
    round: 1,
    severity: null,
    status: 'accepted',
    target_id: null,
    created_at: 50,
    updated_round: 1,
    history: [],
  };

  const turns = [
    makeTurn('a1', 'Architect', {
      agreements: [],
      objections: [],
      proposals: [
        { text: 'Use one-pot or pressure-cooker methods for weeknights', rationale: 'Saves time', revises: null },
        { text: 'Batch cook grains on Sunday', rationale: 'Already accepted', revises: null },
        { text: 'Add a solo suggestion only Architect wants', rationale: 'Single agent', revises: null },
        { text: 'Freeze marinated chicken packs ahead of Monday', rationale: 'Prep speed', revises: null },
        { text: 'Rotate seasonal root vegetables for lower cost', rationale: 'Budget', revises: null },
      ],
      position_changes: [],
    }),
    makeTurn('a1', 'Architect', {
      agreements: [],
      objections: [],
      proposals: [
        { text: 'Add a solo suggestion only Architect wants', rationale: 'Repeated by same agent', revises: null },
      ],
      position_changes: [],
    }),
    makeTurn('a2', 'Critic', {
      agreements: [],
      objections: [],
      proposals: [
        { text: 'Use pressure-cooker or one-pot meals for weeknights', rationale: 'Less cleanup', revises: null },
        { text: 'Batch cook grains Sunday afternoon', rationale: 'Duplicate of P-001', revises: null },
        { text: 'Freeze marinated chicken packs before Monday', rationale: 'Faster dinner', revises: null },
        { text: 'Rotate seasonal root vegetables for lower grocery cost', rationale: 'Saves money', revises: null },
      ],
      position_changes: [],
    }),
  ];

  const firstRun = ensureProposalCoverage('p1', 2, [existingAccepted], agentsMap, turns, 500);
  assert.deepEqual(firstRun.addedIds, ['P-002', 'P-003']);
  assert.ok(firstRun.note?.includes('P-002'));
  assert.ok(firstRun.note?.includes('P-003'));

  const p2 = firstRun.nextLedger.find((i) => i.id === 'P-002');
  assert.ok(p2);
  assert.equal(p2.status, 'open');
  assert.equal(p2.text, 'Use one-pot or pressure-cooker methods for weeknights');
  assert.equal(p2.author_agent, 'a1');
  assert.deepEqual(p2.implicit_agreed_by, ['a1', 'a2']);
  assert.equal(
    p2.history?.[0]?.note,
    'Added automatically from consensus suggestion (agents: Architect, Critic) (round 2)'
  );

  // Re-running on an already-recorded consensus cluster creates nothing
  const rerunWithOnlyFirstCluster = ensureProposalCoverage(
    'p1',
    2,
    firstRun.nextLedger,
    agentsMap,
    turns.map((t) => ({
      ...t,
      output: t.output
        ? {
            ...t.output,
            proposals: t.output.proposals.filter((p) => p.text.includes('one-pot')),
          }
        : null,
    })),
    501
  );
  assert.deepEqual(rerunWithOnlyFirstCluster.addedIds, []);
  assert.equal(rerunWithOnlyFirstCluster.note, null);
});

test('autoAcceptAgreedProposals honors implicit_agreed_by, blocks on silent 3rd agent, and blocks on explicit objection', () => {
  const consensusProposal: LedgerItemRecord = {
    id: 'P-002',
    project_id: 'p1',
    type: 'proposal',
    text: 'Use one-pot or pressure-cooker methods for weeknights',
    author_agent: 'a1',
    author_name: 'Architect',
    round: 2,
    severity: null,
    status: 'open',
    target_id: null,
    implicit_agreed_by: ['a1', 'a2'],
    created_at: 200,
    updated_round: 2,
    history: [],
  };

  const twoAgentTurns = [
    makeTurn('a1', 'Architect', { agreements: [], objections: [], proposals: [], position_changes: [] }),
    makeTurn('a2', 'Critic', { agreements: [], objections: [], proposals: [], position_changes: [] }),
  ];

  const acceptedTwo = autoAcceptAgreedProposals([consensusProposal], 2, [], twoAgentTurns, 250);
  assert.deepEqual(acceptedTwo.acceptedProposalIds, ['P-002']);
  assert.equal(acceptedTwo.nextLedger[0].status, 'accepted');

  // With a silent 3rd valid agent, proposal must remain open
  const threeAgentTurns = [
    ...twoAgentTurns,
    makeTurn('a3', 'Researcher', { agreements: [], objections: [], proposals: [], position_changes: [] }),
  ];
  const blockedBySilent = autoAcceptAgreedProposals(
    [consensusProposal],
    2,
    [],
    threeAgentTurns,
    260
  );
  assert.deepEqual(blockedBySilent.acceptedProposalIds, []);
  assert.equal(blockedBySilent.nextLedger[0].status, 'open');

  // Explicit objection from an implicitly agreed agent always blocks acceptance
  const objectedTurns = [
    makeTurn('a1', 'Architect', { agreements: [], objections: [], proposals: [], position_changes: [] }),
    makeTurn('a2', 'Critic', {
      agreements: [],
      objections: [
        {
          target: 'P-002',
          text: 'Pressure cooker is not available in the kitchen.',
          severity: 'medium',
          evidence: '',
          fix: '',
          repeats: null,
        },
      ],
      proposals: [],
      position_changes: [],
    }),
  ];
  const blockedByObjection = autoAcceptAgreedProposals(
    [consensusProposal],
    2,
    [],
    objectedTurns,
    270
  );
  assert.deepEqual(blockedByObjection.acceptedProposalIds, []);
  assert.equal(blockedByObjection.nextLedger[0].status, 'open');
});

test('unanimous requirement-change proposal stays open with one-time history note while normal unanimous proposal is accepted', () => {
  const ops = [
    {
      op: 'create' as const,
      type: 'proposal' as const,
      text: 'REQUIREMENT CHANGE: Increase weekly grocery budget from 1,500 to 2,200 rupees.',
      author: 'a1',
      target: null,
      severity: null,
      evidence: '',
      fix: '',
      matches: null,
    },
    {
      op: 'create' as const,
      type: 'proposal' as const,
      text: 'Batch cook lentils on Sunday to cut weekday prep time.',
      author: 'a1',
      target: null,
      severity: null,
      evidence: '',
      fix: '',
      matches: null,
    },
  ];

  const turns = [
    makeTurn('a1', 'Architect', { agreements: [], objections: [], proposals: [], position_changes: [] }),
    makeTurn('a2', 'Critic', {
      agreements: [
        { ref: 'P-001', note: 'Agree to raise budget' },
        { ref: 'P-002', note: 'Agree to batch cook' },
      ],
      objections: [],
      proposals: [],
      position_changes: [],
    }),
    makeTurn('a3', 'Researcher', {
      agreements: [
        { ref: 'P-001', note: 'Confirmed' },
        { ref: 'P-002', note: 'Confirmed' },
      ],
      objections: [],
      proposals: [],
      position_changes: [],
    }),
  ];

  const applied = applyLedgerOperations('p1', 2, [], ops, agentsMap, turns, 100);
  const p1Created = applied.nextLedger.find((i) => i.id === 'P-001');
  const p2Created = applied.nextLedger.find((i) => i.id === 'P-002');
  assert.equal(p1Created?.requires_user_approval, true);
  assert.equal(p2Created?.requires_user_approval, undefined);

  const firstPass = autoAcceptAgreedProposals(applied.nextLedger, 2, [], turns, 200);
  assert.deepEqual(firstPass.acceptedProposalIds, ['P-002']);
  assert.deepEqual(firstPass.needsUserApprovalIds, ['P-001']);

  const p1After1 = firstPass.nextLedger.find((i) => i.id === 'P-001');
  const p2After1 = firstPass.nextLedger.find((i) => i.id === 'P-002');
  assert.equal(p1After1?.status, 'open');
  assert.equal(p1After1?.requires_user_approval, true);
  assert.equal(p2After1?.status, 'accepted');
  assert.equal(
    (p1After1?.history ?? []).filter((h) => h.note === NEEDS_USER_APPROVAL_HISTORY_NOTE).length,
    1
  );

  // Re-running autoAcceptAgreedProposals does not duplicate the history note
  const secondPass = autoAcceptAgreedProposals(firstPass.nextLedger, 3, [], turns, 300);
  const p1After2 = secondPass.nextLedger.find((i) => i.id === 'P-001');
  assert.equal(p1After2?.status, 'open');
  assert.equal(
    (p1After2?.history ?? []).filter((h) => h.note === NEEDS_USER_APPROVAL_HISTORY_NOTE).length,
    1
  );
});

test('enforceRequirementChangeApprovalFlags restores flag when Orchestrator strips REQUIREMENT CHANGE prefix', () => {
  const turns = [
    makeTurn('a1', 'Architect', {
      agreements: [],
      objections: [],
      proposals: [
        {
          text: 'requirement change: Increase weekly grocery budget from 1500 to 2200 rupees',
          rationale: 'Protein costs more',
          revises: null,
        },
      ],
      position_changes: [],
    }),
    makeTurn('a2', 'Critic', {
      agreements: [
        { ref: 'P-001', note: 'Agree' },
        { ref: 'P-002', note: 'Agree' },
      ],
      objections: [],
      proposals: [],
      position_changes: [],
    }),
  ];

  // Orchestrator dropped the prefix on P-001, created unrelated P-002, and same-text P-003 under a different author
  const ops = [
    {
      op: 'create' as const,
      type: 'proposal' as const,
      text: 'Increase weekly grocery budget from 1500 to 2200 rupees',
      author: 'a1',
      target: null,
      severity: null,
      evidence: '',
      fix: '',
      matches: null,
    },
    {
      op: 'create' as const,
      type: 'proposal' as const,
      text: 'Use stainless steel storage boxes for meal prep',
      author: 'a1',
      target: null,
      severity: null,
      evidence: '',
      fix: '',
      matches: null,
    },
    {
      op: 'create' as const,
      type: 'proposal' as const,
      text: 'Increase weekly grocery budget from 1500 to 2200 rupees',
      author: 'a2',
      target: null,
      severity: null,
      evidence: '',
      fix: '',
      matches: null,
    },
  ];

  const applied = applyLedgerOperations('p1', 2, [], ops, agentsMap, turns, 100);
  const flagged = enforceRequirementChangeApprovalFlags(2, applied.nextLedger, turns);

  assert.deepEqual(flagged.flaggedIds, ['P-001']);
  assert.equal(flagged.nextLedger.find((i) => i.id === 'P-001')?.requires_user_approval, true);
  assert.equal(flagged.nextLedger.find((i) => i.id === 'P-002')?.requires_user_approval, undefined);
  assert.equal(flagged.nextLedger.find((i) => i.id === 'P-003')?.requires_user_approval, undefined);

  const autoAccepted = autoAcceptAgreedProposals(flagged.nextLedger, 2, [], turns, 200);
  assert.equal(autoAccepted.nextLedger.find((i) => i.id === 'P-001')?.status, 'open');
  assert.equal(autoAccepted.nextLedger.find((i) => i.id === 'P-002')?.status, 'accepted');
});

test('open requires_user_approval proposal does not block early_exit and is listed in end-of-run unresolved items', () => {
  const reqChangeProposal: LedgerItemRecord = {
    id: 'P-004',
    project_id: 'p1',
    type: 'proposal',
    text: 'REQUIREMENT CHANGE: Raise weekly budget from 1,500 to 2,200 rupees.',
    author_agent: 'a1',
    author_name: 'Architect',
    round: 2,
    severity: null,
    status: 'open',
    requires_user_approval: true,
    created_at: 100,
    updated_round: 2,
    history: [],
  };
  const round2 = makeRoundRecord(2, [
    makeTurn('a1', 'Architect', { agreements: [], objections: [], proposals: [], position_changes: [] }),
    makeTurn('a2', 'Critic', { agreements: [], objections: [], proposals: [], position_changes: [] }),
  ]);

  const exitRes = evaluateExit([reqChangeProposal], [round2], 2, 5, {
    blockOnOpenItems: true,
  });
  assert.equal(exitRes.end, true);
  assert.equal(exitRes.reason, 'early_exit');

  const unresolved = markUnresolvedItemsOnRunEnd([reqChangeProposal], 2, 300);
  assert.deepEqual(unresolved.unresolvedIds, ['P-004']);
  assert.equal(unresolved.nextLedger[0].unresolved, true);
  assert.equal(unresolved.nextLedger[0].status, 'open');
});

test('checkSummaryLedgerConsistency flags mismatched closing claims without mutating ledger status', () => {
  const openObj: LedgerItemRecord = {
    id: 'O-001',
    project_id: 'p1',
    type: 'objection',
    text: 'Cooking time exceeds 45 minutes',
    author_agent: 'a2',
    author_name: 'Critic',
    round: 1,
    severity: 'high',
    status: 'open',
    created_at: 100,
    updated_round: 1,
    history: [{ round: 1, action: 'created', status: 'open', note: 'raised', at: 100 }],
  };
  const resolvedObj: LedgerItemRecord = {
    id: 'O-002',
    project_id: 'p1',
    type: 'objection',
    text: 'Duplicate concern',
    author_agent: 'a2',
    author_name: 'Critic',
    round: 1,
    severity: 'low',
    status: 'resolved',
    created_at: 100,
    updated_round: 2,
    history: [
      { round: 1, action: 'created', status: 'open', note: 'raised', at: 100 },
      { round: 2, action: 'updated', status: 'resolved', note: 'resolved', at: 200 },
    ],
  };
  const openObj3: LedgerItemRecord = {
    id: 'O-003',
    project_id: 'p1',
    type: 'objection',
    text: 'Prep checklist incomplete',
    author_agent: 'a1',
    author_name: 'Architect',
    round: 2,
    severity: 'medium',
    status: 'open',
    created_at: 150,
    updated_round: 2,
    history: [{ round: 2, action: 'created', status: 'open', note: 'raised', at: 150 }],
  };

  // 1) Mismatch: summary says O-001 resolved, ledger shows open
  const mismatch = checkSummaryLedgerConsistency(
    'O-001 was resolved after the team agreed on one-pot recipes.',
    [openObj, resolvedObj]
  );
  assert.equal(mismatch, 'Summary says O-001 resolved but ledger shows open');
  assert.equal(openObj.status, 'open');

  // 2) Matching status: summary says O-002 resolved, ledger shows resolved -> null
  assert.equal(
    checkSummaryLedgerConsistency('O-002 was resolved in this round.', [openObj, resolvedObj]),
    null
  );

  // 3) ID mentioned without a closing word -> null
  assert.equal(
    checkSummaryLedgerConsistency('O-001 remains under active review for next round.', [openObj]),
    null
  );

  // 4) Required sample sentence 1: "O-002 was formally withdrawn as a duplicate of O-003."
  //    O-003 follows "duplicate of" so it is ignored; O-002 is flagged if open and O-003 is never flagged.
  const withdrawnO002: LedgerItemRecord = { ...resolvedObj, status: 'withdrawn' };
  const openO002: LedgerItemRecord = { ...resolvedObj, status: 'open' };
  assert.equal(
    checkSummaryLedgerConsistency('O-002 was formally withdrawn as a duplicate of O-003.', [
      openO002,
      openObj3,
    ]),
    'Summary says O-002 withdrawn but ledger shows open'
  );
  assert.equal(
    checkSummaryLedgerConsistency('O-002 was formally withdrawn as a duplicate of O-003.', [
      withdrawnO002,
      openObj3,
    ]),
    null
  );
  assert.equal(
    checkSummaryLedgerConsistency('O-002 was formally withdrawn as a duplicate of O-003.', [
      withdrawnO002,
      { ...openObj3, status: 'resolved' },
    ]),
    null
  );

  // 5) Direct resolution claim on O-003 still flags O-003 when open
  assert.equal(
    checkSummaryLedgerConsistency('O-003 was resolved.', [withdrawnO002, openObj3]),
    'Summary says O-003 resolved but ledger shows open'
  );

  // 6) Other reference phrases ("in favor of", "in favour of", "merged into", "superseded by", "replaced by", "same as")
  const proposal1: LedgerItemRecord = {
    ...openObj,
    id: 'P-001',
    type: 'proposal',
    status: 'rejected',
  };
  const proposal2: LedgerItemRecord = {
    ...openObj,
    id: 'P-002',
    type: 'proposal',
    status: 'open',
  };
  for (const phrase of [
    'P-001 was rejected in favor of P-002.',
    'P-001 was rejected in favour of P-002.',
    'P-001 was merged into P-002.',
    'P-001 was superseded by P-002.',
    'P-001 was replaced by P-002.',
    'P-001 was closed as the same as P-002.',
  ]) {
    assert.equal(checkSummaryLedgerConsistency(phrase, [proposal1, proposal2]), null, phrase);
  }
  assert.equal(
    checkSummaryLedgerConsistency(
      'P-001 was rejected in favor of P-002.',
      [{ ...proposal1, status: 'open' }, proposal2]
    ),
    'Summary says P-001 rejected but ledger shows open'
  );

  // 7) Required sample sentence 2: "The team resolved all active objections." (no ledger IDs)
  assert.equal(
    checkSummaryLedgerConsistency('The team resolved all active objections.', [
      openObj,
      withdrawnO002,
      openObj3,
    ]),
    null
  );
  assert.equal(openObj.status, 'open');
  assert.equal(openObj3.status, 'open');
});

test('getOpenAuthorObjectionIdsForRound checks author open objections as of round end', () => {
  const ledger: LedgerItemRecord[] = [
    {
      id: 'O-001',
      project_id: 'p1',
      type: 'objection',
      text: 'Still open in round 2, resolved later in round 3',
      author_agent: 'a2',
      author_name: 'Critic',
      round: 1,
      severity: 'high',
      status: 'resolved',
      created_at: 100,
      updated_round: 3,
      history: [
        { round: 1, action: 'created', status: 'open', note: 'raised', at: 100 },
        { round: 3, action: 'updated', status: 'resolved', note: 'resolved in r3', at: 300 },
      ],
    },
    {
      id: 'O-002',
      project_id: 'p1',
      type: 'objection',
      text: 'Already withdrawn in round 2',
      author_agent: 'a2',
      author_name: 'Critic',
      round: 1,
      severity: 'medium',
      status: 'withdrawn',
      created_at: 110,
      updated_round: 2,
      history: [
        { round: 1, action: 'created', status: 'open', note: 'raised', at: 110 },
        { round: 2, action: 'updated', status: 'withdrawn', note: 'withdrawn', at: 200 },
      ],
    },
    {
      id: 'O-003',
      project_id: 'p1',
      type: 'objection',
      text: 'Belongs to a1',
      author_agent: 'a1',
      author_name: 'Architect',
      round: 2,
      severity: 'high',
      status: 'open',
      created_at: 120,
      updated_round: 2,
      history: [{ round: 2, action: 'created', status: 'open', note: 'raised', at: 120 }],
    },
  ];

  assert.deepEqual(getOpenAuthorObjectionIdsForRound(ledger, 'a2', 2), ['O-001']);
  assert.deepEqual(getOpenAuthorObjectionIdsForRound(ledger, 'a2', 3), []);
  assert.deepEqual(getOpenAuthorObjectionIdsForRound(ledger, 'a1', 2), ['O-003']);
  assert.deepEqual(getOpenAuthorObjectionIdsForRound(ledger, 'a1', 1), []);
});

test('applyLedgerOperations rejects accepting a requires_user_approval or REQUIREMENT CHANGE proposal', () => {
  const agents = new Map<string, AgentRecord>([
    [
      'a1',
      {
        id: 'a1',
        project_id: 'p1',
        kind: 'agent',
        position: 1,
        name: 'Analyst',
        primary_tag: null,
        secondary_tags: [],
        model_id: 'm1',
        created_at: 1,
        updated_at: 1,
      },
    ],
    [
      'a2',
      {
        id: 'a2',
        project_id: 'p1',
        kind: 'agent',
        position: 2,
        name: 'Skeptic',
        primary_tag: null,
        secondary_tags: [],
        model_id: 'm1',
        created_at: 1,
        updated_at: 1,
      },
    ],
  ]);

  const reqChangeProposal: LedgerItemRecord = {
    id: 'P-002',
    project_id: 'p1',
    type: 'proposal',
    text: 'REQUIREMENT CHANGE: Revise weekly budget to ₹1,800.',
    author_agent: 'a1',
    author_name: 'Analyst',
    round: 4,
    severity: null,
    status: 'open',
    requires_user_approval: true,
    created_at: 100,
    updated_round: 4,
    history: [{ round: 4, action: 'created', status: 'open', note: 'Created', at: 100 }],
  };

  const turns: RoundAgentOutputRecord[] = [
    makeTurn('a1', 'Analyst', {
      agreements: [{ ref: 'P-002', note: 'Agree' }],
      objections: [],
      proposals: [],
      position_changes: [],
    }),
    makeTurn('a2', 'Skeptic', {
      agreements: [{ ref: 'P-002', note: 'Agree' }],
      objections: [],
      proposals: [],
      position_changes: [],
    }),
  ];

  const ops: LedgerOperation[] = [
    {
      op: 'update',
      id: 'P-002',
      status: 'accepted',
      text: null,
      note: 'Accepted by full team consensus.',
    },
  ];

  const applied = applyLedgerOperations('p1', 5, [reqChangeProposal], ops, agents, turns, 500);
  assert.equal(applied.nextLedger[0].status, 'open');
  assert.equal(applied.nextLedger[0].requires_user_approval, true);
  assert.equal(applied.appliedUpdates.length, 0);
  assert.equal(applied.rejectedOps.length, 1);
  assert.match(applied.rejectedOps[0], /cannot be accepted without user approval/);

  const afterAuto = autoAcceptAgreedProposals(applied.nextLedger, 5, [], turns, 500);
  assert.equal(afterAuto.nextLedger[0].status, 'open');
  assert.deepEqual(afterAuto.needsUserApprovalIds, ['P-002']);
});

test('applyLedgerOperations and ensureObjectionCoverage canonicalize display-name authors so duplicates and author withdrawals work', () => {
  const agents = new Map<string, AgentRecord>([
    [
      'agent-analyst',
      {
        id: 'agent-analyst',
        project_id: 'p1',
        kind: 'agent',
        position: 1,
        name: 'Analyst',
        primary_tag: null,
        secondary_tags: [],
        model_id: 'm1',
        created_at: 1,
        updated_at: 1,
      },
    ],
    [
      'agent-skeptic',
      {
        id: 'agent-skeptic',
        project_id: 'p1',
        kind: 'agent',
        position: 2,
        name: 'Skeptic',
        primary_tag: null,
        secondary_tags: [],
        model_id: 'm1',
        created_at: 1,
        updated_at: 1,
      },
    ],
  ]);

  const round2Turns: RoundAgentOutputRecord[] = [
    makeTurn('agent-skeptic', 'Skeptic', {
      agreements: [],
      objections: [
        {
          target: 'P-001',
          text: 'Grain volume is nutritionally inadequate.',
          severity: 'medium',
          evidence: 'Only 2kg grains total.',
          fix: 'Allocate 7kg grains.',
          repeats: null,
        },
      ],
      proposals: [],
      position_changes: [],
    }),
  ];

  // Orchestrator erroneously used display name "Skeptic" instead of "agent-skeptic"
  const round2Ops: LedgerOperation[] = [
    {
      op: 'create',
      type: 'objection',
      text: 'Grain volume is nutritionally inadequate.',
      severity: 'medium',
      author: 'Skeptic',
      target: 'P-001',
      evidence: 'Only 2kg grains total.',
      fix: 'Allocate 7kg grains.',
      matches: null,
    },
  ];

  const r2Applied = applyLedgerOperations('p1', 2, [], round2Ops, agents, round2Turns, 200);
  assert.equal(r2Applied.nextLedger.length, 1);
  assert.equal(r2Applied.nextLedger[0].author_agent, 'agent-skeptic');
  assert.equal(r2Applied.nextLedger[0].author_name, 'Skeptic');

  // Coverage check must recognize O-001 and NOT create a duplicate O-002
  const r2Coverage = ensureObjectionCoverage(
    'p1',
    2,
    r2Applied.nextLedger,
    round2Ops,
    agents,
    round2Turns,
    r2Applied,
    210
  );
  assert.equal(r2Coverage.addedIds.length, 0);
  assert.equal(r2Coverage.nextLedger.length, 1);

  // Sign-off check finds O-001 under canonical agent-skeptic ID
  assert.deepEqual(
    getOpenAuthorObjectionIdsForRound(r2Coverage.nextLedger, 'agent-skeptic', 2),
    ['O-001']
  );

  // Non-author (Analyst) withdrawal is ignored, while author (Skeptic) withdrawal succeeds
  const r4TurnsBothWithdraw: RoundAgentOutputRecord[] = [
    makeTurn('agent-analyst', 'Analyst', {
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [{ ref: 'O-001', change: 'withdrawn', note: 'Duplicate' }],
    }),
    makeTurn('agent-skeptic', 'Skeptic', {
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [{ ref: 'O-001', change: 'withdrawn', note: 'Withdrawing O-001' }],
    }),
  ];
  const withdrawOps: LedgerOperation[] = [
    { op: 'update', id: 'O-001', status: 'withdrawn', text: null, note: 'Withdrawn by Skeptic' },
  ];

  const r4Applied = applyLedgerOperations(
    'p1',
    4,
    r2Coverage.nextLedger,
    withdrawOps,
    agents,
    r4TurnsBothWithdraw,
    400
  );
  assert.equal(r4Applied.nextLedger[0].status, 'withdrawn');
  assert.equal(r4Applied.rejectedOps.length, 0);

  // Even a legacy record already persisted with author_agent="Skeptic" can be withdrawn by agent-skeptic
  const legacyObj: LedgerItemRecord = {
    ...r2Coverage.nextLedger[0],
    author_agent: 'Skeptic',
  };
  const legacyApplied = applyLedgerOperations(
    'p1',
    4,
    [legacyObj],
    withdrawOps,
    agents,
    r4TurnsBothWithdraw,
    400
  );
  assert.equal(legacyApplied.nextLedger[0].status, 'withdrawn');
  assert.equal(legacyApplied.rejectedOps.length, 0);
});

test('applyLedgerOperations enforces concrete resolution links and clears self/phantom targets', () => {
  // Round 1: a1 creates P-001 and erroneously files O-001 targeting its own same-round P-001;
  // a2 files O-002 targeting phantom P-999 and O-003 targeting "requirements".
  const r1 = applyLedgerOperations(
    'p1',
    1,
    [],
    [
      {
        op: 'create',
        type: 'proposal',
        text: 'Weekly grocery estimate totals 1450',
        severity: null,
        author: 'a1',
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
      {
        op: 'create',
        type: 'objection',
        text: 'Budget requirement is tight',
        severity: 'medium',
        author: 'a1',
        target: 'P-001',
        evidence: 'Urban produce inflation',
        fix: 'Add cost breakdown',
        matches: null,
      },
      {
        op: 'create',
        type: 'objection',
        text: 'Kids may reject spicy meals',
        severity: 'medium',
        author: 'a2',
        target: 'P-999',
        evidence: 'High rejection rates',
        fix: 'Add mild substitutions',
        matches: null,
      },
      {
        op: 'create',
        type: 'objection',
        text: 'Scope is missing breakfast',
        severity: 'low',
        author: 'a2',
        target: 'requirements',
        evidence: 'Only lunch and dinner listed',
        fix: 'Specify breakfast coverage',
        matches: null,
      },
    ],
    agentsMap,
    [],
    1000
  );

  const o1 = r1.nextLedger.find((i) => i.id === 'O-001');
  const o2 = r1.nextLedger.find((i) => i.id === 'O-002');
  const o3 = r1.nextLedger.find((i) => i.id === 'O-003');
  assert.equal(o1?.target_id, null);
  assert.equal(o2?.target_id, null);
  assert.equal(o3?.target_id, null);
  assert.equal(r1.rejectedOps.length, 2);

  // Round 2: vague resolution for O-002 (no P-xxx/D-xxx, no author withdrawal) is rejected;
  // O-001 cites P-001 which is accepted in the SAME batch -> succeeds.
  const r2 = applyLedgerOperations(
    'p1',
    2,
    r1.nextLedger,
    [
      {
        op: 'update',
        id: 'O-001',
        status: 'resolved',
        text: null,
        note: 'Addressed by P-001 cost breakdown.',
      },
      {
        op: 'update',
        id: 'O-002',
        status: 'resolved',
        text: null,
        note: 'All agents agreed child-friendly edits will be added later.',
      },
      {
        op: 'update',
        id: 'P-001',
        status: 'accepted',
        text: null,
        note: 'Accepted by team.',
      },
    ],
    agentsMap,
    [],
    2000
  );

  assert.equal(r2.nextLedger.find((i) => i.id === 'O-001')?.status, 'resolved');
  assert.equal(r2.nextLedger.find((i) => i.id === 'O-002')?.status, 'open');
  assert.equal(r2.nextLedger.find((i) => i.id === 'P-001')?.status, 'accepted');
  assert.equal(r2.rejectedOps.length, 1);
  assert.match(r2.rejectedOps[0], /O-002/);

  // Round 3: O-002 can be resolved once its author (a2) explicitly withdraws it
  const withdrawTurn: RoundAgentOutputRecord[] = [
    {
      agent_id: 'a2',
      agent_name: 'Critic',
      primary_tag: 'critic',
      model_used: 'M2',
      position: 1,
      status: 'valid',
      output: {
        agreements: [],
        objections: [],
        proposals: [],
        position_changes: [{ ref: 'O-002', change: 'withdrawn', note: 'Withdrawn after review' }],
      },
      validation_error: null,
      raw_response: '{}',
      tokens_in: 1,
      tokens_out: 1,
      latency_ms: 1,
      created_at: 3000,
    },
  ];
  const r3 = applyLedgerOperations(
    'p1',
    3,
    r2.nextLedger,
    [
      {
        op: 'update',
        id: 'O-002',
        status: 'resolved',
        text: null,
        note: 'Author withdrew concern.',
      },
    ],
    agentsMap,
    withdrawTurn,
    3000
  );
  assert.equal(r3.nextLedger.find((i) => i.id === 'O-002')?.status, 'resolved');
  assert.equal(r3.rejectedOps.length, 0);
});

test('autoAcceptAgreedProposals ignores author self-agreement as a consensus or override signal', () => {
  const proposal: LedgerItemRecord = {
    id: 'P-001',
    project_id: 'p1',
    type: 'proposal',
    text: 'Wholesale sourcing',
    author_agent: 'a1',
    author_name: 'Architect',
    round: 1,
    severity: null,
    status: 'open',
    created_at: 100,
    updated_round: 1,
  };
  const turns: RoundAgentOutputRecord[] = [
    {
      agent_id: 'a1',
      agent_name: 'Architect',
      primary_tag: 'arch',
      model_used: 'M1',
      position: 0,
      status: 'valid',
      output: {
        agreements: [{ ref: 'P-001', note: 'Affirming my own proposal' }],
        objections: [
          {
            target: 'P-001',
            text: 'Actually needs margin proof',
            severity: 'low',
            evidence: 'No prices cited',
            fix: 'Add margin estimate',
            repeats: null,
          },
        ],
        proposals: [],
        position_changes: [],
      },
      validation_error: null,
      raw_response: '{}',
      tokens_in: 1,
      tokens_out: 1,
      latency_ms: 1,
      created_at: 200,
    },
    {
      agent_id: 'a2',
      agent_name: 'Critic',
      primary_tag: 'critic',
      model_used: 'M2',
      position: 1,
      status: 'valid',
      output: {
        agreements: [{ ref: 'P-001', note: 'Looks good' }],
        objections: [],
        proposals: [],
        position_changes: [],
      },
      validation_error: null,
      raw_response: '{}',
      tokens_in: 1,
      tokens_out: 1,
      latency_ms: 1,
      created_at: 200,
    },
  ];
  const prevRound: RoundRecord = {
    id: 'p1:r1',
    project_id: 'p1',
    number: 1,
    summary: '',
    outcome: null,
    status: 'complete',
    step: 'complete',
    end_reason: null,
    max_rounds: 5,
    skipped_agents: [],
    next_agent_position: 2,
    agent_outputs: [turns[0]],
    started_at: 100,
    completed_at: 200,
  };
  const res = autoAcceptAgreedProposals(
    [proposal],
    2,
    [prevRound],
    [
      {
        ...turns[0],
        output: {
          agreements: [{ ref: 'P-001', note: 'Affirming my own proposal again' }],
          objections: [],
          proposals: [],
          position_changes: [],
        },
      },
      turns[1],
    ],
    300
  );
  // a1's earlier objection on P-001 must NOT be cleared by a1 agreeing with its own proposal
  assert.deepEqual(res.acceptedProposalIds, []);
  assert.equal(res.nextLedger[0].status, 'open');
});

test('ensureObjectionCoverage sanitizes requirements, phantom, and own same-round proposal targets', () => {
  const existingLedger: LedgerItemRecord[] = [
    {
      id: 'P-001',
      project_id: 'p1',
      type: 'proposal',
      text: 'Own same-round proposal',
      author_agent: 'a1',
      author_name: 'Architect',
      round: 1,
      severity: null,
      status: 'open',
      created_at: 100,
      updated_round: 1,
      history: [],
    },
  ];
  const roundOutputs: RoundAgentOutputRecord[] = [
    {
      agent_id: 'a1',
      agent_name: 'Architect',
      primary_tag: 'arch',
      model_used: 'M1',
      position: 0,
      status: 'valid',
      output: {
        agreements: [],
        objections: [
          {
            target: 'requirements',
            text: 'Budget requirement needs clearer caps',
            severity: 'low',
            evidence: 'No cap specified',
            fix: 'Add weekly cap',
            repeats: null,
          },
          {
            target: 'P-999',
            text: 'Phantom target objection',
            severity: 'low',
            evidence: 'ID does not exist',
            fix: 'Reference a valid item',
            repeats: null,
          },
          {
            target: 'P-001',
            text: 'Misattached to own same-round proposal',
            severity: 'low',
            evidence: 'Wrong target ID',
            fix: 'Leave target null',
            repeats: null,
          },
        ],
        proposals: [],
        position_changes: [],
      },
      validation_error: null,
      raw_response: '{}',
      tokens_in: 1,
      tokens_out: 1,
      latency_ms: 1,
      created_at: 100,
    },
  ];

  const cov = ensureObjectionCoverage(
    'p1',
    1,
    existingLedger,
    [],
    agentsMap,
    roundOutputs,
    { mergedObjections: [], appliedCreates: [] },
    100
  );
  assert.equal(cov.addedIds.length, 3);
  for (const id of cov.addedIds) {
    const item = cov.nextLedger.find((i) => i.id === id);
    assert.equal(item?.target_id, null, `${id} should have sanitized null target_id`);
  }
});
