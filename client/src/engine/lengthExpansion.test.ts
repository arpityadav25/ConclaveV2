import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type {
  AgentRecord,
  CollabRunRecord,
  LedgerItemRecord,
  ModelRecord,
  RequirementRecord,
  RequirementsContent,
  RoundRecord,
} from '@/db/types';
import type { CallModelResult } from '@/providers/types';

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

const { ENGINE_RULES_VERSION } = await import('./depth');
const {
  COVERAGE_REQUIREMENT_PART_OPTIONS,
  formatNumberedRequirementParts,
  listCoverageParts,
  listRequirementParts,
  shouldSkipCoveragePass,
} = await import('./focusedPass');
const { parseAndValidateAgentTurn } = await import('./validation');
const {
  checkLength,
  computeFinalOutputAutoChecks,
  findShortDeliverableParagraphs,
  formatAutoChecksLines,
  matchSectionBudgets,
  parseLengthTarget,
  parseSectionBudgets,
  replaceParagraphSpan,
  replaceSectionBodySpan,
} = await import('./deliverableChecks');
const {
  applyLedgerOperations,
  autoAcceptAgreedProposals,
  isExplicitWithdrawalNote,
} = await import('./ledger');
const { generateSingleFinalOutputPart } = await import('./finalOutputPipeline');

function words(n: number, token = 'detail'): string {
  return Array.from({ length: n }, (_, i) => `${token}${i + 1}`).join(' ');
}

function makeModel(): ModelRecord {
  return {
    id: 'm1',
    display_name: 'Mock Model',
    provider_type: 'openai_compatible',
    base_url: 'https://example.test/v1',
    model_id: 'mock-v1',
    key_last4: '1234',
    has_key: true,
    context_window: 32_000,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 100,
    updated_at: 100,
  };
}

function makeOrchestrator(): AgentRecord {
  return {
    id: 'orch-1',
    project_id: 'p-le',
    kind: 'orchestrator',
    name: 'Orchestrator',
    primary_tag: 'synthesizer',
    secondary_tags: [],
    model_id: 'm1',
    fallback_model_ids: [],
    position: 0,
    created_at: 100,
    updated_at: 100,
  };
}

function makeRunState(): CollabRunRecord {
  return {
    project_id: 'p-le',
    status: 'ended',
    depth: 'standard',
    max_rounds: 5,
    current_round: 3,
    current_agent_id: null,
    current_agent_name: null,
    end_reason: 'early_exit',
    end_explanation: 'Done',
    deadlocked_objection_ids: [],
    skipped_agents: [],
    tokens_in: 0,
    tokens_out: 0,
    test_mode: false,
    test_scenario: null,
    approved_requirements_id: 'req-1',
    approved_requirements_version: 1,
    paused_error: null,
    pause_requested: false,
    swap_count: 0,
    started_at: 100,
    ended_at: 200,
    updated_at: 200,
  };
}

function makeReq(overrides: Partial<RequirementsContent> = {}): RequirementRecord {
  const content: RequirementsContent = {
    project_overview: {
      project_name: 'Length Expansion Test',
      objective: 'Explain the history and market drivers of coastal shipping.',
      problem: 'Deliverables can be too short.',
      intended_outcome: 'Produce a complete 1,400-word documentary script.',
    },
    final_output: {
      deliverable: 'YouTube documentary script',
      structure: 'Four sections (~1,400 words)',
      format: 'md',
      confirmed: true,
    },
    functional_requirements: [],
    non_functional_requirements: [],
    constraints: ['approximately 1,400 words'],
    assumptions: [],
    open_questions: [],
    important_decisions: [],
    ...overrides,
  };
  return {
    id: 'req-1',
    project_id: 'p-le',
    version: 1,
    status: 'approved',
    content,
    created_at: 100,
    updated_at: 100,
    approved_at: 100,
  };
}

function makeRound(): RoundRecord {
  return {
    id: 'p-le:r1',
    project_id: 'p-le',
    number: 1,
    summary: 'Agreed on 4-section budget.',
    outcome: 'early_exit',
    status: 'complete',
    step: 'complete',
    end_reason: 'early_exit',
    max_rounds: 5,
    skipped_agents: [],
    next_agent_position: 0,
    agent_outputs: [],
    started_at: 100,
    completed_at: 150,
  };
}

function makeCallResult(text: string, inputTokens = 100, outputTokens = 80): CallModelResult {
  return {
    text,
    usage: {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    },
    modelId: 'mock-v1',
    modelDisplayName: 'Mock Model',
    latencyMs: 5,
    error: null,
  };
}

