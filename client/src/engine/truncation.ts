import type {
  AgentRecord,
  CollabTickerState,
  ModelRecord,
  ModelTokenBreakdownEntry,
  ProviderType,
} from '@/db/types';
import {
  formatBudgetExceededLabel,
  geminiRejectsMinimalThinkingLevel,
  isGeminiThoughtOnlyTruncation,
  resolveInitialGeminiThinkingParam,
} from '@/providers/adapters';
import type { ThinkingEffort } from '@/providers/types';
import type { CallAgentModelResult } from './callAgentModel';
import { formatInt } from './depth';
import {
  FINAL_OUTPUT_MAX_TOKENS,
  GEMINI_FINAL_OUTPUT_MAX_TOKENS,
  resolveOutputMaxTokens,
} from './finalOutputLogic';

export const AGENT_TURN_MAX_TOKENS = 1_800;
export const GEMINI_AGENT_TURN_MAX_TOKENS = 8_192;

export const ORCH_UPDATE_MAX_TOKENS = 2_200;
export const GEMINI_ORCH_UPDATE_MAX_TOKENS = 8_192;

export const GEMINI_SUMMARY_MAX_TOKENS = 4_096;

export const MAX_TRUNCATION_RETRIES = 2;

export const GEMINI_MAX_OUTPUT_CAP = 65_536;
export const NON_GEMINI_MAX_OUTPUT_CAP = 16_384;

export type BudgetStepKind = 'agent_turn' | 'orchestrator_update' | 'final_output';

export function getInitialOutputMaxTokens(
  kind: BudgetStepKind,
  model?: { provider_type?: ProviderType; max_output_tokens?: number | null } | null
): number {
  const isGemini = model?.provider_type === 'gemini';
  let requested: number;
  switch (kind) {
    case 'agent_turn':
      requested = isGemini ? GEMINI_AGENT_TURN_MAX_TOKENS : AGENT_TURN_MAX_TOKENS;
      break;
    case 'orchestrator_update':
      requested = isGemini ? GEMINI_ORCH_UPDATE_MAX_TOKENS : ORCH_UPDATE_MAX_TOKENS;
      break;
    case 'final_output':
      requested = isGemini ? GEMINI_FINAL_OUTPUT_MAX_TOKENS : FINAL_OUTPUT_MAX_TOKENS;
      break;
  }
  return resolveOutputMaxTokens(requested, model);
}

/**
 * Computes the escalated output budget for truncation retry `retryIndex` (1-based: 2x, 4x).
 * Always respects `model.max_output_tokens` when set, otherwise a safe provider cap.
 */
export function getEscalatedOutputMaxTokens(
  baseBudget: number,
  retryIndex: number,
  model?: { provider_type?: ProviderType; max_output_tokens?: number | null } | null
): number {
  const safeBase = Number.isFinite(baseBudget) && baseBudget > 0 ? Math.floor(baseBudget) : AGENT_TURN_MAX_TOKENS;
  const multiplier = Math.pow(2, Math.max(1, Math.floor(retryIndex)));
  const scaled = Math.floor(safeBase * multiplier);
  const providerCap =
    model?.provider_type === 'gemini' ? GEMINI_MAX_OUTPUT_CAP : NON_GEMINI_MAX_OUTPUT_CAP;
  const modelLimit =
    typeof model?.max_output_tokens === 'number' &&
    Number.isFinite(model.max_output_tokens) &&
    model.max_output_tokens > 0
      ? Math.floor(model.max_output_tokens)
      : null;
  const effectiveCap = modelLimit !== null ? modelLimit : providerCap;
  return Math.min(scaled, effectiveCap);
}

/**
 * Selects thinking effort for a structured JSON / Final Output attempt on Gemini:
 * - Attempt 0 starts at `'low'`
 * - Retries step down to `'minimal'` (for thinkingLevel models that allow it) or `'off'` (for 2.5 thinkingBudget models).
 * - Models known to reject `'MINIMAL'` stay on `'low'`.
 */
export function getThinkingEffortForAttempt(
  providerType: ProviderType | undefined,
  modelId: string | undefined,
  attemptIndex: number
): ThinkingEffort | undefined {
  if (providerType !== 'gemini') return undefined;
  if (attemptIndex <= 0) return 'low';
  const safeId = modelId ?? '';
  if (resolveInitialGeminiThinkingParam(safeId) === 'thinkingBudget') {
    return 'off';
  }
  if (geminiRejectsMinimalThinkingLevel(safeId)) {
    return 'low';
  }
  return 'minimal';
}

