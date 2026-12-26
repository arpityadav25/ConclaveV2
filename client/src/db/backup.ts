import {
  db,
  extractProjectIdFromScopedSettingKey,
  PROJECT_SCOPED_SETTING_PREFIXES,
  SETTING_KEYS,
  setSetting,
} from './index';
import type {
  BackupPayload,
  FinalOutputRecord,
  LedgerItemRecord,
  MessageRecord,
  ModelRecord,
  ModelSwapRecord,
  ProjectFileRecord,
  ProjectSummaryRecord,
  RequirementRecord,
  RoundRecord,
  SerializedProjectFileRecord,
  SettingRecord,
  TeamPresetRecord,
  VaultEntryRecord,
} from './types';
import { loadKeyStore } from '@/vault';

export interface BackupSectionInspection {
  restoreKeys: boolean;
  hasStage2: boolean;
  hasStage3: boolean;
  hasStage4: boolean;
  hasFinalOutputs: boolean;
  hasTeamPresets: boolean;
  hasTagSuggestions: boolean;
  hasStage5: boolean;
  replaced: string[];
  kept: string[];
  pruneOrphans: boolean;
}

export function extractProjectIdFromSettingKey(key: string): string | null {
  return extractProjectIdFromScopedSettingKey(key);
}

export function pruneOrphanedProjectRecords<T extends { project_id: string }>(
  records: T[],
  validProjectIds: Set<string>
): { kept: T[]; prunedIds: string[] } {
  const kept: T[] = [];
  const prunedIds: string[] = [];
  for (const r of records) {
    if (validProjectIds.has(r.project_id)) {
      kept.push(r);
    } else if ('id' in r && typeof (r as { id?: unknown }).id === 'string') {
      prunedIds.push((r as { id: string }).id);
    }
  }
  return { kept, prunedIds };
}

export function inspectBackupSections(payload: BackupPayload): BackupSectionInspection {
  const d = payload.data;
  const restoreKeys = Boolean(payload.includes_vault && d.vault_entries);
  const hasStage2 =
    payload.version >= 2 ||
    d.messages !== undefined ||
    d.requirements !== undefined ||
    d.project_files !== undefined ||
    d.project_summaries !== undefined;
  const hasStage3 =
    payload.version >= 3 ||
    d.ledger_items !== undefined ||
    d.rounds !== undefined;
  const hasStage4 =
    payload.version >= 4 || d.model_swaps !== undefined;
  const hasFinalOutputs = payload.version >= 5 || d.final_outputs !== undefined;
  const hasTeamPresets = payload.version >= 5 || d.team_presets !== undefined;
  const hasTagSuggestions =
    payload.version >= 5 ||
    (Array.isArray(d.settings) &&
      d.settings.some((s) => s.key.startsWith(PROJECT_SCOPED_SETTING_PREFIXES.TAG_SUGGESTIONS)));
  const hasStage5 = hasFinalOutputs || hasTeamPresets;

  const replaced: string[] = ['projects', 'agents', 'tags', 'non-run settings'];
  const kept: string[] = [];

  if (hasStage2) replaced.push('chats, requirements, summaries, files');
  else kept.push('chats, requirements, summaries, files');

  if (hasStage3) replaced.push('ledger items, rounds, collab_run_* state');
  else kept.push('ledger items, rounds, collab_run_* state');

  if (hasStage4) replaced.push('model swaps');
  else kept.push('model swaps');

  if (hasFinalOutputs) replaced.push('final outputs');
  else kept.push('final outputs');

  if (hasTeamPresets) replaced.push('team presets');
  else kept.push('team presets');

  if (hasTagSuggestions) replaced.push('tag suggestions');
  else kept.push('tag suggestions');

  if (restoreKeys) replaced.push('API keys');
  else kept.push('existing local API keys');

  return {
    restoreKeys,
    hasStage2,
    hasStage3,
    hasStage4,
    hasFinalOutputs,
    hasTeamPresets,
    hasTagSuggestions,
    hasStage5,
    replaced,
    kept,
    pruneOrphans: !hasStage2 || !hasStage3 || !hasStage4 || !hasFinalOutputs || !hasTagSuggestions,
  };
}

