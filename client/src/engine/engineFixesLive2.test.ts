import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import type {
  AgentRecord,
  LedgerItemRecord,
  RequirementRecord,
  RoundAgentOutputRecord,
  RoundRecord,
  TagRecord,
} from '@/db/types';
import type { LedgerOperation } from './ledger';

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

const {
  appendSummaryCorrection,
  applyLedgerOperations,
  checkSummaryLedgerConsistency,
} = await import('./ledger');
const {
  buildAgentTurnContext,
  buildFocusedPassContext,
  buildOrchestratorUpdateContext,
} = await import('./context');
const { parseAndValidateAgentTurn } = await import('./validation');
const { ENGINE_RULES_VERSION } = await import('./depth');
const { FOCUSED_PASS_LENS_INSTRUCTIONS } = await import('./prompts');
const { formatSummaryPlainText } = await import('@/utils/textExportFormatters');

const skeptic: AgentRecord = {
  id: 'skeptic',
  project_id: 'p-live2',
  kind: 'agent',
  name: 'Skeptic',
  primary_tag: null,
  secondary_tags: [],
  model_id: 'm1',
  position: 1,
  created_at: 1,
  updated_at: 1,
};
const researcher: AgentRecord = {
  id: 'researcher',
  project_id: 'p-live2',
  kind: 'agent',
  name: 'Researcher',
  primary_tag: null,
  secondary_tags: [],
  model_id: 'm1',
  position: 2,
  created_at: 1,
  updated_at: 1,
};
const orch: AgentRecord = {
  id: 'orch',
  project_id: 'p-live2',
  kind: 'orchestrator',
  name: 'Orchestrator',
  primary_tag: null,
  secondary_tags: [],
  model_id: 'm1',
  position: 0,
  created_at: 1,
  updated_at: 1,
};
const agentsById = new Map<string, AgentRecord>([
  [skeptic.id, skeptic],
  [researcher.id, researcher],
  [orch.id, orch],
]);

function makeTurn(
  agentId: string,
  agentName: string,
  overrides: Partial<NonNullable<RoundAgentOutputRecord['output']>> = {}
): RoundAgentOutputRecord {
  return {
    agent_id: agentId,
    agent_name: agentName,
    primary_tag: null,
    position: 1,
    model_used: 'test-model',
    status: 'valid',
    validation_error: null,
    raw_response: '{}',
    output: {
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      sign_off: null,
      ...overrides,
    },
    tokens_in: 10,
    tokens_out: 10,
    latency_ms: 10,
    created_at: 1000,
  };
}

function makeRound(number: number, overrides: Partial<RoundRecord> = {}): RoundRecord {
  return {
    id: `r-${number}`,
    project_id: 'p-live2',
    number,
    max_rounds: 8,
    status: 'complete',
    step: 'complete',
    skipped_agents: [],
    next_agent_position: 0,
    agent_outputs: [],
    summary: `Round ${number} summary.`,
    outcome: null,
    end_reason: null,
    started_at: number * 1000,
    completed_at: number * 1000 + 500,
    ...overrides,
  };
}

function makeProposal(overrides: Partial<LedgerItemRecord> = {}): LedgerItemRecord {
  return {
    id: 'P-001',
    project_id: 'p-live2',
    type: 'proposal',
    text: 'Draft structured architecture covering R1.',
    author_agent: researcher.id,
    author_name: researcher.name,
    round: 1,
    severity: null,
    status: 'open',
    created_at: 1000,
    updated_round: 1,
    history: [],
    ...overrides,
  };
}

function makeObjection(overrides: Partial<LedgerItemRecord> = {}): LedgerItemRecord {
  return {
    id: 'O-002',
    project_id: 'p-live2',
    type: 'objection',
    text: 'Scope boundary missing.',
    author_agent: skeptic.id,
    author_name: skeptic.name,
    round: 1,
    severity: 'high',
    status: 'open',
    target_id: 'P-001',
    evidence: 'No explicit cutoff.',
    fix: 'Add explicit scope boundary to P-001.',
    created_at: 1000,
    updated_round: 1,
    history: [],
    ...overrides,
  };
}

