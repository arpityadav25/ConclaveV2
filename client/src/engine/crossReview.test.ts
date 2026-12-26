import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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
const {
  getProjectRunSnapshot,
  groupDiscussionMessages,
  resetAllRunSnapshotsForTests,
} = await import('./runStore');
const { formatDiscussionPlainText } = await import('../utils/textExportFormatters');
const { AgentDiscussionTab } = await import('../pages/collaboration/AgentDiscussionTab');
const { loadKeyStore, setModelKey } = await import('../vault');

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
    focusedPassesEnabled: false,
    coverageGateEnabled: false,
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

test('AgentDiscussionTab renders First pass and Cross-review labels, lookup key, and sign-off', () => {
  const src = fs.readFileSync(
    path.resolve('client/src/pages/collaboration/AgentDiscussionTab.tsx'),
    'utf8'
  );
  assert.match(src, /isCrossReviewMsg = msg\.turn_phase === 'cross_review'/);
  assert.match(src, /:cross_review/);
  assert.match(src, /Cross-review/);
  assert.match(src, /first pass/);
  assert.match(src, /structured\.output\.sign_off/);
  assert.match(src, /Sign-off/);
});

function buildRoundOutputLookup(rounds: RoundRecord[]) {
  const map = new Map<string, RoundRecord['agent_outputs'][number]>();
  for (const r of rounds) {
    for (const out of r.agent_outputs) {
      map.set(`${r.number}:${out.agent_id}`, out);
    }
    for (const out of r.cross_review_outputs ?? []) {
      map.set(`${r.number}:${out.agent_id}:cross_review`, out);
    }
  }
  return map;
}

async function seedLiveProject(projectId: string, modelId = `local-${projectId}`) {
  resetAllRunSnapshotsForTests();
  const now = Date.now();
  const project: ProjectRecord = {
    id: projectId,
    name: `Live CrossReview ${projectId}`,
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
        objective: 'Confirm cross-review makes separate calls and exports distinctly.',
        problem: 'Export showed first-pass content under cross-review messages.',
        intended_outcome: 'Each phase is called, stored, displayed, and exported independently.',
      },
      functional_requirements: ['Run separate first-pass and cross-review turns.'],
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

  await db.models.put({
    ...makeModel(modelId),
    base_url: 'http://127.0.0.1:11434/v1',
    has_key: true,
  });
  await loadKeyStore();
  await setModelKey(modelId, 'test-local-key');
  await db.projects.put(project);
  await db.requirements.put(req);
  await db.agents.bulkPut([
    {
      ...makeAgent(`orch-${projectId}`, projectId, 'orchestrator', 0, modelId, null),
      name: 'Orchestrator',
    },
    {
      ...makeAgent(`a1-${projectId}`, projectId, 'agent', 1, modelId, 'system-architect'),
      name: 'Analyst',
    },
    {
      ...makeAgent(`a2-${projectId}`, projectId, 'agent', 2, modelId, 'system-architect'),
      name: 'Researcher',
    },
  ]);
  await db.settings.put({
    key: SETTING_KEYS.COLLAB_TEST_MODE,
    value: 'false',
    updated_at: now,
  });
}

