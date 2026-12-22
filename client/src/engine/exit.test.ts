import test from 'node:test';
import assert from 'node:assert/strict';
import type { LedgerItemRecord, RoundRecord } from '../db/types';
import { DEADLOCK_REPEAT_THRESHOLD, evaluateExit } from './exit';
import { DEPTH_PRESETS } from './depth';

function makeObjection(overrides: Partial<LedgerItemRecord> = {}): LedgerItemRecord {
  return {
    id: 'O-001',
    project_id: 'proj-1',
    type: 'objection',
    text: 'Missing failure mode analysis.',
    author_agent: 'agent-1',
    author_name: 'Critic',
    round: 1,
    severity: 'high',
    status: 'open',
    created_at: 1000,
    updated_round: 1,
    target_id: 'P-001',
    evidence: 'Spec lacks retry guidance.',
    fix: 'Add bounded retry policy.',
    raise_count: 1,
    last_raised_round: 1,
    position_changed_since_last_raise: false,
    ...overrides,
  };
}

function makeRound(overrides: Partial<RoundRecord> = {}): RoundRecord {
  return {
    id: 'proj-1-r1',
    project_id: 'proj-1',
    number: 1,
    summary: 'Summary text',
    outcome: null,
    status: 'complete',
    step: 'complete',
    next_agent_position: 2,
    agent_outputs: [
      {
        agent_id: 'agent-1',
        agent_name: 'Critic',
        primary_tag: 'Architecture',
        model_used: 'Model 1',
        position: 0,
        status: 'valid',
        output: { agreements: [], objections: [], proposals: [], position_changes: [] },
        validation_error: null,
        raw_response: '{}',
        tokens_in: 10,
        tokens_out: 10,
        latency_ms: 50,
        created_at: 1000,
      },
    ],
    end_reason: null,
    max_rounds: 10,
    skipped_agents: [],
    new_objection_severities: [],
    started_at: 900,
    completed_at: 1000,
    ...overrides,
  };
}

function makeResponseTurn(
  agentId: string,
  agentName: string,
  opts: { targetObjectionId?: string; positionChangeRef?: string }
) {
  return {
    agent_id: agentId,
    agent_name: agentName,
    primary_tag: 'Architecture',
    model_used: 'Model 2',
    position: 1,
    status: 'valid' as const,
    output: {
      agreements: [],
      objections: opts.targetObjectionId
        ? [
            {
              target: opts.targetObjectionId,
              text: 'Disagree with this objection.',
              severity: 'medium' as const,
              evidence: 'Bounded inputs make this safe.',
              fix: 'Keep current design.',
              repeats: null,
            },
          ]
        : [],
      proposals: [],
      position_changes: opts.positionChangeRef
        ? [{ ref: opts.positionChangeRef, change: 'maintained' as const, note: 'Holding firm.' }]
        : [],
    },
    raw_response: '{}',
    validation_error: null,
    tokens_in: 10,
    tokens_out: 10,
    latency_ms: 50,
    created_at: 1001,
  };
}

test('deadlock triggers when raise_count >= threshold, position did not change, and another agent responded', () => {
  const ledger = [
    makeObjection({
      id: 'O-001',
      raise_count: DEADLOCK_REPEAT_THRESHOLD,
      position_changed_since_last_raise: false,
    }),
  ];
  const round = makeRound({
    number: 2,
    agent_outputs: [
      ...makeRound({ number: 2 }).agent_outputs,
      makeResponseTurn('agent-2', 'Architect', { targetObjectionId: 'O-001' }),
    ],
  });
  const res = evaluateExit(ledger, [round], 2, 10);
  assert.equal(res.end, true);
  assert.equal(res.reason, 'deadlock');
  assert.deepEqual(res.deadlockedObjectionIds, ['O-001']);
});

test('deadlock does NOT trigger when position changed since last raise', () => {
  const ledger = [
    makeObjection({
      id: 'O-001',
      raise_count: DEADLOCK_REPEAT_THRESHOLD,
      position_changed_since_last_raise: true,
    }),
  ];
  const res = evaluateExit(
    ledger,
    [makeRound({ number: 2, new_objection_severities: ['medium'] })],
    2,
    10
  );
  assert.equal(res.end, false);
  assert.equal(res.reason, null);
});

