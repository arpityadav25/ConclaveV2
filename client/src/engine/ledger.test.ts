import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentRecord, LedgerItemRecord, RoundAgentOutputRecord } from '../db/types';
import {
  applyLedgerOperations,
  getRaisesByAgent,
  markUnresolvedItemsOnRunEnd,
  nextLedgerId,
} from './ledger';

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
