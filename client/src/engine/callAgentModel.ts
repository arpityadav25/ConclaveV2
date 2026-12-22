import { changeAgentModel, type ChangeAgentModelDetails } from '@/agents';
import { db } from '@/db';
import type {
  AgentRecord,
  CollabTickerState,
  ModelRecord,
  ModelSwapBriefInfo,
  ModelSwapReason,
  ModelSwapRecord,
  ModelSwapStep,
} from '@/db/types';
import {
  callModel,
  isModelUsable,
  markModelExhausted as defaultMarkModelExhausted,
  parseRetryAfterMs,
  redactSecrets,
} from '@/providers';
import type {
  CallModelResult,
  NormalizedErrorType,
  ProviderMessage,
  ThinkingEffort,
} from '@/providers/types';
import {
  LONG_RETRY_AFTER_MS,
  formatCooldownTimestamp,
  formatSkipReasonsMessage,
  isFailoverErrorType,
  selectFailoverCandidate,
  shouldPauseForThrashGuard,
  shouldRetryBeforeFailover,
  type FailoverSkipEntry,
  type RunFailedModelEntry,
} from './failover';

export const MAX_RETRYABLE_ATTEMPTS = 2;

export interface CallAgentModelHandoff {
  fromModelId: string | null;
  fromModelName: string;
  reason: Exclude<ModelSwapReason, 'manual'>;
  detail: string;
}

export type BuildModelRequestResult =
  | {
      ok: true;
      messages: ProviderMessage[];
      brief?: ModelSwapBriefInfo;
      temperature?: number;
      maxTokens?: number;
    }
  | {
      ok: false;
      error: string;
    };

export interface PendingThrashSwapInfo {
  agent_id: string;
  agent_name: string;
  from_model_id: string | null;
  from_model_name: string;
  to_model_id: string;
  to_model_name: string;
  reason: Exclude<ModelSwapReason, 'manual'>;
  detail: string;
  round: number | null;
  step: ModelSwapStep;
}

export interface SwapCallbackEvent {
  swap: ModelSwapRecord;
  fromModel: ModelRecord | null;
  toModel: ModelRecord;
  reason: Exclude<ModelSwapReason, 'manual'>;
  detail: string;
  brief?: ModelSwapBriefInfo;
}

export interface CallAgentModelDeps {
  loadModels?: () => Promise<ModelRecord[]>;
  invokeModel?: (
    modelId: string,
    messages: ProviderMessage[],
    options: {
      temperature?: number;
      maxTokens?: number;
      thinkingEffort?: ThinkingEffort;
      signal?: AbortSignal;
      onStatus?: (status: string) => void;
      deferRateLimitExhausted?: boolean;
    }
  ) => Promise<CallModelResult>;
  markExhausted?: (
    modelId: string,
    errorType: 'rate_limit' | 'quota_exhausted',
    message: string,
    retryAfter?: string | null,
    now?: number
  ) => Promise<void>;
  hasModelKey?: (model: ModelRecord) => boolean;
  commitSwap?: (
    agentId: string,
    newModelId: string | null,
    reason: ModelSwapReason,
    details: ChangeAgentModelDetails
  ) => Promise<{ agent: AgentRecord; swap: ModelSwapRecord | null }>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean>;
  now?: () => number;
}

