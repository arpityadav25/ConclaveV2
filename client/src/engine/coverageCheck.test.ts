import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

if (!globalThis.crypto) {
  const { webcrypto } = await import('node:crypto');
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto });
}
if (typeof (globalThis as { window?: unknown }).window === 'undefined') {
  Object.defineProperty(globalThis, 'window', {
    value: {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    },
    configurable: true,
  });
}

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

const { ENGINE_RULES_VERSION } = await import('./depth');
const {
  COVERAGE_CHECK_FAILED_WARNING,
  countCompletedCoveragePassRounds,
  formatCoverageCheckLine,
  getRoundCoverageCheckLine,
  hasCompletedCoveragePass,
  listRequirementParts,
} = await import('./focusedPass');
const { parseAndValidateAgentTurn, renderAgentTurnTranscript } = await import('./validation');
const { replayFixture } = await import('./testing/replayHarness');
const { generateTestFocusedPassResponse } = await import('./testStandIn');
const { db } = await import('../db');
const { setCollabTestMode, startCollaborationRun } = await import('./runner');
const { loadKeyStore, setModelKey } = await import('../vault');

import type { ModelRecord, RequirementRecord, RequirementsContent } from '../db/types';
import type { RunFixture } from './runFixture';

const SIX_PART_REQ: RequirementsContent = {
  project_overview: {
    project_name: 'Coverage Proof Project',
    objective: 'Deliver a reliable offline planning workflow.',
    problem: 'Bare no_findings can bypass coverage checks.',
    intended_outcome: 'Every required area is verified against ledger evidence.',
  },
  final_output: {
    deliverable: 'Approved architecture blueprint.',
    structure: 'Executive summary and sections.',
    format: 'Markdown',
    confirmed: true,
  },
  functional_requirements: [
    'Support coverage verification against ledger IDs.',
    'Generate deterministic coverage summary lines.',
  ],
  non_functional_requirements: [
    { category: 'Reliability', items: ['Cap failed coverage-gate passes at two.'] },
  ],
  constraints: ['No implementation code in review turns.'],
  assumptions: ['Assumptions are excluded from requirement parts.'],
  open_questions: ['Open questions are excluded from requirement parts.'],
  important_decisions: [],
};

const P001_TEXT =
  'Baseline planning blueprint covers ledger verification, deterministic summary lines, cap at two passes, and no implementation code.';

const EVIDENCE_BY_PART_INDEX = [
  'Baseline planning blueprint',
  'covers ledger verification',
  'Baseline planning blueprint',
  'covers ledger verification',
  'deterministic summary lines',
  'cap at two passes',
  'no implementation code',
];

function makeSixPartCheck(
  ledgerId: string,
  partialIndex?: number
): Array<{ part_id: string; part?: string; status: 'covered' | 'partial' | 'not_covered'; ledger_ids: string[]; evidence?: string }> {
  const parts = listRequirementParts(SIX_PART_REQ);
  return parts.map((part, idx) =>
    partialIndex === idx
      ? { part_id: `R${idx + 1}`, part, status: 'partial', ledger_ids: [ledgerId] }
      : {
          part_id: `R${idx + 1}`,
          part,
          status: 'covered',
          ledger_ids: [ledgerId],
          evidence: EVIDENCE_BY_PART_INDEX[idx] ?? 'Baseline planning blueprint',
        }
  );
}

function makeFixture(configOverrides: Partial<RunFixture['config']> = {}): RunFixture {
  return {
    fixture_version: 1,
    name: 'Coverage Check Fixture',
    exported_at: '2026-12-21T00:00:00.000Z',
    requirements: { version: 1, content: SIX_PART_REQ },
    config: {
      depth: 'standard',
      min_rounds: 3,
      max_rounds: 6,
      token_budget: 200_000,
      block_on_open_items: true,
      require_cross_review_sign_off: true,
      focused_passes_enabled: true,
      min_rounds_mode: 'soft',
      coverage_gate_enabled: true,
      ...configOverrides,
    },
    model_slots: [{ slot: 'model_1', display_name: 'Model 1', context_window: 32_000 }],
    agents: [
      { id: 'orch', kind: 'orchestrator', name: 'Orchestrator', position: 0, primary_tag: null, secondary_tags: [], model_slot: 'model_1', fallback_model_slots: [] },
      { id: 'a1', kind: 'agent', name: 'Req Analyst', position: 1, primary_tag: 'requirements-analyst', secondary_tags: [], model_slot: 'model_1', fallback_model_slots: [] },
      { id: 'a2', kind: 'agent', name: 'Critic', position: 2, primary_tag: 'critic', secondary_tags: [], model_slot: 'model_1', fallback_model_slots: [] },
    ],
    calls: [],
  };
}