function makeFourSectionBudgetLedger(): LedgerItemRecord[] {
  return [
    {
      id: 'D-001',
      project_id: 'p-le',
      type: 'decision',
      text: 'Section budgets: Introduction & Hook (~200 words), Historical & Cultural Roots (~400 words), Market Drivers (~400 words), Future Outlook (~400 words).',
      author_agent: 'orch-1',
      author_name: 'Orchestrator',
      round: 1,
      severity: null,
      status: 'active',
      created_at: 100,
      updated_round: 1,
    },
    {
      id: 'P-001',
      project_id: 'p-le',
      type: 'proposal',
      text: 'Include concrete port modernization examples and coastal trade shifts.',
      author_agent: 'a1',
      author_name: 'Analyst',
      round: 1,
      severity: null,
      status: 'accepted',
      created_at: 110,
      updated_round: 1,
    },
  ];
}

function makeFourSectionDraft(intro = 180, hist = 203, market = 228, future = 249): string {
  return [
    '## Introduction & Hook',
    `INTRO_SENTINEL ${words(intro - 1, 'intro')}`,
    '',
    '## Historical & Cultural Roots',
    words(hist, 'hist'),
    '',
    '## Market Drivers',
    words(market, 'mkt'),
    '',
    '## Future Outlook',
    words(future, 'fut'),
    '',
    'Caveats: Keep footer untouched.',
  ].join('\n');
}

// 1. Deduplication in listRequirementParts
test('1. listRequirementParts merges repeated tone requirement and subset parts keeping first order; distinct parts stay', () => {
  const req: RequirementsContent = {
    project_overview: {
      project_name: 'Dedup Test',
      objective: 'Maintain a neutral documentary tone throughout the script.',
      problem: 'None',
      intended_outcome: 'Analyze solar grid storage costs and regional battery supply chains.',
    },
    final_output: {
      deliverable: 'Structured documentary script',
      structure: 'Four chapters',
      format: 'md',
    },
    functional_requirements: [
      'Use a neutral documentary tone for the narration.',
      'Analyze solar grid storage costs.',
      'Compare offshore wind turbines with tidal power generators in northern seas.',
    ],
    non_functional_requirements: [],
    constraints: [],
    assumptions: [],
    open_questions: [],
    important_decisions: [],
  };

  const parts = listRequirementParts(req);
  // First tone phrasing kept; second tone phrasing merged (Jaccard >= 0.6 / subset).
  assert.equal(parts[0], 'Maintain a neutral documentary tone throughout the script.');
  assert.ok(!parts.includes('Use a neutral documentary tone for the narration.'));
  // Subset part "Analyze solar grid storage costs." merged into the earlier fuller part.
  assert.equal(parts[1], 'Analyze solar grid storage costs and regional battery supply chains.');
  assert.ok(!parts.includes('Analyze solar grid storage costs.'));
  // Distinct parts kept in original order.
  assert.equal(parts[2], 'Structured documentary script');
  assert.equal(parts[3], 'Compare offshore wind turbines with tidal power generators in northern seas.');
});

