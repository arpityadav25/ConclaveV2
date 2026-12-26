import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { db, projectMemorySettingKey, SETTING_KEYS } from '@/db';
import { mergeSettingsForImportPure } from '@/db/backup';

if (typeof (globalThis as { window?: unknown }).window === 'undefined') {
  (globalThis as { window?: unknown }).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
}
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
  TagRecord,
} from '@/db/types';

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

const { deleteProject } = await import('@/agents');
const { approveRequirementsVersion, createDraftRequirements } = await import(
  '@/orchestrator/requirements'
);
const {
  PROJECT_MEMORY_WORD_LIMIT,
  PRIOR_RUN_MEMORY_LABEL,
  buildDeterministicProjectMemoryBrief,
  clearProjectMemory,
  computeRequirementsDiffLines,
  countBriefWords,
  getProjectMemory,
  refreshProjectMemoryFromRun,
  saveProjectMemory,
  trimBriefToWordLimit,
} = await import('./projectMemory');
const { buildAgentTurnContext, buildOrchestratorUpdateContext } = await import('./context');
const { runClaimsAudit } = await import('./claimsAudit');
const { getRunState, resetCollaboration, startCollaborationRun } = await import('./runner');

function makeReqContent(
  label: string,
  extraFr: string[] = [],
  extraConstraints: string[] = []
): RequirementsContent {
  return {
    project_overview: {
      project_name: `Memory Project ${label}`,
      objective: `Deliver reliable design for ${label}.`,
      problem: 'Second runs start cold without cross-run memory.',
      intended_outcome: 'Rolling internal brief keeps continuity without overriding requirements.',
    },
    final_output: {
      deliverable: `Written brief ${label}`,
      structure: 'Summary, tradeoffs, next steps',
      format: 'Markdown (.md)',
      confirmed: true,
    },
    functional_requirements: [`Core capability for ${label}`, ...extraFr],
    non_functional_requirements: [{ category: 'Quality', items: ['Concise brief under 400 words.'] }],
    constraints: ['Never override current approved requirements.', ...extraConstraints],
    assumptions: [],
    open_questions: [],
    important_decisions: [],
  };
}

async function seedProjectWithTeam(projectId: string) {
  await db.open();
  await db.settings.put({
    key: SETTING_KEYS.COLLAB_TEST_MODE,
    value: 'true',
    updated_at: Date.now(),
  });
  const project: ProjectRecord = {
    id: projectId,
    name: `Project ${projectId}`,
    created_at: 1,
    updated_at: 1,
  };
  await db.projects.put(project);

  const model: ModelRecord = {
    id: `m-${projectId}`,
    display_name: 'Mock Test Model',
    provider_type: 'openai_compatible',
    base_url: 'http://localhost:9999/v1',
    model_id: 'mock-model',
    key_last4: 'mock',
    has_key: true,
    context_window: 32_000,
    max_output_tokens: 4_096,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 1,
    updated_at: 1,
  };
  await db.models.put(model);

  const agents: AgentRecord[] = [
    {
      id: `orch-${projectId}`,
      project_id: projectId,
      kind: 'orchestrator',
      position: 0,
      name: 'Orchestrator',
      primary_tag: null,
      secondary_tags: [],
      model_id: model.id,
      created_at: 1,
      updated_at: 1,
    },
    {
      id: `a1-${projectId}`,
      project_id: projectId,
      kind: 'agent',
      position: 1,
      name: 'Architect',
      primary_tag: 'Architecture',
      secondary_tags: [],
      model_id: model.id,
      created_at: 1,
      updated_at: 1,
    },
    {
      id: `a2-${projectId}`,
      project_id: projectId,
      kind: 'agent',
      position: 2,
      name: 'Reviewer',
      primary_tag: 'Quality',
      secondary_tags: [],
      model_id: model.id,
      created_at: 1,
      updated_at: 1,
    },
  ];
  await db.agents.bulkPut(agents);
  return { model, agents };
}

test('trimBriefToWordLimit, saveProjectMemory, getProjectMemory, and clearProjectMemory enforce 400-word cap', async () => {
  const projectId = `proj-mem-crud-${crypto.randomUUID()}`;
  const longText = Array.from({ length: 520 }, (_, i) => `word${i}`).join(' ');
  const trimmed = trimBriefToWordLimit(longText, PROJECT_MEMORY_WORD_LIMIT);
  assert.ok(countBriefWords(trimmed) <= PROJECT_MEMORY_WORD_LIMIT);

  const saved = await saveProjectMemory(projectId, longText, 'user');
  assert.equal(saved.generated_by, 'user');
  assert.ok(countBriefWords(saved.brief) <= PROJECT_MEMORY_WORD_LIMIT);

  const loaded = await getProjectMemory(projectId);
  assert.equal(loaded?.brief, saved.brief);

  await clearProjectMemory(projectId);
  assert.equal(await getProjectMemory(projectId), null);
});

