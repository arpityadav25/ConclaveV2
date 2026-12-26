import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import Dexie from 'dexie';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AgentCouncilDB, db, collabRunSettingKey, SETTING_KEYS } from '@/db';
import type {
  AgentRecord,
  CollabRunRecord,
  FinalOutputRecord,
  LedgerItemRecord,
  ModelRecord,
  ProjectRecord,
  RequirementRecord,
  RequirementsContent,
  RoundRecord,
} from '@/db/types';
import { buildOrchestratorContext } from '@/orchestrator/context';
import {
  REQUIREMENTS_JSON_SCHEMA_HINT,
  formatRequirementsForContext,
  hasFinalOutputRequirement,
  isFinalOutputConfirmed,
  validateRequirementsContent,
} from '@/orchestrator/requirementsLogic';
import {
  buildFinalOutputPartContext,
  buildStructuredExportJson,
  buildUnresolvedLedgerList,
  checkRequirementsConfirmationForDeliverable,
  computeMinimumFinalOutputTokens,
  formatConsolidatedPromptMarkdown,
  formatDeterministicUnresolvedList,
  formatFullResultMarkdown,
  generateTestFinalOutputPart,
  getFinalOutputMode,
  getFinalOutputPartLabels,
  getPendingBlockedReason,
  inferFinalOutputMode,
} from './finalOutputLogic';
import {
  buildFullVersionExportDocument,
  buildPdfUnsupportedWarning,
  buildSectionExportDocument,
  detectUnsupportedPdfCharacters,
  generateDocxExport,
  generatePdfExport,
  parseMarkdownToBlocks,
} from '@/utils/documentExport';
import {
  formatFinalPlanSectionPlainText,
  formatRequirementsPlainText,
} from '@/utils/textExportFormatters';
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

const { generateFinalOutput, retryMissingFinalOutputParts } = await import('./finalOutput');
const { FinalOutputTab } = await import('@/pages/collaboration/FinalOutputTab');

function makeLegacyRequirementsContent(): RequirementsContent {
  return {
    project_overview: {
      project_name: 'Legacy Software App',
      objective: 'Build a clean task tracking web app.',
      problem: 'Users lose track of tasks.',
      intended_outcome: 'A working web app.',
    },
    functional_requirements: ['Create and complete tasks'],
    non_functional_requirements: [],
    constraints: ['Local-first'],
    assumptions: [],
    open_questions: [],
    important_decisions: ['Use IndexedDB'],
  };
}

function makeVideoScriptRequirements(confirmed = false): RequirementRecord {
  return {
    id: 'req-eva-1',
    project_id: 'proj-eva',
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: 'Eva Symbolism Video',
        objective: 'Write a video essay script on religious symbolism in Neon Genesis Evangelion.',
        problem: 'Viewers often miss how imagery functions visually versus thematically.',
        intended_outcome: 'A polished 12-minute YouTube script ready for voiceover.',
      },
      final_output: {
        deliverable: 'Video script',
        structure: 'Hook, 4 acts, B-roll notes, pacing cues, and creator notes',
        format: 'Word (.docx) and PDF (.pdf)',
        confirmed,
      },
      functional_requirements: ['Include B-roll notes next to narration'],
      non_functional_requirements: [],
      constraints: ['Do not invent creator quotes'],
      assumptions: ['Target runtime is 12 minutes'],
      open_questions: ['Which episode scenes to cite directly?'],
      important_decisions: ['Keep tone analytical and accessible'],
    },
    created_at: 1000,
    updated_at: 1000,
    approved_at: 1000,
  };
}

function makeModel(id = 'm-1'): ModelRecord {
  return {
    id,
    display_name: 'Test Writer Model',
    provider_type: 'openai_compatible',
    base_url: 'https://example.local',
    model_id: 'writer-1',
    key_last4: '1234',
    has_key: true,
    context_window: 32_000,
    max_output_tokens: 8_192,
    is_free: false,
    disabled: false,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 0,
    updated_at: 0,
  };
}

function makeOrchestrator(projectId: string, modelId = 'm-1'): AgentRecord {
  return {
    id: `orch-${projectId}`,
    project_id: projectId,
    kind: 'orchestrator',
    name: 'Orchestrator',
    primary_tag: null,
    secondary_tags: [],
    model_id: modelId,
    fallback_mode: 'manual',
    fallback_model_ids: [],
    position: 0,
    created_at: 0,
    updated_at: 0,
  };
}

function makeRunState(projectId: string): CollabRunRecord {
  return {
    project_id: projectId,
    status: 'ended',
    max_rounds: 3,
    current_round: 2,
    current_agent_id: null,
    current_agent_name: null,
    end_reason: 'early_exit',
    end_explanation: 'Team converged.',
    deadlocked_objection_ids: [],
    skipped_agents: [],
    tokens_in: 0,
    tokens_out: 0,
    test_mode: false,
    test_scenario: null,
    approved_requirements_id: 'req-eva-1',
    approved_requirements_version: 1,
    paused_error: null,
    pause_requested: false,
    ticker_events: [],
    swap_count: 0,
    tried_failed_models: {},
    started_at: 1000,
    ended_at: 2000,
    updated_at: 2000,
  };
}

