import { collabRunSettingKey, db } from '@/db';
import type {
  CollabRunRecord,
  RequirementAuthor,
  RequirementRecord,
  RequirementsContent,
} from '@/db/types';
import { validateRequirementsContent } from './requirementsLogic';

export {
  REQUIREMENTS_JSON_SCHEMA_HINT,
  extractJsonBlock,
  formatRequirementsForContext,
  validateRequirementsContent,
} from './requirementsLogic';

async function assertRequirementsNotLocked(projectId: string): Promise<void> {
  const rec = await db.settings.get(collabRunSettingKey(projectId));
  if (!rec) return;
  try {
    const parsed = JSON.parse(rec.value) as Partial<CollabRunRecord>;
    if (parsed.status === 'running' || parsed.status === 'paused') {
      throw new Error(
        `Requirements are locked while this project's collaboration run is ${parsed.status}. Stop or finish the run before modifying or approving requirements.`
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Requirements are locked')) {
      throw err;
    }
  }
}

export async function listRequirementsVersions(projectId: string): Promise<RequirementRecord[]> {
  const rows = await db.requirements.where('project_id').equals(projectId).toArray();
  return rows.sort((a, b) => b.version - a.version);
}

export async function getLatestApprovedRequirements(
  projectId: string
): Promise<RequirementRecord | undefined> {
  const versions = await listRequirementsVersions(projectId);
  return versions.find((v) => v.status === 'approved');
}

export async function getLatestDraftRequirements(
  projectId: string
): Promise<RequirementRecord | undefined> {
  const versions = await listRequirementsVersions(projectId);
  return versions.find((v) => v.status === 'draft');
}

/**
 * Always creates a brand-new draft version with incremented version number.
 * Never modifies or overwrites an existing approved or superseded version.
 * Throws if the project's collaboration run is running or paused.
 */
export async function createDraftRequirements(
  projectId: string,
  content: RequirementsContent,
  createdBy: RequirementAuthor = 'user'
): Promise<RequirementRecord> {
  const validation = validateRequirementsContent(content);
  if (!validation.ok) {
    throw new Error(`Invalid requirements: ${validation.errors.join(' ')}`);
  }

  let saved!: RequirementRecord;
  await db.transaction('rw', [db.requirements, db.settings], async () => {
    await assertRequirementsNotLocked(projectId);
    const existing = await db.requirements.where('project_id').equals(projectId).toArray();
    const maxVersion = existing.reduce((max, r) => Math.max(max, r.version), 0);
    const now = Date.now();
    saved = {
      id: `req-${crypto.randomUUID()}`,
      project_id: projectId,
      version: maxVersion + 1,
      status: 'draft',
      content: validation.content,
      created_by: createdBy,
      created_at: now,
      updated_at: now,
      approved_at: null,
    };
    await db.requirements.put(saved);
  });

  return saved;
}

/**
 * Updates content of a DRAFT version only. Throws if the version is already
 * approved or superseded, or if the project's collaboration run is running or paused.
 */
export async function updateDraftRequirements(
  requirementId: string,
  content: RequirementsContent
): Promise<RequirementRecord> {
  const validation = validateRequirementsContent(content);
  if (!validation.ok) {
    throw new Error(`Invalid requirements: ${validation.errors.join(' ')}`);
  }

  let updated!: RequirementRecord;
  await db.transaction('rw', [db.requirements, db.settings], async () => {
    const existing = await db.requirements.get(requirementId);
    if (!existing) {
      throw new Error('Requirements version not found.');
    }
    await assertRequirementsNotLocked(existing.project_id);
    if (existing.status !== 'draft') {
      throw new Error(
        `Version ${existing.version} is "${existing.status}" and cannot be edited directly. Create a new draft instead.`
      );
    }

    updated = {
      ...existing,
      content: validation.content,
      updated_at: Date.now(),
    };
    await db.requirements.put(updated);
  });

  return updated;
}

/**
 * Explicitly approves a draft version.
 * APPROVAL IS USER-ONLY: must only be called from an explicit user click (never by the
 * Orchestrator, agents, or any automated flow). Throws unless actor === 'user'.
 * Marks any previously approved version of the same project as 'superseded' while
 * preserving its full contents. Throws if the project's collaboration run is running or paused.
 */
export async function approveRequirementsVersion(
  requirementId: string,
  actor: 'user'
): Promise<RequirementRecord> {
  if (actor !== 'user') {
    throw new Error('Only the user can approve a requirements version.');
  }

  let approved!: RequirementRecord;

  await db.transaction('rw', [db.requirements, db.settings], async () => {
    const target = await db.requirements.get(requirementId);
    if (!target) {
      throw new Error('Requirements version not found.');
    }
    await assertRequirementsNotLocked(target.project_id);
    if (target.status !== 'draft') {
      throw new Error(`Only draft versions can be approved (version ${target.version} is ${target.status}).`);
    }

    const now = Date.now();
    const siblingRows = await db.requirements
      .where('project_id')
      .equals(target.project_id)
      .toArray();

    for (const row of siblingRows) {
      if (row.id !== target.id && row.status === 'approved') {
        await db.requirements.update(row.id, {
          status: 'superseded',
          updated_at: now,
        });
      }
    }

    approved = {
      ...target,
      status: 'approved',
      approved_at: now,
      updated_at: now,
    };
    await db.requirements.put(approved);
  });

  return approved;
}

export async function createRevisionDraftFromVersion(
  sourceId: string
): Promise<RequirementRecord> {
  const source = await db.requirements.get(sourceId);
  if (!source) {
    throw new Error('Source requirements version not found.');
  }
  return createDraftRequirements(source.project_id, structuredClone(source.content), 'user');
}

/**
 * Switches a previously approved (superseded) version back to active ('approved'),
 * or explicitly approves a draft version when actor === 'user'.
 * Marks any other currently approved version of the same project as 'superseded'
 * without losing any version history or contents.
 * Throws if the project's collaboration run is running or paused.
 */
export async function activateRequirementsVersion(
  requirementId: string,
  actor: 'user'
): Promise<RequirementRecord> {
  if (actor !== 'user') {
    throw new Error('Only the user can activate or approve a requirements version.');
  }

  let activated!: RequirementRecord;

  await db.transaction('rw', [db.requirements, db.settings], async () => {
    const target = await db.requirements.get(requirementId);
    if (!target) {
      throw new Error('Requirements version not found.');
    }
    await assertRequirementsNotLocked(target.project_id);

    if (target.status === 'approved') {
      activated = target;
      return;
    }

    const now = Date.now();
    const siblingRows = await db.requirements
      .where('project_id')
      .equals(target.project_id)
      .toArray();

    for (const row of siblingRows) {
      if (row.id !== target.id && row.status === 'approved') {
        await db.requirements.update(row.id, {
          status: 'superseded',
          updated_at: now,
        });
      }
    }

    activated = {
      ...target,
      status: 'approved',
      approved_at: target.approved_at ?? now,
      updated_at: now,
    };
    await db.requirements.put(activated);
  });

  return activated;
}

/**
 * Resolves the exact requirements version locked onto a collaboration run,
 * falling back to the project's latest approved version when no run snapshot exists.
 */
export async function resolveRunRequirements(
  projectId: string,
  runState: Pick<CollabRunRecord, 'approved_requirements_id'> | null | undefined
): Promise<RequirementRecord | undefined> {
  if (runState?.approved_requirements_id) {
    const locked = await db.requirements.get(runState.approved_requirements_id);
    if (locked && locked.project_id === projectId) {
      return locked;
    }
  }
  return getLatestApprovedRequirements(projectId);
}

