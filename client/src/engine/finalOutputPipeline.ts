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
import {
  checkLength,
  checkSectionBudgets,
  extractDeliverableBody,
  findShortDeliverableSections,
  formatLengthRetryInstruction,
  inferShortSectionsForDeficit,
  parseSectionBudgets,
  replaceDeliverableSections,
  splitDeliverableSections,
  type MatchedShortSection,
} from './deliverableChecks';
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
      sanitizedIds?: string[];
      remainingIds?: string[];
      tokensIn?: number;
      tokensOut?: number;
      tokensThinking?: number;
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
      tokensIn?: number;
      tokensOut?: number;
      tokensThinking?: number;
      agent?: AgentRecord;
      model?: ModelRecord | null;
    };

export const TRUNCATION_WARNING_TEXT =
  'This section hit the token limit and may be incomplete. You can rewrite it below.';

export const MAX_SECTION_EXPANSION_PASSES = 2;

function stripHeadingKey(heading: string): string {
  return heading.trim().replace(/^#{1,6}\s+/, '').trim().toLowerCase();
}

function buildSectionExpansionRequest(
  shortSections: readonly MatchedShortSection[],
  currentTotal: number,
  targetWords: number,
  mode: FinalOutputMode
): {
  messages: Array<{ role: 'system' | 'user'; content: string }>;
  brief: string;
} {
  const modeNote =
    mode === 'document'
      ? 'Keep the same documentary/report voice and plain prose.'
      : 'Keep the same clear architectural prose; do not add application code blocks.';
  const system = [
    'You are expanding ONLY the under-budget section(s) of an already-written deliverable.',
    modeNote,
    'Add concrete, substantive explanation, examples, or nuance already supported by the text.',
    'Do NOT invent statistics, citations, quotes, or sources. Do NOT add filler or repeat yourself.',
    'Do NOT include internal ledger IDs (D-###, P-###, O-###, I-###) in the prose.',
    'Return ONLY the rewritten section(s) using their exact original heading line(s). Do NOT rewrite or include any other sections.',
  ].join('\n');

  const sectionBlocks = shortSections.map((s) => {
    const deficit = Math.max(1, s.budget - s.actual);
    return [
      `### Target: "${s.heading}" — currently ${s.actual} words; expand to about ${s.budget} words (+${deficit} words).`,
      s.text,
    ].join('\n');
  });

  const user = [
    `The full deliverable is currently ${currentTotal} words (overall target about ${targetWords} words).`,
    `Expand ONLY the following ${shortSections.length} section(s):`,
    '',
    sectionBlocks.join('\n\n---\n\n'),
  ].join('\n');

  return {
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    brief: `Expand ${shortSections.length} short section(s) to close word deficit`,
  };
}

function parseExpandedSectionReplacements(
  rawText: string,
  requested: readonly MatchedShortSection[]
): Array<{ heading: string; newText: string }> {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:markdown|md|text)?\s*\n([\s\S]*?)\n```$/i, '$1')
    .trim();
  if (!cleaned) return [];

  const parsed = splitDeliverableSections(cleaned);
  const replacements: Array<{ heading: string; newText: string }> = [];
  const usedKeys = new Set<string>();

  for (const target of requested) {
    const targetKey = stripHeadingKey(target.heading);
    const exactMatch = parsed.find(
      (sec) => sec.heading && stripHeadingKey(sec.heading) === targetKey
    );
    if (exactMatch && exactMatch.words > target.actual) {
      replacements.push({ heading: target.heading, newText: exactMatch.text });
      usedKeys.add(targetKey);
      continue;
    }
    if (requested.length === 1 && !usedKeys.has(targetKey)) {
      const candidateText =
        parsed.length === 1 && !parsed[0].heading ? parsed[0].text : cleaned;
      replacements.push({ heading: target.heading, newText: candidateText });
      usedKeys.add(targetKey);
    }
  }
  return replacements;
}

const LEDGER_ID_TOKEN_SRC = '[DIPO]-\\d{3,}';
const LEDGER_ID_GLOBAL_RE = new RegExp(`\\b(${LEDGER_ID_TOKEN_SRC})\\b`, 'g');
const LEDGER_ID_GROUP_RE = new RegExp(
  `[ \\t]*(?:\\(\\s*${LEDGER_ID_TOKEN_SRC}(?:\\s*(?:,|;|/|&|\\band\\b)\\s*${LEDGER_ID_TOKEN_SRC})*\\s*\\)|\\[\\s*${LEDGER_ID_TOKEN_SRC}(?:\\s*(?:,|;|/|&|\\band\\b)\\s*${LEDGER_ID_TOKEN_SRC})*\\s*\\])`,
  'g'
);

export interface SanitizeDeliverableLedgerIdsResult {
  text: string;
  sanitizedIds: string[];
  remainingIds: string[];
}

/**
 * Removes parenthesized/bracketed groups consisting solely of internal ledger IDs
 * (e.g. "(P-001)", "(P-001, P-003)", "[O-003]") from deliverable prose, tidies
 * doubled spaces and spacing before punctuation, and reports any standalone ledger
 * IDs that remain in prose.
 */
export function sanitizeDeliverableLedgerIds(text: string): SanitizeDeliverableLedgerIdsResult {
  const removed = new Set<string>();
  const stripped = text.replace(LEDGER_ID_GROUP_RE, (match) => {
    LEDGER_ID_GLOBAL_RE.lastIndex = 0;
    for (const idMatch of match.matchAll(LEDGER_ID_GLOBAL_RE)) {
      removed.add(idMatch[1]);
    }
    return '';
  });

  const tidied = stripped
    .split('\n')
    .map((line) => {
      const leadMatch = line.match(/^[ \t]*/);
      const leading = leadMatch ? leadMatch[0] : '';
      const rest = line.slice(leading.length);
      const collapsed = rest
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/[ \t]+([,;:!?]|\.(?!\.\.))/g, '$1');
      return `${leading}${collapsed}`;
    })
    .join('\n');

  const remaining = new Set<string>();
  LEDGER_ID_GLOBAL_RE.lastIndex = 0;
  for (const idMatch of tidied.matchAll(LEDGER_ID_GLOBAL_RE)) {
    remaining.add(idMatch[1]);
  }

  return {
    text: tidied,
    sanitizedIds: Array.from(removed),
    remainingIds: Array.from(remaining),
  };
}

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
  let totalTokensIn = 0;
  let totalTokensOut = 0;
  let totalTokensThinking = 0;
  let sawTokenUsage = false;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (input.callbacks?.signal?.aborted) {
      return {
        ok: false,
        error: 'Generation cancelled.',
        cancelled: true,
        ...(sawTokenUsage
          ? { tokensIn: totalTokensIn, tokensOut: totalTokensOut, tokensThinking: totalTokensThinking }
          : {}),
        agent: activeAgent,
        model: activeModel,
      };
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

    totalTokensIn += retryOutcome.tokensIn;
    totalTokensOut += retryOutcome.tokensOut;
    totalTokensThinking += retryOutcome.tokensThinking;
    sawTokenUsage = true;

    if (retryOutcome.kind !== 'ok') {
      if (retryOutcome.kind === 'aborted') {
        return {
          ok: false,
          error: 'Generation cancelled.',
          cancelled: true,
          tokensIn: totalTokensIn,
          tokensOut: totalTokensOut,
          tokensThinking: totalTokensThinking,
          agent: activeAgent,
          model: activeModel,
        };
      }
      return {
        ok: false,
        error: retryOutcome.failure.error.message,
        modelUsed: retryOutcome.model?.display_name,
        tokensIn: totalTokensIn,
        tokensOut: totalTokensOut,
        tokensThinking: totalTokensThinking,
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
        tokensIn: totalTokensIn,
        tokensOut: totalTokensOut,
        tokensThinking: totalTokensThinking,
        agent: activeAgent,
        model: activeModel,
      };
    }

    const isDeliverablePart = input.part === 'architecture';
    const idSanitize = isDeliverablePart
      ? sanitizeDeliverableLedgerIds(valid.text)
      : { text: valid.text, sanitizedIds: [], remainingIds: [] };
    const finalPartText = idSanitize.text;

    const foundQualityIssues: string[] = [];
    if (hasPlaceholderText(finalPartText)) {
      foundQualityIssues.push(
        'Contains placeholder text (e.g. TODO, TBD, FIXME, or "insert here"). Remove all placeholders and write complete guidance.'
      );
    }
    if (mode === 'software_build' && hasApplicationCodeFence(finalPartText)) {
      foundQualityIssues.push(
        'Contains a language-tagged fenced code block. Remove application code and describe data shapes or rules in prose or Markdown tables.'
      );
    }
    if (isDeliverablePart && idSanitize.remainingIds.length > 0) {
      foundQualityIssues.push(
        `Contains internal ledger id(s) in deliverable prose (${idSanitize.remainingIds.join(', ')}). Remove all ledger ids (D-###, P-###, O-###, I-###) and describe decisions in plain words instead.`
      );
    }
    const lengthCheck = isDeliverablePart
      ? checkLength(input.approvedReq, finalPartText, input.ledger)
      : null;
    if (
      lengthCheck &&
      !isTruncated &&
      (lengthCheck.status === 'short' || lengthCheck.status === 'long')
    ) {
      const sectionBudgets = parseSectionBudgets(input.ledger);
      const sectionResults =
        sectionBudgets.length > 0
          ? checkSectionBudgets(sectionBudgets, extractDeliverableBody(finalPartText))
          : undefined;
      foundQualityIssues.push(formatLengthRetryInstruction(lengthCheck, sectionResults));
    }

    const checksUnresolvedIds =
      (input.part === 'unresolved_tradeoffs' || input.part === 'development_prompt') &&
      unresolvedIds.length > 0;
    const missingIds = checksUnresolvedIds
      ? findMissingUnresolvedIds(finalPartText, unresolvedIds)
      : [];

    if (!isTruncated && (foundQualityIssues.length > 0 || missingIds.length > 0) && attempt < maxAttempts) {
      qualityRetryReasons = foundQualityIssues.length > 0 ? foundQualityIssues : undefined;
      missingIdsRetry = missingIds.length > 0 ? missingIds : undefined;
      continue;
    }

    let workingText = finalPartText;
    let workingSanitizedIds = new Set<string>(idSanitize.sanitizedIds);
    let workingRemainingIds = idSanitize.remainingIds;
    let currentLengthCheck = lengthCheck;

    if (
      isDeliverablePart &&
      !isTruncated &&
      !input.testMode &&
      currentLengthCheck?.status === 'short'
    ) {
      const explicitBudgets = parseSectionBudgets(input.ledger);
      const targetTotal =
        currentLengthCheck.target ??
        (currentLengthCheck.min !== undefined && currentLengthCheck.max !== undefined
          ? Math.round((currentLengthCheck.min + currentLengthCheck.max) / 2)
          : currentLengthCheck.min ?? currentLengthCheck.actual);

      for (let expPass = 1; expPass <= MAX_SECTION_EXPANSION_PASSES; expPass += 1) {
        if (currentLengthCheck.status !== 'short') break;
        if (input.callbacks?.signal?.aborted) {
          return {
            ok: false,
            error: 'Generation cancelled.',
            cancelled: true,
            tokensIn: totalTokensIn,
            tokensOut: totalTokensOut,
            tokensThinking: totalTokensThinking,
            agent: activeAgent,
            model: activeModel,
          };
        }

        const bodyText = extractDeliverableBody(workingText);
        const shortSections =
          explicitBudgets.length > 0
            ? findShortDeliverableSections(explicitBudgets, bodyText)
            : inferShortSectionsForDeficit(bodyText, targetTotal);
        if (shortSections.length === 0) break;

        input.callbacks?.onStatus?.(
          `Expanding ${shortSections.length} short section${shortSections.length === 1 ? '' : 's'} in ${partLabel}...`
        );

        const expReq = buildSectionExpansionRequest(
          shortSections,
          currentLengthCheck.actual,
          targetTotal,
          mode
        );

        const expOutcome = await executeWithTruncationRetries({
          stepKind: 'final_output',
          stepLabel: `${partLabel} (section expansion)`,
          agent: activeAgent,
          initialModel: activeModel,
          allowRetries: false,
          isAborted: () => Boolean(input.callbacks?.signal?.aborted),
          onStatus: input.callbacks?.onStatus,
          onTicker: input.callbacks?.onTicker,
          tickerKey: `expand-${input.part}-${expPass}`,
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
                Math.max(
                  1000,
                  Math.ceil(
                    expReq.messages.reduce((sum, m) => sum + m.content.length, 0) / 3
                  )
                ),
              buildRequest: () => ({
                ok: true,
                messages: expReq.messages,
              }),
            }),
        });

        totalTokensIn += expOutcome.tokensIn;
        totalTokensOut += expOutcome.tokensOut;
        totalTokensThinking += expOutcome.tokensThinking;
        sawTokenUsage = true;

        if (expOutcome.kind === 'aborted') {
          return {
            ok: false,
            error: 'Generation cancelled.',
            cancelled: true,
            tokensIn: totalTokensIn,
            tokensOut: totalTokensOut,
            tokensThinking: totalTokensThinking,
            agent: activeAgent,
            model: activeModel,
          };
        }
        if (expOutcome.kind !== 'ok' || expOutcome.wasTruncated) break;

        activeAgent = expOutcome.agent;
        activeModel = expOutcome.model;
        lastModelName = expOutcome.modelUsedLabel;

        const cleanedExp = sanitizeModelOutput(expOutcome.rawText);
        const replacements = parseExpandedSectionReplacements(cleanedExp, shortSections);
        if (replacements.length === 0) break;

        const spliced = replaceDeliverableSections(workingText, replacements);
        const reSanitized = sanitizeDeliverableLedgerIds(spliced);
        const nextLengthCheck = checkLength(input.approvedReq, reSanitized.text, input.ledger);

        // Stop if expansion did not actually grow the deliverable.
        if (nextLengthCheck.actual <= currentLengthCheck.actual) break;

        workingText = reSanitized.text;
        for (const id of reSanitized.sanitizedIds) workingSanitizedIds.add(id);
        workingRemainingIds = reSanitized.remainingIds;
        currentLengthCheck = nextLengthCheck;
      }
    }

    const warnings: string[] = [];
    if (isTruncated) {
      warnings.push(TRUNCATION_WARNING_TEXT);
    }
    if (hasPlaceholderText(workingText)) {
      warnings.push(
        'This section still contains placeholder text (such as TODO/TBD/FIXME) after retry. Review and complete it manually.'
      );
    }
    if (mode === 'software_build' && hasApplicationCodeFence(workingText)) {
      warnings.push(
        'This section still contains a language-tagged fenced code block after retry. Replace application code with prose or Markdown tables.'
      );
    }
    if (isDeliverablePart && workingRemainingIds.length > 0) {
      warnings.push(
        `This deliverable still contains internal ledger id(s) (${workingRemainingIds.join(', ')}) after retry.`
      );
    }
    if (
      currentLengthCheck &&
      (currentLengthCheck.status === 'short' || currentLengthCheck.status === 'long')
    ) {
      warnings.push(
        `Deliverable length (${currentLengthCheck.actual.toLocaleString('en-US')} words) remained ${currentLengthCheck.status} against the target after retry.`
      );
    }

    const usageFields = {
      tokensIn: totalTokensIn,
      tokensOut: totalTokensOut,
      tokensThinking: totalTokensThinking,
    };
    const finalSanitizedList = Array.from(workingSanitizedIds);
    const idAuditFields = isDeliverablePart
      ? {
          ...(finalSanitizedList.length > 0 ? { sanitizedIds: finalSanitizedList } : {}),
          ...(workingRemainingIds.length > 0 ? { remainingIds: workingRemainingIds } : {}),
        }
      : {};

    if (missingIds.length > 0) {
      const missingItems = unresolvedItems.filter((item) => missingIds.includes(item.id));
      const sectionHeading =
        input.part === 'development_prompt'
          ? '## Open decisions (Added Deterministically)'
          : '## Missing Unresolved Items (Added Deterministically)';
      const appended = [
        workingText,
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
        ...idAuditFields,
        ...usageFields,
        truncated: isTruncated || undefined,
        agent: activeAgent,
        model: activeModel,
      };
    }

    return {
      ok: true,
      text: workingText,
      modelUsed: lastModelName,
      fallbackIds: [],
      warnings,
      ...idAuditFields,
      ...usageFields,
      truncated: isTruncated || undefined,
      agent: activeAgent,
      model: activeModel,
    };
  }

  return {
    ok: false,
    error: lastValidationError || 'Failed to generate this section.',
    modelUsed: lastModelName,
    ...(sawTokenUsage
      ? { tokensIn: totalTokensIn, tokensOut: totalTokensOut, tokensThinking: totalTokensThinking }
      : {}),
    agent: activeAgent,
    model: activeModel,
  };
}
