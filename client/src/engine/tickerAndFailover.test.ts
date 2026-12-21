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
  CollabTickerItem,
  LedgerItemRecord,
  ModelRecord,
  ProjectRecord,
  RequirementRecord,
  RoundRecord,
} from '@/db/types';
import { humanizeErrorMessage } from '@/providers';
import {
  appendTickerEvent,
  collapseRepeatedTickerItems,
  getProjectRunSnapshot,
  hydrateTickerFromRun,
  resetAllRunSnapshotsForTests,
  updateProjectRunSnapshot,
} from './runStore';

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

const { generateFinalOutput } = await import('./finalOutput');
const { getRunState, recoverInterruptedRunIfNeeded, stopCollaborationRun } = await import('./runner');
const { ProgressTicker } = await import('@/pages/collaboration/ProgressTicker');
const { getFinalPlanFailureBannerText } = await import('@/pages/collaboration/FinalOutputTab');

const PROJECT_ID = 'proj-ticker-failover';

function makeProject(): ProjectRecord {
  return { id: PROJECT_ID, name: 'Ticker Test Project', created_at: 1000, updated_at: 1000 };
}

function makeModel(overrides: Partial<ModelRecord> = {}): ModelRecord {
  return {
    id: overrides.id ?? 'm-primary',
    display_name: overrides.display_name ?? 'gemini-2.5-pro',
    provider_type: overrides.provider_type ?? 'gemini',
    base_url: overrides.base_url ?? 'https://generativelanguage.googleapis.com',
    model_id: overrides.model_id ?? 'gemini-2.5-pro',
    key_last4: '1234',
    has_key: true,
    context_window: 128_000,
    status: overrides.status ?? 'active',
    cooldown_until: overrides.cooldown_until ?? null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 1000,
    updated_at: 1000,
  };
}

function makeOrchestrator(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'orch-1',
    project_id: PROJECT_ID,
    kind: 'orchestrator',
    name: 'Orchestrator',
    primary_tag: 'synthesizer',
    secondary_tags: [],
    model_id: overrides.model_id ?? 'm-primary',
    fallback_model_ids: overrides.fallback_model_ids ?? [],
    fallback_mode: overrides.fallback_mode ?? 'all_models',
    position: 0,
    created_at: 1000,
    updated_at: 1000,
  };
}

function makeRunState(overrides: Partial<CollabRunRecord> = {}): CollabRunRecord {
  return {
    project_id: PROJECT_ID,
    status: 'ended',
    max_rounds: 2,
    current_round: 2,
    current_agent_id: null,
    current_agent_name: null,
    end_reason: 'deadlock',
    end_explanation: 'Deadlock reached.',
    deadlocked_objection_ids: ['O-002'],
    skipped_agents: [],
    tokens_in: 500,
    tokens_out: 300,
    test_mode: false,
    test_scenario: null,
    approved_requirements_id: 'req-1',
    approved_requirements_version: 1,
    paused_error: null,
    pause_requested: false,
    swap_count: 0,
    thrash_confirmed_at_count: 0,
    tried_failed_models: {},
    ticker_events: [],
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
        project_name: 'Ticker Test Project',
        objective: 'Verify ticker cleanup and failover.',
        problem: 'Stuck spinner and repeated failures.',
        intended_outcome: 'Reliable synthesis.',
      },
      functional_requirements: ['Close open ticker items', 'Fail over cleanly'],
      non_functional_requirements: [],
      constraints: [],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
  };
}

function makeLedger(): LedgerItemRecord[] {
  return [
    {
      id: 'O-002',
      project_id: PROJECT_ID,
      type: 'objection',
      text: 'Fact checking needs verification.',
      author_agent: 'agent-1',
      author_name: 'Critic',
      round: 1,
      updated_round: 2,
      status: 'open',
      unresolved: true,
      severity: 'medium',
      created_at: 1000,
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
      summary: 'Round 1 complete.',
      outcome: 'deadlock',
      status: 'complete',
      step: 'complete',
      end_reason: 'deadlock',
      max_rounds: 2,
      skipped_agents: [],
      next_agent_position: 0,
      agent_outputs: [],
      started_at: 1000,
      completed_at: 2000,
    },
  ];
}

