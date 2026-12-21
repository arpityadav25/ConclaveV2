import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { db, collabRunSettingKey, SETTING_KEYS } from '@/db';
import type {
  AgentRecord,
  CollabRunRecord,
  FinalOutputPartKey,
  FinalOutputRecord,
  LedgerItemRecord,
  MessageRecord,
  ModelRecord,
  ProjectFileRecord,
  ProjectRecord,
  RequirementRecord,
  RoundRecord,
} from '@/db/types';
import {
  getFinalOutputFailureSummary,
  getFirstFailedFinalOutputPart,
  getMissingFinalOutputParts,
  getPendingBlockedReason,
} from './finalOutputLogic';
import {
  buildTextDownloadFilename,
  markdownToPlainText,
  sanitizeDownloadSegment,
} from '@/utils/plainText';
import {
  formatDiscussionPlainText,
  formatFinalPlanSectionPlainText,
  formatLedgerPlainText,
  formatOrchestratorChatPlainText,
  formatRequirementsPlainText,
  formatSummaryPlainText,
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

const { deriveOverallStatus, generateFinalOutput, retryMissingFinalOutputParts } = await import(
  './finalOutput'
);
const { FinalOutputTab, getFinalPlanFailureBannerText } = await import(
  '@/pages/collaboration/FinalOutputTab'
);
const { AgentDiscussionTab } = await import('@/pages/collaboration/AgentDiscussionTab');
const { LedgerTab } = await import('@/pages/collaboration/LedgerTab');
const { RollingSummaryTab } = await import('@/pages/collaboration/RollingSummaryTab');

const PROJECT_ID = 'proj-final-plan-test';

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: overrides.id ?? PROJECT_ID,
    name: overrides.name ?? 'My First Project',
    created_at: 1000,
    updated_at: 1000,
  };
}

function makeModel(overrides: Partial<ModelRecord> = {}): ModelRecord {
  return {
    id: overrides.id ?? 'model-gemini',
    display_name: overrides.display_name ?? 'gemini-2.5-pro',
    provider_type: 'gemini',
    base_url: 'https://generativelanguage.googleapis.com',
    model_id: 'gemini-2.5-pro',
    key_last4: '9999',
    has_key: true,
    context_window: 128_000,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 1000,
    updated_at: 1000,
  };
}

function makeOrchestrator(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: overrides.id ?? 'orch-1',
    project_id: overrides.project_id ?? PROJECT_ID,
    kind: 'orchestrator',
    name: 'Orchestrator',
    primary_tag: 'synthesizer',
    secondary_tags: [],
    model_id: 'model-gemini',
    fallback_model_ids: [],
    position: 0,
    created_at: 1000,
    updated_at: 1000,
  };
}

function makeRunState(overrides: Partial<CollabRunRecord> = {}): CollabRunRecord {
  return {
    project_id: PROJECT_ID,
    status: 'ended',
    max_rounds: 6,
    current_round: 2,
    current_agent_id: null,
    current_agent_name: null,
    end_reason: 'deadlock',
    end_explanation: 'Objection O-002 repeated unchanged.',
    deadlocked_objection_ids: ['O-002'],
    skipped_agents: [],
    tokens_in: 1200,
    tokens_out: 400,
    test_mode: false,
    test_scenario: null,
    approved_requirements_id: 'req-1',
    approved_requirements_version: 1,
    paused_error: null,
    pause_requested: false,
    swap_count: 0,
    started_at: 1000,
    ended_at: 5000,
    updated_at: 5000,
    ...overrides,
  };
}

function makeRequirement(): RequirementRecord {
  return {
    id: 'req-1',
    project_id: PROJECT_ID,
    version: 1,
    status: 'approved',
    created_at: 1000,
    updated_at: 1000,
    approved_at: 2000,
    content: {
      project_overview: {
        project_name: 'My First Project',
        objective: 'Build a **clean** review workspace.',
        problem: 'Reviews drop key objections.',
        intended_outcome: 'One actionable plan and prompt.',
      },
      functional_requirements: ['Track ledger items', 'Export `.txt` reports'],
      non_functional_requirements: [{ category: 'Reliability', items: ['Handle failures cleanly'] }],
      constraints: ['Local-first browser storage'],
      assumptions: ['Single user session'],
      open_questions: ['How should archive search work?'],
      important_decisions: ['Keep Markdown and plain-text downloads'],
    },
  };
}

function makeLedger(): LedgerItemRecord[] {
  return [
    {
      id: 'D-001',
      project_id: PROJECT_ID,
      type: 'decision',
      text: 'Use local IndexedDB storage.',
      author_agent: 'orch-1',
      author_name: 'Orchestrator',
      round: 1,
      updated_round: 1,
      status: 'active',
      unresolved: false,
      severity: null,
      target_id: null,
      evidence: null,
      fix: null,
      raise_count: 1,
      created_at: 1000,
      history: [{ round: 1, action: 'created', status: 'active', note: 'Agreed by team', at: 1000 }],
    },
    {
      id: 'O-002',
      project_id: PROJECT_ID,
      type: 'objection',
      text: 'The assumption regarding fact-checking repeated quotes lacks a verification step.',
      author_agent: 'agent-1',
      author_name: 'Critic',
      round: 1,
      updated_round: 2,
      status: 'open',
      unresolved: true,
      severity: 'medium',
      target_id: 'D-001',
      evidence: 'Repeated claims may share a single bad source.',
      fix: 'Add source-triangulation step.',
      raise_count: 2,
      created_at: 1500,
      history: [],
    },
  ];
}

