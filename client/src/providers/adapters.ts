import type { ProviderType } from '@/db/types';
import type {
  AdaptedRequest,
  GeminiThinkingParam,
  NormalizedProviderError,
  ProviderMessage,
  ThinkingEffort,
  TokenUsage,
} from './types';

function stripTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export function buildListModelsRequest(
  providerType: ProviderType,
  baseUrl: string,
  apiKey: string
): AdaptedRequest {
  const base = stripTrailingSlash(baseUrl);
  if (providerType === 'anthropic') {
    const root = base.endsWith('/v1') ? base.slice(0, -3) : base;
    return {
      url: `${root}/v1/models`,
      method: 'GET',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
    };
  }

  if (providerType === 'gemini') {
    const root = base.endsWith('/v1beta') ? base.slice(0, -7) : base;
    return {
      url: `${root}/v1beta/models`,
      method: 'GET',
      headers: {
        'x-goog-api-key': apiKey,
      },
    };
  }

  // openai_compatible (OpenAI, DeepSeek, Groq, Together, Mistral, OpenRouter, Ollama)
  const headers: Record<string, string> = {};
  if (apiKey.trim().length > 0) {
    headers['Authorization'] = `Bearer ${apiKey.trim()}`;
  }
  return {
    url: `${base}/models`,
    method: 'GET',
    headers,
  };
}

export interface DiscoveredModel {
  id: string;
  isNonChat: boolean;
  nonChatReason: string | null;
}

export const NON_CHAT_ID_KEYWORDS = [
  'safeguard',
  'guard',
  'moderation',
  'whisper',
  'tts',
  'embed',
  'rerank',
  'ocr',
  'image',
  'vision-only',
  'classifier',
] as const;

const NON_CHAT_TYPE_PATTERN =
  /\b(embed|embedding|embeddings|rerank|reranker|moderation|guard|safeguard|whisper|audio|transcription|speech|tts|ocr|image|image[-_\s]?generation|vision[-_\s]?only|classifier|classification|safety)\b/i;

const CHAT_CAPABILITY_PATTERN =
  /\b(chat|completion|completions|text[-_\s]?generation|generatecontent|instruct|conversation)\b/i;

function normalizeStringList(value: unknown): string[] {
  if (typeof value === 'string') return [value.trim()].filter(Boolean);
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean);
  }
  return [];
}

/**
 * Detects whether a model is a non-chat model using provider metadata first
 * (type, model_type, capabilities, architecture modalities, Gemini
 * supportedGenerationMethods), then falling back to ID keywords.
 */
