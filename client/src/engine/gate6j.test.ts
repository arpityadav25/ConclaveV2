import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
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

import type {
  AgentRecord,
  LedgerItemRecord,
  ModelRecord,
  RequirementRecord,
  RequirementsContent,
  RoundAgentOutputRecord,
  RoundRecord,
} from '@/db/types';
import type { RunFixture } from './runFixture';

const { db, collabRunSettingKey } = await import('@/db');
const { ENGINE_RULES_VERSION, isCrossReviewEnabled } = await import('./depth');
const {
  deriveEqualSplitSectionBudgets,
  computeFinalOutputAutoChecks,
  extractDeliverableBody,
  formatAutoChecksLines,
  matchSectionBudgets,
  parseSectionBudgets,
} = await import('./deliverableChecks');
const { evaluateExit, shouldSkipCrossReviewForLowChangeRound } = await import('./exit');
const {
  formatFocusedPassLensLabel,
  formatUncheckedLensExitSentence,
  formatWaivedLensExitSentence,
} = await import('./focusedPass');
const { ensureCoverageGapProposals } = await import('./ledger');
const { formatRoundProgressLine } = await import('./progress');
const { stopCollaborationRun } = await import('./runner');
const { replayFixture } = await import('./testing/replayHarness');
const { parseAndValidateAgentTurn } = await import('./validation');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
const ATTACHED_DELIVERABLE_PATH = path.join(
  ROOT,
  'public/assets/aistudio/youtube-script_final-deliverable_2026-12-25_1__9f08aa15.txt'
);

const a1: AgentRecord = {
  id: 'a1',
  project_id: 'p-6j',
  name: 'Writer',
  kind: 'agent',
  primary_tag: 'requirements-analyst',
  secondary_tags: [],
  model_id: 'm1',
  fallback_model_ids: [],
  position: 1,
  created_at: 1,
  updated_at: 1,
};

const a2: AgentRecord = {
  ...a1,
  id: 'a2',
  name: 'Skeptic',
  primary_tag: 'critic',
  position: 2,
};

function makeTurn(
  agent: AgentRecord,
  overrides: Partial<NonNullable<RoundAgentOutputRecord['output']>> = {},
  status: RoundAgentOutputRecord['status'] = 'valid'
): RoundAgentOutputRecord {
  return {
    agent_id: agent.id,
    agent_name: agent.name,
    primary_tag: agent.primary_tag ?? 'agent',
    position: agent.position,
    model_used: 'm1',
    status,
    raw_response: '{}',
    output: {
      agreements: [{ ref: 'P-001', note: 'Agreed.' }],
      objections: [],
      proposals: [],
      position_changes: [],
      ...overrides,
    },
    validation_error: status === 'invalid' ? 'invalid' : null,
    tokens_in: 100,
    tokens_out: 30,
    latency_ms: 10,
    created_at: 1000,
  };
}

function makeRound(
  number: number,
  agentOutputs: RoundAgentOutputRecord[],
  crossOutputs?: RoundAgentOutputRecord[],
  extra: Partial<RoundRecord> = {}
): RoundRecord {
  return {
    id: `p-6j:r${number}`,
    project_id: 'p-6j',
    number,
    summary: '',
    outcome: null,
    status: 'complete',
    step: 'complete',
    end_reason: null,
    max_rounds: 5,
    skipped_agents: [],
    next_agent_position: 0,
    agent_outputs: agentOutputs,
    ...(crossOutputs ? { cross_review_outputs: crossOutputs } : {}),
    new_objection_severities: [],
    started_at: number * 1000,
    completed_at: number * 1000 + 500,
    ...extra,
  };
}

function makeReqContent(): RequirementsContent {
  return {
    project_overview: {
      project_name: 'YouTube Documentary',
      objective: 'Explore cultural and economic pressures.',
      problem: 'Societal pressures around cosmetic surgery.',
      intended_outcome: 'A 10-minute voiceover script (1,300 to 1,500 words).',
    },
    final_output: {
      deliverable: 'YouTube voiceover-only script',
      structure: 'Four narrative movements with neutral tone.',
      format: 'plain text',
      confirmed: true,
    },
    functional_requirements: [
      'Write a 10-minute voiceover-only script (1,300 to 1,500 words).',
      'Cover historical background and economic pressures.',
      'Maintain a neutral documentary tone.',
    ],
    non_functional_requirements: [],
    constraints: [],
    assumptions: [],
    open_questions: [],
    important_decisions: [],
  };
}

