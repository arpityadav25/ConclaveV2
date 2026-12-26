import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { collabRunSettingKey, db, SETTING_KEYS } from '@/db';
import type {
  AgentRecord,
  ClaimsAuditResult,
  CollabRunRecord,
  FinalOutputRecord,
  LedgerItemRecord,
  ModelRecord,
  ProjectRecord,
  RequirementRecord,
  RoundRecord,
} from '@/db/types';
import { estimateTokens } from '@/orchestrator/context';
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

const {
  CLAIMS_AUDIT_DISCLAIMER,
  CLAIMS_AUDIT_MAX_CHARS,
  CLAIMS_AUDIT_MAX_EXPLANATION_CHARS,
  CLAIMS_AUDIT_MAX_ITEMS,
  CLAIMS_AUDIT_MAX_QUOTE_WORDS,
  CLAIMS_AUDIT_MAX_SUGGESTED_FIX_CHARS,
  buildClaimsAuditContext,
  formatClaimsAuditText,
  parseAndValidateClaimsAudit,
  runClaimsAudit,
} = await import('./claimsAudit');
const { generateFinalOutput } = await import('./finalOutput');
const { ENGINE_RULES_VERSION, isClaimsAuditEnabled } = await import('./depth');
const { FinalOutputTab } = await import('@/pages/collaboration/FinalOutputTab');
const { generateTestClaimsAuditResponse } = await import('./testStandIn');
const { loadKeyStore } = await import('@/vault');

async function resetDb() {
  await Promise.all([
    db.projects.clear(),
    db.requirements.clear(),
    db.agents.clear(),
    db.models.clear(),
    db.rounds.clear(),
    db.ledger_items.clear(),
    db.messages.clear(),
    db.final_outputs.clear(),
    db.settings.clear(),
  ]);
}

function makeProject(id: string): ProjectRecord {
  return {
    id,
    name: 'Claims Audit Test Project',
    created_at: 1000,
    updated_at: 1000,
  };
}

function makeModel(overrides: Partial<ModelRecord> = {}): ModelRecord {
  return {
    id: overrides.id ?? 'model-audit-primary',
    display_name: overrides.display_name ?? 'Audit Primary',
    provider_type: overrides.provider_type ?? 'openai_compatible',
    base_url: overrides.base_url ?? 'http://localhost:11434/v1',
    model_id: overrides.model_id ?? 'audit-model-1',
    key_last4: '',
    has_key: overrides.has_key ?? false,
    context_window: overrides.context_window ?? 64_000,
    status: overrides.status ?? 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: overrides.total_tokens_in ?? 0,
    total_tokens_out: overrides.total_tokens_out ?? 0,
    created_at: 1000,
    updated_at: 1000,
  };
}

function makeOrchestrator(projectId: string, modelId: string): AgentRecord {
  return {
    id: `orch-${projectId}`,
    project_id: projectId,
    kind: 'orchestrator',
    name: 'Orchestrator',
    primary_tag: 'synthesizer',
    secondary_tags: [],
    model_id: modelId,
    fallback_model_ids: [],
    position: 0,
    created_at: 1000,
    updated_at: 1000,
  };
}

function makeApprovedReq(projectId: string): RequirementRecord {
  return {
    id: `req-${projectId}`,
    project_id: projectId,
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: 'Coastal Radar Brief',
        objective: 'Write a grounded technical brief on coastal radar modernization.',
        problem: 'Unverified figures and invented precision appear in drafts.',
        intended_outcome: 'Decision-ready memo for planners.',
      },
      functional_requirements: ['Compare phased deployment options.', 'Highlight unverified assumptions.'],
      non_functional_requirements: [],
      constraints: ['Do not fabricate figures or external citations.'],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
      final_output: {
        deliverable: 'Structured written briefing',
        structure: 'Executive summary, options, risks, verification notes',
        format: 'Markdown document',
      },
    },
    created_at: 1000,
    updated_at: 1000,
    approved_at: 1100,
  };
}

