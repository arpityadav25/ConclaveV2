import type { ProviderType } from '@/db/types';

export type NormalizedErrorType =
  | 'proxy_auth_error'
  | 'auth_error'
  | 'rate_limit'
  | 'quota_exhausted'
  | 'network_error'
  | 'bad_request'
  | 'other';

export interface ProviderMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type ThinkingEffort = 'default' | 'low' | 'minimal' | 'off';
export type GeminiThinkingParam = 'thinkingLevel' | 'thinkingBudget' | 'none';

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens?: number;
  totalTokens: number;
}

export interface NormalizedProviderError {
  type: NormalizedErrorType;
  message: string;
  status?: number;
  retryAfter?: string | null;
}

export interface CallModelOptions {
  temperature?: number;
  maxTokens?: number;
  thinkingEffort?: ThinkingEffort;
  geminiThinkingParam?: GeminiThinkingParam;
  signal?: AbortSignal;
  onStatus?: (status: string) => void;
  /** When true, HTTP 429 rate_limit responses do not immediately mark the model exhausted. */
  deferRateLimitExhausted?: boolean;
}

export interface CallModelResult {
  text: string;
  usage: TokenUsage;
  error: NormalizedProviderError | null;
  modelId: string;
  modelDisplayName: string;
  latencyMs: number;
  truncated?: boolean;
  stopReason?: string;
}

export interface ProviderPreset {
  id: string;
  label: string;
  providerType: ProviderType;
  baseUrl: string;
  keyOptional: boolean;
  defaultContextWindow: number;
  placeholderModelId: string;
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    providerType: 'openai_compatible',
    baseUrl: 'https://api.openai.com/v1',
    keyOptional: false,
    defaultContextWindow: 128000,
    placeholderModelId: 'gpt-4o-mini',
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    providerType: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    keyOptional: false,
    defaultContextWindow: 200000,
    placeholderModelId: 'claude-3-5-sonnet-20241022',
  },
  {
    id: 'gemini',
    label: 'Gemini',
    providerType: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    keyOptional: false,
    defaultContextWindow: 128000,
    placeholderModelId: 'gemini-2.0-flash',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    providerType: 'openai_compatible',
    baseUrl: 'https://api.deepseek.com',
    keyOptional: false,
    defaultContextWindow: 64000,
    placeholderModelId: 'deepseek-chat',
  },
  {
    id: 'groq',
    label: 'Groq',
    providerType: 'openai_compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    keyOptional: false,
    defaultContextWindow: 32000,
    placeholderModelId: 'llama-3.3-70b-versatile',
  },
  {
    id: 'together',
    label: 'Together',
    providerType: 'openai_compatible',
    baseUrl: 'https://api.together.xyz/v1',
    keyOptional: false,
    defaultContextWindow: 32000,
    placeholderModelId: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
  },
  {
    id: 'mistral',
    label: 'Mistral',
    providerType: 'openai_compatible',
    baseUrl: 'https://api.mistral.ai/v1',
    keyOptional: false,
    defaultContextWindow: 32000,
    placeholderModelId: 'mistral-small-latest',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    providerType: 'openai_compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyOptional: false,
    defaultContextWindow: 32000,
    placeholderModelId: 'openai/gpt-4o-mini',
  },
  {
    id: 'ollama',
    label: 'Ollama (Local)',
    providerType: 'openai_compatible',
    baseUrl: 'http://localhost:11434/v1',
    keyOptional: true,
    defaultContextWindow: 32000,
    placeholderModelId: 'llama3.2',
  },
];

export interface AdaptedRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: unknown;
}