function makeConvergedR1Calls(): RunFixture['calls'] {
  return [
    {
      round: 1,
      step: 'agent_turns',
      agent_id: 'a1',
      agent_name: 'Req Analyst',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        agreements: [],
        objections: [],
        proposals: [{ text: P001_TEXT, rationale: 'Initial baseline.', revises: null }],
        position_changes: [],
      }),
    },
    {
      round: 1,
      step: 'agent_turns',
      agent_id: 'a2',
      agent_name: 'Critic',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        agreements: [{ ref: 'requirements', note: 'Baseline looks coherent.' }],
        objections: [],
        proposals: [],
        position_changes: [],
      }),
    },
    {
      round: 1,
      step: 'cross_review',
      agent_id: 'a1',
      agent_name: 'Req Analyst',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        agreements: [{ ref: 'P-001', note: 'Aligned.' }],
        objections: [],
        proposals: [],
        position_changes: [],
        sign_off: { verdict: 'approve', note: 'Ready.' },
      }),
    },
    {
      round: 1,
      step: 'cross_review',
      agent_id: 'a2',
      agent_name: 'Critic',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        agreements: [{ ref: 'P-001', note: 'Aligned.' }],
        objections: [],
        proposals: [],
        position_changes: [],
        sign_off: { verdict: 'approve', note: 'Ready.' },
      }),
    },
    {
      round: 1,
      step: 'orchestrator_update',
      agent_id: 'orch',
      agent_name: 'Orchestrator',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        ledger_operations: [
          { op: 'create', type: 'proposal', text: P001_TEXT, severity: null, author: 'a1', target: null, matches: null },
        ],
        rolling_summary: 'R1 agreed baseline P-001.',
      }),
    },
  ];
}

function makeOpenAiResp(content: string): Response {
  return new Response(
    JSON.stringify({
      id: 'cov-mock',
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

// 1. Coverage turn with no_findings and no coverage_check is invalid
test('1. Coverage turn with no_findings and no coverage_check is invalid', () => {
  const parts = listRequirementParts(SIX_PART_REQ);
  assert.equal(parts.length, 7); // objective, intended_outcome, deliverable, 2 FR, 1 NFR, 1 constraint
  const res = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      no_findings: true,
      no_findings_note: 'Nothing new.',
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: parts,
      validLedgerIds: ['P-001'],
    }
  );
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.ok(res.errors.some((e) => /coverage_check/i.test(e)));
  }
});

// 2. covered citing non-existent ledger id is invalid; real id is valid
test('2. coverage_check covered entry requires existing non-withdrawn/non-rejected ledger ID', () => {
  const parts = listRequirementParts(SIX_PART_REQ).slice(0, 3);
  const bad = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: parts.map((p, i) => ({ part_id: `R${i + 1}`, part: p, status: 'covered', ledger_ids: ['P-999'] })),
      no_findings: true,
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: parts,
      validLedgerIds: ['P-001'],
    }
  );
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.ok(bad.errors.some((e) => /P-999|existing/i.test(e)));
  }

  const good = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: parts.map((p, i) => ({
        part_id: `R${i + 1}`,
        part: p,
        status: 'covered',
        ledger_ids: ['P-001'],
        evidence: EVIDENCE_BY_PART_INDEX[i],
      })),
      no_findings: true,
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: parts,
      validLedgerIds: ['P-001'],
      ledgerTextById: { 'P-001': P001_TEXT },
    }
  );
  assert.equal(good.ok, true);
  if (good.ok) {
    assert.equal(good.output.coverage_check?.length, 3);
    assert.match(renderAgentTurnTranscript(good.output), /Coverage check: 3 of 3 parts covered/);
  }
});