async function seedFixture(options: {
  models?: ModelRecord[];
  orchestrator?: AgentRecord;
  runState?: Partial<CollabRunRecord>;
} = {}) {
  resetAllRunSnapshotsForTests();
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
  await db.models.bulkPut(options.models ?? [makeModel()]);
  await db.agents.put(options.orchestrator ?? makeOrchestrator());
  await db.requirements.put(makeRequirement());
  await db.ledger_items.bulkPut(makeLedger());
  await db.rounds.bulkPut(makeRounds());
  await db.settings.put({
    key: collabRunSettingKey(PROJECT_ID),
    value: JSON.stringify(makeRunState(options.runState)),
    updated_at: 5000,
  });
  await db.settings.put({
    key: SETTING_KEYS.COLLAB_TEST_MODE,
    value: 'false',
    updated_at: 5000,
  });
}

function okText(part: string): string {
  if (part.includes('Part 1')) return '# Architecture\n\nClean layered system with persistent storage.';
  if (part.includes('Part 2')) return '# Unresolved Trade-offs\n\n- O-002: Fact checking needs verification.';
  return '# Build Prompt\n\nBuild the system and keep O-002 visible.';
}

test('Final Output fail, cancel, and throw leave zero in_progress/waiting ticker items', async () => {
  // 1. Failure
  await seedFixture();
  const failed = await generateFinalOutput(
    PROJECT_ID,
    {},
    {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async () => ({
          text: '',
          usage: { inputTokens: 100, outputTokens: 0, totalTokens: 100 },
          modelId: 'gemini-2.5-pro',
          modelDisplayName: 'gemini-2.5-pro',
          latencyMs: 10,
          error: { type: 'bad_request', message: 'Invalid payload.' },
        }),
      },
      newId: () => 'out-fail',
    }
  );
  assert.equal(failed.status, 'failed');
  let snap = getProjectRunSnapshot(PROJECT_ID);
  assert.equal(snap.finalOutputActive, false);
  assert.equal(
    snap.ticker.filter((t) => t.state === 'in_progress' || t.state === 'waiting').length,
    0
  );
  const savedAfterFail = await getRunState(PROJECT_ID);
  assert.equal(
    (savedAfterFail.ticker_events ?? []).filter((t) => t.state === 'in_progress' || t.state === 'waiting').length,
    0
  );

  // 2. Cancel
  await seedFixture();
  const controller = new AbortController();
  controller.abort();
  const cancelled = await generateFinalOutput(
    PROJECT_ID,
    { signal: controller.signal },
    {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async () => ({
          text: '',
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          modelId: 'gemini-2.5-pro',
          modelDisplayName: 'gemini-2.5-pro',
          latencyMs: 10,
          error: { type: 'other', message: 'Request cancelled' },
        }),
      },
      newId: () => 'out-cancel',
    }
  );
  assert.equal(cancelled.status, 'failed');
  snap = getProjectRunSnapshot(PROJECT_ID);
  assert.equal(
    snap.ticker.filter((t) => t.state === 'in_progress' || t.state === 'waiting').length,
    0
  );

  // 3. Throw
  await seedFixture();
  await assert.rejects(
    () =>
      generateFinalOutput(
        PROJECT_ID,
        {},
        {
          callAgentModelDeps: {
            loadModels: async () => [makeModel()],
            hasModelKey: () => true,
            invokeModel: async () => {
              throw new Error('Unexpected crash');
            },
          },
          newId: () => 'out-throw',
        }
      ),
    /Unexpected crash/
  );
  snap = getProjectRunSnapshot(PROJECT_ID);
  assert.equal(snap.finalOutputActive, false);
  assert.equal(
    snap.ticker.filter((t) => t.state === 'in_progress' || t.state === 'waiting').length,
    0
  );
});