function makeBaseFixture(configOverrides: Partial<RunFixture['config']> = {}): RunFixture {
  return {
    fixture_version: 1,
    name: 'gate6j-test',
    exported_at: '2026-12-25T00:00:00.000Z',
    requirements: { version: 1, content: makeReqContent() },
    config: {
      depth: 'standard',
      min_rounds: 3,
      max_rounds: 5,
      token_budget: 200_000,
      block_on_open_items: true,
      require_cross_review_sign_off: true,
      engine_rules_version: ENGINE_RULES_VERSION,
      focused_passes_enabled: true,
      min_rounds_mode: 'soft',
      coverage_gate_enabled: true,
      ...configOverrides,
    },
    model_slots: [{ slot: 'model_1', display_name: 'Mock Model', context_window: 128000 }],
    agents: [
      { id: 'orch', name: 'Orchestrator', kind: 'orchestrator', primary_tag: null, secondary_tags: [], position: 0, model_slot: 'model_1', fallback_model_slots: [] },
      { id: 'a1', name: 'Writer', kind: 'agent', primary_tag: 'requirements-analyst', secondary_tags: [], position: 1, model_slot: 'model_1', fallback_model_slots: [] },
      { id: 'a2', name: 'Skeptic', kind: 'agent', primary_tag: 'critic', secondary_tags: [], position: 2, model_slot: 'model_1', fallback_model_slots: [] },
    ],
    calls: [],
    expected: { status: 'ended', end_reason: null, rounds_completed: 0, ledger_statuses: {} },
  };
}

function normalAgreeRaw(ref = 'P-001', withSignOff = false): string {
  return JSON.stringify({
    agreements: [{ ref, note: `Agree with ${ref}.` }],
    objections: [],
    proposals: [],
    position_changes: [],
    ...(withSignOff ? { sign_off: { verdict: 'approve', note: 'Approved.' } } : {}),
  });
}

function orchEmptyRaw(summary = 'Converged.'): string {
  return JSON.stringify({
    rolling_summary: summary,
    ledger_operations: [],
    consistency_note: null,
  });
}

function makeConvergedR1Calls(): RunFixture['calls'] {
  return [
    {
      round: 1,
      step: 'agent_turns',
      agent_id: 'a1',
      agent_name: 'Writer',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        agreements: [],
        objections: [],
        proposals: [
          {
            text: 'Explore cultural and economic pressures in a 10-minute voiceover script (1,300 to 1,500 words) across four narrative movements, covering historical background and economic pressures with a neutral documentary tone.',
            rationale: 'Meets brief.',
            revises: null,
          },
        ],
        position_changes: [],
      }),
    },
    { round: 1, step: 'agent_turns', agent_id: 'a2', agent_name: 'Skeptic', model_slot: 'model_1', raw_response: normalAgreeRaw('requirements') },
    { round: 1, step: 'cross_review', agent_id: 'a1', agent_name: 'Writer', model_slot: 'model_1', raw_response: normalAgreeRaw('requirements', true) },
    { round: 1, step: 'cross_review', agent_id: 'a2', agent_name: 'Skeptic', model_slot: 'model_1', raw_response: normalAgreeRaw('NEW-P1', true) },
    {
      round: 1,
      step: 'orchestrator_update',
      agent_id: 'orch',
      agent_name: 'Orchestrator',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        rolling_summary: 'Created P-001.',
        ledger_operations: [
          {
            op: 'create',
            type: 'proposal',
            text: 'Explore cultural and economic pressures in a 10-minute voiceover script (1,300 to 1,500 words) across four narrative movements, covering historical background and economic pressures with a neutral documentary tone.',
            author_agent: 'a1',
            status: 'open',
            rationale: 'Meets brief.',
          },
        ],
        consistency_note: null,
      }),
    },
  ];
}

