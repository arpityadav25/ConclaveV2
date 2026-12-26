import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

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
        source: url.endsWith('.md?raw')
          ? 'export default "Test prompt";'
          : 'export const DEFAULT_ORCHESTRATOR_PROMPT = "Test orchestrator prompt";\n' +
            'export const DEFAULT_AGENT_RULES = "Test agent rules";\n' +
            'export const SEED_TAGS = [];\n' +
            'export const SEED_PRESETS = [];\n',
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { evaluateExit, shouldSkipCrossReviewForLowChangeRound } = await import('./exit');
const {
  applyLedgerOperations,
  assignRoundProvisionalIds,
  formatRoundProvisionalIdsText,
} = await import('./ledger');
const { buildAgentTurnContext, buildOrchestratorUpdateContext } = await import('./context');
const { parseAndValidateOrchestratorUpdate } = await import('./validation');

type AgentRecord = import('@/db/types').AgentRecord;
type LedgerItemRecord = import('@/db/types').LedgerItemRecord;
type RoundAgentOutputRecord = import('@/db/types').RoundAgentOutputRecord;
type RoundRecord = import('@/db/types').RoundRecord;
type RequirementRecord = import('@/db/types').RequirementRecord;

function makeAgent(
  id: string,
  name: string,
  kind: 'agent' | 'orchestrator' = 'agent'
): AgentRecord {
  return {
    id,
    project_id: 'proj-p2',
    kind,
    name,
    primary_tag: null,
    secondary_tags: [],
    model_id: 'model-1',
    position: 0,
    created_at: 1,
    updated_at: 1,
  };
}

function makeTurn(
  agent: AgentRecord,
  overrides: Partial<NonNullable<RoundAgentOutputRecord['output']>> = {},
  status: 'valid' | 'invalid' = 'valid'
): RoundAgentOutputRecord {
  return {
    agent_id: agent.id,
    agent_name: agent.name,
    primary_tag: null,
    position: 0,
    model_used: 'test-model',
    tokens_in: 100,
    tokens_out: 50,
    latency_ms: 10,
    status,
    validation_error: status === 'invalid' ? 'invalid' : null,
    raw_response: '{}',
    created_at: 1,
    output:
      status === 'valid'
        ? {
            position_changes: [],
            objections: [],
            proposals: [],
            agreements: [],
            ...overrides,
          }
        : null,
  };
}

function makeLedgerItem(
  overrides: Partial<LedgerItemRecord> &
    Pick<LedgerItemRecord, 'id' | 'type' | 'status' | 'text' | 'author_agent'>
): LedgerItemRecord {
  return {
    project_id: 'proj-p2',
    author_name: overrides.author_agent,
    round: 1,
    updated_round: 1,
    severity: null,
    target_id: null,
    raise_count: 1,
    last_raised_round: 1,
    position_changed_since_last_raise: false,
    requires_user_approval: false,
    history: [],
    created_at: 1,
    ...overrides,
  };
}

function makeRound(
  number: number,
  agentOutputs: RoundAgentOutputRecord[],
  crossReviewOutputs?: RoundAgentOutputRecord[],
  overrides: Partial<RoundRecord> = {}
): RoundRecord {
  return {
    id: `proj-p2:r${number}`,
    project_id: 'proj-p2',
    number,
    summary: `Round ${number}`,
    outcome: null,
    status: 'complete',
    step: 'complete',
    end_reason: null,
    max_rounds: 6,
    skipped_agents: [],
    next_agent_position: agentOutputs.length,
    agent_outputs: agentOutputs,
    ...(crossReviewOutputs ? { cross_review_outputs: crossReviewOutputs } : {}),
    started_at: number,
    completed_at: number,
    ...overrides,
  };
}

function makeReqs(): RequirementRecord {
  return {
    id: 'req-1',
    project_id: 'proj-p2',
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: 'Pass 2 Service',
        objective: 'Produce a structured technical design for the service.',
        problem: 'Need reliable service architecture.',
        intended_outcome: 'Ready-to-implement design.',
      },
      functional_requirements: ['Handle webhooks safely'],
      non_functional_requirements: [],
      constraints: [],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
    change_summary: 'Initial',
    source: 'user',
    created_at: 1,
  } as unknown as RequirementRecord;
}

