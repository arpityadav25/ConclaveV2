import {
  collabRunSettingKey,
  db,
  interviewGateFiredKey,
  projectMemorySettingKey,
  reqDraftPermissionSettingKey,
  tagSuggestionsSettingKey,
} from '@/db';
import type {
  AgentRecord,
  MessageRecord,
  ModelRecord,
  ModelSwapBriefInfo,
  ModelSwapReason,
  ModelSwapRecord,
  ModelSwapStep,
  ProjectRecord,
} from '@/db/types';
import { isModelNonChat } from '@/providers/adapters';
import { redactSecrets } from '@/providers/errors';
import { MAX_AGENTS_PER_PROJECT, MAX_SECONDARY_TAGS, enforceTagSelection } from './prompt';

export { MAX_AGENTS_PER_PROJECT, MAX_SECONDARY_TAGS, buildSystemPrompt, enforceTagSelection } from './prompt';

function newId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

export async function listProjects(): Promise<ProjectRecord[]> {
  const rows = await db.projects.toArray();
  return rows.sort((a, b) => a.created_at - b.created_at);
}

export async function createProject(name: string): Promise<{
  project: ProjectRecord;
  agents: AgentRecord[];
}> {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error('Project name cannot be empty.');
  }

  const now = Date.now();
  const project: ProjectRecord = {
    id: newId('proj'),
    name: trimmed,
    created_at: now,
    updated_at: now,
  };

  const orchestrator: AgentRecord = {
    id: newId('orch'),
    project_id: project.id,
    kind: 'orchestrator',
    name: 'Orchestrator',
    primary_tag: null,
    secondary_tags: [],
    model_id: null,
    fallback_model_ids: [],
    fallback_mode: 'manual',
    position: 0,
    created_at: now,
    updated_at: now,
  };

  const slots: AgentRecord[] = [1, 2, 3].map((num) => ({
    id: newId('agent'),
    project_id: project.id,
    kind: 'agent',
    name: `Agent ${num}`,
    primary_tag: null,
    secondary_tags: [],
    model_id: null,
    fallback_model_ids: [],
    fallback_mode: 'manual',
    position: num,
    created_at: now,
    updated_at: now,
  }));

  const agents = [orchestrator, ...slots];

  await db.transaction('rw', [db.projects, db.agents], async () => {
    await db.projects.put(project);
    await db.agents.bulkPut(agents);
  });

  return { project, agents };
}

export async function renameProject(projectId: string, name: string): Promise<void> {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error('Project name cannot be empty.');
  }
  await db.projects.update(projectId, { name: trimmed, updated_at: Date.now() });
}

export async function deleteProject(projectId: string): Promise<void> {
  await db.transaction(
    'rw',
    [
      db.projects,
      db.agents,
      db.messages,
      db.requirements,
      db.project_files,
      db.project_summaries,
      db.ledger_items,
      db.rounds,
      db.model_swaps,
      db.final_outputs,
      db.settings,
    ],
    async () => {
      await db.agents.where('project_id').equals(projectId).delete();
      await db.messages.where('project_id').equals(projectId).delete();
      await db.requirements.where('project_id').equals(projectId).delete();
      await db.project_files.where('project_id').equals(projectId).delete();
      await db.project_summaries.delete(projectId);
      await db.ledger_items.where('project_id').equals(projectId).delete();
      await db.rounds.where('project_id').equals(projectId).delete();
      await db.model_swaps.where('project_id').equals(projectId).delete();
      await db.final_outputs.where('project_id').equals(projectId).delete();
      await db.settings.delete(collabRunSettingKey(projectId));
      await db.settings.delete(tagSuggestionsSettingKey(projectId));
      await db.settings.delete(reqDraftPermissionSettingKey(projectId));
      await db.settings.delete(projectMemorySettingKey(projectId));
      await db.settings.delete(interviewGateFiredKey(projectId));
      await db.projects.delete(projectId);
    }
  );
}

export async function listProjectAgents(projectId: string): Promise<AgentRecord[]> {
  const rows = await db.agents.where('project_id').equals(projectId).toArray();
  return rows.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'orchestrator' ? -1 : 1;
    return a.position - b.position;
  });
}