function makeRounds(): RoundRecord[] {
  return [
    {
      id: `${PROJECT_ID}:r1`,
      project_id: PROJECT_ID,
      number: 1,
      summary: '## Round 1 Summary\n\nTeam agreed on **IndexedDB** storage and flagged `O-002`.',
      outcome: 'deadlock',
      status: 'complete',
      step: 'complete',
      end_reason: 'deadlock',
      max_rounds: 6,
      skipped_agents: [],
      next_agent_position: 0,
      agent_outputs: [],
      started_at: 1000,
      completed_at: 2000,
    },
  ];
}

async function seedProjectFixture() {
  await Promise.all([
    db.projects.clear(),
    db.models.clear(),
    db.agents.clear(),
    db.requirements.clear(),
    db.ledger_items.clear(),
    db.rounds.clear(),
    db.final_outputs.clear(),
    db.model_swaps.clear(),
    db.settings.clear(),
    db.messages.clear(),
  ]);

  await db.projects.put(makeProject());
  await db.models.put(makeModel());
  await db.agents.put(makeOrchestrator());
  await db.requirements.put(makeRequirement());
  await db.ledger_items.bulkPut(makeLedger());
  await db.rounds.bulkPut(makeRounds());
  await db.settings.put({
    key: collabRunSettingKey(PROJECT_ID),
    value: JSON.stringify(makeRunState()),
    updated_at: 5000,
  });
  await db.settings.put({
    key: SETTING_KEYS.COLLAB_TEST_MODE,
    value: 'false',
    updated_at: 5000,
  });
}

function validSectionText(part: FinalOutputPartKey): string {
  if (part === 'architecture') {
    return '# Architecture Plan\n\nUse a clean layered client architecture with IndexedDB persistence and resilient error handling.\n\n## Components\n- Store layer\n- Review engine\n- Export formatter\n';
  }
  if (part === 'unresolved_tradeoffs') {
    return '# Unresolved Trade-offs\n\n## Open items\n- **O-002** (medium): Fact-checking repeated quotes lacks a verification mechanism.\n';
  }
  return '# Consolidated Build Prompt\n\nBuild the workspace preserving all confirmed decisions.\n\n## Open items to keep visible\n- **O-002**: Fact-checking repeated quotes lacks a verification mechanism.\n';
}

function okResult(text: string): CallModelResult {
  return {
    text,
    usage: { inputTokens: 120, outputTokens: 220, totalTokens: 340 },
    error: null,
    modelId: 'gemini-2.5-pro',
    modelDisplayName: 'gemini-2.5-pro',
    latencyMs: 50,
    truncated: false,
    stopReason: 'stop',
  };
}

function emptyThinkingResult(): CallModelResult {
  return {
    text: '',
    usage: { inputTokens: 2400, outputTokens: 0, thinkingTokens: 8192, totalTokens: 10592 },
    error: null,
    modelId: 'gemini-2.5-pro',
    modelDisplayName: 'gemini-2.5-pro',
    latencyMs: 420,
    truncated: true,
    stopReason: 'max_tokens',
  };
}

test('deriveOverallStatus never returns generating when a part failed or run finished', () => {
  assert.equal(
    deriveOverallStatus({
      architecture: 'failed',
      unresolved_tradeoffs: 'pending',
      development_prompt: 'pending',
    }),
    'failed'
  );
  assert.equal(
    deriveOverallStatus({
      architecture: 'complete',
      unresolved_tradeoffs: 'failed',
      development_prompt: 'pending',
    }),
    'partial'
  );
  assert.equal(
    deriveOverallStatus(
      {
        architecture: 'partial',
        unresolved_tradeoffs: 'pending',
        development_prompt: 'pending',
      },
      { finished: true }
    ),
    'partial'
  );
  assert.equal(
    deriveOverallStatus(
      {
        architecture: 'pending',
        unresolved_tradeoffs: 'pending',
        development_prompt: 'pending',
      },
      { finished: true }
    ),
    'failed'
  );
  assert.equal(
    deriveOverallStatus({
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'complete',
    }),
    'complete'
  );
  assert.equal(
    deriveOverallStatus({
      architecture: 'complete',
      unresolved_tradeoffs: 'pending',
      development_prompt: 'pending',
    }),
    'generating'
  );
});

test('generateFinalOutput sets status to failed when Part 1 fails with 0 chars (thinking truncation)', async () => {
  await seedProjectFixture();
  const model = makeModel();
  let calls = 0;

  const result = await generateFinalOutput(
    PROJECT_ID,
    {},
    {
      callAgentModelDeps: {
        loadModels: async () => [model],
        hasModelKey: () => true,
        invokeModel: async () => {
          calls += 1;
          return emptyThinkingResult();
        },
      },
      newId: () => 'out-v1',
      now: () => 9000,
    }
  );

  assert.ok(calls >= 1);
  assert.equal(result.status, 'failed');
  assert.notEqual(result.status, 'generating');
  assert.equal(result.part_status.architecture, 'failed');
  assert.equal(result.part_status.unresolved_tradeoffs, 'pending');
  assert.equal(result.part_status.development_prompt, 'pending');

  const stored = await db.final_outputs.get('out-v1');
  assert.ok(stored);
  assert.equal(stored.status, 'failed');

  const firstFailed = getFirstFailedFinalOutputPart(result);
  assert.equal(firstFailed, 'architecture');

  const summary = getFinalOutputFailureSummary(result);
  assert.ok(summary);
  assert.equal(summary.part, 'architecture');
  assert.match(summary.message, /thinking|budget|empty/i);

  const banner = getFinalPlanFailureBannerText(result);
  assert.ok(banner.includes('Architecture / Plan'));
  assert.ok(banner.includes('Could not finish final plan v1'));
  assert.ok(!banner.includes('Check the note below'));

  assert.equal(
    getPendingBlockedReason(result, 'unresolved_tradeoffs'),
    'Not written yet: Architecture / Plan failed first'
  );
  assert.equal(
    getPendingBlockedReason(result, 'development_prompt'),
    'Not written yet: Architecture / Plan failed first'
  );
});

