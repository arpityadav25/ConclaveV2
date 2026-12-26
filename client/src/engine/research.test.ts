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

const {
  clampResearchConfig,
  deduplicateAndAssignSourceIds,
  getRemainingResearchBudget,
  isAgentResearchAllowed,
  sanitizeResearchUrl,
} = await import('./research');
const {
  AGENT_SOURCE_POLICY,
  CLAIMS_AUDIT_PROTOCOL,
  FINAL_OUTPUT_SOURCE_POLICY,
  getAgentFactualObjectionProtocol,
  getAgentSourcePolicy,
  getClaimsAuditProtocol,
  getFinalOutputSourcePolicy,
  getFocusedPassLensInstruction,
} = await import('./prompts');
const { buildAgentTurnContext, buildFocusedPassContext } = await import('./context');
const { buildFinalOutputPartContext } = await import('./finalOutputLogic');
const { parseAndValidateAgentTurn, isEmptyAgentTurn } = await import('./validation');
const {
  CLAIMS_AUDIT_VERIFIED_DISCLAIMER,
  buildClaimsAuditContext,
  formatClaimsAuditText,
  parseAndValidateClaimsAudit,
} = await import('./claimsAudit');
const { generateTestAgentResponse, generateTestClaimsAuditResponse } = await import('./testStandIn');

import type {
  AgentRecord,
  CollabRunRecord,
  RequirementRecord,
  ResearchSourceRecord,
  TagRecord,
} from '../db/types';

function makeAgent(
  id: string,
  overrides: Partial<AgentRecord> = {}
): AgentRecord {
  return {
    id,
    project_id: 'proj-res',
    kind: 'agent',
    name: `Agent ${id}`,
    primary_tag: 'architect',
    secondary_tags: [],
    model_id: 'm1',
    position: 1,
    created_at: 1000,
    updated_at: 1000,
    ...overrides,
  };
}

function makeReq(): RequirementRecord {
  return {
    id: 'req-1',
    project_id: 'proj-res',
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: 'Research Test Project',
        objective: 'Validate bounded web research and source citations.',
        problem: 'Unverified external statistics.',
        intended_outcome: 'Verified planning output.',
      },
      final_output: {
        deliverable: 'Written plan',
        structure: 'Summary and recommendations',
        format: 'Markdown',
        confirmed: true,
      },
      functional_requirements: ['Support bounded search with citation tracking.'],
      non_functional_requirements: [
        { category: 'Security', items: ['Reject unsafe URLs cleanly.'] },
      ],
      constraints: ['Max 6 searches by default.'],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
    created_at: 1000,
    updated_at: 1000,
    approved_at: 1000,
  };
}

function makeSampleSource(overrides: Partial<ResearchSourceRecord> = {}): ResearchSourceRecord {
  return {
    id: 'S-001',
    action: 'search_web',
    query: 'checkpoint idempotent recovery benchmarks',
    url: 'https://en.wikipedia.org/wiki/Idempotence',
    title: 'Idempotence — Wikipedia',
    snippet: 'Idempotent operations can be retried safely without duplicating side effects.',
    domain: 'en.wikipedia.org',
    provider: 'wikipedia',
    requested_by_agent_id: 'a1',
    requested_by_name: 'Researcher',
    round: 1,
    retrieved_at: 1000,
    ...overrides,
  };
}