function makeRunState(
  projectId: string,
  depth: 'quick' | 'standard' | 'deep'
): CollabRunRecord {
  return {
    project_id: projectId,
    status: 'ended',
    depth,
    min_rounds: 2,
    max_rounds: 6,
    current_round: 2,
    current_agent_id: null,
    current_agent_name: null,
    end_reason: 'early_exit',
    end_explanation: 'All items settled.',
    deadlocked_objection_ids: [],
    skipped_agents: [],
    tokens_in: 500,
    tokens_out: 250,
    test_mode: false,
    test_scenario: null,
    approved_requirements_id: `req-${projectId}`,
    approved_requirements_version: 1,
    paused_error: null,
    pause_requested: false,
    swap_count: 0,
    started_at: 1000,
    updated_at: 2000,
    ended_at: 2000,
  };
}

function makeLedgerItem(projectId: string): LedgerItemRecord {
  return {
    id: 'D-001',
    project_id: projectId,
    type: 'decision',
    text: 'LEDGER_SECRET_DECISION_SENTINEL: use phased rollout.',
    author_agent: 'orchestrator',
    author_name: 'Orchestrator',
    round: 1,
    severity: null,
    status: 'active',
    created_at: 1000,
    updated_round: 1,
  };
}

function makeRound(projectId: string): RoundRecord {
  return {
    id: `${projectId}:r1`,
    project_id: projectId,
    number: 1,
    summary: 'ROUND_SUMMARY_SENTINEL',
    outcome: 'early_exit',
    status: 'complete',
    step: 'complete',
    end_reason: 'early_exit',
    max_rounds: 6,
    skipped_agents: [],
    next_agent_position: 0,
    agent_outputs: [],
    started_at: 1000,
    completed_at: 1500,
  };
}

function makeFinalOutputRecord(
  projectId: string,
  overrides: Partial<FinalOutputRecord> = {}
): FinalOutputRecord {
  return {
    id: overrides.id ?? `fo-${projectId}-v1`,
    project_id: projectId,
    version: overrides.version ?? 1,
    mode: overrides.mode ?? 'document',
    architecture:
      overrides.architecture ??
      'The program deployed 42 vessels by 2024 according to IISS estimates, cutting downtime by 35%. Margin stands at +/- 1 hull across the fleet.',
    unresolved_tradeoffs: overrides.unresolved_tradeoffs ?? '- Check funding timeline.',
    development_prompt: overrides.development_prompt ?? '- Verify baseline figures.',
    created_at: overrides.created_at ?? 3000,
    edited_at: null,
    status: overrides.status ?? 'complete',
    part_status: overrides.part_status ?? {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'complete',
    },
    source: overrides.source ?? {
      mode: 'document',
      end_reason: 'early_exit',
      rounds: 2,
      ledger_counts: {
        by_type: { decision: 1, objection: 0, open_issue: 0, proposal: 0 },
        by_status: { active: 1 },
        total: 1,
      },
      models_used: {
        architecture: 'Audit Primary',
        unresolved_tradeoffs: 'Audit Primary',
        development_prompt: 'Audit Primary',
      },
      unresolved_ids: [],
    },
    ...(overrides.claims_audit ? { claims_audit: overrides.claims_audit } : {}),
  };
}

function okResult(text: string, modelId = 'model-audit-primary'): CallModelResult {
  return {
    text,
    usage: { inputTokens: 120, outputTokens: 80, totalTokens: 200 },
    error: null,
    modelId,
    modelDisplayName: 'Audit Primary',
    latencyMs: 25,
  };
}

async function seedProjectBase(projectId: string, depth: 'quick' | 'standard' | 'deep') {
  const model = makeModel({ id: `model-${projectId}` });
  const orch = makeOrchestrator(projectId, model.id);
  const runState = makeRunState(projectId, depth);
  await db.projects.put(makeProject(projectId));
  await db.models.put(model);
  await db.agents.put(orch);
  await db.requirements.put(makeApprovedReq(projectId));
  await db.ledger_items.put(makeLedgerItem(projectId));
  await db.rounds.put(makeRound(projectId));
  await db.settings.put({
    key: collabRunSettingKey(projectId),
    value: JSON.stringify(runState),
    updated_at: 2000,
  });
  return { model, orch, runState };
}