// 2. Coverage part list filtering, renumbering, validation, traceability, and skip gate
test('2. listCoverageParts excludes style, length and placeholders, renumbers R1..Rn; traceability keeps style/length; <2 skips gate without waiver', () => {
  const req = makeReq({
    project_overview: {
      project_name: 'Cov Filter Test',
      objective: 'Examine municipal water recycling policies and drought resilience.',
      problem: 'None',
      intended_outcome: 'Write approximately 1,400 words covering the topic.',
    },
    final_output: {
      deliverable: 'N/A',
      structure: 'Three sections',
      format: 'md',
    },
    functional_requirements: [
      'Neutral documentary tone.',
      'Evaluate desalination plant energy consumption and brine disposal.',
      'TBD',
    ],
    constraints: ['Between 1,200 and 1,500 words'],
  });

  const fullDeduped = listRequirementParts(req.content);
  assert.ok(fullDeduped.some((p) => /Neutral documentary tone/i.test(p)));
  assert.ok(fullDeduped.some((p) => /1,200 and 1,500 words/i.test(p)));
  assert.ok(!fullDeduped.some((p) => p === 'N/A' || p === 'TBD'));

  const coverageParts = listCoverageParts(req.content);
  assert.deepEqual(coverageParts, [
    'Examine municipal water recycling policies and drought resilience.',
    'Evaluate desalination plant energy consumption and brine disposal.',
  ]);
  const numbered = formatNumberedRequirementParts(req.content, COVERAGE_REQUIREMENT_PART_OPTIONS);
  assert.deepEqual(numbered.ids, ['R1', 'R2']);

  // Validation expects exactly R1, R2.
  const badCov = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      no_findings: true,
      coverage_check: [
        { part_id: 'R1', status: 'covered', ledger_ids: ['D-001'], evidence: 'water recycling policies' },
        { part_id: 'R2', status: 'covered', ledger_ids: ['D-001'], evidence: 'desalination plant energy' },
        { part_id: 'R3', status: 'covered', ledger_ids: ['D-001'], evidence: 'extra' },
      ],
    }),
    {
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: coverageParts,
      validLedgerIds: ['D-001'],
      ledgerTextById: new Map([
        ['D-001', 'Cover municipal water recycling policies and desalination plant energy consumption.'],
      ]),
    }
  );
  assert.equal(badCov.ok, false);

  const okCov = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      no_findings: true,
      coverage_check: [
        { part_id: 'R1', status: 'covered', ledger_ids: ['D-001'], evidence: 'water recycling policies' },
        { part_id: 'R2', status: 'covered', ledger_ids: ['D-001'], evidence: 'desalination plant energy' },
      ],
    }),
    {
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: coverageParts,
      validLedgerIds: ['D-001'],
      ledgerTextById: new Map([
        ['D-001', 'Cover municipal water recycling policies and desalination plant energy consumption.'],
      ]),
    }
  );
  assert.equal(okCov.ok, true);

  // Traceability uses the full deduped list so style and length parts still appear there.
  const autoChecks = computeFinalOutputAutoChecks(
    { architecture: 'Water recycling policies reduce drought stress; desalination plant energy matters.', source: { end_reason: 'early_exit', rounds: 2, ledger_counts: { by_type: { decision: 1, open_issue: 0, proposal: 0, objection: 0 }, by_status: {}, total: 1 }, models_used: {}, unresolved_ids: [] } },
    req.content,
    1000
  );
  assert.ok(autoChecks.parts.some((p) => p.status === 'style'));
  assert.ok(autoChecks.parts.some((p) => p.status === 'length'));

  // Empty or single-part coverage list skips the coverage pass requirement without waiver warning.
  const singlePartReq = makeReq({
    project_overview: {
      project_name: 'Tiny',
      objective: 'Analyze regional rail freight efficiency.',
      problem: 'None',
      intended_outcome: 'Write about 1,000 words.',
    },
    final_output: { deliverable: 'None', structure: 'Short', format: 'md' },
    functional_requirements: ['Neutral tone.'],
    constraints: ['Between 800 and 1,200 words'],
  });
  assert.equal(listCoverageParts(singlePartReq.content).length, 1);
  assert.equal(shouldSkipCoveragePass(singlePartReq.content), true);

  const failedRounds: RoundRecord[] = [
    { ...makeRound(), number: 2, kind: 'focused', lens: 'coverage', agent_outputs: [] },
    { ...makeRound(), number: 3, kind: 'focused', lens: 'coverage', agent_outputs: [] },
  ];
  const noWaiverChecks = computeFinalOutputAutoChecks(
    { architecture: 'Regional rail freight efficiency improves logistics.', source: { end_reason: 'early_exit', rounds: 3, ledger_counts: { by_type: { decision: 0, open_issue: 0, proposal: 0, objection: 0 }, by_status: {}, total: 0 }, models_used: {}, unresolved_ids: [] } },
    singlePartReq.content,
    1000,
    { rounds: failedRounds, requiredLenses: ['coverage'] }
  );
  assert.equal(noWaiverChecks.waived_lenses, undefined);
});

