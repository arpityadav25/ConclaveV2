import { isModelNonChat } from './adapters';
import type { NormalizedErrorType, NormalizedProviderError } from './types';

const BILLING_EXPLICIT_PATTERN =
  /\bbilling\b|out\s+of\s+credits|credit[s]?\s*(exhausted|balance|low)|insufficient\s+balance|payment\s+required|hard\s+limit|plan\s+and\s+billing/i;

const OPENAI_BILLING_QUOTA_PATTERN =
  /exceeded\s+your\s+current\s+quota|insufficient[_\s-]*quota/i;

const USAGE_LIMIT_BODY_PATTERN =
  /free[\s-]*tier|daily|per[\s-]*day|\brpd\b|\btpd\b|requests?\s+per\s+day|tokens?\s+per\s+day|resource[_\s-]*exhausted|quota[_\s-]*exceeded/i;

const RATE_LIMIT_BODY_PATTERN =
  /rate[\s-]*limit|too\s+many\s+requests|\brpm\b|\btpm\b|requests?\s+per\s+minute|tokens?\s+per\s+minute|try\s+again\s+in|retry\s+after/i;

const QUOTA_BODY_PATTERN =
  /insufficient[_\s-]*quota|quota[_\s-]*exceeded|exceeded\s+your\s+current\s+quota|billing|credit[s]?\s*(exhausted|balance|low)|resource[_\s-]*exhausted|out\s+of\s+credits|payment\s+required|free[\s-]*tier|\brpd\b|\btpd\b|requests?\s+per\s+day|tokens?\s+per\s+day/i;

export type LimitReasonCategory =
  | 'rate_limit'
  | 'usage_limit'
  | 'billing'
  | 'invalid_key'
  | 'other';

export interface ParsedModelLimits {
  maxOutputTokens?: number;
  contextWindow?: number;
}

/**
 * Extracts max output token or context window limits reported in provider error
 * messages (e.g. "max_tokens must be less than or equal to 512").
 */
export function parseModelLimitFromError(message: string): ParsedModelLimits {
  const result: ParsedModelLimits = {};
  if (!message) return result;

  const parsePositiveInt = (raw?: string): number | undefined => {
    if (!raw) return undefined;
    const n = Number(raw.replace(/,/g, ''));
    if (!Number.isFinite(n) || n <= 0) return undefined;
    return Math.floor(n);
  };

  // Output token limit patterns
  const outputPatterns: RegExp[] = [
    /max[_\s-]*(?:output[_\s-]*|completion[_\s-]*)?tokens?\s+(?:must\s+be\s+|should\s+be\s+)?(?:less\s+than\s+or\s+equal\s+to|<=|at\s+most|not\s+exceed(?:ing)?|cannot\s+exceed|no\s+more\s+than|under)\s*([\d,]+)/i,
    /max(?:imum)?\s+(?:output|completion)\s+tokens?(?:\s+(?:is|of|limit|allowed|supported))?\s*[:=]?\s*([\d,]+)/i,
    /supports?\s+at\s+most\s+([\d,]+)\s+(?:output|completion)\s+tokens?/i,
    /output\s+token\s+limit(?:\s+(?:is|of))?\s*[:=]?\s*([\d,]+)/i,
    /range\s*\[\s*\d+\s*,\s*([\d,]+)\s*\]/i,
  ];
  for (const pat of outputPatterns) {
    const match = message.match(pat);
    if (match) {
      if (pat === outputPatterns[4] && !/max[_\s-]*(?:output[_\s-]*|completion[_\s-]*)?tokens?/i.test(message)) {
        continue;
      }
      const parsed = parsePositiveInt(match[1]);
      if (parsed !== undefined) {
        result.maxOutputTokens = parsed;
        break;
      }
    }
  }

  // Fallback for "value should be less than or equal to 512" when message mentions max_tokens
  if (
    result.maxOutputTokens === undefined &&
    /max[_\s-]*(?:output[_\s-]*|completion[_\s-]*)?tokens?/i.test(message)
  ) {
    const genericMax = message.match(/(?:less\s+than\s+or\s+equal\s+to|<=|maximum(?:\s+allowed)?(?:\s+is)?)\s*([\d,]+)/i);
    const parsed = parsePositiveInt(genericMax?.[1]);
    if (parsed !== undefined) {
      result.maxOutputTokens = parsed;
    }
  }

  // Context window limit patterns
  const contextPatterns: RegExp[] = [
    /max(?:imum)?\s+context\s+(?:length|window|size)(?:\s+(?:is|of))?\s*[:=]?\s*([\d,]+)/i,
    /context\s+(?:length|window|size)\s+(?:is|of|limit|cannot\s+exceed)\s*[:=]?\s*([\d,]+)/i,
    /input\s+token\s+limit(?:\s+(?:is|of))?\s*[:=]?\s*([\d,]+)/i,
    /model(?:'s)?\s+maximum\s+context\s+length\s+is\s+([\d,]+)/i,
  ];
  for (const pat of contextPatterns) {
    const match = message.match(pat);
    const parsed = parsePositiveInt(match?.[1]);
    if (parsed !== undefined && parsed >= 256) {
      result.contextWindow = parsed;
      break;
    }
  }

  return result;
}

/**
 * Parses a wait duration from a provider error body (e.g. Groq "try again in 12.5s",
 * "try again in 1h2m3s", Gemini `"retryDelay": "35s"`). Returns ms or null.
 */
export function parseRetryWaitFromBodyMs(bodyText: string): number | null {
  if (!bodyText) return null;

  // Gemini structured retryDelay: "35s" or "1.5s"
  const geminiMatch = bodyText.match(/["']?retryDelay["']?\s*[:=]\s*["']?([\d.]+)\s*s["']?/i);
  if (geminiMatch) {
    const sec = Number(geminiMatch[1]);
    if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000);
  }

  // Compound duration like "try again in 1h2m3.5s" or "resets in 4m20s"
  const phraseMatch = bodyText.match(
    /(?:try\s+again\s+in|retry\s+in|resets?\s+in|available\s+again\s+in|wait)\s+((?:\d+(?:\.\d+)?\s*(?:h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)\s*)+)/i
  );
  if (phraseMatch) {
    const durationStr = phraseMatch[1];
    let totalMs = 0;
    const partRe = /(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)/gi;
    let part: RegExpExecArray | null;
    while ((part = partRe.exec(durationStr)) !== null) {
      const value = Number(part[1]);
      if (!Number.isFinite(value) || value < 0) continue;
      const unit = part[2].toLowerCase();
      if (unit.startsWith('h')) totalMs += value * 3_600_000;
      else if (unit.startsWith('m')) totalMs += value * 60_000;
      else totalMs += value * 1_000;
    }
    if (totalMs > 0) return Math.round(totalMs);
  }

  return null;
}

export function formatLocalResetTime(timestampMs: number): string {
  return new Date(timestampMs).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  });
}

