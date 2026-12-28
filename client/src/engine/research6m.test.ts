import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  AgentRecord,
  ClaimsAuditResult,
  CollabRunRecord,
  FinalOutputRecord,
  RequirementRecord,
  RoundRecord,
} from '@/db/types';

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

const {
  buildAgentTurnContext,
  buildFocusedPassContext,
  buildOrchestratorUpdateContext,
  buildStallRulingContext,
} = await import('./context');
const {
  allFlaggedClaimsChecked,
  buildClaimVerificationQuery,
  buildClaimsAuditContext,
  formatClaimsAuditText,
  formatClaimsCoverageLine,
  isFactualClaimSentence,
  selectClaimsAuditSearchQueries,
} = await import('./claimsAudit');
const {
  computeFinalOutputAutoChecks,
  formatAutoChecksLines,
  isDataRequirementPart,
} = await import('./deliverableChecks');
const { ENGINE_RULES_VERSION, formatCurrentUtcDateLine } = await import('./depth');
const { buildFinalOutputPartContext } = await import('./finalOutputLogic');
const { AGENT_COLLAB_PROTOCOL, RESEARCH_AGENT_PROTOCOL } = await import('./prompts');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '../../..');

const FIXED_DATE_MS = Date.UTC(2026, 11, 27, 15, 30, 0);
const EXPECTED_DATE_LINE = "Today's date: 2026-12-27 (UTC).";

function makeAgent(id = 'agent-1', name = 'Researcher'): AgentRecord {
  return {
    id,
    project_id: 'p-6m',
    kind: 'agent',
    name,
    primary_tag: 'researcher',
    secondary_tags: [],
    model_id: 'm1',
    position: 1,
    created_at: FIXED_DATE_MS,
    updated_at: FIXED_DATE_MS,
  };
}

function makeOrchestrator(): AgentRecord {
  return {
    ...makeAgent('orch-1', 'Orchestrator'),
    kind: 'orchestrator',
    primary_tag: null,
    position: 0,
  };
}

function makeReq(overrides: Partial<RequirementRecord['content']> = {}): RequirementRecord {
  return {
    id: 'req-1',
    project_id: 'p-6m',
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: 'India Forest Study',
        objective: 'Analyze forest cover change over the last 10 years.',
        problem: 'Lack of annual loss and replacement figures.',
        intended_outcome: 'A sourced research brief.',
      },
      final_output: {
        deliverable: 'Research brief',
        structure: 'Summary and tables',
        format: 'Markdown',
        confirmed: true,
      },
      functional_requirements: ['Compile annual tree loss and replacement data for India.'],
      non_functional_requirements: [],
      constraints: [],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
      ...overrides,
    },
    created_at: FIXED_DATE_MS,
    updated_at: FIXED_DATE_MS,
    approved_at: FIXED_DATE_MS,
  };
}

function makeRound(number = 1, maxRounds = 3): RoundRecord {
  return {
    id: `r-${number}`,
    project_id: 'p-6m',
    number,
    max_rounds: maxRounds,
    status: 'complete',
    step: 'complete',
    outcome: 'early_exit',
    end_reason: 'early_exit',
    skipped_agents: [],
    next_agent_position: 0,
    agent_outputs: [],
    cross_review_outputs: [],
    summary: 'Initial round completed.',
    started_at: FIXED_DATE_MS,
    completed_at: FIXED_DATE_MS,
  };
}

function makeRunState(overrides: Partial<CollabRunRecord> = {}): CollabRunRecord {
  return {
    project_id: 'p-6m',
    status: 'ended',
    end_reason: 'early_exit',
    end_explanation: 'All items addressed.',
    current_round: 2,
    max_rounds: 3,
    min_rounds: 1,
    token_budget: 0,
    tokens_used: 1000,
    depth: 'deep',
    engine_rules_version: ENGINE_RULES_VERSION,
    research_enabled: true,
    started_at: FIXED_DATE_MS,
    updated_at: FIXED_DATE_MS,
    ...overrides,
  } as CollabRunRecord;
}

function makeOutputRecord(body: string): Pick<FinalOutputRecord, 'architecture' | 'source'> {
  return {
    architecture: body,
    source: {
      end_reason: 'early_exit',
      rounds: 2,
      models_used: {},
      ledger_counts: {
        by_type: { decision: 0, open_issue: 0, proposal: 0, objection: 0 },
        by_status: {},
        total: 0,
      },
      unresolved_ids: [],
      sanitized_ids: {},
      remaining_ids: {},
    },
  };
}