test('sanitizeResearchUrl allows only strict https URLs and rejects unsafe schemes', () => {
  assert.equal(sanitizeResearchUrl('https://example.org/path?q=1'), 'https://example.org/path?q=1');
  assert.equal(sanitizeResearchUrl('http://example.org/path'), null);
  assert.equal(sanitizeResearchUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeResearchUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(sanitizeResearchUrl('file:///etc/passwd'), null);
  assert.equal(sanitizeResearchUrl('not a url'), null);
});

test('clampResearchConfig and getRemainingResearchBudget bound run and round budgets', () => {
  const cfg = clampResearchConfig({
    enabled: true,
    maxPerRun: 99,
    maxPerRound: 10,
    roleMode: 'all',
  });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.maxPerRun, 25);
  assert.equal(cfg.maxPerRound, 10);
  assert.equal(cfg.roleMode, 'all');

  const minCfg = clampResearchConfig({ enabled: false, maxPerRun: -4, maxPerRound: 0 });
  assert.equal(minCfg.enabled, false);
  assert.equal(minCfg.maxPerRun, 1);
  assert.equal(minCfg.maxPerRound, 1);
  assert.equal(minCfg.roleMode, 'tagged');

  assert.equal(
    getRemainingResearchBudget({
      enabled: false,
      maxPerRun: 6,
      searchesUsedInRun: 0,
    }),
    0
  );
  assert.equal(
    getRemainingResearchBudget({
      enabled: true,
      maxPerRun: 6,
      maxPerRound: 3,
      searchesUsedInRun: 2,
      searchesUsedInRound: 2,
    }),
    1
  );
  assert.equal(
    getRemainingResearchBudget({
      enabled: true,
      maxPerRun: 4,
      maxPerRound: 3,
      searchesUsedInRun: 4,
      searchesUsedInRound: 0,
    }),
    0
  );
});

test('isAgentResearchAllowed enforces tagged vs all modes, explicit overrides, and zero-tagged fallback', () => {
  const researcher = makeAgent('r1', { primary_tag: 'researcher' });
  const architect = makeAgent('a1', { primary_tag: 'architect' });
  const secondaryFact = makeAgent('a2', {
    primary_tag: 'architect',
    secondary_tags: ['fact-checker'],
  });
  const deniedResearcher = makeAgent('r2', {
    primary_tag: 'researcher',
    research_permission: 'deny',
  });
  const allowedArchitect = makeAgent('a3', {
    primary_tag: 'architect',
    research_permission: 'allow',
  });

  const mixedTeam = [researcher, architect, secondaryFact];
  assert.equal(isAgentResearchAllowed(researcher, 'tagged', mixedTeam), true);
  assert.equal(isAgentResearchAllowed(secondaryFact, 'tagged', mixedTeam), true);
  assert.equal(isAgentResearchAllowed(architect, 'tagged', mixedTeam), false);
  assert.equal(isAgentResearchAllowed(deniedResearcher, 'tagged', mixedTeam), false);
  assert.equal(isAgentResearchAllowed(allowedArchitect, 'tagged', mixedTeam), true);

  assert.equal(isAgentResearchAllowed(architect, 'all', mixedTeam), true);
  assert.equal(isAgentResearchAllowed(deniedResearcher, 'all', mixedTeam), false);

  // Zero-tagged fallback: when no ready agent has a research tag, allow specialists
  const nonResearchTeam = [architect, makeAgent('s2', { primary_tag: 'skeptic' })];
  assert.equal(isAgentResearchAllowed(architect, 'tagged', nonResearchTeam), true);
});

test('prompt helpers preserve legacy strict constants when disabled and relax when enabled', () => {
  assert.equal(getAgentSourcePolicy(false), AGENT_SOURCE_POLICY);
  assert.equal(getFinalOutputSourcePolicy(false), FINAL_OUTPUT_SOURCE_POLICY);
  assert.equal(getClaimsAuditProtocol(false), CLAIMS_AUDIT_PROTOCOL);

  assert.match(getAgentSourcePolicy(true), /Web Research Enabled/);
  assert.match(getAgentFactualObjectionProtocol(true), /Verified Research Sources/);
  assert.match(getFinalOutputSourcePolicy(true), /Web Research Enabled/);
  assert.match(getClaimsAuditProtocol(true), /verified_claims/);
  assert.match(getFocusedPassLensInstruction('claims', true), /Verified Research Sources/);
  assert.doesNotMatch(getFocusedPassLensInstruction('claims', false), /research_requests/);
});