/**
 * Classifies a provider error into a clear user-facing limit category so
 * billing is only mentioned when the provider actually reports a billing/credits error.
 */
export function classifyLimitReason(
  rawText: string,
  options: {
    status?: number;
    retryAfterHeader?: string | null;
    cooldownUntilMs?: number | null;
    now?: number;
  } = {}
): {
  category: LimitReasonCategory;
  message: string;
  waitMs: number | null;
  cooldownUntilMs: number | null;
} {
  const now = options.now ?? Date.now();
  const input = (rawText || '').trim();
  const lower = input.toLowerCase();

  // Compute wait duration from header, body, or explicit cooldown timestamp
  const headerWaitMs = parseRetryAfterMs(options.retryAfterHeader, now);
  const bodyWaitMs = parseRetryWaitFromBodyMs(input);
  const explicitWaitMs =
    typeof options.cooldownUntilMs === 'number' && Number.isFinite(options.cooldownUntilMs) && options.cooldownUntilMs > now
      ? options.cooldownUntilMs - now
      : null;
  const waitMs = headerWaitMs ?? bodyWaitMs ?? explicitWaitMs;
  const cooldownUntilMs =
    typeof options.cooldownUntilMs === 'number' && Number.isFinite(options.cooldownUntilMs) && options.cooldownUntilMs > now
      ? options.cooldownUntilMs
      : waitMs !== null && waitMs > 0
        ? now + waitMs
        : null;

  // 1. Invalid key
  if (
    options.status === 401 ||
    options.status === 403 ||
    lower.includes('auth_error') ||
    lower.includes('invalid key') ||
    lower.includes('invalid api key') ||
    lower.includes('invalid_api_key') ||
    lower.includes('incorrect api key') ||
    lower.includes('api key not valid') ||
    lower.includes('authentication_error') ||
    /\b(401|403)\b/.test(lower) ||
    lower.includes('unauthorized') ||
    lower.includes('forbidden')
  ) {
    return {
      category: 'invalid_key',
      message: 'invalid key',
      waitMs: null,
      cooldownUntilMs: null,
    };
  }

  // 2. Daily or free-tier usage limit (check BEFORE generic billing quota words when no explicit billing/credit/402)
  const hasExplicitBilling =
    options.status === 402 ||
    /\b402\b/.test(lower) ||
    BILLING_EXPLICIT_PATTERN.test(input);
  const hasFreeOrDaily =
    /free[\s-]*tier|daily|per[\s-]*day|\brpd\b|\btpd\b|requests?\s+per\s+day|tokens?\s+per\s+day/i.test(input);

  if (hasFreeOrDaily && !hasExplicitBilling) {
    const msg = cooldownUntilMs
      ? `daily or free-tier usage limit reached (available again at ${formatLocalResetTime(cooldownUntilMs)})`
      : 'daily or free-tier usage limit reached';
    return {
      category: 'usage_limit',
      message: msg,
      waitMs,
      cooldownUntilMs,
    };
  }

  // 3. Explicit billing / out of credits
  if (hasExplicitBilling || OPENAI_BILLING_QUOTA_PATTERN.test(input)) {
    return {
      category: 'billing',
      message: 'out of credits or billing problem (check your billing)',
      waitMs,
      cooldownUntilMs,
    };
  }

  // 4. Generic resource_exhausted / quota_exhausted without billing wording -> usage limit
  if (
    lower.includes('quota_exhausted') ||
    USAGE_LIMIT_BODY_PATTERN.test(input)
  ) {
    const msg = cooldownUntilMs
      ? `daily or free-tier usage limit reached (available again at ${formatLocalResetTime(cooldownUntilMs)})`
      : 'daily or free-tier usage limit reached';
    return {
      category: 'usage_limit',
      message: msg,
      waitMs,
      cooldownUntilMs,
    };
  }

  // 5. Rate limit
  if (
    options.status === 429 ||
    lower.includes('rate_limit') ||
    RATE_LIMIT_BODY_PATTERN.test(input) ||
    /\b429\b/.test(lower)
  ) {
    let msg: string;
    if (options.cooldownUntilMs && options.cooldownUntilMs > now && headerWaitMs === null && bodyWaitMs === null) {
      msg = `rate limit (resets at ${formatLocalResetTime(options.cooldownUntilMs)})`;
    } else if (waitMs !== null && waitMs > 0 && waitMs <= 120_000) {
      const secs = Math.max(1, Math.round(waitMs / 1000));
      msg = `rate limit (resets in about ${secs} second${secs === 1 ? '' : 's'})`;
    } else if (cooldownUntilMs) {
      msg = `rate limit (resets at ${formatLocalResetTime(cooldownUntilMs)})`;
    } else {
      msg = 'rate limit (resets shortly)';
    }
    return {
      category: 'rate_limit',
      message: msg,
      waitMs,
      cooldownUntilMs,
    };
  }

  return {
    category: 'other',
    message: input,
    waitMs,
    cooldownUntilMs,
  };
}

