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
  CollabRunRecord,
  FinalOutputRecord,
  FinalOutputResearchSourceItem,
  FinalOutputSource,
  ModelRecord,
  ProjectRecord,
  RequirementRecord,
  ResearchSourceRecord,
  RoundRecord,
} from '@/db/types';
import type { DiscussionMessageGroup } from '@/engine/runStore';

const { collabRunSettingKey, db } = await import('@/db');
const { INTERVIEW_TOPICS } = await import('@/orchestrator/requirementsLogic');
const { formatDiscussionPlainText } = await import('@/utils/textExportFormatters');
const { formatClaimsWebChecksLine, formatClaimsAuditText, runClaimsAudit } = await import('./claimsAudit');
const {
  computeFinalOutputAutoChecks,
  formatAutoChecksLines,
  formatSourceAttributionsLine,
  isAttributionExemptBySources,
} = await import('./deliverableChecks');
const { ENGINE_RULES_VERSION, formatInt } = await import('./depth');
const {
  buildFinalOutputSource,
  buildStructuredExportJson,
  formatFullResultMarkdown,
} = await import('./finalOutputLogic');
const {
  classifyResearchErrorKind,
  executeResearchRequest,
  setResearchRequestExecutorForTests,
} = await import('./research');
const { buildRunFixture, validateRunFixture } = await import('./runFixture');
const { startCollaborationRun } = await import('./runner');
const { replayFixture } = await import('./testing/replayHarness');
const { parseAndValidateAgentTurn } = await import('./validation');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');

function makeProject(id: string): ProjectRecord {
  const now = 1_700_000_000_000;
  return {
    id,
    name: `Project ${id}`,
    created_at: now,
    updated_at: now,
  };
}

function makeModel(id = 'm1', displayName = 'Model 1'): ModelRecord {
  const now = 1_700_000_000_000;
  return {
    id,
    display_name: displayName,
    provider_type: 'openai_compatible',
    model_id: 'gpt-test',
    base_url: 'http://127.0.0.1:9/v1',
    key_last4: '',
    has_key: false,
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
}

function makeAgents(projectId: string): AgentRecord[] {
  const now = 1_700_000_000_000;
  return [
    {
      id: `${projectId}-orch`,
      project_id: projectId,
      name: 'Orchestrator',
      kind: 'orchestrator',
      primary_tag: null,
      secondary_tags: [],
      model_id: 'm1',
      fallback_model_ids: [],
      position: 0,
      research_permission: 'deny',
      created_at: now,
      updated_at: now,
    },
    {
      id: `${projectId}-a1`,
      project_id: projectId,
      name: 'Researcher',
      kind: 'agent',
      primary_tag: 'researcher',
      secondary_tags: [],
      model_id: 'm1',
      fallback_model_ids: [],
      position: 1,
      research_permission: 'allow',
      created_at: now,
      updated_at: now,
    },
    {
      id: `${projectId}-a2`,
      project_id: projectId,
      name: 'Critic',
      kind: 'agent',
      primary_tag: 'critic',
      secondary_tags: [],
      model_id: 'm1',
      fallback_model_ids: [],
      position: 2,
      research_permission: 'allow',
      created_at: now,
      updated_at: now,
    },
  ];
}

function makeRequirements(projectId: string): RequirementRecord {
  const now = 1_700_000_000_000;
  return {
    id: `${projectId}-req-1`,
    project_id: projectId,
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: 'Cloud DB Comparison',
        objective: 'Evaluate cloud database pricing.',
        problem: 'Need accurate plan comparison.',
        intended_outcome: 'Pricing comparison memo.',
      },
      functional_requirements: ['Compare tiers'],
      non_functional_requirements: [],
      constraints: ['Keep it concise'],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
    created_at: now,
    updated_at: now,
    approved_at: now,
  };
}

function makeBaseSource(overrides: Partial<FinalOutputSource> = {}): FinalOutputSource {
  return {
    end_reason: 'early_exit',
    rounds: 1,
    ledger_counts: {
      by_type: { decision: 0, objection: 0, open_issue: 0, proposal: 0 },
      by_status: {},
      total: 0,
    },
    models_used: {},
    unresolved_ids: [],
    ...overrides,
  };
}