test('generateFinalOutput sets status to partial when Part 1 succeeds and Part 2 fails', async () => {
  await seedProjectFixture();
  const model = makeModel();
  let callIndex = 0;

  const result = await generateFinalOutput(
    PROJECT_ID,
    {},
    {
      callAgentModelDeps: {
        loadModels: async () => [model],
        hasModelKey: () => true,
        invokeModel: async () => {
          callIndex += 1;
          if (callIndex === 1) return okResult(validSectionText('architecture'));
          return {
            text: '',
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            modelId: 'gemini-2.5-pro',
            modelDisplayName: 'gemini-2.5-pro',
            latencyMs: 50,
            error: {
              type: 'bad_request',
              message: 'Provider gateway rejected request.',
              status: 400,
            },
          };
        },
      },
      newId: () => 'out-partial',
      now: () => 9100,
    }
  );

  assert.equal(result.status, 'partial');
  assert.equal(result.part_status.architecture, 'complete');
  assert.ok(result.architecture.length > 0);
  assert.equal(result.part_status.unresolved_tradeoffs, 'failed');
  assert.equal(result.part_status.development_prompt, 'pending');
  assert.equal(getFirstFailedFinalOutputPart(result), 'unresolved_tradeoffs');
  assert.equal(
    getPendingBlockedReason(result, 'development_prompt'),
    'Not written yet: Unresolved Trade-offs failed first'
  );
});

test('generateFinalOutput cancellation sets failed when empty and partial when some written', async () => {
  await seedProjectFixture();
  const model = makeModel();

  const abortImmediate = new AbortController();
  abortImmediate.abort();
  const cancelledEmpty = await generateFinalOutput(
    PROJECT_ID,
    { signal: abortImmediate.signal },
    {
      callAgentModelDeps: {
        loadModels: async () => [model],
        hasModelKey: () => true,
        invokeModel: async () => okResult(validSectionText('architecture')),
      },
      newId: () => 'out-cancel-empty',
      now: () => 9200,
    }
  );
  assert.equal(cancelledEmpty.status, 'failed');

  const abortAfterFirst = new AbortController();
  let callNum = 0;
  const cancelledPartial = await generateFinalOutput(
    PROJECT_ID,
    { signal: abortAfterFirst.signal },
    {
      callAgentModelDeps: {
        loadModels: async () => [model],
        hasModelKey: () => true,
        invokeModel: async () => {
          callNum += 1;
          if (callNum === 1) return okResult(validSectionText('architecture'));
          abortAfterFirst.abort();
          return okResult(validSectionText('unresolved_tradeoffs'));
        },
      },
      newId: () => 'out-cancel-partial',
      now: () => 9300,
    }
  );
  assert.equal(cancelledPartial.status, 'partial');
  assert.equal(cancelledPartial.part_status.architecture, 'complete');
  assert.equal(cancelledPartial.part_status.unresolved_tradeoffs, 'failed');
});

test('generateFinalOutput catch safety net prevents stuck generating on unexpected error', async () => {
  await seedProjectFixture();
  const model = makeModel();
  let saveCount = 0;

  await assert.rejects(
    () =>
      generateFinalOutput(
        PROJECT_ID,
        {},
        {
          callAgentModelDeps: {
            loadModels: async () => [model],
            hasModelKey: () => true,
            invokeModel: async () => {
              throw new Error('Unexpected socket boom');
            },
          },
          saveRecord: async (rec) => {
            saveCount += 1;
            await db.final_outputs.put(rec);
          },
          newId: () => 'out-throw',
          now: () => 9400,
        }
      ),
    /Unexpected socket boom/
  );

  assert.ok(saveCount >= 1);
  const stored = await db.final_outputs.get('out-throw');
  assert.equal(stored?.status, 'failed');
  assert.notEqual(stored?.status, 'generating');
  assert.match(stored?.source.part_errors?.architecture ?? '', /Unexpected socket boom/);
});