export function redactSecrets(input: string, secrets: Array<string | null | undefined>): string {
  let output = input;
  for (const secret of secrets) {
    if (!secret || secret.trim().length < 4) continue;
    const trimmed = secret.trim();
    output = output.split(trimmed).join('[REDACTED]');
  }
  return output;
}

export function extractErrorMessage(bodyText: string, status: number): string {
  const trimmed = bodyText.trim();
  if (!trimmed) {
    return `Provider returned HTTP ${status}.`;
  }
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: string | { message?: string; status?: string };
      message?: string;
      detail?: string;
    };
    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim();
    }
    if (parsed.error && typeof parsed.error === 'object' && parsed.error.message) {
      return String(parsed.error.message).trim();
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      return parsed.message.trim();
    }
    if (typeof parsed.detail === 'string' && parsed.detail.trim()) {
      return parsed.detail.trim();
    }
  } catch {
    // plain text fallback
  }
  return trimmed.slice(0, 400);
}

const PROXY_AUTH_ERROR_PATTERN =
  /access[_\s-]*token\s+is\s+not\s+configured|invalid\s+or\s+missing\s+access\s+token|missing\s+or\s+invalid\s+access\s+token|no\s+server\s+access\s+token|unauthorized\s+proxy/i;

export function isProxyAuthError(status: number, bodyText: string): boolean {
  if (status !== 401 && status !== 403) return false;
  return PROXY_AUTH_ERROR_PATTERN.test(bodyText);
}