function makeRunState(projectId: string, overrides: Partial<CollabRunRecord> = {}): CollabRunRecord {
  const now = 1_700_000_000_000;
  return {
    project_id: projectId,
    status: 'ended',
    depth: 'quick',
    min_rounds: 1,
    max_rounds: 2,
    token_budget: 0,
    current_round: 1,
    current_agent_id: null,
    current_agent_name: null,
    end_reason: 'early_exit',
    end_explanation: 'Done.',
    deadlocked_objection_ids: [],
    skipped_agents: [],
    tokens_in: 100,
    tokens_out: 50,
    tokens_thinking: 0,
    test_mode: false,
    test_scenario: null,
    approved_requirements_id: `${projectId}-req-1`,
    approved_requirements_version: 1,
    paused_error: null,
    pause_requested: false,
    started_at: now,
    updated_at: now,
    ended_at: now + 1000,
    engine_rules_version: ENGINE_RULES_VERSION,
    research_enabled: true,
    research_max_per_run: 6,
    research_max_per_round: 3,
    research_role_mode: 'all',
    research_searches_used: 0,
    research_sources: [],
    ...overrides,
  };
}

function makeSampleSource(overrides: Partial<ResearchSourceRecord> = {}): ResearchSourceRecord {
  return {
    id: 'S-1',
    action: 'search_web',
    query: 'acme pricing 2026',
    url: 'https://www.acme.example.com/pricing',
    title: 'Acme Cloud Pricing Guide 2026',
    snippet: 'Pro plan costs $20 per month.',
    domain: 'acme.example.com',
    provider: 'tavily',
    requested_by_agent_id: 'a1',
    requested_by_name: 'Researcher',
    round: 1,
    retrieved_at: 1_700_000_000_000,
    ...overrides,
  };
}

async function seedProjectDb(projectId: string, overrides: Partial<CollabRunRecord> = {}) {
  await db.projects.put(makeProject(projectId));
  await db.models.put(makeModel('m1', 'Test Model'));
  const agents = makeAgents(projectId);
  for (const agent of agents) {
    await db.agents.put(agent);
  }
  const req = makeRequirements(projectId);
  await db.requirements.put(req);
  await db.settings.put({
    key: collabRunSettingKey(projectId),
    value: JSON.stringify(makeRunState(projectId, overrides)),
    updated_at: 1_700_000_000_000,
  });
  return { agents, req };
}

function makeOpenAiResponse(content: string, promptTokens = 80, completionTokens = 40): Response {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-6l',
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

test('1. Seed orchestrator.md and INTERVIEW_TOPICS sources align with optional web research', () => {
  const orchPath = path.join(ROOT, 'client/seed/config/orchestrator.md');
  const orchText = fs.readFileSync(orchPath, 'utf8');
  assert.doesNotMatch(orchText, /team cannot browse/i);
  assert.match(orchText, /turn(?:s)? research on for the run/i);
  assert.match(orchText, /web search/i);
  assert.match(orchText, /general knowledge/i);

  const sourcesTopic = INTERVIEW_TOPICS.find((t) => t.id === 'sources');
  assert.ok(sourcesTopic, 'sources topic should exist');
  assert.match(sourcesTopic.question, /web research/i);
  assert.match(sourcesTopic.question, /general knowledge only/i);
  for (const kw of ['web', 'search', 'browse', 'online', 'research', 'internet']) {
    assert.ok(
      sourcesTopic.pattern.test(kw),
      `INTERVIEW_TOPICS sources pattern should match "${kw}"`
    );
  }
});

test('2. Attribution check exempts [S-n], domain/URL, and >=0.5 title overlap, and updates wording', () => {
  const sources = [
    makeSampleSource({
      id: 'S-12',
      title: 'Acme Cloud Pricing Guide',
      url: 'https://www.acme.example.com/pricing',
      domain: 'acme.example.com',
    }),
  ];

  assert.equal(
    isAttributionExemptBySources('According to internal benchmarks [S-12], latency drops 20%.', sources),
    true
  );
  assert.equal(
    isAttributionExemptBySources('Per acme.example.com, the tier is $20/mo.', sources),
    true
  );
  assert.equal(
    isAttributionExemptBySources('See https://www.acme.example.com/pricing for details.', sources),
    true
  );
  assert.equal(
    isAttributionExemptBySources('According to the Acme pricing report, tiers are simple.', sources),
    true
  );
  assert.equal(
    isAttributionExemptBySources('According to Gartner, adoption reached 40%.', sources),
    false
  );

  const makeRecord = (body: string): FinalOutputRecord => ({
    id: 'fo-attr-1',
    project_id: 'p-attr',
    version: 1,
    mode: 'document',
    status: 'complete',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'complete',
    },
    architecture: body,
    unresolved_tradeoffs: '',
    development_prompt: '',
    source: makeBaseSource(),
    created_at: 1,
    edited_at: null,
  });

  const body =
    'According to internal notes [S-12], latency improved.\n' +
    'According to Gartner, 75% of firms migrated.\n';

  // Without sources: keeps old wording
  const noSourcesChecks = computeFinalOutputAutoChecks(makeRecord(body), null, 1_700_000_000_000, {
    researchSources: [],
    verifiedClaims: [],
  });
  assert.ok(!noSourcesChecks.source_attributions_sources_present);
  const oldLine = formatSourceAttributionsLine(noSourcesChecks);
  assert.ok(oldLine && /verify you supplied them/i.test(oldLine));

  // With sources: exempts [S-12] and flags only Gartner
  const withSourcesChecks = computeFinalOutputAutoChecks(makeRecord(body), null, 1_700_000_000_000, {
    researchSources: sources,
    verifiedClaims: [],
  });
  assert.equal(withSourcesChecks.source_attributions_sources_present, true);
  assert.equal(withSourcesChecks.source_attributions_total, 2);
  assert.equal(withSourcesChecks.source_attributions_exempt, 1);
  assert.equal(withSourcesChecks.source_attributions, 1);
  const newLine = formatSourceAttributionsLine(withSourcesChecks);
  assert.ok(
    newLine && /1 statement\(s\) credit sources not found in this run's retrieved sources/i.test(newLine)
  );
  assert.ok(formatAutoChecksLines(withSourcesChecks).some((l) => l.includes(newLine)));

  // All exempt with sources
  const allExemptChecks = computeFinalOutputAutoChecks(
    makeRecord('According to the Acme Cloud Pricing Guide [S-12], cost is $20.\n'),
    null,
    1_700_000_000_000,
    { researchSources: sources }
  );
  assert.equal(allExemptChecks.source_attributions, 0);
  const allExemptLine = formatSourceAttributionsLine(allExemptChecks);
  assert.ok(allExemptLine && /all 1 credit sources retrieved in this run/i.test(allExemptLine));
});

