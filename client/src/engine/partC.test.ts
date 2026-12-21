import assert from 'node:assert/strict';
import test from 'node:test';
import { validateApprovedSuggestions } from '../agents/suggestionsLogic.ts';
import type {
  AgentRecord,
  CollabRunRecord,
  LedgerItemRecord,
  ModelRecord,
  RequirementRecord,
  RoundRecord,
} from '../db/types.ts';
import { assertPresetApplyAllowed } from '../presets/schema.ts';
import { decideModelStatusUpdate } from '../providers/errors.ts';
import { callAgentModel } from './callAgentModel.ts';
import { hasUsableFallbackModel } from './failover.ts';
import { hasApplicationCodeFence } from './finalOutputLogic.ts';
import { generateSingleFinalOutputPart } from './finalOutputPipeline.ts';
import { withProjectOperationLock } from './locks.ts';

function makeModel(overrides: Partial<ModelRecord> = {}): ModelRecord {
  return {
    id: 'm-1',
    display_name: 'Model One',
    provider_type: 'openai_compatible',
    base_url: 'https://api.openai.com/v1',
    model_id: 'gpt-test',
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
    id: 'orch-1',
    project_id: 'proj-1',
    kind: 'orchestrator',
    name: 'Orchestrator',
    primary_tag: null,
    secondary_tags: [],
    model_id: 'deleted-model',
    fallback_model_ids: ['m-fb'],
    position: 0,
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

function makeRunState(): CollabRunRecord {
  return {
    project_id: 'proj-1',
    status: 'ended',
    max_rounds: 5,
    current_round: 2,
    current_agent_id: null,
    current_agent_name: null,
    end_reason: 'cap_reached',
    end_explanation: 'Cap reached.',
    deadlocked_objection_ids: [],
    skipped_agents: [],
    tokens_in: 100,
    tokens_out: 200,
    test_mode: false,
    test_scenario: null,
    approved_requirements_id: 'req-1',
    approved_requirements_version: 1,
    paused_error: null,
    pause_requested: false,
    started_at: 1,
    ended_at: 2,
    updated_at: 2,
  };
}

function makeReq(): RequirementRecord {
  return {
    id: 'req-1',
    project_id: 'proj-1',
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: 'Audit Test',
        objective: 'Build cleanly',
        problem: 'Need reliability',
        intended_outcome: 'Verified app',
      },
      functional_requirements: ['Track ledger'],
      non_functional_requirements: [],
      constraints: ['No code in final output'],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
    created_at: 1,
    updated_at: 1,
    approved_at: 1,
  };
}

function makeLedger(): LedgerItemRecord[] {
  return [
    {
      id: 'D-001',
      project_id: 'proj-1',
      type: 'decision',
      text: 'Use local IndexedDB.',
      author_agent: 'orch',
      author_name: 'Orchestrator',
      round: 1,
      severity: null,
      status: 'active',
      created_at: 1,
      updated_round: 1,
    },
    {
      id: 'O-001',
      project_id: 'proj-1',
      type: 'objection',
      text: 'Backup retention unclear.',
      author_agent: 'a1',
      author_name: 'Critic',
      round: 1,
      severity: 'high',
      status: 'open',
      unresolved: true,
      created_at: 2,
      updated_round: 2,
    },
  ];
}

function makeRounds(): RoundRecord[] {
  return [
    {
      id: 'proj-1:r1',
      project_id: 'proj-1',
      number: 1,
      summary: 'Discussed storage.',
      outcome: null,
      status: 'complete',
      step: 'complete',
      end_reason: null,
      max_rounds: 5,
      skipped_agents: [],
      next_agent_position: 2,
      agent_outputs: [],
      started_at: 1,
      completed_at: 2,
    },
  ];
}

test('C1 (F-034): deleted primary model with usable fallback fails over instead of throwing', async () => {
  const fb = makeModel({ id: 'm-fb', display_name: 'Fallback Model' });
  const exhausted = makeModel({
    id: 'm-ex',
    status: 'exhausted',
    cooldown_until: Date.now() + 60_000,
  });
  const agent = makeAgent({ model_id: 'deleted-primary', fallback_model_ids: ['m-ex', 'm-fb'] });

  assert.equal(hasUsableFallbackModel(agent, [exhausted, fb]), true);
  assert.equal(hasUsableFallbackModel(agent, [exhausted]), false);

  let committedTo: string | null = null;
  const res = await callAgentModel({
    agent,
    initialModel: null,
    round: null,
    step: 'orchestrator_chat',
    buildRequest: () => ({
      ok: true,
      messages: [{ role: 'user', content: 'Hello' }],
    }),
    getMinimumContextTokens: () => 50,
    deps: {
      loadModels: async () => [exhausted, fb],
      invokeModel: async (modelId) => ({
        text: 'Reply from fallback',
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        modelId,
        modelDisplayName: fb.display_name,
        latencyMs: 5,
        error: null,
      }),
      commitSwap: async (_agentId, newModelId, reason, details) => {
        committedTo = newModelId;
        const updatedAgent = { ...agent, model_id: newModelId };
        return {
          agent: updatedAgent,
          swap: {
            id: 'swap-1',
            project_id: agent.project_id,
            agent_id: agent.id,
            agent_name: agent.name,
            from_model_id: agent.model_id,
            from_model_name: agent.model_id ?? 'Unassigned',
            to_model_id: newModelId,
            to_model_name: fb.display_name,
            reason,
            detail: details.detail ?? '',
            round: details.round ?? null,
            step: details.step ?? 'orchestrator_chat',
            at: Date.now(),
          },
        };
      },
    },
  });

  assert.equal(res.kind, 'ok');
  assert.equal(committedTo, 'm-fb');
});

test('C2 (F-035): withProjectOperationLock rejects concurrent overlap and releases cleanly', async () => {
  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    setTimeout(resolve, 10);
  });

  const first = withProjectOperationLock('final-output:p-lock', 'Final output', async () => {
    await new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    return 'done-1';
  });

  await firstStarted;
  await assert.rejects(
    () => withProjectOperationLock('final-output:p-lock', 'Final output', async () => 'done-2'),
    /already running/i
  );

  releaseFirst();
  assert.equal(await first, 'done-1');

  // Allowed again after release
  const after = await withProjectOperationLock('final-output:p-lock', 'Final output', async () => 'done-3');
  assert.equal(after, 'done-3');
});

