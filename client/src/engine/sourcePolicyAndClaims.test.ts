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

const { ENGINE_RULES_VERSION } = await import('./depth');
const { formatNumberedRequirementParts, getListedCoveragePartIds } = await import('./focusedPass');
const { AGENT_SOURCE_POLICY, FINAL_OUTPUT_SOURCE_POLICY } = await import('./prompts');
const { buildAgentTurnContext, buildFocusedPassContext } = await import('./context');
const { buildFinalOutputPartContext } = await import('./finalOutputLogic');
const { parseAndValidateAgentTurn } = await import('./validation');
const { formatClaimCandidates, scanClaimCandidates } = await import('./claimsScan');
const { estimateTokens } = await import('../orchestrator/context');

import type {
  AgentRecord,
  CollabRunRecord,
  FinalOutputPartKey,
  RequirementRecord,
  RequirementsContent,
  TagRecord,
} from '../db/types';

function makeAgent(id: string, kind: 'agent' | 'orchestrator' = 'agent'): AgentRecord {
  return {
    id,
    project_id: 'proj-sp',
    kind,
    name: kind === 'orchestrator' ? 'Orchestrator' : 'Analyst',
    primary_tag: null,
    secondary_tags: [],
    model_id: 'm1',
    position: 0,
    created_at: 1000,
    updated_at: 1000,
  };
}

function makeReq(frCount = 4): RequirementRecord {
  const content: RequirementsContent = {
    project_overview: {
      project_name: 'Policy & Claims Project',
      objective: 'Verify numbered coverage parts and source policies.',
      problem: 'Agents invent unverified figures and citations.',
      intended_outcome: 'Honest, verifiable planning outputs.',
    },
    final_output: {
      deliverable: 'Concise planning brief.',
      structure: 'Overview and findings.',
      format: 'Markdown',
      confirmed: true,
    },
    functional_requirements: Array.from(
      { length: frCount },
      (_v, i) => `Functional requirement item ${i + 1}.`
    ),
    non_functional_requirements: [
      { category: 'Quality', items: ['Avoid invented numeric uncertainty margins.'] },
    ],
    constraints: ['No external web access.'],
    assumptions: [],
    open_questions: [],
    important_decisions: [],
  };
  return {
    id: 'req-sp',
    project_id: 'proj-sp',
    version: 1,
    status: 'approved',
    content,
    approved_at: 1000,
    created_at: 1000,
    updated_at: 1000,
  };
}

function makeRunState(): CollabRunRecord {
  return {
    project_id: 'proj-sp',
    status: 'ended',
    depth: 'standard',
    current_round: 2,
    current_agent_id: null,
    current_agent_name: null,
    max_rounds: 6,
    min_rounds: 2,
    tokens_in: 1000,
    tokens_out: 500,
    end_reason: 'early_exit',
    end_explanation: 'All items converged.',
    deadlocked_objection_ids: [],
    skipped_agents: [],
    paused_error: null,
    pause_requested: false,
    test_mode: true,
    test_scenario: null,
    approved_requirements_id: 'req-sp',
    approved_requirements_version: 1,
    started_at: 1000,
    ended_at: 2000,
    updated_at: 2000,
  };
}

// --- Part 0 tests ---