test('computeRequirementsDiffLines and buildDeterministicProjectMemoryBrief capture all four brief sections', () => {
  const v1: RequirementRecord = {
    id: 'r1',
    project_id: 'p1',
    version: 1,
    status: 'superseded',
    content: makeReqContent('v1', ['Old export option'], ['Old budget cap']),
    created_at: 1,
    updated_at: 1,
    approved_at: 1,
  };
  const v2: RequirementRecord = {
    id: 'r2',
    project_id: 'p1',
    version: 2,
    status: 'approved',
    content: makeReqContent('v2', ['Offline export mode'], ['Must support Android phones']),
    created_at: 2,
    updated_at: 2,
    approved_at: 2,
  };

  const diff = computeRequirementsDiffLines(v1, v2);
  assert.ok(diff.some((l) => /v1 to v2/i.test(l)));
  assert.ok(diff.some((l) => /Offline export mode/i.test(l)));
  assert.ok(diff.some((l) => /Must support Android phones/i.test(l)));

  const runState = {
    project_id: 'p1',
    status: 'ended',
    max_rounds: 3,
    current_round: 2,
    end_reason: 'cap_reached',
    deadlocked_objection_ids: ['O-001'],
    approved_requirements_id: 'r2',
    approved_requirements_version: 2,
  } as CollabRunRecord;

  const ledger: LedgerItemRecord[] = [
    {
      id: 'D-001',
      project_id: 'p1',
      type: 'decision',
      status: 'active',
      text: 'Adopt local-first IndexedDB storage for all project memory.',
      author_agent: 'orchestrator',
      author_name: 'Orchestrator',
      round: 1,
      severity: null,
      evidence: null,
      fix: null,
      target_id: null,
      created_at: 1,
      updated_round: 1,
    },
    {
      id: 'O-001',
      project_id: 'p1',
      type: 'objection',
      status: 'open',
      unresolved: true,
      text: 'Backup merge must drop orphaned project memory records.',
      author_agent: 'a1',
      author_name: 'Architect',
      round: 2,
      severity: 'high',
      evidence: 'Observed during import check',
      fix: 'Filter by validProjectIds',
      target_id: null,
      created_at: 2,
      updated_round: 2,
    },
  ];

  const finalOutputs: FinalOutputRecord[] = [
    {
      id: 'fo-1',
      project_id: 'p1',
      version: 1,
      architecture: '',
      unresolved_tradeoffs: '',
      development_prompt: '',
      status: 'complete',
      created_at: 3,
      edited_at: null,
      part_status: {
        architecture: 'complete',
        unresolved_tradeoffs: 'complete',
        development_prompt: 'complete',
      },
      source: {} as FinalOutputRecord['source'],
      claims_audit: {
        status: 'complete',
        source: 'model',
        generated_at: 100,
        summary: 'One unverified figure flagged.',
        items: [
          {
            id: 'CA-1',
            quote: 'Latency drops by 84%',
            kind: 'percentage',
            issue: 'unverifiable',
            explanation: 'No benchmark cited in discussion.',
            suggested_fix: 'Remove exact percentage.',
            confidence: 'high',
          },
        ],
      },
    },
  ];

  const brief = buildDeterministicProjectMemoryBrief({
    runState,
    ledger,
    rounds: [] as RoundRecord[],
    finalOutputs,
    currentReq: v2,
    previousReq: v1,
  });

  assert.match(brief, /D-001/);
  assert.match(brief, /O-001/);
  assert.match(brief, /deadlocked/i);
  assert.match(brief, /Latency drops by 84%/);
  assert.match(brief, /v1 to v2/i);
  assert.ok(countBriefWords(brief) <= PROJECT_MEMORY_WORD_LIMIT);
});