// 3. 4-section deliverable triggers exactly 3 section calls, intro untouched, byte-for-byte outside spans
test('3. 4-section deliverable (~180/203/228/249 vs 200/400/400/400) triggers 3 section calls and no whole-doc retry', async () => {
  const req = makeReq();
  const ledger = makeFourSectionBudgetLedger();
  const draft = makeFourSectionDraft(180, 203, 228, 249);
  const seenPrompts: string[] = [];
  let calls = 0;

  const res = await generateSingleFinalOutputPart({
    projectName: 'Length Expansion Test',
    orchestrator: makeOrchestrator(),
    orchestratorModel: makeModel(),
    orchestratorPrompt: 'System',
    approvedReq: req,
    ledger,
    rounds: [makeRound()],
    runState: makeRunState(),
    testMode: false,
    part: 'architecture',
    mode: 'document',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async (_modelId, messages) => {
          calls += 1;
          const prompt = messages.map((m) => m.content).join('\n');
          seenPrompts.push(prompt);
          if (calls === 1) return makeCallResult(draft, 200, 180);
          return makeCallResult(words(390, `exp${calls}`), 150, 220);
        },
      },
    },
  });

  assert.equal(res.ok, true);
  if (!res.ok) return;
  // 1 initial draft + 3 section expansion calls (no whole-document retry).
  assert.equal(calls, 4);
  for (let i = 1; i <= 3; i += 1) {
    // Other headings appear, NOT intro's body text.
    assert.ok(seenPrompts[i].includes('Introduction & Hook'));
    assert.ok(!seenPrompts[i].includes('INTRO_SENTINEL'));
  }
  assert.ok(res.text.includes('## Introduction & Hook\nINTRO_SENTINEL'));
  assert.ok(res.text.includes('Caveats: Keep footer untouched.'));
  assert.equal(res.expandedSections?.length, 3);
  assert.equal(checkLength(req, res.text, ledger).status, 'ok');
});

// 4. Failing, truncated, empty, or shorter section result keeps original and continues; no second pass
test('4. Failing, truncated, empty or shorter section calls keep original text and complete with no second pass', async () => {
  const req = makeReq();
  const ledger = makeFourSectionBudgetLedger();
  const draft = makeFourSectionDraft(180, 203, 228, 249);
  let calls = 0;

  const res = await generateSingleFinalOutputPart({
    projectName: 'Length Resilience Test',
    orchestrator: makeOrchestrator(),
    orchestratorModel: makeModel(),
    orchestratorPrompt: 'System',
    approvedReq: req,
    ledger,
    rounds: [makeRound()],
    runState: makeRunState(),
    testMode: false,
    part: 'architecture',
    mode: 'document',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async () => {
          calls += 1;
          if (calls === 1) return makeCallResult(draft, 200, 180);
          if (calls === 2) {
            return {
              text: '',
              usage: { inputTokens: 100, outputTokens: 0, totalTokens: 100 },
              modelId: 'mock-v1',
              modelDisplayName: 'Mock Model',
              latencyMs: 5,
              error: { type: 'bad_request', message: 'boom', retryable: false },
            };
          }
          if (calls === 3) {
            return {
              text: words(500, 'trunc'),
              truncated: true,
              usage: { inputTokens: 100, outputTokens: 200, totalTokens: 300 },
              modelId: 'mock-v1',
              modelDisplayName: 'Mock Model',
              latencyMs: 5,
              error: null,
            };
          }
          // Call 4: shorter than original (100 < 249)
          return makeCallResult(words(100, 'short'), 100, 60);
        },
      },
    },
  });

  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(calls, 4);
  assert.equal(res.text, draft);
  assert.equal(res.expandedSections, undefined);
  assert.ok(res.warnings.some((w) => w.includes('remained short')));
});