test('stopCollaborationRun leaves no in_progress ticker items in ended run state', async () => {
  await seedFixture({
    runState: { status: 'paused', end_reason: null, ended_at: null },
  });
  appendTickerEvent(PROJECT_ID, 'Critique agent reviewing...', 'in_progress', {
    key: 'turn-r2-a1',
  });
  appendTickerEvent(PROJECT_ID, 'Waiting 5s to retry', 'waiting', {
    key: 'retry-r2-a1',
  });

  const stopped = await stopCollaborationRun(PROJECT_ID);
  assert.equal(stopped.status, 'ended');
  assert.equal(stopped.end_reason, 'stopped_by_user');
  const openInSaved = (stopped.ticker_events ?? []).filter(
    (t) => t.state === 'in_progress' || t.state === 'waiting'
  );
  assert.equal(openInSaved.length, 0);
});

test('rehydrating a stale saved ticker converts in_progress to interrupted and persists cleanup, while preserving active operations', async () => {
  const staleEvents: CollabTickerItem[] = [
    { id: '1', label: 'Round 2 wrapped up', state: 'done', at: 1000 },
    { id: '2', label: 'Synthesizing final plan', state: 'in_progress', at: 2000, key: 'final-output-old' },
  ];

  // Active operation must NOT be touched
  resetAllRunSnapshotsForTests();
  hydrateTickerFromRun('proj-active', staleEvents, { isActive: true });
  assert.equal(getProjectRunSnapshot('proj-active').ticker[1].state, 'in_progress');

  // Inactive ended run: recoverInterruptedRunIfNeeded cleans AND persists back to IndexedDB
  await seedFixture({
    runState: { status: 'ended', ticker_events: staleEvents },
  });
  await recoverInterruptedRunIfNeeded(PROJECT_ID);

  const memTicker = getProjectRunSnapshot(PROJECT_ID).ticker;
  assert.equal(memTicker[1].state, 'problem');
  assert.match(memTicker[1].label, /interrupted/i);

  const persisted = await getRunState(PROJECT_ID);
  assert.equal(persisted.ticker_events?.[1]?.state, 'problem');
  assert.match(persisted.ticker_events?.[1]?.label ?? '', /interrupted/i);

  // Also verify ProgressTicker never renders a spinner or "Still working" when not busy
  updateProjectRunSnapshot(PROJECT_ID, {
    active: false,
    starting: false,
    finalOutputActive: false,
    lastActivityAt: Date.now() - 60_000,
  });
  const html = renderToStaticMarkup(
    React.createElement(ProgressTicker, {
      displayStatus: 'finished',
      snapshot: {
        ...getProjectRunSnapshot(PROJECT_ID),
        ticker: staleEvents,
      },
    })
  );
  assert.ok(!html.includes('animate-spin'));
  assert.ok(!html.includes('Still working'));
});

test('collapseRepeatedTickerItems collapses repeated failures into one line with attempt marker', () => {
  const items: CollabTickerItem[] = [
    { id: '1', label: 'Architecture / Plan failed', state: 'problem', at: 1 },
    { id: '2', label: 'Final plan failed', state: 'problem', at: 2 },
    { id: '3', label: 'Architecture / Plan failed', state: 'problem', at: 3 },
    { id: '4', label: 'Final plan failed', state: 'problem', at: 4 },
  ];
  const collapsed = collapseRepeatedTickerItems(items);
  assert.equal(collapsed.length, 2);
  assert.equal(collapsed[0].label, 'Architecture / Plan failed (attempt 2)');
  assert.equal(collapsed[1].label, 'Final plan failed (attempt 2)');
});