test('1. Coverage turn missing one part_id, duplicate, or unknown is invalid; exact-once valid passes', () => {
  const req = makeReq(3);
  const partIds = getListedCoveragePartIds(req.content);
  assert.equal(partIds.length, 8); // objective + intended_outcome + deliverable + 3 FR + 1 NFR + 1 constraint

  const baseOpts = {
    allowSignOff: false,
    isFocusedPass: true,
    focusedLens: 'coverage' as const,
    requirementParts: Array.from({ length: partIds.length }, (_v, i) => `Part ${i + 1}`),
    validLedgerIds: ['P-001'],
  };

  const makePayload = (entries: unknown[], extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: entries,
      ...extra,
    });

  // Missing one part_id (omit last)
  const missing = parseAndValidateAgentTurn(
    makePayload(
      partIds.slice(0, -1).map((id) => ({ part_id: id, status: 'covered', ledger_ids: ['P-001'] })),
      { no_findings: true }
    ),
    baseOpts
  );
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.ok(missing.errors.some((e) => e.includes(partIds[partIds.length - 1])));

  // Duplicate part_id
  const duplicate = parseAndValidateAgentTurn(
    makePayload(
      [
        ...partIds.map((id) => ({ part_id: id, status: 'covered', ledger_ids: ['P-001'] })),
        { part_id: 'R1', status: 'covered', ledger_ids: ['P-001'] },
      ],
      { no_findings: true }
    ),
    baseOpts
  );
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) assert.ok(duplicate.errors.some((e) => /duplicate/i.test(e)));

  // Unknown part_id
  const unknown = parseAndValidateAgentTurn(
    makePayload(
      [
        ...partIds.slice(0, -1).map((id) => ({ part_id: id, status: 'covered', ledger_ids: ['P-001'] })),
        { part_id: 'R42', status: 'covered', ledger_ids: ['P-001'] },
      ],
      { no_findings: true }
    ),
    baseOpts
  );
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.ok(unknown.errors.some((e) => /unknown.*R42/i.test(e)));

  // Exact-once with optional short part label
  const valid = parseAndValidateAgentTurn(
    makePayload(
      partIds.map((id) => ({
        part_id: id,
        part: `Label for ${id}`,
        status: 'covered',
        ledger_ids: ['P-001'],
        evidence: 'Covered by baseline proposal P-001.',
      })),
      { no_findings: true }
    ),
    baseOpts
  );
  assert.equal(valid.ok, true);
});

test('2. Existing coverage rules still hold: covered needs real ledger ID, partial needs proposal, no_findings only all covered', () => {
  const opts = {
    allowSignOff: false,
    isFocusedPass: true,
    focusedLens: 'coverage' as const,
    expectedPartIds: ['R1', 'R2'],
    validLedgerIds: ['P-001'],
  };

  // covered with invalid ledger ID
  const badLedger = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: [
        { part_id: 'R1', status: 'covered', ledger_ids: ['P-999'] },
        { part_id: 'R2', status: 'covered', ledger_ids: ['P-001'] },
      ],
      no_findings: true,
    }),
    opts
  );
  assert.equal(badLedger.ok, false);

  // covered entry with missing evidence downgrades to partial; turn stays valid
  const noProp = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: [
        { part_id: 'R1', status: 'covered', ledger_ids: ['P-001'] },
        { part_id: 'R2', status: 'partial', ledger_ids: ['P-001'] },
      ],
    }),
    opts
  );
  assert.equal(noProp.ok, true);
  if (noProp.ok) {
    assert.equal(noProp.output.coverage_check?.[0].status, 'partial');
  }

  // partial with proposal and no_findings: true -> valid in v16, no_findings derived false with warning
  const partialNoFindings = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [{ text: 'Close R2 gap.', rationale: 'Missing detail.', revises: null }],
      position_changes: [],
      coverage_check: [
        { part_id: 'R1', status: 'covered', ledger_ids: ['P-001'] },
        { part_id: 'R2', status: 'partial', ledger_ids: ['P-001'] },
      ],
      no_findings: true,
    }),
    opts
  );
  assert.equal(partialNoFindings.ok, true);
  if (partialNoFindings.ok) {
    assert.equal(partialNoFindings.output.no_findings, false);
    assert.ok((partialNoFindings.output.warnings ?? []).some((w) => w.includes('no_findings corrected from entries')));
  }

  // partial with proposal and no no_findings -> valid
  const partialOk = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [{ text: 'Close R2 gap.', rationale: 'Missing detail.', revises: null }],
      position_changes: [],
      coverage_check: [
        { part_id: 'R1', status: 'covered', ledger_ids: ['P-001'], evidence: 'Covered by P-001.' },
        { part_id: 'R2', status: 'partial', ledger_ids: ['P-001'] },
      ],
    }),
    opts
  );
  assert.equal(partialOk.ok, true);
});