test('1. parseAndValidateClaimsAudit: valid passes, unknown issue/kind fail, truncation, cap 15, priority sort', () => {
  const deliverable = Array.from(
    { length: 18 },
    (_, i) =>
      `Sentence ${i + 1} states the fleet held ${10 + i} ships in 202${i % 5} with extra descriptive padding words to exceed twenty five total words easily for truncation verification check.`
  ).join(' ');

  const longExplanation = 'E'.repeat(CLAIMS_AUDIT_MAX_EXPLANATION_CHARS + 80);
  const longFix = 'F'.repeat(CLAIMS_AUDIT_MAX_SUGGESTED_FIX_CHARS + 80);

  const items = [
    {
      quote: 'Sentence 1 states the fleet held 10 ships in 2020 with extra descriptive padding words to exceed twenty five total words easily for truncation verification check.',
      kind: 'figure',
      issue: 'unverifiable',
      explanation: 'Low priority unverifiable',
      suggested_fix: 'Verify.',
      confidence: 'low',
    },
    {
      quote: 'Sentence 2 states the fleet held 11 ships in 2021 with extra descriptive padding words to exceed twenty five total words easily for truncation verification check.',
      kind: 'year',
      issue: 'likely_wrong',
      explanation: longExplanation,
      suggested_fix: longFix,
      confidence: 'high',
    },
    {
      quote: 'Sentence 3 states the fleet held 12 ships in 2022 with extra descriptive padding words to exceed twenty five total words easily for truncation verification check.',
      kind: 'margin',
      issue: 'invented_precision',
      explanation: 'Invented margin',
      suggested_fix: 'Remove margin.',
      confidence: 'medium',
    },
    {
      quote: 'Sentence 4 states the fleet held 13 ships in 2023 with extra descriptive padding words to exceed twenty five total words easily for truncation verification check.',
      kind: 'figure',
      issue: 'inconsistent',
      explanation: 'Inconsistent claim',
      suggested_fix: 'Reconcile.',
      confidence: 'high',
    },
    {
      quote: 'Sentence 5 states the fleet held 14 ships in 2024 with extra descriptive padding words to exceed twenty five total words easily for truncation verification check.',
      kind: 'strategic_claim',
      issue: 'overstated',
      explanation: 'Overstated claim',
      suggested_fix: 'Soften wording.',
      confidence: 'low',
    },
    ...Array.from({ length: 13 }, (_, idx) => {
      const n = idx + 6;
      return {
        quote: `Sentence ${n} states the fleet held ${9 + n} ships in 202${(n - 1) % 5}.`.replace(
          '.',
          ' with extra descriptive padding words to exceed twenty five total words easily for truncation verification check.'
        ),
        kind: 'figure',
        issue: 'unverifiable',
        explanation: `Unverifiable #${n}`,
        suggested_fix: 'Check source.',
        confidence: 'medium',
      };
    }),
  ];

  const valid = parseAndValidateClaimsAudit(
    JSON.stringify({ items, summary: 'Audit complete.' }),
    deliverable
  );
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.items.length, CLAIMS_AUDIT_MAX_ITEMS);
    assert.deepEqual(
      valid.items.slice(0, 5).map((i) => i.issue),
      ['likely_wrong', 'invented_precision', 'inconsistent', 'overstated', 'unverifiable']
    );
    assert.equal(valid.items[0].id, 'C-1');
    assert.equal(valid.items[0].quote.split(/\s+/).length, CLAIMS_AUDIT_MAX_QUOTE_WORDS);
    assert.ok(valid.items[0].explanation.length <= CLAIMS_AUDIT_MAX_EXPLANATION_CHARS);
    assert.ok(valid.items[0].suggested_fix.length <= CLAIMS_AUDIT_MAX_SUGGESTED_FIX_CHARS);
    assert.equal(valid.items[4].confidence, 'high' === valid.items[4].confidence ? 'high' : 'medium');
    assert.equal(valid.items[5].confidence, 'medium');
  }

  const badIssue = parseAndValidateClaimsAudit(
    JSON.stringify({
      items: [
        {
          quote: 'Sentence 1 states the fleet held 10 ships',
          kind: 'figure',
          issue: 'made_up_issue',
          explanation: 'Bad issue.',
          suggested_fix: 'Fix.',
          confidence: 'low',
        },
      ],
      summary: 'Bad.',
    }),
    deliverable
  );
  assert.equal(badIssue.ok, false);

  const badKind = parseAndValidateClaimsAudit(
    JSON.stringify({
      items: [
        {
          quote: 'Sentence 1 states the fleet held 10 ships',
          kind: 'made_up_kind',
          issue: 'unverifiable',
          explanation: 'Bad kind.',
          suggested_fix: 'Fix.',
          confidence: 'low',
        },
      ],
      summary: 'Bad.',
    }),
    deliverable
  );
  assert.equal(badKind.ok, false);
});