export function normalizeHttpError(
  status: number,
  bodyText: string,
  secrets: Array<string | null | undefined> = [],
  retryAfter?: string | null
): NormalizedProviderError {
  const rawMessage = extractErrorMessage(bodyText, status);
  const message = redactSecrets(rawMessage, secrets);

  let type: NormalizedErrorType = 'other';
  if (isProxyAuthError(status, rawMessage) || isProxyAuthError(status, bodyText)) {
    type = 'proxy_auth_error';
  } else if (status === 401 || status === 403) {
    type = 'auth_error';
  } else if (status === 402) {
    type = 'quota_exhausted';
  } else if (status === 429) {
    type = QUOTA_BODY_PATTERN.test(bodyText) ? 'quota_exhausted' : 'rate_limit';
  } else if (status === 413) {
    if (QUOTA_BODY_PATTERN.test(bodyText)) {
      type = 'quota_exhausted';
    } else if (
      RATE_LIMIT_BODY_PATTERN.test(bodyText) ||
      /\btokens?\b|\bcontext\b|\btpm\b|\btpd\b/i.test(bodyText)
    ) {
      type = 'rate_limit';
    } else {
      type = 'bad_request';
    }
  } else if (status === 400) {
    type = 'bad_request';
  } else if (status >= 500 || status === 408) {
    type = 'network_error';
  }

  // If Retry-After header is absent, check whether the body gave a retry duration
  const effectiveRetryAfter =
    retryAfter !== undefined && retryAfter !== null && retryAfter.trim()
      ? retryAfter
      : (() => {
          const bodyWait = parseRetryWaitFromBodyMs(bodyText);
          return bodyWait !== null ? String(Math.max(1, Math.ceil(bodyWait / 1000))) : retryAfter;
        })();

  return {
    type,
    message,
    status,
    ...(effectiveRetryAfter !== undefined ? { retryAfter: effectiveRetryAfter } : {}),
  };
}

/**
 * Parses an HTTP Retry-After header (seconds or HTTP-date) into milliseconds.
 * Returns null if absent or invalid.
 */
export function parseRetryAfterMs(
  retryAfterHeader?: string | null,
  now = Date.now()
): number | null {
  if (!retryAfterHeader) return null;
  const trimmed = retryAfterHeader.trim();
  if (!trimmed) return null;
  const asSeconds = Number(trimmed);
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.round(asSeconds * 1000);
  }
  const asDate = Date.parse(trimmed);
  if (Number.isFinite(asDate)) {
    return Math.max(0, asDate - now);
  }
  return null;
}

export function computeCooldownMs(
  errorType: NormalizedErrorType,
  retryAfterHeader?: string | null,
  now = Date.now(),
  bodyText?: string | null
): number | null {
  if (errorType === 'quota_exhausted') {
    const parsedHeader = parseRetryAfterMs(retryAfterHeader, now);
    if (parsedHeader !== null && parsedHeader > 0) {
      return Math.min(parsedHeader, 24 * 60 * 60 * 1000);
    }
    if (bodyText) {
      const parsedBody = parseRetryWaitFromBodyMs(bodyText);
      if (parsedBody !== null && parsedBody > 0) {
        return Math.min(parsedBody, 24 * 60 * 60 * 1000);
      }
    }
    return 60 * 60 * 1000; // 1 hour default
  }
  if (errorType === 'rate_limit') {
    const parsed = parseRetryAfterMs(retryAfterHeader, now);
    if (parsed !== null && parsed > 0) {
      return Math.min(parsed, 15 * 60 * 1000);
    }
    if (bodyText) {
      const parsedBody = parseRetryWaitFromBodyMs(bodyText);
      if (parsedBody !== null && parsedBody > 0) {
        return Math.min(parsedBody, 15 * 60 * 1000);
      }
    }
    return 60 * 1000; // 1 minute default
  }
  return null;
}

export function isLocalProviderUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

export const WAKEUP_RETRY_WINDOW_MS = 10 * 60 * 1000;

/**
 * Returns true if a model can be used for calls right now.
 * Disabled models are never usable.
 * Exhausted models whose cooldown_until timestamp is in the past are treated as usable.
 */
export function isModelUsable(
  model: {
    status: 'active' | 'exhausted' | 'error';
    cooldown_until: number | null;
    disabled?: boolean;
    model_id?: string | null;
    non_chat?: boolean;
    non_chat_reason?: string | null;
  },
  now = Date.now()
): boolean {
  if (model.disabled) return false;
  if (isModelNonChat(model)) return false;
  if (model.status === 'active') return true;
  if (model.status === 'exhausted' && model.cooldown_until !== null && model.cooldown_until <= now) {
    return true;
  }
  return false;
}