// 5. No budgets, fewer than half matched, or status 'long' -> existing whole-document behavior
test('5. No budgets, <50% matched, or status long keeps existing whole-document retry behavior', async () => {
  const req = makeReq();
  const shortDraft = makeFourSectionDraft(100, 100, 100, 100);

  // (a) No budgets: 4-section short draft with total target derives equal-split budgets (1 draft + 4 expansions = 5 calls)
  let noBudgetCalls = 0;
  const noBudgetRes = await generateSingleFinalOutputPart({
    projectName: 'No Budget',
    orchestrator: makeOrchestrator(),
    orchestratorModel: makeModel(),
    orchestratorPrompt: 'System',
    approvedReq: req,
    ledger: [],
    rounds: [makeRound()],
    runState: makeRunState(),
    testMode: false,
    part: 'architecture',
    mode: 'document',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async () => {
          noBudgetCalls += 1;
          return makeCallResult(shortDraft);
        },
      },
    },
  });
  assert.equal(noBudgetRes.ok, true);
  assert.equal(noBudgetCalls, 5);

  // (a2) Fewer than 3 sections with no budgets derives nothing and keeps whole-document retry (2 calls)
  const twoSectionDraft = '## Part One\n\n' + 'word '.repeat(100).trim() + '\n\n## Part Two\n\n' + 'word '.repeat(100).trim();
  let twoSecCalls = 0;
  const twoSecRes = await generateSingleFinalOutputPart({
    projectName: 'Two Sections',
    orchestrator: makeOrchestrator(),
    orchestratorModel: makeModel(),
    orchestratorPrompt: 'System',
    approvedReq: req,
    ledger: [],
    rounds: [makeRound()],
    runState: makeRunState(),
    testMode: false,
    part: 'architecture',
    mode: 'document',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async () => {
          twoSecCalls += 1;
          return makeCallResult(twoSectionDraft);
        },
      },
    },
  });
  assert.equal(twoSecRes.ok, true);
  assert.equal(twoSecCalls, 2);

  // (b) Fewer than half matched (1 of 4 matched)
  const unmatchedLedger: LedgerItemRecord[] = [
    {
      ...makeFourSectionBudgetLedger()[0],
      text: 'Section budgets: Introduction (~200 words), Alpha Beta (~400 words), Gamma Delta (~400 words), Epsilon Zeta (~400 words).',
    },
  ];
  let unmatchedCalls = 0;
  const unmatchedRes = await generateSingleFinalOutputPart({
    projectName: 'Few Matched',
    orchestrator: makeOrchestrator(),
    orchestratorModel: makeModel(),
    orchestratorPrompt: 'System',
    approvedReq: req,
    ledger: unmatchedLedger,
    rounds: [makeRound()],
    runState: makeRunState(),
    testMode: false,
    part: 'architecture',
    mode: 'document',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async () => {
          unmatchedCalls += 1;
          return makeCallResult(shortDraft);
        },
      },
    },
  });
  assert.equal(unmatchedRes.ok, true);
  assert.equal(unmatchedCalls, 2);

  // (c) Status 'long'
  const longDraft = makeFourSectionDraft(500, 500, 500, 500);
  let longCalls = 0;
  const longRes = await generateSingleFinalOutputPart({
    projectName: 'Long Draft',
    orchestrator: makeOrchestrator(),
    orchestratorModel: makeModel(),
    orchestratorPrompt: 'System',
    approvedReq: req,
    ledger: makeFourSectionBudgetLedger(),
    rounds: [makeRound()],
    runState: makeRunState(),
    testMode: false,
    part: 'architecture',
    mode: 'document',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async () => {
          longCalls += 1;
          return makeCallResult(longDraft);
        },
      },
    },
  });
  assert.equal(longRes.ok, true);
  assert.equal(longCalls, 2);
});

// 6. Sanitizer runs on expanded text, tokens accumulate, Automatic checks line & export show expanded sections
test('6. Sanitizer runs on expanded text, token usage accumulates, and Automatic checks line & export show expanded sections', async () => {
  const req = makeReq();
  const ledger = makeFourSectionBudgetLedger();
  const draft = makeFourSectionDraft(180, 150, 380, 380);
  let calls = 0;

  const res = await generateSingleFinalOutputPart({
    projectName: 'Sanitize & Tokens',
    orchestrator: makeOrchestrator(),
    orchestratorModel: makeModel(),
    orchestratorPrompt: 'System',
    approvedReq: req,
    ledger,
    rounds: [makeRound()],
    runState: makeRunState(),
    testMode: false,
    part: 'architecture',
    mode: 'document',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async () => {
          calls += 1;
          if (calls === 1) return makeCallResult(draft, 200, 150);
          return makeCallResult(`${words(376, 'clean')} (P-001).`, 110, 210);
        },
      },
    },
  });

  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(calls, 2);
  assert.deepEqual(res.sanitizedIds, ['P-001']);
  assert.equal(res.tokensIn, 310);
  assert.equal(res.tokensOut, 360);
  assert.equal(res.expandedSections?.length, 1);
  assert.equal(res.expandedSections?.[0].label, 'Historical & Cultural Roots');

  const autoChecks = computeFinalOutputAutoChecks(
    {
      architecture: res.text,
      source: {
        end_reason: 'early_exit',
        rounds: 3,
        ledger_counts: { by_type: { decision: 1, open_issue: 0, proposal: 1, objection: 0 }, by_status: {}, total: 2 },
        models_used: {},
        unresolved_ids: [],
        sanitized_ids: { architecture: res.sanitizedIds },
        expanded_sections: { architecture: res.expandedSections },
      },
    },
    req.content,
    1000,
    { ledger }
  );
  const lines = formatAutoChecksLines(autoChecks);
  assert.ok(
    lines.some((line) =>
      line.startsWith('Expanded sections: Historical & Cultural Roots 153 to ')
    )
  );
});