test('2. non-verbatim quotes dropped & counted; all dropped triggers 1 repair retry; markdown/whitespace normalized', async () => {
  await resetDb();
  const projectId = 'proj-audit-quotes';
  await seedProjectBase(projectId, 'standard');

  const fo = makeFinalOutputRecord(projectId, {
    architecture: '## Fleet Baseline\nThe **program** deployed   42 vessels\nby 2024 according to “IISS” data.',
  });
  await db.final_outputs.put(fo);

  // Unit check: markdown/whitespace/smart-quote normalization still matches; bogus quote dropped
  const parsed = parseAndValidateClaimsAudit(
    JSON.stringify({
      items: [
        {
          quote: 'The program deployed 42 vessels by 2024 according to "IISS" data.',
          kind: 'attribution',
          issue: 'unverifiable',
          explanation: 'Verify external attribution.',
          suggested_fix: 'Soften attribution.',
          confidence: 'high',
        },
        {
          quote: 'This sentence never appeared anywhere in the text.',
          kind: 'figure',
          issue: 'likely_wrong',
          explanation: 'Hallucinated quote.',
          suggested_fix: 'Remove.',
          confidence: 'high',
        },
      ],
      summary: 'Mixed validity.',
    }),
    fo.architecture
  );
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.items.length, 1);
    assert.equal(parsed.droppedQuotes, 1);
  }

  // All dropped triggers exactly one repair retry
  let calls = 0;
  const result = await runClaimsAudit(
    projectId,
    fo.id,
    {},
    {
      callAgentModelDeps: {
        invokeModel: async () => {
          calls += 1;
          if (calls === 1) {
            return okResult(
              JSON.stringify({
                items: [
                  {
                    quote: 'Completely fabricated quote not present in deliverable.',
                    kind: 'figure',
                    issue: 'unverifiable',
                    explanation: 'Invalid quote.',
                    suggested_fix: 'Check.',
                    confidence: 'medium',
                  },
                ],
                summary: 'First attempt.',
              })
            );
          }
          return okResult(
            JSON.stringify({
              items: [
                {
                  quote: 'The program deployed 42 vessels by 2024',
                  kind: 'figure',
                  issue: 'unverifiable',
                  explanation: 'Unverified count.',
                  suggested_fix: 'Verify count.',
                  confidence: 'medium',
                },
              ],
              summary: 'Repaired attempt.',
            })
          );
        },
      },
    }
  );
  assert.equal(calls, 2);
  assert.equal(result.status, 'complete');
  assert.equal(result.source, 'model');
  assert.equal(result.items.length, 1);
});

test('3. auto-run: Standard and Deep run audit after complete; Quick, partial, and failed do not', async () => {
  const runCase = async (
    depth: 'quick' | 'standard' | 'deep',
    failThirdPart = false,
    truncateThirdPart = false
  ) => {
    await resetDb();
    const projectId = `proj-auto-${depth}-${failThirdPart ? 'fail' : truncateThirdPart ? 'partial' : 'ok'}`;
    await seedProjectBase(projectId, depth);
    assert.equal(isClaimsAuditEnabled(depth), depth !== 'quick');

    let auditCalls = 0;
    const invokeModel = async (
      _modelId: string,
      messages: Array<{ role: string; content: string }>
    ) => {
      const sys = messages.find((m) => m.role === 'system')?.content ?? '';
      if (sys.includes('Claims Audit')) {
        auditCalls += 1;
        return okResult(
          JSON.stringify({
            items: [
              {
                quote: 'The program deployed 42 vessels by 2024',
                kind: 'figure',
                issue: 'unverifiable',
                explanation: 'Verify vessel count.',
                suggested_fix: 'Check source.',
                confidence: 'medium',
              },
            ],
            summary: 'One claim flagged.',
          })
        );
      }
      const user = messages.find((m) => m.role === 'user')?.content ?? '';
      const combined = `${sys}\n${user}`;
      if (failThirdPart && combined.includes('Part 3 of 3')) {
        return {
          text: '',
          usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 },
          error: { type: 'other' as const, message: 'Part 3 failed intentionally' },
          modelId: `model-${projectId}`,
          modelDisplayName: 'Audit Primary',
          latencyMs: 5,
        };
      }
      if (truncateThirdPart && combined.includes('Part 3 of 3')) {
        return {
          ...okResult('## Notes\nTruncated section.', `model-${projectId}`),
          truncated: true,
        };
      }
      return okResult(
        '## Briefing\nThe program deployed 42 vessels by 2024 according to planners, improving coverage significantly across northern corridors with phased maintenance windows.',
        `model-${projectId}`
      );
    };

    const record = await generateFinalOutput(
      projectId,
      {},
      { callAgentModelDeps: { invokeModel } },
      { mode: 'document' }
    );
    return { record, auditCalls };
  };

  const std = await runCase('standard');
  assert.equal(std.record.status, 'complete');
  assert.equal(std.auditCalls, 1);
  assert.equal(std.record.claims_audit?.status, 'complete');

  const deep = await runCase('deep');
  assert.equal(deep.record.status, 'complete');
  assert.equal(deep.auditCalls, 1);
  assert.equal(deep.record.claims_audit?.status, 'complete');

  const quick = await runCase('quick');
  assert.equal(quick.record.status, 'complete');
  assert.equal(quick.auditCalls, 0);
  assert.equal(quick.record.claims_audit, undefined);

  const partial = await runCase('standard', false, true);
  assert.notEqual(partial.record.status, 'complete');
  assert.equal(partial.auditCalls, 0);
  assert.equal(partial.record.claims_audit, undefined);

  const failed = await runCase('standard', true, false);
  assert.notEqual(failed.record.status, 'complete');
  assert.equal(failed.auditCalls, 0);
  assert.equal(failed.record.claims_audit, undefined);
});