test('1. Today UTC date line appears in every call type context header and date-window rule is present', () => {
  assert.equal(formatCurrentUtcDateLine(FIXED_DATE_MS), EXPECTED_DATE_LINE);

  const agent = makeAgent();
  const orch = makeOrchestrator();
  const req = makeReq();
  const round = makeRound();
  const runState = makeRunState();

  const normalTurn = buildAgentTurnContext({
    agent,
    tagsById: new Map(),
    agentRules: '',
    approvedReq: req,
    ledger: [],
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 1,
    maxRounds: 3,
    contextWindow: 32_000,
    phase: 'agent_turn',
    now: FIXED_DATE_MS,
  });
  assert.equal(normalTurn.ok, true);
  assert.ok(normalTurn.messages[1].content.includes(EXPECTED_DATE_LINE));

  const crossReview = buildAgentTurnContext({
    agent,
    tagsById: new Map(),
    agentRules: '',
    approvedReq: req,
    ledger: [],
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 1,
    maxRounds: 3,
    contextWindow: 32_000,
    phase: 'cross_review',
    now: FIXED_DATE_MS,
  });
  assert.equal(crossReview.ok, true);
  assert.ok(crossReview.messages[1].content.includes(EXPECTED_DATE_LINE));

  const focused = buildFocusedPassContext({
    agent,
    tagsById: new Map(),
    agentRules: '',
    approvedReq: req,
    ledger: [],
    latestSummary: '',
    lens: 'claims',
    roundNumber: 2,
    maxRounds: 3,
    contextWindow: 32_000,
    now: FIXED_DATE_MS,
  });
  assert.equal(focused.ok, true);
  assert.ok(focused.messages[1].content.includes(EXPECTED_DATE_LINE));

  const orchUpdate = buildOrchestratorUpdateContext({
    orchestrator: orch,
    orchestratorPrompt: '',
    approvedReq: req,
    ledger: [],
    previousSummary: '',
    round,
    contextWindow: 32_000,
    now: FIXED_DATE_MS,
  });
  assert.equal(orchUpdate.ok, true);
  assert.ok(orchUpdate.messages[1].content.includes(EXPECTED_DATE_LINE));

  const stall = buildStallRulingContext({
    orchestrator: orch,
    orchestratorPrompt: '',
    approvedReq: req,
    ledger: [],
    stalledItems: [
      {
        id: 'O-001',
        project_id: 'p-6m',
        type: 'objection',
        status: 'open',
        text: 'Missing annual data.',
        severity: 'high',
        author_agent: agent.id,
        author_name: agent.name,
        round: 1,
        updated_round: 1,
        created_at: FIXED_DATE_MS,
      },
    ],
    stallReason: 'deadlock',
    rounds: [round],
    previousSummary: '',
    roundNumber: 2,
    maxRounds: 3,
    contextWindow: 32_000,
    now: FIXED_DATE_MS,
  });
  assert.equal(stall.ok, true);
  assert.ok(stall.messages[1].content.includes(EXPECTED_DATE_LINE));

  const finalPart = buildFinalOutputPartContext({
    part: 'architecture',
    mode: 'document',
    orchestrator: orch,
    orchestratorPrompt: '',
    projectName: 'India Forest Study',
    approvedReq: req,
    ledger: [],
    rounds: [round],
    runState,
    contextWindow: 32_000,
    now: FIXED_DATE_MS,
  });
  assert.equal(finalPart.ok, true);
  assert.ok(finalPart.messages[1].content.includes(EXPECTED_DATE_LINE));
  assert.ok(
    finalPart.messages[0].content.includes(
      'use a window ending at the most recent complete year for which data is likely to exist'
    )
  );

  const auditCtx = buildClaimsAuditContext({
    approvedReq: req,
    deliverableText: 'India lost 123,000 hectares of forest in 2023.',
    contextWindow: 32_000,
    now: FIXED_DATE_MS,
  });
  assert.equal(auditCtx.ok, true);
  assert.ok(auditCtx.messages[1].content.includes(EXPECTED_DATE_LINE));

  assert.ok(
    AGENT_COLLAB_PROTOCOL.includes(
      'When a requirement says "last N years" or similar, use a window ending at the most recent complete year for which data is likely to exist'
    )
  );
});