export function mergeSettingsForImportPure(
  existingSettings: SettingRecord[],
  incomingSettings: SettingRecord[],
  hasStage3: boolean,
  validProjectIds?: Set<string>,
  hasTagSuggestions: boolean = hasStage3
): SettingRecord[] {
  const incomingKeysToKeep = incomingSettings.filter((s) => {
    if (!hasStage3 && s.key.startsWith(PROJECT_SCOPED_SETTING_PREFIXES.COLLAB_RUN)) return false;
    if (!hasTagSuggestions && s.key.startsWith(PROJECT_SCOPED_SETTING_PREFIXES.TAG_SUGGESTIONS)) return false;
    if (
      (s.key.startsWith(PROJECT_SCOPED_SETTING_PREFIXES.REQ_DRAFT_PERMISSION) ||
        s.key.startsWith(PROJECT_SCOPED_SETTING_PREFIXES.PROJECT_MEMORY)) &&
      validProjectIds
    ) {
      const pid = extractProjectIdFromSettingKey(s.key);
      return pid !== null && validProjectIds.has(pid);
    }
    return true;
  });

  const preservedExisting = existingSettings.filter((s) => {
    const isRun = s.key.startsWith(PROJECT_SCOPED_SETTING_PREFIXES.COLLAB_RUN);
    const isSug = s.key.startsWith(PROJECT_SCOPED_SETTING_PREFIXES.TAG_SUGGESTIONS);
    const shouldPreserve = (isRun && !hasStage3) || (isSug && !hasTagSuggestions);
    if (!shouldPreserve) return false;
    if (!validProjectIds) return true;
    const pid = extractProjectIdFromSettingKey(s.key);
    return pid !== null && validProjectIds.has(pid);
  });

  return [...incomingKeysToKeep, ...preservedExisting];
}

export const BACKUP_MAX_SINGLE_FILE_BYTES = 5 * 1024 * 1024; // 5 MB
export const BACKUP_MAX_TOTAL_BINARY_BYTES = 25 * 1024 * 1024; // 25 MB

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export interface BackupExportReport {
  includedFiles: number;
  includedBinaries: number;
  excludedFiles: Array<{ filename: string; reason: string }>;
  messageCount: number;
  requirementCount: number;
  summaryCount: number;
  ledgerCount: number;
  roundCount: number;
  swapCount: number;
  finalOutputCount: number;
  teamPresetCount: number;
}