test('early_exit is NEVER allowed on round 1 even with zero objections', () => {
  const res = evaluateExit([], [makeRound({ number: 1, new_objection_severities: [] })], 1, 10);
  assert.equal(res.end, false);
  assert.equal(res.reason, null);
});

test('early_exit triggers on round >= 2 when only low objections are added', () => {
  const res = evaluateExit(
    [],
    [makeRound({ number: 2, new_objection_severities: ['low'] })],
    2,
    10
  );
  assert.equal(res.end, true);
  assert.equal(res.reason, 'early_exit');
});

test('early_exit is blocked when a new medium, high, or critical objection is added', () => {
  for (const sev of ['medium', 'high', 'critical'] as const) {
    const res = evaluateExit(
      [],
      [makeRound({ number: 2, new_objection_severities: [sev] })],
      2,
      10
    );
    assert.equal(res.end, false, `Expected ${sev} to block early_exit`);
  }
});

test('early_exit is blocked when any turn in the round is invalid', () => {
  const round = makeRound({
    number: 2,
    new_objection_severities: [],
    agent_outputs: [
      {
        agent_id: 'agent-1',
        agent_name: 'Critic',
        primary_tag: 'Architecture',
        model_used: 'Model 1',
        position: 0,
        status: 'invalid',
        output: null,
        raw_response: 'not json',
        validation_error: 'Invalid JSON',
        tokens_in: 10,
        tokens_out: 10,
        latency_ms: 50,
        created_at: 1000,
      },
    ],
  });
  const res = evaluateExit([], [round], 2, 10);
  assert.equal(res.end, false);
  assert.equal(res.reason, null);
});

test('cap_reached triggers when roundNumber reaches maxRounds', () => {
  const res = evaluateExit(
    [],
    [makeRound({ number: 3, new_objection_severities: ['medium'] })],
    3,
    3
  );
  assert.equal(res.end, true);
  assert.equal(res.reason, 'cap_reached');
});

test('deadlock does NOT trigger when another agent echoes an objection once each', () => {
  const ledger = [
    makeObjection({
      id: 'O-001',
      author_agent: 'agent-1',
      raise_count: 2,
      raises_by_agent: { 'agent-1': 1, 'agent-2': 1 },
      position_changed_by_agent: { 'agent-1': false, 'agent-2': false },
      position_changed_since_last_raise: false,
    }),
  ];
  const res = evaluateExit(
    ledger,
    [makeRound({ number: 2, new_objection_severities: ['medium'] })],
    2,
    10
  );
  assert.equal(res.end, false);
  assert.equal(res.reason, null);
});

test('deadlock triggers when the same agent raises unchanged after another agent responded', () => {
  const ledger = [
    makeObjection({
      id: 'O-001',
      author_agent: 'agent-1',
      raise_count: 3,
      raises_by_agent: { 'agent-1': 2, 'agent-2': 1 },
      position_changed_by_agent: { 'agent-1': false, 'agent-2': true },
      position_changed_since_last_raise: true,
    }),
  ];
  const round = makeRound({
    number: 3,
    agent_outputs: [
      ...makeRound({ number: 3 }).agent_outputs,
      makeResponseTurn('agent-2', 'Architect', { targetObjectionId: 'O-001' }),
    ],
  });
  const res = evaluateExit(ledger, [round], 3, 10);
  assert.equal(res.end, true);
  assert.equal(res.reason, 'deadlock');
  assert.deepEqual(res.deadlockedObjectionIds, ['O-001']);
});

test('deadlock does NOT trigger when the repeating agent saw a position change', () => {
  const ledger = [
    makeObjection({
      id: 'O-001',
      author_agent: 'agent-1',
      raise_count: 2,
      raises_by_agent: { 'agent-1': 2 },
      position_changed_by_agent: { 'agent-1': true },
      position_changed_since_last_raise: true,
    }),
  ];
  const res = evaluateExit(
    ledger,
    [makeRound({ number: 2, new_objection_severities: ['medium'] })],
    2,
    10
  );
  assert.equal(res.end, false);
  assert.equal(res.reason, null);
});

