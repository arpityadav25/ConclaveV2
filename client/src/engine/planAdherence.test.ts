import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import type {
  AgentRecord,
  CollabRunRecord,
  FinalOutputSource,
  LedgerItemRecord,
  RequirementRecord,
  RequirementsContent,
  RoundAgentOutputRecord,
  RoundRecord,
} from '@/db/types';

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

const {
  checkLength,
  checkSectionBudgets,
  computeFinalOutputAutoChecks,
  ENGINE_RULES_VERSION,
  ensureCoverageGapProposals,
  evaluateExit,
  estimateSpokenLength,
  extractDeliverableBody,
  formatAutoChecksLines,
  formatLengthCheckLine,
  formatLengthRetryInstruction,
  formatSectionBudgetsPromptLine,
  formatWaivedLensExitSentence,
  getWaivedRequiredLenses,
  listRequirementParts,
  parseAndValidateAgentTurn,
  parseLengthTarget,
  parseSectionBudgets,
  summarizeRequirementTrace,
  traceRequirementParts,
} = await import('./index');
const { buildFinalOutputPartContext } = await import('./finalOutputLogic');
const { applyLedgerOperations, isStyleOrFormatPart } = await import('./ledger');
const { FOCUSED_PASS_LENS_INSTRUCTIONS } = await import('./prompts');
const { formatDiscussionPlainText } = await import('../utils/textExportFormatters');

const ROOT = path.resolve(import.meta.dirname, '../../..');
const DELIVERABLE_FIXTURE_PATH = path.join(
  ROOT,
  'public/assets/aistudio/youtube-script_final-deliverable_2026-12-23_374be09d.txt'
);
const DECISIONS_FIXTURE_PATH = path.join(
  ROOT,
  'public/assets/aistudio/youtube-script_decisions-notes_2026-12-23_87657b05.txt'
);

function makeLedgerItem(
  overrides: Partial<LedgerItemRecord> & { id: string; text: string }
): LedgerItemRecord {
  const { id, text, ...rest } = overrides;
  const type =
    rest.type ??
    (id.startsWith('D-') ? 'decision' : id.startsWith('O-') ? 'objection' : 'proposal');
  const status = rest.status ?? (type === 'decision' ? 'active' : 'accepted');
  return {
    id,
    project_id: 'proj-plan',
    type,
    text,
    author_agent: rest.author_agent ?? 'orchestrator',
    author_name: rest.author_name ?? 'Orchestrator',
    round: rest.round ?? 1,
    severity: rest.severity ?? null,
    status,
    created_at: rest.created_at ?? 1000,
    updated_round: rest.updated_round ?? rest.round ?? 1,
    history: rest.history ?? [],
    unresolved: rest.unresolved ?? false,
    ...rest,
  };
}

function makeYoutubeReq(overrides?: Partial<RequirementsContent>): RequirementsContent {
  return {
    project_overview: {
      project_name: 'YouTube Script',
      objective: 'Create an engaging 10-minute YouTube documentary script.',
      problem: 'Explain the cultural and historical drivers of plastic surgery in South Korea.',
      intended_outcome: 'A complete voiceover-only script ready for recording.',
    },
    final_output: {
      deliverable: '10-minute YouTube video script',
      structure: 'Four thematic sections for voiceover narration',
      format: 'Plain text script',
    },
    functional_requirements: [
      'Historical roots',
      'Employment pressures',
      'Counter-movements',
    ],
    non_functional_requirements: [],
    constraints: ['No fabricated statistics', 'Neutral objective tone'],
    assumptions: [],
    open_questions: [],
    important_decisions: [],
    ...overrides,
  };
}

function makeRequirementRecord(content: RequirementsContent): RequirementRecord {
  return {
    id: 'req-1',
    project_id: 'proj-plan',
    version: 1,
    status: 'approved',
    content,
    created_at: 1000,
    updated_at: 1000,
    approved_at: 1000,
  };
}

function makeAgent(id: string, name: string): AgentRecord {
  return {
    id,
    project_id: 'proj-plan',
    name,
    kind: id === 'agent-orch' ? 'orchestrator' : 'agent',
    primary_tag: null,
    secondary_tags: [],
    model_id: 'm-1',
    position: 0,
    created_at: 1000,
    updated_at: 1000,
  };
}

function makeRunState(overrides?: Partial<CollabRunRecord>): CollabRunRecord {
  return {
    project_id: 'proj-plan',
    status: 'ended',
    depth: 'standard',
    min_rounds: 3,
    max_rounds: 8,
    engine_rules_version: ENGINE_RULES_VERSION,
    current_round: 5,
    current_agent_id: null,
    current_agent_name: null,
    end_reason: 'early_exit',
    end_explanation: null,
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
    started_at: 1000,
    updated_at: 2000,
    ended_at: 2000,
    ...overrides,
  };
}