const a1 = makeAgent('agent-1', 'Researcher');
const a2 = makeAgent('agent-2', 'Skeptic');
const orch = makeAgent('orch-1', 'Orchestrator', 'orchestrator');
const agentsById = new Map([
  [a1.id, a1],
  [a2.id, a2],
  [orch.id, orch],
]);

test('shouldSkipCrossReviewForLowChangeRound skips only on safe live convergence or author-withdrawal housekeeping rounds', () => {
  const cleanPriorRound = makeRound(
    1,
    [makeTurn(a1), makeTurn(a2)],
    [
      makeTurn(a1, { sign_off: { verdict: 'approve', note: 'looks good' } }),
      makeTurn(a2, { sign_off: { verdict: 'approve', note: 'looks good' } }),
    ]
  );
  const objectingPriorRound = makeRound(
    1,
    [makeTurn(a1), makeTurn(a2)],
    [
      makeTurn(a1, { sign_off: { verdict: 'approve', note: 'ok' } }),
      makeTurn(a2, { sign_off: { verdict: 'object', note: 'still have concern' } }),
    ]
  );

  // Skips on live round >= 2 with zero new items and zero open items
  const skipClean = shouldSkipCrossReviewForLowChangeRound({
    roundNumber: 2,
    testMode: false,
    phase1Outputs: [makeTurn(a1), makeTurn(a2)],
    ledger: [
      makeLedgerItem({
        id: 'P-001',
        type: 'proposal',
        status: 'accepted',
        text: 'Done',
        author_agent: a1.id,
      }),
    ],
    priorRounds: [cleanPriorRound],
  });
  assert.equal(skipClean.skip, true);

  // Skips on housekeeping round when author withdraws all remaining open items (even if matched by display name)
  const openObj = makeLedgerItem({
    id: 'O-001',
    type: 'objection',
    status: 'open',
    severity: 'high',
    text: 'Missing source policy',
    author_agent: 'Skeptic',
  });
  const skipHousekeeping = shouldSkipCrossReviewForLowChangeRound({
    roundNumber: 2,
    testMode: false,
    phase1Outputs: [
      makeTurn(a1),
      makeTurn(a2, {
        position_changes: [{ ref: 'O-001', change: 'withdrawn', note: 'Withdrawing O-001 now.' }],
      }),
    ],
    ledger: [openObj],
    priorRounds: [cleanPriorRound],
  });
  assert.equal(skipHousekeeping.skip, true);

  // Does NOT skip when note negates withdrawal
  assert.equal(
    shouldSkipCrossReviewForLowChangeRound({
      roundNumber: 2,
      testMode: false,
      phase1Outputs: [
        makeTurn(a1),
        makeTurn(a2, {
          position_changes: [
            { ref: 'O-001', change: 'maintained', note: 'I am not withdrawing O-001 yet.' },
          ],
        }),
      ],
      ledger: [openObj],
      priorRounds: [cleanPriorRound],
    }).skip,
    false
  );

  // Does NOT skip when non-author tries to withdraw
  assert.equal(
    shouldSkipCrossReviewForLowChangeRound({
      roundNumber: 2,
      testMode: false,
      phase1Outputs: [
        makeTurn(a1, {
          position_changes: [{ ref: 'O-001', change: 'withdrawn', note: 'Withdrawing O-001.' }],
        }),
        makeTurn(a2),
      ],
      ledger: [openObj],
      priorRounds: [cleanPriorRound],
    }).skip,
    false
  );

  // Does NOT skip when author revises an open objection (not a withdrawal)
  assert.equal(
    shouldSkipCrossReviewForLowChangeRound({
      roundNumber: 2,
      testMode: false,
      phase1Outputs: [
        makeTurn(a1),
        makeTurn(a2, {
          position_changes: [
            { ref: 'O-001', change: 'revised', note: 'Narrowing O-001 to focus on regional data.' },
          ],
        }),
      ],
      ledger: [openObj],
      priorRounds: [cleanPriorRound],
    }).skip,
    false
  );

  // Does NOT skip when prior normal round had an invalid cross-review turn or missing sign_off
  assert.equal(
    shouldSkipCrossReviewForLowChangeRound({
      roundNumber: 2,
      testMode: false,
      phase1Outputs: [makeTurn(a1), makeTurn(a2)],
      ledger: [],
      priorRounds: [
        makeRound(
          1,
          [makeTurn(a1), makeTurn(a2)],
          [
            makeTurn(a1, { sign_off: { verdict: 'approve', note: 'ok' } }),
            makeTurn(a2, {}, 'invalid'),
          ]
        ),
      ],
    }).skip,
    false
  );
  assert.equal(
    shouldSkipCrossReviewForLowChangeRound({
      roundNumber: 2,
      testMode: false,
      phase1Outputs: [makeTurn(a1), makeTurn(a2)],
      ledger: [],
      priorRounds: [
        makeRound(
          1,
          [makeTurn(a1), makeTurn(a2)],
          [
            makeTurn(a1, { sign_off: { verdict: 'approve', note: 'ok' } }),
            makeTurn(a2),
          ]
        ),
      ],
    }).skip,
    false
  );

  // Does NOT skip on round 1, in testMode, with invalid turn, with new proposal/objection, or after prior 'object' sign-off
  assert.equal(
    shouldSkipCrossReviewForLowChangeRound({
      roundNumber: 1,
      testMode: false,
      phase1Outputs: [makeTurn(a1), makeTurn(a2)],
      ledger: [],
      priorRounds: [cleanPriorRound],
    }).skip,
    false
  );
  assert.equal(
    shouldSkipCrossReviewForLowChangeRound({
      roundNumber: 2,
      testMode: true,
      phase1Outputs: [makeTurn(a1), makeTurn(a2)],
      ledger: [],
      priorRounds: [cleanPriorRound],
    }).skip,
    false
  );
  assert.equal(
    shouldSkipCrossReviewForLowChangeRound({
      roundNumber: 2,
      testMode: false,
      phase1Outputs: [makeTurn(a1), makeTurn(a2, {}, 'invalid')],
      ledger: [],
      priorRounds: [cleanPriorRound],
    }).skip,
    false
  );
  assert.equal(
    shouldSkipCrossReviewForLowChangeRound({
      roundNumber: 2,
      testMode: false,
      phase1Outputs: [
        makeTurn(a1, {
          proposals: [
            { text: 'Add caching layer.', rationale: 'Cut read latency.', revises: null },
          ],
        }),
        makeTurn(a2),
      ],
      ledger: [],
      priorRounds: [cleanPriorRound],
    }).skip,
    false
  );
  assert.equal(
    shouldSkipCrossReviewForLowChangeRound({
      roundNumber: 2,
      testMode: false,
      phase1Outputs: [makeTurn(a1), makeTurn(a2)],
      ledger: [],
      priorRounds: [objectingPriorRound],
    }).skip,
    false
  );
});

