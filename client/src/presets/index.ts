import { listProjectAgents } from '@/agents';
import { collabRunSettingKey, db } from '@/db';
import { resetBuiltinTeamPresetsToDefaults } from '@/db/seed';
import type { AgentRecord, TeamPresetAgentSlot, TeamPresetRecord } from '@/db/types';
import { MAX_SECONDARY_TAGS } from '@/agents/prompt';
import {
  applyPresetToSlotsPure,
  assertPresetApplyAllowed,
  slugifyPresetId,
  type SlotApplyPlan,
  type TeamPresetInput,
} from './schema';

export * from './schema';
export { resetBuiltinTeamPresetsToDefaults };

export async function listTeamPresets(): Promise<TeamPresetRecord[]> {
  const rows = await db.team_presets.toArray();
  return rows.sort((a, b) => {
    if (a.builtin !== b.builtin) return a.builtin ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

export async function createTeamPresetFromProject(
  projectId: string,
  name: string,
  description = ''
): Promise<TeamPresetRecord> {
  const trimmedName = name.trim();
  if (!trimmedName) {
    throw new Error('Preset name cannot be empty.');
  }
  const agents = await listProjectAgents(projectId);
  const specialists = agents.filter((a) => a.kind === 'agent');
  if (specialists.length === 0) {
    throw new Error('Add at least one specialist agent before saving a team preset.');
  }

  const baseId = slugifyPresetId(trimmedName);
  let id = baseId;
  let suffix = 2;
  while (await db.team_presets.get(id)) {
    id = `${baseId}-${suffix}`;
    suffix += 1;
  }

  const now = Date.now();
  const record: TeamPresetRecord = {
    id,
    name: trimmedName,
    description: description.trim(),
    builtin: false,
    // Strictly names and tags only — never models or fallbacks
    agents: specialists.map((a) => ({
      name: a.name,
      primary_tag: a.primary_tag,
      secondary_tags: [...a.secondary_tags].slice(0, MAX_SECONDARY_TAGS),
    })),
    created_at: now,
    updated_at: now,
  };
  await db.team_presets.put(record);
  return record;
}

export async function renameTeamPreset(
  presetId: string,
  name: string,
  description?: string
): Promise<TeamPresetRecord> {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error('Preset name cannot be empty.');
  }
  const existing = await db.team_presets.get(presetId);
  if (!existing) {
    throw new Error('Team preset not found.');
  }
  const updated: TeamPresetRecord = {
    ...existing,
    name: trimmed,
    description: description !== undefined ? description.trim() : existing.description,
    updated_at: Date.now(),
  };
  await db.team_presets.put(updated);
  return updated;
}

export async function deleteTeamPreset(presetId: string): Promise<void> {
  await db.team_presets.delete(presetId);
}

export async function importTeamPresets(
  inputs: TeamPresetInput[]
): Promise<{ created: number; updated: number }> {
  let created = 0;
  let updated = 0;
  const now = Date.now();
  await db.transaction('rw', db.team_presets, async () => {
    for (const input of inputs) {
      const existing = await db.team_presets.get(input.id);
      const record: TeamPresetRecord = {
        id: input.id,
        name: input.name,
        description: input.description,
        builtin: existing?.builtin ?? false,
        agents: input.agents.map((a) => ({
          name: a.name,
          primary_tag: a.primary_tag,
          secondary_tags: [...a.secondary_tags].slice(0, MAX_SECONDARY_TAGS),
        })),
        created_at: existing?.created_at ?? now,
        updated_at: now,
      };
      await db.team_presets.put(record);
      if (existing) updated += 1;
      else created += 1;
    }
  });
  return { created, updated };
}

export async function previewApplySlotsToProject(
  projectId: string,
  slots: TeamPresetAgentSlot[]
): Promise<SlotApplyPlan> {
  const [agents, tags] = await Promise.all([
    listProjectAgents(projectId),
    db.tags.toArray(),
  ]);
  const validTagIds = new Set(tags.map((t) => t.id));
  return applyPresetToSlotsPure(agents, slots, validTagIds);
}

export async function applySlotsToProject(
  projectId: string,
  slots: TeamPresetAgentSlot[]
): Promise<{ missingTagWarnings: string[]; appliedCount: number }> {
  const now = Date.now();
  let missingTagWarnings: string[] = [];
  let appliedCount = 0;

  await db.transaction('rw', [db.agents, db.tags, db.projects, db.settings], async () => {
    const [agents, tags, runSetting] = await Promise.all([
      db.agents.where('project_id').equals(projectId).toArray(),
      db.tags.toArray(),
      db.settings.get(collabRunSettingKey(projectId)),
    ]);
    assertPresetApplyAllowed(runSetting?.value);
    const validTagIds = new Set(tags.map((t) => t.id));
    const plan = applyPresetToSlotsPure(agents, slots, validTagIds, now);
    missingTagWarnings = plan.missingTagWarnings;

    if (plan.toUpdate.length > 0) {
      await db.agents.bulkPut(plan.toUpdate);
    }

    if (plan.toCreate.length > 0) {
      const newRecords: AgentRecord[] = plan.toCreate.map((c) => ({
        id: `agent-${crypto.randomUUID()}`,
        project_id: projectId,
        kind: 'agent',
        name: c.name,
        primary_tag: c.primary_tag,
        secondary_tags: c.secondary_tags,
        model_id: null,
        fallback_model_ids: [],
        position: c.position,
        created_at: now,
        updated_at: now,
      }));
      await db.agents.bulkPut(newRecords);
    }

    if (plan.toRemove.length > 0) {
      await db.agents.bulkDelete(plan.toRemove.map((a) => a.id));
    }

    appliedCount = plan.toUpdate.length + plan.toCreate.length;
    await db.projects.update(projectId, { updated_at: now });
  });

  return { missingTagWarnings, appliedCount };
}