test('2. Research protocol push is present when research is on and fallback provider nudge exists in CollaborationPage and auto checks', () => {
  assert.ok(
    RESEARCH_AGENT_PROTOCOL.includes(
      'If a requirement asks for data, figures, statistics, rates or trends, request searches for them before you agree to the plan (prefer fetch_page for the best source).'
    )
  );
  assert.ok(
    RESEARCH_AGENT_PROTOCOL.includes(
      'Do not agree that the report will contain data you have not located; if the sources found are poor, say so as an objection.'
    )
  );

  const collabPageSrc = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/CollaborationPage.tsx'),
    'utf8'
  );
  assert.ok(collabPageSrc.includes('isFallbackSearchProvider(resolvedResearchProvider)'));
  assert.ok(
    collabPageSrc.includes(
      'fallback is configured: results will be thin for data-heavy topics. Add a Tavily, Brave or Serper key in Settings for better results.'
    )
  );

  const checksWiki = computeFinalOutputAutoChecks(
    makeOutputRecord('Short qualitative brief with no numbers.'),
    makeReq({ functional_requirements: ['Summarize policy themes.'] }),
    FIXED_DATE_MS,
    {
      researchSources: [
        {
          id: 'S-1',
          title: 'Wikipedia page',
          url: 'https://en.wikipedia.org/wiki/Forests',
          domain: 'en.wikipedia.org',
          provider: 'wikipedia',
          action: 'search_web',
        },
      ],
    }
  );
  assert.deepEqual(checksWiki.search_backend, { provider: 'wikipedia', limited: true });
  assert.ok(formatAutoChecksLines(checksWiki).includes('Search backend: wikipedia (limited)'));

  const checksDdg = computeFinalOutputAutoChecks(
    makeOutputRecord('Short qualitative brief with no numbers.'),
    makeReq({ functional_requirements: ['Summarize policy themes.'] }),
    FIXED_DATE_MS,
    {
      researchSources: [
        {
          id: 'S-1',
          title: 'Result',
          url: 'https://example.org/forest',
          domain: 'example.org',
          provider: 'duckduckgo',
          action: 'search_web',
        },
      ],
    }
  );
  assert.deepEqual(checksDdg.search_backend, { provider: 'duckduckgo', limited: true });
  assert.ok(formatAutoChecksLines(checksDdg).includes('Search backend: duckduckgo (limited)'));

  const checksTavily = computeFinalOutputAutoChecks(
    makeOutputRecord('Short qualitative brief.'),
    makeReq({ functional_requirements: ['Summarize policy themes.'] }),
    FIXED_DATE_MS,
    {
      researchSources: [
        {
          id: 'S-1',
          title: 'Official Report',
          url: 'https://fsi.nic.in/report',
          domain: 'fsi.nic.in',
          provider: 'tavily',
          action: 'search_web',
        },
      ],
    }
  );
  assert.equal(checksTavily.search_backend, undefined);
});

test('3. isDataRequirementPart detects quantitative parts and auto checks warn when figure count < 3', () => {
  assert.equal(isDataRequirementPart('Compile annual tree loss data'), true);
  assert.equal(isDataRequirementPart('Include key statistics and rates'), true);
  assert.equal(isDataRequirementPart('Quantify year-by-year trends'), true);
  assert.equal(isDataRequirementPart('Write in a calm, accessible tone'), false);

  const qualitativeChecks = computeFinalOutputAutoChecks(
    makeOutputRecord('Forest cover across the region fluctuated over time due to urban expansion and replanting initiatives.'),
    makeReq(),
    FIXED_DATE_MS,
    {
      researchEnabled: true,
      researchSources: [
        {
          id: 'S-1',
          title: 'Search snippet',
          url: 'https://en.wikipedia.org/wiki/India',
          domain: 'en.wikipedia.org',
          provider: 'wikipedia',
          action: 'search_web',
        },
      ],
    }
  );
  assert.ok(qualitativeChecks.data_requirement_warnings?.length);
  const lines = formatAutoChecksLines(qualitativeChecks);
  assert.ok(
    lines.some(
      (l) =>
        l.includes('Data requirement may be unmet:') &&
        l.includes('only 0 figure(s) in the text') &&
        l.includes('(no pages were fetched)')
    )
  );

  const withFetchChecks = computeFinalOutputAutoChecks(
    makeOutputRecord('Forest cover changed slightly with no table.'),
    makeReq(),
    FIXED_DATE_MS,
    {
      researchEnabled: true,
      researchSources: [
        {
          id: 'S-1',
          title: 'Fetched report',
          url: 'https://fsi.nic.in/report',
          domain: 'fsi.nic.in',
          provider: 'tavily',
          action: 'fetch_page',
        },
      ],
    }
  );
  const withFetchLines = formatAutoChecksLines(withFetchChecks);
  assert.ok(withFetchLines.some((l) => l.includes('Data requirement may be unmet:')));
  assert.ok(!withFetchLines.some((l) => l.includes('(no pages were fetched)')));

  const sufficientFigures = computeFinalOutputAutoChecks(
    makeOutputRecord(
      'In 2021 India lost 123,000 hectares (1.2%). In 2022 replacement reached 85,000 hectares, and by 2023 net loss was 42,000 hectares.'
    ),
    makeReq(),
    FIXED_DATE_MS,
    { researchEnabled: true }
  );
  assert.equal(sufficientFigures.data_requirement_warnings, undefined);
});