// 1. Cross-review skip safety (Part 0)
test('1. Part 0: skipped cross-review cannot end with early_exit, never skips twice in a row, and respects round 1 / Quick / end-eligible guards', () => {
  const r1Approved = makeRound(
    1,
    [makeTurn(a1), makeTurn(a2)],
    [
      makeTurn(a1, { sign_off: { verdict: 'approve', note: 'ok' } }),
      makeTurn(a2, { sign_off: { verdict: 'approve', note: 'ok' } }),
    ]
  );
  const r2Skipped = makeRound(2, [makeTurn(a1), makeTurn(a2)], undefined, {
    cross_review_skipped_reason: 'no new objections or proposals and no open items remaining',
  });

  // evaluateExit must NOT return early_exit when current round skipped cross-review
  const exitRes = evaluateExit([], [r1Approved, r2Skipped], 2, 5, {
    minRounds: 2,
    requireCrossReviewSignOff: true,
    blockOnOpenItems: true,
  });
  assert.equal(exitRes.end, false);
  assert.equal(exitRes.blockedReason, 'Confirmation needed: cross-review was skipped this round');

  // Never skip two rounds in a row
  assert.equal(
    shouldSkipCrossReviewForLowChangeRound({
      roundNumber: 3,
      testMode: false,
      phase1Outputs: [makeTurn(a1), makeTurn(a2)],
      ledger: [],
      priorRounds: [r1Approved, r2Skipped],
      maxRounds: 5,
      minRounds: 4,
    }).skip,
    false
  );

  // Never skip round 1
  assert.equal(
    shouldSkipCrossReviewForLowChangeRound({
      roundNumber: 1,
      testMode: false,
      phase1Outputs: [makeTurn(a1), makeTurn(a2)],
      ledger: [],
      priorRounds: [],
      maxRounds: 5,
      minRounds: 2,
    }).skip,
    false
  );

  // Never skip when round would otherwise be eligible to end (roundNumber >= minRounds, 0 open items)
  assert.equal(
    shouldSkipCrossReviewForLowChangeRound({
      roundNumber: 3,
      testMode: false,
      phase1Outputs: [makeTurn(a1), makeTurn(a2)],
      ledger: [],
      priorRounds: [r1Approved],
      maxRounds: 5,
      minRounds: 3,
    }).skip,
    false
  );

  // Never skip at maxRounds
  assert.equal(
    shouldSkipCrossReviewForLowChangeRound({
      roundNumber: 5,
      testMode: false,
      phase1Outputs: [makeTurn(a1), makeTurn(a2)],
      ledger: [],
      priorRounds: [r1Approved],
      maxRounds: 5,
      minRounds: 6,
    }).skip,
    false
  );

  // Quick depth disables cross-review entirely (so low-change skip never runs)
  assert.equal(isCrossReviewEnabled('quick'), false);

  // Focused pass can still reuse prior normal-round cross-review sign-off
  const r2Focused = makeRound(2, [makeTurn(a1, { no_findings: true })], undefined, {
    kind: 'focused',
    lens: 'coverage',
  });
  const focusedExit = evaluateExit([], [r1Approved, r2Focused], 2, 5, {
    minRounds: 2,
    requireCrossReviewSignOff: true,
    blockOnOpenItems: true,
  });
  assert.equal(focusedExit.end, true);
  assert.equal(focusedExit.reason, 'early_exit');

  // Progress line displays skip note and beyond-round-cap label
  const skipLine = formatRoundProgressLine(
    2,
    {
      new_objections_by_severity: { low: 0, medium: 0, high: 0, critical: 0, null: 0 },
      new_proposals: 0,
      new_issues: 0,
      reraises: 0,
      duplicates_suppressed: 0,
      closed: {
        objections_resolved: 0,
        objections_withdrawn: 0,
        objections_accepted_risk: 0,
        proposals_accepted: 0,
        proposals_rejected: 0,
        proposals_withdrawn: 0,
      },
      revised_count: 0,
      open_after: { objections: 0, proposals: 0, issues: 0 },
      progress_score: 0,
    },
    { crossReviewSkippedReason: r2Skipped.cross_review_skipped_reason }
  );
  assert.match(skipLine, /cross-review skipped: no new items/);
});