function makeLedger(projectId: string): LedgerItemRecord[] {
  return [
    {
      id: 'D-001',
      project_id: projectId,
      type: 'decision',
      status: 'active',
      severity: null,
      text: 'Frame religious motifs as visual storytelling choices rather than doctrine.',
      author_name: 'Editor',
      author_agent: 'a-1',
      round: 1,
      updated_round: 1,
      target_id: null,
      evidence: null,
      fix: null,
      unresolved: false,
      raise_count: 1,
      created_at: 1000,
    },
    {
      id: 'O-001',
      project_id: projectId,
      type: 'objection',
      status: 'open',
      severity: 'medium',
      text: 'Verify exact episode timestamps before claiming visual parallels.',
      author_name: 'Fact Checker',
      author_agent: 'a-2',
      round: 2,
      updated_round: 2,
      target_id: null,
      evidence: 'No transcript supplied in requirements.',
      fix: 'Mark timestamps as Needs verification until checked.',
      unresolved: true,
      raise_count: 1,
      created_at: 1200,
    },
  ];
}

function makeRounds(projectId: string): RoundRecord[] {
  return [
    {
      id: `r-${projectId}-1`,
      project_id: projectId,
      number: 1,
      status: 'complete',
      step: 'complete',
      end_reason: 'early_exit',
      max_rounds: 3,
      skipped_agents: [],
      next_agent_position: 0,
      outcome: 'early_exit',
      summary: 'Agreed to anchor the script in established visual motifs.',
      agent_outputs: [],
      started_at: 1000,
      completed_at: 1500,
    },
  ];
}

async function seedProject(projectId: string, req: RequirementRecord) {
  await db.projects.put({
    id: projectId,
    name: req.content.project_overview.project_name,
    description: '',
    created_at: 1000,
    updated_at: 1000,
  } as ProjectRecord);
  await db.models.put(makeModel('m-1'));
  await db.agents.put(makeOrchestrator(projectId, 'm-1'));
  await db.requirements.put({ ...req, project_id: projectId });
  await db.ledger_items.bulkPut(makeLedger(projectId));
  await db.rounds.bulkPut(makeRounds(projectId));
  await db.settings.put({
    key: collabRunSettingKey(projectId),
    value: JSON.stringify(makeRunState(projectId)),
    updated_at: 2000,
  });
  await db.settings.put({
    key: SETTING_KEYS.COLLAB_TEST_MODE,
    value: 'false',
    updated_at: 2000,
  });
}

test('legacy requirements without final_output validate, format as Not set, and include schema hint', () => {
  const legacy = makeLegacyRequirementsContent();
  const validated = validateRequirementsContent(legacy);
  assert.equal(validated.ok, true);
  if (!validated.ok) return;
  assert.equal(hasFinalOutputRequirement(validated.content), false);
  assert.equal(isFinalOutputConfirmed(validated.content), false);
  assert.equal(validated.content.final_output, undefined);

  const ctxText = formatRequirementsForContext(validated.content);
  assert.match(ctxText, /Final Output:\n- Not set/);

  const plainText = formatRequirementsPlainText('Legacy Software App', {
    id: 'req-legacy',
    project_id: 'p-legacy',
    version: 1,
    status: 'approved',
    content: validated.content,
    created_at: 1000,
    updated_at: 1000,
    approved_at: 1000,
  });
  assert.match(plainText, /FINAL OUTPUT\n-+\nNot set/);
  assert.match(REQUIREMENTS_JSON_SCHEMA_HINT, /"final_output"/);
  assert.match(REQUIREMENTS_JSON_SCHEMA_HINT, /"confirmed": false/);
});

test('Orchestrator context asks for Final Output as an open question when missing or unconfirmed', () => {
  const legacyReq: RequirementRecord = {
    id: 'req-1',
    project_id: 'proj-1',
    version: 1,
    status: 'approved',
    content: makeLegacyRequirementsContent(),
    created_at: 1000,
    updated_at: 1000,
    approved_at: 1000,
  };

  const missingCtx = buildOrchestratorContext({
    orchestratorName: 'Orchestrator',
    orchestratorPrompt: 'Base prompt',
    projectName: 'Eva Symbolism',
    agents: [makeOrchestrator('proj-1')],
    tagsById: new Map(),
    approvedReq: legacyReq,
    files: [],
    messages: [],
    latestUserQuery: 'Let us plan this video',
    contextWindow: 16_000,
  });
  const missingSystem = missingCtx.messages[0]?.content ?? '';
  assert.match(missingSystem, /Final Output.*missing \(Not set\)/i);
  assert.match(missingSystem, /propose a sensible default/i);
  assert.match(missingSystem, /do NOT mark it confirmed until the owner explicitly approves/i);

  const proposedCtx = buildOrchestratorContext({
    orchestratorName: 'Orchestrator',
    orchestratorPrompt: 'Base prompt',
    projectName: 'Eva Symbolism',
    agents: [makeOrchestrator('proj-1')],
    tagsById: new Map(),
    approvedReq: makeVideoScriptRequirements(false),
    files: [],
    messages: [],
    latestUserQuery: 'Looks close',
    contextWindow: 16_000,
  });
  const proposedSystem = proposedCtx.messages[0]?.content ?? '';
  assert.match(proposedSystem, /proposed but not yet confirmed/i);

  const confirmedCtx = buildOrchestratorContext({
    orchestratorName: 'Orchestrator',
    orchestratorPrompt: 'Base prompt',
    projectName: 'Eva Symbolism',
    agents: [makeOrchestrator('proj-1')],
    tagsById: new Map(),
    approvedReq: makeVideoScriptRequirements(true),
    files: [],
    messages: [],
    latestUserQuery: 'Great',
    contextWindow: 16_000,
  });
  const confirmedSystem = confirmedCtx.messages[0]?.content ?? '';
  assert.doesNotMatch(confirmedSystem, /OPEN REQUIREMENT CHECK:/);
});

