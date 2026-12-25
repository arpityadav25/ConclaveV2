import { db } from '@/db';
import type { ModelRecord, ProviderType } from '@/db/types';
import { unassignModelFromAllAgents } from '@/agents';
import { deleteModelKey, getModelKey, setModelKey } from '@/vault';
import { validateAndDiscoverModels } from './callModel';
import { computeCooldownMs, humanizeErrorMessage } from './errors';
import { detectNonChatModel } from './adapters';

export {
  NON_CHAT_ID_KEYWORDS,
  buildGeminiThinkingConfig,
  detectNonChatModel,
  formatBudgetExceededLabel,
  formatTokenUsageSummary,
  geminiRejectsMinimalThinkingLevel,
  isGeminiThinkingConfigError,
  isGeminiThoughtOnlyTruncation,
  isModelNonChat,
  parseListModelsDetailed,
  parseListModelsResponse,
  resolveInitialGeminiThinkingParam,
} from './adapters';
export type { DiscoveredModel } from './adapters';
export {
  VALIDATION_MAX_TOKENS,
  callModel,
  clearGeminiThinkingCache,
  getRememberedGeminiThinkingParam,
  markModelExhausted,
  rememberGeminiThinkingParam,
  validateAndDiscoverModels,
} from './callModel';
export type { ValidateAndDiscoverResult } from './callModel';
export { PROVIDER_PRESETS } from './types';
export {
  classifyLimitReason,
  computeCooldownMs,
  decideModelStatusUpdate,
  formatLocalResetTime,
  humanizeErrorMessage,
  isLocalProviderUrl,
  isModelUsable,
  isProxyAuthError,
  normalizeHttpError,
  parseModelLimitFromError,
  parseRetryAfterMs,
  parseRetryWaitFromBodyMs,
  redactSecrets,
} from './errors';
export type { LimitReasonCategory, ParsedModelLimits } from './errors';
export type {
  CallModelOptions,
  CallModelResult,
  GeminiThinkingParam,
  NormalizedErrorType,
  NormalizedProviderError,
  ProviderMessage,
  ProviderPreset,
  ThinkingEffort,
  TokenUsage,
} from './types';

export async function clearExpiredCooldowns(now = Date.now()): Promise<number> {
  const models = await db.models.toArray();
  const stale = models.filter(
    (m) => m.status === 'exhausted' && m.cooldown_until !== null && m.cooldown_until <= now
  );
  if (stale.length === 0) return 0;
  await db.transaction('rw', db.models, async () => {
    for (const m of stale) {
      await db.models.update(m.id, {
        status: 'active',
        cooldown_until: null,
        last_error: null,
        updated_at: now,
      });
    }
  });
  return stale.length;
}

export async function listModels(): Promise<ModelRecord[]> {
  await clearExpiredCooldowns();
  const models = await db.models.toArray();
  return models.sort((a, b) => a.display_name.localeCompare(b.display_name));
}