test('context builders inject non-binding Prior Run Memory and trim it under tight token budgets', () => {
  const req: RequirementRecord = {
    id: 'r1',
    project_id: 'p1',
    version: 2,
    status: 'approved',
    content: makeReqContent('v2'),
    created_at: 1,
    updated_at: 1,
    approved_at: 1,
  };
  const agent: AgentRecord = {
    id: 'a1',
    project_id: 'p1',
    kind: 'agent',
    name: 'Architect',
    primary_tag: 'arch',
    secondary_tags: [],
    model_id: 'm1',
    position: 1,
    created_at: 1,
    updated_at: 1,
  };
  const orch: AgentRecord = {
    id: 'orch',
    project_id: 'p1',
    kind: 'orchestrator',
    name: 'Orchestrator',
    primary_tag: null,
    secondary_tags: [],
    model_id: 'm1',
    position: 0,
    created_at: 1,
    updated_at: 1,
  };
  const tagsById = new Map<string, TagRecord>();
  const memoryText = 'D-001: Keep local storage. O-002: Verify retry caps.';

  const agentBuilt = buildAgentTurnContext({
    agent,
    tagsById,
    agentRules: 'Be concise.',
    approvedReq: req,
    ledger: [],
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 1,
    maxRounds: 3,
    contextWindow: 32_000,
    priorRunMemory: memoryText,
  });
  assert.equal(agentBuilt.ok, true);
  assert.ok(agentBuilt.ok && agentBuilt.messages[1].content.includes(PRIOR_RUN_MEMORY_LABEL));
  assert.ok(agentBuilt.ok && agentBuilt.messages[1].content.includes('Do NOT override the current Approved Requirements'));

  const orchBuilt = buildOrchestratorUpdateContext({
    orchestrator: orch,
    orchestratorPrompt: 'Summarize carefully.',
    approvedReq: req,
    ledger: [],
    previousSummary: '',
    round: {
      id: 'p1:r1',
      project_id: 'p1',
      number: 1,
      summary: '',
      outcome: null,
      status: 'in_progress',
      step: 'orchestrator_update',
      end_reason: null,
      max_rounds: 3,
      skipped_agents: [],
      next_agent_position: 1,
      agent_outputs: [],
      started_at: 1,
      completed_at: null,
    },
    contextWindow: 32_000,
    priorRunMemory: memoryText,
  });
  assert.equal(orchBuilt.ok, true);
  assert.ok(orchBuilt.ok && orchBuilt.messages[1].content.includes(PRIOR_RUN_MEMORY_LABEL));

  // Verify trimming drops prior run memory instead of crashing when budget is tight
  const longMemory = Array.from({ length: 350 }, (_, i) => `mem${i}`).join(' ');
  const normalProbe = buildAgentTurnContext({
    agent,
    tagsById,
    agentRules: 'Be concise.',
    approvedReq: req,
    ledger: [],
    latestSummary: '',
    previousRoundOutputs: [],
    currentRoundOutputs: [],
    roundNumber: 1,
    maxRounds: 3,
    contextWindow: 32_000,
    priorRunMemory: null,
  });
  assert.equal(normalProbe.ok, true);
  if (normalProbe.ok) {
    const tightWindow = Math.ceil((normalProbe.trim.estimatedTokens + 40) / 0.8);
    const tightBuilt = buildAgentTurnContext({
      agent,
      tagsById,
      agentRules: 'Be concise.',
      approvedReq: req,
      ledger: [],
      latestSummary: '',
      previousRoundOutputs: [],
      currentRoundOutputs: [],
      roundNumber: 1,
      maxRounds: 3,
      contextWindow: tightWindow,
      priorRunMemory: longMemory,
    });
    assert.equal(tightBuilt.ok, true);
    if (tightBuilt.ok) {
      assert.equal(tightBuilt.messages[1].content.includes(PRIOR_RUN_MEMORY_LABEL), false);
      assert.ok(tightBuilt.trim.trimmedSections.includes('prior run memory'));
    }
  }
});