const sampleReq: RequirementRecord = {
  id: 'req-1',
  project_id: 'p-live2',
  version: 1,
  status: 'approved',
  created_by: 'user',
  content: {
    project_overview: {
      project_name: 'Live2',
      objective: 'Build resilient architecture.',
      problem: 'Unresolved stances loop.',
      intended_outcome: 'Fast convergence.',
    },
    functional_requirements: ['Include caching layer', 'Document error recovery'],
    non_functional_requirements: [],
    constraints: ['Target 1,500 words'],
    assumptions: [],
    open_questions: [],
    important_decisions: [],
  },
  created_at: 1,
  updated_at: 1,
  approved_at: 1,
};

test('1. stale maintained stance clears when target item changes in a later round', () => {
  const p1 = makeProposal({ id: 'P-001', status: 'accepted', updated_round: 3 });
  const o2 = makeObjection({ id: 'O-002', target_id: 'P-001', updated_round: 2 });
  const r2 = makeRound(2, {
    cross_review_outputs: [
      makeTurn(skeptic.id, skeptic.name, {
        position_changes: [
          { ref: 'O-002', change: 'maintained', note: 'Open until P-001 is formally updated' },
        ],
      }),
    ],
  });

  const ops: LedgerOperation[] = [
    { op: 'update', id: 'O-002', status: 'resolved', text: null, note: 'P-001 accepted in R3' },
  ];
  const res = applyLedgerOperations('p-live2', 3, [p1, o2], ops, agentsById, [], 3000, [r2]);
  const updated = res.nextLedger.find((i) => i.id === 'O-002');
  assert.equal(updated?.status, 'resolved');
  assert.equal(res.rejectedOps.length, 0);
  assert.ok(
    updated?.history?.some((h) => h.note.includes('Stale maintained stance ignored'))
  );
});

test('2. unchanged target with silent author stays blocked next round, allowed after two silent rounds', () => {
  const p1 = makeProposal({ id: 'P-001', status: 'accepted', updated_round: 2 });
  const o2 = makeObjection({ id: 'O-002', target_id: 'P-001', updated_round: 2 });
  const r2 = makeRound(2, {
    cross_review_outputs: [
      makeTurn(skeptic.id, skeptic.name, {
        position_changes: [{ ref: 'O-002', change: 'maintained', note: 'Still open' }],
      }),
    ],
  });
  const ops: LedgerOperation[] = [
    { op: 'update', id: 'O-002', status: 'resolved', text: null, note: 'Covered by P-001' },
  ];

  // Round 3: only 1 silent round after R2 -> still blocked
  const resR3 = applyLedgerOperations('p-live2', 3, [p1, o2], ops, agentsById, [], 3000, [r2]);
  assert.equal(resR3.nextLedger.find((i) => i.id === 'O-002')?.status, 'open');
  assert.ok(resR3.rejectedOps.some((r) => r.includes('maintained')));

  // Round 4: 2 silent rounds after R2 (R3 and R4) -> allowed with stale note
  const r3 = makeRound(3, { agent_outputs: [] });
  const resR4 = applyLedgerOperations('p-live2', 4, [p1, o2], ops, agentsById, [], 4000, [r2, r3]);
  const resolvedR4 = resR4.nextLedger.find((i) => i.id === 'O-002');
  assert.equal(resolvedR4?.status, 'resolved');
  assert.ok(
    resolvedR4?.history?.some((h) => h.note.includes('Stale maintained stance ignored'))
  );
});