function makeFinalOutputSource(overrides?: Partial<FinalOutputSource>): FinalOutputSource {
  return {
    mode: 'document',
    end_reason: 'early_exit',
    rounds: 5,
    ledger_counts: {
      by_type: { decision: 0, open_issue: 0, proposal: 0, objection: 0 },
      by_status: {},
      total: 0,
    },
    models_used: {},
    unresolved_ids: [],
    sanitized_ids: { architecture: [], unresolved_tradeoffs: [], development_prompt: [] },
    remaining_ids: { architecture: [], unresolved_tradeoffs: [], development_prompt: [] },
    ...overrides,
  };
}

function makeRoundAgentOutput(
  overrides: Partial<RoundAgentOutputRecord> & Pick<RoundAgentOutputRecord, 'agent_id' | 'agent_name' | 'status'>
): RoundAgentOutputRecord {
  return {
    primary_tag: null,
    position: 0,
    model_used: 'm-1',
    tokens_in: 10,
    tokens_out: 10,
    latency_ms: 100,
    validation_error: null,
    raw_response: '',
    output: null,
    created_at: 1000,
    ...overrides,
  };
}

test('1. focused-pass salvage drops empty objections/proposals with warnings and coverage drops all objections', () => {
  const parts = ['Include historical roots', 'Include employment pressures'];
  const validIds = new Set(['P-001']);
  const textById = new Map([['P-001', 'Cover historical roots and Korean War reconstruction.']]);

  // Non-coverage focused pass: empty objection/proposal dropped with warnings, valid objection kept
  const premisesTurn = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [
        { text: '   ', severity: 'low', evidence: '', fix: '' },
        {
          text: 'Assumes linear growth without evidence.',
          severity: 'medium',
          evidence: 'No source',
          fix: 'Qualify claim',
        },
      ],
      proposals: [{ text: '', rationale: 'empty' }],
      position_changes: [],
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'premises',
      requirementParts: parts,
      validLedgerIds: validIds,
      ledgerTextById: textById,
    }
  );
  assert.equal(premisesTurn.ok, true);
  if (premisesTurn.ok) {
    assert.equal(premisesTurn.output.objections.length, 1);
    assert.equal(premisesTurn.output.proposals.length, 0);
    assert.ok(premisesTurn.output.warnings?.some((w) => w.includes('Dropped 1 empty objection(s)')));
    assert.ok(premisesTurn.output.warnings?.some((w) => w.includes('Dropped 1 empty proposal(s)')));
  }

  // Coverage focused pass: drops ALL objections and empty proposals, keeps valid coverage_check
  const coverageTurn = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [
        { text: 'Missing detail', severity: 'high', evidence: 'gap', fix: 'add detail' },
        { text: '', severity: 'low', evidence: 'empty', fix: 'none' },
      ],
      proposals: [{ text: '' }],
      position_changes: [],
      coverage_check: [
        {
          part_id: 'R1',
          status: 'covered',
          ledger_ids: ['P-001'],
          evidence: 'historical roots',
        },
        {
          part_id: 'R2',
          status: 'not_covered',
          ledger_ids: [],
          note: 'Needs concrete hiring pressure examples.',
        },
      ],
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: parts,
      validLedgerIds: validIds,
      ledgerTextById: textById,
    }
  );
  assert.equal(coverageTurn.ok, true);
  if (coverageTurn.ok) {
    assert.equal(coverageTurn.output.objections.length, 0);
    assert.equal(coverageTurn.output.proposals.length, 0);
    assert.equal(
      coverageTurn.output.coverage_check?.[1].note,
      'Needs concrete hiring pressure examples.'
    );
    assert.ok(coverageTurn.output.warnings?.some((w) => /dropped/i.test(w) && /objection/i.test(w)));
  }

  // Non-coverage focused pass with ONLY empty objection fails lens rules after dropping
  const emptyPremises = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [{ text: '   ', severity: 'low', evidence: '', fix: '' }],
      proposals: [],
      position_changes: [],
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'premises',
      requirementParts: parts,
      validLedgerIds: validIds,
      ledgerTextById: textById,
    }
  );
  assert.equal(emptyPremises.ok, false);
});

