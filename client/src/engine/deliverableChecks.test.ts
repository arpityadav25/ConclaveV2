import 'fake-indexeddb/auto';
import fs from 'node:fs';
import path from 'node:path';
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

const {
  AUTO_CHECKS_NOTE,
  AUTO_CHECKS_PARAPHRASE_NOTE,
  checkLength,
  computeFinalOutputAutoChecks,
  countDeliverableWords,
  extractDeliverableBody,
  formatLengthCheckLine,
  parseLengthTarget,
  traceRequirementParts,
} = await import('./deliverableChecks');
const { CLAIMS_AUDIT_PROTOCOL } = await import('./prompts');
const { ENGINE_RULES_VERSION } = await import('./depth');
const { buildFinalOutputPartContext } = await import('./finalOutputLogic');
const { generateSingleFinalOutputPart } = await import('./finalOutputPipeline');
const {
  generateFinalOutput,
  regenerateFinalOutputPart,
  retryMissingFinalOutputParts,
} = await import('./finalOutput');
const {
  formatClaimsAuditText,
  parseAndValidateClaimsAudit,
  runClaimsAudit,
} = await import('./claimsAudit');
const { FinalOutputTab } = await import('@/pages/collaboration/FinalOutputTab');

const REPO_ROOT = process.cwd();
const FIXTURE_PATH = path.join(
  REPO_ROOT,
  'public/assets/aistudio/War-tactics_run-fixture_2026-12-22_9a054241.json'
);
const DELIVERABLE_PATH = path.join(
  REPO_ROOT,
  'public/assets/aistudio/War-tactics_final-deliverable_2026-12-22_1__52e7398d.txt'
);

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

function makeReqContent(overrides: Partial<RequirementsContent> = {}): RequirementsContent {
  return {
    project_overview: {
      project_name: 'Test Brief',
      objective: 'Analyze regional grid resilience.',
      problem: 'Lack of structured review.',
      intended_outcome: 'A clear brief on transmission upgrades.',
      ...(overrides.project_overview ?? {}),
    },
    final_output: {
      deliverable: 'Policy brief',
      structure: 'Executive summary, options, and recommendations.',
      format: 'Markdown',
      confirmed: true,
      ...(overrides.final_output ?? {}),
    },
    functional_requirements: overrides.functional_requirements ?? [],
    non_functional_requirements: overrides.non_functional_requirements ?? [],
    constraints: overrides.constraints ?? [],
    assumptions: overrides.assumptions ?? [],
    open_questions: overrides.open_questions ?? [],
    important_decisions: overrides.important_decisions ?? [],
  };
}

function makeReqRecord(projectId: string, content: RequirementsContent): RequirementRecord {
  return {
    id: `req-${projectId}`,
    project_id: projectId,
    version: 1,
    status: 'approved',
    content,
    created_at: 100,
    updated_at: 100,
    approved_at: 100,
  };
}

function makeProject(id: string): ProjectRecord {
  return {
    id,
    name: 'Length Gate Test',
    created_at: 100,
    updated_at: 100,
  };
}