test('run completion auto-updates memory, reset keeps/clears by option, toggle controls snapshot, and deleteProject cascades', async () => {
  const projectId = `proj-mem-run-${crypto.randomUUID()}`;
  await seedProjectWithTeam(projectId);
  const draft = await createDraftRequirements(projectId, makeReqContent('v1'), 'user');
  await approveRequirementsVersion(draft.id, 'user');

  // First completed Test Mode run generates memory automatically
  await startCollaborationRun(projectId, {
    depth: 'quick',
    minRounds: 1,
    maxRounds: 1,
    testScenario: 'early_exit',
  });
  await new Promise((r) => setTimeout(r, 200));

  const mem1 = await getProjectMemory(projectId);
  assert.ok(mem1 && mem1.brief.length > 0, 'Expected memory brief after completed run');
  assert.equal(mem1.source_requirements_version, 1);

  // Default reset preserves project memory
  await resetCollaboration(projectId);
  assert.ok(await getProjectMemory(projectId), 'Expected default reset to keep project memory');

  // Starting with usePriorMemory: false turns off injection for a clean-slate run
  await startCollaborationRun(projectId, {
    depth: 'quick',
    minRounds: 1,
    maxRounds: 1,
    testScenario: 'early_exit',
    usePriorMemory: false,
  });
  await new Promise((r) => setTimeout(r, 200));
  const cleanSlateRun = await getRunState(projectId);
  assert.equal(cleanSlateRun.use_prior_memory, false);
  assert.equal(cleanSlateRun.prior_memory_snapshot, null);

  // Starting with default (memory exists) snapshots memory onto the run
  await startCollaborationRun(projectId, {
    depth: 'quick',
    minRounds: 1,
    maxRounds: 1,
    testScenario: 'early_exit',
  });
  await new Promise((r) => setTimeout(r, 200));
  const memRun = await getRunState(projectId);
  assert.equal(memRun.use_prior_memory, true);
  assert.ok(memRun.prior_memory_snapshot && memRun.prior_memory_snapshot.length > 0);

  // Reset with clearMemory: true wipes memory too
  await resetCollaboration(projectId, { clearMemory: true });
  assert.equal(await getProjectMemory(projectId), null);

  // Backup merge filters orphaned project_memory_ entries
  const merged = mergeSettingsForImportPure(
    [],
    [
      { key: projectMemorySettingKey(projectId), value: '{}', updated_at: 1 },
      { key: projectMemorySettingKey('orphan-proj'), value: '{}', updated_at: 1 },
    ],
    true,
    new Set([projectId]),
    true
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].key, projectMemorySettingKey(projectId));

  // Manual refresh returns saved brief; deleteProject cascades project_memory_
  await saveProjectMemory(projectId, 'User memory note', 'user');
  assert.ok(await db.settings.get(projectMemorySettingKey(projectId)));
  await deleteProject(projectId);
  assert.equal(await db.settings.get(projectMemorySettingKey(projectId)), undefined);
});

test('refreshProjectMemoryFromRun uses Orchestrator model in live mode and falls back on error', async () => {
  const projectId = `proj-mem-live-${crypto.randomUUID()}`;
  await seedProjectWithTeam(projectId);
  const draft = await createDraftRequirements(projectId, makeReqContent('live'), 'user');
  const req = await approveRequirementsVersion(draft.id, 'user');

  await db.settings.put({
    key: `collab_run_${projectId}`,
    value: JSON.stringify({
      project_id: projectId,
      status: 'ended',
      max_rounds: 2,
      current_round: 1,
      end_reason: 'early_exit',
      deadlocked_objection_ids: [],
      approved_requirements_id: req.id,
      approved_requirements_version: req.version,
      test_mode: false,
      ended_at: Date.now(),
    }),
    updated_at: Date.now(),
  });
  await db.rounds.put({
    id: `${projectId}:r1`,
    project_id: projectId,
    number: 1,
    summary: 'Team converged on the local-first design.',
    outcome: 'early_exit',
    status: 'complete',
    step: 'complete',
    end_reason: 'early_exit',
    max_rounds: 2,
    skipped_agents: [],
    next_agent_position: 1,
    agent_outputs: [],
    started_at: 1,
    completed_at: 2,
  });

  const okRec = await refreshProjectMemoryFromRun(projectId, {
    testMode: false,
    invokeModel: async () => ({
      text: '1. Accepted approach & core decisions:\n- Converged on local-first design for fast offline review.',
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      error: null,
      modelId: 'mock-model',
      modelDisplayName: 'Mock Test Model',
      latencyMs: 5,
    }),
  });
  assert.equal(okRec?.generated_by, 'orchestrator');
  assert.match(okRec?.brief ?? '', /local-first design/);

  const fallbackRec = await refreshProjectMemoryFromRun(projectId, {
    testMode: false,
    invokeModel: async () => {
      throw new Error('simulated failure');
    },
  });
  assert.equal(fallbackRec?.generated_by, 'fallback');
  assert.match(fallbackRec?.brief ?? '', /Accepted approach & core decisions/);
});