// 3. partial entry without proposal is valid in v13 (engine creates gap proposal); with proposal is valid
test('3. partial or not_covered entry is valid without an agent proposal (no_findings still invalid)', () => {
  const parts = listRequirementParts(SIX_PART_REQ).slice(0, 3);
  const entries = [
    { part_id: 'R1', part: parts[0], status: 'covered', ledger_ids: ['P-001'], evidence: EVIDENCE_BY_PART_INDEX[0] },
    { part_id: 'R2', part: parts[1], status: 'partial', ledger_ids: ['P-001'] },
    { part_id: 'R3', part: parts[2], status: 'covered', ledger_ids: ['P-001'], evidence: EVIDENCE_BY_PART_INDEX[2] },
  ];

  const withoutProp = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: entries,
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: parts,
      validLedgerIds: ['P-001'],
      ledgerTextById: { 'P-001': P001_TEXT },
    }
  );
  assert.equal(withoutProp.ok, true);

  const withProp = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [{ text: 'Close partial coverage gap.', rationale: 'Add detail.', revises: null }],
      position_changes: [],
      coverage_check: entries,
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: parts,
      validLedgerIds: ['P-001'],
      ledgerTextById: { 'P-001': P001_TEXT },
    }
  );
  assert.equal(withProp.ok, true);

  // no_findings: true combined with a partial entry is corrected to false with warning (Batch 6J Part 1)
  const badNoFindings = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [{ text: 'Close partial coverage gap.', rationale: 'Add detail.', revises: null }],
      position_changes: [],
      coverage_check: entries,
      no_findings: true,
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: parts,
      validLedgerIds: ['P-001'],
    }
  );
  assert.equal(badNoFindings.ok, true);
  if (badNoFindings.ok) {
    assert.equal(badNoFindings.output.no_findings, false);
    assert.ok((badNoFindings.output.warnings ?? []).some((w) => w.includes('no_findings corrected from entries')));
  }
});

// 4. Missing, duplicate, or unknown part_id is invalid; all listed IDs exact-once is valid
test('4. Missing, duplicate, or unknown part_id is invalid', () => {
  const parts = listRequirementParts(SIX_PART_REQ);
  const missingOne = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: parts.slice(0, -1).map((p, i) => ({
        part_id: `R${i + 1}`,
        part: p,
        status: 'covered',
        ledger_ids: ['P-001'],
      })),
      no_findings: true,
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: parts,
      validLedgerIds: ['P-001'],
    }
  );
  assert.equal(missingOne.ok, false);
  if (!missingOne.ok) {
    assert.ok(missingOne.errors.some((e) => /R7|missing/i.test(e)));
  }

  const dupes = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: [
        ...parts.map((p, i) => ({ part_id: `R${i + 1}`, part: p, status: 'covered', ledger_ids: ['P-001'] })),
        { part_id: 'R1', status: 'covered', ledger_ids: ['P-001'] },
      ],
      no_findings: true,
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: parts,
      validLedgerIds: ['P-001'],
    }
  );
  assert.equal(dupes.ok, false);
  if (!dupes.ok) {
    assert.ok(dupes.errors.some((e) => /duplicate/i.test(e)));
  }

  const unknown = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: [
        ...parts.slice(0, -1).map((p, i) => ({ part_id: `R${i + 1}`, status: 'covered', ledger_ids: ['P-001'] })),
        { part_id: 'R99', status: 'covered', ledger_ids: ['P-001'] },
      ],
      no_findings: true,
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: parts,
      validLedgerIds: ['P-001'],
    }
  );
  assert.equal(unknown.ok, false);
  if (!unknown.ok) {
    assert.ok(unknown.errors.some((e) => /unknown.*R99|R99/i.test(e)));
  }
});