test('evaluateExit blocks early_exit when cross_review_skipped_reason is set (Part 0)', () => {
  const r1Approved = makeRound(
    1,
    [makeTurn(a1), makeTurn(a2)],
    [
      makeTurn(a1, { sign_off: { verdict: 'approve', note: 'ok' } }),
      makeTurn(a2, { sign_off: { verdict: 'approve', note: 'ok' } }),
    ]
  );
  const r1Objected = makeRound(
    1,
    [makeTurn(a1), makeTurn(a2)],
    [
      makeTurn(a1, { sign_off: { verdict: 'approve', note: 'ok' } }),
      makeTurn(a2, { sign_off: { verdict: 'object', note: 'blocking gap' } }),
    ]
  );
  const r2Skipped = makeRound(2, [makeTurn(a1), makeTurn(a2)], undefined, {
    cross_review_skipped_reason: 'no new objections or proposals and no open items remaining',
  });

  const cleanExit = evaluateExit([], [r1Approved, r2Skipped], 2, 6, {
    minRounds: 2,
    requireCrossReviewSignOff: true,
    blockOnOpenItems: true,
  });
  assert.equal(cleanExit.end, false);
  assert.match(
    cleanExit.blockedReason ?? '',
    /Confirmation needed: cross-review was skipped this round/
  );

  const blockedExit = evaluateExit([], [r1Objected, r2Skipped], 2, 6, {
    minRounds: 2,
    requireCrossReviewSignOff: true,
    blockOnOpenItems: true,
  });
  assert.equal(blockedExit.end, false);
  assert.match(
    blockedExit.blockedReason ?? '',
    /Confirmation needed: cross-review was skipped this round/
  );
});

