import type {
  AgentRecord,
  CollabRunRecord,
  FinalOutputMode,
  FinalOutputPartKey,
  FinalOutputRecord,
  LedgerItemRecord,
  ModelRecord,
  RequirementRecord,
  RoundRecord,
} from '@/db/types';
import { callAgentModel, type CallAgentModelDeps, type CallAgentModelInput } from './callAgentModel';
import { resolveContextWindow } from './context';
import type { RunFailedModelEntry } from './failover';
import {
  buildFinalOutputPartContext,
  buildUnresolvedLedgerList,
  computeMinimumFinalOutputTokens,
  findMissingUnresolvedIds,
  formatDeterministicUnresolvedList,
  generateTestFinalOutputPart,
  getFinalOutputPartLabels,
  hasApplicationCodeFence,
  hasPlaceholderText,
  validateGeneratedPartText,
} from './finalOutputLogic';
import {
  buildTruncationPauseMessage,
  executeWithTruncationRetries,
} from './truncation';
import { sanitizeModelOutput } from './untrusted';

export interface GenerateFinalOutputCallbacks {
  onUpdate?: (record: FinalOutputRecord) => Promise<void> | void;
  onStatus?: (message: string) => void;
  onTicker?: CallAgentModelInput['onTicker'];
  onSwap?: CallAgentModelInput['onSwap'];
  canSwapGuard?: CallAgentModelInput['canSwapGuard'];
  getSwapState?: CallAgentModelInput['getSwapState'];
  getRunFailedModels?: () => Promise<Record<string, RunFailedModelEntry>> | Record<string, RunFailedModelEntry>;
  onModelFailedInRun?: (modelId: string, entry: RunFailedModelEntry) => Promise<void> | void;
  signal?: AbortSignal;
}

export interface FinalOutputDeps {
  callAgentModelDeps?: CallAgentModelDeps;
  saveRecord?: (record: FinalOutputRecord) => Promise<void>;
  now?: () => number;
  newId?: () => string;
}

export interface GeneratePartPipelineInput {
  projectName: string;
  orchestrator: AgentRecord;
  orchestratorModel: ModelRecord | null;
  orchestratorPrompt: string;
  approvedReq: RequirementRecord | null;
  ledger: LedgerItemRecord[];
  rounds: RoundRecord[];
  runState: CollabRunRecord;
  testMode: boolean;
  part: FinalOutputPartKey;
  mode?: FinalOutputMode;
  architectureDraft?: string;
  unresolvedDraft?: string;
  callbacks?: GenerateFinalOutputCallbacks;
  deps?: FinalOutputDeps;
}

export type GeneratePartPipelineResult =
  | {
      ok: true;
      text: string;
      modelUsed: string;
      fallbackIds: string[];
      warnings: string[];
      truncated?: boolean;
      agent?: AgentRecord;
      model?: ModelRecord;
    }
  | {
      ok: false;
      error: string;
      modelUsed?: string;
      cancelled?: boolean;
      truncated?: boolean;
      agent?: AgentRecord;
      model?: ModelRecord | null;
    };

export const TRUNCATION_WARNING_TEXT =
  'This section hit the token limit and may be incomplete. You can rewrite it below.';

/**
 * Generates one section of the final output through callAgentModel() (with
 * explicit maxTokens budget, truncation detection, swap/guard/ticker hooks,
 * non-empty validation, 1 retry on empty/malformed output, and deterministic
 * unresolved-ID check + 1 retry + fallback register for Part 2/3).
 * Pure of Dexie and @seed imports so unit tests can exercise retry/fallback directly in Node.
 */