test('3. Coverage context lists R1..Rn in order and truncates at 15 with trailing note', () => {
  const bigReq = makeReq(13); // 13 FR + 5 others = 18 total parts
  const numbered = formatNumberedRequirementParts(bigReq.content);
  assert.equal(numbered.total, 18);
  assert.equal(numbered.ids.length, 15);
  assert.equal(numbered.omitted, 3);
  assert.match(numbered.text, /\(3 more parts not listed\)/);

  const ctx = buildFocusedPassContext({
    agent: makeAgent('a1'),
    tagsById: new Map<string, TagRecord>(),
    agentRules: '',
    approvedReq: bigReq,
    ledger: [],
    latestSummary: '',
    roundNumber: 2,
    maxRounds: 6,
    contextWindow: 32_000,
    lens: 'coverage',
  });
  assert.equal(ctx.ok, true);
  if (ctx.ok) {
    const userMsg = ctx.messages[1].content;
    const r1Idx = userMsg.indexOf('R1 Verify numbered coverage parts');
    const r15Idx = userMsg.indexOf('R15 Functional requirement item 12.');
    assert.ok(r1Idx >= 0, 'Expected R1 in coverage context');
    assert.ok(r15Idx > r1Idx, 'Expected R15 after R1 in coverage context');
    assert.ok(!userMsg.includes('R16 '), 'Must not list R16');
    assert.ok(userMsg.includes('(3 more parts not listed)'));
  }
});

// --- Part 1 tests ---

test('4. AGENT_SOURCE_POLICY is present in normal, cross_review, and focused system prompts', () => {
  const req = makeReq(2);
  const agent = makeAgent('a1');
  const tagsById = new Map<string, TagRecord>();

  const normal = buildAgentTurnContext({
    agent,
    tagsById,
    agentRules: '',
    approvedReq: req,
    ledger: [],
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 1,
    maxRounds: 6,
    contextWindow: 32_000,
    phase: 'agent_turn',
  });
  assert.equal(normal.ok, true);
  if (normal.ok) assert.ok(normal.messages[0].content.includes(AGENT_SOURCE_POLICY));

  const cross = buildAgentTurnContext({
    agent,
    tagsById,
    agentRules: '',
    approvedReq: req,
    ledger: [],
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 1,
    maxRounds: 6,
    contextWindow: 32_000,
    phase: 'cross_review',
  });
  assert.equal(cross.ok, true);
  if (cross.ok) assert.ok(cross.messages[0].content.includes(AGENT_SOURCE_POLICY));

  for (const lens of ['coverage', 'premises', 'claims', 'consistency'] as const) {
    const focused = buildFocusedPassContext({
      agent,
      tagsById,
      agentRules: '',
      approvedReq: req,
      ledger: [],
      latestSummary: '',
      roundNumber: 2,
      maxRounds: 6,
      contextWindow: 32_000,
      lens,
    });
    assert.equal(focused.ok, true);
    if (focused.ok) {
      assert.ok(
        focused.messages[0].content.includes(AGENT_SOURCE_POLICY),
        `Expected AGENT_SOURCE_POLICY in focused (${lens}) system prompt`
      );
    }
  }

  console.log(`[SOURCE_POLICY_TOKENS] agent_call_added_tokens≈${estimateTokens(AGENT_SOURCE_POLICY)}`);
});

test('5. FINAL_OUTPUT_SOURCE_POLICY is present in both modes and every part prompt', () => {
  const orch = makeAgent('orch', 'orchestrator');
  const req = makeReq(2);
  const runState = makeRunState();
  const parts: FinalOutputPartKey[] = [
    'architecture',
    'unresolved_tradeoffs',
    'development_prompt',
  ];

  for (const mode of ['document', 'software_build'] as const) {
    for (const part of parts) {
      const ctx = buildFinalOutputPartContext({
        part,
        mode,
        orchestrator: orch,
        orchestratorPrompt: 'Coordinate honestly.',
        projectName: 'Policy Test',
        runState,
        approvedReq: req,
        ledger: [],
        rounds: [],
        contextWindow: 32_000,
      });
      assert.equal(ctx.ok, true);
      if (ctx.ok) {
        assert.ok(
          ctx.messages[0].content.includes(FINAL_OUTPUT_SOURCE_POLICY),
          `Expected FINAL_OUTPUT_SOURCE_POLICY for mode=${mode}, part=${part}`
        );
      }
    }
  }

  console.log(`[SOURCE_POLICY_TOKENS] final_output_part_added_tokens≈${estimateTokens(FINAL_OUTPUT_SOURCE_POLICY)}`);
});

// --- Part 2 tests (real report fixtures) ---