export async function addAgentToProject(projectId: string): Promise<AgentRecord> {
  const existing = await listProjectAgents(projectId);
  const nonOrchestrators = existing.filter((a) => a.kind === 'agent');
  if (nonOrchestrators.length >= MAX_AGENTS_PER_PROJECT) {
    throw new Error(`Maximum of ${MAX_AGENTS_PER_PROJECT} agents per project reached.`);
  }
  const nextPosition = nonOrchestrators.reduce((max, a) => Math.max(max, a.position), 0) + 1;
  const now = Date.now();
  const agent: AgentRecord = {
    id: newId('agent'),
    project_id: projectId,
    kind: 'agent',
    name: `Agent ${nonOrchestrators.length + 1}`,
    primary_tag: null,
    secondary_tags: [],
    model_id: null,
    fallback_model_ids: [],
    fallback_mode: 'manual',
    position: nextPosition,
    created_at: now,
    updated_at: now,
  };
  await db.agents.put(agent);
  await db.projects.update(projectId, { updated_at: now });
  return agent;
}

export async function removeAgent(agentId: string): Promise<void> {
  const agent = await db.agents.get(agentId);
  if (!agent) return;
  if (agent.kind === 'orchestrator') {
    throw new Error('The orchestrator slot cannot be removed.');
  }
  await db.agents.delete(agentId);
  await db.projects.update(agent.project_id, { updated_at: Date.now() });
}

export async function updateAgent(
  agentId: string,
  patch: {
    name?: string;
    primary_tag?: string | null;
    secondary_tags?: string[];
    model_id?: string | null;
    fallback_model_ids?: string[];
    fallback_mode?: import('@/db/types').AgentFallbackMode;
    research_permission?: import('@/db/types').AgentResearchPermission;
  }
): Promise<AgentRecord> {
  const existing = await db.agents.get(agentId);
  if (!existing) {
    throw new Error('Agent slot not found.');
  }

  const nextName = patch.name !== undefined ? patch.name.trim() || existing.name : existing.name;
  const nextModelId = patch.model_id !== undefined ? patch.model_id : existing.model_id;
  if (patch.model_id !== undefined && patch.model_id) {
    const targetModel = await db.models.get(patch.model_id);
    if (targetModel && isModelNonChat(targetModel)) {
      throw new Error(`"${targetModel.display_name}" is not a chat model and cannot be assigned.`);
    }
  }
  const rawFallbacks =
    patch.fallback_model_ids !== undefined
      ? patch.fallback_model_ids
      : existing.fallback_model_ids ?? [];
  const nextFallbackIds = Array.from(
    new Set(rawFallbacks.filter((id) => Boolean(id) && id !== nextModelId))
  );
  if (patch.fallback_model_ids !== undefined && nextFallbackIds.length > 0) {
    for (const fbId of nextFallbackIds) {
      const fbModel = await db.models.get(fbId);
      if (fbModel && isModelNonChat(fbModel)) {
        throw new Error(`"${fbModel.display_name}" is not a chat model and cannot be used as a backup.`);
      }
    }
  }
  const nextFallbackMode =
    patch.fallback_mode !== undefined
      ? patch.fallback_mode
      : existing.fallback_mode ?? 'manual';

  let nextPrimary = existing.primary_tag;
  let nextSecondary = existing.secondary_tags;

  if (existing.kind === 'orchestrator') {
    // Orchestrator never carries role tags
    nextPrimary = null;
    nextSecondary = [];
  } else if (patch.primary_tag !== undefined || patch.secondary_tags !== undefined) {
    const validated = enforceTagSelection(
      patch.primary_tag !== undefined ? patch.primary_tag : existing.primary_tag,
      patch.secondary_tags !== undefined ? patch.secondary_tags : existing.secondary_tags
    );
    nextPrimary = validated.primaryTag;
    nextSecondary = validated.secondaryTags;
  }

  const nextResearchPerm =
    existing.kind === 'orchestrator'
      ? undefined
      : patch.research_permission !== undefined
        ? patch.research_permission
        : existing.research_permission;

  const updated: AgentRecord = {
    ...existing,
    name: nextName,
    primary_tag: nextPrimary,
    secondary_tags: nextSecondary,
    model_id: nextModelId,
    fallback_model_ids: nextFallbackIds,
    fallback_mode: nextFallbackMode,
    ...(nextResearchPerm ? { research_permission: nextResearchPerm } : {}),
    updated_at: Date.now(),
  };

  await db.agents.put(updated);
  await db.projects.update(existing.project_id, { updated_at: updated.updated_at });
  return updated;
}

export interface ModelAssignmentRef {
  agentId: string;
  agentName: string;
  kind: 'orchestrator' | 'agent';
  projectId: string;
  projectName: string;
  usage: 'primary' | 'fallback';
  fallbackPosition?: number;
}

