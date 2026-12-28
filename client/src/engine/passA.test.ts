import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {
  AgentRecord,
  CollabRunRecord,
  CollabTickerState,
  FinalOutputRecord,
  MessageRecord,
  ModelRecord,
} from '../db/types.ts';
import { callAgentModel } from './callAgentModel.ts';
import {
  MAX_TICKER_ITEMS,
  STILL_WORKING_THRESHOLD_MS,
  appendTickerEvent,
  clampTickerLabel,
  clearProjectRunSnapshot,
  decideInterruptedRunRecovery,
  dismissCompletionBanner,
  formatElapsedShort,
  getProjectRunSnapshot,
  groupDiscussionMessages,
  hydrateTickerFromRun,
  markTickerItemState,
  recoverOrphanedFinalOutputRecord,
  resetAllRunSnapshotsForTests,
  shouldShowStillWorking,
  sortDiscussionMessages,
  subscribeToProjectRun,
  updateProjectRunSnapshot,
} from './runStore.ts';
import { deriveRunDisplayStatus } from './runStatus.ts';

function makeRun(overrides: Partial<CollabRunRecord> = {}): CollabRunRecord {
  return {
    project_id: 'proj-a',
    status: 'idle',
    max_rounds: 5,
    current_round: 0,
    current_agent_id: null,
    current_agent_name: null,
    end_reason: null,
    end_explanation: null,
    deadlocked_objection_ids: [],
    skipped_agents: [],
    tokens_in: 0,
    tokens_out: 0,
    test_mode: false,
    test_scenario: null,
    approved_requirements_id: null,
    approved_requirements_version: null,
    paused_error: null,
    pause_requested: false,
    started_at: null,
    ended_at: null,
    updated_at: 1,
    ...overrides,
  };
}