test('C3 (F-036): assertPresetApplyAllowed rejects running and paused states only', () => {
  assert.throws(() => assertPresetApplyAllowed(JSON.stringify({ status: 'running' })), /running/);
  assert.throws(() => assertPresetApplyAllowed(JSON.stringify({ status: 'paused' })), /paused/);
  assert.doesNotThrow(() => assertPresetApplyAllowed(JSON.stringify({ status: 'idle' })));
  assert.doesNotThrow(() => assertPresetApplyAllowed(JSON.stringify({ status: 'ended' })));
  assert.doesNotThrow(() => assertPresetApplyAllowed(undefined));
  assert.doesNotThrow(() => assertPresetApplyAllowed('not-json'));
});

test('C5 (F-038): hasApplicationCodeFence distinguishes language-tagged code vs untagged text diagrams', () => {
  const diagram = 'Overview:\n```\nUser -> UI -> Store\n```\nDone.';
  assert.equal(hasApplicationCodeFence(diagram), false);

  const tsCode = 'Example:\n```ts\nconst x = 1;\n```';
  assert.equal(hasApplicationCodeFence(tsCode), true);

  const pyCode = 'Example:\n```python\nprint("hi")\n```';
  assert.equal(hasApplicationCodeFence(pyCode), true);
});

test('C5 (F-038): final output retries on placeholder/code-fence and persists warnings when still failing', async () => {
  const model = makeModel({ id: 'm-orch' });
  const orch = makeAgent({ id: 'orch-1', model_id: model.id, fallback_model_ids: [] });

  let calls = 0;
  let capturedPrompt = '';
  const res = await generateSingleFinalOutputPart({
    projectName: 'Audit Test',
    orchestrator: orch,
    orchestratorModel: model,
    orchestratorPrompt: 'Orch',
    approvedReq: makeReq(),
    ledger: makeLedger(),
    rounds: makeRounds(),
    runState: makeRunState(),
    testMode: false,
    part: 'architecture',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [model],
        invokeModel: async (_m, messages) => {
          calls += 1;
          capturedPrompt = messages[0]?.content ?? '';
          return {
            text: 'Draft with TODO item and code:\n```js\nconsole.log(1);\n```',
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            modelId: model.id,
            modelDisplayName: model.display_name,
            latencyMs: 5,
            error: null,
          };
        },
      },
    },
  });

  assert.equal(calls, 2);
  assert.match(capturedPrompt, /CRITICAL RETRY/);
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.warnings.length, 2);
    assert.match(res.warnings[0], /placeholder/i);
    assert.match(res.warnings[1], /fenced code block/i);
  }
});