test('3. author restating maintained in later round blocks resolution again for a fresh window', () => {
  const p1 = makeProposal({ id: 'P-001', status: 'accepted', updated_round: 2 });
  const o2 = makeObjection({ id: 'O-002', target_id: 'P-001', updated_round: 2 });
  const r2 = makeRound(2, {
    agent_outputs: [
      makeTurn(skeptic.id, skeptic.name, {
        position_changes: [{ ref: 'O-002', change: 'maintained', note: 'Open' }],
      }),
    ],
  });
  const r3 = makeRound(3);
  const r4Turns = [
    makeTurn(skeptic.id, skeptic.name, {
      position_changes: [{ ref: 'O-002', change: 'maintained', note: 'Still not satisfied' }],
    }),
  ];
  const ops: LedgerOperation[] = [
    { op: 'update', id: 'O-002', status: 'resolved', text: null, note: 'Covered by P-001' },
  ];

  const res = applyLedgerOperations('p-live2', 4, [p1, o2], ops, agentsById, r4Turns, 4000, [r2, r3]);
  assert.equal(res.nextLedger.find((i) => i.id === 'O-002')?.status, 'open');
  assert.ok(res.rejectedOps.some((r) => r.includes('maintained')));
});

test('4. objection without target_id uses only the two-silent-rounds rule', () => {
  const p1 = makeProposal({ id: 'P-001', status: 'accepted', updated_round: 3 });
  const o2 = makeObjection({ id: 'O-002', target_id: null, updated_round: 2 });
  const r2 = makeRound(2, {
    agent_outputs: [
      makeTurn(skeptic.id, skeptic.name, {
        position_changes: [{ ref: 'O-002', change: 'maintained', note: 'General concern open' }],
      }),
    ],
  });
  const ops: LedgerOperation[] = [
    { op: 'update', id: 'O-002', status: 'resolved', text: null, note: 'Addressed by P-001' },
  ];

  // Even though P-001 updated in R3, O-002 has no target_id -> still blocked in R3
  const resR3 = applyLedgerOperations('p-live2', 3, [p1, o2], ops, agentsById, [], 3000, [r2]);
  assert.equal(resR3.nextLedger.find((i) => i.id === 'O-002')?.status, 'open');

  // Allowed in R4 after 2 silent rounds
  const resR4 = applyLedgerOperations(
    'p-live2',
    4,
    [p1, o2],
    ops,
    agentsById,
    [],
    4000,
    [r2, makeRound(3)]
  );
  assert.equal(resR4.nextLedger.find((i) => i.id === 'O-002')?.status, 'resolved');
});

test('5. explicit author withdrawal wording normalizes to withdrawn while non-author/negated/neutral notes stay unchanged and validation warns', () => {
  const oWithdraw = makeObjection({ id: 'O-010', author_agent: researcher.id, author_name: researcher.name, target_id: 'P-005' });
  const oMaintain = makeObjection({ id: 'O-011', author_agent: skeptic.id, author_name: skeptic.name, target_id: 'P-001' });
  const oNegated = makeObjection({ id: 'O-012', author_agent: skeptic.id, author_name: skeptic.name, target_id: 'P-001' });
  const oNonAuthor = makeObjection({ id: 'O-013', author_agent: skeptic.id, author_name: skeptic.name, target_id: 'P-001' });

  // Validation warning still appears
  const parsed = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [
        {
          ref: 'O-010',
          change: 'maintained',
          note: 'Withdrawing my coverage objection since P-005 covers it',
        },
      ],
    })
  );
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.ok(
      parsed.output.warnings?.some((w) => w.includes('withdrawal'))
    );
  }

  const turns = [
    makeTurn(researcher.id, researcher.name, {
      position_changes: [
        {
          ref: 'O-010',
          change: 'maintained',
          note: 'Withdrawing my coverage objection since P-005 covers it',
        },
        {
          ref: 'O-013',
          change: 'maintained',
          note: 'Withdrawing this objection on behalf of Skeptic',
        },
      ],
    }),
    makeTurn(skeptic.id, skeptic.name, {
      position_changes: [
        {
          ref: 'O-011',
          change: 'maintained',
          note: 'Maintaining O-002 as open until P-001 is updated',
        },
        {
          ref: 'O-012',
          change: 'revised',
          note: 'I do not withdraw this',
        },
      ],
    }),
  ];

  const ops: LedgerOperation[] = [
    { op: 'update', id: 'O-010', status: 'withdrawn', text: null, note: 'Withdrawn' },
    { op: 'update', id: 'O-011', status: 'resolved', text: null, note: 'Try resolve' },
    { op: 'update', id: 'O-013', status: 'withdrawn', text: null, note: 'Try non-author withdraw' },
  ];

  const res = applyLedgerOperations(
    'p-live2',
    2,
    [oWithdraw, oMaintain, oNegated, oNonAuthor, makeProposal({ id: 'P-001' }), makeProposal({ id: 'P-005' })],
    ops,
    agentsById,
    turns,
    2000
  );

  const r10 = res.nextLedger.find((i) => i.id === 'O-010');
  assert.equal(r10?.status, 'withdrawn');
  assert.ok(
    r10?.history?.some((h) => h.note === 'Interpreted as withdrawn from the note')
  );

  const r11 = res.nextLedger.find((i) => i.id === 'O-011');
  assert.equal(r11?.status, 'open');

  const r12 = res.nextLedger.find((i) => i.id === 'O-012');
  assert.equal(r12?.status, 'open');
  assert.equal(
    r12?.history?.some((h) => h.note === 'Interpreted as withdrawn from the note'),
    false
  );

  const r13 = res.nextLedger.find((i) => i.id === 'O-013');
  assert.equal(r13?.status, 'open');
  assert.ok(res.rejectedOps.some((r) => r.includes('O-013')));
});