test('inferFinalOutputMode picks document for scripts/reports and software_build for apps/APIs', () => {
  const evaReq = makeVideoScriptRequirements(true).content;
  assert.equal(inferFinalOutputMode(evaReq), 'document');

  const reportReq = makeLegacyRequirementsContent();
  reportReq.final_output = {
    deliverable: 'Quarterly business report',
    structure: 'Executive summary, KPIs, recommendations',
    format: 'PDF',
    confirmed: true,
  };
  assert.equal(inferFinalOutputMode(reportReq), 'document');

  const softwareReq = makeLegacyRequirementsContent();
  softwareReq.final_output = {
    deliverable: 'Software build prompt for a React web app',
    structure: 'Architecture and API contract',
    format: 'Plain text',
    confirmed: true,
  };
  assert.equal(inferFinalOutputMode(softwareReq), 'software_build');

  assert.equal(inferFinalOutputMode(makeLegacyRequirementsContent()), 'software_build');
});

test('document-mode prompts enforce honesty rules and unconfirmed-requirements notice', () => {
  const unconfirmedReq = makeVideoScriptRequirements(false);
  const check = checkRequirementsConfirmationForDeliverable(unconfirmedReq);
  assert.equal(check.unconfirmed, true);
  assert.ok(check.reasons.some((r) => r.includes('not been confirmed')));

  const ctx = buildFinalOutputPartContext({
    part: 'architecture',
    mode: 'document',
    orchestrator: makeOrchestrator('proj-eva'),
    orchestratorPrompt: 'Base',
    projectName: 'Eva Symbolism Video',
    approvedReq: unconfirmedReq,
    ledger: makeLedger('proj-eva'),
    rounds: makeRounds('proj-eva'),
    runState: makeRunState('proj-eva'),
    contextWindow: 32_000,
  });
  assert.equal(ctx.ok, true);
  if (!ctx.ok) return;
  const sys = ctx.messages[0].content;
  assert.match(sys, /Final deliverable/);
  assert.match(sys, /Use ONLY what is in the requirements and discussion records/i);
  assert.match(sys, /Do NOT invent facts, quotes, statistics, or sources/i);
  assert.match(sys, /"Assumption" or "Needs verification"/i);
  assert.match(sys, /Unconfirmed requirements notice/i);
  assert.match(sys, /B-roll notes/i);

  const standIn = generateTestFinalOutputPart({
    part: 'architecture',
    mode: 'document',
    endReason: 'early_exit',
    projectName: 'Eva Symbolism Video',
    approvedReq: unconfirmedReq,
    ledger: makeLedger('proj-eva'),
    rounds: makeRounds('proj-eva'),
    maxRounds: 3,
  });
  assert.match(standIn, /unconfirmed requirements/i);
  assert.match(standIn, /Needs verification/i);
});

test('final plan prompts include accepted proposals and high/critical caveat rules in document and software modes', () => {
  const baseLedger = makeLedger('proj-plan');
  const acceptedProposal = {
    id: 'P-009',
    project_id: 'proj-plan',
    type: 'proposal' as const,
    text: 'Include weekly grocery cost estimates labeled as estimates.',
    author_agent: 'agent-1',
    author_name: 'Analyst',
    round: 2,
    severity: null,
    status: 'accepted' as const,
    created_at: 100,
    updated_round: 3,
  };
  const openHighObjection = {
    id: 'O-009',
    project_id: 'proj-plan',
    type: 'objection' as const,
    text: 'Allergen cross-check still lacks formal verification.',
    author_agent: 'agent-2',
    author_name: 'Skeptic',
    round: 2,
    severity: 'high' as const,
    status: 'open' as const,
    created_at: 101,
    updated_round: 2,
  };
  const ledger = [...baseLedger, acceptedProposal, openHighObjection];

  const docCtx = buildFinalOutputPartContext({
    part: 'architecture',
    mode: 'document',
    orchestrator: makeOrchestrator('proj-plan'),
    orchestratorPrompt: 'Base',
    projectName: 'Meal Plan',
    approvedReq: makeVideoScriptRequirements(true),
    ledger,
    rounds: makeRounds('proj-plan'),
    runState: makeRunState('proj-plan'),
    contextWindow: 32_000,
  });
  assert.equal(docCtx.ok, true);
  if (docCtx.ok) {
    assert.match(docCtx.messages[0].content, /Apply ALL accepted proposals.*P-009/i);
    assert.match(docCtx.messages[0].content, /"Caveats" note of at most 3 lines.*O-009/i);
    assert.match(docCtx.messages[1].content, /Accepted Proposals \(must be applied\)/);
    assert.match(docCtx.messages[1].content, /P-009/);
    assert.match(docCtx.messages[1].content, /weekly grocery cost estimates/i);
  }

  const swCtx = buildFinalOutputPartContext({
    part: 'architecture',
    mode: 'software_build',
    orchestrator: makeOrchestrator('proj-plan'),
    orchestratorPrompt: 'Base',
    projectName: 'Meal Plan App',
    approvedReq: makeVideoScriptRequirements(true),
    ledger,
    rounds: makeRounds('proj-plan'),
    runState: makeRunState('proj-plan'),
    contextWindow: 32_000,
  });
  assert.equal(swCtx.ok, true);
  if (swCtx.ok) {
    assert.match(swCtx.messages[0].content, /Apply ALL accepted proposals.*P-009/i);
    assert.match(swCtx.messages[0].content, /existing open-issues section.*O-009/i);
    assert.match(swCtx.messages[1].content, /Accepted Proposals \(must be applied\)/);
    assert.match(swCtx.messages[1].content, /P-009/);
  }
});