test('retryMissingFinalOutputParts regenerates only failed/pending sections and keeps finished ones', async () => {
  await seedProjectFixture();
  const model = makeModel();

  const source: FinalOutputRecord = {
    id: 'out-src-partial',
    project_id: PROJECT_ID,
    version: 3,
    status: 'partial',
    architecture: 'Original finished architecture kept verbatim.',
    unresolved_tradeoffs: '',
    development_prompt: '',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'failed',
      development_prompt: 'pending',
    },
    source: {
      end_reason: 'deadlock',
      rounds: 2,
      ledger_counts: {
        by_type: { decision: 1, objection: 1, open_issue: 0, proposal: 0 },
        by_status: { active: 1, open: 1 },
        total: 2,
      },
      models_used: { architecture: 'saved-arch-model' },
      unresolved_ids: ['O-002'],
      part_errors: { unresolved_tradeoffs: 'Timed out on section 2.' },
      warnings: {},
      deterministic_fallback_ids_by_part: {},
    },
    created_at: 5000,
    edited_at: null,
  };
  await db.final_outputs.put(source);

  assert.deepEqual(getMissingFinalOutputParts(source), [
    'unresolved_tradeoffs',
    'development_prompt',
  ]);

  const invokedPrompts: string[] = [];
  const retried = await retryMissingFinalOutputParts(
    PROJECT_ID,
    source.id,
    {},
    {
      callAgentModelDeps: {
        loadModels: async () => [model],
        hasModelKey: () => true,
        invokeModel: async (_modelId, msgs) => {
          const sys = msgs[0]?.content ?? '';
          invokedPrompts.push(sys);
          if (sys.includes('Part 2 of 3')) {
            return okResult(validSectionText('unresolved_tradeoffs'));
          }
          return okResult(validSectionText('development_prompt'));
        },
      },
      newId: () => 'out-retried-v4',
      now: () => 9500,
    }
  );

  assert.equal(invokedPrompts.length, 2);
  assert.equal(retried.version, 4);
  assert.equal(retried.status, 'complete');
  assert.equal(retried.architecture, source.architecture);
  assert.equal(retried.source.models_used.architecture, 'saved-arch-model');
  assert.equal(retried.part_status.architecture, 'complete');
  assert.equal(retried.part_status.unresolved_tradeoffs, 'complete');
  assert.equal(retried.part_status.development_prompt, 'complete');
  assert.equal(retried.source.part_errors?.unresolved_tradeoffs, undefined);

  const untouched = await db.final_outputs.get(source.id);
  assert.equal(untouched?.status, 'partial');
  assert.equal(untouched?.development_prompt, '');
});

test('FinalOutputTab failed record shows real error, selects failed tab, shows Retry missing sections, and disables empty downloads', () => {
  const failedRecord: FinalOutputRecord = {
    id: 'out-v4',
    project_id: PROJECT_ID,
    version: 4,
    status: 'failed',
    architecture: '',
    unresolved_tradeoffs: '',
    development_prompt: '',
    part_status: {
      architecture: 'failed',
      unresolved_tradeoffs: 'pending',
      development_prompt: 'pending',
    },
    source: {
      end_reason: 'deadlock',
      rounds: 2,
      ledger_counts: {
        by_type: { decision: 0, objection: 1, open_issue: 0, proposal: 0 },
        by_status: { open: 1 },
        total: 1,
      },
      models_used: { architecture: 'gemini-2.5-pro' },
      unresolved_ids: ['O-002'],
      part_errors: {
        architecture: 'Model used its whole budget thinking on Architecture / Plan (0 visible output).',
      },
      warnings: {},
      deterministic_fallback_ids_by_part: {},
    },
    created_at: 1000,
    edited_at: null,
  };

  const html = renderToStaticMarkup(
    React.createElement(FinalOutputTab, {
      projectId: PROJECT_ID,
      projectName: 'My First Project',
      runState: makeRunState(),
      ledger: makeLedger(),
      rounds: makeRounds(),
      modelSwaps: [],
      outputs: [failedRecord],
      collabTestMode: false,
      hasOrchestratorModel: true,
      onRefresh: async () => {},
    })
  );

  // Header & version dropdown show "failed", never "generating"
  assert.ok(html.includes('v4 · failed'));
  assert.ok(!html.includes('v4 · generating'));
  assert.ok(!html.includes('>Generating<'));
  // Real reason is in the red banner
  assert.ok(html.includes('Model used its whole budget thinking on Architecture / Plan'));
  assert.ok(!html.includes('Check the note below'));
  // Retry missing sections button is rendered
  assert.ok(html.includes('Retry missing sections'));
  // Empty download buttons are disabled with short reasons
  assert.match(html, /disabled=""[^>]*title="No written content to download yet\."[^>]*>.*?Full plan \(\.txt\)/s);
  assert.match(
    html,
    /disabled=""[^>]*title="No prompt written yet\."[^>]*>.*?Prompt only \(\.txt\)/s
  );
  assert.match(html, /disabled=""[^>]*title="No content in this section yet\."[^>]*>.*?\.txt/s);
});

