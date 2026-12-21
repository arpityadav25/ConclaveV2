import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import Dexie from 'dexie';
import {
  AgentCouncilDB,
  db,
  PROJECT_SCOPED_SETTING_PREFIXES,
  projectScopedSettingKeysForProject,
  SETTING_KEYS,
} from './index';
import {
  exportBackup,
  extractProjectIdFromSettingKey,
  importBackup,
  inspectBackupSections,
  mergeSettingsForImportPure,
  validateBackupJson,
} from './backup';
import type {
  BackupPayload,
  FinalOutputRecord,
  MessageRecord,
  ModelRecord,
  ModelSwapRecord,
  ProjectRecord,
  RoundRecord,
} from './types';

function makeProject(id: string, name: string): ProjectRecord {
  const now = 1_700_000_000_000;
  return {
    id,
    name,
    created_at: now,
    updated_at: now,
  };
}

function makeModel(id: string): ModelRecord {
  const now = 1_700_000_000_000;
  return {
    id,
    display_name: `Model ${id}`,
    provider_type: 'openai_compatible',
    base_url: 'https://api.openai.com/v1',
    model_id: 'gpt-4o-mini',
    has_key: true,
    key_last4: '1234',
    context_window: 128_000,
    max_output_tokens: null,
    is_free: false,
    disabled: false,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: now,
    updated_at: now,
  };
}

function makeFinalOutput(
  id: string,
  projectId: string,
  version: number,
  mode?: FinalOutputRecord['mode']
): FinalOutputRecord {
  const now = 1_700_000_000_000;
  return {
    id,
    project_id: projectId,
    version,
    status: 'complete',
    ...(mode ? { mode } : {}),
    architecture: 'Plan content',
    unresolved_tradeoffs: 'Trade-off content',
    development_prompt: 'Prompt content',
    created_at: now,
    edited_at: null,
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'complete',
    },
    source: {
      end_reason: 'early_exit',
      rounds: 2,
      ledger_counts: {
        by_type: { decision: 0, objection: 0, open_issue: 0, proposal: 0 },
        by_status: {},
        total: 0,
      },
      models_used: { architecture: 'gpt-4o-mini' },
      unresolved_ids: [],
    },
  };
}

function makeMessage(id: string, projectId: string, content: string): MessageRecord {
  return {
    id,
    project_id: projectId,
    channel: 'orchestrator',
    author: 'user',
    content,
    round: null,
    model_used: null,
    tokens_in: 0,
    tokens_out: 0,
    created_at: 10,
    attachment_ids: [],
  };
}

function makeRound(id: string, projectId: string, summary: string): RoundRecord {
  return {
    id,
    project_id: projectId,
    number: 1,
    summary,
    outcome: 'early_exit',
    status: 'complete',
    step: 'complete',
    end_reason: 'early_exit',
    max_rounds: 3,
    skipped_agents: [],
    next_agent_position: 0,
    agent_outputs: [],
    started_at: 10,
    completed_at: 20,
  };
}

function makeSwap(id: string, projectId: string, detail: string): ModelSwapRecord {
  return {
    id,
    project_id: projectId,
    agent_id: 'orch-1',
    agent_name: 'Orchestrator',
    from_model_id: 'm-1',
    from_model_name: 'Model 1',
    to_model_id: 'm-2',
    to_model_name: 'Model 2',
    reason: 'quota_exhausted',
    detail,
    round: 1,
    step: 'final_output',
    at: 10,
  };
}