test('6. summary consistency correction is appended to summary, visible to next-round contexts & exports, and skipped when consistent', () => {
  const openObj = makeObjection({ id: 'O-002', status: 'open' });
  const badSummary = 'Progress made. O-002 resolved this round.';
  const note = checkSummaryLedgerConsistency(badSummary, [openObj]);
  assert.ok(note);

  const corrected = appendSummaryCorrection(badSummary, note);
  assert.ok(corrected.startsWith(badSummary));
  assert.ok(corrected.includes(`Correction (the ledger is authoritative): ${note}`));

  const goodSummary = 'O-002 remains open awaiting update.';
  const noNote = checkSummaryLedgerConsistency(goodSummary, [openObj]);
  assert.equal(noNote, null);
  assert.equal(appendSummaryCorrection(goodSummary, noNote), goodSummary);

  const agentCtx = buildAgentTurnContext({
    agent: skeptic,
    tagsById: new Map<string, TagRecord>(),
    agentRules: 'Rules',
    approvedReq: sampleReq,
    ledger: [openObj],
    latestSummary: corrected,
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 3,
    maxRounds: 8,
    contextWindow: 32_000,
  });
  assert.equal(agentCtx.ok, true);
  if (agentCtx.ok) {
    assert.ok(
      agentCtx.messages.some((m) =>
        m.content.includes('Correction (the ledger is authoritative):')
      )
    );
  }

  const orchCtx = buildOrchestratorUpdateContext({
    orchestrator: orch,
    orchestratorPrompt: 'Prompt',
    approvedReq: sampleReq,
    ledger: [openObj],
    previousSummary: corrected,
    round: makeRound(3),
    contextWindow: 32_000,
  });
  assert.equal(orchCtx.ok, true);
  if (orchCtx.ok) {
    assert.ok(
      orchCtx.messages.some((m) =>
        m.content.includes('Correction (the ledger is authoritative):')
      )
    );
  }

  const exported = formatSummaryPlainText('Live2', [makeRound(2, { summary: corrected })], '2026-12-22');
  assert.ok(exported.includes('Correction (the ledger is authoritative):'));
});

