import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import type {
  AgentRecord,
  ModelRecord,
  ProjectRecord,
  RequirementRecord,
  RoundRecord,
} from '../db/types';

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

const { db, SETTING_KEYS, collabRunSettingKey } = await import('../db');
const { ENGINE_RUN_STATUS } = await import('./runStatus');
const {
  createIdleRunState,
  listDiscussionMessages,
  listRounds,
  previewNextTurn,
  recoverInterruptedRunIfNeeded,
  resumeCollaborationRun,
  startCollaborationRun,
} = await import('./runner');
const { getProjectRunSnapshot, resetAllRunSnapshotsForTests } = await import('./runStore');

function makeModel(id: string): ModelRecord {
  return {
    id,
    display_name: `Model ${id}`,
    provider_type: 'openai_compatible',
    base_url: 'https://api.example.com/v1',
    model_id: `model-${id}`,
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
  };
}

function makeAgent(
  id: string,
  projectId: string,
  kind: 'orchestrator' | 'agent',
  position: number,
  modelId: string,
  primaryTag: string | null = null
): AgentRecord {
  return {
    id,
    project_id: projectId,
    kind,
    name: kind === 'orchestrator' ? 'Orchestrator' : `Agent ${position}`,
    primary_tag: primaryTag,
    secondary_tags: [],
    model_id: modelId,
    fallback_model_ids: [],
    position,
    created_at: 1,
    updated_at: 1,
  };
}

async function seedProject(projectId: string, agentCount = 2) {
  resetAllRunSnapshotsForTests();
  const now = Date.now();
  const project: ProjectRecord = {
    id: projectId,
    name: `CrossReview Test ${projectId}`,
    created_at: now,
    updated_at: now,
  };
  const req: RequirementRecord = {
    id: `req-${projectId}-v1`,
    project_id: projectId,
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: project.name,
        objective: 'Validate cross-review and per-agent sign-off.',
        problem: 'Agents could not respond to later peers in the same round.',
        intended_outcome: 'Each Standard/Deep round includes cross-review and sign-off.',
      },
      functional_requirements: ['Run cross-review step between agent_turns and orchestrator_update.'],
      non_functional_requirements: [],
      constraints: ['Theory only.'],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
    created_at: now,
    updated_at: now,
    approved_at: now,
  };

  await db.models.put(makeModel(`m-${projectId}`));
  await db.projects.put(project);
  await db.requirements.put(req);
  const agents: AgentRecord[] = [
    makeAgent(`orch-${projectId}`, projectId, 'orchestrator', 0, `m-${projectId}`, null),
  ];
  for (let i = 1; i <= agentCount; i += 1) {
    agents.push(makeAgent(`a${i}-${projectId}`, projectId, 'agent', i, `m-${projectId}`, 'system-architect'));
  }
  await db.agents.bulkPut(agents);
  await db.settings.put({
    key: SETTING_KEYS.COLLAB_TEST_MODE,
    value: 'true',
    updated_at: now,
  });
}