test('Dexie migration chain upgrades v1 database with sample data cleanly through v8', async () => {
  db.close();
  await Dexie.delete('AgentCouncilDB');

  // Create a genuine v1 database containing the original v1 stores including vault_meta.
  const v1 = new Dexie('AgentCouncilDB');
  v1.version(1).stores({
    projects: 'id, name, updated_at',
    models: 'id, provider_type, status, display_name',
    agents: 'id, project_id, kind, model_id, position',
    tags: 'id, category, name',
    settings: 'key',
    vault_meta: 'id',
    vault_entries: 'id',
  });
  await v1.open();

  await v1.table('projects').put(makeProject('p-v1', 'Legacy v1 Project'));
  await v1.table('models').put({
    id: 'm-v1',
    display_name: 'Legacy Model',
    provider_type: 'openai_compatible',
    base_url: 'https://api.openai.com/v1',
    model_id: 'gpt-4o',
    has_key: false,
    key_last4: '',
    context_window: 128_000,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 1000,
    updated_at: 1000,
  });
  await v1.table('agents').put({
    id: 'a-v1',
    project_id: 'p-v1',
    kind: 'orchestrator',
    name: 'Orchestrator',
    primary_tag: null,
    secondary_tags: [],
    model_id: 'm-v1',
    position: 0,
    created_at: 1000,
    updated_at: 1000,
  });
  await v1.table('tags').put({
    id: 't-v1',
    name: 'Reviewer',
    category: 'Cross-cutting',
    mission: 'Check assumptions',
    focus_areas: ['risk'],
    challenges: ['blind spots'],
    out_of_scope: ['implementation'],
    output_format: 'bullets',
    is_seeded: true,
    updated_at: 1000,
  });
  await v1.table('settings').put({
    key: 'theme',
    value: 'light',
    updated_at: 1000,
  });
  await v1.table('vault_meta').put({ id: 'legacy-lock', salt: 'old' });
  await v1.table('vault_entries').put({ id: 'v-1', value: 'kept-entry', updated_at: 1000 });
  v1.close();

  // Reopen with the full AgentCouncilDB class (upgrades v1 -> v2 -> ... -> v8).
  const upgraded = new AgentCouncilDB();
  await upgraded.open();
  try {
    assert.equal(upgraded.verno, 8);
    assert.equal(
      upgraded.tables.some((t) => t.name === 'vault_meta'),
      false,
      'vault_meta must be dropped by v2 migration'
    );

    const project = await upgraded.projects.get('p-v1');
    assert.equal(project?.name, 'Legacy v1 Project');

    const model = await upgraded.models.get('m-v1');
    assert.equal(model?.display_name, 'Legacy Model');
    assert.equal(model?.is_free, false);
    assert.equal(model?.disabled, false);
    assert.equal(model?.max_output_tokens, null);

    const theme = await upgraded.settings.get('theme');
    assert.equal(theme?.value, 'light');

    const retention = await upgraded.settings.get(SETTING_KEYS.CHAT_RETENTION);
    assert.equal(retention?.value, 'never');

    const vaultEntry = await upgraded.vault_entries.get('v-1');
    assert.equal(vaultEntry?.value, 'kept-entry');

    // Confirm Stage 2-5 tables exist and accept writes.
    await upgraded.final_outputs.put(makeFinalOutput('fo-v8', 'p-v1', 1, 'document'));
    const saved = await upgraded.final_outputs.get('fo-v8');
    assert.equal(saved?.mode, 'document');
  } finally {
    upgraded.close();
  }
});

test('validateBackupJson accepts v1-v5 and rejects unsupported versions', () => {
  for (const version of [1, 2, 3, 4, 5] as const) {
    const raw = JSON.stringify({
      schema: 'agent-council-backup',
      version,
      exported_at: '2026-01-01T00:00:00.000Z',
      includes_vault: false,
      data: {
        projects: [],
        agents: [],
        tags: [],
        settings: [],
      },
    });
    const res = validateBackupJson(raw);
    assert.equal(res.ok, true, `Expected backup version ${version} to validate`);
  }

  for (const badVersion of [0, 6, 99]) {
    const raw = JSON.stringify({
      schema: 'agent-council-backup',
      version: badVersion,
      exported_at: '2026-01-01T00:00:00.000Z',
      includes_vault: false,
      data: { projects: [], agents: [], tags: [], settings: [] },
    });
    const res = validateBackupJson(raw);
    assert.equal(res.ok, false);
  }
});