test('default options leave legacy early_exit behavior unchanged even with open items', () => {
  const ledger = [
    makeObjection({ id: 'O-001', status: 'open', raise_count: 1 }),
    makeObjection({ id: 'I-001', type: 'open_issue', status: 'open', severity: 'high' }),
  ];
  const res = evaluateExit(
    ledger,
    [makeRound({ number: 2, new_objection_severities: [] })],
    2,
    10
  );
  assert.equal(res.end, true);
  assert.equal(res.reason, 'early_exit');
});

test('minRounds blocks early exit until roundNumber >= max(2, minRounds)', () => {
  const r2 = evaluateExit(
    [],
    [makeRound({ number: 2, new_objection_severities: [] })],
    2,
    5,
    { minRounds: 3, blockOnOpenItems: true }
  );
  assert.equal(r2.end, false);
  assert.equal(r2.reason, null);
  assert.equal(r2.blockedReason, undefined);

  const r3 = evaluateExit(
    [],
    [makeRound({ number: 3, new_objection_severities: [] })],
    3,
    5,
    { minRounds: 3, blockOnOpenItems: true }
  );
  assert.equal(r3.end, true);
  assert.equal(r3.reason, 'early_exit');
});

test('open objection blocks exit when blockOnOpenItems is true and returns short reason', () => {
  const ledger = [
    makeObjection({ id: 'O-001', status: 'open', raise_count: 1 }),
    makeObjection({ id: 'O-002', status: 'open', raise_count: 1 }),
    makeObjection({ id: 'O-003', status: 'open', raise_count: 1 }),
    makeObjection({ id: 'I-001', type: 'open_issue', status: 'open', severity: 'medium' }),
  ];
  const res = evaluateExit(
    ledger,
    [makeRound({ number: 3, new_objection_severities: [] })],
    3,
    5,
    { minRounds: 3, blockOnOpenItems: true }
  );
  assert.equal(res.end, false);
  assert.equal(res.reason, null);
  assert.equal(res.blockedReason, '3 concerns and 1 open question still open');
  assert.equal(res.openItemCount, 4);
});

test('open open_issue alone blocks exit when blockOnOpenItems is true', () => {
  const ledger = [
    makeObjection({ id: 'O-001', status: 'resolved', raise_count: 1 }),
    makeObjection({ id: 'I-001', type: 'open_issue', status: 'open', severity: 'low' }),
  ];
  const res = evaluateExit(
    ledger,
    [makeRound({ number: 3, new_objection_severities: [] })],
    3,
    5,
    { minRounds: 3, blockOnOpenItems: true }
  );
  assert.equal(res.end, false);
  assert.equal(res.blockedReason, '1 open question still open');
  assert.equal(res.openItemCount, 1);
});

test('open proposal alone blocks exit when blockOnOpenItems is true', () => {
  const ledger: LedgerItemRecord[] = [
    {
      id: 'P-001',
      project_id: 'proj-1',
      type: 'proposal',
      text: 'Optional enhancement.',
      author_agent: 'agent-1',
      author_name: 'Architect',
      round: 1,
      severity: null,
      status: 'open',
      created_at: 1000,
      updated_round: 1,
    },
  ];
  const res = evaluateExit(
    ledger,
    [makeRound({ number: 3, new_objection_severities: [] })],
    3,
    5,
    { minRounds: 3, blockOnOpenItems: true }
  );
  assert.equal(res.end, false);
  assert.equal(res.reason, null);
  assert.match(res.blockedReason ?? '', /1 open proposal awaiting disposition/);
});

test('deadlock waits until minRounds, then exits even when blockOnOpenItems is set', () => {
  const ledger = [
    makeObjection({
      id: 'O-001',
      raise_count: DEADLOCK_REPEAT_THRESHOLD,
      position_changed_since_last_raise: false,
    }),
  ];
  const r2 = makeRound({
    number: 2,
    new_objection_severities: [],
    agent_outputs: [
      ...makeRound({ number: 2 }).agent_outputs,
      makeResponseTurn('agent-2', 'Architect', { targetObjectionId: 'O-001' }),
    ],
  });
  const beforeMin = evaluateExit(ledger, [r2], 2, 8, { minRounds: 4, blockOnOpenItems: true });
  assert.equal(beforeMin.end, false);
  assert.equal(beforeMin.reason, null);

  const r4 = makeRound({
    number: 4,
    new_objection_severities: [],
    agent_outputs: [
      ...makeRound({ number: 4 }).agent_outputs,
      makeResponseTurn('agent-2', 'Architect', { targetObjectionId: 'O-001' }),
    ],
  });
  const atMin = evaluateExit(ledger, [r4], 4, 8, { minRounds: 4, blockOnOpenItems: true });
  assert.equal(atMin.end, true);
  assert.equal(atMin.reason, 'deadlock');
  assert.deepEqual(atMin.deadlockedObjectionIds, ['O-001']);
});