test('C5 (F-038): Part 3 development_prompt retries missing unresolved IDs and appends fallback deterministically', async () => {
  const model = makeModel({ id: 'm-orch' });
  const orch = makeAgent({ id: 'orch-1', model_id: model.id, fallback_model_ids: [] });
  let calls = 0;

  const res = await generateSingleFinalOutputPart({
    projectName: 'Audit Test',
    orchestrator: orch,
    orchestratorModel: model,
    orchestratorPrompt: 'Orch',
    approvedReq: makeReq(),
    ledger: makeLedger(),
    rounds: makeRounds(),
    runState: makeRunState(),
    testMode: false,
    part: 'development_prompt',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [model],
        invokeModel: async () => {
          calls += 1;
          return {
            text: '# Consolidated Prompt\n\n## Fixed Decisions\n- Keep D-001.\n\n## Open decisions\n- None listed.',
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            modelId: model.id,
            modelDisplayName: model.display_name,
            latencyMs: 5,
            error: null,
          };
        },
      },
    },
  });

  assert.equal(calls, 2);
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.deepEqual(res.fallbackIds, ['O-001']);
    assert.match(res.text, /Open decisions \(Added Deterministically\)/);
    assert.match(res.text, /O-001/);
  }
});

test('C6 (F-040): decideModelStatusUpdate prevents stale success from clobbering newer exhausted/error status', () => {
  const exhaustedNewer = decideModelStatusUpdate(
    {
      status: 'exhausted',
      cooldown_until: 999999,
      last_error: 'Quota exceeded',
      total_tokens_in: 100,
      total_tokens_out: 50,
      updated_at: 2000,
    },
    { ok: true, inputTokens: 10, outputTokens: 20 },
    1000,
    2500
  );
  assert.equal(exhaustedNewer.status, undefined);
  assert.equal(exhaustedNewer.total_tokens_in, 110);
  assert.equal(exhaustedNewer.total_tokens_out, 70);

  const errorNewer = decideModelStatusUpdate(
    {
      status: 'error',
      cooldown_until: null,
      last_error: 'Invalid key',
      total_tokens_in: 10,
      total_tokens_out: 5,
      updated_at: 3000,
    },
    { ok: true, inputTokens: 5, outputTokens: 5 },
    1000,
    3500
  );
  assert.equal(errorNewer.status, undefined);

  const successClearsOlder = decideModelStatusUpdate(
    {
      status: 'exhausted',
      cooldown_until: 500,
      last_error: 'Old rate limit',
      total_tokens_in: 10,
      total_tokens_out: 5,
      updated_at: 500,
    },
    { ok: true, inputTokens: 5, outputTokens: 5 },
    1000,
    1500
  );
  assert.equal(successClearsOlder.status, 'active');
  assert.equal(successClearsOlder.cooldown_until, null);
  assert.equal(successClearsOlder.last_error, null);
});

test('C7 (F-041): validateApprovedSuggestions catches duplicate names, tag rules, and warns when < 2 approved', () => {
  const dupName = validateApprovedSuggestions([
    { name: 'Architect', primary_tag: 'sys', secondary_tags: [], approved: true, rejected: false },
    { name: 'architect', primary_tag: 'critic', secondary_tags: [], approved: true, rejected: false },
  ]);
  assert.equal(dupName.ok, false);
  assert.match(dupName.errors.join(' '), /Duplicate agent name/i);

  const badTags = validateApprovedSuggestions([
    { name: 'Solo', primary_tag: 'sys', secondary_tags: ['sys', 'a', 'b'], approved: true, rejected: false },
  ]);
  assert.equal(badTags.ok, false);
  assert.match(badTags.errors.join(' '), /max 2/i);
  assert.match(badTags.errors.join(' '), /both primary and secondary/i);

  const singleValid = validateApprovedSuggestions([
    { name: 'Solo', primary_tag: 'sys', secondary_tags: ['critic'], approved: true, rejected: false },
  ]);
  assert.equal(singleValid.ok, true);
  assert.match(singleValid.teamSizeWarning ?? '', /at least 2/i);
});