test('4. model failure after retries saves fallback from scanner and leaves final output status/content intact', async () => {
  await resetDb();
  const projectId = 'proj-audit-fallback';
  await seedProjectBase(projectId, 'standard');

  const fo = makeFinalOutputRecord(projectId);
  await db.final_outputs.put(fo);

  const originalArch = fo.architecture;
  const audit = await runClaimsAudit(
    projectId,
    fo.id,
    {},
    {
      callAgentModelDeps: {
        invokeModel: async () => ({
          text: '',
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          error: { type: 'other', message: 'Upstream 503 outage' },
          modelId: `model-${projectId}`,
          modelDisplayName: 'Audit Primary',
          latencyMs: 10,
        }),
      },
    }
  );

  assert.equal(audit.status, 'fallback');
  assert.equal(audit.source, 'scan_only');
  assert.ok(audit.items.length >= 1);
  assert.ok(audit.items.every((i) => i.from_scan === true));
  assert.ok(audit.items.every((i) => i.issue === 'unverifiable'));
  assert.ok(audit.items.every((i) => i.confidence === 'low'));
  assert.ok(audit.items[0].explanation.startsWith('Automatic scan: please verify this statement'));
  assert.match(audit.error ?? '', /503/);

  const saved = await db.final_outputs.get(fo.id);
  assert.equal(saved?.status, 'complete');
  assert.equal(saved?.architecture, originalArch);
  assert.equal(saved?.claims_audit?.status, 'fallback');
});

test('5. manual re-run works for Quick and replaces that version audit; new version gets its own audit leaving old untouched', async () => {
  await resetDb();
  const projectId = 'proj-audit-quick-manual';
  await seedProjectBase(projectId, 'quick');

  await db.settings.put({
    key: SETTING_KEYS.COLLAB_TEST_MODE,
    value: 'true',
    updated_at: 1000,
  });

  const v1 = makeFinalOutputRecord(projectId, { id: 'fo-v1', version: 1 });
  const v2 = makeFinalOutputRecord(projectId, {
    id: 'fo-v2',
    version: 2,
    architecture: 'Updated plan cites 85% readiness by 2027 according to internal estimates.',
  });
  await db.final_outputs.bulkPut([v1, v2]);

  // Quick manual run on v1 using stand-in
  const firstV1 = await runClaimsAudit(projectId, v1.id);
  assert.equal(firstV1.status, 'complete');
  assert.ok(firstV1.items.length >= 1);

  // Verify stand-in returns verbatim scanner quotes
  const standIn = generateTestClaimsAuditResponse({ deliverableText: v1.architecture });
  const standInParsed = parseAndValidateClaimsAudit(standIn.rawText, v1.architecture);
  assert.equal(standInParsed.ok, true);

  // Re-run on v1 replaces v1's audit
  const replacedV1 = await runClaimsAudit(
    projectId,
    v1.id,
    {},
    {
      callAgentModelDeps: {
        invokeModel: async () =>
          okResult(
            JSON.stringify({
              items: [
                {
                  quote: 'Margin stands at +/- 1 hull',
                  kind: 'margin',
                  issue: 'invented_precision',
                  explanation: 'Replaced audit finding.',
                  suggested_fix: 'Remove fabricated margin.',
                  confidence: 'high',
                },
              ],
              summary: 'Replaced v1 audit.',
            })
          ),
      },
    }
  );
  assert.equal(replacedV1.summary, 'Replaced v1 audit.');

  // Run on v2 — v1 stays untouched
  const v2Audit = await runClaimsAudit(projectId, v2.id);
  assert.equal(v2Audit.status, 'complete');

  const storedV1 = await db.final_outputs.get(v1.id);
  const storedV2 = await db.final_outputs.get(v2.id);
  assert.equal(storedV1?.claims_audit?.summary, 'Replaced v1 audit.');
  assert.notEqual(storedV2?.claims_audit?.summary, 'Replaced v1 audit.');
  assert.ok(storedV2?.claims_audit?.items.some((i) => i.quote.includes('85%')));
});