test('cap_reached still exits when blockOnOpenItems is true and open items remain', () => {
  const ledger = [makeObjection({ id: 'O-001', status: 'open', raise_count: 1 })];
  const res = evaluateExit(
    ledger,
    [makeRound({ number: 5, new_objection_severities: [] })],
    5,
    5,
    { minRounds: 3, blockOnOpenItems: true }
  );
  assert.equal(res.end, true);
  assert.equal(res.reason, 'cap_reached');
});

function makeCrossOutput(
  agentId: string,
  agentName: string,
  status: 'valid' | 'invalid',
  signOff: { verdict: 'approve' | 'object'; note: string } | null
) {
  return {
    agent_id: agentId,
    agent_name: agentName,
    primary_tag: 'Architecture',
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
            sign_off: signOff,
          }
        : null,
    validation_error: status === 'invalid' ? 'Bad sign_off' : null,
    raw_response: '{}',
    tokens_in: 10,
    tokens_out: 10,
    latency_ms: 20,
    created_at: 1000,
  };
}

test('requireCrossReviewSignOff blocks early exit on object verdict and allows when all valid agents approve', () => {
  const objectedRound = makeRound({
    number: 3,
    new_objection_severities: [],
    cross_review_outputs: [
      makeCrossOutput('agent-1', 'Architect', 'valid', { verdict: 'approve', note: 'Looks good' }),
      makeCrossOutput('agent-2', 'Critic', 'valid', { verdict: 'object', note: 'Gap remains' }),
    ],
  });
  const blocked = evaluateExit([], [objectedRound], 3, 5, {
    minRounds: 3,
    blockOnOpenItems: true,
    requireCrossReviewSignOff: true,
  });
  assert.equal(blocked.end, false);
  assert.equal(blocked.reason, null);
  assert.match(blocked.blockedReason ?? '', /Critic objected at sign-off/);

  const approvedRound = makeRound({
    number: 3,
    new_objection_severities: [],
    cross_review_outputs: [
      makeCrossOutput('agent-1', 'Architect', 'valid', { verdict: 'approve', note: 'Aligned' }),
      makeCrossOutput('agent-2', 'Critic', 'valid', { verdict: 'approve', note: 'Resolved' }),
    ],
  });
  const allowed = evaluateExit([], [approvedRound], 3, 5, {
    minRounds: 3,
    blockOnOpenItems: true,
    requireCrossReviewSignOff: true,
  });
  assert.equal(allowed.end, true);
  assert.equal(allowed.reason, 'early_exit');
});

