import type {
  AgentFallbackMode,
  AgentRecord,
  ModelRecord,
  ModelSwapReason,
  ModelSwapStep,
} from '@/db/types';
import { isModelNonChat } from '@/providers/adapters';
import { isLocalProviderUrl, isModelUsable, redactSecrets } from '@/providers/errors';
import type { NormalizedErrorType } from '@/providers/types';

/**
 * Single source of truth for error types that trigger automatic failover.
 * - quota_exhausted and auth_error fail over immediately (no retries).
 * - rate_limit and network_error fail over only after existing retries are exhausted.
 * - bad_request and other pause the run without failing over.
 */
export const FAILOVER_ERROR_TYPES = new Set<NormalizedErrorType>([
  'quota_exhausted',
  'rate_limit',
  'auth_error',
  'network_error',
]);

export const IMMEDIATE_FAILOVER_ERROR_TYPES = new Set<NormalizedErrorType>([
  'quota_exhausted',
  'auth_error',
]);

export const RETRIED_FAILOVER_ERROR_TYPES = new Set<NormalizedErrorType>([
  'rate_limit',
  'network_error',
]);

export const THRASH_GUARD_MAX_SWAPS = 6;
export const LONG_RETRY_AFTER_MS = 10_000;

export function isFailoverErrorType(type: NormalizedErrorType): type is Exclude<ModelSwapReason, 'manual'> {
  return FAILOVER_ERROR_TYPES.has(type);
}

export function shouldFailoverImmediately(type: NormalizedErrorType): boolean {
  return IMMEDIATE_FAILOVER_ERROR_TYPES.has(type);
}

export function shouldRetryBeforeFailover(type: NormalizedErrorType): boolean {
  return RETRIED_FAILOVER_ERROR_TYPES.has(type);
}

/**
 * Returns true if the next automatic swap would exceed the thrash guard threshold
 * without prior user confirmation.
 */
export function shouldPauseForThrashGuard(
  swapCount: number,
  confirmedAtCount = 0
): boolean {
  return swapCount >= confirmedAtCount + THRASH_GUARD_MAX_SWAPS;
}

export interface FailoverSkipEntry {
  model_id: string;
  model_name: string;
  reason: string;
  cooldown_until: number | null;
}

export interface FailoverSelectionResult {
  candidate: ModelRecord | null;
  skipped: FailoverSkipEntry[];
  earliestCooldownUntil: number | null;
}