test('Discussion, Ledger, and Summary tabs disable Download .txt when empty and enable when populated', () => {
  const emptyDisc = renderToStaticMarkup(
    React.createElement(AgentDiscussionTab, {
      projectName: 'My First Project',
      loading: false,
      discRoundFilter: 'all',
      onRoundFilterChange: () => {},
      discAgentFilter: 'all',
      onAgentFilterChange: () => {},
      roundNumbers: [],
      discussionAuthors: [],
      allMessages: [],
      groupedMessages: [],
      roundOutputLookup: new Map(),
      expandedRawIds: new Set<string>(),
      onToggleRaw: () => {},
    })
  );
  assert.match(emptyDisc, /disabled=""[^>]*title="No discussion messages to download yet\."/);

  const emptyLedger = renderToStaticMarkup(
    React.createElement(LedgerTab, {
      projectName: 'My First Project',
      allLedger: [],
      ledgerTypeFilter: 'all',
      onTypeFilterChange: () => {},
      ledgerStatusFilter: 'all',
      onStatusFilterChange: () => {},
      ledgerSeverityFilter: 'all',
      onSeverityFilterChange: () => {},
      ledgerRoundFilter: 'all',
      onRoundFilterChange: () => {},
      ledgerAuthorFilter: 'all',
      onAuthorFilterChange: () => {},
      ledgerStatuses: [],
      roundNumbers: [],
      ledgerAuthors: [],
      filteredLedger: [],
      selectedLedgerId: null,
      onSelectLedgerId: () => {},
      selectedLedgerItem: null,
      relatedLedgerItems: [],
    })
  );
  assert.match(emptyLedger, /disabled=""[^>]*title="No decisions or notes to download yet\."/);

  const emptySummary = renderToStaticMarkup(
    React.createElement(RollingSummaryTab, {
      projectName: 'My First Project',
      rounds: [],
      latestSummaryRound: null,
    })
  );
  assert.match(emptySummary, /disabled=""[^>]*title="No summary written yet\."/);

  const populatedSummary = renderToStaticMarkup(
    React.createElement(RollingSummaryTab, {
      projectName: 'My First Project',
      rounds: makeRounds(),
      latestSummaryRound: makeRounds()[0],
    })
  );
  assert.ok(!populatedSummary.includes('title="No summary written yet."'));
});

test('markdownToPlainText converts headings, inline styles, links, lists, nested lists, tables, blockquotes, code blocks, Unicode, and empty input', () => {
  assert.equal(markdownToPlainText(''), '');
  assert.equal(markdownToPlainText('   \r\n\t  '), '');

  const md = [
    '# Title with [Docs](https://example.com/PathCase)\r',
    '## Subheading\r',
    'Use **bold**, *italic*, ~~old~~, `inline_code`, and keep snake_case_name.\r',
    'Visit [Conclave](https://conclave.app/docs) for café — 日本語.\r',
    '\r',
    '* Item one\r',
    '  * Nested bullet\r',
    '1. First step\r',
    '2. Second step\r',
    '\r',
    '> Quoted note with **emphasis**\r',
    '\r',
    '| Name | Status |\r',
    '| --- | --- |\r',
    '| Auth | Done |\r',
    '| Sync | Open |\r',
    '\r',
    '```ts\r',
    'const label = "**keep verbatim**";\r',
    'if (a && b) return snake_case;\r',
    '```\r',
  ].join('\n');

  const out = markdownToPlainText(md);

  assert.ok(!out.includes('\r'));
  assert.ok(out.includes('TITLE WITH DOCS (https://example.com/PathCase)'));
  assert.ok(out.includes('==='));
  assert.ok(out.includes('SUBHEADING\n----------'));
  assert.ok(out.includes('Use bold, italic, old, inline_code, and keep snake_case_name.'));
  assert.ok(out.includes('Visit Conclave (https://conclave.app/docs) for café — 日本語.'));
  assert.ok(out.includes('- Item one'));
  assert.ok(out.includes('  - Nested bullet'));
  assert.ok(out.includes('1. First step'));
  assert.ok(out.includes('2. Second step'));
  assert.ok(out.includes('    Quoted note with emphasis'));
  assert.ok(out.includes('Name'));
  assert.ok(out.includes('Auth'));
  assert.ok(out.includes('Done'));
  assert.ok(out.includes('    const label = "**keep verbatim**";'));
  assert.ok(out.includes('    if (a && b) return snake_case;'));
});

test('markdownToPlainText converts wide tables to Label: value blocks', () => {
  const wideTable = [
    '| Column Alpha Header | Column Beta Very Long Description Header | Column Gamma Extra Long Notes Header |',
    '| --- | --- | --- |',
    '| Service A | Handles incoming webhook payloads and retries transient network errors safely | Requires idempotency key |',
  ].join('\n');

  const out = markdownToPlainText(wideTable);
  assert.ok(out.includes('Column Alpha Header: Service A'));
  assert.ok(out.includes('Column Beta Very Long Description Header: Handles incoming webhook payloads'));
});

test('sanitizeDownloadSegment and buildTextDownloadFilename produce OS-safe names', () => {
  assert.equal(
    buildTextDownloadFilename('My First Project', 'final-plan', '2026-12-20'),
    'My-First-Project_final-plan_2026-12-20.txt'
  );
  assert.equal(sanitizeDownloadSegment('Bad<>:"/\\|?*Name!'), 'Bad-Name');
  assert.equal(sanitizeDownloadSegment('CON'), 'CON-file');
  assert.equal(sanitizeDownloadSegment('nul'), 'nul-file');
  assert.equal(sanitizeDownloadSegment('   ', 'project'), 'project');
  assert.equal(sanitizeDownloadSegment('Café 日本語 Project'), 'Café-日本語-Project');
  assert.ok(sanitizeDownloadSegment('a'.repeat(100)).length <= 60);
});