test('requireCrossReviewSignOff excludes skipped failed-model agents, blocks on invalid cross-review turn, and leaves Quick/cap unchanged', () => {
  // Only 2 agents produced cross-review outputs (a 3rd failed-model agent was skipped and is absent) -> approve allows exit
  const skippedAgentRound = makeRound({
    number: 3,
    new_objection_severities: [],
    cross_review_outputs: [
      makeCrossOutput('agent-1', 'Architect', 'valid', { verdict: 'approve', note: 'OK' }),
      makeCrossOutput('agent-2', 'Critic', 'valid', { verdict: 'approve', note: 'OK' }),
    ],
  });
  const allowed = evaluateExit([], [skippedAgentRound], 3, 5, {
    minRounds: 3,
    blockOnOpenItems: true,
    requireCrossReviewSignOff: true,
  });
  assert.equal(allowed.end, true);
  assert.equal(allowed.reason, 'early_exit');

  // Invalid cross-review turn blocks early exit
  const invalidCross = makeRound({
    number: 3,
    new_objection_severities: [],
    cross_review_outputs: [
      makeCrossOutput('agent-1', 'Architect', 'valid', { verdict: 'approve', note: 'OK' }),
      makeCrossOutput('agent-2', 'Critic', 'invalid', null),
    ],
  });
  const blockedInvalid = evaluateExit([], [invalidCross], 3, 5, {
    minRounds: 3,
    blockOnOpenItems: true,
    requireCrossReviewSignOff: true,
  });
  assert.equal(blockedInvalid.end, false);

  // Quick mode (requireCrossReviewSignOff false) ignores object sign-off
  const objectedRound = makeRound({
    number: 2,
    new_objection_severities: [],
    cross_review_outputs: [
      makeCrossOutput('agent-1', 'Architect', 'valid', { verdict: 'object', note: 'Ignored in Quick' }),
    ],
  });
  const quickRes = evaluateExit([], [objectedRound], 2, 3, {
    minRounds: 2,
    blockOnOpenItems: false,
    requireCrossReviewSignOff: false,
  });
  assert.equal(quickRes.end, true);
  assert.equal(quickRes.reason, 'early_exit');

  // Max rounds still ends regardless of object verdict
  const capRes = evaluateExit([], [objectedRound], 5, 5, {
    minRounds: 3,
    blockOnOpenItems: true,
    requireCrossReviewSignOff: true,
  });
  assert.equal(capRes.end, true);
  assert.equal(capRes.reason, 'cap_reached');
});

test('unanswered repeated objection does NOT trigger deadlock even when unchanged', () => {
  const ledger = [
    makeObjection({
      id: 'O-002',
      author_agent: 'agent-1',
      raise_count: 3,
      raises_by_agent: { 'agent-1': 3 },
      position_changed_by_agent: { 'agent-1': false },
      position_changed_since_last_raise: false,
    }),
  ];
  // Only agent-1 references O-002; nobody else responds
  const round = makeRound({
    number: 3,
    new_objection_severities: ['medium'],
    agent_outputs: [makeResponseTurn('agent-1', 'Critic', { positionChangeRef: 'O-002' })],
  });
  const res = evaluateExit(ledger, [round], 3, 5);
  assert.equal(res.end, false);
  assert.equal(res.reason, null);
  assert.deepEqual(res.deadlockedObjectionIds, []);
});

test('repeated unchanged objection triggers deadlock when another agent responded in cross_review_outputs', () => {
  const ledger = [
    makeObjection({
      id: 'O-002',
      author_agent: 'agent-1',
      raise_count: 2,
      raises_by_agent: { 'agent-1': 2 },
      position_changed_by_agent: { 'agent-1': false },
      position_changed_since_last_raise: false,
    }),
  ];
  const round = makeRound({
    number: 3,
    new_objection_severities: [],
    cross_review_outputs: [
      makeResponseTurn('agent-2', 'Architect', { targetObjectionId: 'O-002' }),
    ],
  });
  const res = evaluateExit(ledger, [round], 3, 5);
  assert.equal(res.end, true);
  assert.equal(res.reason, 'deadlock');
  assert.deepEqual(res.deadlockedObjectionIds, ['O-002']);
});