test('3. Final Output & Discussion exports include sources only when present', () => {
  const run = makeRunState('p-exp');
  const srcItems: FinalOutputResearchSourceItem[] = [
    {
      id: 'S-1',
      title: 'Acme Pricing',
      url: 'https://acme.example.com/pricing',
      domain: 'acme.example.com',
      provider: 'tavily',
      retrieved_at: 1_700_000_000_000,
    },
  ];

  const sourceWith = buildFinalOutputSource(run, [], {}, [], {}, {}, undefined, {
    research_sources: srcItems,
  });
  assert.deepEqual(sourceWith.research_sources, srcItems);

  const sourceWithout = buildFinalOutputSource(run, [], {}, [], {}, {}, undefined, {
    research_sources: [],
  });
  assert.equal(sourceWithout.research_sources, undefined);

  const baseRecord: FinalOutputRecord = {
    id: 'fo-exp',
    project_id: 'p-exp',
    version: 1,
    mode: 'document',
    status: 'complete',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'complete',
    },
    architecture: 'Deliverable body.',
    unresolved_tradeoffs: '',
    development_prompt: '',
    source: sourceWithout,
    created_at: 1,
    edited_at: null,
  };

  // Without sources: unchanged (no Sources used / sources_used)
  const mdWithout = formatFullResultMarkdown('MyProject', baseRecord);
  assert.equal(mdWithout.includes('## Sources used'), false);
  const jsonWithout = JSON.parse(buildStructuredExportJson('MyProject', baseRecord, [], [], []));
  assert.equal('sources_used' in jsonWithout, false);

  // With sources: included in both Markdown and JSON
  const withSourcesRecord: FinalOutputRecord = { ...baseRecord, source: sourceWith };
  const mdWith = formatFullResultMarkdown('MyProject', withSourcesRecord);
  assert.match(mdWith, /## Sources used/);
  assert.match(mdWith, /\[S-1\] Acme Pricing \(https:\/\/acme\.example\.com\/pricing\)/);
  const jsonWith = JSON.parse(buildStructuredExportJson('MyProject', withSourcesRecord, [], [], []));
  assert.deepEqual(jsonWith.sources_used, [
    { id: 'S-1', title: 'Acme Pricing', url: 'https://acme.example.com/pricing' },
  ]);

  // Discussion plain text export
  const groups: DiscussionMessageGroup[] = [
    {
      key: 'round-1',
      label: 'Round 1',
      items: [
        {
          id: 'msg-1',
          project_id: 'p-exp',
          channel: 'agent_discussion',
          round: 1,
          author: 'agent',
          author_agent_id: 'a1',
          author_name: 'Researcher',
          content: 'Checked pricing.',
          turn_phase: 'initial',
          tokens_in: 10,
          tokens_out: 10,
          model_used: 'm1',
          attachment_ids: [],
          created_at: 1,
        },
      ],
    },
  ];
  const txtWithout = formatDiscussionPlainText('MyProject', groups, new Map(), new Date(1), {
    researchSources: [],
  });
  assert.equal(txtWithout.includes('SOURCES RETRIEVED'), false);

  const txtWith = formatDiscussionPlainText('MyProject', groups, new Map(), new Date(1), {
    researchSources: [makeSampleSource()],
  });
  assert.match(txtWith, /SOURCES RETRIEVED/);
  assert.match(txtWith, /S-1/);
  assert.match(txtWith, /acme\.example\.com\/pricing/);
  assert.match(txtWith, /acme pricing 2026/);
});