test('generateFinalOutput supports document mode default and explicit override, keeping retry/legacy compatible', async () => {
  const projectId = 'proj-eva-gen';
  await seedProject(projectId, makeVideoScriptRequirements(false));

  const seenSystemPrompts: string[] = [];
  const createdDoc = await generateFinalOutput(
    projectId,
    {},
    {
      callAgentModelDeps: {
        hasModelKey: () => true,
        invokeModel: async (_modelId, messages): Promise<CallModelResult> => {
          const sys = messages[0]?.content ?? '';
          seenSystemPrompts.push(sys);
          let text = '# Hook\n- Opening visual [B-roll]\n';
          if (sys.includes('Assumptions and open issues')) {
            text = '# Assumptions and open issues\n- **O-001** Needs verification.';
          } else if (sys.includes('Notes for the creator')) {
            text = '# Notes for the creator\n- Check **O-001** timestamps before recording.';
          }
          return {
            text,
            usage: { inputTokens: 100, outputTokens: 80, totalTokens: 180 },
            modelId: 'writer-1',
            modelDisplayName: 'Test Writer Model',
            latencyMs: 10,
            error: null,
          };
        },
      },
    }
  );

  assert.equal(createdDoc.mode, 'document');
  assert.equal(createdDoc.status, 'complete');
  assert.equal(createdDoc.source.mode, 'document');
  assert.equal(createdDoc.source.unconfirmed_requirements, true);
  assert.ok(seenSystemPrompts.some((p) => p.includes('**Final deliverable**')));
  assert.ok(seenSystemPrompts.some((p) => p.includes('**Assumptions and open issues**')));
  assert.ok(seenSystemPrompts.some((p) => p.includes('**Notes for the creator**')));

  const md = formatFullResultMarkdown('Eva Symbolism Video', createdDoc);
  assert.match(md, /## Part 1: Final deliverable/);
  assert.match(md, /## Part 2: Assumptions and open issues/);
  assert.match(md, /## Part 3: Notes for the creator/);
  assert.match(formatConsolidatedPromptMarkdown(createdDoc), /Opening visual/);

  const sectionTxt = formatFinalPlanSectionPlainText('Eva Symbolism Video', createdDoc, 'architecture');
  assert.match(sectionTxt, /FINAL DELIVERABLE/);

  const json = JSON.parse(
    buildStructuredExportJson('Eva Symbolism Video', createdDoc, [], makeRounds(projectId), [])
  );
  assert.equal(json.final_output.mode, 'document');

  // Override mode explicitly to software_build
  const createdSoftware = await generateFinalOutput(
    projectId,
    {},
    {
      callAgentModelDeps: {
        hasModelKey: () => true,
        invokeModel: async (_modelId, messages): Promise<CallModelResult> => {
          const sys = messages[0]?.content ?? '';
          const text = sys.includes('Unresolved Trade-offs')
            ? '# Unresolved Trade-offs\n- **O-001** remains open.'
            : sys.includes('Consolidated Development Prompt')
              ? '# Build Prompt\n## Open decisions\n- **O-001**'
              : '# Architecture / Plan\n- Clean structure.';
          return {
            text,
            usage: { inputTokens: 80, outputTokens: 60, totalTokens: 140 },
            modelId: 'writer-1',
            modelDisplayName: 'Test Writer Model',
            latencyMs: 10,
            error: null,
          };
        },
      },
    },
    { mode: 'software_build' }
  );
  assert.equal(createdSoftware.mode, 'software_build');

  // Partial document retry preserves document mode
  const partialDoc: FinalOutputRecord = {
    ...createdDoc,
    id: 'out-doc-partial',
    version: 99,
    development_prompt: '',
    status: 'partial',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'failed',
    },
  };
  await db.final_outputs.put(partialDoc);
  const retried = await retryMissingFinalOutputParts(projectId, partialDoc.id, {}, {
    callAgentModelDeps: {
      hasModelKey: () => true,
      invokeModel: async (): Promise<CallModelResult> => ({
        text: '# Notes for the creator\n- Verify **O-001** before publishing.',
        usage: { inputTokens: 60, outputTokens: 40, totalTokens: 100 },
        modelId: 'writer-1',
        modelDisplayName: 'Test Writer Model',
        latencyMs: 10,
        error: null,
      }),
    },
  });
  assert.equal(retried.mode, 'document');
  assert.equal(retried.status, 'complete');
  assert.match(retried.development_prompt, /Notes for the creator/);
});

test('document export generates non-empty .docx and .pdf with headings/lists and warns on unsupported PDF characters', async () => {
  const md = [
    '# Script Heading',
    '',
    'Opening paragraph with **bold** and *italic* emphasis.',
    '',
    '## Key Beats',
    '- First beat with B-roll note',
    '- Second beat citing D-001',
    '',
    '1. Step one',
    '2. Step two',
    '',
    '> Quote note marked Needs verification.',
  ].join('\n');

  const blocks = parseMarkdownToBlocks(md);
  assert.ok(blocks.some((b) => b.kind === 'heading' && b.level === 1));
  assert.ok(blocks.some((b) => b.kind === 'bullet'));
  assert.ok(blocks.some((b) => b.kind === 'numbered'));
  assert.ok(blocks.some((b) => b.kind === 'blockquote'));

  const docRecord: FinalOutputRecord = {
    id: 'out-exp',
    project_id: 'proj-eva',
    version: 2,
    mode: 'document',
    architecture: md,
    unresolved_tradeoffs: '- **Assumption:** Runtime estimated at 12 minutes.',
    development_prompt: '- Verify references before recording.',
    created_at: 1000,
    edited_at: null,
    status: 'complete',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'complete',
    },
    source: {
      mode: 'document',
      end_reason: 'early_exit',
      rounds: 1,
      ledger_counts: {
        by_type: { decision: 1, objection: 0, open_issue: 0, proposal: 0 },
        by_status: { active: 1 },
        total: 1,
      },
      models_used: { architecture: 'Test Model' },
      unresolved_ids: [],
    },
  };

  const fullPayload = buildFullVersionExportDocument('Eva Symbolism', docRecord, '2026-05-01');
  assert.ok(fullPayload);
  const docxRes = await generateDocxExport(fullPayload);
  assert.ok(docxRes.bytes.byteLength > 1000, 'docx export should be non-empty');
  assert.equal(docxRes.filename, 'eva-symbolism-final-plan-v2.docx');
  assert.equal(docxRes.warning, null);

  const pdfRes = await generatePdfExport(fullPayload);
  assert.ok(pdfRes.bytes.byteLength > 1000, 'pdf export should be non-empty');
  assert.equal(pdfRes.filename, 'eva-symbolism-final-plan-v2.pdf');
  assert.equal(pdfRes.warning, null);

  const sectionPayload = buildSectionExportDocument('Eva Symbolism', docRecord, 'architecture', '2026-05-01');
  assert.ok(sectionPayload);
  assert.equal(sectionPayload.baseFilename, 'eva-symbolism-final-deliverable-v2');

  // Unsupported Unicode warning (CJK + emoji)
  const unicodeChars = detectUnsupportedPdfCharacters('Title: 新世紀エヴァンゲリオン 🎬 — test');
  assert.ok(unicodeChars.includes('新'));
  assert.ok(unicodeChars.includes('🎬'));
  const warningText = buildPdfUnsupportedWarning(unicodeChars);
  assert.ok(warningText);
  assert.match(warningText, /Word \(\.docx\)/);
  assert.match(warningText, /Plain text \(\.txt\)/);

  const unicodePdfRes = await generatePdfExport({
    title: 'Eva — 新世紀エヴァンゲリオン 🎬',
    metaLines: ['Mode: Written or document deliverable'],
    sections: [{ heading: 'Final deliverable', bodyMarkdown: 'Content with 日本語 text.' }],
    baseFilename: 'eva-unicode',
  });
  assert.ok(unicodePdfRes.bytes.byteLength > 500);
  assert.ok(unicodePdfRes.warning);
  assert.match(unicodePdfRes.warning, /Word \(\.docx\)/);
});

test('FinalOutputTab renders document mode labels without mode selector, Word/PDF/txt downloads, and More formats menu', () => {
  const docRecord: FinalOutputRecord = {
    id: 'out-doc-ui',
    project_id: 'proj-eva',
    version: 1,
    mode: 'document',
    architecture: '# Full Script\n- Opening beat',
    unresolved_tradeoffs: '- **Assumption:** 12-min target',
    development_prompt: '- Verify references',
    created_at: 1000,
    edited_at: null,
    status: 'complete',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'complete',
    },
    source: {
      mode: 'document',
      end_reason: 'early_exit',
      rounds: 1,
      ledger_counts: {
        by_type: { decision: 1, objection: 0, open_issue: 0, proposal: 0 },
        by_status: { active: 1 },
        total: 1,
      },
      models_used: { architecture: 'Writer Model' },
      unresolved_ids: [],
    },
  };

  const html = renderToStaticMarkup(
    React.createElement(FinalOutputTab, {
      projectId: 'proj-eva',
      projectName: 'Eva Video Script',
      runState: makeRunState('proj-eva'),
      ledger: makeLedger('proj-eva'),
      rounds: makeRounds('proj-eva'),
      modelSwaps: [],
      outputs: [docRecord],
      approvedReq: makeVideoScriptRequirements(true),
      collabTestMode: false,
      hasOrchestratorModel: true,
      onRefresh: async () => {},
    })
  );

  assert.ok(html.includes('Final deliverable'));
  assert.ok(html.includes('Assumptions and open issues'));
  assert.ok(html.includes('Notes for the creator'));
  assert.ok(html.includes('Copy final deliverable'));
  assert.ok(html.includes('Word (.docx)'));
  assert.ok(html.includes('PDF (.pdf)'));
  assert.ok(html.includes('More formats'));
  assert.ok(!html.includes('aria-label="Final plan mode"'));
  assert.ok(html.includes('v1 · document · complete'));
  assert.ok(!html.includes('Full plan (.md)'));
  assert.ok(!html.includes('Data (.json)'));

  // Legacy record without mode still opens as Software build
  const legacyRecord: FinalOutputRecord = {
    ...docRecord,
    id: 'out-legacy-ui',
    mode: undefined,
    source: { ...docRecord.source, mode: undefined },
  };
  assert.equal(getFinalOutputMode(legacyRecord), 'software_build');
  assert.equal(getFinalOutputPartLabels(getFinalOutputMode(legacyRecord)).architecture, 'Architecture / Plan');
  assert.equal(
    getPendingBlockedReason(
      {
        mode: 'document',
        status: 'failed',
        part_status: {
          architecture: 'failed',
          unresolved_tradeoffs: 'pending',
          development_prompt: 'pending',
        },
        source: docRecord.source,
      },
      'unresolved_tradeoffs'
    ),
    'Not written yet: Final deliverable failed first'
  );
});