test('2. coverage_check note caps at 200 chars and ensureCoverageGapProposals creates deduplicated gap proposals', () => {
  const parts = ['Cover historical roots', 'Cover employment pressures and job photos'];
  const longNote = 'x'.repeat(250);
  const parsed = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: [
        { part_id: 'R1', status: 'not_covered', ledger_ids: [], note: longNote },
        { part_id: 'R2', status: 'partial', ledger_ids: ['P-001'] },
      ],
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: parts,
      validLedgerIds: ['P-001'],
      ledgerTextById: { 'P-001': 'Initial draft mention.' },
    }
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.output.coverage_check?.[0].note?.length, 200);

  const covAgent = makeAgent('agent-cov', 'Coverage Analyst');
  const agentsById = new Map([[covAgent.id, covAgent]]);
  const roundOutputs: RoundAgentOutputRecord[] = [
    makeRoundAgentOutput({
      agent_id: covAgent.id,
      agent_name: covAgent.name,
      status: 'valid',
      output: parsed.output,
    }),
  ];
  const baseLedger: LedgerItemRecord[] = [
    makeLedgerItem({
      id: 'P-001',
      type: 'proposal',
      status: 'accepted',
      text: 'Initial draft mention.',
      author_agent: 'orchestrator',
      author_name: 'Orchestrator',
    }),
  ];

  const first = ensureCoverageGapProposals(
    'proj-plan',
    4,
    baseLedger,
    agentsById,
    roundOutputs,
    parts,
    2000
  );
  assert.equal(first.addedIds.length, 1);
  const consolidated = first.nextLedger.find((i) => i.id === first.addedIds[0]);
  assert.equal(consolidated?.author_agent, 'orchestrator');
  assert.equal(consolidated?.author_name, 'Orchestrator');
  assert.equal(consolidated?.status, 'open');
  assert.equal(
    consolidated?.text,
    'Plan coverage gaps: the accepted plan does not yet explicitly address: R1 (Cover historical roots); R2 (Cover employment pressures and job photos)'
  );

  // Re-running with that consolidated proposal already present suppresses duplicates
  const second = ensureCoverageGapProposals(
    'proj-plan',
    5,
    first.nextLedger,
    agentsById,
    roundOutputs,
    parts,
    3000
  );
  assert.equal(second.addedIds.length, 0);
  assert.match(second.note ?? '', /Suppressed 1 duplicate coverage gap proposal/i);
});

test('3. waived required lens appears in exit sentence, auto_checks.waived_lenses, export text, and FinalOutputTab while preserving hedging', () => {
  assert.equal(
    formatWaivedLensExitSentence('coverage'),
    'Coverage was not checked (the pass could not be completed).'
  );

  const failedRound = (num: number): RoundRecord => ({
    id: `proj-plan:r${num}`,
    project_id: 'proj-plan',
    number: num,
    summary: '',
    outcome: null,
    status: 'complete',
    step: 'complete',
    end_reason: null,
    max_rounds: 8,
    skipped_agents: [],
    next_agent_position: 0,
    kind: 'focused',
    lens: 'coverage',
    agent_outputs: [
      makeRoundAgentOutput({
        agent_id: 'agent-cov',
        agent_name: 'Analyst',
        status: 'invalid',
        validation_error: 'invalid turn',
      }),
    ],
    started_at: 1000,
    completed_at: 2000,
  });

  const rounds = [failedRound(4), failedRound(5)];
  const waived = getWaivedRequiredLenses(rounds, ['coverage']);
  assert.deepEqual(waived, ['coverage']);

  const autoChecks = computeFinalOutputAutoChecks(
    {
      architecture: 'This approximate estimate may vary and is likely based on open-source data.',
      source: makeFinalOutputSource(),
    },
    makeYoutubeReq(),
    3000,
    { rounds, requiredLenses: ['coverage'] }
  );
  assert.deepEqual(autoChecks.waived_lenses, ['coverage']);
  assert.ok(autoChecks.hedging);

  const lines = formatAutoChecksLines(autoChecks);
  assert.ok(lines.includes('Coverage check: not completed'));
  assert.ok(lines.some((l) => l.startsWith('Hedging phrases:')));

  const tabSrc = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/collaboration/FinalOutputTab.tsx'),
    'utf8'
  );
  assert.match(tabSrc, /autoChecks\.waived_lenses/);
  assert.match(tabSrc, /not completed/);
  assert.match(tabSrc, /Hedging phrases:/);
  assert.match(tabSrc, /not word-checked \(style or format\)/);
});