test('6. Margin fixture sentence yields margin', () => {
  const sentence =
    'All quantitative fleet metrics and comparative assessments cited herein carry an open-source uncertainty margin of approximately +/- 1 hull or vessel due to ongoing commissioning and decommissioning cycles.';
  const res = scanClaimCandidates(sentence);
  assert.deepEqual(
    res.map((c) => c.kind),
    ['margin']
  );
});

test('7. Fleet totals + uncertainty margin fixture yields figure and margin', () => {
  const sentence =
    'current fleet totals hover around 140-150 operational vessels (subject to an uncertainty margin of +/- 1 hull due to active refit and induction cycles)';
  const res = scanClaimCandidates(sentence);
  const kinds = res.map((c) => c.kind).sort();
  assert.deepEqual(kinds, ['figure', 'margin']);
});

test('8. TROPEX fixture yields acronym_expansion', () => {
  const sentence =
    'Operational readiness is rigorously tested through large-scale biennial exercises such as the Theatre Level Operational Readiness Exercise (TROPEX).';
  const res = scanClaimCandidates(sentence);
  assert.ok(
    res.some((c) => c.kind === 'acronym_expansion'),
    `Expected acronym_expansion, got ${JSON.stringify(res)}`
  );
});

test('9. IISS Military Balance fixture yields attribution', () => {
  const sentence =
    'open-source defense research from the IISS Military Balance indicates that while the PLAN holds a numerical advantage';
  const res = scanClaimCandidates(sentence);
  assert.ok(
    res.some((c) => c.kind === 'attribution'),
    `Expected attribution, got ${JSON.stringify(res)}`
  );
});

test('10. According to public defense databases fixture yields attribution', () => {
  const sentence =
    'According to public defense databases, maritime domain awareness has been significantly centralized';
  const res = scanClaimCandidates(sentence);
  assert.ok(
    res.some((c) => c.kind === 'attribution'),
    `Expected attribution, got ${JSON.stringify(res)}`
  );
});

test('11. PLAN three commissioned carriers fixture yields figure', () => {
  const sentence = 'The PLAN, by contrast, operates three commissioned carriers';
  const res = scanClaimCandidates(sentence);
  assert.ok(
    res.some((c) => c.kind === 'figure'),
    `Expected figure, got ${JSON.stringify(res)}`
  );
});

test('12. Margin sentence repeated 3 times yields one repeated_qualifier with "appears 3 times"', () => {
  const marginLine =
    'All fleet metrics carry an open-source uncertainty margin of +/- 1 hull due to refit cycles.';
  const doc = [
    'Introduction sentence without numbers.',
    marginLine,
    'Another plain transition line.',
    marginLine,
    marginLine,
  ].join(' ');
  const res = scanClaimCandidates(doc);
  const repeated = res.filter((c) => c.kind === 'repeated_qualifier');
  assert.equal(repeated.length, 1);
  assert.equal(repeated[0].note, 'appears 3 times');
  assert.equal(res.filter((c) => c.kind === 'margin').length, 1);
});

test('13. Plain sentence yields none; cap of 40, deduplication, and formatter truncation work', () => {
  assert.deepEqual(
    scanClaimCandidates('The Indian Navy leverages its geographic position.'),
    []
  );

  // Deduplication + cap at 40
  const lines: string[] = [];
  for (let i = 1; i <= 50; i += 1) {
    lines.push(`In ${2000 + i}, the fleet added ${i + 1} vessels.`);
  }
  lines.push('In 2001, the fleet added 2 vessels.'); // duplicate of first line
  const res = scanClaimCandidates(lines.join('\n'));
  assert.equal(res.length, 40);
  assert.equal(res[0].index, 1);
  assert.equal(res[39].index, 40);

  // Formatter respects max 40 lines and ~220-char sentence truncation
  const longText = `According to public defense databases, ${'maritime awareness '.repeat(25)}in 2025.`;
  const formatted = formatClaimCandidates(scanClaimCandidates(longText));
  const firstLine = formatted.split('\n')[0];
  assert.ok(firstLine.includes('...'));
  assert.ok(firstLine.length < 260);
});

test('15. ENGINE_RULES_VERSION is 16', () => {
  assert.equal(ENGINE_RULES_VERSION, 16);
});