export function appendBreakdownEntry(
  breakdown: ModelTokenBreakdownEntry[],
  model: string,
  tokensIn: number,
  tokensOut: number,
  role: ModelTokenBreakdownEntry['role'],
  tokensThinking = 0
): void {
  if (tokensIn === 0 && tokensOut === 0 && tokensThinking === 0) return;
  const existing = breakdown.find((e) => e.model === model && e.role === role);
  if (existing) {
    existing.tokens_in += tokensIn;
    existing.tokens_out += tokensOut;
    if (tokensThinking > 0) {
      existing.tokens_thinking = (existing.tokens_thinking ?? 0) + tokensThinking;
    }
  } else {
    breakdown.push({
      model,
      tokens_in: tokensIn,
      tokens_out: tokensOut,
      ...(tokensThinking > 0 ? { tokens_thinking: tokensThinking } : {}),
      role,
    });
  }
}

export function buildTruncationPauseMessage(params: {
  stepLabel: string;
  budgetUsed: number;
  tokensOut: number;
  tokensThinking: number;
  thoughtOnly: boolean;
}): string {
  const budgetStr = formatInt(params.budgetUsed);
  const outStr = formatInt(params.tokensOut);
  const thinkStr = formatInt(params.tokensThinking);
  if (params.thoughtOnly) {
    return `Model used its whole budget thinking on ${params.stepLabel} (budget ${budgetStr} tokens, ${outStr} visible output, ${thinkStr} thinking tokens). Raise the model's max output tokens or switch to another model.`;
  }
  const thinkingPart =
    params.tokensThinking > 0 ? `, ${thinkStr} thinking tokens` : '';
  return `${params.stepLabel} hit the token limit before finishing (budget ${budgetStr} tokens, ${outStr} visible output${thinkingPart}).`;
}

export interface TruncationRetryAttemptContext {
  attemptIndex: number; // 0 = initial, 1 = retry 1, 2 = retry 2
  maxTokens: number;
  thinkingEffort: ThinkingEffort | undefined;
  disableFailover: boolean;
  agent: AgentRecord;
  model: ModelRecord | null;
}

export interface ExecuteWithTruncationRetriesInput {
  stepKind: BudgetStepKind;
  stepLabel: string;
  agent: AgentRecord;
  initialModel: ModelRecord | null;
  baseBudget?: number;
  maxRetries?: number;
  allowRetries?: boolean;
  isAborted?: () => boolean;
  onTicker?: (label: string, state: CollabTickerState, options?: { key?: string; setLiveStatus?: boolean }) => void;
  onStatus?: (message: string) => void;
  tickerKey?: string;
  invokeAttempt: (ctx: TruncationRetryAttemptContext) => Promise<CallAgentModelResult>;
}

export type ExecuteWithTruncationRetriesResult =
  | {
      kind: 'ok';
      agent: AgentRecord;
      model: ModelRecord;
      rawText: string;
      tokensIn: number;
      tokensOut: number;
      tokensThinking: number;
      latencyMs: number;
      modelUsedLabel: string;
      wasTruncated: boolean;
      thoughtOnly: boolean;
      budgetUsed: number;
      lastTokensOut: number;
      lastTokensThinking: number;
      retriesUsed: number;
      exhaustedRetries: boolean;
      tokenBreakdown: ModelTokenBreakdownEntry[];
      lastResult: Extract<CallAgentModelResult, { kind: 'ok' }>;
      reasonLabel: string | null;
    }
  | {
      kind: 'aborted';
      tokensIn: number;
      tokensOut: number;
      tokensThinking: number;
      tokenBreakdown: ModelTokenBreakdownEntry[];
    }
  | {
      kind: 'error';
      failure: Exclude<CallAgentModelResult, { kind: 'ok' | 'aborted' }>;
      agent: AgentRecord;
      model: ModelRecord | null;
      tokensIn: number;
      tokensOut: number;
      tokensThinking: number;
      budgetUsed: number;
      retriesUsed: number;
      tokenBreakdown: ModelTokenBreakdownEntry[];
    };

/**
 * Executes a model call with bounded truncation retries (up to 2 retries by default)
 * using escalating output budgets (~2x, 4x, capped) and stepped-down Gemini thinking effort.
 *
 * Truncation is treated strictly as a budget problem, NOT a model failure:
 * retries always pass `disableFailover: true` so they stay on the same model,
 * never swap models, never mark models failed/exhausted, and never advance the thrash guard.
 */