test('4. Run fixture includes research block when present, replay answers offline, and old fixtures remain valid', async (t) => {
  t.after(() => setResearchRequestExecutorForTests(null));

  const projectId = 'p-fx-6l';
  const req = makeRequirements(projectId);
  const agents = makeAgents(projectId);
  const sampleSrc = makeSampleSource({
    requested_by_agent_id: agents[1].id,
    requested_by_name: agents[1].name,
  });
  const round: RoundRecord = {
    id: `${projectId}:r1`,
    project_id: projectId,
    number: 1,
    summary: 'Done',
    outcome: 'early_exit',
    status: 'complete',
    step: 'complete',
    end_reason: 'early_exit',
    max_rounds: 2,
    next_agent_position: 0,
    skipped_agents: [],
    agent_outputs: [
      {
        agent_id: agents[1].id,
        agent_name: agents[1].name,
        primary_tag: 'researcher',
        position: 1,
        model_used: 'm1',
        status: 'valid',
        raw_response: JSON.stringify({
          agreements: [],
          objections: [],
          proposals: [{ text: 'Use Pro plan.', rationale: 'Pricing page', revises: null }],
          position_changes: [],
          research_requests: [{ action: 'search_web', query: 'acme pricing 2026', reason: 'Verify cost' }],
        }),
        output: {
          agreements: [],
          objections: [],
          proposals: [{ text: 'Use Pro plan.', rationale: 'Pricing page', revises: null }],
          position_changes: [],
        },
        validation_error: null,
        tokens_in: 100,
        tokens_out: 50,
        latency_ms: 10,
        created_at: 1000,
      },
    ],
    research_sources: [sampleSrc],
    started_at: 1000,
    completed_at: 2000,
  };
  const runState = makeRunState(projectId, {
    research_enabled: true,
    research_sources: [sampleSrc],
    research_searches_used: 1,
  });

  const fixture = buildRunFixture({
    projectName: 'FX 6L',
    runState,
    requirements: req,
    agents,
    rounds: [round],
    models: [makeModel('m1', 'Model 1')],
  });
  assert.ok(fixture.research, 'fixture should include research block when research was enabled');
  assert.equal(fixture.research.config.enabled, true);
  assert.ok(fixture.research.hops.length >= 1);
  assert.equal(validateRunFixture(fixture).ok, true);

  // Old fixture without research block still validates
  const legacyFixture = { ...fixture };
  delete (legacyFixture as { research?: unknown }).research;
  assert.equal(validateRunFixture(legacyFixture).ok, true);

  // Replay answers recorded hop offline and never hits /api/research
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/research')) {
      networkCalls += 1;
      throw new Error('Should never hit /api/research during replay');
    }
    return makeOpenAiResponse(
      JSON.stringify({
        agreements: [],
        objections: [],
        proposals: [{ text: 'Use Pro plan.', rationale: 'Verified [S-1]', revises: null }],
        position_changes: [],
      })
    );
  };

  try {
    const replayRes = await replayFixture(
      {
        ...fixture,
        calls: [
          {
            round: 1,
            step: 'agent_turns',
            agent_id: agents[1].id,
            agent_name: agents[1].name,
            model_slot: 'model_1',
            raw_response: JSON.stringify({
              agreements: [],
              objections: [],
              proposals: [{ text: 'Use Pro plan.', rationale: 'Initial', revises: null }],
              position_changes: [],
              research_requests: [
                { action: 'search_web', query: 'acme pricing 2026', reason: 'Verify cost' },
              ],
            }),
          },
          {
            round: 1,
            step: 'agent_turns',
            agent_id: agents[1].id,
            agent_name: agents[1].name,
            model_slot: 'model_1',
            raw_response: JSON.stringify({
              agreements: [],
              objections: [],
              proposals: [{ text: 'Use Pro plan ($20/mo).', rationale: '[S-1]', revises: null }],
              position_changes: [],
            }),
          },
          {
            round: 1,
            step: 'agent_turns',
            agent_id: agents[2].id,
            agent_name: agents[2].name,
            model_slot: 'model_1',
            raw_response: JSON.stringify({
              agreements: [{ ref: 'P-1', note: 'Looks good.' }],
              objections: [],
              proposals: [],
              position_changes: [],
            }),
          },
          {
            round: 1,
            step: 'orchestrator_update',
            agent_id: agents[0].id,
            agent_name: agents[0].name,
            model_slot: 'model_1',
            raw_response: JSON.stringify({
              round_summary: 'Agreed on Pro plan.',
              ledger_operations: [],
              outcome: 'early_exit',
            }),
          },
        ],
      },
      { projectId: 'p-fx-6l-replay', maxRoundsOverride: 1, minRoundsOverride: 1 }
    );
    assert.equal(networkCalls, 0);
    assert.ok((replayRes.runState.research_sources ?? []).length >= 1);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Unrecorded request during replay returns { ok: false, error: 'not recorded' }
  const replayEmptyRes = await replayFixture(
    {
      ...fixture,
      research: {
        config: {
          enabled: true,
          max_per_run: 6,
          max_per_round: 3,
          role_mode: 'all',
        },
        hops: [],
      },
      calls: [
        {
          round: 1,
          step: 'agent_turns',
          agent_id: agents[1].id,
          agent_name: agents[1].name,
          model_slot: 'model_1',
          raw_response: JSON.stringify({
            agreements: [],
            objections: [],
            proposals: [{ text: 'Fallback plan.', rationale: 'No search result', revises: null }],
            position_changes: [],
            research_requests: [
              { action: 'search_web', query: 'unrecorded query', reason: 'Not in fixture' },
            ],
          }),
        },
        {
          round: 1,
          step: 'agent_turns',
          agent_id: agents[2].id,
          agent_name: agents[2].name,
          model_slot: 'model_1',
          raw_response: JSON.stringify({
            agreements: [{ ref: 'P-1', note: 'OK.' }],
            objections: [],
            proposals: [],
            position_changes: [],
          }),
        },
        {
          round: 1,
          step: 'orchestrator_update',
          agent_id: agents[0].id,
          agent_name: agents[0].name,
          model_slot: 'model_1',
          raw_response: JSON.stringify({
            round_summary: 'Done without unrecorded source.',
            ledger_operations: [],
            outcome: 'early_exit',
          }),
        },
      ],
    },
    { projectId: 'p-fx-6l-unrec', maxRoundsOverride: 1, minRoundsOverride: 1 }
  );
  assert.equal((replayEmptyRes.runState.research_sources ?? []).length, 0);

  setResearchRequestExecutorForTests(async () => ({
    ok: false,
    provider: 'replay',
    sources: [],
    error: 'not recorded',
  }));
  const directRes = await executeResearchRequest(
    { action: 'search_web', query: 'unrecorded query', reason: 'test' },
    { agentId: 'a1', agentName: 'Researcher', roundNumber: 1, step: 'agent_turns' }
  );
  assert.equal(directRes.ok, false);
  assert.equal(directRes.error, 'not recorded');
});