test('Standard run executes cross_review step with sign_off, labels messages, and skips in Quick', async () => {
  const stdId = 'proj-cr-standard';
  await seedProject(stdId, 2);

  const stdResult = await startCollaborationRun(stdId, {
    depth: 'standard',
    minRounds: 3,
    maxRounds: 5,
    tokenBudget: 200_000,
    testScenario: 'early_exit',
  });
  assert.equal(stdResult.status, ENGINE_RUN_STATUS.ENDED);
  assert.equal(stdResult.end_reason, 'early_exit');

  const stdRounds = await listRounds(stdId);
  assert.ok(stdRounds.length >= 3);
  for (const r of stdRounds) {
    assert.equal(r.step, 'complete');
    assert.equal(r.agent_outputs.length, 2);
    assert.equal(r.cross_review_outputs?.length, 2);
    assert.ok(r.cross_review_outputs?.every((o) => o.status === 'valid' && o.output?.sign_off));
  }

  const msgs = await listDiscussionMessages(stdId);
  const crossMsgs = msgs.filter((m) => m.turn_phase === 'cross_review');
  assert.equal(crossMsgs.length, stdRounds.length * 2);
  assert.ok(crossMsgs.every((m) => m.content.includes('Sign-off:')));

  const ticker = getProjectRunSnapshot(stdId).ticker;
  assert.ok(ticker.some((t) => /Round 1: cross-review/.test(t.label)));

  // Quick skips cross_review completely
  const quickId = 'proj-cr-quick';
  await seedProject(quickId, 2);
  const quickResult = await startCollaborationRun(quickId, {
    depth: 'quick',
    minRounds: 2,
    maxRounds: 3,
    tokenBudget: 0,
    testScenario: 'early_exit',
  });
  assert.equal(quickResult.status, ENGINE_RUN_STATUS.ENDED);
  const quickRounds = await listRounds(quickId);
  assert.ok(quickRounds.every((r) => !r.cross_review_outputs || r.cross_review_outputs.length === 0));
  const quickMsgs = await listDiscussionMessages(quickId);
  assert.equal(quickMsgs.filter((m) => m.turn_phase === 'cross_review').length, 0);
});

test('cross_review is skipped when fewer than 2 agents produced valid normal turns', async () => {
  const projectId = 'proj-cr-fewer-than-2';
  await seedProject(projectId, 2);

  // Pre-seed round 1 in agent_turns where agent 1 finished valid and agent 2 was invalid
  const round: RoundRecord = {
    id: `${projectId}:r1`,
    project_id: projectId,
    number: 1,
    summary: '',
    outcome: null,
    status: 'in_progress',
    step: 'agent_turns',
    end_reason: null,
    max_rounds: 3,
    skipped_agents: [],
    next_agent_position: 3,
    agent_outputs: [
      {
        agent_id: `a1-${projectId}`,
        agent_name: 'Agent 1',
        primary_tag: 'Architect',
        position: 1,
        model_used: 'Test',
        tokens_in: 10,
        tokens_out: 10,
        latency_ms: 10,
        status: 'valid',
        validation_error: null,
        raw_response: '{}',
        output: { agreements: [], objections: [], proposals: [], position_changes: [] },
        created_at: 1,
      },
      {
        agent_id: `a2-${projectId}`,
        agent_name: 'Agent 2',
        primary_tag: 'Architect',
        position: 2,
        model_used: 'Test',
        tokens_in: 10,
        tokens_out: 10,
        latency_ms: 10,
        status: 'invalid',
        validation_error: 'Invalid JSON',
        raw_response: 'bad',
        output: null,
        created_at: 2,
      },
    ],
    started_at: 1,
    completed_at: null,
  };
  await db.rounds.put(round);
  await db.settings.put({
    key: collabRunSettingKey(projectId),
    value: JSON.stringify({
      ...createIdleRunState(projectId),
      status: ENGINE_RUN_STATUS.PAUSED,
      depth: 'standard',
      min_rounds: 3,
      max_rounds: 1,
      token_budget: 0,
      current_round: 1,
      test_mode: true,
      test_scenario: 'early_exit',
      approved_requirements_id: `req-${projectId}-v1`,
      approved_requirements_version: 1,
      started_at: 1,
      updated_at: 2,
    }),
    updated_at: 2,
  });

  const resumed = await resumeCollaborationRun(projectId);
  assert.equal(resumed.status, ENGINE_RUN_STATUS.ENDED);
  assert.equal(resumed.end_reason, 'cap_reached');
  const rounds = await listRounds(projectId);
  assert.equal(rounds[0].cross_review_outputs, undefined);
});