function makeModel(id = 'model-1'): ModelRecord {
  return {
    id,
    display_name: 'Mock Model',
    provider_type: 'openai_compatible',
    base_url: 'https://mock.local',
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

function makeOrchestrator(projectId: string, modelId = 'model-1'): AgentRecord {
  return {
    id: `orch-${projectId}`,
    project_id: projectId,
    kind: 'orchestrator',
    name: 'Orchestrator',
    primary_tag: 'synthesizer',
    secondary_tags: [],
    position: 0,
    model_id: modelId,
    fallback_model_ids: [],
    fallback_mode: 'manual',
    created_at: 100,
    updated_at: 100,
  };
}

function makeRunState(
  projectId: string,
  depth: CollabRunRecord['depth'] = 'standard'
): CollabRunRecord {
  return {
    project_id: projectId,
    status: 'ended',
    depth,
    min_rounds: depth === 'deep' ? 4 : 2,
    max_rounds: depth === 'quick' ? 2 : 6,
    current_round: 2,
    current_agent_id: null,
    current_agent_name: null,
    deadlocked_objection_ids: [],
    skipped_agents: [],
    test_mode: false,
    test_scenario: null,
    tokens_in: 100,
    tokens_out: 100,
    end_reason: 'early_exit',
    end_explanation: 'All items converged.',
    engine_rules_version: ENGINE_RULES_VERSION,
    approved_requirements_id: `req-${projectId}`,
    approved_requirements_version: 1,
    paused_error: null,
    pause_requested: false,
    swap_count: 0,
    started_at: 100,
    ended_at: 200,
    updated_at: 200,
  };
}

function makeLedgerItem(projectId: string): LedgerItemRecord {
  return {
    id: 'P-001',
    project_id: projectId,
    type: 'proposal',
    text: 'Structure the brief around coastal transmission corridors and reliability.',
    author_agent: 'agent-1',
    author_name: 'Analyst',
    round: 1,
    severity: null,
    status: 'accepted',
    created_at: 100,
    updated_round: 1,
  };
}

function makeRound(projectId: string): RoundRecord {
  return {
    id: `${projectId}:r1`,
    project_id: projectId,
    number: 1,
    summary: 'Aligned on structure and scope.',
    outcome: 'early_exit',
    status: 'complete',
    step: 'complete',
    end_reason: 'early_exit',
    max_rounds: 6,
    skipped_agents: [],
    next_agent_position: 0,
    agent_outputs: [],
    started_at: 100,
    completed_at: 150,
  };
}

function makeWords(count: number, seedWord = 'analysis'): string {
  return Array.from({ length: count }, (_, idx) => (idx === 0 ? '# Heading\n\n' : '') + seedWord).join(' ');
}

function makeCallResult(text: string, overrides: Partial<CallModelResult> = {}): CallModelResult {
  return {
    text,
    usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
    modelId: 'mock-v1',
    modelDisplayName: 'Mock Model',
    latencyMs: 10,
    error: null,
    ...overrides,
  };
}

test('1. parseLengthTarget recognizes approx, range, max, min, search order, and unparsed', () => {
  assert.deepEqual(
    parseLengthTarget(
      makeReqContent({ final_output: { deliverable: 'Report', structure: 'About 1,500 words.', format: 'md', confirmed: true } })
    ),
    { kind: 'approx', target: 1500, min: 1200, max: 1800, source: 'About 1,500 words.' }
  );

  const tilde = parseLengthTarget(makeReqContent({ constraints: ['~1,500 words total'] }));
  assert.equal(tilde?.kind, 'approx');
  assert.equal(tilde?.target, 1500);
  assert.equal(tilde?.min, 1200);
  assert.equal(tilde?.max, 1800);

  const hyphenWord = parseLengthTarget(
    makeReqContent({
      project_overview: {
        project_name: 'X',
        objective: 'O',
        problem: 'P',
        intended_outcome: 'A clear 1500-word report on solar storage.',
      },
    })
  );
  assert.equal(hyphenWord?.kind, 'approx');
  assert.equal(hyphenWord?.target, 1500);

  const rangeTo = parseLengthTarget(makeReqContent({ constraints: ['1,500 to 1,800 words'] }));
  assert.equal(rangeTo?.kind, 'range');
  assert.equal(rangeTo?.min, 1350);
  assert.equal(rangeTo?.max, 1980);

  const rangeBetween = parseLengthTarget(makeReqContent({ constraints: ['between 900 and 1,100 words'] }));
  assert.equal(rangeBetween?.kind, 'range');
  assert.equal(rangeBetween?.min, 810);
  assert.equal(rangeBetween?.max, 1210);

  const maxNoMore = parseLengthTarget(makeReqContent({ constraints: ['no more than 800 words'] }));
  assert.equal(maxNoMore?.kind, 'max');
  assert.equal(maxNoMore?.max, 800);
  assert.equal(maxNoMore?.min, undefined);

  const maxUpTo = parseLengthTarget(makeReqContent({ constraints: ['up to 650 words'] }));
  assert.equal(maxUpTo?.kind, 'max');
  assert.equal(maxUpTo?.max, 650);

  const maxUnder = parseLengthTarget(makeReqContent({ constraints: ['under 500 words'] }));
  assert.equal(maxUnder?.kind, 'max');
  assert.equal(maxUnder?.max, 500);

  const minAtLeast = parseLengthTarget(makeReqContent({ constraints: ['at least 2,000 words'] }));
  assert.equal(minAtLeast?.kind, 'min');
  assert.equal(minAtLeast?.min, 2000);
  assert.equal(minAtLeast?.max, undefined);

  const minWord = parseLengthTarget(makeReqContent({ constraints: ['minimum 1,200 words'] }));
  assert.equal(minWord?.kind, 'min');
  assert.equal(minWord?.min, 1200);

  // Search order: structure > constraints > intended_outcome
  const ordered = parseLengthTarget(
    makeReqContent({
      final_output: { deliverable: 'Report', structure: 'approximately 1,000 words', format: 'md', confirmed: true },
      constraints: ['at least 2,000 words'],
      project_overview: {
        project_name: 'X',
        objective: 'O',
        problem: 'P',
        intended_outcome: 'A 3,000-word report',
      },
    })
  );
  assert.equal(ordered?.target, 1000);

  // Unparsed: unrelated numbers must NOT be guessed as word counts
  assert.equal(
    parseLengthTarget(
      makeReqContent({
        final_output: { deliverable: 'Report', structure: '4 sections with 3 charts', format: 'md', confirmed: true },
        constraints: ['Complete by 2026', 'Include 5 examples'],
        project_overview: {
          project_name: 'X',
          objective: 'O',
          problem: 'P',
          intended_outcome: 'Deliver 2 options for review.',
        },
      })
    ),
    null
  );
});

test('2. countDeliverableWords excludes unconfirmed notice, Caveats section, and export banner while counting headings', () => {
  const sample = [
    'Unconfirmed requirements notice: 1 unconfirmed assumption remains in the requirements.',
    '',
    '# Main Title',
    '',
    '## Section One',
    'Alpha beta gamma delta epsilon.',
    '',
    '## Caveats',
    '- Proposed change not applied: needs approval for extra appendix words.',
  ].join('\n');

  // Body words: Main(1) Title(2) Section(3) One(4) Alpha(5) beta(6) gamma(7) delta(8) epsilon(9)
  assert.equal(countDeliverableWords(sample), 9);

  const req = makeReqContent({ constraints: ['no more than 5 words'] });
  const checked = checkLength(req, sample);
  assert.equal(checked.status, 'long');
  assert.equal(checked.actual, 9);

  const unparsedCheck = checkLength(makeReqContent(), sample);
  assert.equal(unparsedCheck.status, 'unparsed');
  assert.equal(unparsedCheck.actual, 9);
});

test('3. attached real fixture and deliverable produce accurate length check and traceability result', () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
  const deliverable = fs.readFileSync(DELIVERABLE_PATH, 'utf8');
  const reqContent: RequirementsContent = fixture.requirements.content;

  const target = parseLengthTarget(reqContent);
  assert.ok(target);
  assert.equal(target.kind, 'approx');
  assert.equal(target.target, 1500);
  assert.equal(target.min, 1200);
  assert.equal(target.max, 1800);
  assert.equal(target.source, reqContent.final_output?.structure);

  const lengthResult = checkLength(reqContent, deliverable);
  assert.equal(lengthResult.status, 'short');

  // Independent whitespace word count of the extracted body (excluding pure === / --- rule lines)
  const body = extractDeliverableBody(deliverable);
  const independentCount = body
    .split('\n')
    .filter((l) => !/^\s*[-=]{3,}\s*$/.test(l))
    .join(' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;

  const diffRatio = Math.abs(lengthResult.actual - independentCount) / independentCount;
  assert.ok(
    diffRatio <= 0.05,
    `Word count mismatch: checkLength=${lengthResult.actual}, independent=${independentCount}`
  );
  assert.ok(lengthResult.actual >= 850 && lengthResult.actual <= 960);

  const trace = traceRequirementParts(reqContent, deliverable);
  assert.ok(trace.length >= 6);
  const lengthParts = trace.filter((p) => p.status === 'length');
  assert.equal(lengthParts.length, 1);
  assert.match(lengthParts[0].label, /Target length/i);
  assert.ok(trace.some((p) => p.status === 'found'));
});

test('4. buildFinalOutputPartContext includes explicit length line for architecture in both modes and omits when unparsed', () => {
  const reqWithTarget = makeReqRecord(
    'p1',
    makeReqContent({
      final_output: {
        deliverable: 'Report',
        structure: 'Executive summary and outlook; approximately 1,500 words.',
        format: 'docx',
        confirmed: true,
      },
    })
  );
  const reqWithoutTarget = makeReqRecord('p2', makeReqContent());

  const makeCtx = (
    part: 'architecture' | 'unresolved_tradeoffs',
    mode: 'document' | 'software_build',
    approvedReq: RequirementRecord
  ) => {
    const res = buildFinalOutputPartContext({
      part,
      mode,
      orchestrator: makeOrchestrator('p1'),
      orchestratorPrompt: 'System',
      projectName: 'Length Prompt Test',
      approvedReq,
      ledger: [makeLedgerItem('p1')],
      rounds: [makeRound('p1')],
      runState: makeRunState('p1', 'standard'),
      contextWindow: 32_000,
    });
    assert.equal(res.ok, true);
    if (!res.ok) return '';
    return res.messages.find((m) => m.role === 'system')?.content ?? '';
  };

  const expected =
    'Length: write about 1,500 words (accept 1,200 to 1,800). Distribute the words across the required sections.';
  assert.ok(makeCtx('architecture', 'document', reqWithTarget).includes(expected));
  assert.ok(makeCtx('architecture', 'software_build', reqWithTarget).includes(expected));
  assert.ok(!makeCtx('architecture', 'document', reqWithoutTarget).includes('Length: write '));
  assert.ok(!makeCtx('unresolved_tradeoffs', 'document', reqWithTarget).includes('Length: write '));
});

test('5. generateSingleFinalOutputPart retries once on short/long with measured count, skips when ok/unparsed/truncated, and keeps text after final attempt', async () => {
  const req = makeReqRecord('proj-len', makeReqContent({ constraints: ['approximately 200 words'] }));
  const baseInput = {
    projectName: 'Length Retry',
    orchestrator: makeOrchestrator('proj-len'),
    orchestratorModel: makeModel(),
    orchestratorPrompt: 'System',
    approvedReq: req,
    ledger: [makeLedgerItem('proj-len')],
    rounds: [makeRound('proj-len')],
    runState: makeRunState('proj-len', 'standard'),
    testMode: false,
    part: 'architecture' as const,
    mode: 'document' as const,
  };

  // Short -> retries once with measured count -> second attempt OK
  const promptsSeen: string[] = [];
  let attempt = 0;
  const retryOk = await generateSingleFinalOutputPart({
    ...baseInput,
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async (_modelId, messages) => {
          attempt += 1;
          promptsSeen.push(messages.map((m) => m.content).join('\n'));
          if (attempt === 1) return makeCallResult(makeWords(80));
          return makeCallResult(makeWords(200), {
            usage: { inputTokens: 150, outputTokens: 90, totalTokens: 240 },
          });
        },
      },
    },
  });
  assert.equal(retryOk.ok, true);
  assert.equal(attempt, 2);
  assert.match(promptsSeen[1], /previous draft was 81 words; the target is about 200 \(160 to 240\)/i);
  assert.equal(retryOk.tokensIn, 250);
  assert.equal(retryOk.tokensOut, 140);
  assert.equal(retryOk.warnings.length, 0);

  // Still short after retry -> keeps text, does not fail, records warning
  attempt = 0;
  const stillShort = await generateSingleFinalOutputPart({
    ...baseInput,
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async () => {
          attempt += 1;
          return makeCallResult(makeWords(60));
        },
      },
    },
  });
  assert.equal(stillShort.ok, true);
  assert.equal(attempt, 2);
  assert.ok(stillShort.warnings.some((w) => w.includes('remained short')));

  // Truncated -> NEVER triggers length retry (only inner truncation retries may run)
  attempt = 0;
  const truncatedPrompts: string[] = [];
  const truncated = await generateSingleFinalOutputPart({
    ...baseInput,
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async (_modelId, messages) => {
          attempt += 1;
          truncatedPrompts.push(messages.map((m) => m.content).join('\n'));
          return makeCallResult(makeWords(50), { truncated: true });
        },
      },
    },
  });
  assert.equal(truncated.ok, true);
  assert.ok(truncatedPrompts.every((p) => !/previous draft was/i.test(p)));
  assert.ok(truncated.warnings.some((w) => w.includes('remained short')));

  // Unparsed -> never retries length
  attempt = 0;
  const unparsed = await generateSingleFinalOutputPart({
    ...baseInput,
    approvedReq: makeReqRecord('proj-len', makeReqContent()),
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async () => {
          attempt += 1;
          return makeCallResult(makeWords(25));
        },
      },
    },
  });
  assert.equal(unparsed.ok, true);
  assert.equal(attempt, 1);
});