// 7. Section already >= 70% of budget is never expanded
test('7. A section already within 70% of budget is never expanded; replaceSectionBodySpan preserves CRLF outside span', async () => {
  const req = makeReq();
  const ledger = makeFourSectionBudgetLedger();
  // Intro 180/200 (90%), Historical 280/400 (70%), Market 300/400 (75%), Future 200/400 (50%)
  const draft = makeFourSectionDraft(180, 280, 300, 200);
  let calls = 0;

  const res = await generateSingleFinalOutputPart({
    projectName: '70pct Guard',
    orchestrator: makeOrchestrator(),
    orchestratorModel: makeModel(),
    orchestratorPrompt: 'System',
    approvedReq: req,
    ledger,
    rounds: [makeRound()],
    runState: makeRunState(),
    testMode: false,
    part: 'architecture',
    mode: 'document',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async () => {
          calls += 1;
          if (calls === 1) return makeCallResult(draft, 200, 150);
          return makeCallResult(words(390, 'futexp'), 100, 200);
        },
      },
    },
  });

  assert.equal(res.ok, true);
  if (!res.ok) return;
  // Only Future Outlook is under 70%; the other 3 stay untouched.
  assert.equal(calls, 2);
  assert.deepEqual(
    res.expandedSections?.map((s) => s.label),
    ['Future Outlook']
  );

  const crlf = '## One\r\nKeep one.\r\n\r\n## Two\r\nOld two.\r\n\r\n## Three\r\nKeep three.\r\n';
  const replaced = replaceSectionBodySpan(crlf, 'Two', 'New two.');
  assert.equal(
    replaced,
    '## One\r\nKeep one.\r\n\r\n## Two\r\nNew two.\r\n\r\n## Three\r\nKeep three.\r\n'
  );
});

// 8. ENGINE_RULES_VERSION is 16
test('8. ENGINE_RULES_VERSION is 16', () => {
  assert.equal(ENGINE_RULES_VERSION, 16);
});

// 9. Time-range section budgets (e.g. "Act I (Intro, 0:00-2:00)") convert proportionally to word budgets
test('9. parseSectionBudgets derives proportional word budgets from time-range sections', () => {
  const ledger: LedgerItemRecord[] = [
    {
      id: 'P-001',
      project_id: 'p-test',
      type: 'proposal',
      status: 'accepted',
      round: 1,
      updated_round: 2,
      created_at: 1,
      author_agent: 'agent-1',
      author_name: 'Writer',
      severity: null,
      text: 'Structure the 10-minute script into four blocks: Act I (Introduction & Scale, 0:00-2:00); Act II (Historical & Cultural Roots, 2:00-5:00); Act III (Societal Pressures & Employment, 5:00-8:00); and Act IV (Modern Backlash, 8:00-10:00).',
      history: [],
    },
    {
      id: 'P-002',
      project_id: 'p-test',
      type: 'proposal',
      status: 'accepted',
      round: 1,
      updated_round: 2,
      created_at: 2,
      author_agent: 'agent-2',
      author_name: 'Editor',
      severity: null,
      text: 'Target 1,300 to 1,400 words total at 130-140 words per minute.',
      history: [],
    },
  ];
  const budgets = parseSectionBudgets(ledger);
  assert.equal(budgets.length, 4);
  assert.deepEqual(
    budgets.map((b) => b.label),
    [
      'Act I: Introduction & Scale',
      'Act II: Historical & Cultural Roots',
      'Act III: Societal Pressures & Employment',
      'Act IV: Modern Backlash',
    ]
  );
  // 2/10, 3/10, 3/10, 2/10 of midpoint 1350 (~270 / 405 / 405 / 270)
  assert.ok(budgets[0].words >= 265 && budgets[0].words <= 275);
  assert.ok(budgets[1].words >= 400 && budgets[1].words <= 410);
  const body = [
    'ACT I: INTRODUCTION AND SCALE (0:00 - 2:00)',
    words(240, 'act1'),
    '',
    'ACT II: HISTORICAL AND CULTURAL ROOTS (2:00 - 5:00)',
    words(225, 'act2'),
    '',
    'ACT III: SOCIETAL PRESSURES AND EMPLOYMENT (5:00 - 8:00)',
    words(240, 'act3'),
    '',
    'ACT IV: MODERN BACKLASH (8:00 - 10:00)',
    words(230, 'act4'),
  ].join('\n');
  const matched = matchSectionBudgets(budgets, body);
  assert.equal(matched.matchedCount, 4);
  assert.deepEqual(
    matched.short.map((s) => s.label),
    ['Act II: Historical & Cultural Roots', 'Act III: Societal Pressures & Employment']
  );
});