export interface CallAgentModelInput {
  agent: AgentRecord;
  initialModel: ModelRecord | null;
  round: number | null;
  step: ModelSwapStep;
  initialHandoff?: CallAgentModelHandoff | null;
  temperature?: number;
  maxTokens?: number;
  thinkingEffort?: ThinkingEffort;
  /** When true (e.g. truncation retries), stay on the same model: never swap, never mark failed/exhausted, never touch thrash guard. */
  disableFailover?: boolean;
  signal?: AbortSignal;
  onStatus?: (status: string) => void;
  onTicker?: (label: string, state: CollabTickerState, options?: { key?: string }) => void;
  secrets?: Array<string | null | undefined>;
  buildRequest: (
    model: ModelRecord,
    handoff: CallAgentModelHandoff | null
  ) => Promise<BuildModelRequestResult> | BuildModelRequestResult;
  getMinimumContextTokens: (
    handoff: CallAgentModelHandoff
  ) => Promise<number> | number;
  /**
   * Re-checks that the run is still 'running' and not stopping before committing any swap.
   */
  canSwapGuard?: () => Promise<boolean> | boolean;
  /**
   * Optional thrash-guard state provider (used inside collaboration runs).
   */
  getSwapState?: () => Promise<{ swapCount: number; confirmedAtCount: number }> | {
    swapCount: number;
    confirmedAtCount: number;
  };
  /** Optional per-run record of failed/exhausted models for loop prevention in All-models mode. */
  getRunFailedModels?: () => Promise<Record<string, RunFailedModelEntry>> | Record<string, RunFailedModelEntry>;
  onModelFailedInRun?: (
    modelId: string,
    entry: RunFailedModelEntry
  ) => Promise<void> | void;
  onSwap?: (event: SwapCallbackEvent) => Promise<void> | void;
  deps?: CallAgentModelDeps;
}

export type CallAgentModelResult =
  | {
      kind: 'ok';
      result: CallModelResult;
      model: ModelRecord;
      agent: AgentRecord;
      handoffUsed: CallAgentModelHandoff | null;
      swapsPerformed: ModelSwapRecord[];
      attemptsUsed: number;
    }
  | {
      kind: 'aborted';
      model: ModelRecord | null;
      agent: AgentRecord;
      swapsPerformed: ModelSwapRecord[];
    }
  | {
      kind: 'failed';
      model: ModelRecord | null;
      agent: AgentRecord;
      error: { type: NormalizedErrorType; message: string };
      swapsPerformed: ModelSwapRecord[];
      attemptsUsed: number;
    }
  | {
      kind: 'all_exhausted';
      model: ModelRecord | null;
      agent: AgentRecord;
      error: { type: NormalizedErrorType; message: string };
      skipped: FailoverSkipEntry[];
      earliestCooldownUntil: number | null;
      swapsPerformed: ModelSwapRecord[];
      attemptsUsed: number;
    }
  | {
      kind: 'thrash_guard';
      model: ModelRecord | null;
      agent: AgentRecord;
      error: { type: NormalizedErrorType; message: string };
      pendingSwap: PendingThrashSwapInfo;
      triedModels?: string[];
      swapsPerformed: ModelSwapRecord[];
      attemptsUsed: number;
    };

function defaultSleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timerFn = typeof window !== 'undefined' ? window.setTimeout : setTimeout;
    const clearFn = typeof window !== 'undefined' ? window.clearTimeout : clearTimeout;
    const onAbort = () => {
      clearFn(timer);
      resolve(false);
    };
    const timer = timerFn(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isAbortError(
  signal: AbortSignal | undefined,
  err: { message?: string } | undefined
): boolean {
  return Boolean(signal?.aborted || err?.message === 'Request cancelled');
}

function reasonFromUnusableModel(model: ModelRecord | null): Exclude<ModelSwapReason, 'manual'> {
  if (model?.status === 'error') return 'auth_error';
  return 'quota_exhausted';
}

function describeUnusableModel(model: ModelRecord | null, now: number): string {
  if (!model) return 'Assigned model no longer exists.';
  if (model.disabled) {
    return `Model "${model.display_name}" is disabled (skipped pre-flight).`;
  }
  if (model.status === 'exhausted') {
    if (model.cooldown_until && model.cooldown_until > now) {
      return `Model "${model.display_name}" is exhausted until ${formatCooldownTimestamp(model.cooldown_until)} (skipped pre-flight).`;
    }
    return `Model "${model.display_name}" is exhausted (skipped pre-flight).`;
  }
  return `Model "${model.display_name}" is in status "${model.status}" (skipped pre-flight).`;
}

/**
 * Unified model call wrapper with pre-flight usability check, bounded retry
 * (max 2 retries for rate_limit/network_error, 0 for quota_exhausted/auth_error),
 * failover candidate selection, thrash guard, atomic model swap recording,
 * handoff brief rebuild on replacement, and secret redaction.
 */
export async function callAgentModel(
  input: CallAgentModelInput
): Promise<CallAgentModelResult> {
  const loadModels = input.deps?.loadModels ?? (() => db.models.toArray());
  const invokeModel = input.deps?.invokeModel ?? callModel;
  const markExhausted = input.deps?.markExhausted ?? defaultMarkModelExhausted;
  const commitSwap = input.deps?.commitSwap ?? changeAgentModel;
  const sleep = input.deps?.sleep ?? defaultSleepAbortable;
  const nowFn = input.deps?.now ?? (() => Date.now());
  const secrets = input.secrets ?? [];

  let currentAgent: AgentRecord = input.agent;
  let currentModel: ModelRecord | null = input.initialModel;
  let activeHandoff: CallAgentModelHandoff | null = input.initialHandoff ?? null;
  const triedModelIds = new Set<string>();
  const triedModelNames: string[] = [];
  const recordTriedModel = (model: ModelRecord | null) => {
    if (!model) return;
    triedModelIds.add(model.id);
    if (!triedModelNames.includes(model.display_name)) {
      triedModelNames.push(model.display_name);
    }
  };
  const swapsPerformed: ModelSwapRecord[] = [];
  let attemptsUsed = 0;

  const isAllModelsMode = () => currentAgent.fallback_mode === 'all_models';
  const hasFallbacks =
    !input.disableFailover &&
    (isAllModelsMode() || (currentAgent.fallback_model_ids ?? []).length > 0);

  const tryFailover = async (
    failureType: NormalizedErrorType,
    rawDetail: string
  ): Promise<
    | {
        action: 'swapped';
        nextModel: ModelRecord;
        nextRequest: Extract<BuildModelRequestResult, { ok: true }>;
        handoff: CallAgentModelHandoff;
      }
    | { action: 'done'; result: CallAgentModelResult }
  > => {
    const safeDetail = redactSecrets(rawDetail, secrets);
    const reason: Exclude<ModelSwapReason, 'manual'> = isFailoverErrorType(failureType)
      ? failureType
      : 'quota_exhausted';

    if (input.signal?.aborted) {
      return {
        action: 'done',
        result: { kind: 'aborted', model: currentModel, agent: currentAgent, swapsPerformed },
      };
    }

    if (input.canSwapGuard) {
      const allowed = await input.canSwapGuard();
      if (!allowed) {
        return {
          action: 'done',
          result: { kind: 'aborted', model: currentModel, agent: currentAgent, swapsPerformed },
        };
      }
    }

    const handoffInfo: CallAgentModelHandoff = {
      fromModelId: currentModel?.id ?? currentAgent.model_id,
      fromModelName:
        currentModel?.display_name ?? (currentAgent.model_id ? currentAgent.model_id : 'Unassigned'),
      reason,
      detail: safeDetail,
    };

    const allModels = await loadModels();
    const minTokens = await input.getMinimumContextTokens(handoffInfo);
    const localTried = new Set<string>(triedModelIds);
    const extraSkipped: FailoverSkipEntry[] = [];
    const runFailedModels = input.getRunFailedModels
      ? await input.getRunFailedModels()
      : undefined;

    while (true) {
      const selection = selectFailoverCandidate(
        currentAgent,
        allModels,
        nowFn(),
        localTried,
        minTokens,
        {
          hasModelKey: input.deps?.hasModelKey,
          runFailedModels,
        }
      );

      if (!selection.candidate) {
        const allSkipped = [...extraSkipped, ...selection.skipped];
        return {
          action: 'done',
          result: {
            kind: 'all_exhausted',
            model: currentModel,
            agent: currentAgent,
            error: {
              type: failureType,
              message: formatSkipReasonsMessage(
                currentAgent.name,
                safeDetail,
                allSkipped,
                selection.earliestCooldownUntil,
                isAllModelsMode()
              ),
            },
            skipped: allSkipped,
            earliestCooldownUntil: selection.earliestCooldownUntil,
            swapsPerformed,
            attemptsUsed,
          },
        };
      }

      const candidate = selection.candidate;

      // Check thrash guard before committing the swap
      if (input.getSwapState) {
        const { swapCount, confirmedAtCount } = await input.getSwapState();
        if (shouldPauseForThrashGuard(swapCount, confirmedAtCount)) {
          const triedSummary =
            triedModelNames.length > 0
              ? ` Models already tried: ${triedModelNames.join(', ')}.`
              : '';
          return {
            action: 'done',
            result: {
              kind: 'thrash_guard',
              model: currentModel,
              agent: currentAgent,
              error: {
                type: failureType,
                message: `Paused after ${swapCount} automatic model swaps in this run to prevent thrashing.${triedSummary} Confirm to allow swapping ${currentAgent.name} from ${handoffInfo.fromModelName} to ${candidate.display_name}.`,
              },
              pendingSwap: {
                agent_id: currentAgent.id,
                agent_name: currentAgent.name,
                from_model_id: handoffInfo.fromModelId,
                from_model_name: handoffInfo.fromModelName,
                to_model_id: candidate.id,
                to_model_name: candidate.display_name,
                reason,
                detail: safeDetail,
                round: input.round,
                step: input.step,
              },
              triedModels: [...triedModelNames],
              swapsPerformed,
              attemptsUsed,
            },
          };
        }
      }

      // Build handoff brief for the replacement model BEFORE committing the swap
      const built = await input.buildRequest(candidate, handoffInfo);
      if (!built.ok) {
        localTried.add(candidate.id);
        triedModelIds.add(candidate.id);
        extraSkipped.push({
          model_id: candidate.id,
          model_name: candidate.display_name,
          reason: 'context window too small',
          cooldown_until: null,
        });
        continue;
      }

      // Re-check guard right before database write
      if (input.canSwapGuard) {
        const allowed = await input.canSwapGuard();
        if (!allowed) {
          return {
            action: 'done',
            result: { kind: 'aborted', model: currentModel, agent: currentAgent, swapsPerformed },
          };
        }
      }

      const { agent: swappedAgent, swap } = await commitSwap(
        currentAgent.id,
        candidate.id,
        reason,
        {
          detail: safeDetail,
          round: input.round,
          step: input.step,
          brief: built.brief,
          secrets,
          at: nowFn(),
        }
      );

      const previousModel = currentModel;
      currentAgent = swappedAgent;
      currentModel = candidate;
      activeHandoff = handoffInfo;

      if (swap) {
        swapsPerformed.push(swap);
        input.onTicker?.(`Switched to ${candidate.display_name}`, 'done');
        await input.onSwap?.({
          swap,
          fromModel: previousModel,
          toModel: candidate,
          reason,
          detail: safeDetail,
          brief: built.brief,
        });
      }

      return {
        action: 'swapped',
        nextModel: candidate,
        nextRequest: built,
        handoff: handoffInfo,
      };
    }
  };

  let prebuiltRequest: Extract<BuildModelRequestResult, { ok: true }> | null = null;

  while (true) {
    if (input.signal?.aborted) {
      return { kind: 'aborted', model: currentModel, agent: currentAgent, swapsPerformed };
    }

    const now = nowFn();

    // Refresh model status from storage before call if not already freshly swapped
    if (currentModel && !prebuiltRequest) {
      const freshModels = await loadModels();
      const fresh = freshModels.find((m) => m.id === currentModel!.id) ?? null;
      currentModel = fresh;
    }

    // Pre-flight check: if assigned model is missing, unusable, or already failed/exhausted in this run
    const preflightRunFailed =
      !input.disableFailover && currentModel && input.getRunFailedModels
        ? (await input.getRunFailedModels())?.[currentModel.id]
        : undefined;
    const preflightRunFailActive = Boolean(
      preflightRunFailed &&
        (preflightRunFailed.cooldown_until === null ||
          preflightRunFailed.cooldown_until > now)
    );
    const modelHardUnusable = !currentModel || !isModelUsable(currentModel, now);

    if (modelHardUnusable || (preflightRunFailActive && hasFallbacks)) {
      if (currentModel && modelHardUnusable) recordTriedModel(currentModel);
      const unusableReason = modelHardUnusable
        ? reasonFromUnusableModel(currentModel)
        : isFailoverErrorType(preflightRunFailed!.reason as NormalizedErrorType)
          ? (preflightRunFailed!.reason as Exclude<ModelSwapReason, 'manual'>)
          : 'quota_exhausted';
      const unusableDetail = modelHardUnusable
        ? describeUnusableModel(currentModel, now)
        : preflightRunFailed!.cooldown_until !== null && preflightRunFailed!.cooldown_until > now
          ? `Model "${currentModel!.display_name}" failed earlier in this run (cooldown until ${formatCooldownTimestamp(preflightRunFailed!.cooldown_until)}).`
          : `Model "${currentModel!.display_name}" already failed in this run (${preflightRunFailed!.reason.replace(/_/g, ' ')}).`;
      const skippedLabel = currentModel
        ? `Skipped ${currentModel.display_name}`
        : 'Assigned model missing';

      if (modelHardUnusable || hasFallbacks) {
        if (!hasFallbacks) {
          input.onStatus?.(`${currentAgent.name}: ${unusableDetail}`);
          input.onTicker?.(skippedLabel, 'problem');
          return {
            kind: 'failed',
            model: currentModel,
            agent: currentAgent,
            error: { type: unusableReason, message: redactSecrets(unusableDetail, secrets) },
            swapsPerformed,
            attemptsUsed,
          };
        }

        const prevTried = currentModel ? triedModelIds.has(currentModel.id) : false;
        if (currentModel) recordTriedModel(currentModel);
        const failRes = await tryFailover(unusableReason, unusableDetail);
        if (failRes.action === 'done') {
          // If the initial model is still usable and only soft-marked without cooldown,
          // use it as a last resort when nothing else is available.
          if (
            !modelHardUnusable &&
            preflightRunFailed?.cooldown_until === null &&
            failRes.result.kind === 'all_exhausted'
          ) {
            if (!prevTried && currentModel) triedModelIds.delete(currentModel.id);
          } else {
            input.onStatus?.(`${currentAgent.name}: ${unusableDetail}`);
            input.onTicker?.(skippedLabel, 'problem');
            return failRes.result;
          }
        } else {
          input.onStatus?.(`${currentAgent.name}: ${unusableDetail}`);
          input.onTicker?.(skippedLabel, 'problem');
          prebuiltRequest = failRes.nextRequest;
          continue;
        }
      }
    }

    if (!currentModel) {
      return {
        kind: 'failed',
        model: null,
        agent: currentAgent,
        error: { type: 'quota_exhausted', message: 'Assigned model no longer exists.' },
        swapsPerformed,
        attemptsUsed,
      };
    }

    const req = prebuiltRequest ?? (await input.buildRequest(currentModel, activeHandoff));
    prebuiltRequest = null;

    if (!req.ok) {
      input.onStatus?.(
        `${currentAgent.name}: context too small on ${currentModel.display_name} — trying backup...`
      );
      input.onTicker?.('Context too small, trying backup', 'problem');
      if (!hasFallbacks) {
        return {
          kind: 'failed',
          model: currentModel,
          agent: currentAgent,
          error: { type: 'bad_request', message: redactSecrets(req.error, secrets) },
          swapsPerformed,
          attemptsUsed,
        };
      }
      recordTriedModel(currentModel);
      const failRes = await tryFailover(
        'quota_exhausted',
        `Prompt exceeds model context window on ${currentModel.display_name}: ${req.error}`
      );
      if (failRes.action === 'done') return failRes.result;
      prebuiltRequest = failRes.nextRequest;
      continue;
    }

    // Invoke with bounded retries strictly for rate_limit and network_error
    let retryAttempt = 0;
    let lastError: { type: NormalizedErrorType; message: string; retryAfter?: string | null } | null = null;
    let succeeded: CallModelResult | null = null;

    while (true) {
      if (input.signal?.aborted) {
        return { kind: 'aborted', model: currentModel, agent: currentAgent, swapsPerformed };
      }

      attemptsUsed += 1;
      const res = await invokeModel(currentModel.id, req.messages, {
        temperature: req.temperature ?? input.temperature,
        maxTokens: req.maxTokens ?? input.maxTokens,
        ...(input.thinkingEffort ? { thinkingEffort: input.thinkingEffort } : {}),
        signal: input.signal,
        onStatus: input.onStatus,
        deferRateLimitExhausted: true,
      });

      if (!res.error) {
        succeeded = res;
        break;
      }

      if (isAbortError(input.signal, res.error)) {
        return { kind: 'aborted', model: currentModel, agent: currentAgent, swapsPerformed };
      }

      lastError = {
        type: res.error.type,
        message: redactSecrets(res.error.message, secrets),
        retryAfter: res.error.retryAfter,
      };

      // H-02: Never retry or fail over on server ACCESS_TOKEN proxy auth errors
      if (res.error.type === 'proxy_auth_error') {
        break;
      }

      // H-03: Honor Retry-After on rate_limit responses.
      // Short (<=10s): wait with a visible 1s countdown ticker and retry the same model.
      // Long (>10s): advance to a fallback immediately (marking exhausted when moving on).
      if (res.error.type === 'rate_limit') {
        const retryAfterMs = parseRetryAfterMs(res.error.retryAfter, nowFn());
        if (retryAfterMs !== null && retryAfterMs > LONG_RETRY_AFTER_MS) {
          input.onStatus?.(
            `${currentAgent.name}: rate limited (${Math.ceil(retryAfterMs / 1000)}s wait) — trying backup...`
          );
          input.onTicker?.(
            `Rate limited (${Math.ceil(retryAfterMs / 1000)}s), trying backup`,
            'waiting',
            { key: `retry-${currentAgent.id}-${currentModel.id}` }
          );
          break;
        }

        if (retryAttempt < MAX_RETRYABLE_ATTEMPTS) {
          retryAttempt += 1;
          const waitMs =
            retryAfterMs !== null && retryAfterMs > 0
              ? retryAfterMs
              : 800 * retryAttempt;
          const tickerKey = `retry-${currentAgent.id}-${currentModel.id}`;
          if (waitMs >= 1000) {
            let remainingMs = waitMs;
            while (remainingMs > 0) {
              const sec = Math.max(1, Math.ceil(remainingMs / 1000));
              input.onStatus?.(
                `Rate limited — waiting ${sec}s to retry (${retryAttempt}/${MAX_RETRYABLE_ATTEMPTS})...`
              );
              input.onTicker?.(`Waiting ${sec}s to retry`, 'waiting', { key: tickerKey });
              const stepMs = Math.min(1000, remainingMs);
              const slept = await sleep(stepMs, input.signal);
              if (!slept) {
                return { kind: 'aborted', model: currentModel, agent: currentAgent, swapsPerformed };
              }
              remainingMs -= stepMs;
            }
          } else {
            input.onStatus?.(
              `Rate limited — retrying (${retryAttempt}/${MAX_RETRYABLE_ATTEMPTS})...`
            );
            input.onTicker?.(
              `Rate limit wait (${retryAttempt}/${MAX_RETRYABLE_ATTEMPTS})`,
              'waiting',
              { key: tickerKey }
            );
            const slept = await sleep(waitMs, input.signal);
            if (!slept) {
              return { kind: 'aborted', model: currentModel, agent: currentAgent, swapsPerformed };
            }
          }
          continue;
        }
        break;
      }

      // Network errors retry up to MAX_RETRYABLE_ATTEMPTS
      if (
        shouldRetryBeforeFailover(res.error.type) &&
        retryAttempt < MAX_RETRYABLE_ATTEMPTS
      ) {
        retryAttempt += 1;
        const backoffMs = 800 * retryAttempt;
        input.onStatus?.(
          `Network issue — retrying (${retryAttempt}/${MAX_RETRYABLE_ATTEMPTS})...`
        );
        input.onTicker?.(
          `Network retry (${retryAttempt}/${MAX_RETRYABLE_ATTEMPTS})`,
          'waiting',
          { key: `retry-${currentAgent.id}-${currentModel.id}` }
        );
        const slept = await sleep(backoffMs, input.signal);
        if (!slept) {
          return { kind: 'aborted', model: currentModel, agent: currentAgent, swapsPerformed };
        }
        continue;
      }

      break;
    }

    if (succeeded) {
      return {
        kind: 'ok',
        result: succeeded,
        model: currentModel,
        agent: currentAgent,
        handoffUsed: activeHandoff,
        swapsPerformed,
        attemptsUsed,
      };
    }

    const err = lastError ?? { type: 'other' as const, message: 'Unknown model failure.' };

    // H-02: Never swap models or record model failure on proxy ACCESS_TOKEN error
    if (err.type === 'proxy_auth_error') {
      return {
        kind: 'failed',
        model: currentModel,
        agent: currentAgent,
        error: { type: 'proxy_auth_error', message: err.message },
        swapsPerformed,
        attemptsUsed,
      };
    }

    // H-03: Only mark rate-limited model 'exhausted' now that retries failed or we are moving on
    // Never mark models failed/exhausted during truncation retries (disableFailover: true).
    if (err.type === 'rate_limit' && !input.disableFailover) {
      await markExhausted(currentModel.id, 'rate_limit', err.message, err.retryAfter, nowFn());
    }

    recordTriedModel(currentModel);

    // Record per-run failure for All-models loop prevention (models return when cooldown ends)
    if (!input.disableFailover && input.onModelFailedInRun && isFailoverErrorType(err.type)) {
      const refreshed = await loadModels();
      const latestRec = refreshed.find((m) => m.id === currentModel!.id);
      const cooldownUntil =
        latestRec?.status === 'exhausted' ? latestRec.cooldown_until : null;
      await input.onModelFailedInRun(currentModel.id, {
        reason: err.type,
        cooldown_until: cooldownUntil,
      });
    }

    // Non-failover errors or no fallbacks configured -> pause with real error
    if (!isFailoverErrorType(err.type) || !hasFallbacks) {
      return {
        kind: 'failed',
        model: currentModel,
        agent: currentAgent,
        error: { type: err.type, message: err.message },
        swapsPerformed,
        attemptsUsed,
      };
    }

    // Automatic failover
    input.onStatus?.(
      `${currentAgent.name}: ${err.type.replace(/_/g, ' ')} on ${currentModel.display_name} — selecting fallback model...`
    );
    input.onTicker?.('Switching to backup model', 'in_progress');
    const failRes = await tryFailover(err.type, err.message);
    if (failRes.action === 'done') return failRes.result;
    prebuiltRequest = failRes.nextRequest;
  }
}
