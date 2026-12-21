import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { collabRunSettingKey, db, SETTING_KEYS } from '@/db';
import type {
  AgentRecord,
  CollabRunRecord,
  FinalOutputRecord,
  LedgerItemRecord,
  ModelRecord,
  ProjectRecord,
  RequirementRecord,
  RoundRecord,
} from '@/db/types';
import { loadKeyStore, setAccessToken, setModelKey } from '@/vault';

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
  COLLAB_DISPLAY_STATUS,
  ENGINE_ROUND_STATUS,
  ENGINE_RUN_STATUS,
  FINAL_OUTPUT_STATUS,
  ROUND_DISPLAY_STATUS,
  RUN_DISPLAY_STATUS_META,
  UNREADABLE_RUN_STATUS_MESSAGE,
  deriveRoundDisplayStatus,
  deriveRunDisplayStatus,
  formatRunStatusBlock,
  getFinalOutputStatusSummary,
  readPersistedRunStatus,
  resetAllRunSnapshotsForTests,
  setCollabTestMode,
  startCollaborationRun,
} = await import('@/engine');

const { buildOrchestratorContext, sendOrchestratorMessage } = await import('@/orchestrator');

async function resetDb() {
  resetAllRunSnapshotsForTests();
  await db.delete();
  await db.open();
}

function makeProject(id = 'proj-status-1'): ProjectRecord {
  return {
    id,
    name: 'Status Verification Project',
    created_at: 1_000,
    updated_at: 1_000,
  };
}

function makeModel(id = 'm-orch'): ModelRecord {
  return {
    id,
    display_name: 'Orch Model',
    provider_type: 'openai_compatible',
    base_url: 'https://api.example.com/v1',
    model_id: 'gpt-test',
    key_last4: '9999',
    has_key: true,
    context_window: 32_000,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 1_000,
    updated_at: 1_000,
  };
}

function makeAgent(
  id: string,
  projectId: string,
  kind: 'orchestrator' | 'agent',
  position: number,
  modelId: string
): AgentRecord {
  return {
    id,
    project_id: projectId,
    kind,
    name: kind === 'orchestrator' ? 'Lead Orchestrator' : `Specialist ${position}`,
    primary_tag: kind === 'agent' ? 'critic' : null,
    secondary_tags: [],
    model_id: modelId,
    position,
    created_at: 1_000,
    updated_at: 1_000,
  };
}

function makeApprovedReq(projectId: string): RequirementRecord {
  return {
    id: 'req-1',
    project_id: projectId,
    version: 1,
    status: 'approved',
    created_at: 1_000,
    updated_at: 1_000,
    approved_at: 1_000,
    content: {
      project_overview: {
        project_name: 'Status Verification Project',
        objective: 'Verify review status reaches orchestrator chat.',
        problem: 'Chat lacked run state visibility.',
        intended_outcome: 'Accurate review status reporting.',
      },
      final_output: {
        deliverable: 'Software architecture spec',
        structure: 'Architecture, trade-offs, build prompt',
        format: 'Markdown',
        confirmed: true,
      },
      functional_requirements: ['Report round status accurately.'],
      non_functional_requirements: [{ category: 'Reliability', items: ['No stale cache.'] }],
      constraints: ['Local-first browser storage.'],
      assumptions: [],
      open_questions: [],
      important_decisions: ['Use shared status constants.'],
    },
  };
}

function makeRunRecord(
  projectId: string,
  overrides: Partial<CollabRunRecord> = {}
): CollabRunRecord {
  return {
    project_id: projectId,
    status: ENGINE_RUN_STATUS.IDLE,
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
    approved_requirements_id: 'req-1',
    approved_requirements_version: 1,
    paused_error: null,
    pause_requested: false,
    started_at: null,
    ended_at: null,
    updated_at: 1_000,
    ...overrides,
  };
}