test('current-round open proposal does not block early_exit in Quick depth, but does block in Standard and Deep', () => {
  const makeProposal = (id: string, round: number): LedgerItemRecord => ({
    id,
    project_id: 'proj-1',
    type: 'proposal',
    text: `Proposal ${id}`,
    author_agent: 'agent-1',
    author_name: 'Architect',
    target_id: null,
    round,
    severity: null,
    status: 'open',
    created_at: round * 1000,
    updated_round: round,
  });

  // Quick depth (blockOnOpenItems: false) -> new proposal in current round does NOT block early_exit
  const quickPreset = DEPTH_PRESETS.quick;
  const quickRound = makeRound({ number: quickPreset.minRounds, new_objection_severities: [] });
  const quickRes = evaluateExit(
    [makeProposal('P-001', quickRound.number)],
    [quickRound],
    quickRound.number,
    quickPreset.maxRounds,
    {
      minRounds: quickPreset.minRounds,
      blockOnOpenItems: quickPreset.blockOnOpenItems,
      requireCrossReviewSignOff: false,
    }
  );
  assert.equal(quickRes.end, true);
  assert.equal(quickRes.reason, 'early_exit');

  // Standard and Deep depths (blockOnOpenItems: true) -> new proposal in current round DOES block early_exit
  for (const preset of [DEPTH_PRESETS.standard, DEPTH_PRESETS.deep]) {
    const round = makeRound({
      number: preset.minRounds,
      new_objection_severities: [],
      cross_review_outputs: [
        makeCrossOutput('agent-1', 'Architect', 'valid', { verdict: 'approve', note: 'OK' }),
        makeCrossOutput('agent-2', 'Critic', 'valid', { verdict: 'approve', note: 'OK' }),
      ],
    });
    const blocked = evaluateExit(
      [makeProposal('P-002', round.number)],
      [round],
      round.number,
      preset.maxRounds,
      {
        minRounds: preset.minRounds,
        blockOnOpenItems: preset.blockOnOpenItems,
        requireCrossReviewSignOff: true,
      }
    );
    assert.equal(blocked.end, false, `${preset.label} must block early_exit on open proposal`);
    assert.equal(blocked.reason, null);
    assert.match(blocked.blockedReason ?? '', /1 open proposal awaiting disposition/);

    // Old open proposal from earlier round NOW ALSO blocks early_exit when blockOnOpenItems is true
    const blockedOld = evaluateExit(
      [makeProposal('P-001', round.number - 1)],
      [round],
      round.number,
      preset.maxRounds,
      {
        minRounds: preset.minRounds,
        blockOnOpenItems: preset.blockOnOpenItems,
        requireCrossReviewSignOff: true,
      }
    );
    assert.equal(blockedOld.end, false, `${preset.label} must block early_exit on prior-round open proposal`);
    assert.equal(blockedOld.reason, null);
    assert.match(blockedOld.blockedReason ?? '', /1 open proposal awaiting disposition/);
  }
});

test('requireCrossReviewSignOff blocks early exit when agent approves despite own or maintained open objection', () => {
  const openObj = makeObjection({
    id: 'O-002',
    author_agent: 'agent-2',
    author_name: 'Critic',
    status: 'open',
    round: 1,
    raise_count: 1,
  });

  // Author approves while own objection O-002 is still open
  const authorConflictRound = makeRound({
    number: 3,
    new_objection_severities: [],
    cross_review_outputs: [
      makeCrossOutput('agent-1', 'Architect', 'valid', { verdict: 'approve', note: 'OK' }),
      makeCrossOutput('agent-2', 'Critic', 'valid', { verdict: 'approve', note: 'OK' }),
    ],
  });
  const blockedAuthor = evaluateExit([openObj], [authorConflictRound], 3, 5, {
    minRounds: 3,
    blockOnOpenItems: false,
    requireCrossReviewSignOff: true,
  });
  assert.equal(blockedAuthor.end, false);
  assert.match(blockedAuthor.blockedReason ?? '', /Critic approved despite open objection/);

  // Non-author approves while maintaining open objection O-002 in position_changes
  const nonAuthorMaintains: NonNullable<RoundRecord['cross_review_outputs']>[number] =
    makeCrossOutput('agent-1', 'Architect', 'valid', {
      verdict: 'approve',
      note: 'Awaiting incorporation',
    });
  nonAuthorMaintains.output = {
    agreements: [],
    objections: [],
    proposals: [],
    position_changes: [{ ref: 'O-002', change: 'maintained', note: 'Still open' }],
    sign_off: { verdict: 'approve', note: 'Awaiting incorporation' },
  };
  const maintainedRound = makeRound({
    number: 3,
    new_objection_severities: [],
    cross_review_outputs: [
      nonAuthorMaintains,
      makeCrossOutput('agent-3', 'Analyst', 'valid', { verdict: 'approve', note: 'OK' }),
    ],
  });
  const blockedMaintained = evaluateExit([openObj], [maintainedRound], 3, 5, {
    minRounds: 3,
    blockOnOpenItems: false,
    requireCrossReviewSignOff: true,
  });
  assert.equal(blockedMaintained.end, false);
  assert.match(blockedMaintained.blockedReason ?? '', /Architect approved despite open objection/);
});


