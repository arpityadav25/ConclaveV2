import { db } from '@/db';
import type { ProviderType } from '@/db/types';
import {
  getAccessToken,
  getModelKey,
  isCookieSessionAuthenticated,
  isVaultUnlocked,
  notifyAuthInvalidated,
  setCookieSessionAuthenticated,
} from '@/vault';
import {
  buildCompletionRequest,
  buildListModelsRequest,
  detectNonChatModel,
  isGeminiThinkingConfigError,
  isModelNonChat,
  parseCompletionResponse,
  parseListModelsDetailed,
  resolveInitialGeminiThinkingParam,
  type DiscoveredModel,
} from './adapters';
import {
  decideModelStatusUpdate,
  isLocalProviderUrl,
  isModelUsable,
  normalizeHttpError,
  parseModelLimitFromError,
  redactSecrets,
  shouldAllowWakeupRetry,
} from './errors';
import type {
  AdaptedRequest,
  CallModelOptions,
  CallModelResult,
  GeminiThinkingParam,
  NormalizedProviderError,
  ProviderMessage,
} from './types';

const GEMINI_THINKING_CACHE_KEY = 'conclave:gemini-thinking-param-cache:v1';
const geminiThinkingParamCache = new Map<string, GeminiThinkingParam>();
let geminiThinkingCacheLoaded = false;

function loadGeminiThinkingCache(): void {
  if (geminiThinkingCacheLoaded) return;
  geminiThinkingCacheLoaded = true;
  try {
    if (typeof localStorage === 'undefined') return;
    const raw = localStorage.getItem(GEMINI_THINKING_CACHE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return;
    for (const [k, v] of Object.entries(parsed)) {
      if (v === 'thinkingLevel' || v === 'thinkingBudget' || v === 'none') {
        geminiThinkingParamCache.set(k, v);
      }
    }
  } catch {
    // Ignore storage read errors in restricted/non-browser environments.
  }
}

function persistGeminiThinkingCache(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const obj: Record<string, GeminiThinkingParam> = {};
    for (const [k, v] of geminiThinkingParamCache.entries()) {
      obj[k] = v;
    }
    localStorage.setItem(GEMINI_THINKING_CACHE_KEY, JSON.stringify(obj));
  } catch {
    // Ignore storage write errors.
  }
}

export function getGeminiThinkingCacheKey(modelId: string): string {
  return `gemini:${modelId.replace(/^models\//, '').trim().toLowerCase()}`;
}

export function getRememberedGeminiThinkingParam(modelId: string): GeminiThinkingParam | undefined {
  loadGeminiThinkingCache();
  return geminiThinkingParamCache.get(getGeminiThinkingCacheKey(modelId));
}

export function rememberGeminiThinkingParam(modelId: string, param: GeminiThinkingParam): void {
  loadGeminiThinkingCache();
  geminiThinkingParamCache.set(getGeminiThinkingCacheKey(modelId), param);
  persistGeminiThinkingCache();
}

export function clearGeminiThinkingCache(): void {
  geminiThinkingParamCache.clear();
  geminiThinkingCacheLoaded = true;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(GEMINI_THINKING_CACHE_KEY);
    }
  } catch {
    // Ignore.
  }
}

const REQUEST_TIMEOUT_MS = 120_000;
const WAKEUP_HINT_DELAY_MS = 3_500;

let lastForwardSuccessAt: number | null = null;
let lastWakeupRetryAt: number | null = null;

interface TransportResult {
  ok: boolean;
  status: number;
  bodyText: string;
  retryAfter: string | null;
  networkError?: string;
  aborted?: boolean;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function isConclaveProxyAuthResponse(response: Response, bodyText: string): boolean {
  if (response.status !== 401) return false;
  if (response.headers.get('x-conclave-auth') === 'required') return true;
  try {
    const parsed = JSON.parse(bodyText) as { error?: unknown };
    return (
      parsed?.error === 'Unauthorized: invalid or missing access token.' ||
      parsed?.error === 'Unauthorized: ACCESS_TOKEN is not configured on the server.'
    );
  } catch {
    return false;
  }
}

async function sendOnce(
  request: AdaptedRequest,
  accessToken: string | null,
  externalSignal?: AbortSignal,
  onWakeupHint?: () => void
): Promise<TransportResult> {
  const isLocal = isLocalProviderUrl(request.url);
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort('timeout'), REQUEST_TIMEOUT_MS);