// 10. Withdrawal detection ignores other-ID withdrawal notes and bare "resolved" notes
test('10. isExplicitWithdrawalNote and mislabel warnings ignore other-ID withdrawals and bare resolved notes', () => {
  assert.equal(
    isExplicitWithdrawalNote(
      'Maintaining P-003 as our standard now that O-001 has been withdrawn/revised by the Skeptic.',
      'P-003'
    ),
    false
  );
  assert.equal(
    isExplicitWithdrawalNote('Withdrawing O-001 since P-003 addresses it.', 'O-001'),
    true
  );
  const noWarnOther = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [
        {
          ref: 'P-003',
          change: 'maintained',
          note: 'Maintaining P-003 now that O-001 has been withdrawn by the Skeptic.',
        },
        {
          ref: 'O-002',
          change: 'revised',
          note: 'Marking O-002 as resolved via P-004 following full team consensus.',
        },
      ],
    })
  );
  assert.equal(noWarnOther.ok, true);
  if (noWarnOther.ok) {
    assert.equal(noWarnOther.output.warnings, undefined);
  }
});

// 11. Coverage no_findings derives false after downgrade with warning (Batch 6J Part 1)
test('11. coverage no_findings derives false with warning when R2 evidence fails', () => {
  const res = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      no_findings: true,
      coverage_check: [
        { part_id: 'R1', status: 'covered', ledger_ids: ['P-001'], evidence: 'four narrative blocks' },
        { part_id: 'R2', status: 'covered', ledger_ids: ['P-002'], evidence: 'timing markers for each block' },
      ],
    }),
    {
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: ['Include four narrative blocks.', 'Set a word-count target.'],
      validLedgerIds: ['P-001', 'P-002'],
      ledgerTextById: new Map([
        ['P-001', 'Structure into four narrative blocks.'],
        ['P-002', 'Adopt a word-count target of 1,300 to 1,400 words.'],
      ]),
    }
  );
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.output.no_findings, false);
    assert.equal(res.output.coverage_check?.find((e) => e.part_id === 'R2')?.status, 'partial');
    assert.ok((res.output.warnings ?? []).some((w) => w.includes('no_findings corrected from entries')));
  }
});

// 12. Range + +/- margin parses as widened range centered on midpoint
test('12. parseLengthTarget parses range with +/- margin instead of locking to high bound', () => {
  const target = parseLengthTarget(null, [
    {
      id: 'P-003',
      type: 'proposal',
      status: 'accepted',
      round: 1,
      updated_round: 2,
      created_at: 1,
      text: 'Estimate the 10-minute script length at 1,300 to 1,500 words, assuming a documentary narration pace of 130 to 150 words per minute with an uncertainty margin of +/- 100 words to allow for pauses and dramatic effect.',
    },
  ]);
  assert.ok(target);
  assert.equal(target.kind, 'range');
  assert.equal(target.target, 1400);
  assert.equal(target.min, 1200);
  assert.equal(target.max, 1600);
});

// 13. Headingless short prose draft triggers paragraph-level expansion fallback
test('13. headingless 4-paragraph short draft triggers paragraph expansion fallback and preserves separators', async () => {
  const draft = [
    words(180, 'paraA'),
    words(240, 'paraB'),
    words(240, 'paraC'),
    words(220, 'paraD'),
  ].join('\n\n');
  const targets = findShortDeliverableParagraphs(draft, 1400);
  assert.equal(targets.length, 4);
  const replaced = replaceParagraphSpan('Intro.\n\nOld paragraph.\n\nCaveats: none.', 'Old paragraph.', 'New expanded paragraph.');
  assert.equal(replaced, 'Intro.\n\nNew expanded paragraph.\n\nCaveats: none.');

  const req = makeReq({
    constraints: ['Between 1,300 and 1,500 words'],
  });
  let calls = 0;
  const seenPrompts: string[] = [];
  const res = await generateSingleFinalOutputPart({
    projectName: 'Headingless Script',
    orchestrator: makeOrchestrator(),
    orchestratorModel: makeModel(),
    orchestratorPrompt: 'System',
    approvedReq: req,
    ledger: [],
    rounds: [makeRound()],
    runState: makeRunState(),
    testMode: false,
    part: 'architecture',
    mode: 'document',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async (_modelId, messages) => {
          calls += 1;
          seenPrompts.push(messages.map((m) => m.content).join('\n'));
          if (calls === 1) return makeCallResult(draft, 200, 200);
          return makeCallResult(words(360, `exp${calls}`), 100, 200);
        },
      },
    },
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  // 1 draft + 4 paragraph expansions (no whole-document retry).
  assert.equal(calls, 5);
  assert.equal(res.expandedSections?.length, 4);
  assert.ok(seenPrompts[1].includes('Paragraph to expand:'));
  assert.ok(!seenPrompts[1].includes('Section to expand:'));
  assert.ok(res.text.includes('\n\n'));
});