/**
 * Gates the Render free-tier wake-up retry to at most once per 10 minutes
 * per browser session, tracked by the last successful forwarder response.
 */
export function shouldAllowWakeupRetry(state: {
  lastForwardSuccessAt: number | null;
  lastWakeupRetryAt: number | null;
  now: number;
}): boolean {
  if (
    state.lastForwardSuccessAt !== null &&
    state.now - state.lastForwardSuccessAt < WAKEUP_RETRY_WINDOW_MS
  ) {
    return false;
  }
  if (
    state.lastWakeupRetryAt !== null &&
    state.now - state.lastWakeupRetryAt < WAKEUP_RETRY_WINDOW_MS
  ) {
    return false;
  }
  return true;
}

export interface ModelStatusSnapshot {
  status: 'active' | 'exhausted' | 'error';
  cooldown_until: number | null;
  last_error: string | null;
  total_tokens_in: number;
  total_tokens_out: number;
  updated_at: number;
}

export type ModelCallOutcome =
  | {
      ok: true;
      inputTokens: number;
      outputTokens: number;
    }
  | {
      ok: false;
      errorType: NormalizedErrorType;
      message: string;
      retryAfter?: string | null;
      deferRateLimitExhausted?: boolean;
    };

/**
 * Pure transition for updating a model record after a completed request.
 * A late success must never overwrite a newer 'exhausted' or 'error' status
 * recorded after this call started.
 * Proxy ACCESS_TOKEN errors never mark an AI model failed or exhausted.
 */
export function decideModelStatusUpdate(
  latest: ModelStatusSnapshot,
  outcome: ModelCallOutcome,
  callStartedAtMs: number,
  now: number
): Partial<ModelStatusSnapshot> {
  if (outcome.ok) {
    const tokensPatch = {
      total_tokens_in: (latest.total_tokens_in || 0) + outcome.inputTokens,
      total_tokens_out: (latest.total_tokens_out || 0) + outcome.outputTokens,
    };
    const hasNewerNonActiveState =
      (latest.status === 'exhausted' || latest.status === 'error') &&
      (latest.updated_at || 0) > callStartedAtMs;
    if (hasNewerNonActiveState) {
      return tokensPatch;
    }
    return {
      status: 'active',
      cooldown_until: null,
      last_error: null,
      ...tokensPatch,
      updated_at: Math.max(now, latest.updated_at || 0),
    };
  }

  if (outcome.errorType === 'proxy_auth_error') {
    return {};
  }

  if (outcome.errorType === 'rate_limit' && outcome.deferRateLimitExhausted) {
    return {
      last_error: outcome.message,
      updated_at: Math.max(now, latest.updated_at || 0),
    };
  }

  if (outcome.errorType === 'quota_exhausted' || outcome.errorType === 'rate_limit') {
    const cooldownMs = computeCooldownMs(
      outcome.errorType,
      outcome.retryAfter,
      now,
      outcome.message
    );
    return {
      status: 'exhausted',
      cooldown_until: cooldownMs ? now + cooldownMs : null,
      last_error: outcome.message,
      updated_at: Math.max(now, latest.updated_at || 0),
    };
  }
  if (outcome.errorType === 'auth_error') {
    return {
      status: 'error',
      cooldown_until: null,
      last_error: outcome.message,
      updated_at: Math.max(now, latest.updated_at || 0),
    };
  }
  return {
    last_error: outcome.message,
    updated_at: Math.max(now, latest.updated_at || 0),
  };
}

/**
 * Converts raw technical, HTTP, proxy, or parsing error text into a short,
 * calm, plain-English message with a helpful next step.
 */