function makeModel(overrides: Partial<ModelRecord> = {}): ModelRecord {
  return {
    id: 'm1',
    display_name: 'Primary Model',
    provider_type: 'openai_compatible',
    base_url: 'https://api.example.com/v1',
    model_id: 'model-1',
    key_last4: '1234',
    has_key: true,
    context_window: 32_000,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'a1',
    project_id: 'proj-a',
    kind: 'agent',
    name: 'Researcher',
    primary_tag: 'researcher',
    secondary_tags: [],
    model_id: 'm1',
    fallback_model_ids: ['m2'],
    position: 1,
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

test('runStore: reattaching after unmount/remount preserves live run state and ticker', () => {
  resetAllRunSnapshotsForTests();

  const receivedBeforeUnmount: string[] = [];
  const unsub1 = subscribeToProjectRun('proj-a', (snap) => {
    receivedBeforeUnmount.push(snap.liveStatus);
  });

  updateProjectRunSnapshot('proj-a', { active: true, starting: false, startedAt: 1000 });
  appendTickerEvent('proj-a', 'Round 1 started', 'done', { key: 'r1', at: 1010 });
  appendTickerEvent('proj-a', 'Researcher reviewing...', 'in_progress', {
    key: 'turn-r1-a1',
    at: 1020,
  });

  // Simulate unmount
  unsub1();
  const countAtUnmount = receivedBeforeUnmount.length;

  // Engine keeps emitting while UI is unmounted
  markTickerItemState('proj-a', 'turn-r1-a1', 'done', 'Researcher finished', 2000);
  appendTickerEvent('proj-a', 'Critic reviewing...', 'in_progress', {
    key: 'turn-r1-a2',
    at: 2010,
  });

  assert.equal(receivedBeforeUnmount.length, countAtUnmount);

  // Remount: immediately read live snapshot and re-subscribe
  const reattached = getProjectRunSnapshot('proj-a');
  assert.equal(reattached.active, true);
  assert.equal(reattached.liveStatus, 'Critic reviewing...');
  assert.equal(reattached.ticker.length, 3);
  assert.equal(reattached.ticker[1].label, 'Researcher finished');
  assert.equal(reattached.ticker[1].state, 'done');
  assert.equal(reattached.ticker[2].label, 'Critic reviewing...');
});

test('runStore: Project A updates never notify or mutate Project B', () => {
  resetAllRunSnapshotsForTests();

  let bCalls = 0;
  const unsubB = subscribeToProjectRun('proj-b', () => {
    bCalls += 1;
  });

  updateProjectRunSnapshot('proj-a', { active: true, liveStatus: 'Project A running' }, ['run_state']);
  appendTickerEvent('proj-a', 'Alpha finished', 'done', { changedStores: ['messages'] });

  assert.equal(bCalls, 0);
  assert.equal(getProjectRunSnapshot('proj-b').active, false);
  assert.equal(getProjectRunSnapshot('proj-b').liveStatus, '');
  assert.equal(getProjectRunSnapshot('proj-b').ticker.length, 0);

  unsubB();
});

test('runStore: throwing subscriber never crashes engine emitter', () => {
  resetAllRunSnapshotsForTests();

  let secondCalled = false;
  const unsub1 = subscribeToProjectRun('proj-a', () => {
    throw new Error('boom from UI');
  });
  const unsub2 = subscribeToProjectRun('proj-a', () => {
    secondCalled = true;
  });

  assert.doesNotThrow(() => {
    appendTickerEvent('proj-a', 'Round 1 started', 'done');
  });
  assert.equal(secondCalled, true);

  unsub1();
  unsub2();
});

test('deriveRunDisplayStatus: never shows false Paused on start/resume and distinguishes end states', () => {
  resetAllRunSnapshotsForTests();

  // Starting before DB status flips or liveStatus fills -> still 'running'
  assert.equal(
    deriveRunDisplayStatus(makeRun({ status: 'idle' }), { active: false, starting: true }),
    'running'
  );
  assert.equal(
    deriveRunDisplayStatus(makeRun({ status: 'paused' }), { active: true, starting: false }),
    'running'
  );
  assert.equal(
    deriveRunDisplayStatus(makeRun({ status: 'running' }), { active: true, starting: false }),
    'running'
  );

  // Interrupted, failed, paused, stopped, finished
  assert.equal(
    deriveRunDisplayStatus(
      makeRun({
        status: 'paused',
        interrupted: true,
        paused_error: {
          agent_id: 'o',
          agent_name: 'Orch',
          kind: 'orchestrator',
          model_id: null,
          model_name: 'Interrupted',
          error_type: 'interrupted',
          message: 'Reloaded',
          at: 1,
        },
      }),
      { active: false, starting: false }
    ),
    'interrupted'
  );
  assert.equal(
    deriveRunDisplayStatus(
      makeRun({
        status: 'paused',
        paused_error: {
          agent_id: 'a1',
          agent_name: 'Agent',
          kind: 'agent',
          model_id: 'm1',
          model_name: 'Model',
          error_type: 'other',
          message: 'Unexpected error',
          at: 1,
        },
      }),
      { active: false, starting: false }
    ),
    'failed'
  );
  assert.equal(
    deriveRunDisplayStatus(makeRun({ status: 'paused', paused_error: null }), {
      active: false,
      starting: false,
    }),
    'paused'
  );
  assert.equal(
    deriveRunDisplayStatus(makeRun({ status: 'ended', end_reason: 'stopped_by_user' }), {
      active: false,
      starting: false,
    }),
    'stopped'
  );
  assert.equal(
    deriveRunDisplayStatus(makeRun({ status: 'ended', end_reason: 'early_exit' }), {
      active: false,
      starting: false,
    }),
    'finished'
  );
});

test('decideInterruptedRunRecovery: recovers orphan only when lock acquired and no local loop', () => {
  assert.equal(
    decideInterruptedRunRecovery({
      storedStatus: 'running',
      localLoopActive: false,
      localStarting: false,
      lockAcquired: true,
    }),
    'recover'
  );
  assert.equal(
    decideInterruptedRunRecovery({
      storedStatus: 'running',
      localLoopActive: false,
      localStarting: false,
      lockAcquired: false,
    }),
    'keep_other_tab'
  );
  assert.equal(
    decideInterruptedRunRecovery({
      storedStatus: 'running',
      localLoopActive: true,
      localStarting: false,
      lockAcquired: true,
    }),
    'noop'
  );
  assert.equal(
    decideInterruptedRunRecovery({
      storedStatus: 'paused',
      localLoopActive: false,
      localStarting: false,
      lockAcquired: true,
    }),
    'noop'
  );
});

test('recoverOrphanedFinalOutputRecord: converts stuck generating records to partial or failed', () => {
  const partialSource: FinalOutputRecord = {
    id: 'out-1',
    project_id: 'proj-a',
    version: 1,
    architecture: 'Arch text',
    unresolved_tradeoffs: '',
    development_prompt: '',
    created_at: 100,
    edited_at: null,
    status: 'generating',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'pending',
      development_prompt: 'pending',
    },
    source: {
      end_reason: 'early_exit',
      rounds: 2,
      ledger_counts: { by_type: { decision: 1, open_issue: 0, proposal: 0, objection: 0 }, by_status: {}, total: 1 },
      models_used: { architecture: 'Model A' },
      unresolved_ids: [],
    },
  };

  const recoveredPartial = recoverOrphanedFinalOutputRecord(partialSource, 200);
  assert.ok(recoveredPartial);
  assert.equal(recoveredPartial.status, 'partial');
  assert.equal(recoveredPartial.part_status.architecture, 'complete');
  assert.equal(recoveredPartial.part_status.unresolved_tradeoffs, 'failed');
  assert.equal(recoveredPartial.part_status.development_prompt, 'failed');
  assert.match(recoveredPartial.source.part_errors?.unresolved_tradeoffs ?? '', /interrupted/i);

  const allPending: FinalOutputRecord = {
    ...partialSource,
    architecture: '',
    part_status: {
      architecture: 'pending',
      unresolved_tradeoffs: 'pending',
      development_prompt: 'pending',
    },
  };
  const recoveredFailed = recoverOrphanedFinalOutputRecord(allPending, 200);
  assert.ok(recoveredFailed);
  assert.equal(recoveredFailed.status, 'failed');

  assert.equal(
    recoverOrphanedFinalOutputRecord({ ...partialSource, status: 'complete' }, 200),
    null
  );
});

test('15-second Still working watchdog and elapsed formatting', () => {
  const activeSnap = { active: true, finalOutputActive: false, lastActivityAt: 10_000 };
  assert.equal(shouldShowStillWorking(activeSnap, 10_000 + STILL_WORKING_THRESHOLD_MS - 1), false);
  assert.equal(shouldShowStillWorking(activeSnap, 10_000 + STILL_WORKING_THRESHOLD_MS), true);
  assert.equal(
    shouldShowStillWorking({ active: false, finalOutputActive: true, lastActivityAt: 10_000 }, 30_000),
    true
  );
  assert.equal(
    shouldShowStillWorking({ active: false, finalOutputActive: false, lastActivityAt: 10_000 }, 60_000),
    false
  );

  assert.equal(formatElapsedShort(15_400), '15s');
  assert.equal(formatElapsedShort(65_000), '1m 05s');
});

test('ticker persistence, cap, clamp, and completion banner dismissal', () => {
  resetAllRunSnapshotsForTests();

  const saved = [
    { id: '1', label: 'Review started', state: 'done' as const, at: 1 },
    { id: '2', label: 'Done', state: 'done' as const, at: 2 },
  ];
  hydrateTickerFromRun('proj-a', saved);
  assert.equal(getProjectRunSnapshot('proj-a').ticker.length, 2);

  // Hydrate should not clobber an active live ticker
  updateProjectRunSnapshot('proj-a', { active: true, completionBanner: { id: 'b1', text: 'Done', tone: 'ok' } });
  hydrateTickerFromRun('proj-a', [{ id: 'x', label: 'Old', state: 'done', at: 1 }]);
  assert.equal(getProjectRunSnapshot('proj-a').ticker.length, 2);

  dismissCompletionBanner('proj-a');
  assert.equal(getProjectRunSnapshot('proj-a').completionBanner, null);

  // Cap at MAX_TICKER_ITEMS
  for (let i = 0; i < MAX_TICKER_ITEMS + 25; i += 1) {
    appendTickerEvent('proj-cap', `Step ${i}`, 'done', { at: i });
  }
  assert.equal(getProjectRunSnapshot('proj-cap').ticker.length, MAX_TICKER_ITEMS);

  assert.ok(clampTickerLabel('a '.repeat(80)).length <= 64);

  clearProjectRunSnapshot('proj-a');
  assert.equal(getProjectRunSnapshot('proj-a').ticker.length, 0);
});

test('sortDiscussionMessages & groupDiscussionMessages: deterministic seq tie-break and trailing exit group', () => {
  const mk = (id: string, overrides: Partial<MessageRecord>): MessageRecord => ({
    id,
    project_id: 'p1',
    channel: 'agent_discussion',
    author: 'agent',
    content: id,
    round: 1,
    model_used: null,
    tokens_in: 0,
    tokens_out: 0,
    created_at: 1000,
    attachment_ids: [],
    ...overrides,
  });

  const msgs = [
    mk('m-exit', { author: 'orchestrator', event_kind: 'exit', round: null, created_at: 1000, seq: 4 }),
    mk('m-b', { created_at: 1000, seq: 3 }),
    mk('m-a', { created_at: 1000, seq: 2 }),
    mk('m-kickoff', { author: 'orchestrator', event_kind: 'kickoff', round: null, created_at: 1000, seq: 1 }),
  ];

  const sorted = sortDiscussionMessages(msgs);
  assert.deepEqual(
    sorted.map((m) => m.id),
    ['m-kickoff', 'm-a', 'm-b', 'm-exit']
  );

  // Clock skew: lower created_at with higher seq still sorts after
  const skewed = sortDiscussionMessages([
    mk('later-seq', { created_at: 900, seq: 2 }),
    mk('earlier-seq', { created_at: 1200, seq: 1 }),
  ]);
  assert.deepEqual(
    skewed.map((m) => m.id),
    ['earlier-seq', 'later-seq']
  );

  const groups = groupDiscussionMessages(msgs);
  assert.deepEqual(
    groups.map((g) => g.key),
    ['run-events', 'r-1', 'run-ended']
  );
  assert.equal(groups[0].label, 'Review updates');
  assert.equal(groups[2].label, 'Run ended');
  assert.equal(groups[2].items[0].id, 'm-exit');
});

test('callAgentModel emits ticker events for pre-flight skip, context-too-small, rate-limit retry, failover, and committed swap', async () => {
  const tickerEvents: Array<{ label: string; state: CollabTickerState }> = [];
  const primary = makeModel({ id: 'm1', display_name: 'Model Exhausted', status: 'exhausted', cooldown_until: Date.now() + 60_000 });
  const backup = makeModel({ id: 'm2', display_name: 'Backup Model', status: 'active' });
  const agent = makeAgent({ model_id: 'm1', fallback_model_ids: ['m2'] });

  let invokeCount = 0;
  const res = await callAgentModel({
    agent,
    initialModel: primary,
    round: 1,
    step: 'agent_turn',
    onTicker: (label, state) => tickerEvents.push({ label, state }),
    buildRequest: () => ({ ok: true, messages: [{ role: 'user', content: 'hi' }] }),
    getMinimumContextTokens: () => 100,
    deps: {
      loadModels: async () => [primary, backup],
      sleep: async () => true,
      commitSwap: async (agentId, newModelId, reason) => ({
        agent: { ...agent, id: agentId, model_id: newModelId },
        swap: {
          id: 'sw-1',
          project_id: 'proj-a',
          agent_id: agentId,
          agent_name: agent.name,
          from_model_id: 'm1',
          from_model_name: primary.display_name,
          to_model_id: newModelId,
          to_model_name: backup.display_name,
          reason,
          detail: '',
          round: 1,
          step: 'agent_turn',
          at: 1,
        },
      }),
      invokeModel: async () => {
        invokeCount += 1;
        if (invokeCount === 1) {
          return {
            text: '',
            modelDisplayName: backup.display_name,
            modelId: backup.model_id,
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            latencyMs: 10,
            error: { type: 'rate_limit', message: '429' },
          };
        }
        return {
          text: '{}',
          modelDisplayName: backup.display_name,
          modelId: backup.model_id,
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          latencyMs: 20,
          error: null,
        };
      },
    },
  });

  assert.equal(res.kind, 'ok');
  assert.ok(tickerEvents.some((e) => e.label.includes('Skipped Model Exhausted') && e.state === 'problem'));
  assert.ok(tickerEvents.some((e) => e.label.includes('Switched to Backup Model') && e.state === 'done'));
  assert.ok(tickerEvents.some((e) => e.label.includes('Rate limit wait') && e.state === 'waiting'));

  // Context-too-small failover ticker
  const ctxEvents: Array<{ label: string; state: CollabTickerState }> = [];
  const tiny = makeModel({ id: 'm1', display_name: 'Tiny Model', status: 'active' });
  await callAgentModel({
    agent: makeAgent({ model_id: 'm1', fallback_model_ids: ['m2'] }),
    initialModel: tiny,
    round: 1,
    step: 'agent_turn',
    onTicker: (label, state) => ctxEvents.push({ label, state }),
    buildRequest: (m) =>
      m.id === 'm1'
        ? { ok: false, error: 'Prompt too large' }
        : { ok: true, messages: [{ role: 'user', content: 'hi' }] },
    getMinimumContextTokens: () => 100,
    deps: {
      loadModels: async () => [tiny, backup],
      commitSwap: async (agentId, newModelId, reason) => ({
        agent: { ...agent, id: agentId, model_id: newModelId },
        swap: {
          id: 'sw-2',
          project_id: 'proj-a',
          agent_id: agentId,
          agent_name: agent.name,
          from_model_id: 'm1',
          from_model_name: tiny.display_name,
          to_model_id: newModelId,
          to_model_name: backup.display_name,
          reason,
          detail: '',
          round: 1,
          step: 'agent_turn',
          at: 2,
        },
      }),
      invokeModel: async () => ({
        text: '{}',
        modelDisplayName: backup.display_name,
        modelId: backup.model_id,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        latencyMs: 5,
        error: null,
      }),
    },
  });
  assert.ok(ctxEvents.some((e) => e.label.includes('Context too small') && e.state === 'problem'));
});

test('runner.ts lifecycle invariants: C-02 top-level catch, H-06 reset clears swaps/final_outputs, L-03 current_round 0, H-07 atomic events', () => {
  const runnerSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'client/src/engine/runner.ts'),
    'utf8'
  );
  // C-02: top-level try/catch around executeCollaborationLoopInner & no unguarded JSON.parse
  assert.match(runnerSrc, /executeCollaborationLoopInner/);
  assert.equal(/JSON\.parse\(freshRaw\.value\)/.test(runnerSrc), false);
  // H-06: clearCollaborationData deletes model_swaps and final_outputs
  assert.match(runnerSrc, /db\.model_swaps\.where\('project_id'\)\.equals\(projectId\)\.delete\(\)/);
  assert.match(runnerSrc, /db\.final_outputs\.where\('project_id'\)\.equals\(projectId\)\.delete\(\)/);
  // L-03: initial current_round is 0
  assert.match(runnerSrc, /current_round:\s*0,\s*\/\/ Set only when a round is actually created/);
  // H-07: atomic kickoff, round_summary, warning, and model_swap inside rw transactions
  assert.match(runnerSrc, /putDiscussionMessageInTx\(projectId,\s*kickoffMsg\)/);
  assert.match(runnerSrc, /putDiscussionMessageInTx\(projectId,\s*summaryMsg\)/);
  assert.match(runnerSrc, /putDiscussionMessageInTx\(projectId,\s*warnMsg\)/);
  assert.match(runnerSrc, /canCommit:\s*\(\)\s*=>\s*!stopRequests\.has\(projectId\)/);
});