test('provisional IDs assign deterministically and render only when Phase 1 raises new items', () => {
  assert.deepEqual(assignRoundProvisionalIds([makeTurn(a1), makeTurn(a2)]), []);

  const phase1 = [
    makeTurn(a1, {
      proposals: [
        {
          text: 'Add rate limiting with token bucket algorithm.',
          rationale: 'Prevent bursts.',
          revises: null,
        },
      ],
    }),
    makeTurn(a2, {
      objections: [
        {
          text: 'Token bucket state fails without distributed store.',
          severity: 'high',
          target: 'NEW-P1',
          evidence: 'Multi-instance deployments drift.',
          fix: 'Use Redis.',
          repeats: null,
        },
      ],
      proposals: [
        {
          text: 'Back token bucket counters with Redis cluster.',
          rationale: 'Shared limits across nodes.',
          revises: 'NEW-P1',
        },
      ],
    }),
  ];
  const assigned = assignRoundProvisionalIds(phase1);
  assert.deepEqual(
    assigned.map((x) => `${x.provisionalId}:${x.type}:${x.agentId}`),
    [
      'NEW-P1:proposal:agent-1',
      'NEW-P2:proposal:agent-2',
      'NEW-O1:objection:agent-2',
    ]
  );
  assert.match(
    formatRoundProvisionalIdsText(assigned, 'cross_review'),
    /NEW-P1[\s\S]*NEW-P2[\s\S]*NEW-O1/
  );
  assert.match(formatRoundProvisionalIdsText(assigned, 'orchestrator'), /provisional_id/);

  const crossCtx = buildAgentTurnContext({
    agent: a1,
    phase: 'cross_review',
    roundNumber: 1,
    maxRounds: 6,
    approvedReq: makeReqs(),
    ledger: [],
    tagsById: new Map(),
    agentRules: 'rules',
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: phase1,
    contextWindow: 32_000,
  });
  assert.equal(crossCtx.ok, true);
  if (crossCtx.ok) {
    const promptText = crossCtx.messages.map((m) => m.content).join('\n');
    assert.match(promptText, /Provisional IDs for New Items This Round/);
    assert.match(promptText, /NEW-P1/);
    assert.match(promptText, /NEW-O1/);
  }

  const orchCtx = buildOrchestratorUpdateContext({
    orchestrator: orch,
    orchestratorPrompt: 'orch prompt',
    approvedReq: makeReqs(),
    ledger: [],
    previousSummary: '',
    round: makeRound(1, phase1),
    contextWindow: 32_000,
  });
  assert.equal(orchCtx.ok, true);
  if (orchCtx.ok) {
    const promptText = orchCtx.messages.map((m) => m.content).join('\n');
    assert.match(promptText, /Provisional IDs for Phase 1 Items This Round/);
    assert.match(promptText, /"provisional_id"/);
  }

  // Empty Phase 1 omits section
  const emptyCrossCtx = buildAgentTurnContext({
    agent: a1,
    phase: 'cross_review',
    roundNumber: 1,
    maxRounds: 6,
    approvedReq: makeReqs(),
    ledger: [],
    tagsById: new Map(),
    agentRules: 'rules',
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [makeTurn(a1), makeTurn(a2)],
    contextWindow: 32_000,
  });
  assert.equal(emptyCrossCtx.ok, true);
  if (emptyCrossCtx.ok) {
    const promptText = emptyCrossCtx.messages.map((m) => m.content).join('\n');
    assert.doesNotMatch(promptText, /Provisional IDs for New Items This Round/);
  }
});

