import type {
  AgentRecord,
  CollabRunRecord,
  ExpandedSectionRecord,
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
  deriveEqualSplitSectionBudgets,
  extractDeliverableBody,
  findShortDeliverableParagraphs,
  formatLengthRetryInstruction,
  getLengthTargetMidpoint,
  matchSectionBudgets,
  parseSectionBudgets,
  replaceParagraphSpan,
  replaceSectionBodySpan,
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
      expandedSections?: ExpandedSectionRecord[];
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

export const MAX_SECTION_EXPANSION_PASSES = 1;
export const MAX_EXPANDED_SECTIONS_PER_PASS = 4;

function stripHeadingKey(heading: string): string {
  return heading.trim().replace(/^#{1,6}\s+/, '').trim().toLowerCase();
}

function summarizeRequirementsForExpansion(
  approvedReq: RequirementRecord | null
): string {
  if (!approvedReq) return 'None provided.';
  const c = approvedReq.content;
  const lines: string[] = [];
  if (c.project_overview?.objective?.trim()) {
    lines.push(`Objective: ${c.project_overview.objective.trim()}`);
  }
  if (c.final_output?.deliverable?.trim()) {
    lines.push(`Deliverable: ${c.final_output.deliverable.trim()}`);
  }
  if (c.final_output?.structure?.trim()) {
    lines.push(`Structure: ${c.final_output.structure.trim()}`);
  }
  if (c.constraints?.length) {
    lines.push(`Constraints: ${c.constraints.filter(Boolean).slice(0, 4).join('; ')}`);
  }
  const summary = lines.join('\n').trim();
  if (!summary) return 'None provided.';
  return summary.length > 700 ? `${summary.slice(0, 697)}...` : summary;
}

function compactAcceptedPlanForExpansion(ledger: readonly LedgerItemRecord[]): string {
  const items = ledger
    .filter(
      (item) =>
        (item.type === 'decision' && item.status === 'active') ||
        (item.type === 'proposal' && item.status === 'accepted')
    )
    .slice(0, 20);
  if (items.length === 0) return 'None recorded.';
  return items
    .map((item) => {
      const compact = item.text.trim().replace(/\s+/g, ' ');
      const clipped = compact.length > 220 ? `${compact.slice(0, 217)}...` : compact;
      return `- [${item.type}] ${clipped}`;
    })
    .join('\n');
}

function extractSectionBodyOnly(sectionText: string, heading: string): string {
  const lines = sectionText.replace(/\r\n/g, '\n').split('\n');
  const key = stripHeadingKey(heading);
  if (lines.length > 0 && stripHeadingKey(lines[0]) === key) {
    lines.shift();
  }
  while (lines.length > 0 && !lines[0].trim()) lines.shift();
  return lines.join('\n').trim();
}

function countSectionWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  let count = 0;
  for (const tok of cleaned.split(/\s+/)) {
    if (/[a-zA-Z0-9]/.test(tok)) count += 1;
  }
  return count;
}

function stripEchoedHeadingAndFence(rawText: string, heading: string): string {
  const unfenced = rawText
    .trim()
    .replace(/^```(?:markdown|md|text)?\s*\n([\s\S]*?)\n```$/i, '$1')
    .trim();
  if (!unfenced) return '';
  return extractSectionBodyOnly(unfenced, heading);
}

function buildSingleSectionExpansionRequest(input: {
  section: MatchedShortSection;
  otherHeadings: readonly string[];
  approvedReq: RequirementRecord | null;
  ledger: readonly LedgerItemRecord[];
  mode: FinalOutputMode;
}): {
  messages: Array<{ role: 'system' | 'user'; content: string }>;
  brief: string;
} {
  const acceptMin = Math.round(input.section.budget * 0.9);
  const acceptMax = Math.round(input.section.budget * 1.2);
  const modeNote =
    input.mode === 'document'
      ? 'Keep the same heading context, voice, and style as the current section.'
      : 'Keep the same clear architectural prose and style; do not add application code blocks.';

  const isParagraphMode = !input.section.heading.trim();
  const unitWord = isParagraphMode ? 'paragraph' : 'section';
  const system = [
    `Expand this ${unitWord} to about ${input.section.budget} words (accept ${acceptMin} to ${acceptMax} words) by adding concrete, relevant detail consistent with the accepted plan.`,
    modeNote,
    isParagraphMode
      ? 'Keep it as smooth prose matching the surrounding tone; do not add headings, bullet lists, or repeat other paragraphs.'
      : 'Do not repeat material from the other sections.',
    'Do not include internal ledger ids (D-###, P-###, O-###, I-###).',
    'Do not add uncertainty margins or source attributions.',
    isParagraphMode
      ? 'Return ONLY the expanded paragraph text.'
      : 'Return ONLY the section body (do not repeat the heading line or include other sections).',
  ].join('\n');

  const reqSummary = summarizeRequirementsForExpansion(input.approvedReq);
  const acceptedPlan = compactAcceptedPlanForExpansion(input.ledger);
  const otherList =
    input.otherHeadings.length > 0
      ? input.otherHeadings.map((h) => `- ${h}`).join('\n')
      : 'None.';

  const user = [
    `Requirements summary:\n${reqSummary}`,
    '',
    `Accepted plan items and decisions:\n${acceptedPlan}`,
    '',
    isParagraphMode
      ? `Position in deliverable: ${input.section.label} (do not add headings or rewrite other paragraphs).`
      : `Other sections in this deliverable (headings only — do not repeat or rewrite them):\n${otherList}`,
    '',
    isParagraphMode
      ? `Paragraph to expand: ${input.section.label}`
      : `Section to expand: "${input.section.heading}"`,
    `Budget: about ${input.section.budget} words (accept ${acceptMin} to ${acceptMax} words). Currently ${input.section.actual} words.`,
    '',
    `Current section text:\n${input.section.text}`,
  ].join('\n');

  return {
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    brief: `Expand section "${input.section.label}" to ~${input.section.budget} words`,
  };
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

    const checksUnresolvedIds =
      (input.part === 'unresolved_tradeoffs' || input.part === 'development_prompt') &&
      unresolvedIds.length > 0;
    const missingIds = checksUnresolvedIds
      ? findMissingUnresolvedIds(finalPartText, unresolvedIds)
      : [];

    // Part 2 (Batch 6I): For the deliverable part only, after the first draft, when
    // status is 'short', section budgets exist, >= half matched detected sections,
    // and >= 1 matched section is under 70% of budget, run ONE per-section expansion
    // pass INSTEAD of the whole-document retry.
    const bodyForSectionBudgets =
      isDeliverablePart && attempt === 1 && !isTruncated && !input.testMode && lengthCheck?.status === 'short'
        ? extractDeliverableBody(finalPartText)
        : '';
    const explicitBudgets =
      isDeliverablePart && attempt === 1 && !isTruncated && !input.testMode && lengthCheck?.status === 'short'
        ? parseSectionBudgets(input.ledger)
        : [];
    const effectiveSectionBudgets =
      explicitBudgets.length > 0
        ? explicitBudgets
        : bodyForSectionBudgets
          ? deriveEqualSplitSectionBudgets(bodyForSectionBudgets, getLengthTargetMidpoint(lengthCheck))
          : [];
    const budgetMatch =
      effectiveSectionBudgets.length > 0
        ? matchSectionBudgets(effectiveSectionBudgets, bodyForSectionBudgets)
        : null;
    const shouldRunSectionExpansion = Boolean(
      budgetMatch &&
        budgetMatch.total > 0 &&
        budgetMatch.matchedCount >= budgetMatch.total / 2 &&
        budgetMatch.short.length > 0
    );
    const paragraphFallbackTargets =
      isDeliverablePart &&
      attempt === 1 &&
      !isTruncated &&
      !input.testMode &&
      lengthCheck?.status === 'short' &&
      !shouldRunSectionExpansion
        ? findShortDeliverableParagraphs(
            extractDeliverableBody(finalPartText),
            lengthCheck.target ??
              (lengthCheck.min !== undefined && lengthCheck.max !== undefined
                ? Math.round((lengthCheck.min + lengthCheck.max) / 2)
                : (lengthCheck.min ?? lengthCheck.max ?? 0))
          )
        : [];
    const expansionTargets = shouldRunSectionExpansion && budgetMatch
      ? budgetMatch.short.slice(0, MAX_EXPANDED_SECTIONS_PER_PASS)
      : paragraphFallbackTargets.slice(0, MAX_EXPANDED_SECTIONS_PER_PASS);
    const isParagraphExpansion = !shouldRunSectionExpansion && expansionTargets.length > 0;

    if (expansionTargets.length > 0) {
      let workingText = finalPartText;
      const workingSanitizedIds = new Set<string>(idSanitize.sanitizedIds);
      const expandedSections: ExpandedSectionRecord[] = [];
      const allHeadings = shouldRunSectionExpansion && budgetMatch
        ? budgetMatch.sections
            .map((s) => s.heading.trim())
            .filter((h) => h.length > 0)
        : [];
      const targets = expansionTargets;

      input.callbacks?.onStatus?.(
        `Expanding ${targets.length} short ${isParagraphExpansion ? 'paragraph' : 'section'}${targets.length === 1 ? '' : 's'} in ${partLabel}...`
      );

      for (let i = 0; i < targets.length; i += 1) {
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

        const target = targets[i];
        const targetHeadingKey = stripHeadingKey(target.heading);
        const otherHeadings = allHeadings.filter(
          (h) => stripHeadingKey(h) !== targetHeadingKey
        );
        const expReq = buildSingleSectionExpansionRequest({
          section: target,
          otherHeadings,
          approvedReq: input.approvedReq,
          ledger: input.ledger,
          mode,
        });

        const expOutcome = await executeWithTruncationRetries({
          stepKind: 'final_output',
          stepLabel: `${partLabel} (${target.label})`,
          agent: activeAgent,
          initialModel: activeModel,
          allowRetries: false,
          isAborted: () => Boolean(input.callbacks?.signal?.aborted),
          onStatus: input.callbacks?.onStatus,
          onTicker: input.callbacks?.onTicker,
          tickerKey: `expand-${input.part}-${target.sectionIndex}`,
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
              buildRequest: (targetModel) => {
                const win = resolveContextWindow(targetModel, input.testMode);
                const budgetTokens = Math.floor(win * 0.8);
                const estimatedTokens = Math.ceil(
                  expReq.messages.reduce((sum, m) => sum + m.content.length, 0) / 4
                );
                if (estimatedTokens > budgetTokens) {
                  return {
                    ok: false as const,
                    error: `Context window too small for section expansion "${target.label}" (estimated ${estimatedTokens.toLocaleString('en-US')} tokens exceeds budget of ${budgetTokens.toLocaleString('en-US')} tokens).`,
                  };
                }
                return {
                  ok: true as const,
                  messages: expReq.messages,
                  brief: {
                    estimated_tokens: estimatedTokens,
                    context_window: win,
                    trimmed_sections: [],
                  },
                };
              },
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
        if (expOutcome.kind !== 'ok' || expOutcome.wasTruncated) {
          continue;
        }

        activeAgent = expOutcome.agent;
        activeModel = expOutcome.model;
        lastModelName = expOutcome.modelUsedLabel;

        const sanitizedExp = sanitizeModelOutput(expOutcome.rawText);
        const newBody = isParagraphExpansion
          ? sanitizedExp.replace(/^```(?:markdown|md|text)?\s*\n([\s\S]*?)\n```$/i, '$1').trim()
          : stripEchoedHeadingAndFence(sanitizedExp, target.heading);
        if (!newBody) {
          continue;
        }

        const headingWordCount = isParagraphExpansion ? 0 : countSectionWords(target.heading);
        const afterWords = headingWordCount + countSectionWords(newBody);
        // Expansions only: never shrink or keep equal-length replacement.
        if (afterWords <= target.actual) {
          continue;
        }

        const spliced = isParagraphExpansion
          ? replaceParagraphSpan(workingText, target.text, newBody)
          : replaceSectionBodySpan(workingText, target.heading, newBody);
        if (spliced === workingText) {
          continue;
        }

        workingText = spliced;
        expandedSections.push({
          label: target.label,
          before_words: target.actual,
          after_words: afterWords,
        });
      }

      const reSanitized = sanitizeDeliverableLedgerIds(workingText);
      workingText = reSanitized.text;
      for (const id of reSanitized.sanitizedIds) workingSanitizedIds.add(id);
      const workingRemainingIds = reSanitized.remainingIds;
      const postLengthCheck = checkLength(input.approvedReq, workingText, input.ledger);

      const warnings: string[] = [];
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
      if (workingRemainingIds.length > 0) {
        warnings.push(
          `This deliverable still contains internal ledger id(s) (${workingRemainingIds.join(', ')}) after retry.`
        );
      }
      if (postLengthCheck.status === 'short' || postLengthCheck.status === 'long') {
        warnings.push(
          `Deliverable length (${postLengthCheck.actual.toLocaleString('en-US')} words) remained ${postLengthCheck.status} against the target after retry.`
        );
      }

      const finalSanitizedList = Array.from(workingSanitizedIds);
      return {
        ok: true,
        text: workingText,
        modelUsed: lastModelName,
        fallbackIds: [],
        warnings,
        ...(finalSanitizedList.length > 0 ? { sanitizedIds: finalSanitizedList } : {}),
        ...(workingRemainingIds.length > 0 ? { remainingIds: workingRemainingIds } : {}),
        ...(expandedSections.length > 0 ? { expandedSections } : {}),
        tokensIn: totalTokensIn,
        tokensOut: totalTokensOut,
        tokensThinking: totalTokensThinking,
        agent: activeAgent,
        model: activeModel,
      };
    }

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

    if (!isTruncated && (foundQualityIssues.length > 0 || missingIds.length > 0) && attempt < maxAttempts) {
      qualityRetryReasons = foundQualityIssues.length > 0 ? foundQualityIssues : undefined;
      missingIdsRetry = missingIds.length > 0 ? missingIds : undefined;
      continue;
    }

    const warnings: string[] = [];
    if (isTruncated) {
      warnings.push(TRUNCATION_WARNING_TEXT);
    }
    if (hasPlaceholderText(finalPartText)) {
      warnings.push(
        'This section still contains placeholder text (such as TODO/TBD/FIXME) after retry. Review and complete it manually.'
      );
    }
    if (mode === 'software_build' && hasApplicationCodeFence(finalPartText)) {
      warnings.push(
        'This section still contains a language-tagged fenced code block after retry. Replace application code with prose or Markdown tables.'
      );
    }
    if (isDeliverablePart && idSanitize.remainingIds.length > 0) {
      warnings.push(
        `This deliverable still contains internal ledger id(s) (${idSanitize.remainingIds.join(', ')}) after retry.`
      );
    }
    if (
      lengthCheck &&
      (lengthCheck.status === 'short' || lengthCheck.status === 'long')
    ) {
      warnings.push(
        `Deliverable length (${lengthCheck.actual.toLocaleString('en-US')} words) remained ${lengthCheck.status} against the target after retry.`
      );
    }

    const usageFields = {
      tokensIn: totalTokensIn,
      tokensOut: totalTokensOut,
      tokensThinking: totalTokensThinking,
    };
    const idAuditFields = isDeliverablePart
      ? {
          ...(idSanitize.sanitizedIds.length > 0 ? { sanitizedIds: idSanitize.sanitizedIds } : {}),
          ...(idSanitize.remainingIds.length > 0 ? { remainingIds: idSanitize.remainingIds } : {}),
        }
      : {};

    if (missingIds.length > 0) {
      const missingItems = unresolvedItems.filter((item) => missingIds.includes(item.id));
      const sectionHeading =
        input.part === 'development_prompt'
          ? '## Open decisions (Added Deterministically)'
          : '## Missing Unresolved Items (Added Deterministically)';
      const appended = [
        finalPartText,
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
      text: finalPartText,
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