export function humanizeErrorMessage(
  raw: unknown,
  fallback = 'Something went wrong. Please try again.',
  options: { cooldownUntilMs?: number | null; retryAfterHeader?: string | null; now?: number } = {}
): string {
  const input = (
    typeof raw === 'string'
      ? raw
      : raw instanceof Error
        ? raw.message
        : raw == null
          ? ''
          : String(raw)
  ).trim();
  if (!input) return fallback;

  const lower = input.toLowerCase();

  // Preserve detailed failover exhaustion summaries instead of replacing them with a generic quota/rate-limit line
  if (
    lower.startsWith('all models unavailable') ||
    lower.startsWith('no usable fallback model left')
  ) {
    const cooldownMatch = input.match(/Earliest cooldown ends at ([^.]+)\.?/i);
    const cleaned = input
      .replace(/\b(quota_exhausted|rate_limit|auth_error|network_error)\b/gi, (m) =>
        m.replace(/_/g, ' ')
      )
      .replace(/\s+/g, ' ')
      .trim();
    if (cooldownMatch && lower.startsWith('all models unavailable')) {
      return `All models unavailable, earliest retry at ${cooldownMatch[1]}. ${cleaned
        .replace(/^All models unavailable[^.]*\.\s*/i, '')
        .replace(/Earliest cooldown ends at [^.]+\.?/i, '')
        .trim()}`
        .replace(/\s+/g, ' ')
        .trim();
    }
    return cleaned;
  }

  // Access token / server proxy auth
  if (
    lower.includes('access_token') ||
    lower.includes('access token') ||
    lower.includes('missing or invalid token') ||
    lower.includes('unauthorized proxy')
  ) {
    return "The server access token didn't match. Update it in Settings and try again.";
  }

  // Invalid / rejected API key
  if (
    lower.includes('auth_error') ||
    lower.includes('invalid key') ||
    lower.includes('invalid api key') ||
    lower.includes('invalid_api_key') ||
    lower.includes('incorrect api key') ||
    lower.includes('api key not valid') ||
    lower.includes('authentication_error') ||
    /\b(401|403)\b/.test(lower) ||
    lower.includes('unauthorized') ||
    lower.includes('forbidden')
  ) {
    return 'Invalid key. Double-check your API key and try again.';
  }

  // Daily / free-tier limit, billing, or rate limit (separated cleanly)
  const classified = classifyLimitReason(input, {
    retryAfterHeader: options.retryAfterHeader,
    cooldownUntilMs: options.cooldownUntilMs,
    now: options.now,
  });
  if (classified.category === 'billing') {
    return classified.message;
  }
  if (classified.category === 'usage_limit') {
    return classified.message;
  }
  if (classified.category === 'rate_limit') {
    return classified.message;
  }

  // Timeout
  if (
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('etimedout') ||
    lower.includes('aborted') ||
    /\b(408|504)\b/.test(lower)
  ) {
    return 'That request took too long to respond. Please try again in a moment.';
  }

  // Network / unreachable upstream / server proxy
  if (
    lower.includes('failed to reach upstream') ||
    lower.includes('network_error') ||
    lower.includes('failed to fetch') ||
    lower.includes('fetch failed') ||
    lower.includes('econnrefused') ||
    lower.includes('enotfound') ||
    lower.includes('econnreset') ||
    lower.includes('err_invalid_ip_address') ||
    /\b(502|503)\b/.test(lower)
  ) {
    return "Couldn't connect to the provider right now. Check the provider link and your connection, then try again.";
  }

  // Missing or unsupported model
  if (
    lower.includes('model_not_found') ||
    lower.includes('model not found') ||
    (lower.includes('model') && (lower.includes('does not exist') || lower.includes('not found')))
  ) {
    return "That model wasn't found for your key. Pick another model from the list.";
  }

  // Response format / JSON parsing errors
  if (
    lower.includes('unexpected token') ||
    lower.includes('invalid json') ||
    lower.includes('json parse') ||
    lower.includes('failed to parse')
  ) {
    return 'The reply came back in an unexpected format. Please try again.';
  }

  // Raw Node error codes
  if (/\berr_[a-z0-9_]+\b/i.test(input)) {
    return 'Something went wrong while connecting. Please try again or check Settings.';
  }

  // Missing assigned model
  if (lower.includes('no model is assigned') || lower.includes('no model assigned')) {
    return 'Pick a model first on the Agents page so this helper can reply.';
  }

  // Generic cleanup: strip technical prefixes and raw JSON wrappers
  let cleaned = input
    .replace(/^Validation failed\s*[—-]\s*nothing was saved:\s*/i, '')
    .replace(/^(bad_request|network_error|other|Error|Provider returned HTTP \d+\.?):\s*/i, '')
    .trim();

  if (cleaned.startsWith('{') && cleaned.endsWith('}')) {
    return 'The provider could not complete that request. Please check your settings and try again.';
  }

  if (!cleaned) return fallback;
  return cleaned.length > 220 ? `${cleaned.slice(0, 217).trimEnd()}...` : cleaned;
}