export async function executeWithTruncationRetries(
  input: ExecuteWithTruncationRetriesInput
): Promise<ExecuteWithTruncationRetriesResult> {
  const maxRetries = input.allowRetries === false ? 0 : (input.maxRetries ?? MAX_TRUNCATION_RETRIES);
  let activeAgent = input.agent;
  let activeModel = input.initialModel;

  let totalIn = 0;
  let totalOut = 0;
  let totalThinking = 0;
  let totalLatency = 0;
  const tokenBreakdown: ModelTokenBreakdownEntry[] = [];

  const baseBudget =
    input.baseBudget !== undefined
      ? resolveOutputMaxTokens(input.baseBudget, activeModel)
      : getInitialOutputMaxTokens(input.stepKind, activeModel);

  let currentBudget = baseBudget;
  let currentBaseForEscalation = baseBudget;
  let retriesUsed = 0;

  for (let attemptIndex = 0; attemptIndex <= maxRetries; attemptIndex += 1) {
    if (input.isAborted?.()) {
      return {
        kind: 'aborted',
        tokensIn: totalIn,
        tokensOut: totalOut,
        tokensThinking: totalThinking,
        tokenBreakdown,
      };
    }

    const thinkingEffort = getThinkingEffortForAttempt(
      activeModel?.provider_type,
      activeModel?.model_id,
      attemptIndex
    );
    const disableFailover = attemptIndex > 0;

    if (attemptIndex > 0) {
      retriesUsed = attemptIndex;
      currentBudget = getEscalatedOutputMaxTokens(
        currentBaseForEscalation,
        attemptIndex,
        activeModel
      );
      const retryLabel = `Retrying with more room (${formatInt(currentBudget)} tokens)`;
      input.onStatus?.(
        `${input.stepLabel}: hit token limit — retrying with ${formatInt(currentBudget)} tokens (${attemptIndex}/${maxRetries})...`
      );
      input.onTicker?.(retryLabel, 'waiting', {
        key: input.tickerKey ?? `trunc-retry-${input.stepKind}`,
        setLiveStatus: true,
      });
    }

    const callRes = await input.invokeAttempt({
      attemptIndex,
      maxTokens: currentBudget,
      thinkingEffort,
      disableFailover,
      agent: activeAgent,
      model: activeModel,
    });

    if (callRes.kind === 'aborted' || input.isAborted?.()) {
      return {
        kind: 'aborted',
        tokensIn: totalIn,
        tokensOut: totalOut,
        tokensThinking: totalThinking,
        tokenBreakdown,
      };
    }

    if (callRes.kind !== 'ok') {
      return {
        kind: 'error',
        failure: callRes,
        agent: activeAgent,
        model: callRes.model ?? activeModel,
        tokensIn: totalIn,
        tokensOut: totalOut,
        tokensThinking: totalThinking,
        budgetUsed: currentBudget,
        retriesUsed,
        tokenBreakdown,
      };
    }

    activeAgent = callRes.agent;
    activeModel = callRes.model;

    // If attempt 0 failed over to a different provider (e.g. OpenAI -> Gemini) before succeeding,
    // use the active model's natural base budget for subsequent escalations.
    if (attemptIndex === 0 && input.baseBudget === undefined) {
      currentBaseForEscalation = Math.max(
        currentBudget,
        getInitialOutputMaxTokens(input.stepKind, activeModel)
      );
    }

    const usageIn = callRes.result.usage.inputTokens;
    const usageOut = callRes.result.usage.outputTokens;
    const usageThinking = callRes.result.usage.thinkingTokens ?? 0;

    totalIn += usageIn;
    totalOut += usageOut;
    totalThinking += usageThinking;
    totalLatency += callRes.result.latencyMs;

    appendBreakdownEntry(
      tokenBreakdown,
      callRes.result.modelDisplayName,
      usageIn,
      usageOut,
      'initial',
      usageThinking
    );

    const wasTruncated = Boolean(callRes.result.truncated);
    const thoughtOnly = isGeminiThoughtOnlyTruncation(callRes.result);

    if (!wasTruncated || attemptIndex >= maxRetries) {
      return {
        kind: 'ok',
        agent: activeAgent,
        model: activeModel,
        rawText: callRes.result.text,
        tokensIn: totalIn,
        tokensOut: totalOut,
        tokensThinking: totalThinking,
        latencyMs: totalLatency,
        modelUsedLabel: callRes.result.modelDisplayName,
        wasTruncated,
        thoughtOnly,
        budgetUsed: currentBudget,
        lastTokensOut: usageOut,
        lastTokensThinking: usageThinking,
        retriesUsed,
        exhaustedRetries: wasTruncated && attemptIndex >= maxRetries,
        tokenBreakdown,
        lastResult: callRes,
        reasonLabel: wasTruncated ? formatBudgetExceededLabel(callRes.result) : null,
      };
    }
  }

  // Unreachable, satisfies TypeScript exhaustiveness.
  throw new Error('Truncation retry loop exited unexpectedly.');
}
