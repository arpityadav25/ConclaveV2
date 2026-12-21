import { DEFAULT_AGENT_RULES, DEFAULT_ORCHESTRATOR_PROMPT, SEED_PRESETS, SEED_TAGS } from '@seed/index';
import { db, SETTING_KEYS } from './index';
import type { TagRecord, TeamPresetRecord } from './types';

function buildBuiltinPresetRecords(now: number): TeamPresetRecord[] {
  return SEED_PRESETS.map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    builtin: true,
    agents: p.agents.map((a) => ({
      name: a.name,
      primary_tag: a.primary_tag,
      secondary_tags: [...a.secondary_tags].slice(0, 2),
    })),
    created_at: now,
    updated_at: now,
  }));
}

export async function ensureDatabaseSeeded(): Promise<void> {
  const now = Date.now();

  const existingTagCount = await db.tags.count();
  if (existingTagCount === 0) {
    const records: TagRecord[] = SEED_TAGS.map((t) => ({
      ...t,
      focus_areas: [...t.focus_areas],
      challenges: [...t.challenges],
      out_of_scope: [...t.out_of_scope],
      is_seeded: true,
      updated_at: now,
    }));
    await db.tags.bulkPut(records);
  }

  const existingPresetCount = await db.team_presets.count();
  if (existingPresetCount === 0) {
    await db.team_presets.bulkPut(buildBuiltinPresetRecords(now));
  }

  const defaults: Array<[string, string]> = [
    [SETTING_KEYS.ORCHESTRATOR_PROMPT, DEFAULT_ORCHESTRATOR_PROMPT],
    [SETTING_KEYS.AGENT_RULES, DEFAULT_AGENT_RULES],
    [SETTING_KEYS.THEME, 'dark'],
    [SETTING_KEYS.CHAT_RETENTION, 'never'],
    [SETTING_KEYS.COLLAB_TEST_MODE, 'false'],
  ];

  for (const [key, value] of defaults) {
    const existing = await db.settings.get(key);
    if (!existing) {
      await db.settings.put({ key, value, updated_at: now });
    }
  }
}

export async function resetSeededTagsToDefaults(): Promise<number> {
  const now = Date.now();
  const records: TagRecord[] = SEED_TAGS.map((t) => ({
    ...t,
    focus_areas: [...t.focus_areas],
    challenges: [...t.challenges],
    out_of_scope: [...t.out_of_scope],
    is_seeded: true,
    updated_at: now,
  }));
  await db.tags.bulkPut(records);
  return records.length;
}

/**
 * Restores only the built-in team presets without touching user-created presets.
 */
export async function resetBuiltinTeamPresetsToDefaults(): Promise<number> {
  const now = Date.now();
  const records = buildBuiltinPresetRecords(now);
  await db.team_presets.bulkPut(records);
  return records.length;
}