test('6. auto_checks persists on complete across generate, regenerate, retryMissing (including Quick), and recomputes on runClaimsAudit', async () => {
  await resetDb();
  const projectId = 'proj-auto';
  const req = makeReqRecord(
    projectId,
    makeReqContent({
      functional_requirements: ['Analyze coastal radar coverage and maritime patrols.'],
      constraints: ['approximately 50 words'],
    })
  );
  await Promise.all([
    db.projects.put(makeProject(projectId)),
    db.requirements.put(req),
    db.models.put(makeModel('m1')),
    db.agents.put(makeOrchestrator(projectId, 'm1')),
    db.ledger_items.put(makeLedgerItem(projectId)),
    db.rounds.put(makeRound(projectId)),
    db.settings.put({
      key: collabRunSettingKey(projectId),
      value: JSON.stringify(makeRunState(projectId, 'quick')),
      updated_at: 200,
    }),
    db.settings.put({
      key: SETTING_KEYS.COLLAB_TEST_MODE,
      value: 'true',
      updated_at: 200,
    }),
  ]);

  const generated = await generateFinalOutput(
    projectId,
    {},
    {
      now: () => 1000,
      callAgentModelDeps: {
        loadModels: async () => [makeModel('m1')],
        hasModelKey: () => true,
        invokeModel: async () =>
          makeCallResult(
            'Coastal radar coverage supports maritime patrols and transmission reliability (P-001). ' +
              makeWords(40, 'coverage')
          ),
      },
    },
    { mode: 'document' }
  );
  assert.equal(generated.status, 'complete');
  assert.ok(generated.auto_checks);
  assert.equal(generated.auto_checks.length.status, 'ok');
  assert.equal(generated.auto_checks.ids.removed, 1);
  assert.equal(generated.auto_checks.ids.remaining, 0);

  const saved = await db.final_outputs.get(generated.id);
  assert.ok(saved?.auto_checks);
  assert.equal(saved.auto_checks.ids.removed, 1);

  // Re-run via regenerateFinalOutputPart
  const regen = await regenerateFinalOutputPart(projectId, generated.id, 'unresolved_tradeoffs', {}, {
    now: () => 2000,
    callAgentModelDeps: {
      loadModels: async () => [makeModel('m1')],
      hasModelKey: () => true,
      invokeModel: async () => makeCallResult('No unresolved tradeoffs remain.'),
    },
  });
  assert.equal(regen.status, 'complete');
  assert.equal(regen.auto_checks?.generated_at, 2000);

  // Retry missing part reaching complete
  const partialRec: FinalOutputRecord = {
    ...regen,
    id: 'out-partial-missing',
    version: 3,
    development_prompt: '',
    status: 'partial',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'failed',
    },
    auto_checks: undefined,
  };
  await db.final_outputs.put(partialRec);
  const retried = await retryMissingFinalOutputParts(projectId, partialRec.id, {}, {
    now: () => 3000,
    callAgentModelDeps: {
      loadModels: async () => [makeModel('m1')],
      hasModelKey: () => true,
      invokeModel: async () => makeCallResult('Notes for creator are complete.'),
    },
  });
  assert.equal(retried.status, 'complete');
  assert.equal(retried.auto_checks?.generated_at, 3000);

  // runClaimsAudit recomputes and persists auto_checks even in fallback/Quick
  await runClaimsAudit(
    projectId,
    retried.id,
    {},
    {
      now: () => 4000,
      callAgentModelDeps: {
        loadModels: async () => [makeModel('m1')],
        hasModelKey: () => true,
        invokeModel: async () => ({
          text: '',
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          modelId: 'mock-v1',
          modelDisplayName: 'Mock Model',
          latencyMs: 5,
          error: { type: 'network_error', message: 'Simulated outage', status: 503 },
        }),
      },
    }
  );
  const afterAudit = await db.final_outputs.get(retried.id);
  assert.equal(afterAudit?.auto_checks?.generated_at, 4000);
  assert.equal(afterAudit?.auto_checks?.ids.removed, 1);
  assert.equal(afterAudit?.claims_audit?.status, 'fallback');
});

