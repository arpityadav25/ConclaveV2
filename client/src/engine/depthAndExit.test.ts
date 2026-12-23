import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import type { AgentRecord, ModelRecord, ProjectRecord, RequirementRecord } from '../db/types';

// Ensure browser-like globals for module imports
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
const {
  DEPTH_PRESETS,
  clampDepthLimits,
  formatDepthSummary,
  totalRunTokens,
} = await import('./depth');
const {
  ENGINE_RUN_STATUS,
  COLLAB_DISPLAY_STATUS,
  deriveRunDisplayStatus,
  formatRunStatusBlock,
  readPersistedRunStatus,
} = await import('./runStatus');
const { generateFinalOutput } = await import('./finalOutput');
const {
  createIdleRunState,
  getRunState,
  getSavedCollabDepth,
  listLedgerItems,
  listRounds,
  resumeCollaborationRun,
  setSavedCollabDepth,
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

async function seedProjectFixture(projectId: string) {
  resetAllRunSnapshotsForTests();
  const now = Date.now();
  const project: ProjectRecord = {
    id: projectId,
    name: `Depth Test ${projectId}`,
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
        objective: 'Validate depth presets and exit behavior.',
        problem: 'Early exit ended runs with open items.',
        intended_outcome: 'Runs finish cleanly according to chosen depth and limits.',
      },
      functional_requirements: ['Persist review depth and limits.'],
      non_functional_requirements: [],
      constraints: ['No code output.'],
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
  await db.agents.bulkPut([
    makeAgent(`orch-${projectId}`, projectId, 'orchestrator', 0, `m-${projectId}`, null),
    makeAgent(`a1-${projectId}`, projectId, 'agent', 1, `m-${projectId}`, 'system-architect'),
    makeAgent(`a2-${projectId}`, projectId, 'agent', 2, `m-${projectId}`, 'critic'),
  ]);
  await db.settings.put({
    key: SETTING_KEYS.COLLAB_TEST_MODE,
    value: 'true',
    updated_at: now,
  });
}

test('depth presets and clamping helpers match spec', () => {
  assert.deepEqual(DEPTH_PRESETS.quick, {
    id: 'quick',
    label: 'Quick',
    minRounds: 2,
    maxRounds: 3,
    tokenBudget: 0,
    blockOnOpenItems: false,
    stallRulingEnabled: false,
    focusedPassesEnabled: false,
    minRoundsMode: 'soft',
    coverageGateEnabled: false,
    requiredLenses: [],
    claimsAuditEnabled: false,
  });
  assert.deepEqual(DEPTH_PRESETS.standard, {
    id: 'standard',
    label: 'Standard',
    minRounds: 3,
    maxRounds: 5,
    tokenBudget: 200_000,
    blockOnOpenItems: true,
    stallRulingEnabled: true,
    focusedPassesEnabled: true,
    minRoundsMode: 'soft',
    coverageGateEnabled: true,
    requiredLenses: ['coverage'],
    claimsAuditEnabled: true,
  });
  assert.deepEqual(DEPTH_PRESETS.deep, {
    id: 'deep',
    label: 'Deep',
    minRounds: 4,
    maxRounds: 8,
    tokenBudget: 500_000,
    blockOnOpenItems: true,
    stallRulingEnabled: true,
    focusedPassesEnabled: true,
    minRoundsMode: 'strict',
    coverageGateEnabled: true,
    requiredLenses: ['coverage', 'premises'],
    claimsAuditEnabled: true,
  });

  const clamped = clampDepthLimits({
    depth: 'deep',
    minRounds: 9,
    maxRounds: 15,
    tokenBudget: -50,
  });
  assert.equal(clamped.maxRounds, 10);
  assert.equal(clamped.minRounds, 9);
  assert.equal(clamped.tokenBudget, 0);

  const clampedMin = clampDepthLimits({
    depth: 'standard',
    minRounds: 6,
    maxRounds: 3,
    tokenBudget: 120_000,
  });
  assert.equal(clampedMin.maxRounds, 3);
  assert.equal(clampedMin.minRounds, 3);

  assert.equal(
    formatDepthSummary({ depth: 'standard', minRounds: 3, maxRounds: 5, tokenBudget: 200_000 }),
    'Standard: at least 3 rounds, up to 5, up to 200,000 tokens'
  );
  assert.equal(
    formatDepthSummary({ depth: 'quick', minRounds: 2, maxRounds: 3, tokenBudget: 0 }),
    'Quick: at least 2 rounds, up to 3, no token cap'
  );
  assert.equal(totalRunTokens({ tokens_in: 100, tokens_out: 50, tokens_thinking: 25 }), 175);
});

test('Standard run with open_items continues past round 2 & 3, records blocked reason & ticker, and exits cleanly at round 4', async () => {
  const projectId = 'proj-std-open-items';
  await seedProjectFixture(projectId);

  const result = await startCollaborationRun(projectId, {
    depth: 'standard',
    minRounds: 3,
    maxRounds: 5,
    tokenBudget: 200_000,
    focusedPassesEnabled: false,
    coverageGateEnabled: false,
    testScenario: 'open_items',
  });

  assert.equal(
    result.status,
    ENGINE_RUN_STATUS.ENDED,
    `Expected ended, got ${result.status}: ${JSON.stringify(result.paused_error)}`
  );
  assert.equal(result.end_reason, 'early_exit');
  assert.equal(result.current_round, 4);
  assert.equal(result.depth, 'standard');
  assert.equal(result.min_rounds, 3);
  assert.equal(result.max_rounds, 5);
  assert.equal(result.token_budget, 200_000);

  const rounds = await listRounds(projectId);
  assert.equal(rounds.length, 4);
  const r3 = rounds.find((r) => r.number === 3);
  assert.ok(r3?.exit_blocked_reason, 'Round 3 should record why exit was blocked');
  assert.match(r3!.exit_blocked_reason!, /1 concern and 1 open question still open/);
  assert.match(r3!.exit_blocked_reason!, /Agent 2 objected at sign-off/);

  const snap = getProjectRunSnapshot(projectId);
  const blockedTick = snap.ticker.find((t) => t.key === 'exit-blocked-r3');
  assert.ok(blockedTick, 'Expected short ticker event for blocked exit on round 3');
  assert.equal(blockedTick!.label, 'Round 3: 2 open, sign-off blocked, continuing');
});

test('Quick run (and default test mode) exits open_items at round 2 under legacy rules', async () => {
  const projectId = 'proj-quick-open-items';
  await seedProjectFixture(projectId);

  const result = await startCollaborationRun(projectId, {
    maxRounds: 5,
    testScenario: 'open_items',
  });

  assert.equal(result.status, ENGINE_RUN_STATUS.ENDED);
  assert.equal(result.depth, 'quick');
  assert.equal(result.end_reason, 'early_exit');
  assert.equal(result.current_round, 2);
});

test('budget_reached ends the run, warns at 80%, shows in RUN STATUS, and allows final plan generation', async () => {
  const projectId = 'proj-budget-reached';
  await seedProjectFixture(projectId);

  const result = await startCollaborationRun(projectId, {
    depth: 'standard',
    minRounds: 3,
    maxRounds: 8,
    tokenBudget: 1_500,
    testScenario: 'cap',
  });

  assert.equal(result.status, ENGINE_RUN_STATUS.ENDED);
  assert.equal(result.end_reason, 'budget_reached');
  assert.ok(totalRunTokens(result) >= 1_500);
  assert.ok(result.current_round < 8, 'Should stop due to budget before reaching maxRounds 8');
  assert.equal(deriveRunDisplayStatus(result), COLLAB_DISPLAY_STATUS.FINISHED);

  // Open items should be flagged unresolved just like cap_reached
  const ledger = await listLedgerItems(projectId);
  const openItems = ledger.filter((i) => i.status === 'open');
  assert.ok(openItems.length > 0);
  assert.ok(openItems.every((i) => i.unresolved === true));

  // RUN STATUS block includes Token budget reached
  const statusSnap = await readPersistedRunStatus(projectId);
  const formatted = formatRunStatusBlock(statusSnap);
  assert.match(formatted.text, /Token budget reached/);

  // Final plan generation must still succeed after budget_reached
  const output = await generateFinalOutput(projectId, {}, {}, { mode: 'software_build' });
  assert.equal(output.status, 'complete');
  assert.equal(output.source.end_reason, 'budget_reached');
  assert.ok(output.architecture.length > 50);
});

test('token budget 80% warning tick fires once before cap is exceeded', async () => {
  const projectId = 'proj-budget-warn';
  await seedProjectFixture(projectId);

  // Round 1 in Standard (with cross-review) uses ~1546 tokens total:
  // tokenBudget 1800 triggers >=80% warning (1440) on round 1, then budget_reached on round 2.
  const result = await startCollaborationRun(projectId, {
    depth: 'standard',
    minRounds: 3,
    maxRounds: 8,
    tokenBudget: 1_800,
    testScenario: 'cap',
  });

  assert.equal(result.end_reason, 'budget_reached');
  assert.equal(result.current_round, 2);
  assert.equal(result.token_budget_warned, true);

  const warnTicks = getProjectRunSnapshot(projectId).ticker.filter(
    (t) => t.key === 'token-budget-80'
  );
  assert.equal(warnTicks.length, 1);
});

test('depth setting and run limits survive pause/resume and reload', async () => {
  const projectId = 'proj-persist-depth';
  await seedProjectFixture(projectId);

  await setSavedCollabDepth('deep');
  assert.equal(await getSavedCollabDepth(), 'deep');

  // Seed a paused run after round 1 with custom deep limits (simulating pause/reload)
  const pausedState = {
    ...createIdleRunState(projectId),
    status: ENGINE_RUN_STATUS.PAUSED,
    depth: 'standard' as const,
    min_rounds: 3,
    max_rounds: 6,
    token_budget: 250_000,
    current_round: 0,
    test_mode: true,
    test_scenario: 'open_items' as const,
    approved_requirements_id: `req-${projectId}-v1`,
    approved_requirements_version: 1,
    started_at: Date.now(),
    updated_at: Date.now(),
  };
  await db.settings.put({
    key: collabRunSettingKey(projectId),
    value: JSON.stringify(pausedState),
    updated_at: Date.now(),
  });

  const beforeResume = await getRunState(projectId);
  assert.equal(beforeResume.depth, 'standard');
  assert.equal(beforeResume.min_rounds, 3);
  assert.equal(beforeResume.max_rounds, 6);
  assert.equal(beforeResume.token_budget, 250_000);

  const resumed = await resumeCollaborationRun(projectId);
  assert.equal(resumed.status, ENGINE_RUN_STATUS.ENDED);
  assert.equal(resumed.depth, 'standard');
  assert.equal(resumed.min_rounds, 3);
  assert.equal(resumed.max_rounds, 6);
  assert.equal(resumed.token_budget, 250_000);
  // Resumed Standard run must keep open_items running past R2 & R3 and finish at R4
  assert.equal(resumed.current_round, 4);
  assert.equal(resumed.end_reason, 'early_exit');
});

test('CollaborationPage source contracts: Depth selector, header max_rounds sync, and totalRunTokens including thinking tokens', () => {
  const collabSrc = fs.readFileSync(
    path.resolve('client/src/pages/CollaborationPage.tsx'),
    'utf8'
  );
  assert.match(collabSrc, /formatDepthSummary/);
  assert.match(collabSrc, /getSavedCollabDepth/);
  assert.match(collabSrc, /setSavedCollabDepth/);
  assert.match(collabSrc, /const totalTokens = totalRunTokens\(runState\);/);
  // Header shows stored max_rounds
  assert.match(collabSrc, /Round \{runState\.current_round\} of \{runState\.max_rounds\}/);
  // Non-idle loadFullData syncs max_rounds / min_rounds / token_budget from state
  assert.match(collabSrc, /setMaxRoundsDraft\(String\(limits\.maxRounds\)\)/);
  assert.match(collabSrc, /if \(state\.status === 'idle'\)/);
  assert.match(collabSrc, /\} else \{[\s\S]*?const limits = clampDepthLimits/);
  assert.match(collabSrc, /RUN_END_REASON_LABELS\[runState\.end_reason\]/);
});