// 5. Fully covered, valid check with no_findings: true satisfies gate and shows coverage line in round summary
test('5. Valid all-covered coverage pass satisfies gate and emits deterministic coverage line', async () => {
  const fixture = makeFixture();
  const sixPartsCheck = makeSixPartCheck('P-001');
  const approxExtraTokens = Math.ceil(JSON.stringify({ coverage_check: sixPartsCheck.slice(0, 6) }).length / 4);
  console.log(`[COVERAGE_OUTPUT_TOKENS] six_parts_extra_output_tokens≈${approxExtraTokens}`);

  fixture.calls = [
    ...makeConvergedR1Calls(),
    {
      round: 2,
      step: 'focused_turns',
      agent_id: 'a1',
      agent_name: 'Req Analyst',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        agreements: [],
        objections: [],
        proposals: [],
        position_changes: [],
        coverage_check: sixPartsCheck,
        no_findings: true,
        no_findings_note: 'All parts covered.',
      }),
    },
  ];
  const res = await replayFixture(fixture);
  assert.equal(res.endReason, 'early_exit');
  assert.equal(hasCompletedCoveragePass(res.rounds), true);
  const r2 = res.rounds.find((r) => r.number === 2)!;
  assert.equal(getRoundCoverageCheckLine(r2), 'Coverage check: 7 of 7 parts covered');
  const r2Summary = res.messages.find((m) => m.round === 2 && m.event_kind === 'round_summary');
  assert.ok(r2Summary?.content.includes('Coverage check: 7 of 7 parts covered'));

  // Test stand-in produces valid coverage_check directly
  const standIn = generateTestFocusedPassResponse({
    roundNumber: 2,
    lens: 'coverage',
    approvedReq: SIX_PART_REQ,
    ledger: res.ledger,
  });
  const standInCheck = parseAndValidateAgentTurn(standIn.rawText, {
    allowSignOff: false,
    isFocusedPass: true,
    focusedLens: 'coverage',
    requirementParts: listRequirementParts(SIX_PART_REQ),
    validLedgerIds: res.ledger.map((i) => i.id),
    ledgerTextById: new Map(res.ledger.map((i) => [i.id, i.text])),
  });
  assert.equal(standInCheck.ok, true);
  assert.equal(
    formatCoverageCheckLine([
      ...makeSixPartCheck('P-001', 2).slice(0, 6),
    ]),
    'Coverage check: 5 of 6 parts covered, 1 partial'
  );
});

