import { SETTING_KEYS, collabRunSettingKey, getSetting, setSetting } from '@/db';
import type { CollabRunRecord } from '@/db/types';

const VALID_RUN_STATUSES = new Set<string>(['idle', 'running', 'paused', 'ended']);

export async function getCollabTestMode(): Promise<boolean> {
  const val = await getSetting(SETTING_KEYS.COLLAB_TEST_MODE);
  return val === 'true';
}

export async function setCollabTestMode(enabled: boolean): Promise<void> {
  await setSetting(SETTING_KEYS.COLLAB_TEST_MODE, enabled ? 'true' : 'false');
}

export async function isRequirementsLockedByRun(projectId: string): Promise<boolean> {
  const raw = await getSetting(collabRunSettingKey(projectId));
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as Partial<CollabRunRecord>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    if (parsed.status !== undefined && !VALID_RUN_STATUSES.has(parsed.status)) return false;
    return parsed.status === 'running' || parsed.status === 'paused';
  } catch {
    return false;
  }
}