test('4. parseLengthTarget follows priority: requirements > latest active ledger > duration for spoken deliverables only', () => {
  const ledger: LedgerItemRecord[] = [
    makeLedgerItem({
      id: 'P-002',
      type: 'proposal',
      status: 'accepted',
      updated_round: 2,
      text: 'Establish a concrete script length estimate of 1,400 words total (based on an average documentary narration rate of 140 words per minute, uncertainty ±100 words).',
    }),
    makeLedgerItem({
      id: 'D-001',
      type: 'decision',
      status: 'active',
      updated_round: 2,
      text: 'Adopt a script length of 1,400 words (±100 words) assuming a narration speed of 140 words per minute.',
    }),
    makeLedgerItem({
      id: 'P-001',
      type: 'proposal',
      status: 'rejected',
      updated_round: 3,
      text: 'Write 999 words total.',
    }),
  ];

  // Requirements win when present
  const fromReq = parseLengthTarget(
    makeYoutubeReq({
      final_output: { deliverable: '10-minute script', structure: 'Target 1,200 words', format: '' },
    }),
    ledger
  );
  assert.equal(fromReq?.target, 1200);
  assert.equal(fromReq?.source_label, undefined);

  // Ledger decision beats duration (and rejected P-001 is ignored)
  const fromLedger = parseLengthTarget(makeYoutubeReq(), ledger);
  assert.equal(fromLedger?.target, 1400);
  assert.equal(fromLedger?.min, 1300);
  assert.equal(fromLedger?.max, 1500);
  assert.equal(fromLedger?.source_label, 'ledger D-001');

  // Duration fallback for spoken deliverables with default 140 wpm
  const fromDurationDefault = parseLengthTarget(makeYoutubeReq(), []);
  assert.equal(fromDurationDefault?.target, 1400);
  assert.equal(fromDurationDefault?.min, 1120);
  assert.equal(fromDurationDefault?.max, 1680);
  assert.equal(fromDurationDefault?.wpm, 140);
  assert.equal(fromDurationDefault?.source_label, '10 minutes at 140 wpm');

  // Duration fallback uses wpm from accepted ledger when present
  const wpmLedger = [
    makeLedgerItem({
      id: 'D-010',
      type: 'decision',
      status: 'active',
      text: 'Assume a calm pacing of 125 words per minute.',
    }),
  ];
  const fromDurationCustom = parseLengthTarget(makeYoutubeReq(), wpmLedger);
  assert.equal(fromDurationCustom?.target, 1250);
  assert.equal(fromDurationCustom?.wpm, 125);
  assert.equal(fromDurationCustom?.source_label, '10 minutes at 125 wpm');

  // Non-spoken deliverable must NOT derive a word target from duration
  const nonSpoken = makeYoutubeReq({
    project_overview: {
      project_name: 'Arch Plan',
      objective: 'Complete a 10-minute setup architecture plan.',
      problem: 'Design onboarding.',
      intended_outcome: 'Architecture document.',
    },
    final_output: {
      deliverable: 'Software architecture memo',
      structure: 'Overview and design',
      format: 'Markdown',
    },
  });
  assert.equal(parseLengthTarget(nonSpoken, []), null);
});

test('5. parseSectionBudgets extracts budgets from decisions and writer prompt includes them', () => {
  const ledger: LedgerItemRecord[] = [
    makeLedgerItem({
      id: 'D-001',
      type: 'decision',
      status: 'active',
      updated_round: 2,
      text: 'Adopt a script length of 1,400 words (±100 words) assuming a narration speed of 140 words per minute.',
    }),
    makeLedgerItem({
      id: 'D-003',
      type: 'decision',
      status: 'active',
      updated_round: 3,
      text: 'Adopt a four-part thematic word-count distribution: Introduction & Hook (~200 words), Historical & Cultural Roots (~400 words), Societal Pressures & Employment (~400 words), and Modern Shifts & Counter-Movements (~400 words).',
    }),
  ];

  const budgets = parseSectionBudgets(ledger);
  assert.deepEqual(budgets, [
    { label: 'Introduction & Hook', words: 200 },
    { label: 'Historical & Cultural Roots', words: 400 },
    { label: 'Societal Pressures & Employment', words: 400 },
    { label: 'Modern Shifts & Counter-Movements', words: 400 },
  ]);

  const promptLine = formatSectionBudgetsPromptLine(budgets);
  assert.equal(
    promptLine,
    'Write each section at about these lengths: Introduction & Hook ~200 words; Historical & Cultural Roots ~400 words; Societal Pressures & Employment ~400 words; Modern Shifts & Counter-Movements ~400 words.'
  );

  const built = buildFinalOutputPartContext({
    part: 'architecture',
    mode: 'document',
    orchestrator: makeAgent('agent-orch', 'Orchestrator'),
    orchestratorPrompt: 'You are the orchestrator.',
    projectName: 'YouTube Script',
    approvedReq: makeRequirementRecord(makeYoutubeReq()),
    ledger,
    rounds: [],
    runState: makeRunState(),
    contextWindow: 16_000,
  });
  assert.equal(built.ok, true);
  if (built.ok) {
    const sysText = built.messages.map((m) => m.content).join('\n');
    assert.ok(sysText.includes(promptLine));
  }
});

