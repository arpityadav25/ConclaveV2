import Dexie, { type Table } from 'dexie';
import type {
  AgentRecord,
  FinalOutputRecord,
  LedgerItemRecord,
  MessageRecord,
  ModelRecord,
  ModelSwapRecord,
  ProjectFileRecord,
  ProjectRecord,
  ProjectSummaryRecord,
  RequirementRecord,
  RoundRecord,
  SettingRecord,
  TagRecord,
  TeamPresetRecord,
  VaultEntryRecord,
} from './types';

export class AgentCouncilDB extends Dexie {
  projects!: Table<ProjectRecord, string>;
  models!: Table<ModelRecord, string>;
  agents!: Table<AgentRecord, string>;
  tags!: Table<TagRecord, string>;
  settings!: Table<SettingRecord, string>;
  vault_entries!: Table<VaultEntryRecord, string>;
  messages!: Table<MessageRecord, string>;
  requirements!: Table<RequirementRecord, string>;
  project_files!: Table<ProjectFileRecord, string>;
  project_summaries!: Table<ProjectSummaryRecord, string>;
  rounds!: Table<RoundRecord, string>;

  /**
   * Public alias pointing to the v9 `ledger_items_v2` store (primary key `[project_id+id]`).
   * Implemented as a prototype getter so Dexie's per-version table API rebuild never deletes it.
   */
  get ledger_items(): Table<LedgerItemRecord, [string, string]> {
    return this.table<LedgerItemRecord, [string, string]>('ledger_items_v2');
  }
  model_swaps!: Table<ModelSwapRecord, string>;
  final_outputs!: Table<FinalOutputRecord, string>;
  team_presets!: Table<TeamPresetRecord, string>;