// 2. Derive no_findings on coverage turns (Part 1)
test('2. Part 1: round-5-style coverage response validates with derived no_findings false, warning, R2 partial, and consolidated gap proposal; all-covered false corrects to true', () => {
  const parts = [
    'Write a 10-minute voiceover-only script (1,300 to 1,500 words).',
    'Include coverage of historical background and economic pressures.',
    'Maintain a neutral documentary tone.',
  ];
  const ledgerTextById = new Map<string, string>([
    ['P-001', 'Draft a 10-minute voiceover-only script targeting 1,300 to 1,500 words.'],
    ['P-002', 'Structure the script into four thematic narrative movements.'],
    ['P-003', 'Maintain a neutral documentary tone without sensationalism.'],
  ]);

  // Round-5-style: 3 entries all marked 'covered' with no_findings: true, but R2 quote is missing from P-002
  const r5Style = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      no_findings: true,
      coverage_check: [
        { part_id: 'R1', status: 'covered', ledger_ids: ['P-001'], evidence: '10-minute voiceover-only script' },
        { part_id: 'R2', status: 'covered', ledger_ids: ['P-002'], evidence: 'historical background and economic pressures' },
        { part_id: 'R3', status: 'covered', ledger_ids: ['P-003'], evidence: 'neutral documentary tone' },
      ],
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: parts,
      validLedgerIds: ['P-001', 'P-002', 'P-003'],
      ledgerTextById,
    }
  );
  assert.equal(r5Style.ok, true);
  if (r5Style.ok) {
    assert.equal(r5Style.output.no_findings, false);
    assert.equal(r5Style.output.coverage_check?.find((e) => e.part_id === 'R2')?.status, 'partial');
    assert.ok((r5Style.output.warnings ?? []).some((w) => w.includes('no_findings corrected from entries')));

    // Consolidated gap proposal creates exactly 1 proposal for R2
    const gapRes = ensureCoverageGapProposals(
      'p-6j',
      5,
      [
        {
          id: 'P-001',
          project_id: 'p-6j',
          type: 'proposal',
          status: 'accepted',
          text: ledgerTextById.get('P-001')!,
          author_agent: 'a1',
          author_name: 'Writer',
          severity: null,
          round: 1,
          updated_round: 1,
          history: [],
          created_at: 1,
        },
      ],
      new Map([['a1', a1], ['a2', a2]]),
      [makeTurn(a1, r5Style.output)],
      parts
    );
    assert.equal(gapRes.addedIds.length, 1);
    const added = gapRes.nextLedger.find((i) => i.id === gapRes.addedIds[0]);
    assert.match(added?.text ?? '', /R2/);
  }

  // All entries valid 'covered' with no_findings: false -> derived to true with warning
  const allCoveredFalse = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      no_findings: false,
      coverage_check: [
        { part_id: 'R1', status: 'covered', ledger_ids: ['P-001'], evidence: '10-minute voiceover-only script' },
        { part_id: 'R2', status: 'covered', ledger_ids: ['P-002'], evidence: 'four thematic narrative movements' },
        { part_id: 'R3', status: 'covered', ledger_ids: ['P-003'], evidence: 'neutral documentary tone' },
      ],
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: parts,
      validLedgerIds: ['P-001', 'P-002', 'P-003'],
      ledgerTextById,
    }
  );
  // Note: R2 evidence shares no discriminating word with R2 requirement ("historical background and economic pressures"),
  // so test using matching text in P-002 for the all-covered case:
  void allCoveredFalse;
  const allCoveredOk = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      no_findings: false,
      coverage_check: [
        { part_id: 'R1', status: 'covered', ledger_ids: ['P-001'], evidence: '10-minute voiceover-only script' },
        { part_id: 'R2', status: 'covered', ledger_ids: ['P-002'], evidence: 'historical background and economic pressures' },
        { part_id: 'R3', status: 'covered', ledger_ids: ['P-003'], evidence: 'neutral documentary tone' },
      ],
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: parts,
      validLedgerIds: ['P-001', 'P-002', 'P-003'],
      ledgerTextById: new Map([
        ['P-001', 'Draft a 10-minute voiceover-only script targeting 1,300 to 1,500 words.'],
        ['P-002', 'Cover historical background and economic pressures in detail.'],
        ['P-003', 'Maintain a neutral documentary tone without sensationalism.'],
      ]),
    }
  );
  assert.equal(allCoveredOk.ok, true);
  if (allCoveredOk.ok) {
    assert.equal(allCoveredOk.output.no_findings, true);
    assert.ok((allCoveredOk.output.warnings ?? []).some((w) => w.includes('no_findings corrected from entries')));
  }
});