export async function exportBackup(includeKeys: boolean): Promise<{
  payload: BackupPayload;
  json: string;
  fileName: string;
  report: BackupExportReport;
}> {
  const [
    projects,
    agents,
    tags,
    settings,
    models,
    messages,
    requirements,
    projectFiles,
    projectSummaries,
    ledgerItems,
    rounds,
    modelSwaps,
    finalOutputs,
    teamPresets,
  ] = await Promise.all([
    db.projects.toArray(),
    db.agents.toArray(),
    db.tags.toArray(),
    db.settings.toArray(),
    db.models.toArray(),
    db.messages.toArray(),
    db.requirements.toArray(),
    db.project_files.toArray(),
    db.project_summaries.toArray(),
    db.ledger_items.toArray(),
    db.rounds.toArray(),
    db.model_swaps.toArray(),
    db.final_outputs.toArray(),
    db.team_presets.toArray(),
  ]);

  let vault_entries: VaultEntryRecord[] | undefined;
  if (includeKeys) {
    const rawEntries = await db.vault_entries.toArray();
    vault_entries = rawEntries.filter(
      (e) => typeof e.value === 'string' && e.id !== 'access_token'
    );
  }

  let totalBinaryBytes = 0;
  let includedBinaries = 0;
  const excludedFiles: Array<{ filename: string; reason: string }> = [];

  const serializedFiles: SerializedProjectFileRecord[] = projectFiles.map((file) => {
    const { file_data, ...rest } = file;
    if (!file_data || file_data.byteLength === 0) {
      return {
        ...rest,
        file_data_b64: null,
        binary_excluded_reason: 'No binary payload stored locally.',
      };
    }

    if (file_data.byteLength > BACKUP_MAX_SINGLE_FILE_BYTES) {
      const reason = `Exceeds 5 MB single-file backup binary limit (metadata and extracted text kept).`;
      excludedFiles.push({ filename: file.filename, reason });
      return {
        ...rest,
        file_data_b64: null,
        binary_excluded_reason: reason,
      };
    }

    if (totalBinaryBytes + file_data.byteLength > BACKUP_MAX_TOTAL_BINARY_BYTES) {
      const reason = `Exceeds 25 MB total backup binary limit (metadata and extracted text kept).`;
      excludedFiles.push({ filename: file.filename, reason });
      return {
        ...rest,
        file_data_b64: null,
        binary_excluded_reason: reason,
      };
    }

    totalBinaryBytes += file_data.byteLength;
    includedBinaries += 1;
    return {
      ...rest,
      file_data_b64: arrayBufferToBase64(file_data),
      binary_excluded_reason: null,
    };
  });

  const nowIso = new Date().toISOString();
  const payload: BackupPayload = {
    schema: 'agent-council-backup',
    version: 5,
    exported_at: nowIso,
    includes_vault: includeKeys,
    data: {
      projects,
      agents,
      tags,
      settings,
      models: includeKeys ? models : models.map((m) => ({ ...m, has_key: false, key_last4: '' })),
      ...(includeKeys ? { vault_entries } : {}),
      messages,
      requirements,
      project_files: serializedFiles,
      project_summaries: projectSummaries,
      ledger_items: ledgerItems,
      rounds,
      model_swaps: modelSwaps,
      final_outputs: finalOutputs,
      team_presets: teamPresets,
    },
  };

  await setSetting(SETTING_KEYS.LAST_EXPORT_AT, nowIso);

  const dateStamp = nowIso.slice(0, 10);
  const suffix = includeKeys ? '-with-keys' : '';
  return {
    payload,
    json: JSON.stringify(payload, null, 2),
    fileName: `agent-council-backup-${dateStamp}${suffix}.json`,
    report: {
      includedFiles: serializedFiles.length,
      includedBinaries,
      excludedFiles,
      messageCount: messages.length,
      requirementCount: requirements.length,
      summaryCount: projectSummaries.length,
      ledgerCount: ledgerItems.length,
      roundCount: rounds.length,
      swapCount: modelSwaps.length,
      finalOutputCount: finalOutputs.length,
      teamPresetCount: teamPresets.length,
    },
  };
}

export function validateBackupJson(rawText: string):
  | { ok: true; payload: BackupPayload }
  | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: 'File is not valid JSON.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Backup file must contain a JSON object.' };
  }

  const obj = parsed as Partial<BackupPayload>;
  if (obj.schema !== 'agent-council-backup') {
    return {
      ok: false,
      error: 'Unrecognized backup file format (missing agent-council-backup schema).',
    };
  }
  if (
    obj.version !== 1 &&
    obj.version !== 2 &&
    obj.version !== 3 &&
    obj.version !== 4 &&
    obj.version !== 5
  ) {
    return { ok: false, error: `Unsupported backup version: ${String(obj.version)}.` };
  }
  if (!obj.data || typeof obj.data !== 'object') {
    return { ok: false, error: 'Backup file is missing the "data" section.' };
  }

  const {
    projects,
    agents,
    tags,
    settings,
    models,
    vault_entries,
    messages,
    requirements,
    project_files,
    project_summaries,
    ledger_items,
    rounds,
    model_swaps,
    final_outputs,
    team_presets,
  } = obj.data;

  if (
    !Array.isArray(projects) ||
    !Array.isArray(agents) ||
    !Array.isArray(tags) ||
    !Array.isArray(settings)
  ) {
    return {
      ok: false,
      error: 'Backup data must include arrays for projects, agents, tags, and settings.',
    };
  }
  if (models !== undefined && !Array.isArray(models)) {
    return { ok: false, error: 'Backup models field must be an array.' };
  }
  if (vault_entries !== undefined && !Array.isArray(vault_entries)) {
    return { ok: false, error: 'Backup vault_entries field must be an array.' };
  }
  if (messages !== undefined && !Array.isArray(messages)) {
    return { ok: false, error: 'Backup messages field must be an array.' };
  }
  if (requirements !== undefined && !Array.isArray(requirements)) {
    return { ok: false, error: 'Backup requirements field must be an array.' };
  }
  if (project_files !== undefined && !Array.isArray(project_files)) {
    return { ok: false, error: 'Backup project_files field must be an array.' };
  }
  if (project_summaries !== undefined && !Array.isArray(project_summaries)) {
    return { ok: false, error: 'Backup project_summaries field must be an array.' };
  }
  if (ledger_items !== undefined && !Array.isArray(ledger_items)) {
    return { ok: false, error: 'Backup ledger_items field must be an array.' };
  }
  if (rounds !== undefined && !Array.isArray(rounds)) {
    return { ok: false, error: 'Backup rounds field must be an array.' };
  }
  if (model_swaps !== undefined && !Array.isArray(model_swaps)) {
    return { ok: false, error: 'Backup model_swaps field must be an array.' };
  }
  if (model_swaps !== undefined) {
    const validSteps = new Set([
      'agent_turn',
      'orchestrator_update',
      'orchestrator_chat',
      'final_output',
      'tag_suggestions',
      'manual',
    ]);
    for (let i = 0; i < model_swaps.length; i += 1) {
      const entry = model_swaps[i] as { step?: unknown } | null;
      if (entry && entry.step !== undefined && (typeof entry.step !== 'string' || !validSteps.has(entry.step))) {
        return {
          ok: false,
          error: `Backup model_swaps[${i}] has invalid step value "${String(entry.step)}".`,
        };
      }
    }
  }
  if (final_outputs !== undefined && !Array.isArray(final_outputs)) {
    return { ok: false, error: 'Backup final_outputs field must be an array.' };
  }
  if (team_presets !== undefined && !Array.isArray(team_presets)) {
    return { ok: false, error: 'Backup team_presets field must be an array.' };
  }

  return { ok: true, payload: obj as BackupPayload };
}