test('plain-text export formatters format each content type and return empty string when empty', () => {
  const ledger = makeLedger();
  const rounds = makeRounds();
  const req = makeRequirement();

  assert.equal(formatDiscussionPlainText('My First Project', [], new Map(), '2026-12-20'), '');
  assert.equal(formatLedgerPlainText('My First Project', [], '2026-12-20'), '');
  assert.equal(formatSummaryPlainText('My First Project', [], '2026-12-20'), '');
  assert.equal(
    formatOrchestratorChatPlainText('My First Project', [], new Map(), 'Orchestrator', '2026-12-20'),
    ''
  );

  const msg: MessageRecord = {
    id: 'm-1',
    project_id: PROJECT_ID,
    channel: 'orchestrator',
    author: 'user',
    author_agent_id: null,
    author_name: 'You',
    content: 'Please summarize **key goals**.',
    round: null,
    model_used: null,
    tokens_in: 0,
    tokens_out: 0,
    latency_ms: null,
    created_at: Date.UTC(2026, 11, 20, 10, 0),
    attachment_ids: ['f-1'],
  };
  const filesById = new Map<string, ProjectFileRecord>([
    [
      'f-1',
      {
        id: 'f-1',
        project_id: PROJECT_ID,
        filename: 'brief.pdf',
        mime_type: 'application/pdf',
        size: 1024,
        scope: 'attachment',
        extraction_status: 'ready',
        extraction_error: null,
        extracted_text: 'brief',
        truncated: false,
        file_data: null,
        created_at: 1000,
        updated_at: 1000,
      },
    ],
  ]);

  const chatTxt = formatOrchestratorChatPlainText(
    'My First Project',
    [msg],
    filesById,
    'Orchestrator',
    '2026-12-20'
  );
  assert.ok(chatTxt.includes('MY FIRST PROJECT - ORCHESTRATOR CHAT'));
  assert.ok(chatTxt.includes('Please summarize key goals.'));
  assert.ok(chatTxt.includes('Attachments: brief.pdf'));

  const discTxt = formatDiscussionPlainText(
    'My First Project',
    [
      {
        key: 'r1',
        label: 'Round 1',
        items: [{ ...msg, channel: 'agent_discussion', author: 'agent', author_name: 'Architect', round: 1 }],
      },
    ],
    new Map(),
    '2026-12-20'
  );
  assert.ok(discTxt.includes('ROUND 1'));
  assert.ok(discTxt.includes('Architect'));

  const ledgerTxt = formatLedgerPlainText('My First Project', ledger, '2026-12-20');
  assert.ok(ledgerTxt.includes('D-001'));
  assert.ok(ledgerTxt.includes('O-002'));

  const summaryTxt = formatSummaryPlainText('My First Project', rounds, '2026-12-20');
  assert.ok(summaryTxt.includes('LATEST SUMMARY (ROUND 1)'));
  assert.ok(summaryTxt.includes('IndexedDB'));

  const reqTxt = formatRequirementsPlainText('My First Project', req, '2026-12-20');
  assert.ok(reqTxt.includes('MY FIRST PROJECT - REQUIREMENTS (V1)'));
  assert.ok(reqTxt.includes('1. OVERVIEW'));

  const emptyOut: FinalOutputRecord = {
    id: 'out-e',
    project_id: PROJECT_ID,
    version: 1,
    status: 'failed',
    architecture: '',
    unresolved_tradeoffs: '',
    development_prompt: '',
    part_status: { architecture: 'failed', unresolved_tradeoffs: 'pending', development_prompt: 'pending' },
    source: {
      end_reason: 'deadlock',
      rounds: 1,
      ledger_counts: {
        by_type: { decision: 0, objection: 1, open_issue: 0, proposal: 0 },
        by_status: { open: 1 },
        total: 1,
      },
      models_used: {},
      unresolved_ids: ['O-002'],
    },
    created_at: 1000,
    edited_at: null,
  };
  assert.equal(
    formatFinalPlanSectionPlainText('My First Project', emptyOut, 'architecture', '2026-12-20'),
    ''
  );
});

test('plain-text exports omit empty/None targets and avoid doubled unresolved status', () => {
  const noTargetLedgerItem: LedgerItemRecord = {
    id: 'O-010',
    project_id: PROJECT_ID,
    type: 'objection',
    text: 'Cooking time estimate exceeds 30 minutes.',
    author_agent: 'a2',
    author_name: 'Skeptic',
    round: 1,
    severity: 'high',
    status: 'open',
    target_id: 'None',
    unresolved: true,
    created_at: 1000,
    updated_round: 2,
  };
  const ledgerTxt = formatLedgerPlainText('Meal Plan', [noTargetLedgerItem], '2026-12-20');
  assert.equal(ledgerTxt.includes('Target:'), false);
  assert.equal(ledgerTxt.includes('None'), false);
  assert.equal(ledgerTxt.includes('open (open)'), false);
  assert.ok(ledgerTxt.includes('open (unresolved at end of run)'));

  const nullTargetItem: LedgerItemRecord = {
    ...noTargetLedgerItem,
    id: 'O-011',
    target_id: null,
  };
  const ledgerNullTxt = formatLedgerPlainText('Meal Plan', [nullTargetItem], '2026-12-20');
  assert.equal(ledgerNullTxt.includes('Target:'), false);
  assert.equal(ledgerNullTxt.includes('open (open)'), false);
  assert.ok(ledgerNullTxt.includes('open (unresolved at end of run)'));

  const msg: MessageRecord = {
    id: 'm-none-target',
    project_id: PROJECT_ID,
    channel: 'agent_discussion',
    author: 'agent',
    author_agent_id: 'a2',
    author_name: 'Skeptic',
    author_primary_tag: 'Critic',
    round: 1,
    turn_phase: 'initial',
    content: 'Concerns raised.',
    model_used: 'Local',
    tokens_in: 10,
    tokens_out: 10,
    latency_ms: 10,
    attachment_ids: [],
    created_at: 1000,
  };
  const lookup = new Map<string, RoundRecord['agent_outputs'][number]>([
    [
      '1:a2',
      {
        agent_id: 'a2',
        agent_name: 'Skeptic',
        primary_tag: 'Critic',
        position: 0,
        model_used: 'Local',
        tokens_in: 10,
        tokens_out: 10,
        latency_ms: 10,
        status: 'valid',
        validation_error: null,
        raw_response: '{}',
        output: {
          agreements: [],
          objections: [
            {
              target: 'None',
              text: 'Cooking time estimate exceeds 30 minutes.',
              severity: 'high',
              evidence: 'Prep + bake takes longer.',
              fix: 'Add quick options.',
              repeats: null,
            },
          ],
          proposals: [],
          position_changes: [],
        },
        created_at: 1000,
      },
    ],
  ]);
  const discTxt = formatDiscussionPlainText(
    'Meal Plan',
    [{ key: 'r1', label: 'Round 1', items: [msg] }],
    lookup,
    '2026-12-20'
  );
  assert.equal(discTxt.includes('(about None)'), false);
  assert.equal(discTxt.includes('None'), false);
  assert.ok(discTxt.includes('- [HIGH]: Cooking time estimate exceeds 30 minutes.'));
});