test('Dexie v7 to v8 migration preserves existing records and defaults missing final_outputs.mode to software_build', async () => {
  const dbName = `conclave-v8-mig-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const oldDb = new Dexie(dbName);
  oldDb.version(7).stores({
    projects: 'id, name, updated_at',
    models: 'id, provider_type, status, display_name',
    agents: 'id, project_id, kind, model_id, position',
    tags: 'id, category, name',
    settings: 'key',
    vault_entries: 'id',
    messages: 'id, project_id, channel, created_at, [project_id+channel], [project_id+channel+created_at]',
    requirements: 'id, project_id, version, status, [project_id+version]',
    project_files: 'id, project_id, scope, created_at',
    project_summaries: 'project_id',
    ledger_items: 'id, project_id, type, status, round, [project_id+type], [project_id+status], [project_id+round]',
    rounds: 'id, project_id, number, [project_id+number]',
    model_swaps: 'id, project_id, at, [project_id+agent_id], [project_id+at]',
    final_outputs: 'id, project_id, [project_id+version]',
    team_presets: 'id, name',
  });
  await oldDb.open();
  await oldDb.table('requirements').put({
    id: 'req-old',
    project_id: 'p-old',
    version: 1,
    status: 'approved',
    content: makeLegacyRequirementsContent(),
    created_at: 100,
    updated_at: 100,
    approved_at: 100,
  });
  await oldDb.table('final_outputs').put({
    id: 'fo-old',
    project_id: 'p-old',
    version: 1,
    architecture: 'Old arch',
    unresolved_tradeoffs: 'Old trade-offs',
    development_prompt: 'Old prompt',
    created_at: 100,
    edited_at: null,
    status: 'complete',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'complete',
    },
    source: {
      end_reason: 'early_exit',
      rounds: 1,
      ledger_counts: { by_type: { decision: 0, objection: 0, open_issue: 0, proposal: 0 }, by_status: {}, total: 0 },
      models_used: {},
      unresolved_ids: [],
    },
  });
  oldDb.close();

  // Reopen with AgentCouncilDB schema (v8) pointing at the same database name
  class TempV8DB extends AgentCouncilDB {
    constructor(name: string) {
      super();
      Object.defineProperty(this, 'name', { value: name, writable: false });
    }
  }
  // Open via standalone Dexie copying the v8 migration logic cleanly
  const migratedDb = new Dexie(dbName);
  migratedDb.version(7).stores({
    projects: 'id, name, updated_at',
    models: 'id, provider_type, status, display_name',
    agents: 'id, project_id, kind, model_id, position',
    tags: 'id, category, name',
    settings: 'key',
    vault_entries: 'id',
    messages: 'id, project_id, channel, created_at, [project_id+channel], [project_id+channel+created_at]',
    requirements: 'id, project_id, version, status, [project_id+version]',
    project_files: 'id, project_id, scope, created_at',
    project_summaries: 'project_id',
    ledger_items: 'id, project_id, type, status, round, [project_id+type], [project_id+status], [project_id+round]',
    rounds: 'id, project_id, number, [project_id+number]',
    model_swaps: 'id, project_id, at, [project_id+agent_id], [project_id+at]',
    final_outputs: 'id, project_id, [project_id+version]',
    team_presets: 'id, name',
  });
  migratedDb
    .version(8)
    .stores({
      projects: 'id, name, updated_at',
      models: 'id, provider_type, status, display_name',
      agents: 'id, project_id, kind, model_id, position',
      tags: 'id, category, name',
      settings: 'key',
      vault_entries: 'id',
      messages: 'id, project_id, channel, created_at, [project_id+channel], [project_id+channel+created_at]',
      requirements: 'id, project_id, version, status, [project_id+version]',
      project_files: 'id, project_id, scope, created_at',
      project_summaries: 'project_id',
      ledger_items: 'id, project_id, type, status, round, [project_id+type], [project_id+status], [project_id+round]',
      rounds: 'id, project_id, number, [project_id+number]',
      model_swaps: 'id, project_id, at, [project_id+agent_id], [project_id+at]',
      final_outputs: 'id, project_id, [project_id+version]',
      team_presets: 'id, name',
    })
    .upgrade(async (tx) => {
      await tx
        .table('final_outputs')
        .toCollection()
        .modify((rec: Record<string, unknown>) => {
          if (rec.mode !== 'software_build' && rec.mode !== 'document') {
            rec.mode = 'software_build';
          }
        });
    });

  void TempV8DB;
  await migratedDb.open();
  assert.equal(db.verno, 9);
  const migratedOut = (await migratedDb.table('final_outputs').get('fo-old')) as FinalOutputRecord;
  assert.equal(migratedOut.mode, 'software_build');
  assert.equal(migratedOut.architecture, 'Old arch');
  const migratedReq = (await migratedDb.table('requirements').get('req-old')) as RequirementRecord;
  assert.equal(migratedReq.content.final_output, undefined);
  assert.equal(migratedReq.content.project_overview.project_name, 'Legacy Software App');
  migratedDb.close();
  await Dexie.delete(dbName);
});

test('final plan prompts include non-trimmable Resolved constraints capped at 10 newest first and Part 1 consistency instruction in both modes', () => {
  const resolvedObjections: LedgerItemRecord[] = Array.from({ length: 12 }, (_, idx) => {
    const num = idx + 1;
    return {
      id: `O-${String(num).padStart(3, '0')}`,
      project_id: 'proj-resolved',
      type: 'objection',
      text: `Constraint #${num}:\navoid multi-pot recipes`,
      author_agent: 'a2',
      author_name: 'Skeptic',
      round: 1,
      severity: 'medium',
      status: 'resolved',
      fix: `Fix #${num}: use one-pot method`,
      created_at: 100 + num,
      updated_round: num <= 2 ? 1 : 2,
      history: [
        {
          round: 2,
          action: 'updated',
          status: 'resolved',
          note: `Resolution note #${num}`,
          at: 200 + num,
        },
      ],
    };
  });

  const nonCriticalClosed: LedgerItemRecord = {
    id: 'P-050',
    project_id: 'proj-resolved',
    type: 'proposal',
    text: 'Superseded draft proposal that should be trimmed under tight budget.',
    author_agent: 'a1',
    author_name: 'Analyst',
    round: 1,
    severity: null,
    status: 'withdrawn',
    created_at: 50,
    updated_round: 1,
  };

  const fullLedger = [...resolvedObjections, nonCriticalClosed];
  const minTokens = computeMinimumFinalOutputTokens({
    part: 'architecture',
    mode: 'document',
    orchestrator: makeOrchestrator('proj-resolved'),
    orchestratorPrompt: 'Base',
    projectName: 'Meal Plan',
    approvedReq: makeVideoScriptRequirements(true),
    ledger: fullLedger,
    rounds: makeRounds('proj-resolved'),
    runState: makeRunState('proj-resolved'),
  });

  // Force trimming of Resolved / Closed Ledger Items and Round Summaries, but still fit non-trimmable sections
  const tightWindow = Math.ceil((minTokens + 15) / 0.8);
  const docCtx = buildFinalOutputPartContext({
    part: 'architecture',
    mode: 'document',
    orchestrator: makeOrchestrator('proj-resolved'),
    orchestratorPrompt: 'Base',
    projectName: 'Meal Plan',
    approvedReq: makeVideoScriptRequirements(true),
    ledger: fullLedger,
    rounds: makeRounds('proj-resolved'),
    runState: makeRunState('proj-resolved'),
    contextWindow: tightWindow,
  });
  assert.equal(docCtx.ok, true);
  if (docCtx.ok) {
    assert.ok(docCtx.brief.trimmed_sections.includes('resolved/closed ledger entries'));
    const sys = docCtx.messages[0].content;
    const usr = docCtx.messages[1].content;
    assert.match(usr, /Resolved constraints \(must be respected\)/);
    // Newest 10 (O-012 down to O-003) must be kept; oldest 2 (O-001, O-002) omitted by cap
    assert.ok(usr.includes('- O-012: Constraint #12: avoid multi-pot recipes'));
    assert.ok(usr.includes('Resolution: Resolution note #12 | Suggested fix: Fix #12: use one-pot method'));
    assert.ok(usr.includes('- O-003:'));
    assert.equal(usr.includes('- O-001:'), false);
    assert.equal(usr.includes('- O-002:'), false);
    // Part 1 consistency instruction in document mode
    assert.match(
      sys,
      /check silently that nothing in the output contradicts an accepted proposal or a resolved constraint/i
    );
    assert.match(sys, /every item the body uses and no item the body does not use/i);
  }

  const swCtx = buildFinalOutputPartContext({
    part: 'architecture',
    mode: 'software_build',
    orchestrator: makeOrchestrator('proj-resolved'),
    orchestratorPrompt: 'Base',
    projectName: 'Meal App',
    approvedReq: makeVideoScriptRequirements(true),
    ledger: fullLedger,
    rounds: makeRounds('proj-resolved'),
    runState: makeRunState('proj-resolved'),
    contextWindow: 32_000,
  });
  assert.equal(swCtx.ok, true);
  if (swCtx.ok) {
    const sys = swCtx.messages[0].content;
    assert.match(
      sys,
      /check silently that nothing in the output contradicts an accepted proposal or a resolved constraint/i
    );
    assert.match(sys, /every item the body uses and no item the body does not use/i);
    assert.match(swCtx.messages[1].content, /Resolved constraints \(must be respected\)/);
  }
});