export async function findAssignmentsForModel(modelId: string): Promise<ModelAssignmentRef[]> {
  const allAgents = await db.agents.toArray();
  const primaryMatches = allAgents.filter((a) => a.model_id === modelId);
  const fallbackMatches = allAgents.filter((a) =>
    (a.fallback_model_ids ?? []).includes(modelId)
  );
  if (primaryMatches.length === 0 && fallbackMatches.length === 0) return [];

  const uniqueProjectIds = Array.from(
    new Set([...primaryMatches, ...fallbackMatches].map((a) => a.project_id))
  );
  const projects = await db.projects.bulkGet(uniqueProjectIds);
  const projectNames = new Map(
    projects.filter((p): p is ProjectRecord => Boolean(p)).map((p) => [p.id, p.name])
  );

  const refs: ModelAssignmentRef[] = primaryMatches.map((a) => ({
    agentId: a.id,
    agentName: a.name,
    kind: a.kind,
    projectId: a.project_id,
    projectName: projectNames.get(a.project_id) ?? 'Unknown project',
    usage: 'primary',
  }));

  for (const a of fallbackMatches) {
    const idx = (a.fallback_model_ids ?? []).indexOf(modelId);
    refs.push({
      agentId: a.id,
      agentName: a.name,
      kind: a.kind,
      projectId: a.project_id,
      projectName: projectNames.get(a.project_id) ?? 'Unknown project',
      usage: 'fallback',
      fallbackPosition: idx >= 0 ? idx + 1 : undefined,
    });
  }

  return refs;
}

export async function listFallbackModelUsage(): Promise<Map<string, number>> {
  const allAgents = await db.agents.toArray();
  const counts = new Map<string, number>();
  for (const agent of allAgents) {
    for (const modelId of agent.fallback_model_ids ?? []) {
      counts.set(modelId, (counts.get(modelId) ?? 0) + 1);
    }
  }
  return counts;
}

export function stripModelFromAgentsPure(
  agents: AgentRecord[],
  modelId: string,
  now = Date.now()
): AgentRecord[] {
  const changed: AgentRecord[] = [];
  for (const agent of agents) {
    const isPrimary = agent.model_id === modelId;
    const fallbacks = agent.fallback_model_ids ?? [];
    const hasFallback = fallbacks.includes(modelId);
    if (!isPrimary && !hasFallback) continue;
    changed.push({
      ...agent,
      model_id: isPrimary ? null : agent.model_id,
      fallback_model_ids: hasFallback
        ? fallbacks.filter((id) => id !== modelId)
        : fallbacks,
      updated_at: now,
    });
  }
  return changed;
}

export async function unassignModelFromAllAgents(modelId: string): Promise<void> {
  const allAgents = await db.agents.toArray();
  const changed = stripModelFromAgentsPure(allAgents, modelId, Date.now());
  if (changed.length === 0) return;
  await db.transaction('rw', db.agents, async () => {
    await db.agents.bulkPut(changed);
  });
}

export interface ChangeAgentModelDetails {
  detail?: string;
  round?: number | null;
  step?: ModelSwapStep;
  brief?: ModelSwapBriefInfo;
  secrets?: Array<string | null | undefined>;
  at?: number;
  incrementRunSwapCount?: boolean;
  /** Run statuses permitted when incrementRunSwapCount is true (defaults to ['running']). */
  allowedRunStatuses?: Array<import('@/db/types').RunStatus>;
  /** Optional guard checked inside the rw transaction before committing (e.g. stop requested). */
  canCommit?: () => boolean;
  /** Optional factory building an agent_discussion message written inside the same transaction. */
  buildDiscussionEvent?: (swap: ModelSwapRecord) => MessageRecord;
}

/**
 * Pure helper constructing a snapshot ModelSwapRecord with secret redaction.
 * Shared by changeAgentModel() and unit tests.
 */
export function buildModelSwapRecord(
  agent: Pick<AgentRecord, 'id' | 'project_id' | 'name' | 'model_id'>,
  fromModel: Pick<ModelRecord, 'id' | 'display_name'> | null | undefined,
  toModel: Pick<ModelRecord, 'id' | 'display_name'> | null | undefined,
  newModelId: string | null,
  reason: ModelSwapReason,
  details: ChangeAgentModelDetails = {},
  id: string = newId('swap')
): ModelSwapRecord {
  const at = details.at ?? Date.now();
  const rawDetail = details.detail ?? '';
  const safeDetail = redactSecrets(rawDetail, details.secrets ?? []);
  return {
    id,
    project_id: agent.project_id,
    agent_id: agent.id,
    agent_name: agent.name,
    from_model_id: agent.model_id,
    from_model_name: fromModel?.display_name ?? (agent.model_id ? agent.model_id : 'Unassigned'),
    to_model_id: newModelId,
    to_model_name: toModel?.display_name ?? (newModelId ? newModelId : 'Unassigned'),
    reason,
    detail: safeDetail,
    round: details.round ?? null,
    step: details.step ?? (reason === 'manual' ? 'manual' : 'agent_turn'),
    brief: details.brief,
    at,
  };
}