export function detectNonChatModel(
  modelId: string,
  metadata?: Record<string, unknown> | null
): { isNonChat: boolean; reason: string | null } {
  if (metadata && typeof metadata === 'object') {
    // 1. Gemini supportedGenerationMethods
    const genMethods = normalizeStringList(metadata.supportedGenerationMethods);
    if (genMethods.length > 0 && !genMethods.includes('generateContent')) {
      return {
        isNonChat: true,
        reason: `Metadata indicates non-chat methods (${genMethods.slice(0, 3).join(', ')})`,
      };
    }

    // 2. Explicit type / model_type / category / task / pipeline_tag fields
    for (const key of ['type', 'model_type', 'category', 'task', 'pipeline_tag']) {
      const val = metadata[key];
      if (typeof val === 'string' && val.trim()) {
        const trimmed = val.trim();
        if (NON_CHAT_TYPE_PATTERN.test(trimmed)) {
          return {
            isNonChat: true,
            reason: `Metadata type is "${trimmed}"`,
          };
        }
      }
    }

    // 3. Capabilities field (array of strings or boolean map)
    const caps = metadata.capabilities;
    if (Array.isArray(caps)) {
      const capList = normalizeStringList(caps);
      if (capList.length > 0) {
        const hasChatCap = capList.some((c) => CHAT_CAPABILITY_PATTERN.test(c));
        const nonChatCap = capList.find((c) => NON_CHAT_TYPE_PATTERN.test(c));
        if (!hasChatCap && nonChatCap) {
          return {
            isNonChat: true,
            reason: `Metadata capabilities (${capList.slice(0, 3).join(', ')}) are non-chat`,
          };
        }
      }
    } else if (caps && typeof caps === 'object') {
      const capObj = caps as Record<string, unknown>;
      const chatFalse =
        capObj.chat === false ||
        capObj.completion === false ||
        capObj.text_generation === false ||
        capObj.completions === false;
      const enabledNonChat = Object.entries(capObj).find(
        ([k, v]) => v === true && NON_CHAT_TYPE_PATTERN.test(k)
      );
      const enabledChat = Object.entries(capObj).some(
        ([k, v]) => v === true && CHAT_CAPABILITY_PATTERN.test(k)
      );
      if (chatFalse && !enabledChat) {
        return {
          isNonChat: true,
          reason: 'Metadata marks chat capability as unsupported',
        };
      }
      if (enabledNonChat && !enabledChat) {
        return {
          isNonChat: true,
          reason: `Metadata capability "${enabledNonChat[0]}" is non-chat`,
        };
      }
    }

    // 4. Architecture output modalities / modality string (e.g. OpenRouter)
    const arch = metadata.architecture;
    if (arch && typeof arch === 'object') {
      const archObj = arch as Record<string, unknown>;
      const outMods = normalizeStringList(archObj.output_modalities);
      if (outMods.length > 0 && !outMods.some((m) => m.toLowerCase() === 'text')) {
        return {
          isNonChat: true,
          reason: `Output modality is ${outMods.join(', ')} (not text)`,
        };
      }
      if (typeof archObj.modality === 'string' && archObj.modality.includes('->')) {
        const rhs = archObj.modality.split('->')[1]?.trim().toLowerCase() ?? '';
        if (rhs && !rhs.includes('text')) {
          return {
            isNonChat: true,
            reason: `Model modality "${archObj.modality.trim()}" does not output text`,
          };
        }
      }
    }
  }

  // 5. Fallback to model ID keywords
  const lowerId = modelId.trim().toLowerCase();
  for (const keyword of NON_CHAT_ID_KEYWORDS) {
    if (lowerId.includes(keyword)) {
      return {
        isNonChat: true,
        reason: `Model ID contains "${keyword}"`,
      };
    }
  }

  return { isNonChat: false, reason: null };
}

/**
 * Checks whether a stored or partial model record should be treated as non-chat.
 */
export function isModelNonChat(model: {
  model_id?: string | null;
  non_chat?: boolean;
  non_chat_reason?: string | null;
}): boolean {
  if (model.non_chat === true) return true;
  if (model.model_id && detectNonChatModel(model.model_id).isNonChat) return true;
  return false;
}