test('same-run refresh preserves requirements version diff and runClaimsAudit updates auto memory without overwriting user edits', async () => {
  const projectId = `proj-mem-diff-claims-${crypto.randomUUID()}`;
  await seedProjectWithTeam(projectId);
  const d1 = await createDraftRequirements(projectId, makeReqContent('v1', ['FR-1']), 'user');
  const v1 = await approveRequirementsVersion(d1.id, 'user');
  const d2 = await createDraftRequirements(
    projectId,
    makeReqContent('v2', ['FR-1', 'FR-2 added scope']),
    'user'
  );
  const v2 = await approveRequirementsVersion(d2.id, 'user');

  // Seed memory from Run 1 on v1
  await saveProjectMemory(projectId, 'Prior run on v1.', 'fallback', {
    source_run_ended_at: 1000,
    source_end_reason: 'early_exit',
    source_requirements_id: v1.id,
    source_requirements_version: 1,
    source_rounds: 1,
  });

  // Ended Run 2 on v2
  const run2EndedAt = 2000;
  await db.settings.put({
    key: `collab_run_${projectId}`,
    value: JSON.stringify({
      project_id: projectId,
      status: 'ended',
      max_rounds: 2,
      current_round: 1,
      end_reason: 'early_exit',
      deadlocked_objection_ids: [],
      approved_requirements_id: v2.id,
      approved_requirements_version: 2,
      test_mode: true,
      ended_at: run2EndedAt,
    }),
    updated_at: run2EndedAt,
  });
  await db.rounds.put({
    id: `${projectId}:r1`,
    project_id: projectId,
    number: 1,
    summary: 'Reviewed v2 scope.',
    outcome: 'early_exit',
    status: 'complete',
    step: 'complete',
    end_reason: 'early_exit',
    max_rounds: 2,
    skipped_agents: [],
    next_agent_position: 1,
    agent_outputs: [],
    started_at: 1500,
    completed_at: 2000,
  });

  // First refresh (simulating finalizeRun) computes diff v1 -> v2
  const firstRefresh = await refreshProjectMemoryFromRun(projectId, {
    testMode: true,
    useModel: false,
  });
  assert.match(firstRefresh?.brief ?? '', /Switched requirements from v1 to v2/);
  assert.equal(firstRefresh?.prev_source_requirements_id, v1.id);

  // Add a final output with a suspicious claim and run Claims Audit in test mode
  const fo1: FinalOutputRecord = {
    id: `fo-${projectId}-v1`,
    project_id: projectId,
    version: 1,
    mode: 'document',
    architecture: 'System guarantees 99.9999% uptime and reduces cost by 47.3% immediately.',
    unresolved_tradeoffs: '',
    development_prompt: 'System guarantees 99.9999% uptime and reduces cost by 47.3% immediately.',
    created_at: 2100,
    edited_at: null,
    source: {
      mode: 'document',
      end_reason: 'early_exit',
      rounds: 1,
      ledger_counts: {
        by_type: { objection: 0, proposal: 0, decision: 0, open_issue: 0 },
        by_status: {},
        total: 0,
      },
      models_used: {},
      unresolved_ids: [],
    },
    status: 'complete',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'complete',
    },
  };
  await db.final_outputs.put(fo1);
  const auditRes = await runClaimsAudit(projectId, fo1.id);
  assert.ok(auditRes.items.length > 0, 'Expected test-mode Claims Audit to flag numeric claims');

  // Auto-refresh after Claims Audit must BOTH include flagged claim(s) AND preserve v1 -> v2 diff
  const afterAudit = await getProjectMemory(projectId);
  assert.ok(afterAudit);
  assert.match(afterAudit.brief, /Switched requirements from v1 to v2/);
  assert.match(afterAudit.brief, /47\.3%|99\.9999%|unverifiable|invented precision|overstated/i);

  // If a newer final output has a clean claims_audit (items: []), stale v1 flags must disappear
  const fo2: FinalOutputRecord = {
    ...fo1,
    id: `fo-${projectId}-v2`,
    version: 2,
    architecture: 'Softened clean plan.',
    claims_audit: {
      status: 'complete',
      source: 'model',
      generated_at: Date.now() + 10_000,
      items: [],
      summary: 'No unverified claims flagged.',
      tokens_in: 0,
      tokens_out: 0,
    },
  };
  await db.final_outputs.put(fo2);
  const afterCleanAudit = await refreshProjectMemoryFromRun(projectId, {
    testMode: true,
    useModel: false,
  });
  assert.match(afterCleanAudit?.brief ?? '', /No unverified claims flagged by Claims Audit yet/);
  assert.match(afterCleanAudit?.brief ?? '', /Switched requirements from v1 to v2/);

  // User-edited memory must NOT be overwritten automatically by runClaimsAudit
  await saveProjectMemory(projectId, 'Custom user memory note — keep intact.', 'user');
  await runClaimsAudit(projectId, fo1.id);
  const afterUserMemAudit = await getProjectMemory(projectId);
  assert.equal(afterUserMemAudit?.generated_by, 'user');
  assert.equal(afterUserMemAudit?.brief, 'Custom user memory note — keep intact.');
});