// 3. Required-lens passes beyond maxRounds (Part 2)
test('3. Part 2: required coverage pass runs beyond maxRounds (max 2 extra rounds), stops on token budget, and ends without looping after 2 failures', async () => {
  // (a) Standard run converged at round 4 (max_rounds 5): coverage runs as round 5 (within cap)
  const r4CovFixture = makeBaseFixture({
    max_rounds: 5,
    min_rounds: 4,
    focused_passes_enabled: false,
  });
  const emptyNormal = (round: number, withCross = true): RunFixture['calls'] => [
    { round, step: 'agent_turns', agent_id: 'a1', agent_name: 'Writer', model_slot: 'model_1', raw_response: normalAgreeRaw('P-001') },
    { round, step: 'agent_turns', agent_id: 'a2', agent_name: 'Skeptic', model_slot: 'model_1', raw_response: normalAgreeRaw('P-001') },
    ...(withCross
      ? [
          { round, step: 'cross_review' as const, agent_id: 'a1', agent_name: 'Writer', model_slot: 'model_1', raw_response: normalAgreeRaw('P-001', true) },
          { round, step: 'cross_review' as const, agent_id: 'a2', agent_name: 'Skeptic', model_slot: 'model_1', raw_response: normalAgreeRaw('P-001', true) },
        ]
      : []),
    { round, step: 'orchestrator_update', agent_id: 'orch', agent_name: 'Orchestrator', model_slot: 'model_1', raw_response: orchEmptyRaw(`R${round} ok.`) },
  ];
  const validCovRaw = JSON.stringify({
    agreements: [],
    objections: [],
    proposals: [],
    position_changes: [],
    no_findings: true,
    coverage_check: [
      { part_id: 'R1', status: 'covered', ledger_ids: ['P-001'], evidence: 'Explore cultural and economic pressures' },
      { part_id: 'R2', status: 'covered', ledger_ids: ['P-001'], evidence: 'historical background and economic pressures' },
    ],
  });
  r4CovFixture.calls = [
    ...makeConvergedR1Calls(),
    ...emptyNormal(2),
    ...emptyNormal(3),
    ...emptyNormal(4),
    { round: 5, step: 'focused_turns', agent_id: 'a1', agent_name: 'Writer', model_slot: 'model_1', raw_response: validCovRaw },
  ];
  const r5Res = await replayFixture(r4CovFixture);
  assert.equal(r5Res.rounds.length, 5);
  assert.equal(r5Res.rounds[4].kind, 'focused');
  assert.equal(r5Res.rounds[4].lens, 'coverage');
  assert.equal(r5Res.rounds[4].beyond_round_cap, undefined);
  assert.equal(r5Res.endReason, 'early_exit');

  // (b) Converged at maxRounds=2 with 2 required lenses -> runs BOTH as extra rounds 3 & 4 (max 2 extra rounds), labeled beyond round cap
  const beyondFixture = makeBaseFixture({
    depth: 'deep',
    min_rounds: 2,
    max_rounds: 2,
    min_rounds_mode: 'strict',
  });
  beyondFixture.calls = [
    ...makeConvergedR1Calls(),
    ...emptyNormal(2),
    { round: 3, step: 'focused_turns', agent_id: 'a1', agent_name: 'Writer', model_slot: 'model_1', raw_response: validCovRaw },
    {
      round: 4,
      step: 'focused_turns',
      agent_id: 'a2',
      agent_name: 'Skeptic',
      model_slot: 'model_1',
      raw_response: JSON.stringify({ agreements: [], objections: [], proposals: [], position_changes: [], no_findings: true }),
    },
    {
      round: 4,
      step: 'focused_turns',
      agent_id: 'a1',
      agent_name: 'Writer',
      model_slot: 'model_1',
      raw_response: JSON.stringify({ agreements: [], objections: [], proposals: [], position_changes: [], no_findings: true }),
    },
  ];
  const beyondRes = await replayFixture(beyondFixture, {
    requiredLensesOverride: ['coverage', 'premises'],
  });
  assert.equal(beyondRes.rounds.length, 4);
  assert.equal(beyondRes.rounds[2].beyond_round_cap, true);
  assert.equal(beyondRes.rounds[3].beyond_round_cap, true);
  assert.equal(beyondRes.runState.extra_lens_rounds_used, 2);
  assert.ok(
    beyondRes.messages.some((m) => m.content.includes('Focused pass: Coverage (beyond round cap)'))
  );

  // (c) Token budget stops extra round beyond cap
  const budgetStopFix = makeBaseFixture({ max_rounds: 2, min_rounds: 2, token_budget: 500 });
  budgetStopFix.calls = [...makeConvergedR1Calls(), ...emptyNormal(2)];
  const budgetStopRes = await replayFixture(budgetStopFix);
  assert.equal(budgetStopRes.endReason, 'budget_reached');
  assert.ok(budgetStopRes.rounds.every((r) => !r.beyond_round_cap));

  // (d) 2 invalid coverage attempts beyond cap end without looping
  const failTwiceFix = makeBaseFixture({ max_rounds: 2, min_rounds: 2 });
  const badCov = JSON.stringify({
    agreements: [],
    objections: [],
    proposals: [],
    position_changes: [],
    no_findings: true,
  });
  failTwiceFix.calls = [
    ...makeConvergedR1Calls(),
    ...emptyNormal(2),
    { round: 3, step: 'focused_turns', agent_id: 'a1', agent_name: 'Writer', model_slot: 'model_1', raw_response: badCov },
    { round: 3, step: 'focused_turns', agent_id: 'a1', agent_name: 'Writer', model_slot: 'model_1', raw_response: badCov },
    { round: 3, step: 'orchestrator_update', agent_id: 'orch', agent_name: 'Orchestrator', model_slot: 'model_1', raw_response: orchEmptyRaw('R3 invalid.') },
    { round: 4, step: 'focused_turns', agent_id: 'a1', agent_name: 'Writer', model_slot: 'model_1', raw_response: badCov },
    { round: 4, step: 'focused_turns', agent_id: 'a1', agent_name: 'Writer', model_slot: 'model_1', raw_response: badCov },
    { round: 4, step: 'orchestrator_update', agent_id: 'orch', agent_name: 'Orchestrator', model_slot: 'model_1', raw_response: orchEmptyRaw('R4 invalid.') },
  ];
  const failTwiceRes = await replayFixture(failTwiceFix);
  assert.equal(failTwiceRes.rounds.length, 4);
  assert.equal(failTwiceRes.runState.extra_lens_rounds_used, 2);
  assert.match(failTwiceRes.runState.end_explanation ?? '', /Coverage was not checked/);
});