test('4. Claims audit query builder skips headings, all-caps lines, and short verbless lines, drops boilerplate, and caps at 10 tokens', () => {
  assert.equal(isFactualClaimSentence('# Nationwide Overview Forest Cover 2013-2023'), false);
  assert.equal(isFactualClaimSentence('ANNUAL SUMMARY 2023'), false);
  assert.equal(isFactualClaimSentence('2013–2023 Brief'), false);
  assert.equal(
    isFactualClaimSentence('India lost approximately 120,000 hectares of tree cover in 2023.'),
    true
  );

  const doc = [
    '# Nationwide Overview Forest Cover Dynamics India Ten-Year Research Brief 2013 2023',
    'EXECUTIVE SUMMARY 2013 2023',
    'India 2013-2023',
    'According to Global Forest Watch, India lost 122,000 hectares of tree cover in 2023.',
    'Compensatory afforestation planted 2.1 million seedlings across Madhya Pradesh and Odisha between 2019 and 2022.',
    'Total canopy density increased by 4.5% in Kerala during 2024.',
    'Net carbon sequestration reached 310 million tonnes across all surveyed states in 2025.',
  ].join('\n\n');

  const selected = selectClaimsAuditSearchQueries(doc, 3);
  assert.equal(selected.queries.length, 3);
  assert.ok(selected.totalFlagged >= 4);
  for (const q of selected.queries) {
    assert.ok(!q.toLowerCase().includes('nationwide'));
    assert.ok(!q.toLowerCase().includes('overview'));
    assert.ok(!q.toLowerCase().includes('dynamics'));
    assert.ok(q.split(/\s+/).filter(Boolean).length <= 10);
  }
  assert.ok(selected.queries.some((q) => q.includes('2023') && q.includes('122000')));

  const longClaimQuery = buildClaimVerificationQuery(
    'In 2023 the Ministry of Environment Forest and Climate Change recorded 122000 hectares lost across Maharashtra Karnataka Kerala Tamil Nadu Odisha Assam.'
  );
  assert.ok(longClaimQuery.split(/\s+/).filter(Boolean).length <= 10);
  assert.ok(longClaimQuery.includes('2023'));
  assert.ok(longClaimQuery.includes('122000'));
});

test('5. Claims audit coverage line shows N of M and hides No remaining unverified wording when coverage is partial', () => {
  const partialAudit: ClaimsAuditResult = {
    status: 'complete',
    source: 'model',
    generated_at: FIXED_DATE_MS,
    research_used: true,
    searches_used: 3,
    provider: 'wikipedia',
    queries: ['India 122000 hectares 2023', 'Kerala 4.5% 2024', 'Odisha 2019 2022'],
    checked_claims_count: 3,
    flagged_claims_count: 8,
    items: [],
    verified_claims: [
      {
        id: 'V-1',
        quote: 'India lost 122,000 hectares of tree cover in 2023.',
        explanation: 'Supported by source.',
        source_title: 'Forest Report',
        source_url: 'https://example.org/forest',
      },
    ],
    summary: 'Partial web verification completed.',
  };

  assert.equal(
    formatClaimsCoverageLine(partialAudit),
    'Web check covered 3 of 8 flagged claims; the rest are not checked.'
  );
  assert.equal(allFlaggedClaimsChecked(partialAudit), false);

  const partialText = formatClaimsAuditText(partialAudit, 1);
  assert.ok(partialText.includes('Web check covered 3 of 8 flagged claims; the rest are not checked.'));
  assert.ok(!partialText.includes('No remaining unverified or contradicted claims flagged.'));

  const fullAudit: ClaimsAuditResult = {
    ...partialAudit,
    checked_claims_count: 3,
    flagged_claims_count: 3,
  };
  assert.equal(allFlaggedClaimsChecked(fullAudit), true);
  const fullText = formatClaimsAuditText(fullAudit, 1);
  assert.ok(fullText.includes('Web check covered 3 of 3 flagged claims; the rest are not checked.'));
  assert.ok(fullText.includes('No remaining unverified or contradicted claims flagged.'));

  const zeroFlagged: ClaimsAuditResult = {
    status: 'complete',
    source: 'model',
    generated_at: FIXED_DATE_MS,
    items: [],
    summary: 'No claims found.',
  };
  assert.equal(formatClaimsCoverageLine(zeroFlagged), null);
  const zeroText = formatClaimsAuditText(zeroFlagged, 1);
  assert.ok(zeroText.includes('No concerns flagged. This is not verification.'));
});

test('6. ENGINE_RULES_VERSION is 18', () => {
  assert.equal(ENGINE_RULES_VERSION, 18);
});
