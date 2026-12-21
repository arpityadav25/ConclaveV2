import { getSetting, reqDraftPermissionSettingKey, setSetting } from '@/db';
import type { DraftPermission } from '@/db/types';

export const DEFAULT_DRAFT_PERMISSION: DraftPermission = 'ask';

export interface DraftPermissionOption {
  id: DraftPermission;
  label: string;
  description: string;
}

export const DRAFT_PERMISSION_OPTIONS: readonly DraftPermissionOption[] = [
  {
    id: 'off',
    label: 'Off',
    description: 'Orchestrator never proposes drafts in chat; use Generate draft in Requirements.',
  },
  {
    id: 'ask',
    label: 'Ask me each time',
    description: 'Shows a Create draft / Not now card whenever the Orchestrator thinks it is ready.',
  },
  {
    id: 'allowed',
    label: 'Allowed',
    description: 'Automatically creates a draft once ready (still requires your approval).',
  },
] as const;

export function isDraftPermission(value: unknown): value is DraftPermission {
  return value === 'off' || value === 'ask' || value === 'allowed';
}

export async function getDraftPermission(projectId: string): Promise<DraftPermission> {
  const raw = await getSetting(reqDraftPermissionSettingKey(projectId));
  return isDraftPermission(raw) ? raw : DEFAULT_DRAFT_PERMISSION;
}

export async function setDraftPermission(
  projectId: string,
  permission: DraftPermission
): Promise<void> {
  await setSetting(reqDraftPermissionSettingKey(projectId), permission);
}