test('6. attached real YouTube-script deliverable matches ledger D-001/D-003 plan adherence checks', () => {
  const rawDeliverable = fs.readFileSync(DELIVERABLE_FIXTURE_PATH, 'utf8');
  const rawDecisions = fs.readFileSync(DECISIONS_FIXTURE_PATH, 'utf8');
  assert.ok(rawDecisions.includes('D-001'));
  assert.ok(rawDecisions.includes('D-003'));

  const bodyStart = rawDeliverable.indexOf("\nSOUTH KOREA'S PLASTIC SURGERY LANDSCAPE");
  assert.ok(bodyStart > 0);
  const deliverableText = rawDeliverable.slice(bodyStart + 1);

  const ledger: LedgerItemRecord[] = [
    makeLedgerItem({
      id: 'D-001',
      type: 'decision',
      status: 'active',
      updated_round: 2,
      text: 'Adopt a script length of 1,400 words (±100 words) assuming a narration speed of 140 words per minute.',
    }),
    makeLedgerItem({
      id: 'D-002',
      type: 'decision',
      status: 'active',
      updated_round: 2,
      text: 'Structure the 10-minute script into four thematic sections using approximate word-count proportions rather than rigid runtime timestamps.',
    }),
    makeLedgerItem({
      id: 'D-003',
      type: 'decision',
      status: 'active',
      updated_round: 3,
      text: 'Adopt a four-part thematic word-count distribution: Introduction & Hook (~200 words), Historical & Cultural Roots (~400 words), Societal Pressures & Employment (~400 words), and Modern Shifts & Counter-Movements (~400 words).',
    }),
  ];

  const req = makeYoutubeReq();
  const lengthCheck = checkLength(req, deliverableText, ledger);
  const bodyText = extractDeliverableBody(deliverableText);
  const budgets = parseSectionBudgets(ledger);
  const sectionResults = checkSectionBudgets(budgets, bodyText);
  const spoken = estimateSpokenLength(lengthCheck.actual, req, ledger);

  assert.equal(lengthCheck.status, 'short');
  assert.equal(lengthCheck.source_label, 'ledger D-001');
  assert.ok(
    lengthCheck.actual >= 850 && lengthCheck.actual <= 900,
    `Unexpected actual words: ${lengthCheck.actual}`
  );
  assert.equal(sectionResults.length, 4);
  console.log('[YT_FIXTURE_MEASURED]', JSON.stringify({ lengthCheck, spoken, sectionResults }));
  assert.equal(sectionResults[0].status, 'ok', `Expected ${sectionResults[0].label} (${sectionResults[0].actual}/${sectionResults[0].budget}) to be ok`);
  for (const s of sectionResults.slice(1)) {
    assert.equal(s.status, 'short', `Expected ${s.label} (${s.actual}/${s.budget}) to be short`);
  }
  assert.ok(spoken && spoken.wpm === 140);
  assert.ok(spoken && spoken.minutes >= 6.0 && spoken.minutes <= 6.5);

  const lengthLine = formatLengthCheckLine(lengthCheck);
  assert.match(lengthLine, /vs target 1,400 \(1,300 to 1,500\) from ledger D-001: short$/);

  const retryLine = formatLengthRetryInstruction(lengthCheck, sectionResults);
  assert.match(retryLine, /Short sections:/);
  assert.ok(retryLine.includes('Historical & Cultural Roots'));

  const autoChecks = computeFinalOutputAutoChecks(
    {
      architecture: deliverableText,
      source: makeFinalOutputSource(),
    },
    req,
    1000,
    { ledger }
  );
  const lines = formatAutoChecksLines(autoChecks);
  assert.ok(lines.some((l) => l.startsWith('Estimated spoken length: ') && l.includes('140 wpm')));
  assert.ok(lines.includes('Sections:'));
});

test('7. listRequirementParts skips placeholders and renumbers R1..Rn', () => {
  const req = makeYoutubeReq({
    constraints: ['None specified.', 'No fabricated statistics', 'N/A'],
    functional_requirements: ['TBD', 'Historical roots', 'Not applicable', '-'],
    non_functional_requirements: [
      { category: 'General', items: ['None', 'Not specified', '   ', 'Clear structure'] },
    ],
  });
  const parts = listRequirementParts(req);
  assert.equal(
    parts.some((p) => /none specified|n\/a|tbd|not applicable|not specified/i.test(p)),
    false
  );
  assert.ok(parts.includes('No fabricated statistics'));
  assert.ok(parts.includes('Historical roots'));
  assert.ok(parts.includes('Clear structure'));
});