test('6. audit context includes scanner candidates, requirements, deliverable; excludes ledger/transcripts; truncates > 12,000 chars', () => {
  const req = makeApprovedReq('proj-ctx');
  const longText =
    'The program deployed 42 vessels by 2024 according to IISS estimates. ' +
    'Details follow about maintenance cadence and phased modernization. '.repeat(250);
  assert.ok(longText.length > CLAIMS_AUDIT_MAX_CHARS);

  const ctx = buildClaimsAuditContext({
    approvedReq: req,
    deliverableText: longText,
    contextWindow: 64_000,
  });
  assert.equal(ctx.ok, true);
  if (ctx.ok) {
    assert.ok(ctx.truncatedNote);
    assert.match(ctx.truncatedNote, /truncated/i);
    assert.equal(ctx.auditedText.length, CLAIMS_AUDIT_MAX_CHARS);
    assert.ok(ctx.scannerCandidatesCount >= 1);

    const joined = ctx.messages.map((m) => m.content).join('\n');
    assert.ok(joined.includes('coastal radar modernization'));
    assert.ok(joined.includes('Deterministic Scanner Candidates'));
    assert.ok(joined.includes('42 vessels'));
    assert.ok(!joined.includes('LEDGER_SECRET_DECISION_SENTINEL'));
    assert.ok(!joined.includes('ROUND_SUMMARY_SENTINEL'));
  }

  // Also log approximate token usage on a typical ~1,300-word deliverable
  const typicalParagraph =
    'The phased coastal radar program outlines a 5-year modernization cycle starting in 2026, targeting 18% lower operating costs across 12 stations. Analysts note that uptime estimates of 99.2% rely on vendor briefings rather than audited field data, and reserve margins of +/- 2 units remain illustrative pending procurement review. ';
  const typical1300 = typicalParagraph.repeat(27).trim();
  const wordCount = typical1300.split(/\s+/).length;
  const typicalCtx = buildClaimsAuditContext({
    approvedReq: req,
    deliverableText: typical1300,
    contextWindow: 64_000,
  });
  assert.equal(typicalCtx.ok, true);
  const sampleOutputJson = JSON.stringify({
    items: Array.from({ length: 8 }, (_, i) => ({
      quote: 'targeting 18% lower operating costs across 12 stations',
      kind: 'percentage',
      issue: i % 2 === 0 ? 'unverifiable' : 'invented_precision',
      explanation: 'Cost reduction figure is not backed by an audited source in the provided requirements.',
      suggested_fix: 'Label as an illustrative planning estimate or cite a verified procurement study.',
      confidence: 'medium',
    })),
    summary: 'Flagged 8 numeric and attribution claims for manual verification before distribution.',
  });
  console.log(
    `[CLAIMS_AUDIT_TOKENS] words=${wordCount} inputTokens=${typicalCtx.ok ? typicalCtx.estimatedTokens : 0} typicalOutputTokens=${estimateTokens(sampleOutputJson)}`
  );
});