export async function importBackup(payload: BackupPayload): Promise<{
  restoredKeys: boolean;
  restoredStage2: boolean;
  restoredStage3: boolean;
  restoredStage4: boolean;
  restoredStage5: boolean;
  restoredFilesWithoutBinary: number;
  prunedOrphansCount: number;
  skippedLedgerWithoutProjectId: number;
}> {
  const inspection = inspectBackupSections(payload);
  const {
    restoreKeys,
    hasStage2,
    hasStage3,
    hasStage4,
    hasFinalOutputs,
    hasTeamPresets,
    hasTagSuggestions,
    hasStage5,
  } = inspection;
  const validProjectIds = new Set(payload.data.projects.map((p) => p.id));

  let restoredFilesWithoutBinary = 0;
  let prunedOrphansCount = 0;
  let skippedLedgerWithoutProjectId = 0;

  const decodedFiles: ProjectFileRecord[] = (payload.data.project_files ?? []).map((file) => {
    const { file_data_b64, binary_excluded_reason: _excluded, ...rest } = file;
    let file_data: ArrayBuffer | null = null;
    if (file_data_b64 && typeof file_data_b64 === 'string') {
      try {
        file_data = base64ToArrayBuffer(file_data_b64);
      } catch {
        file_data = null;
        restoredFilesWithoutBinary += 1;
      }
    } else {
      restoredFilesWithoutBinary += 1;
    }
    return {
      ...rest,
      file_data,
    };
  });

  await db.transaction(
    'rw',
    [
      db.projects,
      db.agents,
      db.tags,
      db.settings,
      db.models,
      db.vault_entries,
      db.messages,
      db.requirements,
      db.project_files,
      db.project_summaries,
      db.ledger_items,
      db.rounds,
      db.model_swaps,
      db.final_outputs,
      db.team_presets,
    ],
    async () => {
      await db.projects.clear();
      await db.agents.clear();
      await db.tags.clear();
      const existingSettings = await db.settings.toArray();
      await db.settings.clear();

      if (payload.data.projects.length > 0) {
        await db.projects.bulkPut(payload.data.projects);
      }
      if (payload.data.agents.length > 0) {
        await db.agents.bulkPut(payload.data.agents);
      }
      if (payload.data.tags.length > 0) {
        await db.tags.bulkPut(payload.data.tags);
      }
      const mergedSettings = mergeSettingsForImportPure(
        existingSettings,
        payload.data.settings,
        hasStage3,
        validProjectIds,
        hasTagSuggestions
      );
      const incomingPermOrphanCount = payload.data.settings.filter((s) => {
        if (!s.key.startsWith(PROJECT_SCOPED_SETTING_PREFIXES.REQ_DRAFT_PERMISSION)) return false;
        const pid = extractProjectIdFromSettingKey(s.key);
        return pid === null || !validProjectIds.has(pid);
      }).length;
      const existingProjectSettingCount = existingSettings.filter((s) => {
        const isRun = s.key.startsWith(PROJECT_SCOPED_SETTING_PREFIXES.COLLAB_RUN);
        const isSug = s.key.startsWith(PROJECT_SCOPED_SETTING_PREFIXES.TAG_SUGGESTIONS);
        return (isRun && !hasStage3) || (isSug && !hasTagSuggestions);
      }).length;
      const keptProjectSettingCount = mergedSettings.filter((s) => {
        const isRun = s.key.startsWith(PROJECT_SCOPED_SETTING_PREFIXES.COLLAB_RUN);
        const isSug = s.key.startsWith(PROJECT_SCOPED_SETTING_PREFIXES.TAG_SUGGESTIONS);
        return (isRun && !hasStage3) || (isSug && !hasTagSuggestions);
      }).length;
      prunedOrphansCount +=
        Math.max(0, existingProjectSettingCount - keptProjectSettingCount) + incomingPermOrphanCount;

      if (mergedSettings.length > 0) {
        await db.settings.bulkPut(mergedSettings);
      }

      // Ensure default chat_retention setting exists when importing older v1 backups
      const retentionSetting = await db.settings.get(SETTING_KEYS.CHAT_RETENTION);
      if (!retentionSetting) {
        await db.settings.put({
          key: SETTING_KEYS.CHAT_RETENTION,
          value: 'never',
          updated_at: Date.now(),
        });
      }

      if (hasStage2) {
        await db.messages.clear();
        await db.requirements.clear();
        await db.project_files.clear();
        await db.project_summaries.clear();

        if (payload.data.messages && payload.data.messages.length > 0) {
          await db.messages.bulkPut(payload.data.messages as MessageRecord[]);
        }
        if (payload.data.requirements && payload.data.requirements.length > 0) {
          await db.requirements.bulkPut(payload.data.requirements as RequirementRecord[]);
        }
        if (decodedFiles.length > 0) {
          await db.project_files.bulkPut(decodedFiles);
        }
        if (payload.data.project_summaries && payload.data.project_summaries.length > 0) {
          await db.project_summaries.bulkPut(
            payload.data.project_summaries as ProjectSummaryRecord[]
          );
        }
      } else {
        // Keep records for projects that still exist; prune orphaned records for deleted projects
        const [msgs, reqs, files, sums] = await Promise.all([
          db.messages.toArray(),
          db.requirements.toArray(),
          db.project_files.toArray(),
          db.project_summaries.toArray(),
        ]);
        const orphanMsgs = pruneOrphanedProjectRecords(msgs, validProjectIds).prunedIds;
        const orphanReqs = pruneOrphanedProjectRecords(reqs, validProjectIds).prunedIds;
        const orphanFiles = pruneOrphanedProjectRecords(files, validProjectIds).prunedIds;
        const orphanSumProjectIds = sums
          .filter((s) => !validProjectIds.has(s.project_id))
          .map((s) => s.project_id);
        if (orphanMsgs.length > 0) await db.messages.bulkDelete(orphanMsgs);
        if (orphanReqs.length > 0) await db.requirements.bulkDelete(orphanReqs);
        if (orphanFiles.length > 0) await db.project_files.bulkDelete(orphanFiles);
        if (orphanSumProjectIds.length > 0) await db.project_summaries.bulkDelete(orphanSumProjectIds);
        prunedOrphansCount +=
          orphanMsgs.length + orphanReqs.length + orphanFiles.length + orphanSumProjectIds.length;
      }

      if (hasStage3) {
        await db.ledger_items.clear();
        await db.rounds.clear();

        if (payload.data.ledger_items && payload.data.ledger_items.length > 0) {
          const validLedgerRows: LedgerItemRecord[] = [];
          for (const row of payload.data.ledger_items as LedgerItemRecord[]) {
            if (
              row &&
              typeof row.project_id === 'string' &&
              row.project_id.trim().length > 0 &&
              typeof row.id === 'string' &&
              row.id.trim().length > 0
            ) {
              validLedgerRows.push(row);
            } else {
              skippedLedgerWithoutProjectId += 1;
            }
          }
          if (validLedgerRows.length > 0) {
            await db.ledger_items.bulkPut(validLedgerRows);
          }
        }
        if (payload.data.rounds && payload.data.rounds.length > 0) {
          const normalizedRounds: RoundRecord[] = (payload.data.rounds as RoundRecord[]).map(
            (r) => ({
              ...r,
              coverage_note: typeof r.coverage_note === 'string' ? r.coverage_note : null,
              consistency_note: typeof r.consistency_note === 'string' ? r.consistency_note : null,
            })
          );
          await db.rounds.bulkPut(normalizedRounds);
        }
      } else {
        const [ledger, rounds] = await Promise.all([
          db.ledger_items.toArray(),
          db.rounds.toArray(),
        ]);
        const orphanLedgerKeys: Array<[string, string]> = ledger
          .filter((item) => !validProjectIds.has(item.project_id))
          .map((item) => [item.project_id, item.id]);
        const orphanRounds = pruneOrphanedProjectRecords(rounds, validProjectIds).prunedIds;
        if (orphanLedgerKeys.length > 0) await db.ledger_items.bulkDelete(orphanLedgerKeys);
        if (orphanRounds.length > 0) await db.rounds.bulkDelete(orphanRounds);
        prunedOrphansCount += orphanLedgerKeys.length + orphanRounds.length;
      }

      if (hasStage4) {
        await db.model_swaps.clear();

        if (payload.data.model_swaps && payload.data.model_swaps.length > 0) {
          await db.model_swaps.bulkPut(payload.data.model_swaps as ModelSwapRecord[]);
        }
      } else {
        const swaps = await db.model_swaps.toArray();
        const orphanSwaps = pruneOrphanedProjectRecords(swaps, validProjectIds).prunedIds;
        if (orphanSwaps.length > 0) await db.model_swaps.bulkDelete(orphanSwaps);
        prunedOrphansCount += orphanSwaps.length;
      }

      if (hasFinalOutputs) {
        await db.final_outputs.clear();
        if (payload.data.final_outputs && payload.data.final_outputs.length > 0) {
          await db.final_outputs.bulkPut(payload.data.final_outputs as FinalOutputRecord[]);
        }
      } else {
        const outputs = await db.final_outputs.toArray();
        const orphanOutputs = pruneOrphanedProjectRecords(outputs, validProjectIds).prunedIds;
        if (orphanOutputs.length > 0) await db.final_outputs.bulkDelete(orphanOutputs);
        prunedOrphansCount += orphanOutputs.length;
      }

      if (hasTeamPresets) {
        await db.team_presets.clear();
        if (payload.data.team_presets && payload.data.team_presets.length > 0) {
          await db.team_presets.bulkPut(payload.data.team_presets as TeamPresetRecord[]);
        }
      }

      if (restoreKeys) {
        await db.models.clear();
        await db.vault_entries.clear();

        if (payload.data.models && payload.data.models.length > 0) {
          await db.models.bulkPut(payload.data.models as ModelRecord[]);
        }
        const plainEntries = (payload.data.vault_entries ?? []).filter(
          (e) => typeof e.value === 'string' && e.id !== 'access_token'
        );
        if (plainEntries.length > 0) {
          await db.vault_entries.bulkPut(plainEntries);
        }
      } else if (payload.data.models && payload.data.models.length > 0) {
        for (const m of payload.data.models) {
          const existing = await db.models.get(m.id);
          if (!existing) {
            await db.models.put({
              ...m,
              has_key: false,
              key_last4: '',
              status: m.has_key ? 'error' : m.status,
              last_error: m.has_key ? 'API key was not included in backup. Use Replace key.' : null,
            });
          }
        }
      }
    }
  );

  if (restoreKeys) {
    await loadKeyStore();
  }

  return {
    restoredKeys: restoreKeys,
    restoredStage2: hasStage2,
    restoredStage3: hasStage3,
    restoredStage4: hasStage4,
    restoredStage5: hasStage5,
    restoredFilesWithoutBinary,
    prunedOrphansCount,
    skippedLedgerWithoutProjectId,
  };
}