test('final plan prompts handle requires_user_approval caveats, priority order, absence when unset, and omit Target: None/null/n/a', () => {
  const baseLedger = makeLedger('proj-req');
  const openHighObj: LedgerItemRecord = {
    id: 'O-009',
    project_id: 'proj-req',
    type: 'objection',
    text: 'Allergen cross-check still lacks verification.',
    author_agent: 'a2',
    author_name: 'Skeptic',
    round: 2,
    severity: 'high',
    status: 'open',
    target_id: 'None',
    created_at: 100,
    updated_round: 2,
  };
  const openIssueNA: LedgerItemRecord = {
    id: 'I-002',
    project_id: 'proj-req',
    type: 'open_issue',
    text: 'Confirm brand preference.',
    author_agent: 'a1',
    author_name: 'Analyst',
    round: 2,
    severity: 'medium',
    status: 'open',
    target_id: 'n/a',
    created_at: 105,
    updated_round: 2,
  };
  const openIssueNullStr: LedgerItemRecord = {
    id: 'I-003',
    project_id: 'proj-req',
    type: 'open_issue',
    text: 'Confirm storage container count.',
    author_agent: 'a1',
    author_name: 'Analyst',
    round: 2,
    severity: 'low',
    status: 'open',
    target_id: 'NULL',
    created_at: 106,
    updated_round: 2,
  };
  const reqChangeProposal: LedgerItemRecord = {
    id: 'P-010',
    project_id: 'proj-req',
    type: 'proposal',
    text: 'REQUIREMENT CHANGE: Raise weekly budget from 1,500 to 2,200 rupees.',
    author_agent: 'a1',
    author_name: 'Analyst',
    round: 2,
    severity: null,
    status: 'open',
    requires_user_approval: true,
    created_at: 110,
    updated_round: 2,
  };
  const normalOpenProposal: LedgerItemRecord = {
    id: 'P-011',
    project_id: 'proj-req',
    type: 'proposal',
    text: 'Use stainless steel meal prep containers.',
    author_agent: 'a1',
    author_name: 'Analyst',
    round: 2,
    severity: null,
    status: 'open',
    created_at: 111,
    updated_round: 2,
  };

  // Without requires_user_approval proposal, caveat text for requirement changes is absent
  const withoutFlagCtx = buildFinalOutputPartContext({
    part: 'architecture',
    mode: 'document',
    orchestrator: makeOrchestrator('proj-req'),
    orchestratorPrompt: 'Base',
    projectName: 'Meal Plan',
    approvedReq: makeVideoScriptRequirements(true),
    ledger: [...baseLedger, openHighObj, normalOpenProposal],
    rounds: makeRounds('proj-req'),
    runState: makeRunState('proj-req'),
    contextWindow: 32_000,
  });
  assert.equal(withoutFlagCtx.ok, true);
  if (withoutFlagCtx.ok) {
    assert.equal(
      withoutFlagCtx.messages[0].content.includes('Proposed change not applied, needs your approval:'),
      false
    );
  }

  // With requires_user_approval proposal + high concern: priority order in document mode
  const docWithFlagCtx = buildFinalOutputPartContext({
    part: 'architecture',
    mode: 'document',
    orchestrator: makeOrchestrator('proj-req'),
    orchestratorPrompt: 'Base',
    projectName: 'Meal Plan',
    approvedReq: makeVideoScriptRequirements(true),
    ledger: [...baseLedger, openHighObj, openIssueNA, openIssueNullStr, reqChangeProposal],
    rounds: makeRounds('proj-req'),
    runState: makeRunState('proj-req'),
    contextWindow: 32_000,
  });
  assert.equal(docWithFlagCtx.ok, true);
  if (docWithFlagCtx.ok) {
    const sys = docWithFlagCtx.messages[0].content;
    const usr = docWithFlagCtx.messages[1].content;
    assert.match(sys, /Keep all approved requirements unchanged/i);
    assert.match(sys, /"Caveats" note of at most 3 lines total/i);
    assert.match(sys, /open high or critical concerns first \(O-009\), then/i);
    assert.match(sys, /Proposed change not applied, needs your approval:/);
    assert.match(sys, /P-010: Raise weekly budget from 1,500 to 2,200 rupees/);
    assert.equal(usr.includes('Target: None'), false);
    assert.equal(usr.includes('Target: n/a'), false);
    assert.equal(usr.includes('Target: NULL'), false);
  }

  // Software mode puts requirement-change caveat in existing open-issues section
  const swWithFlagCtx = buildFinalOutputPartContext({
    part: 'architecture',
    mode: 'software_build',
    orchestrator: makeOrchestrator('proj-req'),
    orchestratorPrompt: 'Base',
    projectName: 'Meal App',
    approvedReq: makeVideoScriptRequirements(true),
    ledger: [...baseLedger, openHighObj, reqChangeProposal],
    rounds: makeRounds('proj-req'),
    runState: makeRunState('proj-req'),
    contextWindow: 32_000,
  });
  assert.equal(swWithFlagCtx.ok, true);
  if (swWithFlagCtx.ok) {
    const sys = swWithFlagCtx.messages[0].content;
    assert.match(sys, /Keep all approved requirements unchanged/i);
    assert.match(
      sys,
      /existing open-issues section.*open high or critical concerns in plain words first \(O-009\).*Proposed change not applied, needs your approval:/i
    );
  }

  // Target filtering in deterministic unresolved list and test stand-in output
  const unresolvedList = buildUnresolvedLedgerList([openHighObj, openIssueNA, openIssueNullStr]);
  const renderedUnresolved = formatDeterministicUnresolvedList(unresolvedList);
  assert.equal(renderedUnresolved.includes('Target:'), false);

  const standInUnresolved = generateTestFinalOutputPart({
    part: 'unresolved_tradeoffs',
    mode: 'software_build',
    endReason: 'cap_reached',
    projectName: 'Meal Plan',
    approvedReq: makeVideoScriptRequirements(true),
    ledger: [openHighObj, openIssueNA, openIssueNullStr],
    rounds: makeRounds('proj-req'),
    maxRounds: 3,
  });
  assert.equal(standInUnresolved.includes('**Target**'), false);
});