  constructor() {
    super('AgentCouncilDB');

    this.version(1).stores({
      projects: 'id, name, updated_at',
      models: 'id, provider_type, status, display_name',
      agents: 'id, project_id, kind, model_id, position',
      tags: 'id, category, name',
      settings: 'key',
      vault_meta: 'id',
      vault_entries: 'id',
    });

    this.version(2).stores({
      projects: 'id, name, updated_at',
      models: 'id, provider_type, status, display_name',
      agents: 'id, project_id, kind, model_id, position',
      tags: 'id, category, name',
      settings: 'key',
      vault_meta: null,
      vault_entries: 'id',
    });

    // Stage 2 migration: preserve all existing tables/records and add
    // orchestrator messages, versioned requirements, local project files,
    // and optional rolling AI summaries.
    this.version(3)
      .stores({
        projects: 'id, name, updated_at',
        models: 'id, provider_type, status, display_name',
        agents: 'id, project_id, kind, model_id, position',
        tags: 'id, category, name',
        settings: 'key',
        vault_entries: 'id',
        messages: 'id, project_id, channel, created_at, [project_id+channel]',
        requirements: 'id, project_id, version, status, [project_id+version]',
        project_files: 'id, project_id, scope, created_at',
        project_summaries: 'project_id',
      })
      .upgrade(async (tx) => {
        const settingsTable = tx.table('settings');
        const existingRetention = await settingsTable.get('chat_retention');
        if (!existingRetention) {
          await settingsTable.put({
            key: 'chat_retention',
            value: 'never',
            updated_at: Date.now(),
          });
        }
      });

    // Stage 3 migration: preserve all Stage 1 & 2 stores/records and add ONLY
    // ledger_items and rounds, plus [project_id+channel+created_at] on messages.
    this.version(4).stores({
      projects: 'id, name, updated_at',
      models: 'id, provider_type, status, display_name',
      agents: 'id, project_id, kind, model_id, position',
      tags: 'id, category, name',
      settings: 'key',
      vault_entries: 'id',
      messages: 'id, project_id, channel, created_at, [project_id+channel], [project_id+channel+created_at]',
      requirements: 'id, project_id, version, status, [project_id+version]',
      project_files: 'id, project_id, scope, created_at',
      project_summaries: 'project_id',
      ledger_items: 'id, project_id, type, status, round, [project_id+type], [project_id+status], [project_id+round]',
      rounds: 'id, project_id, number, [project_id+number]',
    });

    // Stage 4 migration: preserve all Stage 1-3 stores/records unchanged and add ONLY
    // model_swaps indexed by id, project_id, at, [project_id+agent_id], and [project_id+at].
    this.version(5).stores({
      projects: 'id, name, updated_at',
      models: 'id, provider_type, status, display_name',
      agents: 'id, project_id, kind, model_id, position',
      tags: 'id, category, name',
      settings: 'key',
      vault_entries: 'id',
      messages: 'id, project_id, channel, created_at, [project_id+channel], [project_id+channel+created_at]',
      requirements: 'id, project_id, version, status, [project_id+version]',
      project_files: 'id, project_id, scope, created_at',
      project_summaries: 'project_id',
      ledger_items: 'id, project_id, type, status, round, [project_id+type], [project_id+status], [project_id+round]',
      rounds: 'id, project_id, number, [project_id+number]',
      model_swaps: 'id, project_id, at, [project_id+agent_id], [project_id+at]',
    });

    // Stage 5 migration: preserve all Stage 1-4 stores/records unchanged and add ONLY
    // final_outputs and team_presets.
    this.version(6).stores({
      projects: 'id, name, updated_at',
      models: 'id, provider_type, status, display_name',
      agents: 'id, project_id, kind, model_id, position',
      tags: 'id, category, name',
      settings: 'key',
      vault_entries: 'id',
      messages: 'id, project_id, channel, created_at, [project_id+channel], [project_id+channel+created_at]',
      requirements: 'id, project_id, version, status, [project_id+version]',
      project_files: 'id, project_id, scope, created_at',
      project_summaries: 'project_id',
      ledger_items: 'id, project_id, type, status, round, [project_id+type], [project_id+status], [project_id+round]',
      rounds: 'id, project_id, number, [project_id+number]',
      model_swaps: 'id, project_id, at, [project_id+agent_id], [project_id+at]',
      final_outputs: 'id, project_id, [project_id+version]',
      team_presets: 'id, name',
    });

    // Pass C migration: preserve all existing stores/records unchanged and default
    // per-model flags (is_free, disabled, max_output_tokens) on existing models.
    this.version(7)
      .stores({
        projects: 'id, name, updated_at',
        models: 'id, provider_type, status, display_name',
        agents: 'id, project_id, kind, model_id, position',
        tags: 'id, category, name',
        settings: 'key',
        vault_entries: 'id',
        messages: 'id, project_id, channel, created_at, [project_id+channel], [project_id+channel+created_at]',
        requirements: 'id, project_id, version, status, [project_id+version]',
        project_files: 'id, project_id, scope, created_at',
        project_summaries: 'project_id',
        ledger_items: 'id, project_id, type, status, round, [project_id+type], [project_id+status], [project_id+round]',
        rounds: 'id, project_id, number, [project_id+number]',
        model_swaps: 'id, project_id, at, [project_id+agent_id], [project_id+at]',
        final_outputs: 'id, project_id, [project_id+version]',
        team_presets: 'id, name',
      })
      .upgrade(async (tx) => {
        await tx
          .table('models')
          .toCollection()
          .modify((model: Record<string, unknown>) => {
            if (typeof model.is_free !== 'boolean') {
              model.is_free = false;
            }
            if (typeof model.disabled !== 'boolean') {
              model.disabled = false;
            }
            if (model.max_output_tokens === undefined) {
              model.max_output_tokens = null;
            }
          });
      });

    // Deliverable mode migration: preserve all existing stores/records unchanged
    // and default legacy final_outputs records without a mode to 'software_build'.
    // Requirements without final_output stay untouched and render as "Not set".
    this.version(8)
      .stores({
        projects: 'id, name, updated_at',
        models: 'id, provider_type, status, display_name',
        agents: 'id, project_id, kind, model_id, position',
        tags: 'id, category, name',
        settings: 'key',
        vault_entries: 'id',
        messages: 'id, project_id, channel, created_at, [project_id+channel], [project_id+channel+created_at]',
        requirements: 'id, project_id, version, status, [project_id+version]',
        project_files: 'id, project_id, scope, created_at',
        project_summaries: 'project_id',
        ledger_items: 'id, project_id, type, status, round, [project_id+type], [project_id+status], [project_id+round]',
        rounds: 'id, project_id, number, [project_id+number]',
        model_swaps: 'id, project_id, at, [project_id+agent_id], [project_id+at]',
        final_outputs: 'id, project_id, [project_id+version]',
        team_presets: 'id, name',
      })
      .upgrade(async (tx) => {
        await tx
          .table('final_outputs')
          .toCollection()
          .modify((rec: Record<string, unknown>) => {
            if (rec.mode !== 'software_build' && rec.mode !== 'document') {
              rec.mode = 'software_build';
            }
          });
      });

    // Compound-key migration for ledger_items: IndexedDB/Dexie cannot alter a primary key
    // in place, so create `ledger_items_v2` with primary key `[project_id+id]` and the same
    // secondary indexes, copy all valid rows from the legacy `ledger_items` store inside
    // upgrade() (Dexie keeps deleted stores readable until after upgrade() completes), then
    // drop the old `ledger_items` store automatically by setting it to null.
    this.version(9)
      .stores({
        projects: 'id, name, updated_at',
        models: 'id, provider_type, status, display_name',
        agents: 'id, project_id, kind, model_id, position',
        tags: 'id, category, name',
        settings: 'key',
        vault_entries: 'id',
        messages: 'id, project_id, channel, created_at, [project_id+channel], [project_id+channel+created_at]',
        requirements: 'id, project_id, version, status, [project_id+version]',
        project_files: 'id, project_id, scope, created_at',
        project_summaries: 'project_id',
        ledger_items: null,
        ledger_items_v2: '[project_id+id], project_id, type, status, round, [project_id+type], [project_id+status], [project_id+round]',
        rounds: 'id, project_id, number, [project_id+number]',
        model_swaps: 'id, project_id, at, [project_id+agent_id], [project_id+at]',
        final_outputs: 'id, project_id, [project_id+version]',
        team_presets: 'id, name',
      })
      .upgrade(async (tx) => {
        const oldTable = tx.table('ledger_items');
        const newTable = tx.table('ledger_items_v2');
        const rows = (await oldTable.toArray()) as LedgerItemRecord[];
        const validRows = rows.filter(
          (row) =>
            row &&
            typeof row.project_id === 'string' &&
            row.project_id.trim().length > 0 &&
            typeof row.id === 'string' &&
            row.id.trim().length > 0
        );
        if (validRows.length > 0) {
          await newTable.bulkPut(validRows);
        }
      });
  }
}