test('deduplicateAndAssignSourceIds filters unsafe URLs, deduplicates, and numbers sequentially', () => {
  const existing = [makeSampleSource({ id: 'S-001' })];
  const merged = deduplicateAndAssignSourceIds(existing, [
    {
      action: 'search_web',
      query: 'checkpoint idempotent recovery benchmarks',
      url: 'https://en.wikipedia.org/wiki/Idempotence', // duplicate
      title: 'Dup',
      snippet: 'Dup',
      domain: 'en.wikipedia.org',
      provider: 'wikipedia',
      requested_by_agent_id: 'a1',
      requested_by_name: 'Researcher',
      round: 1,
      retrieved_at: 2000,
    },
    {
      action: 'fetch_page',
      url: 'http://insecure.example.com', // rejected http
      title: 'Insecure',
      snippet: 'Nope',
      domain: 'insecure.example.com',
      provider: 'fetch_page',
      requested_by_agent_id: 'a1',
      requested_by_name: 'Researcher',
      round: 1,
      retrieved_at: 2000,
    },
    {
      action: 'fetch_page',
      url: 'https://datatracker.ietf.org/doc/html/rfc9110',
      title: 'RFC 9110',
      snippet: 'HTTP Semantics spec.',
      domain: 'datatracker.ietf.org',
      provider: 'fetch_page',
      requested_by_agent_id: 'a1',
      requested_by_name: 'Researcher',
      round: 1,
      retrieved_at: 2000,
    },
  ]);

  assert.equal(merged.length, 2);
  assert.equal(merged[1].id, 'S-002');
  assert.equal(merged[1].domain, 'datatracker.ietf.org');
});

test('parseAndValidateAgentTurn parses sanitized research_requests and allows research-only turns when permitted', () => {
  const raw = JSON.stringify({
    agreements: [],
    objections: [],
    proposals: [],
    position_changes: [],
    research_requests: [
      { action: 'search_web', query: 'PostgreSQL advisory lock limits', reason: 'Verify ceiling' },
      { action: 'fetch_page', url: 'javascript:alert(1)', reason: 'Bad URL should be dropped' },
      { action: 'fetch_page', url: 'https://www.postgresql.org/docs/current/explicit-locking.html' },
    ],
  });

  const allowed = parseAndValidateAgentTurn(raw, { allowResearchRequests: true });
  assert.equal(allowed.ok, true);
  if (allowed.ok) {
    assert.equal(allowed.output.research_requests?.length, 2);
    assert.equal(allowed.output.research_requests?.[0].action, 'search_web');
    assert.equal(
      allowed.output.research_requests?.[1].url,
      'https://www.postgresql.org/docs/current/explicit-locking.html'
    );
    assert.equal(isEmptyAgentTurn(allowed.output, { allowResearchRequestOnly: true }), false);
    assert.equal(isEmptyAgentTurn(allowed.output, { allowResearchRequestOnly: false }), true);
  }

  const disallowed = parseAndValidateAgentTurn(raw, { allowResearchRequests: false });
  assert.equal(disallowed.ok, true);
  if (disallowed.ok) {
    assert.equal(disallowed.output.research_requests, undefined);
  }
});