// 4. Honest end-of-run wording (Part 3)
test('4. Part 3: missing required lens reported for cap_reached, budget_reached, and early_exit with no duplicates; none for Quick or when passed', async () => {
  const req = makeReqContent();

  // budget_reached with missing coverage lens -> appends honest sentence + auto check
  const budgetFix = makeBaseFixture({ max_rounds: 3, min_rounds: 2, token_budget: 200 });
  budgetFix.calls = makeConvergedR1Calls();
  const budgetRes = await replayFixture(budgetFix);
  assert.equal(budgetRes.endReason, 'budget_reached');
  assert.ok(
    (budgetRes.runState.end_explanation ?? '').includes(formatUncheckedLensExitSentence('coverage')),
    `Expected unchecked coverage sentence, got: ${budgetRes.runState.end_explanation}`
  );
  const budgetAuto = computeFinalOutputAutoChecks(
    {
      architecture: 'Short draft text.',
      source: {
        mode: 'document',
        end_reason: 'budget_reached',
        rounds: budgetRes.rounds.length,
        ledger_counts: { by_type: { decision: 0, objection: 0, open_issue: 0, proposal: 0 }, by_status: {}, total: 0 },
        models_used: {},
        unresolved_ids: [],
      },
    },
    req,
    1000,
    { rounds: budgetRes.rounds, requiredLenses: ['coverage'] }
  );
  assert.deepEqual(budgetAuto.waived_lenses, ['coverage']);
  assert.ok(formatAutoChecksLines(budgetAuto).includes('Coverage check: not completed'));

  // Quick depth -> no missing lens sentence or auto check
  const quickFix = makeBaseFixture({ depth: 'quick', min_rounds: 2, max_rounds: 2, coverage_gate_enabled: false });
  quickFix.calls = [
    { round: 1, step: 'agent_turns', agent_id: 'a1', agent_name: 'Writer', model_slot: 'model_1', raw_response: normalAgreeRaw('requirements') },
    { round: 1, step: 'agent_turns', agent_id: 'a2', agent_name: 'Skeptic', model_slot: 'model_1', raw_response: normalAgreeRaw('requirements') },
    { round: 1, step: 'orchestrator_update', agent_id: 'orch', agent_name: 'Orchestrator', model_slot: 'model_1', raw_response: orchEmptyRaw('R1') },
    { round: 2, step: 'agent_turns', agent_id: 'a1', agent_name: 'Writer', model_slot: 'model_1', raw_response: normalAgreeRaw('requirements') },
    { round: 2, step: 'agent_turns', agent_id: 'a2', agent_name: 'Skeptic', model_slot: 'model_1', raw_response: normalAgreeRaw('requirements') },
    { round: 2, step: 'orchestrator_update', agent_id: 'orch', agent_name: 'Orchestrator', model_slot: 'model_1', raw_response: orchEmptyRaw('R2') },
  ];
  const quickRes = await replayFixture(quickFix);
  assert.equal((quickRes.runState.end_explanation ?? '').includes('was not checked'), false);

  // No duplicate sentence when waived sentence already present
  const waivedMsg = formatWaivedLensExitSentence('coverage');
  const projectId = 'p-6j-dedup';
  await db.settings.put({
    key: collabRunSettingKey(projectId),
    value: JSON.stringify({
      project_id: projectId,
      status: 'running',
      depth: 'standard',
      min_rounds: 2,
      max_rounds: 5,
      required_lenses: ['coverage'],
      current_round: 2,
      current_agent_id: null,
      current_agent_name: null,
      end_reason: null,
      end_explanation: null,
      deadlocked_objection_ids: [],
      skipped_agents: [],
      tokens_in: 0,
      tokens_out: 0,
      test_mode: true,
      test_scenario: null,
      approved_requirements_id: null,
      approved_requirements_version: null,
      paused_error: null,
      pause_requested: false,
      started_at: 1,
      ended_at: null,
      updated_at: 1,
    }),
    updated_at: 1,
  });
  const stopped = await stopCollaborationRun(projectId);
  const occurrences = (stopped.end_explanation ?? '').split(`${formatFocusedPassLensLabel('coverage')} was not checked`).length - 1;
  assert.equal(occurrences, 1);
  assert.ok(waivedMsg.includes('Coverage was not checked'));

  // Passed lens -> no waived_lenses
  const passedRound = makeRound(
    3,
    [
      makeTurn(a1, {
        no_findings: true,
        coverage_check: [{ part_id: 'R1', status: 'covered', ledger_ids: ['P-001'], evidence: 'ok' }],
      }),
    ],
    undefined,
    { kind: 'focused', lens: 'coverage' }
  );
  const passedAuto = computeFinalOutputAutoChecks(
    {
      architecture: 'Draft.',
      source: {
        mode: 'document',
        end_reason: 'early_exit',
        rounds: 3,
        ledger_counts: { by_type: { decision: 0, objection: 0, open_issue: 0, proposal: 0 }, by_status: {}, total: 0 },
        models_used: {},
        unresolved_ids: [],
      },
    },
    req,
    1000,
    { rounds: [passedRound], requiredLenses: ['coverage'] }
  );
  assert.equal(passedAuto.waived_lenses, undefined);
  void (null as unknown as ModelRecord);
  void (null as unknown as RequirementRecord);
});