export function parseListModelsDetailed(
  providerType: ProviderType,
  json: unknown
): DiscoveredModel[] {
  if (!json || typeof json !== 'object') return [];
  const obj = json as {
    data?: Array<Record<string, unknown> & { id?: string }>;
    models?: Array<Record<string, unknown> & { name?: string; id?: string; supportedGenerationMethods?: string[] }>;
  };

  const map = new Map<string, DiscoveredModel>();

  if (providerType === 'gemini') {
    const models = Array.isArray(obj.models) ? obj.models : [];
    for (const m of models) {
      const id = String(m.name || m.id || '').replace(/^models\//, '').trim();
      if (!id) continue;
      const check = detectNonChatModel(id, m);
      map.set(id, { id, isNonChat: check.isNonChat, nonChatReason: check.reason });
    }
    return Array.from(map.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  const list = Array.isArray(obj.data) ? obj.data : Array.isArray(obj.models) ? obj.models : [];
  for (const m of list) {
    const id = String(m.id || '').trim();
    if (!id) continue;
    const check = detectNonChatModel(id, m);
    map.set(id, { id, isNonChat: check.isNonChat, nonChatReason: check.reason });
  }
  return Array.from(map.values()).sort((a, b) => a.id.localeCompare(b.id));
}

export function parseListModelsResponse(
  providerType: ProviderType,
  json: unknown
): string[] {
  return parseListModelsDetailed(providerType, json).map((m) => m.id);
}

export const GEMINI_THINKING_BUDGET_LOW = 512;

/**
 * Picks the initial Gemini thinkingConfig parameter style for a model:
 * - Older Gemini 2.5 thinking models accept numeric `thinkingBudget`.
 * - Newer Gemini models (3.x, 4.x, helium, flash-lite, etc.) accept `thinkingLevel`.
 * Any rejection with HTTP 400 is handled dynamically by callModel's per-model fallback.
 */
export function resolveInitialGeminiThinkingParam(modelId: string): Exclude<GeminiThinkingParam, 'none'> {
  if (/gemini-2\.5|2\.5-flash|2\.5-pro/i.test(modelId)) {
    return 'thinkingBudget';
  }
  return 'thinkingLevel';
}

/**
 * Returns true for Gemini models known to reject `thinkingLevel: 'MINIMAL'` with HTTP 400.
 */
export function geminiRejectsMinimalThinkingLevel(modelId: string): boolean {
  return /gemini-4-(neon|hydrogen|argon|carbon)\b/i.test(modelId);
}

/**
 * Builds `generationConfig.thinkingConfig` for Gemini REST `generateContent`.
 * Never sets both `thinkingLevel` and `thinkingBudget` simultaneously.
 */
export function buildGeminiThinkingConfig(
  paramStyle: GeminiThinkingParam,
  effort: ThinkingEffort | undefined
): Record<string, unknown> | null {
  if (paramStyle === 'none' || !effort || effort === 'default') {
    return null;
  }
  if (paramStyle === 'thinkingBudget') {
    return {
      thinkingBudget: effort === 'low' ? GEMINI_THINKING_BUDGET_LOW : 0,
    };
  }
  // REST API enum values for thinkingLevel
  return {
    thinkingLevel: effort === 'low' ? 'LOW' : 'MINIMAL',
  };
}

/**
 * Detects HTTP 400 responses indicating a Gemini model does not support the supplied
 * `thinkingConfig` / `thinkingLevel` / `thinkingBudget` field or value.
 */
export function isGeminiThinkingConfigError(status: number, bodyText: string): boolean {
  if (status !== 400) return false;
  return /thinking(?:_?config|_?level|_?budget)|budget\s+is\s+not\s+supported/i.test(bodyText);
}

/**
 * Detects when a truncated response spent nearly its entire output ceiling on hidden
 * thinking tokens with no or almost no visible output.
 */
export function isGeminiThoughtOnlyTruncation(result: {
  truncated?: boolean;
  text: string;
  usage?: TokenUsage;
}): boolean {
  if (!result.truncated) return false;
  const thinkingTokens = result.usage?.thinkingTokens ?? 0;
  if (thinkingTokens <= 0) return false;
  const trimmedLen = result.text.trim().length;
  const outputTokens = result.usage?.outputTokens ?? 0;
  return trimmedLen === 0 || (outputTokens <= 16 && trimmedLen < 80);
}

/**
 * User-facing reason label for truncated responses.
 */
export function formatBudgetExceededLabel(result: {
  truncated?: boolean;
  text: string;
  usage?: TokenUsage;
}): string {
  if (isGeminiThoughtOnlyTruncation(result)) {
    return 'Model used its whole budget thinking';
  }
  return 'Output hit the token limit before finishing.';
}

/**
 * Formats token usage for Discussion cards, showing thinking tokens separately when > 0.
 */
export function formatTokenUsageSummary(usage: {
  tokensIn: number;
  tokensOut: number;
  tokensThinking?: number;
}): string {
  const thinking = usage.tokensThinking ?? 0;
  if (thinking > 0) {
    return `${usage.tokensIn} in / ${usage.tokensOut} out / ${thinking} thinking`;
  }
  return `${usage.tokensIn} in / ${usage.tokensOut} out`;
}

export function buildCompletionRequest(
  providerType: ProviderType,
  baseUrl: string,
  modelId: string,
  apiKey: string,
  messages: ProviderMessage[],
  options: {
    temperature?: number;
    maxTokens?: number;
    thinkingEffort?: ThinkingEffort;
    geminiThinkingParam?: GeminiThinkingParam;
  } = {}
): AdaptedRequest {
  const base = stripTrailingSlash(baseUrl);
  const maxTokens = options.maxTokens ?? 1024;
  const temperature = options.temperature ?? 0.3;

  if (providerType === 'anthropic') {
    const root = base.endsWith('/v1') ? base.slice(0, -3) : base;
    const systemText = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n')
      .trim();
    const conv = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content,
      }));
    if (conv.length === 0) {
      conv.push({ role: 'user', content: 'Hello.' });
    }

    const body: Record<string, unknown> = {
      model: modelId,
      max_tokens: maxTokens,
      temperature,
      messages: conv,
    };
    if (systemText) {
      body.system = systemText;
    }

    return {
      url: `${root}/v1/messages`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body,
    };
  }

  if (providerType === 'gemini') {
    const root = base.endsWith('/v1beta') ? base.slice(0, -7) : base;
    const safeModel = modelId.replace(/^models\//, '').trim();
    const systemText = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n')
      .trim();
    const contents = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));
    if (contents.length === 0) {
      contents.push({ role: 'user', parts: [{ text: 'Hello.' }] });
    }

    const generationConfig: Record<string, unknown> = {
      temperature,
      maxOutputTokens: maxTokens,
    };
    const thinkingParam = options.geminiThinkingParam ?? resolveInitialGeminiThinkingParam(safeModel);
    const thinkingConfig = buildGeminiThinkingConfig(thinkingParam, options.thinkingEffort);
    if (thinkingConfig) {
      generationConfig.thinkingConfig = thinkingConfig;
    }

    const body: Record<string, unknown> = {
      contents,
      generationConfig,
    };
    if (systemText) {
      body.systemInstruction = { parts: [{ text: systemText }] };
    }

    return {
      url: `${root}/v1beta/models/${encodeURIComponent(safeModel)}:generateContent`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body,
    };
  }

  // openai_compatible
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey.trim().length > 0) {
    headers['Authorization'] = `Bearer ${apiKey.trim()}`;
  }
  return {
    url: `${base}/chat/completions`,
    method: 'POST',
    headers,
    body: {
      model: modelId,
      messages,
      temperature,
      max_tokens: maxTokens,
    },
  };
}