// 6. Invalid twice -> second coverage pass scheduled; after 2 passes gate satisfied with warning, no loop
test('6. Invalid coverage passes retry once, cap at 2, emit warning, and do not loop', async () => {
  const projectId = 'proj-cov-invalid-twice';
  await setCollabTestMode(false);
  const now = Date.now();
  await db.projects.put({ id: projectId, name: 'Cov Fail', created_at: now, updated_at: now });
  const req: RequirementRecord = {
    id: `req-${projectId}`,
    project_id: projectId,
    version: 1,
    status: 'approved',
    content: SIX_PART_REQ,
    approved_at: now,
    created_at: now,
    updated_at: now,
  };
  await db.requirements.put(req);
  const model: ModelRecord = {
    id: `m-${projectId}`,
    display_name: 'Mock',
    provider_type: 'openai_compatible',
    base_url: 'http://127.0.0.1:0/v1',
    model_id: 'mock-1',
    key_last4: '0000',
    has_key: true,
    context_window: 32_000,
    max_output_tokens: 4_096,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: now,
    updated_at: now,
  };
  await db.models.put(model);
  await loadKeyStore();
  await setModelKey(model.id, 'test-key');
  await db.tags.put({
    id: 'requirements-analyst',
    name: 'Requirements Analyst',
    category: 'Planning',
    mission: 'Check coverage.',
    focus_areas: ['Coverage'],
    challenges: ['Gaps'],
    out_of_scope: ['Code'],
    output_format: 'JSON',
    is_seeded: true,
    updated_at: now,
  });
  await db.agents.bulkPut([
    { id: `orch-${projectId}`, project_id: projectId, kind: 'orchestrator', name: 'Orchestrator', primary_tag: null, secondary_tags: [], model_id: model.id, position: 0, created_at: now, updated_at: now },
    { id: `a1-${projectId}`, project_id: projectId, kind: 'agent', name: 'Req Analyst', primary_tag: 'requirements-analyst', secondary_tags: [], model_id: model.id, position: 1, created_at: now, updated_at: now },
    { id: `a2-${projectId}`, project_id: projectId, kind: 'agent', name: 'Critic', primary_tag: 'requirements-analyst', secondary_tags: [], model_id: model.id, position: 2, created_at: now, updated_at: now },
  ]);

  const origFetch = globalThis.fetch;
  let orchCalls = 0;
  let coverageCalls = 0;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const system = body.messages?.[0]?.content ?? '';
    if (system.includes('# Focused Pass Protocol')) {
      coverageCalls += 1;
      // Always return bare no_findings (missing coverage_check) even on repair retry
      return makeOpenAiResp(
        JSON.stringify({
          agreements: [],
          objections: [],
          proposals: [],
          position_changes: [],
          no_findings: true,
        })
      );
    }
    if (system.includes('# Orchestrator Ledger-Update Protocol')) {
      orchCalls += 1;
      return makeOpenAiResp(
        JSON.stringify({
          ledger_operations: orchCalls === 1
            ? [{ op: 'create', type: 'proposal', text: 'Baseline plan.', severity: null, author: `a1-${projectId}`, target: null, matches: null }]
            : [],
          rolling_summary: `Orch summary ${orchCalls}.`,
        })
      );
    }
    if (system.includes('# Cross-Review Protocol')) {
      return makeOpenAiResp(
        JSON.stringify({
          agreements: [{ ref: 'P-001', note: 'Aligned.' }],
          objections: [],
          proposals: [],
          position_changes: [],
          sign_off: { verdict: 'approve', note: 'Approve.' },
        })
      );
    }
    return makeOpenAiResp(
      JSON.stringify({
        agreements: [],
        objections: [],
        proposals: [{ text: 'Baseline plan.', rationale: 'Start.', revises: null }],
        position_changes: [],
      })
    );
  }) as typeof globalThis.fetch;

  try {
    const ended = await startCollaborationRun(projectId, {
      depth: 'standard',
      minRounds: 2,
      maxRounds: 6,
      tokenBudget: 200_000,
    });
    assert.equal(ended.status, 'ended');
    assert.equal(ended.end_reason, 'early_exit');

    const rounds = await db.rounds.where('project_id').equals(projectId).sortBy('number');
    // R1 normal -> R2 coverage (invalid + repair) -> R3 coverage (invalid + repair) -> warning + exit!
    assert.equal(countCompletedCoveragePassRounds(rounds), 2);
    assert.equal(hasCompletedCoveragePass(rounds), true);
    assert.equal(rounds.length, 3);
    assert.equal(coverageCalls, 4); // 2 passes x (1 initial + 1 repair retry)

    const msgs = await db.messages.where('project_id').equals(projectId).toArray();
    assert.ok(msgs.some((m) => m.content.includes(COVERAGE_CHECK_FAILED_WARNING)));
    assert.ok((ended.ticker_events ?? []).some((t) => t.label.includes(COVERAGE_CHECK_FAILED_WARNING)));
  } finally {
    globalThis.fetch = origFetch;
  }
});

// 7. Other lenses still accept plain no_findings
test('7. premises, claims, and consistency lenses still accept plain no_findings', () => {
  for (const lens of ['premises', 'claims', 'consistency'] as const) {
    const res = parseAndValidateAgentTurn(
      JSON.stringify({
        agreements: [],
        objections: [],
        proposals: [],
        position_changes: [],
        no_findings: true,
        no_findings_note: `No ${lens} issues.`,
      }),
      {
        allowSignOff: false,
        isFocusedPass: true,
        focusedLens: lens,
        requirementParts: listRequirementParts(SIX_PART_REQ),
        validLedgerIds: ['P-001'],
      }
    );
    assert.equal(res.ok, true, `Expected ${lens} to accept plain no_findings`);
  }
});