test('8. traceRequirementParts classifies short style/format requirements as style and excludes from X of Y found', () => {
  const req: RequirementsContent = {
    project_overview: {
      project_name: 'Doc',
      objective: 'Explain South Korea cosmetic surgery history.',
      problem: '',
      intended_outcome: '',
    },
    functional_requirements: ['Historical roots and economic factors', 'Voiceover-only format'],
    non_functional_requirements: [],
    constraints: ['Maintain a neutral objective tone.'],
    assumptions: [],
    open_questions: [],
    important_decisions: [],
  };
  const traced = traceRequirementParts(
    req,
    'This piece explains South Korea cosmetic surgery history with historical roots and economic factors.'
  );
  const summary = summarizeRequirementTrace(traced);

  assert.equal(summary.styleItems.length, 2);
  assert.ok(summary.styleItems.every((i) => i.status === 'style'));
  assert.equal(summary.checked, 2);
  assert.equal(summary.found, 2);
  assert.equal(summary.notFound.length, 0);

  const lines = formatAutoChecksLines({
    generated_at: 1000,
    length: { actual: 100, status: 'unparsed' },
    ids: { removed: 0, remaining: 0 },
    parts: traced,
  });
  assert.ok(lines.some((l) => l.includes('2 of 2 parts found in the text')));
  assert.ok(lines.some((l) => l.includes('not word-checked (style or format)')));
});

test('9. ENGINE_RULES_VERSION is 16', () => {
  assert.equal(ENGINE_RULES_VERSION, 16);
});

test('10. War tactics run fixes: description fallback, missing text error, exit wording, word-boundary truncation, and coverage_check export', () => {
  const parts = ['Analyze Indian Navy tactics'];
  const baseOpts = {
    allowSignOff: false,
    isFocusedPass: true,
    focusedLens: 'premises' as const,
    requirementParts: parts,
    validLedgerIds: new Set(['P-001']),
    ledgerTextById: new Map([['P-001', 'Use open-source defense institutions.']]),
  };

  // (a) Objection using "description" instead of "text" is salvaged with a warning
  const withDesc = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [
        {
          id: 'OBJ-PREM-01',
          description: 'Open-source reports lack classified submarine tactics.',
          severity: 'medium',
          evidence: 'Think tank papers stay high level.',
          fix: 'Reframe tactics section around unclassified force posture.',
        },
      ],
      proposals: [],
      position_changes: [],
    }),
    baseOpts
  );
  assert.equal(withDesc.ok, true);
  if (withDesc.ok) {
    assert.equal(withDesc.output.objections.length, 1);
    assert.equal(
      withDesc.output.objections[0].text,
      'Open-source reports lack classified submarine tactics.'
    );
    assert.ok(
      withDesc.output.warnings?.some((w) =>
        /Filled missing fields from alternate keys in 1 item\(s\)/.test(w)
      )
    );
  }

  // (b) Objection omitting "text" key while giving evidence/fix derives text from first sentence of evidence
  const missingText = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [
        {
          id: 'OBJ-001',
          severity: 'high',
          evidence: 'Dynamic is contested rather than unilateral superiority.',
          fix: 'Reframe objective as managing maritime competition.',
        },
      ],
      proposals: [],
      position_changes: [],
    }),
    baseOpts
  );
  assert.equal(missingText.ok, true);
  if (missingText.ok) {
    assert.equal(
      missingText.output.objections[0].text,
      'Dynamic is contested rather than unilateral superiority.'
    );
  }

  // (c) Explicit empty "text" on focused pass still drops with warning and surfaces drop hint in empty-turn error
  const emptyText = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [{ text: '   ', severity: 'low', evidence: '', fix: '' }],
      proposals: [],
      position_changes: [],
    }),
    baseOpts
  );
  assert.equal(emptyText.ok, false);
  if (!emptyText.ok) {
    assert.ok(emptyText.errors.some((e) => /Dropped 1 empty objection\(s\)/.test(e)));
  }

  // (d) early_exit after exhausted invalid focused pass does NOT claim "all agent turns were valid"
  const invalidRound: RoundRecord = {
    id: 'proj-plan:r7',
    project_id: 'proj-plan',
    number: 7,
    summary: '',
    outcome: null,
    status: 'complete',
    step: 'complete',
    end_reason: null,
    max_rounds: 8,
    skipped_agents: [],
    next_agent_position: 0,
    kind: 'focused',
    lens: 'premises',
    agent_outputs: [
      makeRoundAgentOutput({
        agent_id: 'agent-1',
        agent_name: 'Skeptic',
        status: 'invalid',
        validation_error: 'bad turn',
      }),
    ],
    started_at: 1000,
    completed_at: 2000,
  };
  const exitRes = evaluateExit([], [invalidRound], 7, 8, {
    minRounds: 4,
    blockOnOpenItems: true,
    requireCrossReviewSignOff: false,
    allowExhaustedCoverageGateInvalid: true,
  });
  assert.equal(exitRes.reason, 'early_exit');
  assert.equal(exitRes.explanation.includes('all agent turns were valid'), false);
  assert.match(exitRes.explanation, /focused pass ended after invalid turns/i);

  // (e) ensureCoverageGapProposals truncates cleanly at a word boundary
  const longPart =
    'Research and analyze how the Indian Navy maintains superiority in the Indian Ocean against Chinese rivalry, focusing on modern operational tactics.';
  const covAgent = makeAgent('agent-cov', 'Researcher');
  const gapRes = ensureCoverageGapProposals(
    'proj-plan',
    4,
    [],
    new Map([[covAgent.id, covAgent]]),
    [
      makeRoundAgentOutput({
        agent_id: covAgent.id,
        agent_name: covAgent.name,
        status: 'valid',
        output: {
          agreements: [],
          objections: [],
          proposals: [],
          position_changes: [],
          sign_off: null,
          coverage_check: [{ part_id: 'R1', status: 'partial', ledger_ids: ['P-001'] }],
        },
      }),
    ],
    [longPart],
    2000
  );
  assert.equal(gapRes.addedIds.length, 1);
  const gapText = gapRes.nextLedger[0].text;
  assert.match(gapText, /\.\.\.\)$/);
  assert.equal(gapText.includes('focusing on )'), false);

  // (f) Discussion plain-text export renders coverage_check line and no_findings for structured focused turns
  const covRound: RoundRecord = {
    ...invalidRound,
    id: 'proj-plan:r4',
    number: 4,
    lens: 'coverage',
    agent_outputs: [
      makeRoundAgentOutput({
        agent_id: covAgent.id,
        agent_name: 'Researcher',
        status: 'valid',
        output: {
          agreements: [],
          objections: [],
          proposals: [],
          position_changes: [],
          sign_off: null,
          coverage_check: [
            { part_id: 'R1', status: 'covered', ledger_ids: ['P-001'], evidence: 'tactics' },
            { part_id: 'R2', status: 'partial', ledger_ids: ['P-001'] },
          ],
          no_findings: false,
        },
      }),
    ],
  };
  const exported = formatDiscussionPlainText(
    'War tactics',
    [
      {
        key: 'round-4',
        label: 'Round 4',
        items: [
          {
            id: 'm1',
            project_id: 'proj-plan',
            channel: 'agent_discussion',
            author: 'agent',
            author_agent_id: covAgent.id,
            author_name: 'Researcher',
            turn_phase: 'focused',
            content: 'Coverage check: 1 of 2 parts covered, 1 partial',
            round: 4,
            model_used: 'm-1',
            tokens_in: 100,
            tokens_out: 50,
            created_at: 1000,
            attachment_ids: [],
          },
        ],
      },
    ],
    new Map(),
    '2026-12-23',
    { rounds: [covRound], ledger: [] }
  );
  assert.match(exported, /Coverage check: 1 of 2 parts covered, 1 partial/);
});