test('5. validation.ts caps research_requests at MAX_RESEARCH_REQUESTS_PER_TURN (2)', () => {
  const raw = JSON.stringify({
    agreements: [],
    objections: [],
    proposals: [{ text: 'Check pricing tiers.', rationale: 'Need live prices', revises: null }],
    position_changes: [],
    research_requests: [
      { action: 'search_web', query: 'query one', reason: 'first' },
      { action: 'search_web', query: 'query two', reason: 'second' },
      { action: 'search_web', query: 'query three', reason: 'third' },
    ],
  });
  const parsed = parseAndValidateAgentTurn(raw, {
    allowResearchRequests: true,
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.output?.research_requests?.length, 2);
});

test('6. Claims audit records searches_used/provider, formats web checks line, and stops after 1 breaker error', async (t) => {
  t.after(() => setResearchRequestExecutorForTests(null));

  const tabSrc = fs.readFileSync(
    path.join(ROOT, 'client/src/pages/collaboration/FinalOutputTab.tsx'),
    'utf8'
  );
  assert.match(tabSrc, /formatClaimsWebSearchNotice/);
  assert.match(tabSrc, /formatClaimsWebChecksLine/);
  assert.match(tabSrc, /Verify with web search/);

  assert.equal(
    formatClaimsWebChecksLine({ searches_used: 2, provider: 'tavily' }),
    'Web checks: 2 searches via tavily'
  );
  assert.equal(
    formatClaimsWebChecksLine({ searches_used: 1, provider: 'brave' }),
    'Web checks: 1 search via brave'
  );
  assert.equal(formatClaimsWebChecksLine({ searches_used: 0, provider: 'tavily' }), null);

  const projectId = 'p-audit-6l';
  await seedProjectDb(projectId);
  const fo: FinalOutputRecord = {
    id: 'fo-audit-6l',
    project_id: projectId,
    version: 1,
    mode: 'document',
    status: 'complete',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'complete',
    },
    architecture:
      'According to Acme, 90% of teams migrate within 12 months. ' +
      'Average savings reach 45% in year one. ' +
      'In 2025, uptime hit 99.99% across all regions.',
    unresolved_tradeoffs: '',
    development_prompt: '',
    source: makeBaseSource(),
    created_at: 1,
    edited_at: null,
  };
  await db.final_outputs.put(fo);

  let searchCalls = 0;
  setResearchRequestExecutorForTests(async () => {
    searchCalls += 1;
    return {
      ok: false,
      provider: 'tavily',
      sources: [],
      error: '429 rate limit exceeded',
      errorKind: 'rate_limit',
    };
  });

  const auditRes = await runClaimsAudit(
    projectId,
    fo.id,
    {},
    {
      callAgentModelDeps: {
        invokeModel: async () => ({
          text: JSON.stringify({
            summary: 'Checked claims.',
            items: [],
          }),
          usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 },
          error: null,
          modelId: 'm1',
          modelDisplayName: 'Test Model',
          latencyMs: 5,
        }),
      },
    },
    { useWebResearch: true }
  );
  assert.equal(searchCalls, 1, 'claims audit must stop after 1 auth/quota/rate-limit error');
  assert.equal(auditRes.searches_used, 1);
  assert.equal(auditRes.provider, 'tavily');
  const exported = formatClaimsAuditText(auditRes, 1);
  assert.match(exported, /Web checks: 1 search via tavily/);
});

