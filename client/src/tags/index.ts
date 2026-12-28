import { db } from '@/db';
import { resetSeededTagsToDefaults } from '@/db/seed';
import type { TagRecord } from '@/db/types';
import { parseTagImportJson, validateTagObject, type TagInput } from './schema';

export type { TagInput } from './schema';
export { parseTagImportJson, slugifyTagId, validateTagObject } from './schema';

export async function listTags(): Promise<TagRecord[]> {
  const tags = await db.tags.toArray();
  return tags.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
}

export async function getTag(id: string): Promise<TagRecord | undefined> {
  return db.tags.get(id);
}

export async function upsertTag(input: TagInput, isSeeded = false): Promise<TagRecord> {
  const validation = validateTagObject(input);
  if (!validation.ok) {
    throw new Error(validation.errors.join(' '));
  }
  const existing = await db.tags.get(validation.tag.id);
  const record: TagRecord = {
    ...validation.tag,
    is_seeded: existing ? existing.is_seeded : isSeeded,
    updated_at: Date.now(),
  };
  await db.tags.put(record);
  return record;
}

export async function deleteTag(id: string): Promise<number> {
  let clearedCount = 0;
  await db.transaction('rw', [db.tags, db.agents], async () => {
    await db.tags.delete(id);
    const allAgents = await db.agents.toArray();
    const now = Date.now();
    const updatedAgents = [];
    for (const agent of allAgents) {
      const hasPrimary = agent.primary_tag === id;
      const hasSecondary = agent.secondary_tags.includes(id);
      if (hasPrimary || hasSecondary) {
        updatedAgents.push({
          ...agent,
          primary_tag: hasPrimary ? null : agent.primary_tag,
          secondary_tags: agent.secondary_tags.filter((t) => t !== id),
          updated_at: now,
        });
      }
    }
    clearedCount = updatedAgents.length;
    if (updatedAgents.length > 0) {
      await db.agents.bulkPut(updatedAgents);
    }
  });
  return clearedCount;
}

export async function resetSeededTags(): Promise<number> {
  return resetSeededTagsToDefaults();
}

export interface TagImportSummary {
  importedCount: number;
  updatedIds: string[];
  createdIds: string[];
  errors: string[];
}

export async function importTagFiles(
  files: Array<{ name: string; text: string }>
): Promise<TagImportSummary> {
  const updatedIds: string[] = [];
  const createdIds: string[] = [];
  const errors: string[] = [];

  const validTags: TagInput[] = [];
  for (const file of files) {
    const parsed = parseTagImportJson(file.name, file.text);
    errors.push(...parsed.errors);
    validTags.push(...parsed.tags);
  }

  if (validTags.length > 0) {
    const now = Date.now();
    await db.transaction('rw', db.tags, async () => {
      for (const tag of validTags) {
        const existing = await db.tags.get(tag.id);
        await db.tags.put({
          ...tag,
          is_seeded: existing?.is_seeded ?? false,
          updated_at: now,
        });
        if (existing) {
          updatedIds.push(tag.id);
        } else {
          createdIds.push(tag.id);
        }
      }
    });
  }

  return {
    importedCount: validTags.length,
    updatedIds,
    createdIds,
    errors,
  };
}