test('11. youtube-script Standard run fixes: style/format filter, coverage gap skipping, same-round create+update, and coverage plan prompt', () => {
  // (a) Short topic-bearing requirements stay checked; pure style/format/tone stay 'style'
  const r1 =
    "To explore the cultural and economic pressures driving South Korea's plastic surgery trend.";
  const r2 = 'A complete 10-minute voiceover-only script exploring the topic objectively.';
  const r3 = 'YouTube voiceover-only script';
  const r4 = "Write a 10-minute voiceover-only script about South Korea's plastic surgery trend.";
  const r5 =
    'Include coverage of historical background, societal pressure, and modern changing attitudes.';
  const r6 = 'Maintain a neutral, analytical documentary tone.';
  const r7 = 'Ensure a neutral and objective tone throughout the narrative.';

  assert.equal(isStyleOrFormatPart(r1), false);
  assert.equal(isStyleOrFormatPart(r2), false);
  assert.equal(isStyleOrFormatPart(r3), true);
  assert.equal(isStyleOrFormatPart(r4), false);
  assert.equal(isStyleOrFormatPart(r5), false);
  assert.equal(isStyleOrFormatPart(r6), true);
  assert.equal(isStyleOrFormatPart(r7), true);
  assert.equal(isStyleOrFormatPart('Voiceover-only format'), true);
  assert.equal(isStyleOrFormatPart('Maintain a neutral objective tone.'), true);

  const req = makeYoutubeReq({
    project_overview: {
      project_name: "Korea's obsession with plastic surgery",
      objective: r1,
      problem: 'Intense societal and cultural pressures.',
      intended_outcome: r2,
    },
    final_output: {
      deliverable: r3,
      structure: '10-minute runtime covering historical background.',
      format: 'plain text',
      confirmed: true,
    },
    functional_requirements: [r4, r5, r6],
    non_functional_requirements: [{ category: 'Maintainability', items: [r7] }],
  });
  const trace = traceRequirementParts(
    req,
    "South Korea's plastic surgery trend combines historical background, societal pressure, and modern changing attitudes."
  );
  const byId = new Map(trace.map((t) => [t.part_id, t]));
  assert.notEqual(byId.get('R2')?.status, 'style');
  assert.notEqual(byId.get('R4')?.status, 'style');
  assert.equal(byId.get('R3')?.status, 'style');
  assert.equal(byId.get('R5')?.status, 'style');
  assert.equal(byId.get('R6')?.status, 'style');

  // (b) ensureCoverageGapProposals skips pure style/format parts while creating substantive gaps
  const writer = makeAgent('agent-writer', 'Writer');
  const skeptic = makeAgent('agent-skeptic', 'Skeptic');
  const agentsById = new Map([
    [writer.id, writer],
    [skeptic.id, skeptic],
  ]);
  const gapRes = ensureCoverageGapProposals(
    'proj-yt-std',
    4,
    [],
    agentsById,
    [
      makeRoundAgentOutput({
        agent_id: writer.id,
        agent_name: writer.name,
        status: 'valid',
        output: {
          agreements: [],
          objections: [],
          proposals: [],
          position_changes: [],
          sign_off: null,
          coverage_check: [
            { part_id: 'R1', status: 'not_covered', ledger_ids: [], note: 'Needs plan item' },
            { part_id: 'R3', status: 'not_covered', ledger_ids: [], note: 'Format only' },
            { part_id: 'R6', status: 'not_covered', ledger_ids: [], note: 'Tone only' },
            { part_id: 'R7', status: 'not_covered', ledger_ids: [], note: 'Tone only' },
          ],
        },
      }),
    ],
    [r1, r2, r3, r4, r5, r6, r7],
    4000
  );
  assert.equal(gapRes.addedIds.length, 1);
  assert.match(
    gapRes.nextLedger[0].text,
    /^Plan coverage gaps: the accepted plan does not yet explicitly address: R1 /
  );

  // (c) Same-round create+update succeeds for newly created items, still blocks unknown IDs
  //     and still blocks accepting REQUIREMENT CHANGE proposals.
  const sameRound = applyLedgerOperations(
    'proj-yt-std',
    1,
    [],
    [
      {
        op: 'create',
        type: 'proposal',
        text: 'Structure the 10-minute script into four clear blocks targeting 1,300 to 1,500 words.',
        severity: null,
        author: writer.id,
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
      {
        op: 'create',
        type: 'proposal',
        text: 'REQUIREMENT CHANGE: Extend the runtime from 10 minutes to 15 minutes.',
        severity: null,
        author: writer.id,
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
      {
        op: 'create',
        type: 'objection',
        text: 'Needs explicit sourcing guardrails for cultural claims.',
        severity: 'medium',
        author: skeptic.id,
        target: 'P-001',
        evidence: 'Broad cultural claims risk generalization.',
        fix: 'Require documented socioeconomic examples.',
        matches: null,
      },
      {
        op: 'update',
        id: 'P-001',
        status: 'accepted',
        text: null,
        note: 'Accepted by all agents in cross-review.',
      },
      {
        op: 'update',
        id: 'P-002',
        status: 'accepted',
        text: null,
        note: 'Should be blocked without user approval.',
      },
      {
        op: 'update',
        id: 'O-001',
        status: 'withdrawn',
        text: null,
        note: 'Withdrawn by Skeptic in cross-review.',
      },
      {
        op: 'update',
        id: 'P-999',
        status: 'accepted',
        text: null,
        note: 'Bogus ID must still be rejected.',
      },
    ],
    agentsById,
    [
      makeRoundAgentOutput({
        agent_id: skeptic.id,
        agent_name: skeptic.name,
        status: 'valid',
        output: {
          agreements: [],
          objections: [],
          proposals: [],
          position_changes: [{ ref: 'O-001', change: 'withdrawn', note: 'Covered by plan.' }],
          sign_off: { verdict: 'approve', note: 'All set.' },
        },
      }),
    ],
    1000
  );
  const itemsById = new Map(sameRound.nextLedger.map((i) => [i.id, i]));
  assert.equal(itemsById.get('P-001')?.status, 'accepted');
  assert.equal(itemsById.get('P-002')?.status, 'open');
  assert.equal(itemsById.get('O-001')?.status, 'withdrawn');
  assert.equal(sameRound.rejectedOps.length, 2);
  assert.match(sameRound.rejectedOps[0], /cannot be accepted without user approval/);
  assert.match(sameRound.rejectedOps[1], /unknown ledger ID "P-999"/);

  // (d) Coverage lens prompt clarifies evaluating accepted ledger plan, not draft text
  assert.match(FOCUSED_PASS_LENS_INSTRUCTIONS.coverage, /accepted ledger items\/plan/i);
  assert.match(FOCUSED_PASS_LENS_INSTRUCTIONS.coverage, /no draft exists yet/i);
});