export function formatCooldownTimestamp(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function effectiveContextWindow(model: ModelRecord): number {
  return typeof model.context_window === 'number' &&
    Number.isFinite(model.context_window) &&
    model.context_window > 0
    ? model.context_window
    : 16_000;
}

export function earliestCooldownEnd(
  entries: Array<{ cooldown_until?: number | null }>
): number | null {
  let earliest: number | null = null;
  for (const entry of entries) {
    if (typeof entry.cooldown_until === 'number' && Number.isFinite(entry.cooldown_until)) {
      if (earliest === null || entry.cooldown_until < earliest) {
        earliest = entry.cooldown_until;
      }
    }
  }
  return earliest;
}

export interface RunFailedModelEntry {
  reason: string;
  cooldown_until: number | null;
}

export interface SelectFailoverOptions {
  /** Optional check confirming a keyed model actually has a key stored in the local vault. */
  hasModelKey?: (model: ModelRecord) => boolean;
  /** Per-run record of failed/exhausted models so none is retried in a loop until its cooldown ends. */
  runFailedModels?: Record<string, RunFailedModelEntry>;
}

/**
 * Pure helper confirming whether a model has credentials available to be called.
 * Local URLs (e.g. Ollama) are allowed without a key.
 */
export function hasUsableModelKey(
  model: Pick<ModelRecord, 'base_url' | 'has_key'>,
  hasModelKey?: (model: ModelRecord) => boolean,
  fullModel?: ModelRecord
): boolean {
  if (isLocalProviderUrl(model.base_url)) return true;
  if (!model.has_key) return false;
  if (hasModelKey && fullModel) return hasModelKey(fullModel);
  return true;
}

/**
 * Pure failover candidate selector.
 * - When agent.fallback_mode === 'all_models', considers all configured models except the current primary,
 *   prioritizing status === 'active' ahead of expired-cooldown 'exhausted' models.
 * - Otherwise walks agent.fallback_model_ids in order.
 * Skips:
 * - current model
 * - models already tried in this step
 * - models recorded as failed in this run whose cooldown has not ended
 * - models that no longer exist
 * - unusable models (exhausted with active cooldown, including cooldown end time; or error)
 * - models without a usable API key (unless local)
 * - models whose 80% context budget cannot hold minimumContextTokens ("context window too small")
 */
export function selectFailoverCandidate(
  agent: Pick<AgentRecord, 'model_id' | 'fallback_model_ids'> & {
    fallback_mode?: AgentFallbackMode;
  },
  models: ModelRecord[],
  now: number,
  triedModelIds: Iterable<string>,
  minimumContextTokens: number,
  options: SelectFailoverOptions = {}
): FailoverSelectionResult {
  const modelsById = new Map<string, ModelRecord>(models.map((m) => [m.id, m]));
  const triedSet = new Set<string>(triedModelIds);
  const allModelsMode = agent.fallback_mode === 'all_models';
  const skipped: FailoverSkipEntry[] = [];
  const cooldownCandidates: Array<{ cooldown_until: number | null }> = [];

  const candidateIds: string[] = allModelsMode
    ? [...models]
        .filter((m) => m.id !== agent.model_id)
        .sort((a, b) => {
          // Free models first, then other models.
          const freeRank = (m: ModelRecord) => (m.is_free ? 0 : 1);
          const freeDiff = freeRank(a) - freeRank(b);
          if (freeDiff !== 0) return freeDiff;
          // Within each group, prefer 'active' models ahead of expired-cooldown 'exhausted' models.
          const statusRank = (m: ModelRecord) => (m.status === 'active' ? 0 : 1);
          const statusDiff = statusRank(a) - statusRank(b);
          if (statusDiff !== 0) return statusDiff;
          return a.display_name.localeCompare(b.display_name);
        })
        .map((m) => m.id)
    : agent.fallback_model_ids ?? [];

  // Include current model cooldown if applicable when computing earliest recovery
  if (agent.model_id) {
    const current = modelsById.get(agent.model_id);
    if (
      current &&
      current.status === 'exhausted' &&
      current.cooldown_until !== null &&
      current.cooldown_until > now
    ) {
      cooldownCandidates.push({ cooldown_until: current.cooldown_until });
    }
  }

  for (const candidateId of candidateIds) {
    const model = modelsById.get(candidateId);
    if (!model) {
      skipped.push({
        model_id: candidateId,
        model_name: candidateId,
        reason: 'model no longer exists',
        cooldown_until: null,
      });
      continue;
    }

    if (agent.model_id && candidateId === agent.model_id) {
      skipped.push({
        model_id: model.id,
        model_name: model.display_name,
        reason: 'current primary model',
        cooldown_until: null,
      });
      continue;
    }

    if (triedSet.has(candidateId)) {
      skipped.push({
        model_id: model.id,
        model_name: model.display_name,
        reason: 'already tried in this step',
        cooldown_until:
          model.status === 'exhausted' &&
          model.cooldown_until !== null &&
          model.cooldown_until > now
            ? model.cooldown_until
            : null,
      });
      if (
        model.status === 'exhausted' &&
        model.cooldown_until !== null &&
        model.cooldown_until > now
      ) {
        cooldownCandidates.push({ cooldown_until: model.cooldown_until });
      }
      continue;
    }

    const runFail = options.runFailedModels?.[candidateId];
    if (runFail) {
      const cooldownStillActive =
        runFail.cooldown_until !== null && runFail.cooldown_until > now;
      const cooldownExpired =
        runFail.cooldown_until !== null && runFail.cooldown_until <= now;
      if (!cooldownExpired) {
        if (cooldownStillActive && runFail.cooldown_until !== null) {
          cooldownCandidates.push({ cooldown_until: runFail.cooldown_until });
        }
        skipped.push({
          model_id: model.id,
          model_name: model.display_name,
          reason: cooldownStillActive
            ? `failed earlier in this run (cooldown until ${formatCooldownTimestamp(runFail.cooldown_until!)})`
            : `already failed in this run (${runFail.reason.replace(/_/g, ' ')})`,
          cooldown_until: cooldownStillActive ? runFail.cooldown_until : null,
        });
        continue;
      }
    }

    if (model.disabled) {
      skipped.push({
        model_id: model.id,
        model_name: model.display_name,
        reason: 'disabled',
        cooldown_until: null,
      });
      continue;
    }

    if (isModelNonChat(model)) {
      skipped.push({
        model_id: model.id,
        model_name: model.display_name,
        reason: 'not a chat model',
        cooldown_until: null,
      });
      continue;
    }

    if (!isModelUsable(model, now)) {
      const cd =
        model.status === 'exhausted' &&
        model.cooldown_until !== null &&
        model.cooldown_until > now
          ? model.cooldown_until
          : null;
      if (cd !== null) {
        cooldownCandidates.push({ cooldown_until: cd });
      }
      skipped.push({
        model_id: model.id,
        model_name: model.display_name,
        reason:
          model.status === 'exhausted'
            ? cd !== null
              ? `exhausted until ${formatCooldownTimestamp(cd)}`
              : 'exhausted'
            : `status: ${model.status}`,
        cooldown_until: cd,
      });
      continue;
    }

    if (!hasUsableModelKey(model, options.hasModelKey, model)) {
      skipped.push({
        model_id: model.id,
        model_name: model.display_name,
        reason: 'no API key configured',
        cooldown_until: null,
      });
      continue;
    }

    const budgetTokens = Math.floor(effectiveContextWindow(model) * 0.8);
    if (minimumContextTokens > 0 && budgetTokens < minimumContextTokens) {
      skipped.push({
        model_id: model.id,
        model_name: model.display_name,
        reason: 'context window too small',
        cooldown_until: null,
      });
      continue;
    }

    return {
      candidate: model,
      skipped,
      earliestCooldownUntil: earliestCooldownEnd(cooldownCandidates),
    };
  }

  return {
    candidate: null,
    skipped,
    earliestCooldownUntil: earliestCooldownEnd(cooldownCandidates),
  };
}

export function formatSkipReasonsMessage(
  agentName: string,
  primaryErrorMessage: string,
  skipped: FailoverSkipEntry[],
  earliestCooldownUntil: number | null,
  allModelsMode = false
): string {
  const lead = allModelsMode
    ? `All models unavailable for ${agentName}. ${primaryErrorMessage}`
    : `No usable fallback model left for ${agentName}. ${primaryErrorMessage}`;
  const parts: string[] = [lead];
  if (skipped.length > 0) {
    parts.push(
      `Skipped: ${skipped.map((s) => `${s.model_name} (${s.reason})`).join('; ')}.`
    );
  }
  if (earliestCooldownUntil !== null) {
    parts.push(
      `Earliest cooldown ends at ${formatCooldownTimestamp(earliestCooldownUntil)}.`
    );
  }
  return parts.join(' ');
}

export function formatOrchestratorSwapChatNotice(
  fromModelName: string,
  toModelName: string,
  reason: ModelSwapReason,
  detail: string,
  secrets: Array<string | null | undefined> = []
): string {
  const safeDetail = redactSecrets(detail, secrets).trim();
  const reasonLabel = reason.replace(/_/g, ' ');
  return `Switched orchestrator model from ${fromModelName} to ${toModelName}: ${reasonLabel}${safeDetail ? ` (${safeDetail})` : ''}`;
}

export function formatHandoffNotice(input: {
  agentName: string;
  primaryTagName: string | null;
  roundNumber: number | null;
  step: ModelSwapStep;
  previousModelName?: string | null;
}): string {
  const tagText = input.primaryTagName ? ` (${input.primaryTagName})` : '';
  const roundText = input.roundNumber !== null ? `round ${input.roundNumber}` : 'active chat';
  const stepText = input.step.replace(/_/g, ' ');
  const fromText = input.previousModelName ? ` from ${input.previousModelName}` : '';
  return `HANDOFF NOTICE: You are taking over agent ${input.agentName}${tagText}${fromText} mid-run, at ${roundText}, step ${stepText}. Continue the role; do not restart or summarise from scratch.`;
}

/**
 * Returns true if the agent has at least one configured fallback model (or another
 * usable model in All-models mode) that exists in the registry and is currently usable.
 */
export function hasUsableFallbackModel(
  agent: Pick<AgentRecord, 'model_id' | 'fallback_model_ids'> & {
    fallback_mode?: AgentFallbackMode;
  },
  allModels: ModelRecord[],
  now = Date.now(),
  hasModelKey?: (model: ModelRecord) => boolean
): boolean {
  if (agent.fallback_mode === 'all_models') {
    return allModels.some(
      (m) =>
        m.id !== agent.model_id &&
        isModelUsable(m, now) &&
        hasUsableModelKey(m, hasModelKey, m)
    );
  }
  const byId = new Map(allModels.map((m) => [m.id, m]));
  for (const id of agent.fallback_model_ids ?? []) {
    if (id === agent.model_id) continue;
    const model = byId.get(id);
    if (model && isModelUsable(model, now) && hasUsableModelKey(model, hasModelKey, model)) {
      return true;
    }
  }
  return false;
}

export interface AgentModelReadiness {
  ready: boolean;
  model: ModelRecord | null;
  usingFallback: boolean;
  reason: string;
}

/**
 * Single shared readiness check (M-07) used across prerequisites, preview,
 * collaboration loop entry, and Final Output enablement.
 * An agent is ready if its primary model is usable OR it has a usable fallback
 * (either from fallback_model_ids or from another configured model in 'all_models' mode).
 */
export function isAgentModelReady(
  agent: Pick<AgentRecord, 'model_id' | 'fallback_model_ids'> & {
    fallback_mode?: AgentFallbackMode;
  } | null | undefined,
  allModels: ModelRecord[],
  now = Date.now(),
  options: {
    hasModelKey?: (model: ModelRecord) => boolean;
    runFailedModels?: Record<string, RunFailedModelEntry>;
  } = {}
): AgentModelReadiness {
  if (!agent) {
    return { ready: false, model: null, usingFallback: false, reason: 'No slot found' };
  }

  const isFailedInRun = (id: string): boolean => {
    const entry = options.runFailedModels?.[id];
    if (!entry) return false;
    return entry.cooldown_until === null || entry.cooldown_until > now;
  };

  const primary = agent.model_id
    ? allModels.find((m) => m.id === agent.model_id) ?? null
    : null;

  if (
    primary &&
    isModelUsable(primary, now) &&
    !isFailedInRun(primary.id) &&
    hasUsableModelKey(primary, options.hasModelKey, primary)
  ) {
    return {
      ready: true,
      model: primary,
      usingFallback: false,
      reason:
        primary.status === 'exhausted'
          ? `Assigned: ${primary.display_name} (cooldown expired — usable)`
          : `Assigned: ${primary.display_name} (active)`,
    };
  }

  const fallbackPool =
    agent.fallback_mode === 'all_models'
      ? allModels.filter((m) => m.id !== agent.model_id)
      : (agent.fallback_model_ids ?? [])
          .filter((id) => id !== agent.model_id)
          .map((id) => allModels.find((m) => m.id === id))
          .filter((m): m is ModelRecord => Boolean(m));

  const usableFallback = fallbackPool.find(
    (m) => isModelUsable(m, now) && !isFailedInRun(m.id) && hasUsableModelKey(m, options.hasModelKey, m)
  );
  if (usableFallback) {
    return {
      ready: true,
      model: usableFallback,
      usingFallback: true,
      reason: primary
        ? `Primary "${primary.display_name}" unavailable; backup "${usableFallback.display_name}" is ready`
        : `Using backup model "${usableFallback.display_name}"`,
    };
  }

  if (!agent.model_id) {
    return { ready: false, model: null, usingFallback: false, reason: 'No model assigned' };
  }
  if (!primary) {
    return { ready: false, model: null, usingFallback: false, reason: 'Assigned model not found' };
  }
  if (primary.disabled) {
    return {
      ready: false,
      model: primary,
      usingFallback: false,
      reason: `Assigned model "${primary.display_name}" is disabled`,
    };
  }
  if (isModelNonChat(primary)) {
    return {
      ready: false,
      model: primary,
      usingFallback: false,
      reason: `Assigned model "${primary.display_name}" is not a chat model`,
    };
  }
  if (!hasUsableModelKey(primary, options.hasModelKey, primary)) {
    return {
      ready: false,
      model: primary,
      usingFallback: false,
      reason: `Assigned model "${primary.display_name}" has no API key configured`,
    };
  }
  if (primary.status === 'exhausted' && primary.cooldown_until && primary.cooldown_until > now) {
    return {
      ready: false,
      model: primary,
      usingFallback: false,
      reason: `Assigned model "${primary.display_name}" is exhausted (cooldown active)`,
    };
  }
  const primaryRunFail = options.runFailedModels?.[primary.id];
  if (primaryRunFail && isFailedInRun(primary.id)) {
    const cooldownActive =
      primaryRunFail.cooldown_until !== null && primaryRunFail.cooldown_until > now;
    return {
      ready: false,
      model: primary,
      usingFallback: false,
      reason: cooldownActive
        ? `Assigned model "${primary.display_name}" failed earlier in this run (cooldown until ${formatCooldownTimestamp(primaryRunFail.cooldown_until!)})`
        : `Assigned model "${primary.display_name}" failed earlier in this run (${primaryRunFail.reason.replace(/_/g, ' ')})`,
    };
  }
  return {
    ready: false,
    model: primary,
    usingFallback: false,
    reason: `Assigned model "${primary.display_name}" is ${primary.status}`,
  };
}