// 14. Inferred provisional_id binds NEW-P2 same-batch updates and NEW-P1 auto-accept when omitted
test('14. applyLedgerOperations infers missing provisional_id so NEW-P1/NEW-P2 bind deterministically', () => {
  const baseAgent = makeOrchestrator();
  const agentsById = new Map<string, AgentRecord>([
    [
      'agent-w',
      { ...baseAgent, id: 'agent-w', kind: 'agent', name: 'Writer', position: 1 },
    ],
    [
      'agent-e',
      { ...baseAgent, id: 'agent-e', kind: 'agent', name: 'Editor', position: 2 },
    ],
  ]);
  const roundOutputs = [
    {
      agent_id: 'agent-w',
      agent_name: 'Writer',
      primary_tag: null,
      position: 1,
      status: 'valid' as const,
      attempts: 1,
      validation_error: null,
      raw_response: '',
      raw_text: '',
      created_at: 1,
      output: {
        agreements: [],
        objections: [],
        proposals: [
          { text: 'Explicitly map the four-part sequence to requirement R1 for cultural and economic pressures.', rationale: 'Closes gap', revises: null },
        ],
        position_changes: [],
      },
      tokens_in: 10,
      tokens_out: 10,
      latency_ms: 1,
      model_used: 'm1',
    },
    {
      agent_id: 'agent-e',
      agent_name: 'Editor',
      primary_tag: null,
      position: 2,
      status: 'valid' as const,
      attempts: 1,
      validation_error: null,
      raw_response: '',
      raw_text: '',
      created_at: 2,
      output: {
        agreements: [{ ref: 'NEW-P1', note: 'Agree with mapping to R1.' }],
        objections: [],
        proposals: [
          { text: 'Adopt a strict word-count target of 1,300 to 1,500 words for the script.', rationale: 'Pacing', revises: null },
        ],
        position_changes: [],
      },
      tokens_in: 10,
      tokens_out: 10,
      latency_ms: 1,
      model_used: 'm1',
    },
  ];

  const applied = applyLedgerOperations(
    'p-test',
    1,
    [],
    [
      {
        op: 'create',
        type: 'proposal',
        text: 'Explicitly map the four-part sequence to requirement R1 for cultural and economic pressures.',
        severity: null,
        author: 'agent-w',
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
      {
        op: 'create',
        type: 'proposal',
        text: 'Adopt a strict word-count target of 1,300 to 1,500 words for the script.',
        severity: null,
        author: 'agent-e',
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
      {
        op: 'update',
        id: 'NEW-P2',
        status: 'withdrawn',
        text: null,
        note: 'Withdrawn in favor of range estimate.',
      },
    ],
    agentsById,
    roundOutputs,
    1000
  );
  assert.equal(applied.rejectedOps.length, 0);
  assert.equal(applied.provisionalIdMap?.['NEW-P1'], 'P-001');
  assert.equal(applied.provisionalIdMap?.['NEW-P2'], 'P-002');
  assert.equal(applied.nextLedger.find((i) => i.id === 'P-002')?.status, 'withdrawn');

  const resolvedOutputs = roundOutputs.map((t) => ({
    ...t,
    output: t.output
      ? {
          ...t.output,
          agreements: t.output.agreements.map((a) => ({
            ...a,
            ref: applied.provisionalIdMap?.[a.ref.toUpperCase()] ?? a.ref,
          })),
        }
      : null,
  }));
  const auto = autoAcceptAgreedProposals(applied.nextLedger, 1, [], resolvedOutputs);
  assert.equal(auto.nextLedger.find((i) => i.id === 'P-001')?.status, 'accepted');
});