test('parseAndValidateOrchestratorUpdate preserves uppercase provisional_id and applyLedgerOperations remaps reordered, duplicate, merged, and targeted refs', () => {
  const parsed = parseAndValidateOrchestratorUpdate(
    JSON.stringify({
      ledger_operations: [
        {
          op: 'create',
          provisional_id: 'new-p1',
          type: 'proposal',
          text: 'Use strict JSON schema validation on all webhook endpoints.',
          author: 'agent-1',
          target: null,
        },
        {
          op: 'create',
          provisional_id: 'new-o1',
          type: 'objection',
          severity: 'high',
          text: 'Schema validation overhead may increase tail latency.',
          author: 'agent-2',
          target: 'NEW-P1',
          evidence: 'Large payloads take longer to parse.',
          fix: 'Enforce payload size caps.',
        },
        {
          op: 'update',
          id: 'NEW-P1',
          status: 'open',
          note: 'Cross-referenced before create order resolved.',
        },
      ],
      rolling_summary: 'Validated webhook schema proposal and objection.',
    }),
    []
  );
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.errors.join('; '));
  if (!parsed.ok) return;
  assert.equal(
    parsed.operations[0].op === 'create' ? parsed.operations[0].provisional_id : null,
    'NEW-P1'
  );
  assert.equal(
    parsed.operations[1].op === 'create' ? parsed.operations[1].provisional_id : null,
    'NEW-O1'
  );

  // Existing proposal P-001 + existing objection O-001 to verify duplicate proposal suppression and objection merge mapping
  const existing: LedgerItemRecord[] = [
    makeLedgerItem({
      id: 'P-001',
      type: 'proposal',
      status: 'accepted',
      text: 'Enforce PostgreSQL row-level security policies on tenant tables.',
      author_agent: a1.id,
      author_name: a1.name,
    }),
    makeLedgerItem({
      id: 'O-001',
      type: 'objection',
      status: 'open',
      severity: 'high',
      text: 'Unindexed tenant_id columns will cause sequential scans under row-level security.',
      author_agent: a2.id,
      author_name: a2.name,
      target_id: 'P-001',
    }),
  ];

  const roundTurns = [
    makeTurn(a1, {
      proposals: [
        {
          text: 'Enforce PostgreSQL row-level security policies on tenant tables.',
          rationale: 'Tenant isolation.',
          revises: null,
        },
        {
          text: 'Add composite indexes for every tenant-scoped query path.',
          rationale: 'Avoid sequential scans.',
          revises: null,
        },
      ],
    }),
    makeTurn(a2, {
      objections: [
        {
          text: 'Unindexed tenant_id columns will cause sequential scans under row-level security.',
          severity: 'high',
          target: 'NEW-P1',
          evidence: 'EXPLAIN shows seq scan.',
          fix: 'Index tenant_id.',
          repeats: 'O-001',
        },
        {
          text: 'Composite index write amplification hurts bulk ingest throughput.',
          severity: 'low',
          target: 'NEW-P2',
          evidence: 'Bulk loads slow down.',
          fix: 'Batch inserts.',
          repeats: null,
        },
      ],
      position_changes: [
        {
          ref: 'NEW-O2',
          change: 'withdrawn',
          note: 'Withdrawing NEW-O2 after confirming ingest volume is low.',
        },
      ],
    }),
  ];

  const res = applyLedgerOperations(
    'proj-p2',
    2,
    existing,
    [
      // Same-batch update referencing NEW-P1 (which will be suppressed as duplicate of P-001)
      {
        op: 'update',
        id: 'NEW-P1',
        status: 'accepted',
        text: null,
        note: 'Duplicate reference mapped to P-001.',
      },
      // Same-batch author withdrawal referencing NEW-O2 before create op appears
      {
        op: 'update',
        id: 'NEW-O2',
        status: 'withdrawn',
        text: null,
        note: 'Author withdrew NEW-O2.',
      },
      // Create NEW-P2 FIRST in reversed order, and NEW-P1 duplicate AFTER
      {
        op: 'create',
        provisional_id: 'NEW-P2',
        type: 'proposal',
        text: 'Add composite indexes for every tenant-scoped query path.',
        author: a1.id,
        severity: null,
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
      {
        op: 'create',
        provisional_id: 'NEW-O2',
        type: 'objection',
        text: 'Composite index write amplification hurts bulk ingest throughput.',
        author: a2.id,
        severity: 'low',
        target: 'NEW-P2',
        evidence: 'Bulk loads slow down.',
        fix: 'Batch inserts.',
        matches: null,
      },
      {
        op: 'create',
        provisional_id: 'NEW-P1',
        type: 'proposal',
        text: 'Enforce PostgreSQL row-level security policies on tenant tables.',
        author: a1.id,
        severity: null,
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
      {
        op: 'create',
        provisional_id: 'NEW-O1',
        type: 'objection',
        text: 'Unindexed tenant_id columns will cause sequential scans under row-level security.',
        author: a2.id,
        severity: 'high',
        target: 'NEW-P1',
        evidence: 'EXPLAIN shows seq scan.',
        fix: 'Index tenant_id.',
        matches: 'O-001',
      },
    ],
    agentsById,
    roundTurns,
    100
  );

  assert.equal(res.rejectedOps.length, 0, res.rejectedOps.join('; '));
  assert.equal(res.provisionalIdMap?.['NEW-P1'], 'P-001');
  assert.equal(res.provisionalIdMap?.['NEW-O1'], 'O-001');
  const createdP2Id = res.provisionalIdMap?.['NEW-P2'];
  const createdO2Id = res.provisionalIdMap?.['NEW-O2'];
  assert.ok(createdP2Id && createdP2Id !== 'P-001');
  assert.ok(createdO2Id && createdO2Id !== 'O-001');

  // Target NEW-P2 resolved to real created P-002 ID
  const createdO2 = res.nextLedger.find((i) => i.id === createdO2Id);
  assert.equal(createdO2?.target_id, createdP2Id);

  // Author withdrawal citing NEW-O2 in position_changes applied to createdO2!
  assert.equal(createdO2?.status, 'withdrawn');

  // Deferred update referencing NEW-O2 applied cleanly to createdO2Id
  assert.ok(res.appliedUpdates.includes(createdO2Id));

  // Deferred update referencing suppressed duplicate NEW-P1 resolved to P-001 without rejection
  const p1 = res.nextLedger.find((i) => i.id === 'P-001');
  assert.ok(
    p1?.history?.some(
      (h) => h.action === 'merged_raise' && h.note.includes('duplicate suppressed')
    )
  );
  assert.equal(res.rejectedOps.length, 0);

  // Same-round proposal revising a provisional proposal (target: 'NEW-P1') is NOT falsely suppressed as duplicate
  const revBatch = applyLedgerOperations(
    'proj-p2',
    3,
    [],
    [
      {
        op: 'create',
        provisional_id: 'NEW-P1',
        type: 'proposal',
        text: 'Add Redis caching layer with 60 second TTL for API read endpoints.',
        author: a1.id,
        severity: null,
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
      {
        op: 'create',
        provisional_id: 'NEW-P2',
        type: 'proposal',
        text: 'Add Redis caching layer with 60 second TTL for API read endpoints and cache invalidation.',
        author: a2.id,
        severity: null,
        target: 'NEW-P1',
        evidence: null,
        fix: null,
        matches: null,
      },
    ],
    agentsById,
    [],
    200
  );
  assert.equal(revBatch.appliedCreates.length, 2);
  assert.notEqual(revBatch.provisionalIdMap?.['NEW-P1'], revBatch.provisionalIdMap?.['NEW-P2']);
});