test('7. coverage focused pass context includes full text of accepted/active/resolved items before open items; other lenses do not', () => {
  const longText = 'Caching layer using Redis with TTL invalidation and fallback memory store. '.repeat(6);
  const ledger: LedgerItemRecord[] = [
    makeProposal({ id: 'P-001', status: 'accepted', text: longText }),
    {
      id: 'D-001',
      project_id: 'p-live2',
      type: 'decision',
      text: 'Document error recovery runbook in section 4.',
      author_agent: orch.id,
      author_name: orch.name,
      round: 2,
      severity: null,
      status: 'active',
      created_at: 1000,
      updated_round: 2,
      history: [],
    },
    makeObjection({ id: 'O-001', status: 'resolved', text: 'Resolved timeout concern with backoff.' }),
  ];

  const covCtx = buildFocusedPassContext({
    agent: researcher,
    tagsById: new Map<string, TagRecord>(),
    agentRules: 'Rules',
    approvedReq: sampleReq,
    ledger,
    latestSummary: 'All closed.',
    lens: 'coverage',
    roundNumber: 7,
    maxRounds: 8,
    contextWindow: 32_000,
  });
  assert.equal(covCtx.ok, true);
  if (covCtx.ok) {
    const userText = covCtx.messages.map((m) => m.content).join('\n');
    const evIdx = userText.indexOf(
      'Coverage evidence: accepted proposals, active decisions and resolved items'
    );
    const openIdx = userText.indexOf('Open & Active Items');
    assert.ok(evIdx !== -1);
    assert.ok(openIdx !== -1 && evIdx < openIdx);
    assert.ok(
      userText.includes(
        'Closed or accepted items count as coverage; an empty open list does not mean a part is uncovered.'
      )
    );
    assert.ok(userText.includes('Document error recovery runbook in section 4.'));
    assert.ok(userText.includes('Resolved timeout concern with backoff.'));
    // Capped at 300 chars (297 + '...')
    assert.ok(userText.includes(`${longText.slice(0, 297)}...`));
  }

  const premisesCtx = buildFocusedPassContext({
    agent: researcher,
    tagsById: new Map<string, TagRecord>(),
    agentRules: 'Rules',
    approvedReq: sampleReq,
    ledger,
    latestSummary: 'All closed.',
    lens: 'premises',
    roundNumber: 7,
    maxRounds: 8,
    contextWindow: 32_000,
  });
  assert.equal(premisesCtx.ok, true);
  if (premisesCtx.ok) {
    const userText = premisesCtx.messages.map((m) => m.content).join('\n');
    assert.equal(
      userText.includes('Coverage evidence: accepted proposals, active decisions and resolved items'),
      false
    );
  }
});

test('8. coverage focused pass drops objections with a warning and allows proposals only', () => {
  assert.ok(
    FOCUSED_PASS_LENS_INSTRUCTIONS.coverage.includes(
      'Do not send objections on a coverage pass (any objections will be dropped)'
    )
  );

  const opts = {
    isFocusedPass: true,
    focusedLens: 'coverage' as const,
    expectedPartIds: ['R1'],
    validLedgerIds: new Set(['P-001']),
    ledgerTextById: new Map([['P-001', 'Caching layer proposal']]),
    requirementParts: ['Include caching layer'],
  };

  const withObjection = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [
        {
          text: 'Missing caching details',
          severity: 'high',
          evidence: 'No TTL specified',
          fix: 'Add TTL',
          target: 'R1',
        },
      ],
      proposals: [{ text: 'Add caching TTL proposal', target: 'R1' }],
      position_changes: [],
      coverage_check: [{ part_id: 'R1', status: 'partial', ledger_ids: ['P-001'] }],
    }),
    opts
  );
  assert.equal(withObjection.ok, true);
  if (withObjection.ok) {
    assert.equal(withObjection.output.objections.length, 0);
    assert.ok(
      (withObjection.output.warnings ?? []).some((w) => /dropped/i.test(w) && /objection/i.test(w))
    );
  }

  const proposalsOnly = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [{ text: 'Add caching TTL proposal', target: 'R1' }],
      position_changes: [],
      coverage_check: [{ part_id: 'R1', status: 'partial', ledger_ids: ['P-001'] }],
    }),
    opts
  );
  assert.equal(proposalsOnly.ok, true);
});

test('9. ENGINE_RULES_VERSION is 13', () => {
  assert.equal(ENGINE_RULES_VERSION, 13);
});