// 5. Equal-split and time-range budgets on attached deliverable (Part 4)
test('5. Part 4: equal-split and time-range budgets on attached deliverable; explicit wins; <3 sections or no target derives nothing', () => {
  const attachedRaw = fs.readFileSync(ATTACHED_DELIVERABLE_PATH, 'utf8');
  const bodyText = extractDeliverableBody(attachedRaw);

  // Target midpoint 1,400 words across 4 Movement headings -> 350 words each
  const eqBudgets = deriveEqualSplitSectionBudgets(bodyText, 1400);
  assert.equal(eqBudgets.length, 4);
  assert.ok(eqBudgets.every((b) => b.words === 350 && b.derived === 'equal_split'));
  const eqMatch = matchSectionBudgets(eqBudgets, bodyText);
  assert.equal(eqMatch.matchedCount, 4);
  assert.equal(eqMatch.short.length, 4); // All 4 Movements in attached deliverable are under 245 words (70% of 350)

  // computeFinalOutputAutoChecks includes derived equal-split sections and labels them
  const req = makeReqContent();
  const auto = computeFinalOutputAutoChecks(
    {
      architecture: attachedRaw,
      source: {
        mode: 'document',
        end_reason: 'early_exit',
        rounds: 8,
        ledger_counts: { by_type: { decision: 0, objection: 0, open_issue: 0, proposal: 0 }, by_status: {}, total: 0 },
        models_used: {},
        unresolved_ids: [],
      },
    },
    req,
    1000,
    { ledger: [] }
  );
  assert.equal(auto.sections?.length, 4);
  assert.ok(auto.sections?.every((s) => s.derived === 'equal_split'));
  assert.ok(formatAutoChecksLines(auto).some((l) => l.includes('(derived: equal split)')));

  // Explicit budgets win over time-range and equal-split
  const explicitLedger: LedgerItemRecord[] = [
    {
      id: 'P-001',
      project_id: 'p-6j',
      type: 'proposal',
      status: 'accepted',
      text: 'Section budgets: Movement 1 (~200 words), Movement 2 (~400 words), Movement 3 (~500 words), Movement 4 (~300 words).',
      author_agent: 'a1',
      author_name: 'Writer',
      severity: null,
      round: 1,
      updated_round: 1,
      history: [],
      created_at: 1,
    },
  ];
  const explicitParsed = parseSectionBudgets(explicitLedger);
  assert.equal(explicitParsed.length, 4);
  assert.ok(explicitParsed.every((b) => b.derived === undefined));

  // Time-range budgets marked derived: 'time_range' and win over equal-split
  const timeLedger: LedgerItemRecord[] = [
    {
      id: 'P-002',
      project_id: 'p-6j',
      type: 'proposal',
      status: 'accepted',
      text: 'Structure: Act I (Intro, 0:00-2:00), Act II (Body, 2:00-7:00), Act III (Close, 7:00-10:00). Target 1,400 words.',
      author_agent: 'a1',
      author_name: 'Writer',
      severity: null,
      round: 1,
      updated_round: 1,
      history: [],
      created_at: 1,
    },
  ];
  const timeParsed = parseSectionBudgets(timeLedger);
  assert.equal(timeParsed.length, 3);
  assert.ok(timeParsed.every((b) => b.derived === 'time_range'));

  // Fewer than 3 sections or no target derives nothing
  assert.deepEqual(deriveEqualSplitSectionBudgets('## Only One\n\nSome text.\n\n## Two\n\nMore text.', 1200), []);
  assert.deepEqual(deriveEqualSplitSectionBudgets(bodyText, null), []);
});

// 6. ENGINE_RULES_VERSION === 16
test('6. ENGINE_RULES_VERSION is 16', () => {
  assert.equal(ENGINE_RULES_VERSION, 16);
});