test('importBackup supports legacy v1-v4 backups, preserves newer data for kept projects, and prunes orphans', async () => {
  await db.open();
  const clearAll = async () => {
    await db.projects.clear();
    await db.agents.clear();
    await db.tags.clear();
    await db.settings.clear();
    await db.models.clear();
    await db.vault_entries.clear();
    await db.messages.clear();
    await db.requirements.clear();
    await db.project_files.clear();
    await db.project_summaries.clear();
    await db.ledger_items.clear();
    await db.rounds.clear();
    await db.model_swaps.clear();
    await db.final_outputs.clear();
    await db.team_presets.clear();
  };

  const seedCurrentDb = async () => {
    await clearAll();
    await db.projects.bulkPut([
      makeProject('p-keep', 'Kept Project'),
      makeProject('p-drop', 'Removed Project'),
    ]);
    await db.models.put(makeModel('m-1'));
    await db.messages.bulkPut([
      makeMessage('msg-keep', 'p-keep', 'keep me'),
      makeMessage('msg-drop', 'p-drop', 'drop me'),
    ]);
    await db.rounds.bulkPut([
      makeRound('r-keep', 'p-keep', 'kept round'),
      makeRound('r-drop', 'p-drop', 'orphan round'),
    ]);
    await db.model_swaps.bulkPut([
      makeSwap('sw-keep', 'p-keep', 'switched'),
      makeSwap('sw-drop', 'p-drop', 'orphan'),
    ]);
    await db.final_outputs.bulkPut([
      makeFinalOutput('fo-keep', 'p-keep', 1, 'document'),
      makeFinalOutput('fo-drop', 'p-drop', 1, 'software_build'),
    ]);
    await db.settings.bulkPut([
      { key: 'collab_run_p-keep', value: '{}', updated_at: 10 },
      { key: 'collab_run_p-drop', value: '{}', updated_at: 10 },
      { key: 'tag_suggestions_p-keep', value: '[]', updated_at: 10 },
      { key: 'tag_suggestions_p-drop', value: '[]', updated_at: 10 },
    ]);
  };

  // v1 backup: omits Stage 2-5
  await seedCurrentDb();
  const v1Payload: BackupPayload = {
    schema: 'agent-council-backup',
    version: 1,
    exported_at: '2026-01-01T00:00:00.000Z',
    includes_vault: false,
    data: {
      projects: [makeProject('p-keep', 'Kept Project')],
      agents: [],
      tags: [],
      settings: [],
    },
  };
  assert.equal(inspectBackupSections(v1Payload).hasStage2, false);
  const v1Res = await importBackup(v1Payload);
  assert.equal(v1Res.restoredStage2, false);
  assert.ok(v1Res.prunedOrphansCount >= 6);
  assert.ok(await db.messages.get('msg-keep'));
  assert.equal(await db.messages.get('msg-drop'), undefined);
  assert.ok(await db.rounds.get('r-keep'));
  assert.equal(await db.rounds.get('r-drop'), undefined);
  assert.ok(await db.model_swaps.get('sw-keep'));
  assert.equal(await db.model_swaps.get('sw-drop'), undefined);
  assert.ok(await db.final_outputs.get('fo-keep'));
  assert.equal(await db.final_outputs.get('fo-drop'), undefined);
  assert.ok(await db.settings.get('collab_run_p-keep'));
  assert.equal(await db.settings.get('collab_run_p-drop'), undefined);
  assert.equal((await db.settings.get('chat_retention'))?.value, 'never');

  // v2 backup: restores Stage 2, preserves Stage 3-5
  await seedCurrentDb();
  const v2Res = await importBackup({
    schema: 'agent-council-backup',
    version: 2,
    exported_at: '2026-01-01T00:00:00.000Z',
    includes_vault: false,
    data: {
      projects: [makeProject('p-keep', 'Kept Project')],
      agents: [],
      tags: [],
      settings: [],
      messages: [makeMessage('msg-from-v2', 'p-keep', 'from v2')],
    },
  });
  assert.equal(v2Res.restoredStage2, true);
  assert.equal(v2Res.restoredStage3, false);
  assert.ok(await db.messages.get('msg-from-v2'));
  assert.equal(await db.messages.get('msg-keep'), undefined);
  assert.ok(await db.rounds.get('r-keep'));
  assert.equal(await db.rounds.get('r-drop'), undefined);

  // v3 backup: restores Stage 2-3, preserves Stage 4-5
  await seedCurrentDb();
  const v3Res = await importBackup({
    schema: 'agent-council-backup',
    version: 3,
    exported_at: '2026-01-01T00:00:00.000Z',
    includes_vault: false,
    data: {
      projects: [makeProject('p-keep', 'Kept Project')],
      agents: [],
      tags: [],
      settings: [],
      messages: [],
      rounds: [],
      ledger_items: [],
    },
  });
  assert.equal(v3Res.restoredStage3, true);
  assert.equal(v3Res.restoredStage4, false);
  assert.ok(await db.model_swaps.get('sw-keep'));
  assert.equal(await db.model_swaps.get('sw-drop'), undefined);

  // v4 backup: restores Stage 2-4, preserves Stage 5
  await seedCurrentDb();
  const v4Res = await importBackup({
    schema: 'agent-council-backup',
    version: 4,
    exported_at: '2026-01-01T00:00:00.000Z',
    includes_vault: false,
    data: {
      projects: [makeProject('p-keep', 'Kept Project')],
      agents: [],
      tags: [],
      settings: [],
      messages: [],
      rounds: [],
      ledger_items: [],
      model_swaps: [],
    },
  });
  assert.equal(v4Res.restoredStage4, true);
  assert.equal(v4Res.restoredStage5, false);
  assert.ok(await db.final_outputs.get('fo-keep'));
  assert.equal(await db.final_outputs.get('fo-drop'), undefined);

  // v5 export + validate + re-import round trip
  await seedCurrentDb();
  const exported = await exportBackup(false);
  assert.equal(exported.payload.version, 5);
  const validated = validateBackupJson(exported.json);
  assert.equal(validated.ok, true);
  if (validated.ok) {
    await clearAll();
    const roundTrip = await importBackup(validated.payload);
    assert.equal(roundTrip.restoredStage5, true);
    assert.equal(roundTrip.restoredKeys, false);
    assert.equal((await db.final_outputs.get('fo-keep'))?.mode, 'document');
    assert.equal((await db.models.get('m-1'))?.has_key, false);
  }
});