test('pause/resume and crash recovery mid cross_review never repeat completed cross-review turns', async () => {
  const projectId = 'proj-cr-resume';
  await seedProject(projectId, 3);

  const normalOutputs = [1, 2, 3].map((pos) => ({
    agent_id: `a${pos}-${projectId}`,
    agent_name: `Agent ${pos}`,
    primary_tag: 'Architect',
    position: pos,
    model_used: 'Test',
    tokens_in: 10,
    tokens_out: 10,
    latency_ms: 10,
    status: 'valid' as const,
    validation_error: null,
    raw_response: '{}',
    output: { agreements: [], objections: [], proposals: [], position_changes: [] },
    created_at: pos,
  }));

  const savedCross1 = {
    ...normalOutputs[0],
    output: {
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      sign_off: { verdict: 'approve' as const, note: 'SAVED_BEFORE_CRASH' },
    },
    created_at: 10,
  };

  await db.rounds.put({
    id: `${projectId}:r1`,
    project_id: projectId,
    number: 1,
    summary: '',
    outcome: null,
    status: 'in_progress',
    step: 'cross_review',
    end_reason: null,
    max_rounds: 1,
    skipped_agents: [],
    next_agent_position: 2,
    agent_outputs: normalOutputs,
    cross_review_outputs: [savedCross1],
    started_at: 1,
    completed_at: null,
  });

  // Simulate crash mid cross_review (stored status === 'running' with no active loop)
  await db.settings.put({
    key: collabRunSettingKey(projectId),
    value: JSON.stringify({
      ...createIdleRunState(projectId),
      status: ENGINE_RUN_STATUS.RUNNING,
      depth: 'standard',
      min_rounds: 3,
      max_rounds: 1,
      token_budget: 0,
      current_round: 1,
      current_agent_id: `a2-${projectId}`,
      current_agent_name: 'Agent 2',
      test_mode: true,
      test_scenario: 'early_exit',
      approved_requirements_id: `req-${projectId}-v1`,
      approved_requirements_version: 1,
      started_at: 1,
      updated_at: 10,
    }),
    updated_at: 10,
  });

  // previewNextTurn while paused/interrupted mid cross_review must point at Agent 2
  const recovered = await recoverInterruptedRunIfNeeded(projectId);
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.state.status, ENGINE_RUN_STATUS.PAUSED);

  const preview = await previewNextTurn(projectId);
  assert.equal(preview.ok, true);
  assert.equal(preview.step, 'cross_review');
  assert.equal(preview.agentName, 'Agent 2 (cross-review)');
  assert.ok(preview.systemPrompt?.includes('# Cross-Review Protocol'));
  assert.ok(preview.userPrompt?.includes('4. All Agent Outputs This Round'));

  // Resume finishes cross-review ONLY for Agent 2 and Agent 3 — Agent 1 keeps SAVED_BEFORE_CRASH
  const resumed = await resumeCollaborationRun(projectId);
  assert.equal(resumed.status, ENGINE_RUN_STATUS.ENDED);
  assert.equal(resumed.end_reason, 'cap_reached');

  const rounds = await listRounds(projectId);
  const cross = rounds[0].cross_review_outputs ?? [];
  assert.equal(cross.length, 3);
  assert.equal(cross[0].agent_id, `a1-${projectId}`);
  assert.equal(cross[0].output?.sign_off?.note, 'SAVED_BEFORE_CRASH');
  assert.equal(cross[1].agent_id, `a2-${projectId}`);
  assert.equal(cross[2].agent_id, `a3-${projectId}`);

  // No duplicate cross-review message for Agent 1 (only Agent 2 and Agent 3 generated on resume)
  const msgs = await listDiscussionMessages(projectId);
  const crossMsgs = msgs.filter((m) => m.turn_phase === 'cross_review');
  assert.deepEqual(
    crossMsgs.map((m) => m.author_agent_id),
    [`a2-${projectId}`, `a3-${projectId}`]
  );
});

test('AgentDiscussionTab renders Cross-review label, lookup key, and sign-off', () => {
  const src = fs.readFileSync(
    path.resolve('client/src/pages/collaboration/AgentDiscussionTab.tsx'),
    'utf8'
  );
  assert.match(src, /isCrossReviewMsg = msg\.turn_phase === 'cross_review'/);
  assert.match(src, /:cross_review/);
  assert.match(src, /Cross-review/);
  assert.match(src, /structured\.output\.sign_off/);
  assert.match(src, /Sign-off/);
});