test('Final Output skips exhausted/run-failed model under all_models even after 11 prior swaps and completes on healthy model', async () => {
  const futureCooldown = Date.now() + 60 * 60 * 1000;
  const mExhausted = makeModel({
    id: 'm-gemini',
    display_name: 'gemini-2.5-pro',
    status: 'active',
    cooldown_until: null,
  });
  const mHealthy = makeModel({
    id: 'm-backup',
    display_name: 'claude-backup',
    provider_type: 'anthropic',
    base_url: 'https://api.anthropic.com',
    model_id: 'claude-sonnet',
    status: 'active',
  });

  await seedFixture({
    models: [mExhausted, mHealthy],
    orchestrator: makeOrchestrator({
      model_id: mExhausted.id,
      fallback_mode: 'all_models',
    }),
    runState: {
      swap_count: 11,
      thrash_confirmed_at_count: 0,
      tried_failed_models: {
        'm-gemini': { reason: 'quota_exhausted', cooldown_until: futureCooldown, at: Date.now() },
      },
    },
  });

  const calledModelIds: string[] = [];
  const result = await generateFinalOutput(
    PROJECT_ID,
    {},
    {
      callAgentModelDeps: {
        loadModels: async () => [mExhausted, mHealthy],
        hasModelKey: () => true,
        invokeModel: async (modelId, msgs) => {
          calledModelIds.push(modelId);
          return {
            text: okText(msgs[0]?.content ?? ''),
            usage: { inputTokens: 100, outputTokens: 100, totalTokens: 200 },
            modelId,
            modelDisplayName: modelId === 'm-backup' ? 'claude-backup' : 'gemini-2.5-pro',
            latencyMs: 25,
            error: null,
          };
        },
      },
      newId: () => 'out-failover-ok',
    }
  );

  assert.equal(result.status, 'complete');
  assert.ok(calledModelIds.length >= 3);
  assert.ok(!calledModelIds.includes('m-gemini'));
  assert.ok(calledModelIds.every((id) => id === 'm-backup'));
  assert.equal(result.source.models_used.architecture, 'claude-backup');
});

test('Final Output reports All models unavailable with earliest retry time when all models are exhausted', async () => {
  const soon = Date.now() + 30 * 60 * 1000;
  const m1 = makeModel({
    id: 'm-1',
    display_name: 'gemini-2.5-pro',
    status: 'exhausted',
    cooldown_until: soon,
  });
  const m2 = makeModel({
    id: 'm-2',
    display_name: 'qwen/qwen3.8-27b',
    status: 'exhausted',
    cooldown_until: soon + 10 * 60 * 1000,
  });

  await seedFixture({
    models: [m1, m2],
    orchestrator: makeOrchestrator({
      model_id: m1.id,
      fallback_mode: 'all_models',
    }),
  });

  let thrownMessage = '';
  await assert.rejects(
    () =>
      generateFinalOutput(
        PROJECT_ID,
        {},
        {
          callAgentModelDeps: {
            loadModels: async () => [m1, m2],
            hasModelKey: () => true,
            invokeModel: async () => {
              throw new Error('Should not invoke exhausted models');
            },
          },
          newId: () => 'out-all-exhausted',
        }
      ),
    (err: unknown) => {
      thrownMessage = err instanceof Error ? err.message : String(err);
      return true;
    }
  );

  assert.match(thrownMessage, /All models unavailable, earliest retry at/i);
  assert.match(humanizeErrorMessage(thrownMessage), /All models unavailable, earliest retry at/i);

  const humanizedFromFailover = humanizeErrorMessage(
    'All models unavailable for Orchestrator. quota_exhausted. Skipped: gemini-2.5-pro (exhausted). Earliest cooldown ends at 04:00:00.'
  );
  assert.match(humanizedFromFailover, /All models unavailable, earliest retry at 04:00:00/i);

  const banner = getFinalPlanFailureBannerText({
    version: 5,
    status: 'failed',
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
      models_used: {},
      unresolved_ids: ['O-002'],
      part_errors: {
        architecture:
          'All models unavailable for Orchestrator. quota_exhausted. Earliest cooldown ends at 04:00:00.',
      },
    },
  });
  assert.match(banner, /All models unavailable, earliest retry at 04:00:00/i);
});