function makeOpenAiJsonResponse(content: string, promptTokens: number, completionTokens: number) {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

test('live runner makes separate first-pass and cross-review calls, includes peer outputs, stores/exports distinctly with phase labels and tokens', async () => {
  const projectId = 'proj-cr-live-distinct';
  await seedLiveProject(projectId);

  const origFetch = globalThis.fetch;
  const recordedCalls: Array<{ system: string; user: string; phase: string; agent: string }> = [];

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const system = body.messages?.[0]?.content ?? '';
    const user = body.messages?.[1]?.content ?? '';

    if (system.includes('# Orchestrator Ledger-Update Protocol')) {
      recordedCalls.push({ system, user, phase: 'orchestrator', agent: 'Orchestrator' });
      return makeOpenAiJsonResponse(
        JSON.stringify({
          ledger_operations: [],
          rolling_summary: 'Round 1 complete with separate initial and cross-review outputs.',
        }),
        400,
        90
      );
    }

    const isCross = user.includes('Cross-Review Phase');
    const isAnalyst = user.includes('(Analyst)');
    const agent = isAnalyst ? 'Analyst' : 'Researcher';
    recordedCalls.push({ system, user, phase: isCross ? 'cross_review' : 'initial', agent });

    if (!isCross) {
      const payload = isAnalyst
        ? {
            agreements: [],
            objections: [],
            proposals: [
              {
                text: 'FIRST_PASS_ANALYST_PROPOSAL',
                rationale: 'Analyst initial rationale',
                revises: null,
              },
            ],
            position_changes: [],
          }
        : {
            agreements: [],
            objections: [],
            proposals: [
              {
                text: 'FIRST_PASS_RESEARCHER_PROPOSAL',
                rationale: 'Researcher initial rationale',
                revises: null,
              },
            ],
            position_changes: [],
          };
      return makeOpenAiJsonResponse(JSON.stringify(payload), isAnalyst ? 111 : 122, isAnalyst ? 41 : 42);
    }

    const payload = isAnalyst
      ? {
          agreements: [{ ref: 'P-001', note: 'CROSS_REVIEW_ANALYST_RESPONDS_TO_RESEARCHER' }],
          objections: [],
          proposals: [],
          position_changes: [],
          sign_off: { verdict: 'approve', note: 'Analyst approves after reading Researcher.' },
        }
      : {
          agreements: [{ ref: 'P-001', note: 'CROSS_REVIEW_RESEARCHER_RESPONDS_TO_ANALYST' }],
          objections: [],
          proposals: [],
          position_changes: [],
          sign_off: { verdict: 'object', note: 'Researcher wants one follow-up on P-001.' },
        };
    return makeOpenAiJsonResponse(JSON.stringify(payload), isAnalyst ? 211 : 222, isAnalyst ? 51 : 52);
  }) as typeof fetch;

  try {
    const result = await startCollaborationRun(projectId, {
      depth: 'standard',
      minRounds: 2,
      maxRounds: 2,
      tokenBudget: 200_000,
    });
    assert.equal(
      result.status,
      ENGINE_RUN_STATUS.ENDED,
      `Expected ended, got ${result.status}: ${result.paused_error?.message ?? ''}`
    );
    assert.equal(result.end_reason, 'cap_reached');

    // Round 1 has 2 initial + 2 cross-review + 1 orchestrator = 5 separate calls; min/max 2 runs 2 rounds (10 total)
    assert.equal(recordedCalls.length, 10);
    assert.deepEqual(
      recordedCalls.slice(0, 5).map((c) => `${c.phase}:${c.agent}`),
      [
        'initial:Analyst',
        'initial:Researcher',
        'cross_review:Analyst',
        'cross_review:Researcher',
        'orchestrator:Orchestrator',
      ]
    );

    // Cross-review prompts contain ALL agents' first-pass outputs from the same round
    const crAnalyst = recordedCalls.find((c) => c.phase === 'cross_review' && c.agent === 'Analyst')!;
    assert.ok(crAnalyst.user.includes('4. All Agent Outputs This Round'));
    assert.ok(crAnalyst.user.includes('FIRST_PASS_ANALYST_PROPOSAL'));
    assert.ok(crAnalyst.user.includes('FIRST_PASS_RESEARCHER_PROPOSAL'));

    const crResearcher = recordedCalls.find(
      (c) => c.phase === 'cross_review' && c.agent === 'Researcher'
    )!;
    assert.ok(crResearcher.user.includes('FIRST_PASS_ANALYST_PROPOSAL'));
    assert.ok(crResearcher.user.includes('FIRST_PASS_RESEARCHER_PROPOSAL'));

    // Two different stored outputs per agent
    const rounds = await listRounds(projectId);
    assert.equal(rounds.length, 2);
    const round = rounds[0];
    assert.equal(round.agent_outputs.length, 2);
    assert.equal(round.cross_review_outputs?.length, 2);
    assert.notEqual(round.agent_outputs[0].raw_response, round.cross_review_outputs![0].raw_response);
    assert.equal(round.agent_outputs[0].tokens_in, 111);
    assert.equal(round.cross_review_outputs![0].tokens_in, 211);
    assert.equal(round.cross_review_outputs![0].output?.sign_off?.verdict, 'approve');
    assert.equal(round.cross_review_outputs![1].output?.sign_off?.verdict, 'object');

    // Two different Discussion messages per round with correct phase labels and tokens
    const msgs = await listDiscussionMessages(projectId);
    const initMsgs = msgs.filter((m) => m.round === 1 && m.author === 'agent' && m.turn_phase === 'initial');
    const crMsgs = msgs.filter((m) => m.round === 1 && m.author === 'agent' && m.turn_phase === 'cross_review');
    assert.equal(initMsgs.length, 2);
    assert.equal(crMsgs.length, 2);
    assert.ok(initMsgs[0].content.includes('FIRST_PASS_ANALYST_PROPOSAL'));
    assert.ok(crMsgs[0].content.includes('CROSS_REVIEW_ANALYST_RESPONDS_TO_RESEARCHER'));
    assert.ok(!crMsgs[0].content.includes('FIRST_PASS_ANALYST_PROPOSAL'));
    assert.equal(initMsgs[0].tokens_in, 111);
    assert.equal(crMsgs[0].tokens_in, 211);

    // Exported Discussion .txt for Round 1 contains distinct cross-review content, phase labels, tokens, and sign-off
    const r1Msgs = msgs.filter((m) => m.round === 1);
    const lookup = buildRoundOutputLookup([rounds[0]]);
    const groups = groupDiscussionMessages(r1Msgs);
    const txt = formatDiscussionPlainText('Live CrossReview', groups, lookup, '2026-12-21');
    assert.ok(txt.includes('Tokens by phase: first pass: 233 in / 83 out | cross-review: 433 in / 103 out | orchestrator: 400 in / 90 out'));
    assert.ok(txt.includes('Round 1, first pass'));
    assert.ok(txt.includes('Round 1, cross-review'));
    assert.ok(txt.includes('tokens 111 in / 41 out'));
    assert.ok(txt.includes('tokens 211 in / 51 out'));
    assert.ok(txt.includes('tokens 222 in / 52 out'));
    assert.ok(txt.includes('Sign-off: Approve - Analyst approves after reading Researcher.'));
    assert.ok(txt.includes('Sign-off: Object - Researcher wants one follow-up on P-001.'));
    assert.equal(txt.split('FIRST_PASS_ANALYST_PROPOSAL').length - 1, 1);
    assert.equal(txt.split('FIRST_PASS_RESEARCHER_PROPOSAL').length - 1, 1);
    assert.equal(txt.split('CROSS_REVIEW_ANALYST_RESPONDS_TO_RESEARCHER').length - 1, 1);
    assert.equal(txt.split('CROSS_REVIEW_RESEARCHER_RESPONDS_TO_ANALYST').length - 1, 1);

    // Discussion tab SSR renders both phase labels and sign-off
    const html = renderToStaticMarkup(
      React.createElement(AgentDiscussionTab, {
        projectName: 'Live CrossReview',
        allMessages: msgs,
        loading: false,
        discRoundFilter: '1',
        onRoundFilterChange: () => undefined,
        discAgentFilter: 'all',
        onAgentFilterChange: () => undefined,
        roundNumbers: [1],
        discussionAuthors: ['Analyst', 'Researcher'],
        groupedMessages: groups,
        roundOutputLookup: lookup,
        expandedRawIds: new Set<string>(),
        onToggleRaw: () => undefined,
      })
    );
    assert.ok(html.includes('Round 1, first pass'));
    assert.ok(html.includes('Round 1, Cross-review'));
    assert.ok(html.includes('CROSS_REVIEW_ANALYST_RESPONDS_TO_RESEARCHER'));
    assert.ok(html.includes('Sign-off'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('cross-review output identical to first-pass triggers repair retry with peer context and rejects still-identical copy as invalid', async () => {
  const projectId = 'proj-cr-duplicate-copy';
  await seedLiveProject(projectId);

  const origFetch = globalThis.fetch;
  const analystFirstPass = JSON.stringify({
    agreements: [],
    objections: [],
    proposals: [{ text: 'ANALYST_FP_UNIQUE', rationale: 'Initial', revises: null }],
    position_changes: [],
  });
  const researcherFirstPass = JSON.stringify({
    agreements: [],
    objections: [],
    proposals: [{ text: 'RESEARCHER_FP_UNIQUE', rationale: 'Initial', revises: null }],
    position_changes: [],
  });
  const researcherRepaired = JSON.stringify({
    agreements: [{ ref: 'P-001', note: 'REPAIRED_PEER_RESPONSE' }],
    objections: [],
    proposals: [],
    position_changes: [],
    sign_off: { verdict: 'approve', note: 'Repaired after peer review.' },
  });

  const repairPrompts: string[] = [];
  let analystCrossAttempts = 0;
  let researcherCrossAttempts = 0;

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const system = body.messages?.[0]?.content ?? '';
    const user = body.messages?.[1]?.content ?? '';

    if (system.includes('# Orchestrator Ledger-Update Protocol')) {
      return makeOpenAiJsonResponse(
        JSON.stringify({
          ledger_operations: [],
          rolling_summary: 'Round 1 complete with one invalid duplicate cross-review and one repaired.',
        }),
        300,
        60
      );
    }

    const isAnalyst = user.includes('(Analyst)');
    const isRepair = user.includes('JSON Schema Validation Errors');
    const isCross = user.includes('Cross-Review Phase') || isRepair;

    if (!isCross) {
      return makeOpenAiJsonResponse(isAnalyst ? analystFirstPass : researcherFirstPass, 100, 30);
    }

    if (user.includes('Round 2 of')) {
      return makeOpenAiJsonResponse(researcherRepaired, 170, 40);
    }

    if (isRepair) {
      repairPrompts.push(user);
    }

    if (isAnalyst) {
      analystCrossAttempts += 1;
      // Always echo first-pass verbatim (initial + repair) -> must end up invalid
      return makeOpenAiJsonResponse(analystFirstPass, 150, 30);
    }

    researcherCrossAttempts += 1;
    if (researcherCrossAttempts === 1) {
      // Echo first-pass verbatim on initial cross-review
      return makeOpenAiJsonResponse(researcherFirstPass, 160, 30);
    }
    // Repair retry succeeds with genuine cross-review
    return makeOpenAiJsonResponse(researcherRepaired, 170, 40);
  }) as typeof fetch;

  try {
    const result = await startCollaborationRun(projectId, {
      depth: 'standard',
      minRounds: 2,
      maxRounds: 2,
      tokenBudget: 200_000,
      coverageGateEnabled: false,
      requiredLenses: [],
    });
    assert.equal(
      result.status,
      ENGINE_RUN_STATUS.ENDED,
      `Expected ended, got ${result.status}: ${result.paused_error?.message ?? ''}`
    );
    assert.equal(analystCrossAttempts, 2); // 1 initial + 1 repair retry in Round 1
    assert.equal(researcherCrossAttempts, 2); // 1 initial + 1 repair retry in Round 1

    // Both repair prompts instruct responding to other agents and include peer outputs
    assert.equal(repairPrompts.length, 2);
    for (const p of repairPrompts) {
      assert.match(p, /OTHER agents/i);
      assert.ok(p.includes('ANALYST_FP_UNIQUE'));
      assert.ok(p.includes('RESEARCHER_FP_UNIQUE'));
    }

    const rounds = await listRounds(projectId);
    const crOutputs = rounds[0].cross_review_outputs ?? [];
    assert.equal(crOutputs.length, 2);

    // Analyst copy stayed identical after repair -> invalid, output null, no sign-off
    assert.equal(crOutputs[0].status, 'invalid');
    assert.equal(crOutputs[0].output, null);
    assert.match(crOutputs[0].validation_error ?? '', /identical to your first-pass/i);
    assert.equal(crOutputs[0].tokens_in, 300); // 150 + 150 accumulated

    // Researcher repaired -> valid with sign_off and accumulated tokens
    assert.equal(crOutputs[1].status, 'valid');
    assert.equal(crOutputs[1].output?.sign_off?.verdict, 'approve');
    assert.equal(crOutputs[1].tokens_in, 330); // 160 + 170 accumulated

    const msgs = await listDiscussionMessages(projectId);
    const crMsgs = msgs.filter((m) => m.turn_phase === 'cross_review');
    assert.equal(crMsgs[0].invalid_turn, true);
    assert.equal(crMsgs[1].invalid_turn, false);
    assert.ok(crMsgs[1].content.includes('REPAIRED_PEER_RESPONSE'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('live runner runs coverage check before auto-accept so a missed objection keeps P-001 open', async () => {
  const projectId = 'proj-coverage-before-accept';
  await seedLiveProject(projectId);

  // Add a third agent (Skeptic) who also agrees to P-001
  const skepticId = `a3-${projectId}`;
  await db.agents.put({
    ...makeAgent(skepticId, projectId, 'agent', 3, `local-${projectId}`, 'system-architect'),
    name: 'Skeptic',
  });

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const system = body.messages?.[0]?.content ?? '';
    const user = body.messages?.[1]?.content ?? '';

    if (system.includes('# Orchestrator Ledger-Update Protocol')) {
      const isRound1 = user.includes('End of Round 1 of');
      if (isRound1) {
        return makeOpenAiJsonResponse(
          JSON.stringify({
            ledger_operations: [
              {
                op: 'create',
                type: 'proposal',
                text: 'Ship daily batch summaries instead of real-time updates.',
                severity: null,
                author: `a2-${projectId}`,
                target: null,
                evidence: null,
                fix: null,
                matches: null,
              },
            ],
            rolling_summary: 'Round 1 created proposal P-001.',
          }),
          200,
          40
        );
      }
      // Round 2: Orchestrator intentionally OMITS Analyst's objection against P-001
      return makeOpenAiJsonResponse(
        JSON.stringify({
          ledger_operations: [],
          rolling_summary: 'Round 2 complete; omitted objection from Analyst.',
        }),
        200,
        40
      );
    }

    const isRound1 = user.includes('Round 1 of');
    const isCross = user.includes('Cross-Review Phase');
    const isAnalyst = user.includes('(Analyst)');
    const isResearcher = user.includes('(Researcher)');

    if (isRound1) {
      return makeOpenAiJsonResponse(
        JSON.stringify({
          agreements: [],
          objections: [],
          proposals: isResearcher && !isCross
            ? [
                {
                  text: 'Ship daily batch summaries instead of real-time updates.',
                  rationale: 'Lower operating complexity.',
                  revises: null,
                },
              ]
            : [],
          position_changes: [],
          ...(isCross
            ? { sign_off: { verdict: 'approve', note: 'Ready for round 2.' } }
            : {}),
        }),
        100,
        35
      );
    }

    if (isAnalyst) {
      return makeOpenAiJsonResponse(
        JSON.stringify({
          agreements: [],
          objections: [
            {
              target: 'P-001',
              text: 'Daily batching hides urgent safety alerts for 24 hours.',
              severity: 'high',
              evidence: 'Operators miss critical incidents until next day.',
              fix: 'Route critical alerts immediately and batch low-priority ones.',
              repeats: null,
            },
          ],
          proposals: [],
          position_changes: [],
          ...(isCross
            ? { sign_off: { verdict: 'object', note: 'Urgent alerts cannot be batched.' } }
            : {}),
        }),
        120,
        50
      );
    }

    return makeOpenAiJsonResponse(
      JSON.stringify({
        agreements: [
          {
            ref: 'P-001',
            note: isResearcher
              ? (isCross ? 'Still support batching on review.' : 'Support batching.')
              : (isCross ? 'Agree on review.' : 'Agree with P-001.'),
          },
        ],
        objections: [],
        proposals: [],
        position_changes: [],
        ...(isCross
          ? { sign_off: { verdict: 'approve', note: 'Agree with P-001.' } }
          : {}),
      }),
      120,
      40
    );
  }) as typeof globalThis.fetch;

  try {
    const result = await startCollaborationRun(projectId, {
      minRounds: 2,
      maxRounds: 2,
      tokenBudget: 200_000,
    });
    assert.equal(result.status, ENGINE_RUN_STATUS.ENDED);

    const ledgerItems = await db.ledger_items.where('project_id').equals(projectId).toArray();
    const p1 = ledgerItems.find((i) => i.id === 'P-001');
    assert.equal(p1?.status, 'open', 'P-001 must stay open when Analyst objected even though others agreed');

    const addedObj = ledgerItems.find(
      (i) =>
        i.type === 'objection' &&
        i.target_id === 'P-001' &&
        i.author_agent === `a1-${projectId}`
    );
    assert.ok(addedObj, 'Missed objection must be added deterministically to the ledger');
    assert.equal(addedObj.status, 'open');
    assert.equal(addedObj.severity, 'high');

    const rounds = await listRounds(projectId);
    const round2 = rounds.find((r) => r.number === 2);
    assert.ok(round2?.coverage_note?.includes(addedObj.id));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('runner blocks early_exit when a new open proposal is created in the current round, then exits once only old open proposals remain', async () => {
  const projectId = 'proj-new-prop-blocks-exit';
  await seedLiveProject(projectId);

  const origFetch = globalThis.fetch;
  let orchCalls = 0;

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const system = body.messages?.[0]?.content ?? '';
    const user = body.messages?.[1]?.content ?? '';
    const isCross = system.includes('# Cross-Review Protocol');
    const isRound1 = user.includes('Round 1 of ');
    const isRound2 = user.includes('Round 2 of ');
    const isResearcher = user.includes('(Researcher)') || system.includes('Researcher');

    if (system.includes('# Orchestrator Ledger-Update Protocol')) {
      orchCalls += 1;
      if (orchCalls === 1) {
        return makeOpenAiJsonResponse(
          JSON.stringify({
            ledger_operations: [
              {
                op: 'create',
                type: 'proposal',
                text: 'Baseline meal schedule.',
                severity: null,
                author: `a1-${projectId}`,
                target: null,
                matches: null,
              },
            ],
            rolling_summary: 'Round 1 baseline proposal recorded.',
          }),
          100,
          40
        );
      }
      if (orchCalls === 2) {
        // Round 2 creates a brand-new open proposal P-002 (must delay early_exit!)
        return makeOpenAiJsonResponse(
          JSON.stringify({
            ledger_operations: [
              {
                op: 'create',
                type: 'proposal',
                text: 'Weekend preparation checklist.',
                severity: null,
                author: `a2-${projectId}`,
                target: null,
                matches: null,
              },
            ],
            rolling_summary: 'Round 2 added weekend preparation checklist P-002.',
          }),
          100,
          40
        );
      }
      if (orchCalls === 3) {
        // Round 3 leaves prior-round P-002 open -> must still block early_exit
        return makeOpenAiJsonResponse(
          JSON.stringify({
            ledger_operations: [],
            rolling_summary: 'Round 3 completed with P-002 still open.',
          }),
          100,
          40
        );
      }
      // Round 4 disposes P-002 -> early_exit is allowed
      return makeOpenAiJsonResponse(
        JSON.stringify({
          ledger_operations: [
            {
              op: 'update',
              id: 'P-002',
              status: 'accepted',
              text: null,
              note: 'Accepted after disposition check.',
            },
          ],
          rolling_summary: 'Round 4 accepted P-002; no open proposals remain.',
        }),
        100,
        40
      );
    }

    if (isRound2 && isResearcher && !isCross) {
      return makeOpenAiJsonResponse(
        JSON.stringify({
          agreements: [{ ref: 'P-001', note: 'Agree with baseline.' }],
          objections: [],
          proposals: [
            {
              text: 'Weekend preparation checklist.',
              rationale: 'Keeps weeknights under 30 minutes.',
              revises: null,
            },
          ],
          position_changes: [],
        }),
        100,
        40
      );
    }

    if (isRound1 && !isCross) {
      return makeOpenAiJsonResponse(
        JSON.stringify({
          agreements: [],
          objections: [],
          proposals: [{ text: 'Baseline meal schedule.', rationale: 'Simple plan.', revises: null }],
          position_changes: [],
        }),
        100,
        40
      );
    }

    return makeOpenAiJsonResponse(
      JSON.stringify({
        agreements: [{ ref: 'P-001', note: 'Aligned.' }],
        objections: [],
        proposals: [],
        position_changes: [],
        ...(isCross ? { sign_off: { verdict: 'approve', note: 'Ready to conclude.' } } : {}),
      }),
      100,
      30
    );
  }) as typeof globalThis.fetch;

  try {
    const result = await startCollaborationRun(projectId, {
      minRounds: 2,
      maxRounds: 5,
      tokenBudget: 200_000,
      focusedPassesEnabled: false,
      coverageGateEnabled: false,
    });
    assert.equal(result.status, ENGINE_RUN_STATUS.ENDED);
    assert.equal(result.end_reason, 'early_exit');

    const rounds = await listRounds(projectId);
    assert.equal(rounds.length, 4, 'Open P-002 must block Round 2 and Round 3 until disposed in Round 4');
    const r2 = rounds.find((r) => r.number === 2);
    assert.ok(r2?.exit_blocked_reason?.includes('open proposal'));
    const r3 = rounds.find((r) => r.number === 3);
    assert.ok(r3?.exit_blocked_reason?.includes('open proposal'));
    const r4 = rounds.find((r) => r.number === 4);
    assert.equal(r4?.end_reason, 'early_exit');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('round cap and token cap still end the run when a new proposal keeps appearing every round', async () => {
  const capProjectId = 'proj-new-prop-cap';
  await seedLiveProject(capProjectId);
  const origFetch = globalThis.fetch;
  let capOrchRound = 0;

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const system = body.messages?.[0]?.content ?? '';
    const isCross = system.includes('# Cross-Review Protocol');

    if (system.includes('# Orchestrator Ledger-Update Protocol')) {
      capOrchRound += 1;
      return makeOpenAiJsonResponse(
        JSON.stringify({
          ledger_operations: [
            {
              op: 'create',
              type: 'proposal',
              text: `Endless proposal round ${capOrchRound}`,
              severity: null,
              author: `a1-${capProjectId}`,
              target: null,
              matches: null,
            },
          ],
          rolling_summary: `Created proposal in round ${capOrchRound}.`,
        }),
        100,
        40
      );
    }

    return makeOpenAiJsonResponse(
      JSON.stringify({
        agreements: [],
        objections: [],
        proposals: [{ text: 'Fresh proposal', rationale: 'Keep iterating', revises: null }],
        position_changes: [],
        ...(isCross ? { sign_off: { verdict: 'approve', note: 'Approved.' } } : {}),
      }),
      100,
      30
    );
  }) as typeof globalThis.fetch;

  try {
    const capRes = await startCollaborationRun(capProjectId, {
      minRounds: 2,
      maxRounds: 3,
      tokenBudget: 200_000,
    });
    assert.equal(capRes.status, ENGINE_RUN_STATUS.ENDED);
    assert.equal(capRes.end_reason, 'cap_reached');
    const capRounds = await listRounds(capProjectId);
    assert.equal(capRounds.length, 3);
  } finally {
    globalThis.fetch = origFetch;
  }

  // Token budget cap still ends the run when a new proposal keeps appearing
  const budgetProjectId = 'proj-new-prop-budget';
  await seedLiveProject(budgetProjectId);
  let budgetOrchRound = 0;

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const system = body.messages?.[0]?.content ?? '';
    const isCross = system.includes('# Cross-Review Protocol');

    if (system.includes('# Orchestrator Ledger-Update Protocol')) {
      budgetOrchRound += 1;
      return makeOpenAiJsonResponse(
        JSON.stringify({
          ledger_operations: [
            {
              op: 'create',
              type: 'proposal',
              text: `Budget proposal round ${budgetOrchRound}`,
              severity: null,
              author: `a1-${budgetProjectId}`,
              target: null,
              matches: null,
            },
          ],
          rolling_summary: `Created proposal in round ${budgetOrchRound}.`,
        }),
        400,
        200
      );
    }

    return makeOpenAiJsonResponse(
      JSON.stringify({
        agreements: [],
        objections: [],
        proposals: [{ text: 'Fresh proposal', rationale: 'Keep iterating', revises: null }],
        position_changes: [],
        ...(isCross ? { sign_off: { verdict: 'approve', note: 'Approved.' } } : {}),
      }),
      400,
      200
    );
  }) as typeof globalThis.fetch;

  try {
    const budgetRes = await startCollaborationRun(budgetProjectId, {
      minRounds: 2,
      maxRounds: 6,
      tokenBudget: 1_000,
    });
    assert.equal(budgetRes.status, ENGINE_RUN_STATUS.ENDED);
    assert.equal(budgetRes.end_reason, 'budget_reached');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('empty agent turn triggers one repair retry asking for a position or suggestion; still-empty retry is marked invalid', async () => {
  const projectId = 'proj-empty-turn-repair';
  await seedLiveProject(projectId);
  const origFetch = globalThis.fetch;

  const emptyPayload = JSON.stringify({
    agreements: [],
    objections: [],
    proposals: [],
    position_changes: [],
  });
  const repairPrompts: string[] = [];
  let analystFpCalls = 0;
  let researcherFpCalls = 0;

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const system = body.messages?.[0]?.content ?? '';
    const user = body.messages?.[1]?.content ?? '';
    const isCross = system.includes('# Cross-Review Protocol');
    const isRepair = user.includes('JSON Schema Validation Errors');
    const isAnalyst = user.includes('(Analyst)') || system.includes('Analyst');

    if (isRepair) {
      repairPrompts.push(user);
    }

    if (system.includes('# Orchestrator Ledger-Update Protocol')) {
      return makeOpenAiJsonResponse(
        JSON.stringify({
          ledger_operations: [
            {
              op: 'create',
              type: 'proposal',
              text: 'Repaired suggestion',
              severity: null,
              author: `a1-${projectId}`,
              target: null,
              matches: null,
            },
          ],
          rolling_summary: 'Round 1 finished.',
        }),
        100,
        40
      );
    }

    if (user.includes('Round 2 of')) {
      return makeOpenAiJsonResponse(
        JSON.stringify({
          agreements: [{ ref: 'P-001', note: 'Reviewed.' }],
          objections: [],
          proposals: [],
          position_changes: [],
          ...(isCross ? { sign_off: { verdict: 'approve', note: 'Reviewed.' } } : {}),
        }),
        100,
        30
      );
    }

    if (!isCross) {
      if (isAnalyst) {
        analystFpCalls += 1;
        if (analystFpCalls === 1) {
          return makeOpenAiJsonResponse(emptyPayload, 100, 32);
        }
        return makeOpenAiJsonResponse(
          JSON.stringify({
            agreements: [],
            objections: [],
            proposals: [
              { text: 'REPAIRED_NON_EMPTY_SUGGESTION', rationale: 'Added on retry', revises: null },
            ],
            position_changes: [],
          }),
          100,
          45
        );
      }
      // Researcher stays empty on both initial call and repair retry -> must be marked invalid after 2 calls
      researcherFpCalls += 1;
      return makeOpenAiJsonResponse(emptyPayload, 100, 32);
    }

    return makeOpenAiJsonResponse(
      JSON.stringify({
        agreements: [{ ref: 'P-001', note: 'Reviewed.' }],
        objections: [],
        proposals: [],
        position_changes: [],
        sign_off: { verdict: 'approve', note: 'Reviewed.' },
      }),
      100,
      30
    );
  }) as typeof globalThis.fetch;

  try {
    const result = await startCollaborationRun(projectId, {
      minRounds: 2,
      maxRounds: 2,
      tokenBudget: 200_000,
      coverageGateEnabled: false,
      requiredLenses: [],
    });
    assert.equal(result.status, ENGINE_RUN_STATUS.ENDED);

    assert.equal(analystFpCalls, 2, 'Analyst empty turn must trigger exactly one repair retry');
    assert.equal(researcherFpCalls, 2, 'Researcher still-empty turn must stop after one repair retry');
    assert.equal(repairPrompts.length, 2);
    for (const p of repairPrompts) {
      assert.ok(
        p.includes('state your position on at least one open item or add a suggestion') ||
          p.includes('State your position on at least one open item or add a suggestion'),
        `Repair prompt must ask for a position or suggestion, got: ${p.slice(0, 220)}`
      );
    }

    const rounds = await listRounds(projectId);
    const r1 = rounds.find((r) => r.number === 1);
    assert.ok(r1);
    const analystTurn = r1.agent_outputs.find((o) => o.agent_id === `a1-${projectId}`);
    const researcherTurn = r1.agent_outputs.find((o) => o.agent_id === `a2-${projectId}`);
    assert.equal(analystTurn?.status, 'valid');
    assert.equal(analystTurn?.output?.proposals[0]?.text, 'REPAIRED_NON_EMPTY_SUGGESTION');
    assert.equal(researcherTurn?.status, 'invalid');
    assert.ok(researcherTurn?.validation_error?.includes('no content'));
  } finally {
    globalThis.fetch = origFetch;
  }
});