test('centralized project-scoped setting prefixes cover collab_run_, tag_suggestions_, and req_draft_permission_', () => {
  const keys = projectScopedSettingKeysForProject('proj-1');
  assert.deepEqual(keys, [
    `${PROJECT_SCOPED_SETTING_PREFIXES.COLLAB_RUN}proj-1`,
    `${PROJECT_SCOPED_SETTING_PREFIXES.TAG_SUGGESTIONS}proj-1`,
    `${PROJECT_SCOPED_SETTING_PREFIXES.REQ_DRAFT_PERMISSION}proj-1`,
  ]);
  for (const k of keys) {
    assert.equal(extractProjectIdFromSettingKey(k), 'proj-1');
  }
  assert.equal(extractProjectIdFromSettingKey('collab_run_'), null);
  assert.equal(extractProjectIdFromSettingKey('theme'), null);

  // Older backup without Stage 3 or tag suggestions preserves valid existing keys and prunes orphans for all 3 prefixes
  const merged = mergeSettingsForImportPure(
    [
      { key: 'collab_run_keep', value: '{}', updated_at: 1 },
      { key: 'collab_run_drop', value: '{}', updated_at: 1 },
      { key: 'tag_suggestions_keep', value: '[]', updated_at: 1 },
      { key: 'tag_suggestions_drop', value: '[]', updated_at: 1 },
    ],
    [
      { key: 'req_draft_permission_keep', value: 'allowed', updated_at: 1 },
      { key: 'req_draft_permission_drop', value: 'off', updated_at: 1 },
    ],
    false,
    new Set(['keep']),
    false
  );
  assert.deepEqual(
    merged.map((s) => s.key).sort(),
    ['collab_run_keep', 'req_draft_permission_keep', 'tag_suggestions_keep']
  );
});

test('backup export and import round-trip RoundRecord.coverage_note and normalize missing values to null', async () => {
  await db.open();
  await db.projects.clear();
  await db.rounds.clear();
  await db.projects.put(makeProject('p-keep', 'Kept Project'));
  await db.rounds.put({
    id: 'r-cov-present',
    project_id: 'p-keep',
    number: 2,
    summary: 'Coverage test round',
    outcome: null,
    status: 'complete',
    step: 'complete',
    end_reason: null,
    max_rounds: 5,
    skipped_agents: [],
    next_agent_position: 2,
    agent_outputs: [],
    coverage_note: 'Coverage check added 1 missed objection(s): O-003.',
    started_at: 1000,
    completed_at: 2000,
  });
  await db.rounds.put({
    id: 'r-cov-missing',
    project_id: 'p-keep',
    number: 3,
    summary: 'Round without coverage note',
    outcome: null,
    status: 'complete',
    step: 'complete',
    end_reason: null,
    max_rounds: 5,
    skipped_agents: [],
    next_agent_position: 2,
    agent_outputs: [],
    started_at: 2000,
    completed_at: 3000,
  });

  const exported = await exportBackup(false);
  const expPresent = exported.payload.data.rounds?.find((r) => r.id === 'r-cov-present');
  assert.equal(expPresent?.coverage_note, 'Coverage check added 1 missed objection(s): O-003.');

  const validated = validateBackupJson(exported.json);
  assert.equal(validated.ok, true);
  if (!validated.ok) return;

  await db.projects.clear();
  await db.rounds.clear();
  await importBackup(validated.payload);

  const impPresent = await db.rounds.get('r-cov-present');
  const impMissing = await db.rounds.get('r-cov-missing');
  assert.equal(impPresent?.coverage_note, 'Coverage check added 1 missed objection(s): O-003.');
  assert.equal(impMissing?.coverage_note, null);
});