function makeRoundRecord(
  projectId: string,
  num: number,
  overrides: Partial<RoundRecord> = {}
): RoundRecord {
  return {
    id: `${projectId}:r${num}`,
    project_id: projectId,
    number: num,
    summary: `Round ${num} aligned on scope and flagged latency risk.`,
    outcome: null,
    status: ENGINE_ROUND_STATUS.COMPLETE,
    step: 'complete',
    end_reason: null,
    max_rounds: 5,
    skipped_agents: [],
    next_agent_position: 1,
    agent_outputs: [
      {
        agent_id: 'a1',
        agent_name: 'Specialist 1',
        primary_tag: 'critic',
        position: 1,
        model_used: 'Test Model',
        tokens_in: 100,
        tokens_out: 50,
        latency_ms: 200,
        status: 'valid',
        validation_error: null,
        raw_response: 'SECRET_FULL_RAW_TRANSCRIPT_MUST_NOT_LEAK_INTO_CHAT_RUN_STATUS',
        output: {
          agreements: [{ ref: 'D-001', note: 'Agree on local IndexedDB' }],
          objections: [],
          proposals: [],
          position_changes: [],
        },
        created_at: 2_000 + num * 100,
      },
    ],
    started_at: 2_000,
    completed_at: 2_500 + num * 100,
    ...overrides,
  };
}

function makeFinalOutput(
  projectId: string,
  overrides: Partial<FinalOutputRecord> = {}
): FinalOutputRecord {
  return {
    id: 'out-1',
    project_id: projectId,
    version: 1,
    mode: 'software_build',
    architecture: 'Architecture text',
    unresolved_tradeoffs: '',
    development_prompt: '',
    created_at: 5_000,
    edited_at: null,
    source: {
      mode: 'software_build',
      end_reason: 'early_exit',
      rounds: 2,
      ledger_counts: {
        by_type: { decision: 1, open_issue: 0, proposal: 0, objection: 0 },
        by_status: { active: 1 },
        total: 1,
      },
      models_used: { architecture: 'Orch Model' },
      unresolved_ids: [],
    },
    status: FINAL_OUTPUT_STATUS.COMPLETE,
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'complete',
    },
    ...overrides,
  };
}

async function seedChatFixture(projectId = 'proj-status-1') {
  await resetDb();
  await loadKeyStore();
  await setAccessToken('test-proxy-token');
  await setModelKey('m-orch', 'test-api-key');

  await db.projects.put(makeProject(projectId));
  await db.models.put(makeModel('m-orch'));
  await db.agents.put(makeAgent('orch-1', projectId, 'orchestrator', 0, 'm-orch'));
  await db.agents.put(makeAgent('a-1', projectId, 'agent', 1, 'm-orch'));
  await db.tags.put({
    id: 'critic',
    name: 'Critic',
    category: 'Review',
    mission: 'Find gaps.',
    focus_areas: ['Edge cases'],
    challenges: [],
    out_of_scope: [],
    output_format: 'JSON',
    is_seeded: true,
    updated_at: 1_000,
  });
  await db.requirements.put(makeApprovedReq(projectId));
}

