import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentRecord, LedgerItemRecord, RoundAgentOutputRecord, RoundRecord } from '../db/types';
import {
  applyLedgerOperations,
  autoAcceptAgreedProposals,
  ensureObjectionCoverage,
  getRaisesByAgent,
  markUnresolvedItemsOnRunEnd,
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

  const cov = ensureObjectionCoverage(
    'p1',
    2,
    [existingObj],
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
  assert.equal(cov.nextLedger.length, 2);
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

  const firstRun = ensureObjectionCoverage(
    'p1',
    2,
    [existingNoTarget],
    [],
    agentsMap,
    turns,
    { mergedObjections: [], appliedCreates: [] },
    200
  );

  assert.deepEqual(firstRun.addedIds, ['O-002']);
  assert.equal(firstRun.nextLedger.length, 2);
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
  assert.equal(secondRun.nextLedger.length, 2);
});

test('non-author withdrawal on an objection is ignored for status, adds history note, and still counts as a response', () => {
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
    'deadlock'
  );
  assert.equal(
    evaluateExit([o1After], [makeRoundRecord(2, [nonAuthorTurn])], 2, 5).end,
    true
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