/**
 * Atomically updates an agent's model_id and inserts a model_swaps history record
 * in ONE Dexie read-write transaction. Never modifies name, tags, role prompt,
 * fallback order, or project progress.
 */
export async function changeAgentModel(
  agentId: string,
  newModelId: string | null,
  reason: ModelSwapReason,
  details: ChangeAgentModelDetails = {}
): Promise<{ agent: AgentRecord; swap: ModelSwapRecord | null }> {
  const at = details.at ?? Date.now();
  let updatedAgent: AgentRecord | null = null;
  let swapRecord: ModelSwapRecord | null = null;

  const txStores = [db.agents, db.models, db.model_swaps, db.projects];
  if (details.incrementRunSwapCount) txStores.push(db.settings as never);
  if (details.buildDiscussionEvent) txStores.push(db.messages as never);

  let abortedByGuard = false;

  await db.transaction(
    'rw',
    txStores,
    async () => {
      const existing = await db.agents.get(agentId);
      if (!existing) {
        throw new Error('Agent slot not found.');
      }

      if (details.canCommit && !details.canCommit()) {
        abortedByGuard = true;
        updatedAgent = existing;
        swapRecord = null;
        return;
      }

      if (existing.model_id === newModelId && reason === 'manual') {
        updatedAgent = existing;
        swapRecord = null;
        return;
      }

      let parsedRun: import('@/db/types').CollabRunRecord | null = null;
      const runKey = collabRunSettingKey(existing.project_id);
      const allowedStatuses = details.allowedRunStatuses ?? ['running'];
      if (details.incrementRunSwapCount) {
        const runSetting = await db.settings.get(runKey);
        if (runSetting?.value) {
          try {
            parsedRun = JSON.parse(runSetting.value) as import('@/db/types').CollabRunRecord;
          } catch {
            parsedRun = null;
          }
        }
        if (parsedRun && !allowedStatuses.includes(parsedRun.status)) {
          abortedByGuard = true;
          updatedAgent = existing;
          swapRecord = null;
          return;
        }
      }

      const fromModel = existing.model_id ? await db.models.get(existing.model_id) : undefined;
      const toModel = newModelId ? await db.models.get(newModelId) : undefined;
      if (toModel && isModelNonChat(toModel)) {
        throw new Error(`"${toModel.display_name}" is not a chat model and cannot be assigned.`);
      }

      const swap = buildModelSwapRecord(
        existing,
        fromModel ?? null,
        toModel ?? null,
        newModelId,
        reason,
        { ...details, at }
      );

      const next: AgentRecord = {
        ...existing,
        model_id: newModelId,
        updated_at: at,
      };

      await db.agents.put(next);
      await db.model_swaps.put(swap);
      await db.projects.update(existing.project_id, { updated_at: at });

      if (details.incrementRunSwapCount && parsedRun && allowedStatuses.includes(parsedRun.status)) {
        const updatedRun: import('@/db/types').CollabRunRecord = {
          ...parsedRun,
          swap_count: (parsedRun.swap_count ?? 0) + 1,
          last_swap_notice: {
            agent_id: swap.agent_id,
            agent_name: swap.agent_name,
            from_model_name: swap.from_model_name,
            to_model_name: swap.to_model_name,
            reason: swap.reason,
            detail: swap.detail || null,
            round: swap.round,
            at: swap.at,
          },
          updated_at: at,
        };
        await db.settings.put({
          key: runKey,
          value: JSON.stringify(updatedRun),
          updated_at: at,
        });
      }

      if (details.buildDiscussionEvent) {
        const existingMsgs = await db.messages
          .where('[project_id+channel]')
          .equals([existing.project_id, 'agent_discussion'])
          .toArray();
        const maxSeq = existingMsgs.reduce(
          (max, m) => (typeof m.seq === 'number' ? Math.max(max, m.seq) : max),
          0
        );
        const eventMsg = details.buildDiscussionEvent(swap);
        await db.messages.put({
          ...eventMsg,
          seq: maxSeq + 1,
        });
      }

      updatedAgent = next;
      swapRecord = swap;
    }
  );

  if (abortedByGuard) {
    return { agent: updatedAgent!, swap: null };
  }

  if (!updatedAgent) {
    throw new Error('Agent slot not found.');
  }

  return { agent: updatedAgent, swap: swapRecord };
}

export async function listModelSwaps(projectId: string): Promise<ModelSwapRecord[]> {
  const rows = await db.model_swaps.where('project_id').equals(projectId).toArray();
  return rows.sort((a, b) => b.at - a.at);
}