test('7 & 8. Circuit breaker disables research after 2 errors (not 1), and failed hop skips follow-up on non-research-only turn', async (t) => {
  t.after(() => setResearchRequestExecutorForTests(null));

  const pBreaker = 'p-breaker-6l';
  await seedProjectDb(pBreaker, {
    status: 'idle',
    current_round: 0,
    max_rounds: 1,
    min_rounds: 1,
    research_enabled: true,
    research_max_per_run: 6,
    research_max_per_round: 3,
    research_role_mode: 'all',
    research_sources: [],
    research_searches_used: 0,
    research_disabled_reason: null,
  });

  const originalFetch = globalThis.fetch;
  let researchCalls = 0;
  let r1ResearcherCalls = 0;
  let r1CriticCalls = 0;
  let totalCalls = 0;
  setResearchRequestExecutorForTests(async () => {
    researchCalls += 1;
    return {
      ok: false,
      provider: 'tavily',
      sources: [],
      error: '402 quota exhausted',
      errorKind: 'quota',
    };
  });

  globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    totalCalls += 1;
    const parsed = JSON.parse(String(init?.body ?? '{}'));
    const sys = String(parsed?.messages?.[0]?.content ?? '');
    const usr = String(parsed?.messages?.[1]?.content ?? '');

    if (sys.includes('the Orchestrator')) {
      return makeOpenAiResponse(
        JSON.stringify({
          rolling_summary: 'Converged on Pro tier.',
          ledger_operations: [],
        })
      );
    }
    if (usr.includes('Round 1 of') && sys.includes('You are Researcher')) {
      r1ResearcherCalls += 1;
      return makeOpenAiResponse(
        JSON.stringify({
          agreements: [],
          objections: [],
          proposals: [{ text: 'Keep Pro tier.', rationale: 'Baseline analysis', revises: null }],
          position_changes: [],
          research_requests: [
            { action: 'search_web', query: 'first quota query', reason: 'check 1' },
            { action: 'search_web', query: 'second quota query', reason: 'check 2' },
          ],
        })
      );
    }
    if (usr.includes('Round 1 of') && sys.includes('You are Critic')) {
      r1CriticCalls += 1;
      return makeOpenAiResponse(
        JSON.stringify({
          agreements: [],
          objections: [],
          proposals: [{ text: 'Confirm Pro tier SLA.', rationale: 'Need check', revises: null }],
          position_changes: [],
          research_requests: [
            { action: 'search_web', query: 'should be skipped after breaker', reason: 'check 3' },
          ],
        })
      );
    }
    return makeOpenAiResponse(
      JSON.stringify({
        agreements: [],
        objections: [],
        proposals: [{ text: 'Finalize comparison memo.', rationale: 'No sources available', revises: null }],
        position_changes: [],
      })
    );
  };

  try {
    const endState = await startCollaborationRun(pBreaker, {
      depth: 'quick',
      minRounds: 1,
      maxRounds: 2,
      researchEnabled: true,
      researchMaxPerRun: 6,
      researchMaxPerRound: 3,
      researchRoleMode: 'all',
    });
    assert.equal(researchCalls, 2, 'should execute 2 failing requests then stop');
    assert.equal(
      r1ResearcherCalls,
      1,
      `should NOT make a follow-up call after fully failed non-research-only turn (totalCalls=${totalCalls})`
    );
    assert.equal(r1CriticCalls, 1, 'Critic should run once with breaker already tripped');
    assert.ok(endState.research_disabled_reason, 'research_disabled_reason should be set after 2 quota errors');
    assert.match(endState.end_explanation ?? '', /web research was disabled/i);
    assert.ok(
      (endState.ticker_events ?? []).some(
        (e) => e.state === 'problem' && /disabled/i.test(e.label)
      ),
      'ticker should record a problem event when breaker disables research'
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Case B: 1 auth error does NOT disable research, and research-request-only turn DOES make a follow-up call
  const pSingleErr = 'p-single-err-6l';
  await seedProjectDb(pSingleErr, {
    status: 'idle',
    current_round: 0,
    max_rounds: 2,
    min_rounds: 1,
    research_enabled: true,
    research_max_per_run: 6,
    research_max_per_round: 3,
    research_role_mode: 'all',
    research_sources: [],
    research_searches_used: 0,
    research_disabled_reason: null,
  });

  let bR1ResearcherCalls = 0;
  let followUpSawNoSourcesNotice = false;
  setResearchRequestExecutorForTests(async () => ({
    ok: false,
    provider: 'tavily',
    sources: [],
    error: '401 unauthorized key',
    errorKind: 'auth',
  }));

  globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    const parsed = JSON.parse(bodyText || '{}');
    const sys = String(parsed?.messages?.[0]?.content ?? '');
    const usr = String(parsed?.messages?.[1]?.content ?? '');

    if (sys.includes('the Orchestrator')) {
      return makeOpenAiResponse(
        JSON.stringify({
          rolling_summary: 'Completed with caveat.',
          ledger_operations: [],
        })
      );
    }
    if (usr.includes('Round 1 of') && sys.includes('You are Researcher')) {
      bR1ResearcherCalls += 1;
      if (bR1ResearcherCalls === 1) {
        return makeOpenAiResponse(
          JSON.stringify({
            agreements: [],
            objections: [],
            proposals: [],
            position_changes: [],
            research_requests: [
              { action: 'search_web', query: 'single auth error query', reason: 'check once' },
            ],
          })
        );
      }
      if (bR1ResearcherCalls === 2) {
        followUpSawNoSourcesNotice = /no sources were retrieved/i.test(bodyText);
      }
      return makeOpenAiResponse(
        JSON.stringify({
          agreements: [],
          objections: [],
          proposals: [{ text: 'Proceed with caveat.', rationale: 'No sources retrieved', revises: null }],
          position_changes: [],
        })
      );
    }
    return makeOpenAiResponse(
      JSON.stringify({
        agreements: [],
        objections: [],
        proposals: [{ text: 'Keep caveat explicit.', rationale: 'Single auth error', revises: null }],
        position_changes: [],
      })
    );
  };

  try {
    const endState = await startCollaborationRun(pSingleErr, {
      depth: 'quick',
      minRounds: 1,
      maxRounds: 2,
      researchEnabled: true,
      researchMaxPerRun: 6,
      researchMaxPerRound: 3,
      researchRoleMode: 'all',
    });
    assert.equal(bR1ResearcherCalls, 2, 'research-request-only turn must still perform follow-up call');
    assert.equal(followUpSawNoSourcesNotice, true, 'follow-up should tell the model no sources were retrieved');
    assert.equal(
      endState.research_disabled_reason ?? null,
      null,
      'single auth error must NOT disable research for the rest of the run'
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('9. No bare toLocaleString() remains in client/src/engine/*.ts and ENGINE_RULES_VERSION is 17', () => {
  assert.equal(ENGINE_RULES_VERSION, 17);
  assert.equal(formatInt(1234567), '1,234,567');

  const engineDir = path.join(ROOT, 'client/src/engine');
  const entries = fs.readdirSync(engineDir, { withFileTypes: true });
  const offenders: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) {
      continue;
    }
    const content = fs.readFileSync(path.join(engineDir, entry.name), 'utf8');
    if (/\.toLocaleString\(\s*\)/.test(content)) {
      offenders.push(entry.name);
    }
  }
  assert.deepEqual(offenders, [], `Found bare toLocaleString() in: ${offenders.join(', ')}`);
});

test('10. Regression fixes: 402 quota kind, generic single-word title, export title sanitization, and cross_review fixture hop step', () => {
  // HTTP 402 / Payment Required classifies as quota
  assert.equal(classifyResearchErrorKind('Payment required', 402), 'quota');
  assert.equal(classifyResearchErrorKind('HTTP 402 from provider', null), 'quota');

  // Single generic title word does not falsely exempt unrelated attributions
  assert.equal(
    isAttributionExemptBySources('According to Gartner, enterprise pricing rose 30%.', [
      makeSampleSource({
        title: 'Pricing',
        url: 'https://unrelated.example.net/p',
        domain: 'unrelated.example.net',
      }),
    ]),
    false
  );
  assert.equal(
    isAttributionExemptBySources('According to the report, adoption rose 30%.', [
      makeSampleSource({
        title: 'Report',
        url: 'https://other.example.net/r',
        domain: 'other.example.net',
      }),
    ]),
    false
  );

  // External source titles with newlines/control chars are sanitized in Markdown and JSON exports
  const dirtyRecord: FinalOutputRecord = {
    id: 'fo-dirty',
    project_id: 'p-dirty',
    version: 1,
    mode: 'document',
    status: 'complete',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'complete',
    },
    architecture: 'Body.',
    unresolved_tradeoffs: '',
    development_prompt: '',
    source: makeBaseSource({
      research_sources: [
        {
          id: 'S-1',
          title: 'Safe Title\n# Injected Heading',
          url: 'https://acme.example.com/pricing',
          domain: 'acme.example.com',
          provider: 'tavily',
          retrieved_at: 1_700_000_000_000,
        },
      ],
    }),
    created_at: 1,
    edited_at: null,
  };
  const md = formatFullResultMarkdown('DirtyTest', dirtyRecord);
  assert.doesNotMatch(md, /\n# Injected Heading/);
  assert.match(md, /- \[S-1\] Safe Title # Injected Heading \(https:\/\/acme\.example\.com\/pricing\)/);
  const exportedJson = JSON.parse(buildStructuredExportJson('DirtyTest', dirtyRecord, [], [], []));
  assert.equal(exportedJson.sources_used[0].title, 'Safe Title # Injected Heading');

  // Fixture builder preserves cross_review step for sources requested only in cross_review_outputs
  const projectId = 'p-cr-hop';
  const agents = makeAgents(projectId);
  const crSource = makeSampleSource({
    id: 'S-9',
    query: 'sla uptime 2026',
    url: 'https://sla.example.com/status',
    domain: 'sla.example.com',
    requested_by_agent_id: agents[1].id,
    requested_by_name: agents[1].name,
    round: 1,
  });
  const round: RoundRecord = {
    id: `${projectId}:r1`,
    project_id: projectId,
    number: 1,
    summary: 'Done',
    outcome: 'early_exit',
    status: 'complete',
    step: 'complete',
    end_reason: 'early_exit',
    max_rounds: 2,
    next_agent_position: 0,
    skipped_agents: [],
    agent_outputs: [
      {
        agent_id: agents[1].id,
        agent_name: agents[1].name,
        primary_tag: 'researcher',
        position: 1,
        model_used: 'm1',
        status: 'valid',
        raw_response: JSON.stringify({
          agreements: [],
          objections: [],
          proposals: [{ text: 'Check SLA.', rationale: 'Initial', revises: null }],
          position_changes: [],
        }),
        output: {
          agreements: [],
          objections: [],
          proposals: [{ text: 'Check SLA.', rationale: 'Initial', revises: null }],
          position_changes: [],
        },
        validation_error: null,
        tokens_in: 50,
        tokens_out: 25,
        latency_ms: 10,
        created_at: 1000,
      },
    ],
    cross_review_outputs: [
      {
        agent_id: agents[1].id,
        agent_name: agents[1].name,
        primary_tag: 'researcher',
        position: 1,
        model_used: 'm1',
        status: 'valid',
        raw_response: JSON.stringify({
          agreements: [],
          objections: [],
          proposals: [{ text: 'Confirm SLA.', rationale: 'Verified', revises: null }],
          position_changes: [],
          research_requests: [{ action: 'search_web', query: 'sla uptime 2026', reason: 'Verify' }],
        }),
        output: {
          agreements: [],
          objections: [],
          proposals: [{ text: 'Confirm SLA.', rationale: 'Verified', revises: null }],
          position_changes: [],
        },
        validation_error: null,
        tokens_in: 50,
        tokens_out: 25,
        latency_ms: 10,
        created_at: 1100,
      },
    ],
    research_sources: [crSource],
    started_at: 1000,
    completed_at: 2000,
  };
  const fx = buildRunFixture({
    projectName: 'CR Hop',
    runState: makeRunState(projectId, {
      research_enabled: true,
      research_sources: [crSource],
    }),
    requirements: makeRequirements(projectId),
    agents,
    rounds: [round],
    models: [makeModel('m1', 'Model 1')],
  });
  assert.equal(fx.research?.hops.length, 1);
  assert.equal(fx.research?.hops[0].step, 'cross_review');
});