export async function createModelRecord(input: {
  displayName: string;
  providerType: ProviderType;
  baseUrl: string;
  modelId: string;
  apiKey: string;
  contextWindow: number;
  maxOutputTokens?: number | null;
  isFree?: boolean;
  disabled?: boolean;
  nonChat?: boolean;
  nonChatReason?: string | null;
  status?: ModelRecord['status'];
  cooldownUntil?: number | null;
  lastError?: string | null;
}): Promise<ModelRecord> {
  const id = `model-${crypto.randomUUID()}`;
  const trimmedKey = input.apiKey.trim();
  const hasKey = trimmedKey.length > 0;
  const keyLast4 = hasKey ? await setModelKey(id, trimmedKey) : '';
  const now = Date.now();
  const normalizedMaxOut =
    typeof input.maxOutputTokens === 'number' &&
    Number.isFinite(input.maxOutputTokens) &&
    input.maxOutputTokens > 0
      ? Math.floor(input.maxOutputTokens)
      : null;

  const detected = detectNonChatModel(input.modelId.trim());
  const nonChat = input.nonChat !== undefined ? Boolean(input.nonChat) : detected.isNonChat;
  const nonChatReason =
    input.nonChatReason !== undefined ? input.nonChatReason : detected.reason;
  const lastError = input.lastError?.trim() ? input.lastError.trim() : null;
  const resolvedStatus: ModelRecord['status'] =
    input.status ?? (nonChat || lastError ? 'error' : 'active');

  const record: ModelRecord = {
    id,
    display_name: input.displayName.trim() || input.modelId.trim(),
    provider_type: input.providerType,
    base_url: input.baseUrl.trim().replace(/\/+$/, ''),
    model_id: input.modelId.trim(),
    key_last4: keyLast4,
    has_key: hasKey,
    context_window: Math.max(512, Math.round(input.contextWindow || 32000)),
    max_output_tokens: normalizedMaxOut,
    is_free: Boolean(input.isFree),
    disabled: Boolean(input.disabled),
    non_chat: nonChat,
    non_chat_reason: nonChatReason ?? null,
    status: resolvedStatus,
    cooldown_until: input.cooldownUntil ?? null,
    last_error: lastError,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: now,
    updated_at: now,
  };

  await db.models.put(record);
  return record;
}

export async function updateModelSettings(
  id: string,
  patch: {
    is_free?: boolean;
    disabled?: boolean;
    max_output_tokens?: number | null;
  }
): Promise<ModelRecord> {
  const existing = await db.models.get(id);
  if (!existing) {
    throw new Error('Model not found.');
  }
  let nextMaxOutput = existing.max_output_tokens ?? null;
  if (patch.max_output_tokens !== undefined) {
    nextMaxOutput =
      typeof patch.max_output_tokens === 'number' &&
      Number.isFinite(patch.max_output_tokens) &&
      patch.max_output_tokens > 0
        ? Math.floor(patch.max_output_tokens)
        : null;
  }
  const updated: ModelRecord = {
    ...existing,
    is_free: patch.is_free !== undefined ? Boolean(patch.is_free) : Boolean(existing.is_free),
    disabled: patch.disabled !== undefined ? Boolean(patch.disabled) : Boolean(existing.disabled),
    max_output_tokens: nextMaxOutput,
    updated_at: Date.now(),
  };
  await db.models.put(updated);
  return updated;
}

export async function resetModelTokenUsage(id: string): Promise<ModelRecord> {
  return db.transaction('rw', db.models, async () => {
    const existing = await db.models.get(id);
    if (!existing) {
      throw new Error('Model not found.');
    }
    const updated: ModelRecord = {
      ...existing,
      total_tokens_in: 0,
      total_tokens_out: 0,
      updated_at: Date.now(),
    };
    await db.models.put(updated);
    return updated;
  });
}

export async function replaceModelKey(
  id: string,
  newApiKey: string,
  onStatus?: (status: string) => void
): Promise<{ ok: true; record: ModelRecord } | { ok: false; error: string }> {
  const existing = await db.models.get(id);
  if (!existing) {
    return { ok: false, error: 'Model not found.' };
  }
  const check = await validateAndDiscoverModels(
    {
      providerType: existing.provider_type,
      baseUrl: existing.base_url,
      apiKey: newApiKey.trim(),
      modelId: existing.model_id,
    },
    { onStatus }
  );
  if (!check.ok) {
    const patch: Partial<ModelRecord> = { updated_at: Date.now() };
    if (check.learnedMaxOutputTokens) patch.max_output_tokens = check.learnedMaxOutputTokens;
    if (check.learnedContextWindow) patch.context_window = check.learnedContextWindow;
    if (check.isNonChat !== undefined) {
      patch.non_chat = check.isNonChat;
      patch.non_chat_reason = check.nonChatReason ?? null;
    }
    if (Object.keys(patch).length > 1) {
      await db.models.update(id, patch);
    }
    return { ok: false, error: check.error.message };
  }

  const trimmed = newApiKey.trim();
  const hasKey = trimmed.length > 0;
  const keyLast4 = hasKey ? await setModelKey(id, trimmed) : '';
  if (!hasKey) {
    await deleteModelKey(id);
  }
  const updated: ModelRecord = {
    ...existing,
    has_key: hasKey,
    key_last4: keyLast4,
    max_output_tokens: check.learnedMaxOutputTokens ?? existing.max_output_tokens ?? null,
    context_window: check.learnedContextWindow ?? existing.context_window,
    non_chat: check.isNonChat ?? existing.non_chat ?? false,
    non_chat_reason:
      check.nonChatReason !== undefined ? check.nonChatReason : existing.non_chat_reason ?? null,
    status: check.isNonChat ? 'error' : 'active',
    cooldown_until: null,
    last_error: null,
    updated_at: Date.now(),
  };
  await db.models.put(updated);
  return { ok: true, record: updated };
}