test('plain-text exports label requirement-change proposals with NEEDS YOUR DECISION', () => {
  const flaggedItem: LedgerItemRecord = {
    id: 'P-010',
    project_id: PROJECT_ID,
    type: 'proposal',
    text: 'REQUIREMENT CHANGE: Increase weekly budget to 2,200 rupees.',
    author_agent: 'a1',
    author_name: 'Analyst',
    round: 2,
    severity: null,
    status: 'open',
    requires_user_approval: true,
    unresolved: true,
    created_at: 2000,
    updated_round: 2,
  };
  const normalItem: LedgerItemRecord = {
    id: 'P-011',
    project_id: PROJECT_ID,
    type: 'proposal',
    text: 'Use batch-cooked dal for weekday lunches.',
    author_agent: 'a1',
    author_name: 'Analyst',
    round: 2,
    severity: null,
    status: 'accepted',
    created_at: 2000,
    updated_round: 2,
  };

  const ledgerTxt = formatLedgerPlainText('Meal Plan', [flaggedItem, normalItem], '2026-12-20');
  const p10Section = ledgerTxt.slice(ledgerTxt.indexOf('P-010'), ledgerTxt.indexOf('P-011'));
  const p11Section = ledgerTxt.slice(ledgerTxt.indexOf('P-011'));
  assert.ok(p10Section.includes('NEEDS YOUR DECISION'));
  assert.equal(p11Section.includes('NEEDS YOUR DECISION'), false);

  const msg: MessageRecord = {
    id: 'm-req-change',
    project_id: PROJECT_ID,
    channel: 'agent_discussion',
    author: 'agent',
    author_agent_id: 'a1',
    author_name: 'Analyst',
    author_primary_tag: 'Planner',
    round: 2,
    turn_phase: 'initial',
    content: 'Proposals submitted.',
    model_used: 'Local',
    tokens_in: 10,
    tokens_out: 10,
    latency_ms: 10,
    attachment_ids: [],
    created_at: 2000,
  };
  const lookup = new Map<string, RoundRecord['agent_outputs'][number]>([
    [
      '2:a1',
      {
        agent_id: 'a1',
        agent_name: 'Analyst',
        primary_tag: 'Planner',
        position: 0,
        model_used: 'Local',
        tokens_in: 10,
        tokens_out: 10,
        latency_ms: 10,
        status: 'valid',
        validation_error: null,
        raw_response: '{}',
        output: {
          agreements: [],
          objections: [],
          proposals: [
            {
              text: 'REQUIREMENT CHANGE: Raise weekly budget from 1,500 to 2,200 rupees.',
              rationale: 'Prices rose',
              revises: null,
            },
            {
              text: 'Use batch-cooked dal for weekday lunches.',
              rationale: 'Saves time',
              revises: null,
            },
          ],
          position_changes: [],
        },
        created_at: 2000,
      },
    ],
  ]);

  const discTxt = formatDiscussionPlainText(
    'Meal Plan',
    [{ key: 'r2', label: 'Round 2', items: [msg] }],
    lookup,
    '2026-12-20'
  );
  assert.ok(discTxt.includes('[NEEDS YOUR DECISION] REQUIREMENT CHANGE: Raise weekly budget'));
  assert.equal(discTxt.includes('[NEEDS YOUR DECISION] Use batch-cooked dal'), false);
});