test('7. token usage is recorded in db.models (total_tokens_in / total_tokens_out) via real callModel path', async () => {
  await resetDb();
  await loadKeyStore();
  const projectId = 'proj-audit-tokens';
  const { model } = await seedProjectBase(projectId, 'standard');
  const fo = makeFinalOutputRecord(projectId);
  await db.final_outputs.put(fo);

  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                items: [
                  {
                    quote: 'The program deployed 42 vessels by 2024',
                    kind: 'figure',
                    issue: 'unverifiable',
                    explanation: 'Verify vessel count.',
                    suggested_fix: 'Check official records.',
                    confidence: 'medium',
                  },
                ],
                summary: 'Token accounting check.',
              }),
            },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: 412,
          completion_tokens: 98,
          total_tokens: 510,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )) as typeof fetch;

  try {
    const audit = await runClaimsAudit(projectId, fo.id);
    assert.equal(audit.status, 'complete', `Unexpected fallback error: ${audit.error}`);
    const updatedModel = await db.models.get(model.id);
    assert.equal(updatedModel?.total_tokens_in, 412);
    assert.equal(updatedModel?.total_tokens_out, 98);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});

test('8. formatClaimsAuditText includes disclaimer & version; FinalOutputTab renders disclaimer, Automatic scan fallback, empty state, and Quick Run button', () => {
  const fallbackAudit: ClaimsAuditResult = {
    status: 'fallback',
    source: 'scan_only',
    generated_at: 4000,
    items: [
      {
        id: 'C-1',
        quote: 'The program deployed 42 vessels by 2024',
        kind: 'figure',
        issue: 'unverifiable',
        explanation: 'Automatic scan: please verify this statement.',
        suggested_fix: 'Verify against a reliable source.',
        confidence: 'low',
        from_scan: true,
      },
    ],
    summary: 'Automatic scan found 1 statement to verify.',
    error: 'Upstream 503 outage',
  };

  const txt = formatClaimsAuditText(fallbackAudit, 3);
  assert.ok(txt.includes(CLAIMS_AUDIT_DISCLAIMER));
  assert.ok(txt.includes('v3'));
  assert.ok(txt.includes('Automatic scan'));

  const baseProps = {
    projectId: 'proj-ui-audit',
    projectName: 'Coastal Radar Brief',
    runState: makeRunState('proj-ui-audit', 'quick'),
    ledger: [makeLedgerItem('proj-ui-audit')],
    rounds: [makeRound('proj-ui-audit')],
    modelSwaps: [],
    approvedReq: makeApprovedReq('proj-ui-audit'),
    collabTestMode: true,
    hasOrchestratorModel: true,
    onRefresh: async () => {},
  };

  const fallbackHtml = renderToStaticMarkup(
    React.createElement(FinalOutputTab, {
      ...baseProps,
      outputs: [makeFinalOutputRecord('proj-ui-audit', { claims_audit: fallbackAudit })],
    })
  );
  assert.ok(fallbackHtml.includes(CLAIMS_AUDIT_DISCLAIMER));
  assert.ok(fallbackHtml.includes('Claims to check (1)'));
  assert.ok(fallbackHtml.includes('Automatic scan'));
  assert.ok(fallbackHtml.includes('Retry'));
  assert.ok(fallbackHtml.includes('Copy list'));
  assert.ok(fallbackHtml.includes('Download claims list (.txt)'));

  const emptyAudit: ClaimsAuditResult = {
    status: 'complete',
    source: 'model',
    generated_at: 4500,
    items: [],
    summary: 'No concerns found.',
  };
  const emptyHtml = renderToStaticMarkup(
    React.createElement(FinalOutputTab, {
      ...baseProps,
      outputs: [makeFinalOutputRecord('proj-ui-audit', { claims_audit: emptyAudit })],
    })
  );
  assert.ok(emptyHtml.includes(CLAIMS_AUDIT_DISCLAIMER));
  assert.ok(emptyHtml.includes('Claims to check (0)'));
  assert.ok(emptyHtml.includes('No concerns flagged. This is not verification.'));

  const quickNoAuditHtml = renderToStaticMarkup(
    React.createElement(FinalOutputTab, {
      ...baseProps,
      outputs: [makeFinalOutputRecord('proj-ui-audit')],
    })
  );
  assert.ok(quickNoAuditHtml.includes('Run claims audit'));
  assert.ok(quickNoAuditHtml.includes(CLAIMS_AUDIT_DISCLAIMER));
});

test('9. ENGINE_RULES_VERSION is 16', () => {
  assert.equal(ENGINE_RULES_VERSION, 16);
});