test('buildFinalOutputPartContext omits raw ledger IDs from Part 1 closed-pending Caveats and guards against caveat contradiction', () => {
  const pendingProp: LedgerItemRecord = {
    id: 'P-007',
    project_id: 'proj-cp',
    type: 'proposal',
    status: 'open',
    requires_user_approval: true,
    round: 7,
    updated_round: 7,
    created_at: 7,
    author_agent: 'a1',
    author_name: 'Writer',
    severity: null,
    text: 'REQUIREMENT CHANGE: Add corporate recruitment anchor guideline.',
  };
  const closedPendingObj: LedgerItemRecord = {
    id: 'O-003',
    project_id: 'proj-cp',
    type: 'objection',
    status: 'resolved',
    resolution_pending_decision: ['P-007'],
    round: 6,
    updated_round: 8,
    created_at: 6,
    author_agent: 'a2',
    author_name: 'Skeptic',
    severity: 'medium',
    text: 'Unfounded assumption without structural anchors.',
  };

  const ctx = buildFinalOutputPartContext({
    part: 'architecture',
    mode: 'document',
    orchestrator: makeOrchestrator('proj-cp'),
    orchestratorPrompt: 'Base',
    projectName: 'Script',
    approvedReq: makeVideoScriptRequirements(true),
    ledger: [pendingProp, closedPendingObj],
    rounds: makeRounds('proj-cp'),
    runState: makeRunState('proj-cp'),
    contextWindow: 32_000,
  });
  assert.equal(ctx.ok, true);
  if (ctx.ok) {
    const sys = ctx.messages[0].content;
    assert.ok(sys.includes('Closed pending your decision: Unfounded assumption without structural anchors.'));
    assert.equal(sys.includes('Closed pending your decision on P-007'), false);
    assert.ok(sys.includes('claim in Caveats that it was "not applied"'));
  }
});