test('7. FinalOutputTab renders Automatic checks above model items and formatClaimsAuditText includes them', () => {
  const autoChecks = computeFinalOutputAutoChecks(
    {
      architecture: 'Coastal radar coverage supports regional policy brief.',
      source: {
        mode: 'document',
        end_reason: 'early_exit',
        rounds: 2,
        ledger_counts: {
          by_type: { decision: 0, open_issue: 0, proposal: 1, objection: 0 },
          by_status: { accepted: 1 },
          total: 1,
        },
        models_used: {},
        unresolved_ids: [],
        sanitized_ids: { architecture: ['P-001', 'P-002'] },
        remaining_ids: { architecture: ['O-003'] },
      },
    },
    makeReqContent({
      final_output: { deliverable: 'Policy brief', structure: 'approximately 1,500 words', format: 'md', confirmed: true },
      functional_requirements: ['Include submarine acoustic benchmarks and satellite charts.'],
      constraints: ['approximately 1,500 words'],
    }),
    5000
  );

  const audit: ClaimsAuditResult = {
    status: 'complete',
    source: 'model',
    generated_at: 5000,
    items: [
      {
        id: 'C-1',
        quote: 'Coastal radar coverage supports regional policy brief.',
        kind: 'strategic_claim',
        issue: 'overstated',
        explanation: 'Could be softened slightly.',
        suggested_fix: 'Soften the wording to reflect available coverage.',
        confidence: 'medium',
      },
    ],
    summary: 'One item to review.',
  };

  const exported = formatClaimsAuditText(audit, 2, autoChecks);
  assert.ok(exported.includes('Automatic checks'));
  assert.ok(exported.includes(AUTO_CHECKS_NOTE));
  assert.ok(exported.includes(formatLengthCheckLine(autoChecks.length)));
  assert.ok(exported.includes('Ledger ids: 2 removed, 1 remaining in text'));
  assert.ok(exported.includes(AUTO_CHECKS_PARAPHRASE_NOTE));

  // Backward compatible without autoChecks
  const withoutAuto = formatClaimsAuditText(audit, 2);
  assert.ok(!withoutAuto.includes('Automatic checks'));

  const record: FinalOutputRecord = {
    id: 'out-ssr',
    project_id: 'proj-ssr',
    version: 2,
    mode: 'document',
    architecture: 'Coastal radar coverage supports regional policy brief.',
    unresolved_tradeoffs: 'None.',
    development_prompt: 'None.',
    created_at: 5000,
    edited_at: null,
    source: {
      mode: 'document',
      end_reason: 'early_exit',
      rounds: 2,
      ledger_counts: {
        by_type: { decision: 0, open_issue: 0, proposal: 1, objection: 0 },
        by_status: { accepted: 1 },
        total: 1,
      },
      models_used: {},
      unresolved_ids: [],
      sanitized_ids: { architecture: ['P-001', 'P-002'] },
      remaining_ids: { architecture: ['O-003'] },
    },
    status: 'complete',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'complete',
    },
    claims_audit: audit,
    auto_checks: autoChecks,
  };

  const html = renderToStaticMarkup(
    React.createElement(FinalOutputTab, {
      projectId: 'proj-ssr',
      projectName: 'SSR Test',
      runState: makeRunState('proj-ssr', 'standard'),
      ledger: [makeLedgerItem('proj-ssr')],
      rounds: [makeRound('proj-ssr')],
      modelSwaps: [],
      outputs: [record],
      approvedReq: makeReqRecord('proj-ssr', makeReqContent()),
      collabTestMode: true,
      hasOrchestratorModel: true,
      onRefresh: async () => {},
    })
  );

  const cardIdx = html.indexOf('aria-label="Claims to check"');
  const autoIdx = html.indexOf('Automatic checks', cardIdx);
  const itemIdx = html.indexOf('Soften the wording to reflect available coverage.', cardIdx);
  assert.ok(cardIdx > -1);
  assert.ok(autoIdx > cardIdx);
  assert.ok(itemIdx > autoIdx, 'Automatic checks block must appear above model items');
  assert.ok(html.includes(AUTO_CHECKS_NOTE));
  assert.ok(html.includes('2 removed, 1 remaining in text'));
  assert.ok(html.includes('short'));
  assert.ok(html.includes('submarine acoustic benchmarks'));
  assert.ok(html.includes(AUTO_CHECKS_PARAPHRASE_NOTE));
});