export async function recheckModel(
  id: string,
  onStatus?: (status: string) => void
): Promise<{ ok: true; record: ModelRecord } | { ok: false; error: string }> {
  const existing = await db.models.get(id);
  if (!existing) {
    return { ok: false, error: 'Model not found.' };
  }
  const apiKey = existing.has_key ? getModelKey(existing.id) ?? '' : '';
  if (existing.has_key && !apiKey) {
    const errMsg = 'Stored key could not be read from vault. Use Replace key.';
    await db.models.update(id, {
      status: 'error',
      cooldown_until: null,
      last_error: errMsg,
      updated_at: Date.now(),
    });
    return { ok: false, error: errMsg };
  }
  const check = await validateAndDiscoverModels(
    {
      providerType: existing.provider_type,
      baseUrl: existing.base_url,
      apiKey,
      modelId: existing.model_id,
    },
    { onStatus }
  );
  const now = Date.now();
  if (!check.ok) {
    const isLimitError =
      check.error.type === 'quota_exhausted' || check.error.type === 'rate_limit';
    const cooldownMs = isLimitError
      ? computeCooldownMs(check.error.type, check.error.retryAfter, now, check.error.message)
      : null;
    const cooldownUntil = cooldownMs ? now + cooldownMs : null;
    const displayError = humanizeErrorMessage(check.error.message, undefined, {
      cooldownUntilMs: cooldownUntil,
      retryAfterHeader: check.error.retryAfter,
      now,
    });
    await db.models.update(id, {
      status: isLimitError ? 'exhausted' : 'error',
      cooldown_until: isLimitError ? cooldownUntil : null,
      last_error: displayError,
      ...(check.learnedMaxOutputTokens ? { max_output_tokens: check.learnedMaxOutputTokens } : {}),
      ...(check.learnedContextWindow ? { context_window: check.learnedContextWindow } : {}),
      ...(check.isNonChat !== undefined
        ? { non_chat: check.isNonChat, non_chat_reason: check.nonChatReason ?? null }
        : {}),
      updated_at: now,
    });
    return { ok: false, error: displayError };
  }
  const updated: ModelRecord = {
    ...existing,
    max_output_tokens: check.learnedMaxOutputTokens ?? existing.max_output_tokens ?? null,
    context_window: check.learnedContextWindow ?? existing.context_window,
    non_chat: check.isNonChat ?? existing.non_chat ?? false,
    non_chat_reason:
      check.nonChatReason !== undefined ? check.nonChatReason : existing.non_chat_reason ?? null,
    status: check.isNonChat ? 'error' : 'active',
    cooldown_until: null,
    last_error: null,
    updated_at: now,
  };
  await db.models.put(updated);
  return { ok: true, record: updated };
}

export async function deleteModelAndUnassign(id: string): Promise<void> {
  await unassignModelFromAllAgents(id);
  await deleteModelKey(id);
  await db.models.delete(id);
}