export const db = new AgentCouncilDB();

export const SETTING_KEYS = {
  ORCHESTRATOR_PROMPT: 'orchestrator_prompt',
  AGENT_RULES: 'agent_rules',
  LAST_EXPORT_AT: 'last_export_at',
  ACTIVE_PROJECT_ID: 'active_project_id',
  THEME: 'theme',
  APPEARANCE: 'appearance',
  CHAT_RETENTION: 'chat_retention',
  COLLAB_TEST_MODE: 'collab_test_mode',
  RESEARCH_PROVIDER: 'research_provider',
} as const;

export const PROJECT_SCOPED_SETTING_PREFIXES = {
  COLLAB_RUN: 'collab_run_',
  TAG_SUGGESTIONS: 'tag_suggestions_',
  REQ_DRAFT_PERMISSION: 'req_draft_permission_',
  PROJECT_MEMORY: 'project_memory_',
} as const;

export const PROJECT_SCOPED_SETTING_PREFIX_LIST = [
  PROJECT_SCOPED_SETTING_PREFIXES.COLLAB_RUN,
  PROJECT_SCOPED_SETTING_PREFIXES.TAG_SUGGESTIONS,
  PROJECT_SCOPED_SETTING_PREFIXES.REQ_DRAFT_PERMISSION,
  PROJECT_SCOPED_SETTING_PREFIXES.PROJECT_MEMORY,
] as const;

export function collabRunSettingKey(projectId: string): string {
  return `${PROJECT_SCOPED_SETTING_PREFIXES.COLLAB_RUN}${projectId}`;
}

export function tagSuggestionsSettingKey(projectId: string): string {
  return `${PROJECT_SCOPED_SETTING_PREFIXES.TAG_SUGGESTIONS}${projectId}`;
}

export function reqDraftPermissionSettingKey(projectId: string): string {
  return `${PROJECT_SCOPED_SETTING_PREFIXES.REQ_DRAFT_PERMISSION}${projectId}`;
}

export function projectMemorySettingKey(projectId: string): string {
  return `${PROJECT_SCOPED_SETTING_PREFIXES.PROJECT_MEMORY}${projectId}`;
}

export function interviewGateFiredKey(projectId: string): string {
  return `interview_gate_fired_${projectId}`;
}

export function projectScopedSettingKeysForProject(projectId: string): string[] {
  return [
    collabRunSettingKey(projectId),
    tagSuggestionsSettingKey(projectId),
    reqDraftPermissionSettingKey(projectId),
    projectMemorySettingKey(projectId),
  ];
}

export function extractProjectIdFromScopedSettingKey(key: string): string | null {
  for (const prefix of PROJECT_SCOPED_SETTING_PREFIX_LIST) {
    if (key.startsWith(prefix)) return key.slice(prefix.length) || null;
  }
  return null;
}

export async function getSetting(key: string): Promise<string | null> {
  const rec = await db.settings.get(key);
  return rec ? rec.value : null;
}

export async function setSetting(key: string, value: string): Promise<void> {
  await db.settings.put({ key, value, updated_at: Date.now() });
}