  const onExternalAbort = () => controller.abort('cancelled');
  if (externalSignal) {
    if (externalSignal.aborted) {
      window.clearTimeout(timeoutId);
      return {
        ok: false,
        status: 0,
        bodyText: '',
        retryAfter: null,
        aborted: true,
        networkError: 'Request cancelled',
      };
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let wakeupTimer: number | undefined;
  if (!isLocal && onWakeupHint) {
    wakeupTimer = window.setTimeout(onWakeupHint, WAKEUP_HINT_DELAY_MS);
  }

  try {
    let response: Response;
    if (isLocal) {
      response = await fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.method === 'GET' ? undefined : JSON.stringify(request.body),
        signal: controller.signal,
      });
    } else {
      const forwardHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (accessToken && accessToken.trim().length > 0) {
        forwardHeaders['Authorization'] = `Bearer ${accessToken.trim()}`;
      }
      response = await fetch('/api/forward', {
        method: 'POST',
        headers: forwardHeaders,
        credentials: 'same-origin',
        body: JSON.stringify({
          url: request.url,
          method: request.method,
          headers: request.headers,
          body: request.method === 'GET' ? undefined : request.body,
        }),
        signal: controller.signal,
      });
    }

    if (
      !isLocal &&
      response.status > 0 &&
      response.status !== 502 &&
      response.status !== 503 &&
      response.status !== 504
    ) {
      lastForwardSuccessAt = Date.now();
    }

    const bodyText = await response.text();
    if (
      !isLocal &&
      (!accessToken || accessToken.trim().length === 0) &&
      isConclaveProxyAuthResponse(response, bodyText)
    ) {
      setCookieSessionAuthenticated(false);
      notifyAuthInvalidated(
        'Your session expired or browser cookies were blocked. Enter your access token again to continue.'
      );
    }

    return {
      ok: response.ok,
      status: response.status,
      bodyText,
      retryAfter: response.headers.get('retry-after'),
    };
  } catch (err) {
    const isCancelled =
      (controller.signal.aborted && controller.signal.reason === 'cancelled') ||
      Boolean(externalSignal?.aborted);
    if (isCancelled) {
      return {
        ok: false,
        status: 0,
        bodyText: '',
        retryAfter: null,
        aborted: true,
        networkError: 'Request cancelled',
      };
    }
    const isTimeout =
      controller.signal.aborted && controller.signal.reason === 'timeout';
    const message = isTimeout
      ? 'Request timed out after 120 seconds.'
      : isAbortError(err)
        ? 'Request cancelled'
        : err instanceof Error
          ? err.message
          : 'Network request failed.';
    return {
      ok: false,
      status: 0,
      bodyText: '',
      retryAfter: null,
      aborted: isAbortError(err) && !isTimeout ? true : undefined,
      networkError: message,
    };
  } finally {
    window.clearTimeout(timeoutId);
    if (wakeupTimer !== undefined) window.clearTimeout(wakeupTimer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  return new Promise((resolve) => {
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function sendWithRenderWakeupRetry(
  request: AdaptedRequest,
  accessToken: string | null,
  options: { signal?: AbortSignal; onStatus?: (status: string) => void } = {}
): Promise<TransportResult> {
  const isLocal = isLocalProviderUrl(request.url);
  const first = await sendOnce(
    request,
    accessToken,
    options.signal,
    !isLocal ? () => options.onStatus?.('Waking up the server...') : undefined
  );

  if (first.aborted || options.signal?.aborted) {
    return {
      ...first,
      ok: false,
      status: 0,
      aborted: true,
      networkError: 'Request cancelled',
    };
  }

  // Only retry once per 10-minute window for Render free-tier sleep symptoms on forwarded requests.
  const now = Date.now();
  const isWakeupStatus =
    first.status === 0 || first.status === 502 || first.status === 503 || first.status === 504;
  const shouldRetry =
    !isLocal &&
    isWakeupStatus &&
    shouldAllowWakeupRetry({ lastForwardSuccessAt, lastWakeupRetryAt, now });

  if (!shouldRetry) {
    return first;
  }

  lastWakeupRetryAt = now;
  options.onStatus?.('Waking up the server...');
  const completedSleep = await sleepWithAbort(1200, options.signal);
  if (!completedSleep || options.signal?.aborted) {
    return {
      ok: false,
      status: 0,
      bodyText: '',
      retryAfter: null,
      aborted: true,
      networkError: 'Request cancelled',
    };
  }
  return sendOnce(request, accessToken, options.signal);
}

/**
 * Validates a provider configuration BEFORE saving to the registry.
 * This is the pre-save counterpart to callModel(), intentionally sharing the
 * same transport helper (sendWithRenderWakeupRetry / sendOnce) and secret
 * redaction (redactSecrets).
 * Tries the provider's list-models endpoint first; if unsupported (404/405/501),
 * falls back to a 1-token test completion using the supplied model ID.
 */
export const VALIDATION_MAX_TOKENS = 16;

export type ValidateAndDiscoverResult =
  | {
      ok: true;
      models: string[];
      discoveredModels: DiscoveredModel[];
      validatedVia: 'list_models' | 'test_completion';
      learnedMaxOutputTokens?: number | null;
      learnedContextWindow?: number | null;
      isNonChat?: boolean;
      nonChatReason?: string | null;
    }
  | {
      ok: false;
      error: NormalizedProviderError;
      models?: string[];
      discoveredModels?: DiscoveredModel[];
      learnedMaxOutputTokens?: number | null;
      learnedContextWindow?: number | null;
      isNonChat?: boolean;
      nonChatReason?: string | null;
    };

/**
 * Runs a tiny completion validation call (max_tokens: 16).
 * If the provider rejects max_tokens or context length, parses the reported
 * limit so callers can store it instead of failing unnecessarily; retries once
 * if a smaller max_tokens limit was required.
 */
async function runTinyValidationCompletion(
  input: {
    providerType: ProviderType;
    baseUrl: string;
    apiKey: string;
    modelId: string;
  },
  accessToken: string | null,
  secrets: Array<string | null | undefined>,
  options: { onStatus?: (status: string) => void } = {}
): Promise<
  | { ok: true; learnedMaxOutputTokens: number | null; learnedContextWindow: number | null }
  | {
      ok: false;
      error: NormalizedProviderError;
      learnedMaxOutputTokens: number | null;
      learnedContextWindow: number | null;
    }
> {
  const attempt = async (maxTokens: number) => {
    const req = buildCompletionRequest(
      input.providerType,
      input.baseUrl,
      input.modelId,
      input.apiKey,
      [{ role: 'user', content: 'hi' }],
      { maxTokens, temperature: 0 }
    );
    return sendWithRenderWakeupRetry(req, accessToken, options);
  };

  let learnedMaxOutputTokens: number | null = null;
  let learnedContextWindow: number | null = null;

  const firstRes = await attempt(VALIDATION_MAX_TOKENS);
  if (firstRes.ok) {
    return { ok: true, learnedMaxOutputTokens, learnedContextWindow };
  }
  if (firstRes.status === 0) {
    return {
      ok: false,
      error: {
        type: 'network_error',
        message: redactSecrets(firstRes.networkError || 'Failed to connect to provider.', secrets),
      },
      learnedMaxOutputTokens,
      learnedContextWindow,
    };
  }

  const firstError = normalizeHttpError(
    firstRes.status,
    firstRes.bodyText,
    secrets,
    firstRes.retryAfter
  );

  // Extract any max output token or context window limit reported by the provider
  if (firstRes.status === 400 || firstError.type === 'bad_request') {
    const parsedLimits = parseModelLimitFromError(firstError.message);
    if (parsedLimits.maxOutputTokens !== undefined) {
      learnedMaxOutputTokens = parsedLimits.maxOutputTokens;
    }
    if (parsedLimits.contextWindow !== undefined) {
      learnedContextWindow = parsedLimits.contextWindow;
    }

    // If the provider rejected our max_tokens value with a smaller cap, retry once with the clamped value
    if (
      parsedLimits.maxOutputTokens !== undefined &&
      parsedLimits.maxOutputTokens > 0 &&
      parsedLimits.maxOutputTokens < VALIDATION_MAX_TOKENS
    ) {
      options.onStatus?.(
        `Retrying validation with max_tokens=${parsedLimits.maxOutputTokens}...`
      );
      const retryRes = await attempt(parsedLimits.maxOutputTokens);
      if (retryRes.ok) {
        return { ok: true, learnedMaxOutputTokens, learnedContextWindow };
      }
      if (retryRes.status === 0) {
        return {
          ok: false,
          error: {
            type: 'network_error',
            message: redactSecrets(retryRes.networkError || 'Failed to connect to provider.', secrets),
          },
          learnedMaxOutputTokens,
          learnedContextWindow,
        };
      }
      return {
        ok: false,
        error: normalizeHttpError(retryRes.status, retryRes.bodyText, secrets, retryRes.retryAfter),
        learnedMaxOutputTokens,
        learnedContextWindow,
      };
    }
  }

  return {
    ok: false,
    error: firstError,
    learnedMaxOutputTokens,
    learnedContextWindow,
  };
}

/**
 * Validates provider credentials and discovers available models.
 * - Flags non-chat models using provider metadata first, then ID keywords.
 * - When a specific modelId is supplied (and skipCompletionTest is not set),
 *   tests it with a tiny completion request (max_tokens: 16). If the provider
 *   rejects max_tokens/context length, learns the reported limit and retries
 *   when clamped lower.
 */
export async function validateAndDiscoverModels(
  input: {
    providerType: ProviderType;
    baseUrl: string;
    apiKey: string;
    modelId?: string;
  },
  options: { onStatus?: (status: string) => void; skipCompletionTest?: boolean } = {}
): Promise<ValidateAndDiscoverResult> {
  if (!isVaultUnlocked()) {
    return {
      ok: false,
      error: {
        type: 'auth_error',
        message: 'Local key store is still loading. Wait a moment and retry.',
      },
    };
  }

  const accessToken = getAccessToken();
  const hasCookieSession = isCookieSessionAuthenticated();
  const isLocal = isLocalProviderUrl(input.baseUrl);
  if (!isLocal && !hasCookieSession && (!accessToken || accessToken.trim().length === 0)) {
    return {
      ok: false,
      error: {
        type: 'proxy_auth_error',
        message: 'Server access is locked. Sign in with your access token or enter it in Settings.',
      },
    };
  }

  const secrets = [input.apiKey, accessToken];
  const targetModelId = input.modelId?.trim() || '';
  const listReq = buildListModelsRequest(input.providerType, input.baseUrl, input.apiKey);
  const listRes = await sendWithRenderWakeupRetry(listReq, accessToken, options);

  if (listRes.ok) {
    let discoveredDetailed: DiscoveredModel[];
    try {
      const json = JSON.parse(listRes.bodyText);
      discoveredDetailed = parseListModelsDetailed(input.providerType, json);
    } catch {
      return {
        ok: false,
        error: {
          type: 'other',
          message: redactSecrets('Provider returned an unexpected non-JSON model list.', secrets),
        },
      };
    }

    const allIds = discoveredDetailed.map((m) => m.id);
    if (!targetModelId || options.skipCompletionTest) {
      return {
        ok: true,
        models: allIds,
        discoveredModels: discoveredDetailed,
        validatedVia: 'list_models',
      };
    }

    const match = discoveredDetailed.find((m) => m.id === targetModelId);
    const nonChatCheck = match
      ? { isNonChat: match.isNonChat, reason: match.nonChatReason }
      : detectNonChatModel(targetModelId);

    if (nonChatCheck.isNonChat) {
      return {
        ok: true,
        models: allIds,
        discoveredModels: discoveredDetailed,
        validatedVia: 'list_models',
        isNonChat: true,
        nonChatReason: nonChatCheck.reason,
      };
    }

    options.onStatus?.(`Testing ${targetModelId}...`);
    const check = await runTinyValidationCompletion(
      {
        providerType: input.providerType,
        baseUrl: input.baseUrl,
        apiKey: input.apiKey,
        modelId: targetModelId,
      },
      accessToken,
      secrets,
      options
    );
    if (!check.ok) {
      return {
        ok: false,
        error: check.error,
        models: allIds,
        discoveredModels: discoveredDetailed,
        learnedMaxOutputTokens: check.learnedMaxOutputTokens,
        learnedContextWindow: check.learnedContextWindow,
        isNonChat: false,
        nonChatReason: null,
      };
    }
    return {
      ok: true,
      models: allIds,
      discoveredModels: discoveredDetailed,
      validatedVia: 'test_completion',
      learnedMaxOutputTokens: check.learnedMaxOutputTokens,
      learnedContextWindow: check.learnedContextWindow,
      isNonChat: false,
      nonChatReason: null,
    };
  }

  // Fallback to tiny completion ONLY when list-models endpoint is unavailable (404/405/501)
  if ((listRes.status === 404 || listRes.status === 405 || listRes.status === 501) && targetModelId) {
    const nonChatCheck = detectNonChatModel(targetModelId);
    const discoveredSingle: DiscoveredModel = {
      id: targetModelId,
      isNonChat: nonChatCheck.isNonChat,
      nonChatReason: nonChatCheck.reason,
    };
    if (nonChatCheck.isNonChat) {
      return {
        ok: true,
        models: [targetModelId],
        discoveredModels: [discoveredSingle],
        validatedVia: 'test_completion',
        isNonChat: true,
        nonChatReason: nonChatCheck.reason,
      };
    }

    const check = await runTinyValidationCompletion(
      {
        providerType: input.providerType,
        baseUrl: input.baseUrl,
        apiKey: input.apiKey,
        modelId: targetModelId,
      },
      accessToken,
      secrets,
      options
    );
    if (check.ok) {
      return {
        ok: true,
        models: [targetModelId],
        discoveredModels: [discoveredSingle],
        validatedVia: 'test_completion',
        learnedMaxOutputTokens: check.learnedMaxOutputTokens,
        learnedContextWindow: check.learnedContextWindow,
        isNonChat: false,
        nonChatReason: null,
      };
    }
    return {
      ok: false,
      error: check.error,
      models: [targetModelId],
      discoveredModels: [discoveredSingle],
      learnedMaxOutputTokens: check.learnedMaxOutputTokens,
      learnedContextWindow: check.learnedContextWindow,
      isNonChat: false,
      nonChatReason: null,
    };
  }

  if (listRes.status === 0) {
    return {
      ok: false,
      error: {
        type: 'network_error',
        message: redactSecrets(listRes.networkError || 'Failed to connect to provider.', secrets),
      },
    };
  }

  return {
    ok: false,
    error: normalizeHttpError(listRes.status, listRes.bodyText, secrets, listRes.retryAfter),
  };
}

/**
 * The SINGLE function in the entire application that talks to AI providers.
 * All agent test boxes, orchestrator calls, and future review engine rounds
 * must go through callModel().
 */
export async function callModel(
  modelId: string,
  messages: ProviderMessage[],
  options: CallModelOptions = {}
): Promise<CallModelResult> {
  const startedAt = performance.now();
  const emptyUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

  if (!isVaultUnlocked()) {
    return {
      text: '',
      usage: emptyUsage,
      error: {
        type: 'auth_error',
        message: 'Local key store is still loading. Wait a moment and retry.',
      },
      modelId,
      modelDisplayName: modelId,
      latencyMs: Math.round(performance.now() - startedAt),
    };
  }

  if (options.signal?.aborted) {
    return {
      text: '',
      usage: emptyUsage,
      error: { type: 'other', message: 'Request cancelled' },
      modelId,
      modelDisplayName: modelId,
      latencyMs: Math.round(performance.now() - startedAt),
    };
  }

  const record = await db.models.get(modelId);
  if (!record) {
    return {
      text: '',
      usage: emptyUsage,
      error: { type: 'bad_request', message: 'Assigned model no longer exists in the registry.' },
      modelId,
      modelDisplayName: 'Unknown model',
      latencyMs: Math.round(performance.now() - startedAt),
    };
  }

  if (isModelNonChat(record)) {
    return {
      text: '',
      usage: emptyUsage,
      error: {
        type: 'bad_request',
        message: `Not a chat model: "${record.display_name}" cannot be used for chat or agent turns.`,
      },
      modelId: record.id,
      modelDisplayName: record.display_name,
      latencyMs: Math.round(performance.now() - startedAt),
    };
  }

  // Lazily clear a stale "exhausted" status once its cooldown has expired
  if (
    record.status === 'exhausted' &&
    record.cooldown_until !== null &&
    isModelUsable(record, Date.now())
  ) {
    await db.models.update(record.id, {
      status: 'active',
      cooldown_until: null,
      last_error: null,
      updated_at: Date.now(),
    });
    record.status = 'active';
    record.cooldown_until = null;
    record.last_error = null;
  }

  const apiKey = record.has_key ? getModelKey(record.id) ?? '' : '';
  const accessToken = getAccessToken();
  const hasCookieSession = isCookieSessionAuthenticated();
  const isLocal = isLocalProviderUrl(record.base_url);

  if (!isLocal && !hasCookieSession && (!accessToken || accessToken.trim().length === 0)) {
    return {
      text: '',
      usage: emptyUsage,
      error: {
        type: 'proxy_auth_error',
        message: 'Server access is locked. Sign in with your access token or enter it in Settings.',
      },
      modelId: record.id,
      modelDisplayName: record.display_name,
      latencyMs: Math.round(performance.now() - startedAt),
    };
  }

  if (record.has_key && !apiKey) {
    return {
      text: '',
      usage: emptyUsage,
      error: {
        type: 'auth_error',
        message: `No API key is stored locally for "${record.display_name}". Use Replace key.`,
      },
      modelId: record.id,
      modelDisplayName: record.display_name,
      latencyMs: Math.round(performance.now() - startedAt),
    };
  }

  const secrets = [apiKey, accessToken];
  const wantsGeminiThinking =
    record.provider_type === 'gemini' &&
    Boolean(options.thinkingEffort && options.thinkingEffort !== 'default');
  const initialThinkingParam: GeminiThinkingParam | undefined = wantsGeminiThinking
    ? options.geminiThinkingParam ??
      getRememberedGeminiThinkingParam(record.model_id) ??
      resolveInitialGeminiThinkingParam(record.model_id)
    : undefined;

  let req = buildCompletionRequest(
    record.provider_type,
    record.base_url,
    record.model_id,
    apiKey,
    messages,
    {
      temperature: options.temperature,
      maxTokens: options.maxTokens,
      thinkingEffort: options.thinkingEffort,
      geminiThinkingParam: initialThinkingParam,
    }
  );

  const callStartedAtMs = Date.now();
  let res = await sendWithRenderWakeupRetry(req, accessToken, {
    signal: options.signal,
    onStatus: options.onStatus,
  });

  // If Gemini rejects the thinking setting with HTTP 400, retry once without thinkingConfig
  // and remember that per model so it is never re-sent.
  if (
    wantsGeminiThinking &&
    initialThinkingParam &&
    initialThinkingParam !== 'none' &&
    !res.ok &&
    !res.aborted &&
    !options.signal?.aborted &&
    isGeminiThinkingConfigError(res.status, res.bodyText)
  ) {
    rememberGeminiThinkingParam(record.model_id, 'none');
    options.onStatus?.('Model does not support thinking control — retrying without it...');
    req = buildCompletionRequest(
      record.provider_type,
      record.base_url,
      record.model_id,
      apiKey,
      messages,
      {
        temperature: options.temperature,
        maxTokens: options.maxTokens,
        thinkingEffort: options.thinkingEffort,
        geminiThinkingParam: 'none',
      }
    );
    res = await sendWithRenderWakeupRetry(req, accessToken, {
      signal: options.signal,
      onStatus: options.onStatus,
    });
  }

  const latencyMs = Math.round(performance.now() - startedAt);

  if (res.aborted || options.signal?.aborted) {
    return {
      text: '',
      usage: emptyUsage,
      error: { type: 'other', message: 'Request cancelled' },
      modelId: record.id,
      modelDisplayName: record.display_name,
      latencyMs,
    };
  }

  if (!res.ok) {
    const error: NormalizedProviderError =
      res.status === 0
        ? {
            type: 'network_error',
            message: redactSecrets(res.networkError || 'Connection to provider failed.', secrets),
          }
        : normalizeHttpError(res.status, res.bodyText, secrets, res.retryAfter);

    // Update model status and cooldown transactionally without clobbering newer records.
    // Never mark an AI model failed/exhausted for proxy ACCESS_TOKEN errors (H-02).
    if (error.type !== 'proxy_auth_error') {
      const now = Date.now();
      await db.transaction('rw', [db.models], async () => {
        const latest = await db.models.get(record.id);
        if (!latest) return;
        const patch = decideModelStatusUpdate(
          latest,
          {
            ok: false,
            errorType: error.type,
            message: error.message,
            retryAfter: res.retryAfter,
            deferRateLimitExhausted: options.deferRateLimitExhausted,
          },
          callStartedAtMs,
          now
        );
        if (Object.keys(patch).length > 0) {
          await db.models.update(record.id, patch);
        }
      });
    }

    return {
      text: '',
      usage: emptyUsage,
      error,
      modelId: record.id,
      modelDisplayName: record.display_name,
      latencyMs,
    };
  }

  try {
    const json = JSON.parse(res.bodyText);
    const parsed = parseCompletionResponse(record.provider_type, json);
    if (!parsed.ok) {
      return {
        text: '',
        usage: emptyUsage,
        error: {
          type: 'other',
          message: redactSecrets(parsed.error.message, secrets),
        },
        modelId: record.id,
        modelDisplayName: record.display_name,
        latencyMs,
      };
    }

    const now = Date.now();
    await db.transaction('rw', [db.models], async () => {
      const latest = await db.models.get(record.id);
      if (!latest) return;
      const patch = decideModelStatusUpdate(
        latest,
        {
          ok: true,
          inputTokens: parsed.usage.inputTokens,
          outputTokens: parsed.usage.outputTokens + (parsed.usage.thinkingTokens ?? 0),
        },
        callStartedAtMs,
        now
      );
      await db.models.update(record.id, patch);
    });

    return {
      text: redactSecrets(parsed.text, secrets),
      usage: parsed.usage,
      error: null,
      modelId: record.id,
      modelDisplayName: record.display_name,
      latencyMs,
      ...(parsed.truncated ? { truncated: true } : {}),
      ...(parsed.stopReason ? { stopReason: parsed.stopReason } : {}),
    };
  } catch {
    const message = redactSecrets('Provider returned an unexpected non-JSON completion response.', secrets);
    return {
      text: '',
      usage: emptyUsage,
      error: { type: 'other', message },
      modelId: record.id,
      modelDisplayName: record.display_name,
      latencyMs,
    };
  }
}

/**
 * Persists a model's exhausted/cooldown state after rate-limit retries are exhausted
 * or when moving directly to a fallback due to a long Retry-After header (H-03).
 */
export async function markModelExhausted(
  modelId: string,
  errorType: 'rate_limit' | 'quota_exhausted',
  message: string,
  retryAfter?: string | null,
  now = Date.now()
): Promise<void> {
  await db.transaction('rw', [db.models], async () => {
    const latest = await db.models.get(modelId);
    if (!latest) return;
    const patch = decideModelStatusUpdate(
      latest,
      {
        ok: false,
        errorType,
        message,
        retryAfter,
        deferRateLimitExhausted: false,
      },
      now,
      now
    );
    if (Object.keys(patch).length > 0) {
      await db.models.update(modelId, patch);
    }
  });
}