export async function generateSingleFinalOutputPart(
  input: GeneratePartPipelineInput
): Promise<GeneratePartPipelineResult> {
  const mode: FinalOutputMode = input.mode ?? 'software_build';
  const partLabels = getFinalOutputPartLabels(mode);
  const unresolvedItems = buildUnresolvedLedgerList(input.ledger);
  const unresolvedIds = unresolvedItems.map((i) => i.id);
  const partLabel = partLabels[input.part];

  const testModel: ModelRecord = input.orchestratorModel ?? {
    id: 'test-standin-orchestrator',
    display_name: 'Test stand-in',
    provider_type: 'openai_compatible',
    base_url: 'https://test-standin.local',
    model_id: 'standin-v1',
    key_last4: '',
    has_key: false,
    context_window: 32_000,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 0,
    updated_at: 0,
  };

  let missingIdsRetry: string[] | undefined;
  let qualityRetryReasons: string[] | undefined;
  let lastModelName = testModel.display_name;
  let activeAgent = input.orchestrator;
  let activeModel: ModelRecord | null = input.testMode ? testModel : input.orchestratorModel;

  const effectiveDeps: CallAgentModelDeps = input.testMode
    ? {
        loadModels: async () => [testModel],
        invokeModel: async () => {
          const text = generateTestFinalOutputPart({
            part: input.part,
            mode,
            endReason: input.runState.end_reason,
            projectName: input.projectName,
            approvedReq: input.approvedReq,
            ledger: input.ledger,
            rounds: input.rounds,
            maxRounds: input.runState.max_rounds,
          });
          return {
            text,
            usage: {
              inputTokens: 120,
              outputTokens: Math.max(80, Math.ceil(text.length / 4)),
              totalTokens: 120 + Math.max(80, Math.ceil(text.length / 4)),
            },
            modelId: testModel.id,
            modelDisplayName: testModel.display_name,
            latencyMs: 5,
            error: null,
          };
        },
        ...(input.deps?.callAgentModelDeps ?? {}),
      }
    : input.deps?.callAgentModelDeps ?? {};

  const maxAttempts = 2;
  let lastValidationError = '';

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (input.callbacks?.signal?.aborted) {
      return { ok: false, error: 'Generation cancelled.', cancelled: true, agent: activeAgent, model: activeModel };
    }

    const retryReasons: string[] = [];
    if (missingIdsRetry?.length) {
      retryReasons.push(`missing IDs: ${missingIdsRetry.join(', ')}`);
    }
    if (qualityRetryReasons?.length) {
      retryReasons.push(...qualityRetryReasons);
    }

    input.callbacks?.onStatus?.(
      attempt === 1
        ? `Generating ${partLabel}...`
        : `Retrying ${partLabel} (${retryReasons.length > 0 ? retryReasons.join('; ') : 'previous response was empty'})...`
    );

    const retryOutcome = await executeWithTruncationRetries({
      stepKind: 'final_output',
      stepLabel: partLabel,
      agent: activeAgent,
      initialModel: activeModel,
      allowRetries: !input.testMode,
      isAborted: () => Boolean(input.callbacks?.signal?.aborted),
      onStatus: input.callbacks?.onStatus,
      onTicker: input.callbacks?.onTicker,
      tickerKey: `trunc-${input.part}-${attempt}`,
      invokeAttempt: async ({ maxTokens, thinkingEffort, disableFailover, agent: attemptAgent, model: attemptModel }) =>
        callAgentModel({
          agent: attemptAgent,
          initialModel: attemptModel,
          round: input.runState.current_round || null,
          step: 'final_output',
          maxTokens,
          thinkingEffort,
          disableFailover,
          signal: input.callbacks?.signal,
          onStatus: input.callbacks?.onStatus,
          onTicker: input.callbacks?.onTicker,
          canSwapGuard: disableFailover ? undefined : input.callbacks?.canSwapGuard,
          getSwapState: disableFailover ? undefined : input.callbacks?.getSwapState,
          getRunFailedModels: disableFailover ? undefined : input.callbacks?.getRunFailedModels,
          onModelFailedInRun: disableFailover ? undefined : input.callbacks?.onModelFailedInRun,
          onSwap: async (event) => {
            activeAgent =
              event.swap.agent_id === activeAgent.id
                ? { ...activeAgent, model_id: event.toModel.id }
                : activeAgent;
            activeModel = event.toModel;
            await input.callbacks?.onSwap?.(event);
          },
          deps: effectiveDeps,
          getMinimumContextTokens: () =>
            computeMinimumFinalOutputTokens({
              part: input.part,
              mode,
              orchestrator: activeAgent,
              orchestratorPrompt: input.orchestratorPrompt,
              projectName: input.projectName,
              approvedReq: input.approvedReq,
              ledger: input.ledger,
              rounds: input.rounds,
              runState: input.runState,
              missingIdsRetry,
              qualityRetryReasons,
            }),
          buildRequest: (model, handoff) => {
            const ctx = buildFinalOutputPartContext({
              part: input.part,
              mode,
              orchestrator: activeAgent,
              orchestratorPrompt: input.orchestratorPrompt,
              projectName: input.projectName,
              approvedReq: input.approvedReq,
              ledger: input.ledger,
              rounds: input.rounds,
              runState: input.runState,
              architectureDraft: input.architectureDraft,
              unresolvedDraft: input.unresolvedDraft,
              contextWindow: resolveContextWindow(model, input.testMode),
              missingIdsRetry,
              qualityRetryReasons,
              handoff: handoff ? { previousModelName: handoff.fromModelName } : null,
            });
            if (!ctx.ok) {
              return { ok: false, error: ctx.error };
            }
            return { ok: true, messages: ctx.messages, brief: ctx.brief };
          },
        }),
    });

    if (retryOutcome.kind !== 'ok') {
      if (retryOutcome.kind === 'aborted') {
        return {
          ok: false,
          error: 'Generation cancelled.',
          cancelled: true,
          agent: activeAgent,
          model: activeModel,
        };
      }
      return {
        ok: false,
        error: retryOutcome.failure.error.message,
        modelUsed: retryOutcome.model?.display_name,
        agent: activeAgent,
        model: retryOutcome.model,
      };
    }

    activeAgent = retryOutcome.agent;
    activeModel = retryOutcome.model;
    lastModelName = retryOutcome.modelUsedLabel;
    const isTruncated = retryOutcome.wasTruncated;

    if (isTruncated) {
      input.callbacks?.onTicker?.(
        retryOutcome.thoughtOnly
          ? `${partLabel}: model used its whole budget thinking`
          : `${partLabel} hit token limit`,
        'problem',
        { key: `trunc-${input.part}-${attempt}` }
      );
    }

    const sanitizedRawText = sanitizeModelOutput(retryOutcome.rawText);
    const valid = validateGeneratedPartText(sanitizedRawText);
    if (!valid.ok) {
      lastValidationError = isTruncated
        ? buildTruncationPauseMessage({
            stepLabel: partLabel,
            budgetUsed: retryOutcome.budgetUsed,
            tokensOut: retryOutcome.lastTokensOut,
            tokensThinking: retryOutcome.lastTokensThinking,
            thoughtOnly: retryOutcome.thoughtOnly,
          })
        : valid.error;
      if (!isTruncated && attempt < maxAttempts) {
        continue;
      }
      return {
        ok: false,
        error: lastValidationError,
        modelUsed: lastModelName,
        truncated: isTruncated || undefined,
        agent: activeAgent,
        model: activeModel,
      };
    }

    const foundQualityIssues: string[] = [];
    if (hasPlaceholderText(valid.text)) {
      foundQualityIssues.push(
        'Contains placeholder text (e.g. TODO, TBD, FIXME, or "insert here"). Remove all placeholders and write complete guidance.'
      );
    }
    if (mode === 'software_build' && hasApplicationCodeFence(valid.text)) {
      foundQualityIssues.push(
        'Contains a language-tagged fenced code block. Remove application code and describe data shapes or rules in prose or Markdown tables.'
      );
    }

    const checksUnresolvedIds =
      (input.part === 'unresolved_tradeoffs' || input.part === 'development_prompt') &&
      unresolvedIds.length > 0;
    const missingIds = checksUnresolvedIds
      ? findMissingUnresolvedIds(valid.text, unresolvedIds)
      : [];

    if (!isTruncated && (foundQualityIssues.length > 0 || missingIds.length > 0) && attempt < maxAttempts) {
      qualityRetryReasons = foundQualityIssues.length > 0 ? foundQualityIssues : undefined;
      missingIdsRetry = missingIds.length > 0 ? missingIds : undefined;
      continue;
    }

    const warnings: string[] = [];
    if (isTruncated) {
      warnings.push(TRUNCATION_WARNING_TEXT);
    }
    if (hasPlaceholderText(valid.text)) {
      warnings.push(
        'This section still contains placeholder text (such as TODO/TBD/FIXME) after retry. Review and complete it manually.'
      );
    }
    if (mode === 'software_build' && hasApplicationCodeFence(valid.text)) {
      warnings.push(
        'This section still contains a language-tagged fenced code block after retry. Replace application code with prose or Markdown tables.'
      );
    }

    if (missingIds.length > 0) {
      const missingItems = unresolvedItems.filter((item) => missingIds.includes(item.id));
      const sectionHeading =
        input.part === 'development_prompt'
          ? '## Open decisions (Added Deterministically)'
          : '## Missing Unresolved Items (Added Deterministically)';
      const appended = [
        valid.text,
        '',
        '---',
        '',
        sectionHeading,
        'The following open ledger item(s) were omitted by the model and appended verbatim from the ledger so nothing is dropped:',
        '',
        formatDeterministicUnresolvedList(missingItems),
      ].join('\n');
      return {
        ok: true,
        text: appended,
        modelUsed: lastModelName,
        fallbackIds: missingIds,
        warnings,
        truncated: isTruncated || undefined,
        agent: activeAgent,
        model: activeModel,
      };
    }

    return {
      ok: true,
      text: valid.text,
      modelUsed: lastModelName,
      fallbackIds: [],
      warnings,
      truncated: isTruncated || undefined,
      agent: activeAgent,
      model: activeModel,
    };
  }

  return {
    ok: false,
    error: lastValidationError || 'Failed to generate this section.',
    modelUsed: lastModelName,
    agent: activeAgent,
    model: activeModel,
  };
}