// 8. Replay fixture: coverage finds gap (partial + proposal) -> normal round -> clean coverage pass
test('8. Replay harness runs gap coverage pass -> normal round -> clean coverage pass', async () => {
  const fixture = makeFixture({ depth: 'standard', min_rounds: 4, max_rounds: 6, min_rounds_mode: 'soft' });
  fixture.calls = [
    ...makeConvergedR1Calls(),
    // R2 coverage pass: 1 partial entry + gap proposal
    {
      round: 2,
      step: 'focused_turns',
      agent_id: 'a1',
      agent_name: 'Req Analyst',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        agreements: [],
        objections: [],
        proposals: [{ text: 'Add failure-handling details to blueprint.', rationale: 'Partial coverage found.', revises: null }],
        position_changes: [],
        coverage_check: makeSixPartCheck('P-001', 4),
      }),
    },
    {
      round: 2,
      step: 'orchestrator_update',
      agent_id: 'orch',
      agent_name: 'Orchestrator',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        ledger_operations: [
          { op: 'create', type: 'proposal', text: 'Add failure-handling details to blueprint.', severity: null, author: 'a1', target: null, matches: null },
        ],
        rolling_summary: 'R2 coverage pass added P-002.',
      }),
    },
    // R3 normal round resolves P-002 and converges
    {
      round: 3,
      step: 'agent_turns',
      agent_id: 'a1',
      agent_name: 'Req Analyst',
      model_slot: 'model_1',
      raw_response: JSON.stringify({ agreements: [{ ref: 'P-002', note: 'Agree.' }], objections: [], proposals: [], position_changes: [] }),
    },
    {
      round: 3,
      step: 'agent_turns',
      agent_id: 'a2',
      agent_name: 'Critic',
      model_slot: 'model_1',
      raw_response: JSON.stringify({ agreements: [{ ref: 'P-002', note: 'Agree.' }], objections: [], proposals: [], position_changes: [] }),
    },
    {
      round: 3,
      step: 'cross_review',
      agent_id: 'a1',
      agent_name: 'Req Analyst',
      model_slot: 'model_1',
      raw_response: JSON.stringify({ agreements: [{ ref: 'P-002', note: 'Approved.' }], objections: [], proposals: [], position_changes: [], sign_off: { verdict: 'approve', note: 'Ready.' } }),
    },
    {
      round: 3,
      step: 'cross_review',
      agent_id: 'a2',
      agent_name: 'Critic',
      model_slot: 'model_1',
      raw_response: JSON.stringify({ agreements: [{ ref: 'P-002', note: 'Approved.' }], objections: [], proposals: [], position_changes: [], sign_off: { verdict: 'approve', note: 'Ready.' } }),
    },
    {
      round: 3,
      step: 'orchestrator_update',
      agent_id: 'orch',
      agent_name: 'Orchestrator',
      model_slot: 'model_1',
      raw_response: JSON.stringify({ ledger_operations: [], rolling_summary: 'R3 accepted P-002; converged.' }),
    },
    // R4 premises (since R2 was already a valid coverage pass!) -> empty -> soft early_exit at R4!
    {
      round: 4,
      step: 'focused_turns',
      agent_id: 'a2',
      agent_name: 'Critic',
      model_slot: 'model_1',
      raw_response: JSON.stringify({ agreements: [], objections: [], proposals: [], position_changes: [], no_findings: true }),
    },
    {
      round: 4,
      step: 'focused_turns',
      agent_id: 'a1',
      agent_name: 'Req Analyst',
      model_slot: 'model_1',
      raw_response: JSON.stringify({ agreements: [], objections: [], proposals: [], position_changes: [], no_findings: true }),
    },
  ];
  const res = await replayFixture(fixture);
  assert.equal(res.exhausted, false, JSON.stringify(res.runState.paused_error));
  assert.equal(res.mismatches.length, 0, JSON.stringify(res.mismatches));
  assert.equal(res.endReason, 'early_exit');
  assert.equal(res.rounds.length, 4);
  assert.equal(res.rounds[1].kind, 'focused');
  assert.equal(res.rounds[1].lens, 'coverage');
  assert.equal(getRoundCoverageCheckLine(res.rounds[1]), 'Coverage check: 6 of 7 parts covered, 1 partial');
  assert.equal(res.rounds[2].kind, 'normal');
  assert.equal(res.rounds[3].kind, 'focused');
  assert.equal(res.rounds[3].lens, 'premises');
});

// 9. ENGINE_RULES_VERSION is 16
test('9. ENGINE_RULES_VERSION is 16', () => {
  assert.equal(ENGINE_RULES_VERSION, 16);
});