test('8. CLAIMS_AUDIT_PROTOCOL excludes automatic checks and parseAndValidateClaimsAudit replaces short suggested_fix', () => {
  assert.ok(
    CLAIMS_AUDIT_PROTOCOL.includes(
      'Do not report ledger ids, word count or missing requirement parts; automatic checks cover those. Each suggested_fix must be one full sentence.'
    )
  );

  const deliverable = 'The fleet grew by 40 percent in 2023 and dominates the entire region.';
  const raw = JSON.stringify({
    items: [
      {
        quote: 'The fleet grew by 40 percent in 2023',
        kind: 'percentage',
        issue: 'invented_precision',
        explanation: 'Exact growth figure lacks a cited source.',
        suggested_fix: 'Soften it',
        confidence: 'medium',
      },
      {
        quote: 'dominates the entire region',
        kind: 'strategic_claim',
        issue: 'overstated',
        explanation: 'Absolute claim overstates certainty.',
        suggested_fix: 'Soften',
        confidence: 'low',
      },
    ],
    summary: 'Two items to verify.',
  });

  const parsed = parseAndValidateClaimsAudit(raw, deliverable);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.items.length, 2);

  const invented = parsed.items.find((i) => i.issue === 'invented_precision');
  const overstated = parsed.items.find((i) => i.issue === 'overstated');
  assert.ok(invented && invented.suggested_fix.length >= 12);
  assert.ok(overstated && overstated.suggested_fix === 'Soften the wording or label it as approximate.');
});

test('9. ENGINE_RULES_VERSION is 15', () => {
  assert.equal(ENGINE_RULES_VERSION, 15);
});

test('10. parseLengthTarget ignores words-per-minute pacing ranges and selects total word budget', () => {
  const target = parseLengthTarget(
    makeReqContent({
      final_output: {
        deliverable: 'YouTube voiceover-only script',
        structure: '10-minute runtime covering history and modern attitudes.',
        format: 'plain text',
        confirmed: true,
      },
    }),
    [
      {
        id: 'P-002',
        type: 'proposal',
        status: 'accepted',
        round: 1,
        updated_round: 1,
        created_at: 1,
        text: 'Establish a target word budget of 130 to 150 words per minute across all four script movements to align with the 1,300 to 1,500 word illustrative planning guideline.',
      },
    ]
  );
  assert.ok(target);
  assert.equal(target.kind, 'range');
  assert.equal(target.min, 1170);
  assert.equal(target.max, 1650);
  assert.equal(target.source_label, 'ledger P-002');
});