test('Discussion tab and export surface consistency_note and sign-off conflicts only when own objection is open', () => {
  const round2: RoundRecord = {
    id: 'p1:r2',
    project_id: 'p1',
    number: 2,
    summary: 'O-001 was resolved during round 2.',
    outcome: null,
    status: 'complete',
    step: 'complete',
    end_reason: null,
    max_rounds: 3,
    skipped_agents: [],
    next_agent_position: 0,
    consistency_note: 'Summary says O-001 resolved but ledger shows open',
    started_at: 1000,
    completed_at: 2000,
    agent_outputs: [],
  };

  const ledger: LedgerItemRecord[] = [
    {
      id: 'O-001',
      project_id: 'p1',
      type: 'objection',
      text: 'Prep time exceeds 45 minutes',
      author_agent: 'a-skeptic',
      author_name: 'Skeptic',
      round: 1,
      severity: 'high',
      status: 'open',
      created_at: 500,
      updated_round: 1,
      history: [{ round: 1, action: 'created', status: 'open', note: 'raised', at: 500 }],
    },
    {
      id: 'O-002',
      project_id: 'p1',
      type: 'objection',
      text: 'Budget margin is tight',
      author_agent: 'a-analyst',
      author_name: 'Analyst',
      round: 1,
      severity: 'medium',
      status: 'resolved',
      created_at: 510,
      updated_round: 2,
      history: [
        { round: 1, action: 'created', status: 'open', note: 'raised', at: 510 },
        { round: 2, action: 'updated', status: 'resolved', note: 'resolved', at: 1800 },
      ],
    },
  ];

  const skepticMsg: MessageRecord = {
    id: 'm-skeptic-cr',
    project_id: 'p1',
    channel: 'agent_discussion',
    round: 2,
    turn_phase: 'cross_review',
    author: 'agent',
    author_agent_id: 'a-skeptic',
    author_name: 'Skeptic',
    author_primary_tag: 'skeptic',
    content: '',
    model_used: 'm1',
    tokens_in: 100,
    tokens_out: 40,
    latency_ms: 100,
    attachment_ids: [],
    created_at: 1500,
  };

  const analystMsg: MessageRecord = {
    id: 'm-analyst-cr',
    project_id: 'p1',
    channel: 'agent_discussion',
    round: 2,
    turn_phase: 'cross_review',
    author: 'agent',
    author_agent_id: 'a-analyst',
    author_name: 'Analyst',
    author_primary_tag: 'analyst',
    content: '',
    model_used: 'm1',
    tokens_in: 100,
    tokens_out: 40,
    latency_ms: 100,
    attachment_ids: [],
    created_at: 1600,
  };

  const summaryMsg: MessageRecord = {
    id: 'm-summary-r2',
    project_id: 'p1',
    channel: 'agent_discussion',
    round: 2,
    author: 'orchestrator',
    event_kind: 'round_summary',
    content: 'O-001 was resolved during round 2.',
    model_used: 'm-orch',
    tokens_in: 120,
    tokens_out: 50,
    latency_ms: 120,
    attachment_ids: [],
    created_at: 1900,
  };

  const roundOutputLookup = new Map<string, RoundRecord['agent_outputs'][number]>([
    [
      '2:a-skeptic:cross_review',
      {
        agent_id: 'a-skeptic',
        agent_name: 'Skeptic',
        primary_tag: 'skeptic',
        position: 0,
        model_used: 'm1',
        tokens_in: 100,
        tokens_out: 40,
        latency_ms: 100,
        status: 'valid',
        validation_error: null,
        raw_response: '{}',
        output: {
          agreements: [],
          objections: [],
          proposals: [],
          position_changes: [],
          sign_off: { verdict: 'approve', note: 'Looks good overall' },
        },
        created_at: 1500,
      },
    ],
    [
      '2:a-analyst:cross_review',
      {
        agent_id: 'a-analyst',
        agent_name: 'Analyst',
        primary_tag: 'analyst',
        position: 1,
        model_used: 'm1',
        tokens_in: 100,
        tokens_out: 40,
        latency_ms: 100,
        status: 'valid',
        validation_error: null,
        raw_response: '{}',
        output: {
          agreements: [],
          objections: [],
          proposals: [],
          position_changes: [],
          sign_off: { verdict: 'approve', note: 'Ready to finalize' },
        },
        created_at: 1600,
      },
    ],
  ]);

  const groups = [{ key: 'r2', label: 'Round 2', items: [skepticMsg, analystMsg, summaryMsg] }];

  const txt = formatDiscussionPlainText('Meal Plan', groups, roundOutputLookup, '2026-12-21', {
    rounds: [round2],
    ledger,
  });
  assert.ok(
    txt.includes('Sign-off: Approve (sign-off conflicts with own open objection O-001) - Looks good overall')
  );
  assert.ok(txt.includes('Sign-off: Approve - Ready to finalize'));
  assert.equal(txt.includes('sign-off conflicts with own open objection O-002'), false);
  assert.ok(txt.includes('Consistency note: Summary says O-001 resolved but ledger shows open'));

  const html = renderToStaticMarkup(
    React.createElement(AgentDiscussionTab, {
      projectName: 'Meal Plan',
      loading: false,
      discRoundFilter: 'all',
      onRoundFilterChange: () => {},
      discAgentFilter: 'all',
      onAgentFilterChange: () => {},
      roundNumbers: [2],
      discussionAuthors: ['Skeptic', 'Analyst'],
      allMessages: [skepticMsg, analystMsg, summaryMsg],
      groupedMessages: groups,
      roundOutputLookup,
      rounds: [round2],
      ledger,
      expandedRawIds: new Set<string>(),
      onToggleRaw: () => {},
    })
  );
  assert.ok(html.includes('Consistency note: Summary says O-001 resolved but ledger shows open'));
  assert.ok(html.includes('(sign-off conflicts with own open objection O-001)'));
  assert.equal(html.includes('sign-off conflicts with own open objection O-002'), false);
  // Consistency checks never alter ledger item statuses
  assert.equal(ledger[0].status, 'open');
});