function installMockChatFetch(capturedPayloads: Array<{ messages: Array<{ role: string; content: string }> }>) {
  const origWindow = (globalThis as { window?: unknown }).window;
  const origFetch = globalThis.fetch;
  (globalThis as { window?: unknown }).window = globalThis;

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const outer = init?.body ? JSON.parse(String(init.body)) : {};
    const inner = (outer.body ?? outer) as { messages?: Array<{ role: string; content: string }> };
    const msgs = inner.messages ?? [];
    capturedPayloads.push({ messages: msgs });
    const ctxText = msgs.map((m) => m.content).join('\n');
    const overallMatch = ctxText.match(/Overall state:\s*([^\n]+)/);
    const reply = overallMatch
      ? `Observed status: ${overallMatch[1]}`
      : UNREADABLE_RUN_STATUS_MESSAGE;

    return new Response(
      JSON.stringify({
        choices: [{ message: { content: reply }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 15, total_tokens: 115 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  return () => {
    globalThis.fetch = origFetch;
    if (origWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = origWindow;
    }
  };
}

test('formatRunStatusBlock renders every required state accurately and omits full transcripts', () => {
  const projectId = 'proj-states';
  const ledger: LedgerItemRecord[] = [
    {
      id: 'D-001',
      project_id: projectId,
      type: 'decision',
      text: 'Persist runs in Dexie',
      author_agent: 'orchestrator',
      author_name: 'Lead',
      round: 1,
      severity: null,
      status: 'active',
      created_at: 2_100,
      updated_round: 1,
    },
    {
      id: 'I-001',
      project_id: projectId,
      type: 'open_issue',
      text: 'Verify free-tier token budget',
      author_agent: 'a1',
      author_name: 'Specialist 1',
      round: 1,
      severity: 'medium',
      status: 'open',
      created_at: 2_200,
      updated_round: 1,
    },
  ];

  // 1. Not started
  const notStarted = formatRunStatusBlock({
    kind: 'ok',
    displayStatus: COLLAB_DISPLAY_STATUS.IDLE,
    runState: makeRunRecord(projectId, { status: ENGINE_RUN_STATUS.IDLE, max_rounds: 5 }),
    rounds: [],
    ledgerItems: [],
    latestFinalOutput: null,
  });
  assert.match(notStarted.text, /Overall state: not started/);
  assert.match(notStarted.text, /0 of 5 total max \(0 completed\)/);
  assert.match(notStarted.text, /Final Output \/ Final plan: not generated yet/);

  // 2. In progress
  const r1Complete = makeRoundRecord(projectId, 1);
  const r2Running = makeRoundRecord(projectId, 2, {
    status: ENGINE_ROUND_STATUS.IN_PROGRESS,
    step: 'agent_turns',
    summary: '',
    completed_at: null,
  });
  const inProgress = formatRunStatusBlock({
    kind: 'ok',
    displayStatus: COLLAB_DISPLAY_STATUS.RUNNING,
    runState: makeRunRecord(projectId, {
      status: ENGINE_RUN_STATUS.RUNNING,
      current_round: 2,
      max_rounds: 5,
      current_agent_name: 'Specialist 1',
      started_at: 1_500,
    }),
    rounds: [r1Complete, r2Running],
    ledgerItems: ledger,
    latestFinalOutput: null,
  });
  assert.match(inProgress.text, /Overall state: in progress \(active: Specialist 1\)/);
  assert.match(inProgress.text, /current round 2 of 5 total max \(1 completed\)/);
  assert.match(inProgress.text, /- Round 1: complete/);
  assert.match(inProgress.text, /- Round 2: running/);
  assert.match(inProgress.text, /- Rounds 3\.\.5: pending/);
  assert.equal(
    inProgress.text.includes('SECRET_FULL_RAW_TRANSCRIPT_MUST_NOT_LEAK_INTO_CHAT_RUN_STATUS'),
    false
  );

  // 3. Paused
  const paused = formatRunStatusBlock({
    kind: 'ok',
    displayStatus: COLLAB_DISPLAY_STATUS.PAUSED,
    runState: makeRunRecord(projectId, {
      status: ENGINE_RUN_STATUS.PAUSED,
      current_round: 2,
      max_rounds: 5,
      started_at: 1_500,
    }),
    rounds: [r1Complete, r2Running],
    ledgerItems: ledger,
    latestFinalOutput: null,
  });
  assert.match(paused.text, /Overall state: paused/);
  assert.match(paused.text, /- Round 2: pending/);

  // 4. Failed
  const failed = formatRunStatusBlock({
    kind: 'ok',
    displayStatus: COLLAB_DISPLAY_STATUS.FAILED,
    runState: makeRunRecord(projectId, {
      status: ENGINE_RUN_STATUS.PAUSED,
      current_round: 2,
      max_rounds: 5,
      started_at: 1_500,
      paused_error: {
        agent_id: 'a1',
        agent_name: 'Specialist 1',
        kind: 'agent',
        model_id: 'm1',
        model_name: 'Model One',
        error_type: 'rate_limit',
        message: 'Rate limit exceeded on all fallbacks',
        at: 3_000,
      },
    }),
    rounds: [r1Complete, r2Running],
    ledgerItems: ledger,
    latestFinalOutput: null,
  });
  assert.match(failed.text, /Overall state: failed/);
  assert.match(failed.text, /Rate limit exceeded on all fallbacks/);
  assert.match(failed.text, /- Round 2: failed/);

  // 5. Finished (complete Final plan)
  const endedAt = Date.UTC(2026, 11, 20, 12, 0, 0);
  const r2Complete = makeRoundRecord(projectId, 2, {
    outcome: 'early_exit',
    end_reason: 'early_exit',
    completed_at: endedAt,
  });
  const finished = formatRunStatusBlock({
    kind: 'ok',
    displayStatus: COLLAB_DISPLAY_STATUS.FINISHED,
    runState: makeRunRecord(projectId, {
      status: ENGINE_RUN_STATUS.ENDED,
      current_round: 2,
      max_rounds: 5,
      end_reason: 'early_exit',
      end_explanation: 'All high concerns resolved.',
      started_at: 1_500,
      ended_at: endedAt,
    }),
    rounds: [r1Complete, r2Complete],
    ledgerItems: ledger,
    latestFinalOutput: makeFinalOutput(projectId),
  });
  assert.match(finished.text, /Overall state: finished \(verdict: Early wrap-up/);
  assert.match(finished.text, /Review completed at: 2026-12-20T12:00:00\.000Z/);
  assert.match(finished.text, /Final Output \/ Final plan: complete \(v1/);
  assert.match(finished.text, /1 agreement\(s\)/);

  // 6. Finished with a failed Final plan
  const finishedFailedPlan = formatRunStatusBlock({
    kind: 'ok',
    displayStatus: COLLAB_DISPLAY_STATUS.FINISHED,
    runState: makeRunRecord(projectId, {
      status: ENGINE_RUN_STATUS.ENDED,
      current_round: 2,
      max_rounds: 5,
      end_reason: 'early_exit',
      started_at: 1_500,
      ended_at: endedAt,
    }),
    rounds: [r1Complete, r2Complete],
    ledgerItems: ledger,
    latestFinalOutput: makeFinalOutput(projectId, {
      status: FINAL_OUTPUT_STATUS.FAILED,
      part_status: {
        architecture: 'complete',
        unresolved_tradeoffs: 'failed',
        development_prompt: 'pending',
      },
      source: {
        mode: 'software_build',
        end_reason: 'early_exit',
        rounds: 2,
        ledger_counts: {
          by_type: { decision: 1, open_issue: 1, proposal: 0, objection: 0 },
          by_status: { active: 1, open: 1 },
          total: 2,
        },
        models_used: { architecture: 'Orch Model' },
        unresolved_ids: ['I-001'],
        part_errors: { unresolved_tradeoffs: 'Provider quota exhausted during synthesis' },
      },
    }),
  });
  assert.match(finishedFailedPlan.text, /Overall state: finished/);
  assert.match(
    finishedFailedPlan.text,
    /Final Output \/ Final plan: failed \(v1; parts: Architecture \/ Plan=complete, Unresolved Trade-offs=failed, Consolidated Prompt=pending; error: Unresolved Trade-offs: Provider quota exhausted/
  );
});

test('formatRunStatusBlock truncates safely under tight free-tier budgets and appends truncation note', () => {
  const projectId = 'proj-trunc';
  const manyRounds = Array.from({ length: 10 }, (_, idx) =>
    makeRoundRecord(projectId, idx + 1, {
      summary: `Round ${idx + 1} detailed findings: ${'very long technical detail '.repeat(20)}`,
    })
  );
  const res = formatRunStatusBlock(
    {
      kind: 'ok',
      displayStatus: COLLAB_DISPLAY_STATUS.FINISHED,
      runState: makeRunRecord(projectId, {
        status: ENGINE_RUN_STATUS.ENDED,
        current_round: 10,
        max_rounds: 10,
        end_reason: 'cap_reached',
        ended_at: Date.UTC(2026, 11, 20, 14, 0, 0),
      }),
      rounds: manyRounds,
      ledgerItems: [],
      latestFinalOutput: makeFinalOutput(projectId),
    },
    900
  );

  assert.equal(res.truncated, true);
  assert.ok(res.text.length <= 900, `Expected <= 900 chars, got ${res.text.length}`);
  assert.match(res.text, /Overall state: finished/);
  assert.match(res.text, /Run status truncated to fit context budget/);
  // Latest round should be prioritized over oldest rounds
  assert.match(res.text, /Round 10:/);
});

test('sendOrchestratorMessage rebuilds context from persisted run state on EVERY message without reload', async () => {
  const projectId = 'proj-rebuild';
  await seedChatFixture(projectId);
  const captured: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  const restoreFetch = installMockChatFetch(captured);

  try {
    // Message 1: before any run starts -> "not started"
    const res1 = await sendOrchestratorMessage(projectId, 'Have the review rounds started?');
    assert.equal(res1.error, null);
    assert.equal(captured.length, 1);
    const ctx1 = captured[0].messages.map((m) => m.content).join('\n');
    assert.match(ctx1, /Overall state: not started/);
    assert.equal(res1.contextStats?.runStatusIncluded, true);

    // Mutate persisted Dexie state directly between messages (no reload / no UI refresh)
    const completedAt = Date.UTC(2026, 11, 20, 15, 30, 0);
    await db.settings.put({
      key: collabRunSettingKey(projectId),
      value: JSON.stringify(
        makeRunRecord(projectId, {
          status: ENGINE_RUN_STATUS.ENDED,
          current_round: 2,
          max_rounds: 5,
          end_reason: 'early_exit',
          end_explanation: 'All specialists agreed in Round 2.',
          started_at: completedAt - 60_000,
          ended_at: completedAt,
        })
      ),
      updated_at: completedAt,
    });
    await db.rounds.put(makeRoundRecord(projectId, 1));
    await db.rounds.put(
      makeRoundRecord(projectId, 2, {
        outcome: 'early_exit',
        end_reason: 'early_exit',
        completed_at: completedAt,
      })
    );
    await db.final_outputs.put(makeFinalOutput(projectId));

    // Message 2: immediately reflects finished state, round summaries, timestamp, and Final plan
    const res2 = await sendOrchestratorMessage(projectId, 'Are the review rounds finished now?');
    assert.equal(res2.error, null);
    assert.equal(captured.length, 2);
    const ctx2 = captured[1].messages.map((m) => m.content).join('\n');
    assert.doesNotMatch(ctx2, /Overall state: not started/);
    assert.match(ctx2, /Overall state: finished/);
    assert.match(ctx2, /2026-12-20T15:30:00\.000Z/);
    assert.match(ctx2, /- Round 1: complete/);
    assert.match(ctx2, /- Round 2: complete/);
    assert.match(ctx2, /Final Output \/ Final plan: complete \(v1/);
  } finally {
    restoreFetch();
  }
});

test('finished rounds from startCollaborationRun are reflected immediately in chat with no reload', async () => {
  const projectId = 'proj-live-engine';
  await seedChatFixture(projectId);
  await setCollabTestMode(true);
  await db.settings.put({
    key: SETTING_KEYS.COLLAB_TEST_MODE,
    value: 'true',
    updated_at: Date.now(),
  });

  // Add second specialist so multi-agent run executes realistic rounds
  await db.agents.put(makeAgent('a-2', projectId, 'agent', 2, 'm-orch'));

  const captured: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  const restoreFetch = installMockChatFetch(captured);

  try {
    const runResult = await startCollaborationRun(projectId, {
      maxRounds: 4,
      testScenario: 'early_exit',
    });
    assert.equal(
      runResult.status,
      ENGINE_RUN_STATUS.ENDED,
      `Expected ended run, got ${runResult.status}: ${JSON.stringify(runResult.paused_error)}`
    );
    assert.ok(runResult.current_round >= 1);

    const chatRes = await sendOrchestratorMessage(projectId, 'What is the review status?');
    assert.equal(chatRes.error, null);
    assert.equal(captured.length, 1);

    const systemMsg = captured[0].messages[0]?.content ?? '';
    const contextMsg = captured[0].messages[1]?.content ?? '';
    assert.doesNotMatch(systemMsg, /not active for multi-agent debate in Stage 2/i);
    assert.match(contextMsg, /Overall state: finished/);
    assert.match(contextMsg, /Early wrap-up/);
    assert.match(contextMsg, /Review completed at: \d{4}-\d{2}-\d{2}T/);
    assert.match(contextMsg, /- Round 1: complete/);
  } finally {
    restoreFetch();
  }
});

test('status-value mismatch regression: engine, UI, and chat share one status vocabulary and reject drifted values', async () => {
  const projectId = 'proj-mismatch';
  await seedChatFixture(projectId);

  // Verify shared mapping consistency across engine, UI metadata, and chat labels
  assert.equal(
    deriveRunDisplayStatus(makeRunRecord(projectId, { status: ENGINE_RUN_STATUS.IDLE })),
    COLLAB_DISPLAY_STATUS.IDLE
  );
  assert.equal(
    RUN_DISPLAY_STATUS_META[COLLAB_DISPLAY_STATUS.IDLE].chatLabel,
    'not started'
  );
  assert.equal(
    deriveRunDisplayStatus(makeRunRecord(projectId, { status: ENGINE_RUN_STATUS.ENDED, end_reason: 'early_exit' })),
    COLLAB_DISPLAY_STATUS.FINISHED
  );
  assert.equal(
    RUN_DISPLAY_STATUS_META[COLLAB_DISPLAY_STATUS.FINISHED].chatLabel,
    'finished'
  );
  assert.equal(
    deriveRoundDisplayStatus(
      makeRoundRecord(projectId, 1, { status: ENGINE_ROUND_STATUS.COMPLETE }),
      COLLAB_DISPLAY_STATUS.FINISHED
    ),
    ROUND_DISPLAY_STATUS.COMPLETE
  );
  assert.equal(
    getFinalOutputStatusSummary(makeFinalOutput(projectId, { status: FINAL_OUTPUT_STATUS.FAILED })).label,
    'failed'
  );

  // Regression: if storage ever contains a drifted status string (e.g. "done" or "completed" instead of "ended"),
  // readPersistedRunStatus must NOT silently fall back to "idle" / "not started".
  await db.settings.put({
    key: collabRunSettingKey(projectId),
    value: JSON.stringify({ project_id: projectId, status: 'done', current_round: 3, max_rounds: 5 }),
    updated_at: 2_000,
  });

  const statusSnap = await readPersistedRunStatus(projectId);
  assert.equal(statusSnap.kind, 'unreadable');
  assert.equal(statusSnap.reason, UNREADABLE_RUN_STATUS_MESSAGE);

  const built = buildOrchestratorContext({
    orchestratorName: 'Lead Orchestrator',
    orchestratorPrompt: 'Base prompt',
    projectName: 'Status Verification Project',
    agents: [],
    tagsById: new Map(),
    files: [],
    messages: [],
    latestUserQuery: 'Are reviews finished?',
    contextWindow: 16_000,
    runStatus: statusSnap,
  });
  const ctxText = built.messages.map((m) => m.content).join('\n');
  assert.match(ctxText, /I couldn't read the run status/);
  assert.doesNotMatch(ctxText, /Overall state: not started/);
});

test('unreadable-state fallback handles corrupt JSON, orphan rounds, and IndexedDB read errors', async () => {
  const projectId = 'proj-unreadable';
  await seedChatFixture(projectId);

  // 1. Corrupt JSON in collab_run setting
  await db.settings.put({
    key: collabRunSettingKey(projectId),
    value: '{corrupt-json',
    updated_at: 2_000,
  });
  const corruptRes = await readPersistedRunStatus(projectId);
  assert.equal(corruptRes.kind, 'unreadable');
  assert.equal(corruptRes.reason, "I couldn't read the run status");

  // 2. Missing collab_run setting while rounds already exist
  await db.settings.delete(collabRunSettingKey(projectId));
  await db.rounds.put(makeRoundRecord(projectId, 1));
  const orphanRes = await readPersistedRunStatus(projectId);
  assert.equal(orphanRes.kind, 'unreadable');

  // 3. Database read throws during sendOrchestratorMessage -> falls back gracefully
  await db.rounds.clear();
  const origGet = db.settings.get.bind(db.settings);
  const captured: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  const restoreFetch = installMockChatFetch(captured);

  db.settings.get = (async (key: string) => {
    if (key === collabRunSettingKey(projectId)) {
      throw new Error('Simulated IndexedDB failure');
    }
    return origGet(key);
  }) as typeof db.settings.get;

  try {
    const res = await sendOrchestratorMessage(projectId, 'What is the review status?');
    assert.equal(res.error, null);
    assert.equal(captured.length, 1);
    const ctxText = captured[0].messages.map((m) => m.content).join('\n');
    assert.match(ctxText, /Run status: unreadable/);
    assert.match(ctxText, /I couldn't read the run status/);
    assert.doesNotMatch(ctxText, /Overall state: not started/);
    assert.equal(res.assistantMessage?.content, "I couldn't read the run status");
  } finally {
    db.settings.get = origGet;
    restoreFetch();
  }
});