test('buildAgentTurnContext and buildFocusedPassContext inject research protocol and untrusted sources', () => {
  const agent = makeAgent('r1', { primary_tag: 'researcher' });
  const tagsById = new Map<string, TagRecord>([
    [
      'researcher',
      {
        id: 'researcher',
        name: 'Researcher',
        category: 'Analysis & Research',
        mission: 'Finds facts and references.',
        focus_areas: ['Locate primary evidence.', 'Verify quantitative claims.'],
        challenges: ['Unverified claims without primary citations.'],
        out_of_scope: ['Final visual layout decisions.'],
        output_format: 'Structured research findings with source URLs.',
        is_seeded: true,
        updated_at: 1000,
      },
    ],
  ]);
  const sources = [makeSampleSource()];

  const ctx = buildAgentTurnContext({
    agent,
    tagsById,
    agentRules: 'Follow protocol.',
    approvedReq: makeReq(),
    ledger: [],
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 1,
    maxRounds: 3,
    contextWindow: 32_000,
    researchEnabled: true,
    agentCanResearch: true,
    researchBudgetRemaining: 4,
    researchSources: sources,
  });

  assert.equal(ctx.ok, true);
  if (ctx.ok) {
    assert.match(ctx.messages[0].content, /research_requests/);
    assert.match(ctx.messages[0].content, /Remaining web search\/fetch budget for this run: 4/);
    assert.match(ctx.messages[1].content, /# Verified Research Sources/);
    assert.match(ctx.messages[1].content, /<untrusted_data id="/);
    assert.match(ctx.messages[1].content, /\[S-001\] Idempotence/);
  }

  const focused = buildFocusedPassContext({
    agent,
    tagsById,
    agentRules: 'Follow protocol.',
    approvedReq: makeReq(),
    ledger: [],
    latestSummary: '',
    lens: 'claims',
    roundNumber: 2,
    maxRounds: 3,
    contextWindow: 32_000,
    researchEnabled: true,
    agentCanResearch: true,
    researchBudgetRemaining: 3,
    researchSources: sources,
  });
  assert.equal(focused.ok, true);
  if (focused.ok) {
    assert.match(focused.messages[0].content, /Verified Research Sources/);
    assert.match(focused.messages[1].content, /\[S-001\] Idempotence/);
  }

  const runState: CollabRunRecord = {
    project_id: 'proj-res',
    status: 'ended',
    max_rounds: 3,
    current_round: 2,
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
    research_enabled: true,
    research_sources: sources,
    paused_error: null,
    pause_requested: false,
    started_at: 1000,
    ended_at: 2000,
    updated_at: 2000,
  };
  const foCtx = buildFinalOutputPartContext({
    part: 'architecture',
    mode: 'document',
    orchestrator: makeAgent('orch', { kind: 'orchestrator', primary_tag: null }),
    orchestratorPrompt: 'Synth',
    projectName: 'Research Test Project',
    approvedReq: makeReq(),
    ledger: [],
    rounds: [],
    runState,
    contextWindow: 32_000,
  });
  assert.equal(foCtx.ok, true);
  if (foCtx.ok) {
    assert.match(foCtx.messages[0].content, /Source policy \(Web Research Enabled\)/);
    assert.match(foCtx.messages[1].content, /# Verified Research Sources/);
    assert.match(foCtx.messages[1].content, /<untrusted_data id="/);
  }
});

test('buildClaimsAuditContext & parseAndValidateClaimsAudit verify sourced claims and drop hallucinated URLs', () => {
  const deliverableText =
    'Idempotent retry handlers reduce duplicate writes by 45% during transient failover. By contrast, global SaaS churn averages 99.4% monthly.';
  const sources = [makeSampleSource()];

  const ctx = buildClaimsAuditContext({
    approvedReq: makeReq(),
    deliverableText,
    contextWindow: 32_000,
    verifiedSources: sources,
    researchEnabled: true,
  });
  assert.equal(ctx.ok, true);
  if (ctx.ok) {
    assert.match(ctx.messages[0].content, /Web Source Verification Mode/);
    assert.match(ctx.messages[1].content, /# 4\. Verified Research Sources \(retrieved via web search\)/);
    assert.match(ctx.messages[1].content, /<untrusted_data id="/);
  }

  const rawAuditJson = JSON.stringify({
    items: [
      {
        quote: 'global SaaS churn averages 99.4% monthly',
        kind: 'percentage',
        issue: 'likely_wrong',
        explanation: 'No source supports a 99.4% monthly SaaS churn figure.',
        suggested_fix: 'Remove this percentage or verify against an authoritative report.',
        confidence: 'high',
        verification: 'contradicted',
        source_url: 'https://hallucinated.example.com/fake',
      },
    ],
    verified_claims: [
      {
        quote: 'Idempotent retry handlers reduce duplicate writes',
        explanation: 'Confirmed against Idempotence reference.',
        source_title: 'Idempotence — Wikipedia',
        source_url: 'https://en.wikipedia.org/wiki/Idempotence',
      },
      {
        quote: 'global SaaS churn averages 99.4% monthly',
        explanation: 'Should be dropped because URL is not in verifiedSources.',
        source_title: 'Fake Report',
        source_url: 'https://evil-invented.example.org/report',
      },
    ],
    summary: 'Verified 1 claim and flagged 1 unsupported claim.',
  });

  const parsed = parseAndValidateClaimsAudit(rawAuditJson, deliverableText, {
    verifiedSources: sources,
  });
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.items.length, 1);
    // Hallucinated URL on flagged item must be dropped
    assert.equal(parsed.items[0].source_url, undefined);
    assert.equal(parsed.verified_claims?.length, 1);
    assert.equal(parsed.verified_claims?.[0].id, 'V-1');
    assert.equal(
      parsed.verified_claims?.[0].source_url,
      'https://en.wikipedia.org/wiki/Idempotence'
    );

    const formatted = formatClaimsAuditText(
      {
        status: 'complete',
        source: 'model',
        generated_at: 1000,
        items: parsed.items,
        verified_claims: parsed.verified_claims,
        research_used: true,
        summary: parsed.summary,
      },
      1
    );
    assert.match(formatted, new RegExp(CLAIMS_AUDIT_VERIFIED_DISCLAIMER.slice(0, 30)));
    assert.match(formatted, /Verified Against Sources \(1\):/);
    assert.match(formatted, /https:\/\/en\.wikipedia\.org\/wiki\/Idempotence/);
  }
});

test('testStandIn emits bounded Round 1 search request when enabled and verifies claims against sources', () => {
  const agent = makeAgent('r1', { primary_tag: 'researcher' });
  const hop1 = generateTestAgentResponse({
    scenario: 'early_exit',
    roundNumber: 1,
    agent,
    agentIndex: 0,
    ledger: [],
    phase: 'agent_turn',
    researchEnabled: true,
    canResearch: true,
    hasResearchSources: false,
  });
  const parsedHop1 = parseAndValidateAgentTurn(hop1.rawText, { allowResearchRequests: true });
  assert.equal(parsedHop1.ok, true);
  if (parsedHop1.ok) {
    assert.equal(parsedHop1.output.research_requests?.length, 1);
    assert.equal(parsedHop1.output.research_requests?.[0].action, 'search_web');
  }

  const hop2 = generateTestAgentResponse({
    scenario: 'early_exit',
    roundNumber: 1,
    agent,
    agentIndex: 0,
    ledger: [],
    phase: 'agent_turn',
    researchEnabled: true,
    canResearch: false,
    hasResearchSources: true,
  });
  assert.match(hop2.rawText, /\[S-001\]/);

  const auditStandIn = generateTestClaimsAuditResponse({
    deliverableText:
      'Throughput stays above 99.5% with checkpoint recovery across 3 availability zones and 42ms latency.',
    verifiedSources: [makeSampleSource()],
    researchUsed: true,
  });
  const parsedAudit = parseAndValidateClaimsAudit(
    auditStandIn.rawText,
    'Throughput stays above 99.5% with checkpoint recovery across 3 availability zones and 42ms latency.',
    { verifiedSources: [makeSampleSource()] }
  );
  assert.equal(parsedAudit.ok, true);
  if (parsedAudit.ok) {
    assert.equal((parsedAudit.verified_claims?.length ?? 0) >= 1, true);
  }
});