export type ParsedCompletionResult =
  | { ok: true; text: string; usage: TokenUsage; truncated?: boolean; stopReason?: string }
  | { ok: false; error: NormalizedProviderError };

export function parseCompletionResponse(
  providerType: ProviderType,
  json: unknown
): ParsedCompletionResult {
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return {
      ok: false,
      error: { type: 'other', message: 'Provider returned a malformed response payload.' },
    };
  }

  if (providerType === 'anthropic') {
    const data = json as {
      content?: unknown;
      stop_reason?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    if (typeof data.stop_reason === 'string' && /refusal|content[_\s-]?filter|safety/i.test(data.stop_reason)) {
      return {
        ok: false,
        error: {
          type: 'other',
          message: `Response was blocked by safety policy (${data.stop_reason}).`,
        },
      };
    }
    if (!Array.isArray(data.content)) {
      return {
        ok: false,
        error: { type: 'other', message: 'Anthropic response is missing a content array.' },
      };
    }
    const text = (data.content as Array<{ type?: string; text?: string }>)
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text ?? '')
      .join('\n')
      .trim();
    const inputTokens = data.usage?.input_tokens ?? 0;
    const outputTokens = data.usage?.output_tokens ?? 0;
    const truncated = data.stop_reason === 'max_tokens';
    return {
      ok: true,
      text,
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
      ...(truncated ? { truncated: true } : {}),
      ...(typeof data.stop_reason === 'string' ? { stopReason: data.stop_reason } : {}),
    };
  }

  if (providerType === 'gemini') {
    const data = json as {
      candidates?: unknown;
      promptFeedback?: { blockReason?: string };
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        thoughtsTokenCount?: number;
        totalTokenCount?: number;
      };
    };
    const promptBlock = data.promptFeedback?.blockReason;
    if (typeof promptBlock === 'string' && promptBlock && promptBlock !== 'BLOCK_REASON_UNSPECIFIED') {
      return {
        ok: false,
        error: {
          type: 'other',
          message: `Response was blocked by safety filter (${promptBlock}).`,
        },
      };
    }
    if (!Array.isArray(data.candidates)) {
      return {
        ok: false,
        error: { type: 'other', message: 'Gemini response is missing a candidates array.' },
      };
    }
    const first = data.candidates[0] as
      | { finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }
      | undefined;
    if (
      typeof first?.finishReason === 'string' &&
      /safety|block|filter|prohibited|recitation|spii/i.test(first.finishReason)
    ) {
      return {
        ok: false,
        error: {
          type: 'other',
          message: `Response was blocked by safety filter (${first.finishReason}).`,
        },
      };
    }
    const parts = Array.isArray(first?.content?.parts) ? first.content.parts : [];
    const text = parts
      .filter((p) => p?.thought !== true)
      .map((p) => p?.text ?? '')
      .join('')
      .trim();
    const inputTokens = data.usageMetadata?.promptTokenCount ?? 0;
    const outputTokens = data.usageMetadata?.candidatesTokenCount ?? 0;
    const thinkingTokens = data.usageMetadata?.thoughtsTokenCount ?? 0;
    const totalTokens =
      data.usageMetadata?.totalTokenCount ?? inputTokens + outputTokens + thinkingTokens;
    const truncated = first?.finishReason === 'MAX_TOKENS';
    const usage: TokenUsage = {
      inputTokens,
      outputTokens,
      totalTokens,
      ...(thinkingTokens > 0 ? { thinkingTokens } : {}),
    };
    return {
      ok: true,
      text,
      usage,
      ...(truncated ? { truncated: true } : {}),
      ...(typeof first?.finishReason === 'string' ? { stopReason: first.finishReason } : {}),
    };
  }

  // openai_compatible
  const data = json as {
    choices?: unknown;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  };
  if (!Array.isArray(data.choices)) {
    return {
      ok: false,
      error: { type: 'other', message: 'OpenAI-compatible response is missing a choices array.' },
    };
  }
  const first = data.choices[0] as
    | { finish_reason?: string; message?: { content?: string | Array<{ text?: string }> } }
    | undefined;
  if (typeof first?.finish_reason === 'string' && /content[_\s-]?filter|safety/i.test(first.finish_reason)) {
    return {
      ok: false,
      error: {
        type: 'other',
        message: `Response was blocked by content filter (${first.finish_reason}).`,
      },
    };
  }
  const rawContent = first?.message?.content;
  const text =
    typeof rawContent === 'string'
      ? rawContent.trim()
      : Array.isArray(rawContent)
        ? rawContent.map((p) => p?.text ?? '').join('').trim()
        : '';
  const inputTokens = data.usage?.prompt_tokens ?? 0;
  const outputTokens = data.usage?.completion_tokens ?? 0;
  const totalTokens = data.usage?.total_tokens ?? inputTokens + outputTokens;
  const truncated = first?.finish_reason === 'length';
  return {
    ok: true,
    text,
    usage: { inputTokens, outputTokens, totalTokens },
    ...(truncated ? { truncated: true } : {}),
    ...(typeof first?.finish_reason === 'string' ? { stopReason: first.finish_reason } : {}),
  };
}
