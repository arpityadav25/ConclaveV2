import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { collabRunSettingKey, db, SETTING_KEYS } from '@/db';
import type {
  AgentRecord,
  ModelRecord,
  ProjectRecord,
  RequirementsContent,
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

const {
  activateRequirementsVersion,
  approveRequirementsVersion,
  createDraftRequirements,
  listRequirementsVersions,
  resolveRunRequirements,
} = await import('@/orchestrator/requirements');
const {
  evaluateRunPrerequisites,
  getRunState,
  previewNextTurn,
  startCollaborationRun,
} = await import('@/engine/runner');
const { saveProjectMemory } = await import('@/engine/projectMemory');

function makeContent(label: string): RequirementsContent {
  return {
    project_overview: {
      project_name: `Requirements Selection ${label}`,
      objective: `Validate version selection behavior for ${label}.`,
      problem: 'Earlier approved versions could not be selected directly.',
      intended_outcome: 'Users can reactivate or lock any saved version onto a review run.',
    },
    final_output: {
      deliverable: `Written plan ${label}`,
      structure: 'Overview, tradeoffs, and rollout plan',
      format: 'Markdown (.md)',
      confirmed: true,
    },
    functional_requirements: [`Requirement specific to ${label}`],
    non_functional_requirements: [{ category: 'Reliability', items: ['Preserve history.'] }],
    constraints: ['Keep user-only approval rule intact.'],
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
    created_at: Date.now(),
    updated_at: Date.now(),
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
    created_at: Date.now(),
    updated_at: Date.now(),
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
}

test('activateRequirementsVersion rejects non-user actor and preserves history when reactivating', async () => {
  const projectId = `proj-reactivate-${crypto.randomUUID()}`;
  await seedProjectWithTeam(projectId);

  const d1 = await createDraftRequirements(projectId, makeContent('v1'), 'user');
  const v1 = await approveRequirementsVersion(d1.id, 'user');
  const originalV1ApprovedAt = v1.approved_at;

  const d2 = await createDraftRequirements(projectId, makeContent('v2'), 'user');
  const v2 = await approveRequirementsVersion(d2.id, 'user');

  // Guard: non-user actor must fail
  await assert.rejects(
    () => activateRequirementsVersion(v1.id, 'orchestrator' as 'user'),
    /Only the user/i
  );

  // Reactivate v1
  const reactivated = await activateRequirementsVersion(v1.id, 'user');
  assert.equal(reactivated.id, v1.id);
  assert.equal(reactivated.status, 'approved');
  assert.equal(reactivated.approved_at, originalV1ApprovedAt);

  // Verify v2 became superseded and history stayed intact
  const versions = await listRequirementsVersions(projectId);
  assert.equal(versions.length, 2);
  assert.equal(versions.find((v) => v.id === v2.id)?.status, 'superseded');
  assert.equal(
    versions.find((v) => v.id === v2.id)?.content.functional_requirements[0],
    'Requirement specific to v2'
  );
  assert.equal(versions.find((v) => v.id === v1.id)?.status, 'approved');

  // Calling activate on already-approved version is a safe no-op
  const noop = await activateRequirementsVersion(v1.id, 'user');
  assert.equal(noop.id, v1.id);
  assert.equal(noop.status, 'approved');
});

test('activateRequirementsVersion throws while a review run is running or paused', async () => {
  const projectId = `proj-lock-${crypto.randomUUID()}`;
  await seedProjectWithTeam(projectId);

  const d1 = await createDraftRequirements(projectId, makeContent('v1'), 'user');
  const v1 = await approveRequirementsVersion(d1.id, 'user');
  const d2 = await createDraftRequirements(projectId, makeContent('v2'), 'user');
  await approveRequirementsVersion(d2.id, 'user');

  await db.settings.put({
    key: collabRunSettingKey(projectId),
    value: JSON.stringify({ status: 'paused', approved_requirements_id: d2.id }),
    updated_at: Date.now(),
  });

  await assert.rejects(
    () => activateRequirementsVersion(v1.id, 'user'),
    /Requirements are locked/i
  );
});

test('resolveRunRequirements honors locked run snapshot even after active version changes', async () => {
  const projectId = `proj-snapshot-${crypto.randomUUID()}`;
  await seedProjectWithTeam(projectId);

  const d1 = await createDraftRequirements(projectId, makeContent('v1'), 'user');
  const v1 = await approveRequirementsVersion(d1.id, 'user');
  const d2 = await createDraftRequirements(projectId, makeContent('v2'), 'user');
  const v2 = await approveRequirementsVersion(d2.id, 'user');

  // Run locked onto v1 while v2 is active
  const locked = await resolveRunRequirements(projectId, { approved_requirements_id: v1.id });
  assert.equal(locked?.id, v1.id);
  assert.equal(locked?.version, 1);

  // Fallback to latest approved when missing
  const fallback = await resolveRunRequirements(projectId, { approved_requirements_id: null });
  assert.equal(fallback?.id, v2.id);
});

test('evaluateRunPrerequisites reports selected superseded and draft versions accurately', async () => {
  const projectId = `proj-prereq-${crypto.randomUUID()}`;
  await seedProjectWithTeam(projectId);

  const d1 = await createDraftRequirements(projectId, makeContent('v1'), 'user');
  const v1 = await approveRequirementsVersion(d1.id, 'user');
  const d2 = await createDraftRequirements(projectId, makeContent('v2'), 'user');
  await approveRequirementsVersion(d2.id, 'user');
  const d3 = await createDraftRequirements(projectId, makeContent('v3-draft'), 'user');

  const supersededPrereq = await evaluateRunPrerequisites(projectId, true, v1.id);
  assert.equal(supersededPrereq.canStart, true);
  assert.equal(supersededPrereq.approvedReq?.id, v1.id);
  const supCheck = supersededPrereq.checks.find((c) => c.id === 'approved_req');
  assert.match(supCheck?.detail ?? '', /reactivate on start/i);

  const draftPrereq = await evaluateRunPrerequisites(projectId, true, d3.id);
  assert.equal(draftPrereq.canStart, true);
  assert.equal(draftPrereq.approvedReq?.id, d3.id);
  const draftCheck = draftPrereq.checks.find((c) => c.id === 'approved_req');
  assert.match(draftCheck?.detail ?? '', /approval required to start/i);
});

test('startCollaborationRun guards draft approval and locks chosen superseded version even when discarding a paused run', async () => {
  const projectId = `proj-start-${crypto.randomUUID()}`;
  await seedProjectWithTeam(projectId);

  const d1 = await createDraftRequirements(projectId, makeContent('v1'), 'user');
  const v1 = await approveRequirementsVersion(d1.id, 'user');
  const d2 = await createDraftRequirements(projectId, makeContent('v2'), 'user');
  const v2 = await approveRequirementsVersion(d2.id, 'user');
  const d3 = await createDraftRequirements(projectId, makeContent('v3-draft'), 'user');

  // Draft without explicit approveDraftOnStart must throw
  await assert.rejects(
    () =>
      startCollaborationRun(projectId, {
        depth: 'quick',
        minRounds: 1,
        maxRounds: 1,
        requirementsId: d3.id,
        approveDraftOnStart: false,
      }),
    /is a draft\. Please approve it explicitly/i
  );

  // Confirm draft approval on start succeeds and locks v3
  await startCollaborationRun(projectId, {
    depth: 'quick',
    minRounds: 1,
    maxRounds: 1,
    testScenario: 'early_exit',
    requirementsId: d3.id,
    approveDraftOnStart: true,
  });
  // Wait briefly for the mock run loop to finish
  await new Promise((r) => setTimeout(r, 150));
  const afterDraftStart = await getRunState(projectId);
  assert.equal(afterDraftStart.approved_requirements_id, d3.id);
  assert.equal(afterDraftStart.approved_requirements_version, 3);

  const v3After = (await listRequirementsVersions(projectId)).find((v) => v.id === d3.id);
  assert.equal(v3After?.status, 'approved');

  // Simulate a paused run locked on v2, then discard & restart selecting superseded v1
  await db.settings.put({
    key: collabRunSettingKey(projectId),
    value: JSON.stringify({
      ...afterDraftStart,
      status: 'paused',
      approved_requirements_id: v2.id,
      approved_requirements_version: v2.version,
    }),
    updated_at: Date.now(),
  });

  await startCollaborationRun(projectId, {
    depth: 'quick',
    minRounds: 1,
    maxRounds: 1,
    testScenario: 'early_exit',
    discardExisting: true,
    requirementsId: v1.id,
  });
  await new Promise((r) => setTimeout(r, 150));

  const afterReactivateStart = await getRunState(projectId);
  assert.equal(afterReactivateStart.approved_requirements_id, v1.id);
  assert.equal(afterReactivateStart.approved_requirements_version, 1);

  const versionsAfter = await listRequirementsVersions(projectId);
  assert.equal(versionsAfter.find((v) => v.id === v1.id)?.status, 'approved');
  assert.equal(versionsAfter.find((v) => v.id === d3.id)?.status, 'superseded');
});

test('previewNextTurn honors selected requirements version, idle prior memory toggle, and paused locked version', async () => {
  const projectId = `proj-preview-req-${crypto.randomUUID()}`;
  await seedProjectWithTeam(projectId);

  const d1 = await createDraftRequirements(projectId, makeContent('v1-old'), 'user');
  const v1 = await approveRequirementsVersion(d1.id, 'user');
  const d2 = await createDraftRequirements(projectId, makeContent('v2-active'), 'user');
  const v2 = await approveRequirementsVersion(d2.id, 'user');
  await saveProjectMemory(projectId, 'Prior decision: prefer local-first storage.', 'fallback');

  // Idle preview picking earlier superseded v1 + prior memory on
  const previewV1WithMem = await previewNextTurn(projectId, {
    requirementsId: v1.id,
    usePriorMemory: true,
  });
  assert.equal(previewV1WithMem.ok, true);
  assert.match(previewV1WithMem.userPrompt ?? '', /Requirement specific to v1-old/);
  assert.doesNotMatch(previewV1WithMem.userPrompt ?? '', /Requirement specific to v2-active/);
  assert.match(previewV1WithMem.userPrompt ?? '', /Prior Run Memory \(non-binding context\)/);
  assert.match(previewV1WithMem.userPrompt ?? '', /prefer local-first storage/);

  // Idle preview with prior memory toggled off omits the block
  const previewNoMem = await previewNextTurn(projectId, {
    requirementsId: v1.id,
    usePriorMemory: false,
  });
  assert.equal(previewNoMem.ok, true);
  assert.doesNotMatch(previewNoMem.userPrompt ?? '', /Prior Run Memory \(non-binding context\)/);

  // Paused run locked onto v1 ignores different active/options requirementsId
  await db.settings.put({
    key: collabRunSettingKey(projectId),
    value: JSON.stringify({
      project_id: projectId,
      status: 'paused',
      max_rounds: 3,
      current_round: 1,
      approved_requirements_id: v1.id,
      approved_requirements_version: 1,
      use_prior_memory: false,
      prior_memory_snapshot: null,
    }),
    updated_at: Date.now(),
  });
  const previewPaused = await previewNextTurn(projectId, {
    requirementsId: v2.id,
    usePriorMemory: true,
  });
  assert.equal(previewPaused.ok, true);
  assert.match(previewPaused.userPrompt ?? '', /Requirement specific to v1-old/);
  assert.doesNotMatch(previewPaused.userPrompt ?? '', /Prior Run Memory \(non-binding context\)/);
});
