import type {
  AgentRecord,
  FocusedPassLens,
  LedgerItemRecord,
  ModelSwapStep,
  RequirementRecord,
  ResearchSourceRecord,
  RoundAgentOutputRecord,
  RoundRecord,
  TagRecord,
} from '@/db/types';
import { buildSystemPrompt } from '@/agents/prompt';
import { estimateTokens } from '@/orchestrator/context';
import { formatRequirementsForContext } from '@/orchestrator/requirementsLogic';
import type { ProviderMessage } from '@/providers/types';
import { formatCurrentUtcDateLine, formatInt } from './depth';
import { formatHandoffNotice } from './failover';
import { inferFinalOutputMode } from './finalOutputLogic';
import {
  COVERAGE_REQUIREMENT_PART_OPTIONS,
  formatNumberedRequirementParts,
} from './focusedPass';
import {
  assignRoundProvisionalIds,
  computeProposalDuplicateMetrics,
  formatLedgerForContext,
  formatRoundProvisionalIdsText,
  isAuthorOfItem,
  isEscalatedActiveItem,
  isOpenProposalStatus,
} from './ledger';
import {
  AGENT_COLLAB_PROTOCOL,
  AGENT_CROSS_REVIEW_PROTOCOL,
  AGENT_FOCUSED_PASS_PROTOCOL,
  AGENT_NO_RESTATE_OR_DUPLICATE_PROTOCOL,
  AGENT_REQUIREMENT_CHANGE_PROTOCOL,
  ORCHESTRATOR_LEDGER_PROTOCOL,
  ORCHESTRATOR_REQUIREMENT_CHANGE_AND_AUTHOR_RULE,
  ORCHESTRATOR_STALL_RULING_PROTOCOL,
  RESEARCH_AGENT_PROTOCOL,
  getAgentFactualObjectionProtocol,
  getAgentSourcePolicy,
  getFocusedPassLensInstruction,
} from './prompts';
import { formatResearchSourcesForContext } from './research';
import { wrapUntrustedData } from './untrusted';

function formatStructuredOutputs(outputs: RoundAgentOutputRecord[], label: string): string {
  if (outputs.length === 0) return `${label}: None.`;
  const blocks: string[] = [label];
  for (const turn of outputs) {
    if (turn.status === 'invalid' || !turn.output) {
      blocks.push(`- ${turn.agent_name}: [INVALID TURN — skipped for this round]`);
      continue;
    }
    const compact = JSON.stringify(turn.output);
    blocks.push(`- ${turn.agent_name} (id: ${turn.agent_id}): ${compact}`);
  }
  return blocks.join('\n');
}

function formatSingleAgentOutput(turn: RoundAgentOutputRecord, label: string): string {
  if (turn.status === 'invalid' || !turn.output) {
    return `${label}\n- ${turn.agent_name}: [INVALID TURN]`;
  }
  return `${label}\n- ${turn.agent_name} (id: ${turn.agent_id}): ${JSON.stringify(turn.output)}`;
}

export const DEFAULT_CONTEXT_WINDOW = 16_000;
export const TEST_MODE_CONTEXT_WINDOW = 32_000;

/**
 * Shared context-window resolution used by both previewNextTurn and runCollaborationLoop.
 */
export function resolveContextWindow(
  model: { context_window?: number } | null | undefined,
  testMode: boolean
): number {
  if (testMode) return TEST_MODE_CONTEXT_WINDOW;
  const raw = model?.context_window;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  return DEFAULT_CONTEXT_WINDOW;
}

/**
 * Computes the maximum number of raw output characters to quote in a repair
 * retry prompt based on the model's 80% context budget (4 chars ≈ 1 token).
 */
export function computeRepairRawCharLimit(
  contextWindow: number,
  systemPrompt: string,
  fixedPromptOverhead: string
): number {
  const safeWindow =
    Number.isFinite(contextWindow) && contextWindow > 0
      ? contextWindow
      : DEFAULT_CONTEXT_WINDOW;
  const budgetTokens = Math.floor(safeWindow * 0.8);
  const usedTokens = estimateTokens(systemPrompt) + estimateTokens(fixedPromptOverhead) + 64;
  const remainingTokens = Math.max(0, budgetTokens - usedTokens);
  return remainingTokens * 4;
}

export interface HandoffContextInput {
  previousModelName?: string | null;
  step?: ModelSwapStep;
  /**
   * Optional explicit list of this agent's own previous structured outputs,
   * ordered oldest -> newest. When omitted, any matching entry for input.agent.id
   * in previousRoundOutputs is treated as the agent's most recent output.
   */
  agentOwnOutputs?: RoundAgentOutputRecord[];
  /** Optional custom notice override (defaults to formatHandoffNotice). */
  notice?: string;
}

export interface CollabContextTrimInfo {
  estimatedTokens: number;
  budgetTokens: number;
  contextWindow: number;
  trimmedPreviousOutputs: boolean;
  trimmedOtherOutputs: boolean;
  trimmedResolvedLedger: boolean;
  trimmedSummary: boolean;
  trimmedAgentOlderOutputs: boolean;
  trimmedRoundChanges?: boolean;
  trimmedReceipt?: boolean;
  trimmedSections: string[];
}

export type BuildCollabContextResult =
  | { ok: true; messages: ProviderMessage[]; trim: CollabContextTrimInfo }
  | { ok: false; error: string; estimatedTokens: number; budgetTokens: number };

export interface BuildAgentTurnContextInput {
  agent: AgentRecord;
  tagsById: Map<string, TagRecord>;
  agentRules: string;
  approvedReq: RequirementRecord;
  ledger: LedgerItemRecord[];
  latestSummary: string;
  previousRoundOutputs: RoundAgentOutputRecord[];
  previousRoundCrossReviewOutputs?: RoundAgentOutputRecord[];
  /**
   * Optional list of this agent's own valid outputs across all prior rounds
   * (plus the current round's first-pass output during cross-review), used to
   * detect whether the agent has already taken a stance on an open proposal.
   */
  agentHistoryOutputs?: RoundAgentOutputRecord[];
  currentRoundOutputs: RoundAgentOutputRecord[];
  roundNumber: number;
  maxRounds: number;
  contextWindow: number;
  phase?: 'agent_turn' | 'cross_review';
  focusDirective?: string | null;
  handoff?: HandoffContextInput | null;
  omitTrimmableRoundSummaries?: boolean;
  /** Optional compact cross-run brief injected as non-binding context on Round 1+. */
  priorRunMemory?: string | null;
  /** Optional bounded web research configuration & retrieved sources for this run. */
  researchEnabled?: boolean;
  agentCanResearch?: boolean;
  researchBudgetRemaining?: number;
  researchSources?: ResearchSourceRecord[];
  researchNoSourcesRetrieved?: boolean;
  /** Optional injectable timestamp/date for deterministic UTC date header in tests. */
  now?: number | Date;
}

const PRIOR_RUN_MEMORY_SECTION_LABEL = 'Prior Run Memory (non-binding context)';
const PRIOR_RUN_MEMORY_GUARD_NOTE =
  'Non-binding context from previous completed runs on this project. Do NOT override the current Approved Requirements above, and do NOT recreate closed ledger items unless a genuine new issue exists against the current requirements.';

function buildPriorRunMemoryBlock(raw: string | null | undefined): string | null {
  const cleaned = typeof raw === 'string' ? raw.trim() : '';
  if (!cleaned) return null;
  return wrapUntrustedData(
    PRIOR_RUN_MEMORY_SECTION_LABEL,
    `${PRIOR_RUN_MEMORY_GUARD_NOTE}\n\n${cleaned}`
  );
}

function getOneLineSnippet(text: string, maxLen = 120): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3).trimEnd()}...`;
}

function collectReferencedIdsFromTurn(
  turn: RoundAgentOutputRecord | undefined,
  target: Set<string>
): void {
  if (!turn || turn.status !== 'valid' || !turn.output) return;
  for (const a of turn.output.agreements) {
    if (a.ref?.trim()) target.add(a.ref.trim());
  }
  for (const o of turn.output.objections) {
    if (o.target?.trim()) target.add(o.target.trim());
    if (o.repeats?.trim()) target.add(o.repeats.trim());
  }
  for (const p of turn.output.position_changes) {
    if (p.ref?.trim()) target.add(p.ref.trim());
  }
}

export const MAX_AWAITING_RESPONSE_ITEMS = 8;
export const MAX_OWN_RAISED_ITEMS = 8;

const AWAITING_SEVERITY_RANK: Record<string, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

export function getOwnOpenRaisedItems(
  agentId: string,
  ledger: LedgerItemRecord[]
): LedgerItemRecord[] {
  const ownObjections = ledger
    .filter(
      (item) =>
        item.author_agent === agentId &&
        item.status === 'open' &&
        item.type === 'objection' &&
        !isEscalatedActiveItem(item)
    )
    .sort((a, b) => {
      const sevA = AWAITING_SEVERITY_RANK[a.severity ?? ''] ?? 4;
      const sevB = AWAITING_SEVERITY_RANK[b.severity ?? ''] ?? 4;
      if (sevA !== sevB) return sevA - sevB;
      if (a.round !== b.round) return a.round - b.round;
      if (a.created_at !== b.created_at) return a.created_at - b.created_at;
      return a.id.localeCompare(b.id);
    });

  const ownProposals = ledger
    .filter(
      (item) =>
        item.author_agent === agentId &&
        item.type === 'proposal' &&
        isOpenProposalStatus(item.status) &&
        !isEscalatedActiveItem(item)
    )
    .sort((a, b) => {
      if (a.round !== b.round) return a.round - b.round;
      if (a.created_at !== b.created_at) return a.created_at - b.created_at;
      return a.id.localeCompare(b.id);
    });

  return [...ownObjections, ...ownProposals];
}

export function getAwaitingResponseObjections(
  agentId: string,
  ledger: LedgerItemRecord[],
  previousRoundOutputs: RoundAgentOutputRecord[],
  previousRoundCrossReviewOutputs?: RoundAgentOutputRecord[]
): LedgerItemRecord[] {
  const referenced = new Set<string>();
  for (const turn of previousRoundOutputs) {
    if (turn.agent_id === agentId) {
      collectReferencedIdsFromTurn(turn, referenced);
    }
  }
  if (previousRoundCrossReviewOutputs) {
    for (const turn of previousRoundCrossReviewOutputs) {
      if (turn.agent_id === agentId) {
        collectReferencedIdsFromTurn(turn, referenced);
      }
    }
  }
  return ledger
    .filter(
      (item) =>
        item.type === 'objection' &&
        item.status === 'open' &&
        item.author_agent !== agentId &&
        !isEscalatedActiveItem(item) &&
        !referenced.has(item.id)
    )
    .sort((a, b) => {
      const sevA = AWAITING_SEVERITY_RANK[a.severity ?? ''] ?? 4;
      const sevB = AWAITING_SEVERITY_RANK[b.severity ?? ''] ?? 4;
      if (sevA !== sevB) return sevA - sevB;
      if (a.round !== b.round) return a.round - b.round;
      if (a.created_at !== b.created_at) return a.created_at - b.created_at;
      return a.id.localeCompare(b.id);
    });
}

export function getAwaitingResponseItems(
  agentId: string,
  ledger: LedgerItemRecord[],
  previousRoundOutputs: RoundAgentOutputRecord[],
  previousRoundCrossReviewOutputs?: RoundAgentOutputRecord[],
  agentHistoryOutputs?: RoundAgentOutputRecord[],
  currentRoundOutputs?: RoundAgentOutputRecord[]
): LedgerItemRecord[] {
  const awaitingObjections = getAwaitingResponseObjections(
    agentId,
    ledger,
    previousRoundOutputs,
    previousRoundCrossReviewOutputs
  );

  const stanceReferenced = new Set<string>();
  const stanceSources: RoundAgentOutputRecord[] =
    agentHistoryOutputs && agentHistoryOutputs.length > 0
      ? agentHistoryOutputs
      : [
          ...previousRoundOutputs,
          ...(previousRoundCrossReviewOutputs ?? []),
          ...(currentRoundOutputs ?? []),
        ];
  for (const turn of stanceSources) {
    if (turn.agent_id === agentId) {
      collectReferencedIdsFromTurn(turn, stanceReferenced);
    }
  }

  const awaitingProposals = ledger
    .filter(
      (item) =>
        item.type === 'proposal' &&
        isOpenProposalStatus(item.status) &&
        item.author_agent !== agentId &&
        !isEscalatedActiveItem(item) &&
        !stanceReferenced.has(item.id)
    )
    .sort((a, b) => {
      if (a.round !== b.round) return a.round - b.round;
      if (a.created_at !== b.created_at) return a.created_at - b.created_at;
      return a.id.localeCompare(b.id);
    });

  return [...awaitingObjections, ...awaitingProposals];
}

/**
 * Shared-memory context builder for an agent's turn.
 * Agents receive ONLY:
 * 1. Approved requirements
 * 2. Current ledger (open items in full, resolved/superseded 1-line)
 * 3. Latest rolling summary
 * 4. Previous round's structured outputs
 * 5. Current round's earlier structured outputs
 * (Plus handoff notice and agent's own most recent/older outputs when handoff is set.)
 * NEVER includes raw transcript messages.
 *
 * Enforces an 80% context-window budget, trimming strictly in order:
 *   1. other agents' previous-round outputs
 *   2. resolved/superseded ledger entries
 *   3. rolling summary detail (short -> none)
 *   4. agent's own older outputs (keeps most recent structured output)
 * Never trims role prompt, approved requirements, open objections/open issues,
 * or the agent's own most recent structured output.
 */
export const MAX_LAST_ROUND_RECEIPT_LINES = 6;

/**
 * Builds a compact per-agent receipt summarizing what happened to this agent's
 * items and position changes in the previous round (Round 2+ only).
 */
export function buildLastRoundReceiptLines(input: {
  agentId: string;
  agentName: string;
  roundNumber: number;
  ledger: readonly LedgerItemRecord[];
  previousRoundOutputs: readonly RoundAgentOutputRecord[];
  previousRoundCrossReviewOutputs?: readonly RoundAgentOutputRecord[];
}): string[] {
  if (input.roundNumber < 2) return [];
  const prevRound = input.roundNumber - 1;
  const lines: string[] = [];
  const seenRefs = new Set<string>();
  const ledgerById = new Map<string, LedgerItemRecord>();
  for (const item of input.ledger) {
    ledgerById.set(item.id, item);
  }

  // 1. Authored items that changed status during the previous round.
  for (const item of input.ledger) {
    if (lines.length >= MAX_LAST_ROUND_RECEIPT_LINES) break;
    if (item.updated_round !== prevRound) continue;
    if (item.status === 'open') continue;
    if (!isAuthorOfItem(item, input.agentId, undefined, input.agentName)) continue;

    if (item.type === 'proposal') {
      if (item.status === 'accepted') {
        lines.push(`- ${item.id} (your proposal): accepted into the plan.`);
      } else if (item.status === 'rejected') {
        lines.push(`- ${item.id} (your proposal): rejected.`);
      } else if (item.status === 'withdrawn') {
        lines.push(`- ${item.id} (your proposal): marked withdrawn.`);
      } else if (item.status === 'revised') {
        lines.push(`- ${item.id} (your proposal): revised and awaiting agreement.`);
      }
    } else if (item.type === 'objection') {
      if (item.status === 'resolved') {
        lines.push(`- ${item.id} (your objection): resolved.`);
      } else if (item.status === 'accepted_risk') {
        lines.push(`- ${item.id} (your objection): closed as accepted risk.`);
      } else if (item.status === 'withdrawn') {
        lines.push(`- ${item.id} (your objection): marked withdrawn.`);
      }
    } else if (item.type === 'open_issue' && item.status === 'resolved') {
      lines.push(`- ${item.id} (your open question): resolved.`);
    }
  }

  // 2. Non-author withdraw/revise notes from last round that were ignored by rule.
  const ownPrevTurns = [
    ...input.previousRoundOutputs,
    ...(input.previousRoundCrossReviewOutputs ?? []),
  ].filter((t) => t.status === 'valid' && t.output && t.agent_id === input.agentId);

  for (const turn of ownPrevTurns) {
    if (!turn.output) continue;
    for (const pc of turn.output.position_changes ?? []) {
      if (lines.length >= MAX_LAST_ROUND_RECEIPT_LINES) break;
      if (pc.change !== 'withdrawn' && pc.change !== 'revised') continue;
      const ref = pc.ref?.trim();
      if (!ref || seenRefs.has(`pc:${ref}:${pc.change}`)) continue;
      const item = ledgerById.get(ref);
      if (!item) continue;
      const stillOpen =
        item.type === 'proposal' ? isOpenProposalStatus(item.status) : item.status === 'open';
      if (!stillOpen) continue;
      if (isAuthorOfItem(item, input.agentId, undefined, input.agentName)) continue;
      seenRefs.add(`pc:${ref}:${pc.change}`);
      const verb = pc.change === 'withdrawn' ? 'withdraw' : 'revise';
      lines.push(
        `- ${item.id} (your "${pc.change}" note): ignored because only the item's author can ${verb} it.`
      );
    }
  }

  // 3. Last-round proposals that matched an existing earlier or other-author proposal.
  for (const turn of ownPrevTurns) {
    if (!turn.output) continue;
    for (const prop of turn.output.proposals ?? []) {
      if (lines.length >= MAX_LAST_ROUND_RECEIPT_LINES) break;
      if (!prop.text?.trim()) continue;
      const match = input.ledger.find((item) => {
        if (item.type !== 'proposal') return false;
        const isEarlierOrOther =
          item.round < prevRound || !isAuthorOfItem(item, input.agentId, undefined, input.agentName);
        if (!isEarlierOrOther) return false;
        return computeProposalDuplicateMetrics(prop.text, item.text).isDuplicate;
      });
      if (!match || seenRefs.has(`dup:${match.id}`)) continue;
      seenRefs.add(`dup:${match.id}`);
      lines.push(
        `- Your proposal "${getOneLineSnippet(prop.text)}" matched existing ${match.id} instead of opening a duplicate.`
      );
    }
  }

  return lines.slice(0, MAX_LAST_ROUND_RECEIPT_LINES);
}

export const MAX_ROUND_CHANGES_LINES = 8;

/**
 * Builds a concise diff summary of ledger items newly created or status-updated
 * in the immediately preceding round (Round 2+ only).
 */
export function buildRoundChangesSummaryLines(input: {
  roundNumber: number;
  ledger: readonly LedgerItemRecord[];
}): string[] {
  if (input.roundNumber < 2) return [];
  const prevRound = input.roundNumber - 1;
  const opened: string[] = [];
  const updated: string[] = [];

  for (const item of input.ledger) {
    if (item.round === prevRound) {
      const sev = item.severity ? ` [${item.severity.toUpperCase()}]` : '';
      opened.push(`- Newly opened ${item.id} (${item.type}${sev}): ${getOneLineSnippet(item.text, 90)}`);
    } else if (item.updated_round === prevRound) {
      updated.push(`- Updated ${item.id} (${item.type} -> ${item.status}): ${getOneLineSnippet(item.text, 90)}`);
    }
  }

  return [...opened, ...updated].slice(0, MAX_ROUND_CHANGES_LINES);
}

const QUANT_OR_TEMPORAL_REQ_RE =
  /\b(?:annual(?:ly)?|rates?|percentages?|%|decade|last\s+\d+\s+years?|past\s+\d+\s+years?|compile\s+data|breakdown|trends?|statistics?|figures?|metrics?)\b/i;
const AUTHORITATIVE_SOURCE_RE =
  /(?:\.gov(?:\.[a-z]{2})?|\.edu(?:\.[a-z]{2})?|\.ac\.[a-z]{2}|\.int|\.org|\.pdf(?:\?|#|$))/i;

function buildResearchGapNudge(
  approvedReq: RequirementRecord,
  researchSources: ReadonlyArray<ResearchSourceRecord> | undefined,
  budgetRemaining: number
): string {
  if (budgetRemaining <= 0) return '';
  if (inferFinalOutputMode(approvedReq.content) !== 'document') return '';
  const reqText = formatRequirementsForContext(approvedReq.content);
  if (!QUANT_OR_TEMPORAL_REQ_RE.test(reqText)) return '';
  const sources = researchSources ?? [];
  const authoritativeCount = sources.filter((s) =>
    AUTHORITATIVE_SOURCE_RE.test(`${s.domain} ${s.url}`)
  ).length;
  if (sources.length >= 4 && authoritativeCount >= 2) return '';
  return '\n- Research gap detected: The requirements ask for specific figures, annual rates, or a bounded timeframe that are not yet backed by at least 2 primary/official sources (.gov/.edu/.org/.int/PDF). Spend remaining search budget on targeted queries for official datasets before approving or returning no_findings.';
}

export function buildAgentTurnContext(
  input: BuildAgentTurnContextInput
): BuildCollabContextResult {
  const safeWindow =
    Number.isFinite(input.contextWindow) && input.contextWindow > 0
      ? input.contextWindow
      : 16_000;
  const budgetTokens = Math.floor(safeWindow * 0.8);

  const isCrossReview = input.phase === 'cross_review';
  const researchEnabled = Boolean(input.researchEnabled);
  const canRequestResearch =
    researchEnabled && Boolean(input.agentCanResearch) && (input.researchBudgetRemaining ?? 0) > 0;
  const baseSystem = buildSystemPrompt(input.agent, input.tagsById, input.agentRules);
  const sharedProtocolBlocks = [
    AGENT_COLLAB_PROTOCOL,
    getAgentFactualObjectionProtocol(researchEnabled),
    AGENT_REQUIREMENT_CHANGE_PROTOCOL,
    AGENT_NO_RESTATE_OR_DUPLICATE_PROTOCOL,
    ...(canRequestResearch
      ? [
          `${RESEARCH_AGENT_PROTOCOL}\n- Remaining web search/fetch budget for this run: ${input.researchBudgetRemaining}.${buildResearchGapNudge(input.approvedReq, input.researchSources, input.researchBudgetRemaining ?? 0)}`,
        ]
      : []),
  ];
  const sourcePolicy = getAgentSourcePolicy(researchEnabled);
  const systemPrompt = isCrossReview
    ? [baseSystem, ...sharedProtocolBlocks, AGENT_CROSS_REVIEW_PROTOCOL, sourcePolicy].join('\n\n')
    : [baseSystem, ...sharedProtocolBlocks, sourcePolicy].join('\n\n');

  const handoff = input.handoff ?? null;
  const primaryTagName = input.agent.primary_tag
    ? input.tagsById.get(input.agent.primary_tag)?.name ?? input.agent.primary_tag
    : null;

  const handoffNotice = handoff
    ? handoff.notice ??
      formatHandoffNotice({
        agentName: input.agent.name,
        primaryTagName,
        roundNumber: input.roundNumber,
        step: handoff.step ?? 'agent_turn',
        previousModelName: handoff.previousModelName ?? null,
      })
    : null;

  // Separate other agents' previous outputs from this agent's own outputs on handoff
  const ownOutputsAll: RoundAgentOutputRecord[] = handoff
    ? handoff.agentOwnOutputs && handoff.agentOwnOutputs.length > 0
      ? handoff.agentOwnOutputs
      : input.previousRoundOutputs.filter((t) => t.agent_id === input.agent.id)
    : [];

  const mostRecentOwnOutput =
    ownOutputsAll.length > 0 ? ownOutputsAll[ownOutputsAll.length - 1] : null;
  const olderOwnOutputs =
    ownOutputsAll.length > 1 ? ownOutputsAll.slice(0, ownOutputsAll.length - 1) : [];

  const otherPrevOutputs = isCrossReview
    ? []
    : handoff
      ? input.previousRoundOutputs.filter((t) => t.agent_id !== input.agent.id)
      : input.previousRoundOutputs;

  const reqBlock = wrapUntrustedData(
    `1. Approved Requirements (v${input.approvedReq.version})`,
    formatRequirementsForContext(input.approvedReq.content)
  );

  const currentOutputsBlock = isCrossReview
    ? wrapUntrustedData(
        '4. All Agent Outputs This Round',
        formatStructuredOutputs(input.currentRoundOutputs, 'All Agent Outputs This Round')
      )
    : wrapUntrustedData(
        `5. Earlier Agent Outputs in Round ${input.roundNumber}`,
        formatStructuredOutputs(input.currentRoundOutputs, 'Earlier Agent Outputs')
      );

  const awaitingItems =
    input.roundNumber >= 2
      ? getAwaitingResponseItems(
          input.agent.id,
          input.ledger,
          input.previousRoundOutputs,
          input.previousRoundCrossReviewOutputs,
          input.agentHistoryOutputs,
          input.currentRoundOutputs
        )
      : [];

  const visibleAwaitingItems = awaitingItems.slice(0, MAX_AWAITING_RESPONSE_ITEMS);
  const omittedAwaitingItems = awaitingItems.slice(MAX_AWAITING_RESPONSE_ITEMS);
  const omittedAwaitingCount = omittedAwaitingItems.length;
  const omittedObjectionCount = omittedAwaitingItems.filter((i) => i.type === 'objection').length;
  const omittedProposalCount = omittedAwaitingItems.filter((i) => i.type === 'proposal').length;
  const omittedLabel =
    omittedProposalCount === 0
      ? `and ${omittedObjectionCount} more open objections (see ledger)`
      : omittedObjectionCount === 0
        ? `and ${omittedProposalCount} more open proposals (see ledger)`
        : `and ${omittedAwaitingCount} more open items (see ledger)`;

  const awaitingInstruction =
    'For every item listed, either accept it and propose a concrete fix, or rebut it with evidence. For each listed proposal, state agree, object, or propose a revision.';

  const awaitingBlock =
    visibleAwaitingItems.length > 0
      ? wrapUntrustedData(
          'Items Awaiting Your Response',
          [
            awaitingInstruction,
            ...visibleAwaitingItems.map((item) =>
              item.type === 'proposal'
                ? `- ${item.id} (by ${item.author_name}): ${getOneLineSnippet(item.text)}`
                : `- ${item.id}: ${getOneLineSnippet(item.text)}`
            ),
            ...(omittedAwaitingCount > 0 ? [omittedLabel] : []),
          ].join('\n')
        )
      : null;

  const ownRaisedItems = getOwnOpenRaisedItems(input.agent.id, input.ledger);
  const visibleOwnRaisedItems = ownRaisedItems.slice(0, MAX_OWN_RAISED_ITEMS);
  const omittedOwnRaisedCount = Math.max(0, ownRaisedItems.length - visibleOwnRaisedItems.length);
  const ownRaisedInstruction =
    "Refer to items only by the exact IDs shown; never use another item's ID for your own item.";

  const ownRaisedBlock =
    visibleOwnRaisedItems.length > 0
      ? wrapUntrustedData(
          'Items You Raised',
          [
            ownRaisedInstruction,
            ...visibleOwnRaisedItems.map(
              (item) => `- ${item.id}: ${getOneLineSnippet(item.text)}`
            ),
            ...(omittedOwnRaisedCount > 0
              ? [`and ${omittedOwnRaisedCount} more open items you raised (see ledger)`]
              : []),
          ].join('\n')
        )
      : null;

  const receiptLines = input.omitTrimmableRoundSummaries
    ? []
    : buildLastRoundReceiptLines({
        agentId: input.agent.id,
        agentName: input.agent.name,
        roundNumber: input.roundNumber,
        ledger: input.ledger,
        previousRoundOutputs: input.previousRoundOutputs,
        previousRoundCrossReviewOutputs: input.previousRoundCrossReviewOutputs,
      });
  const receiptBlock =
    receiptLines.length > 0
      ? wrapUntrustedData('Last Round Update on Your Items', receiptLines.join('\n'))
      : null;

  const roundChangesLines = input.omitTrimmableRoundSummaries
    ? []
    : buildRoundChangesSummaryLines({
        roundNumber: input.roundNumber,
        ledger: input.ledger,
      });
  const roundChangesBlock =
    roundChangesLines.length > 0
      ? wrapUntrustedData(`What Changed in Round ${input.roundNumber - 1}`, roundChangesLines.join('\n'))
      : null;

  const trimmedFocus =
    input.roundNumber >= 2 && typeof input.focusDirective === 'string'
      ? input.focusDirective.replace(/\s+/g, ' ').trim()
      : '';
  const focusBlock = trimmedFocus
    ? wrapUntrustedData("This Round's Focus", trimmedFocus.slice(0, 280))
    : null;

  const round2Line =
    input.roundNumber >= 2
      ? ` ${awaitingInstruction}`
      : '';
  const noNewPointsHint =
    !isCrossReview && input.roundNumber >= 2
      ? ' If you agree with the current ledger and have nothing new to add, you may set "no_new_points": true with empty objections and proposals (optional brief agreements only).'
      : '';

  const dateLine = formatCurrentUtcDateLine(input.now);
  const roundHeader = isCrossReview
    ? `${dateLine} Round ${input.roundNumber} of ${input.maxRounds} — Cross-Review Phase. Your agent ID is "${input.agent.id}" (${input.agent.name}). Follow the Collaboration Protocol and Cross-Review Protocol strictly and return ONLY JSON.${round2Line}`
    : `${dateLine} Round ${input.roundNumber} of ${input.maxRounds}. Your agent ID is "${input.agent.id}" (${input.agent.name}). Follow the Collaboration Protocol strictly and return ONLY JSON.${round2Line}${noNewPointsHint}`;

  const priorMemoryBlock = buildPriorRunMemoryBlock(input.priorRunMemory);
  const researchSourcesBlock =
    input.researchNoSourcesRetrieved
      ? wrapUntrustedData(
          'Verified Research Sources',
          'No sources were retrieved for your research request(s) (the search/fetch failed or returned no usable results). Complete your turn without citing new external sources, and label any unverified figures clearly.'
        )
      : researchEnabled || (input.researchSources && input.researchSources.length > 0)
        ? wrapUntrustedData(
            'Verified Research Sources',
            formatResearchSourcesForContext(input.researchSources ?? [])
          )
        : null;
  let includeOtherPrevOutputs = true;
  let includeResolvedLedger = true;
  let summaryMode: 'full' | 'short' | 'none' = 'full';
  let includeOlderOwnOutputs = true;
  let includeReceiptBlock = true;
  let includeRoundChangesBlock = true;
  let includePriorMemory = Boolean(priorMemoryBlock);
  let includeResearchSources = Boolean(researchSourcesBlock);

  const assembleUser = (): string => {
    const ledgerBlock = wrapUntrustedData(
      '2. Current Shared Ledger',
      formatLedgerForContext(input.ledger, {
        includeResolved: includeResolvedLedger,
        currentRound: input.roundNumber,
      })
    );

    let summaryText = input.latestSummary.trim() || 'No rolling summary yet (Round 1).';
    if (summaryMode === 'short' && summaryText.length > 320) {
      summaryText = `${summaryText.slice(0, 320)}... [summary shortened for context budget]`;
    } else if (summaryMode === 'none') {
      summaryText = '[Rolling summary omitted for context budget]';
    }
    const summaryBlock = wrapUntrustedData('3. Latest Rolling Summary', summaryText);

    const sections: string[] = [];
    if (handoffNotice) {
      sections.push(handoffNotice);
    }
    sections.push(roundHeader);
    if (focusBlock) {
      sections.push(focusBlock);
    }
    if (roundChangesBlock && includeRoundChangesBlock) {
      sections.push(roundChangesBlock);
    }
    if (awaitingBlock) {
      sections.push(awaitingBlock);
    }
    if (ownRaisedBlock) {
      sections.push(ownRaisedBlock);
    }
    if (receiptBlock && includeReceiptBlock) {
      sections.push(receiptBlock);
    }
    sections.push(reqBlock, ledgerBlock, summaryBlock);
    if (researchSourcesBlock && includeResearchSources) {
      sections.push(researchSourcesBlock);
    }
    if (priorMemoryBlock && includePriorMemory) {
      sections.push(priorMemoryBlock);
    }
    if (isCrossReview) {
      sections.push(currentOutputsBlock);
      const provisionalItems = assignRoundProvisionalIds(input.currentRoundOutputs);
      if (provisionalItems.length > 0) {
        sections.push(
          wrapUntrustedData(
            '4b. Provisional IDs for New Items This Round',
            formatRoundProvisionalIdsText(provisionalItems, 'cross_review')
          )
        );
      }
    } else {
      const prevLabel = handoff
        ? "4. Other Agents' Previous Round Structured Outputs"
        : '4. Previous Round Structured Outputs';
      const prevBlock = includeOtherPrevOutputs
        ? wrapUntrustedData(prevLabel, formatStructuredOutputs(otherPrevOutputs, prevLabel))
        : `# ${prevLabel}\n[Omitted for context budget]`;
      sections.push(prevBlock, currentOutputsBlock);
    }

    const ownRecentNum = isCrossReview ? 5 : 6;
    const ownOlderNum = isCrossReview ? 6 : 7;
    if (handoff && mostRecentOwnOutput) {
      sections.push(
        wrapUntrustedData(
          `${ownRecentNum}. Your Most Recent Structured Output (preserved across handoff)`,
          formatSingleAgentOutput(mostRecentOwnOutput, 'Most Recent Output')
        )
      );
    }
    if (handoff && olderOwnOutputs.length > 0) {
      sections.push(
        includeOlderOwnOutputs
          ? wrapUntrustedData(
              `${ownOlderNum}. Your Older Structured Outputs`,
              formatStructuredOutputs(olderOwnOutputs, 'Older Outputs')
            )
          : `# ${ownOlderNum}. Your Older Structured Outputs\n[Omitted for context budget]`
      );
    }

    return sections.join('\n\n');
  };

  let userContent = assembleUser();
  let estimated =
    estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;

  // Step 1 trim: other agents' previous-round outputs (skipped in cross-review; never trims All Agent Outputs This Round)
  if (!isCrossReview && estimated > budgetTokens && otherPrevOutputs.length > 0) {
    includeOtherPrevOutputs = false;
    userContent = assembleUser();
    estimated =
      estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }

  // Step 2 trim: resolved/superseded ledger entries
  if (estimated > budgetTokens) {
    includeResolvedLedger = false;
    userContent = assembleUser();
    estimated =
      estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }

  // Step 3 trim: rolling summary detail
  if (estimated > budgetTokens && input.latestSummary.trim().length > 320) {
    summaryMode = 'short';
    userContent = assembleUser();
    estimated =
      estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }
  if (estimated > budgetTokens && input.latestSummary.trim().length > 0) {
    summaryMode = 'none';
    userContent = assembleUser();
    estimated =
      estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }

  // Step 4 trim: round-changes diff, last-round receipt block & agent's own older outputs (never trims most recent own output)
  if (estimated > budgetTokens && roundChangesBlock && includeRoundChangesBlock) {
    includeRoundChangesBlock = false;
    userContent = assembleUser();
    estimated =
      estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }
  if (estimated > budgetTokens && receiptBlock && includeReceiptBlock) {
    includeReceiptBlock = false;
    userContent = assembleUser();
    estimated =
      estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }
  if (estimated > budgetTokens && priorMemoryBlock && includePriorMemory) {
    includePriorMemory = false;
    userContent = assembleUser();
    estimated =
      estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }
  if (estimated > budgetTokens && researchSourcesBlock && includeResearchSources) {
    includeResearchSources = false;
    userContent = assembleUser();
    estimated =
      estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }
  if (estimated > budgetTokens && handoff && olderOwnOutputs.length > 0) {
    includeOlderOwnOutputs = false;
    userContent = assembleUser();
    estimated =
      estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }

  if (estimated > budgetTokens) {
    return {
      ok: false,
      error: `Context too small for this model (estimated ${formatInt(estimated)} tokens exceeds 80% budget of ${formatInt(budgetTokens)} tokens for ${formatInt(safeWindow)}-token window). Approved requirements, open objections, and your most recent output cannot be trimmed.`,
      estimatedTokens: estimated,
      budgetTokens,
    };
  }

  const trimmedRoundChanges = Boolean(roundChangesBlock && !includeRoundChangesBlock);
  const trimmedReceipt = Boolean(receiptBlock && !includeReceiptBlock);
  const trimmedSections: string[] = [];
  if (!includeOtherPrevOutputs) {
    trimmedSections.push("other agents' previous outputs");
  }
  if (!includeResolvedLedger) {
    trimmedSections.push('resolved/superseded ledger entries');
  }
  if (summaryMode === 'short') {
    trimmedSections.push('rolling summary detail (shortened)');
  } else if (summaryMode === 'none') {
    trimmedSections.push('rolling summary detail (omitted)');
  }
  if (trimmedRoundChanges) {
    trimmedSections.push('last-round changes summary');
  }
  if (priorMemoryBlock && !includePriorMemory) {
    trimmedSections.push('prior run memory');
  }
  if (researchSourcesBlock && !includeResearchSources) {
    trimmedSections.push('verified research sources');
  }
  if (trimmedReceipt) {
    trimmedSections.push('last-round receipt on your items');
  }
  if (!includeOlderOwnOutputs) {
    trimmedSections.push("agent's own older outputs");
  }

  return {
    ok: true,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
    trim: {
      estimatedTokens: estimated,
      budgetTokens,
      contextWindow: safeWindow,
      trimmedPreviousOutputs: !includeOtherPrevOutputs,
      trimmedOtherOutputs: !includeOtherPrevOutputs,
      trimmedResolvedLedger: !includeResolvedLedger,
      trimmedSummary: summaryMode !== 'full',
      trimmedAgentOlderOutputs: !includeOlderOwnOutputs,
      ...(trimmedRoundChanges ? { trimmedRoundChanges: true } : {}),
      ...(trimmedReceipt ? { trimmedReceipt: true } : {}),
      trimmedSections,
    },
  };
}

/**
 * Computes the minimum non-trimmable token count required to hand off an agent turn
 * (role prompt + handoff notice + requirements + open objections/issues + earlier same-round outputs + most recent own output).
 * Used by selectFailoverCandidate() to verify a replacement model fits at 80% context budget.
 */
export function computeMinimumHandoffTokens(
  input: Omit<BuildAgentTurnContextInput, 'contextWindow'>
): number {
  const probe = buildAgentTurnContext({
    ...input,
    contextWindow: 10_000_000,
    latestSummary: '',
    omitTrimmableRoundSummaries: true,
    previousRoundOutputs: input.handoff
      ? input.previousRoundOutputs.filter((t) => t.agent_id === input.agent.id)
      : [],
    previousRoundCrossReviewOutputs: input.handoff
      ? input.previousRoundCrossReviewOutputs?.filter((t) => t.agent_id === input.agent.id)
      : undefined,
    agentHistoryOutputs: input.agentHistoryOutputs
      ? input.agentHistoryOutputs.filter((t) => t.agent_id === input.agent.id)
      : undefined,
    ledger: input.ledger.filter((i) =>
      i.type === 'proposal'
        ? isOpenProposalStatus(i.status)
        : i.status === 'open' || i.status === 'active'
    ),
    handoff: input.handoff
      ? {
          ...input.handoff,
          agentOwnOutputs:
            input.handoff.agentOwnOutputs && input.handoff.agentOwnOutputs.length > 0
              ? [input.handoff.agentOwnOutputs[input.handoff.agentOwnOutputs.length - 1]]
              : undefined,
        }
      : { step: 'agent_turn' },
  });
  return probe.ok ? probe.trim.estimatedTokens : probe.estimatedTokens;
}

export interface BuildOrchestratorUpdateContextInput {
  orchestrator: AgentRecord;
  orchestratorPrompt: string;
  approvedReq: RequirementRecord;
  ledger: LedgerItemRecord[];
  previousSummary: string;
  round: RoundRecord;
  contextWindow: number;
  handoff?: HandoffContextInput | null;
  /** Optional compact cross-run brief injected as non-binding context. */
  priorRunMemory?: string | null;
  /** Optional injectable timestamp/date for deterministic UTC date header in tests. */
  now?: number | Date;
}

/**
 * Shared-memory context builder for the orchestrator's end-of-round ledger update.
 */
export function buildOrchestratorUpdateContext(
  input: BuildOrchestratorUpdateContextInput
): BuildCollabContextResult {
  const safeWindow =
    Number.isFinite(input.contextWindow) && input.contextWindow > 0
      ? input.contextWindow
      : 16_000;
  const budgetTokens = Math.floor(safeWindow * 0.8);

  const baseSystem = buildSystemPrompt(
    input.orchestrator,
    {},
    '',
    input.orchestratorPrompt
  );
  const systemPrompt = `${baseSystem}\n\n${ORCHESTRATOR_LEDGER_PROTOCOL}\n${ORCHESTRATOR_REQUIREMENT_CHANGE_AND_AUTHOR_RULE}`;

  const handoff = input.handoff ?? null;
  const handoffNotice = handoff
    ? handoff.notice ??
      formatHandoffNotice({
        agentName: input.orchestrator.name,
        primaryTagName: 'Orchestrator',
        roundNumber: input.round.number,
        step: handoff.step ?? 'orchestrator_update',
        previousModelName: handoff.previousModelName ?? null,
      })
    : null;

  const reqBlock = wrapUntrustedData(
    `Approved Requirements (v${input.approvedReq.version})`,
    formatRequirementsForContext(input.approvedReq.content)
  );

  const crossReviewOutputs = input.round.cross_review_outputs ?? [];
  const outputsBody =
    crossReviewOutputs.length > 0
      ? [
          formatStructuredOutputs(
            input.round.agent_outputs,
            `Phase 1 — Initial Agent Turns (Round ${input.round.number})`
          ),
          '',
          formatStructuredOutputs(
            crossReviewOutputs,
            `Phase 2 — Cross-Review Turns (Round ${input.round.number})`
          ),
        ].join('\n')
      : formatStructuredOutputs(input.round.agent_outputs, 'Round Outputs');

  const outputsBlock = wrapUntrustedData(
    `Structured Agent Outputs from Round ${input.round.number}`,
    outputsBody
  );

  const awaitingDisposition = input.ledger
    .filter(
      (item) =>
        item.type === 'proposal' &&
        isOpenProposalStatus(item.status) &&
        item.round < input.round.number &&
        !isEscalatedActiveItem(item)
    )
    .sort((a, b) => {
      if (a.round !== b.round) return a.round - b.round;
      if (a.created_at !== b.created_at) return a.created_at - b.created_at;
      return a.id.localeCompare(b.id);
    });

  const proposalsAwaitingBlock =
    awaitingDisposition.length > 0
      ? wrapUntrustedData(
          'Proposals awaiting disposition',
          awaitingDisposition
            .map((item) => {
              const roundsOpen = Math.max(1, input.round.number - item.round);
              return `- ${item.id} (${item.status}, by ${item.author_name}, open ${roundsOpen} round${roundsOpen === 1 ? '' : 's'}): ${getOneLineSnippet(item.text)}`;
            })
            .join('\n')
        )
      : null;

  const allRoundTurns = [...input.round.agent_outputs, ...crossReviewOutputs];
  const agreedByNonAuthor = new Set<string>();
  const ledgerById = new Map(input.ledger.map((item) => [item.id, item]));
  for (const turn of allRoundTurns) {
    if (turn.status !== 'valid' || !turn.output) continue;
    for (const ag of turn.output.agreements) {
      const target = ledgerById.get(ag.ref);
      if (target && target.type === 'objection' && target.author_agent !== turn.agent_id) {
        agreedByNonAuthor.add(target.id);
      }
    }
  }

  const proposalsInLedger = input.ledger.filter((item) => item.type === 'proposal');
  const severityRank = (sev: LedgerItemRecord['severity']): number => {
    switch (sev) {
      case 'critical':
        return 4;
      case 'high':
        return 3;
      case 'medium':
        return 2;
      case 'low':
        return 1;
      default:
        return 0;
    }
  };
  const hasLinkedProposal = (objection: LedgerItemRecord): boolean => {
    const idRe = new RegExp(`\\b${objection.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    const fixText = objection.fix?.trim() ?? '';
    return proposalsInLedger.some((p) => {
      if (p.target_id === objection.id) return true;
      if (idRe.test(p.text)) return true;
      if (
        fixText &&
        (p.status === 'open' || p.status === 'revised' || p.status === 'accepted') &&
        computeProposalDuplicateMetrics(p.text, fixText).isDuplicate
      ) {
        return true;
      }
      return false;
    });
  };

  const objectionsReadyForProposal = input.ledger
    .filter((item) => {
      if (item.type !== 'objection' || item.status !== 'open') return false;
      if (isEscalatedActiveItem(item)) return false;
      if (!item.fix?.trim()) return false;
      const triggeredByFocused =
        input.round.kind === 'focused' && item.round === input.round.number;
      const triggeredByAgreement = agreedByNonAuthor.has(item.id);
      if (!triggeredByFocused && !triggeredByAgreement) return false;
      return !hasLinkedProposal(item);
    })
    .sort((a, b) => {
      const sevDiff = severityRank(b.severity) - severityRank(a.severity);
      if (sevDiff !== 0) return sevDiff;
      if (a.round !== b.round) return a.round - b.round;
      return a.id.localeCompare(b.id);
    })
    .slice(0, 3);

  const objectionsReadyBlock =
    objectionsReadyForProposal.length > 0
      ? wrapUntrustedData(
          'Objections ready for a resolution proposal',
          objectionsReadyForProposal
            .map(
              (item) =>
                `- ${item.id} (${item.severity ?? 'unrated'}, by ${item.author_name}, round ${item.round}): ${getOneLineSnippet(item.text)}\n  Suggested fix: ${getOneLineSnippet(item.fix ?? '')}`
            )
            .join('\n')
        )
      : null;

  const priorMemoryBlock = buildPriorRunMemoryBlock(input.priorRunMemory);
  let includeResolvedLedger = true;
  let summaryMode: 'full' | 'short' | 'none' = 'full';
  let includePriorMemory = Boolean(priorMemoryBlock);

  const assembleUser = (): string => {
    const ledgerBlock = wrapUntrustedData(
      'Current Shared Ledger',
      formatLedgerForContext(input.ledger, {
        includeResolved: includeResolvedLedger,
        currentRound: input.round.number,
      })
    );

    let summaryText = input.previousSummary.trim() || 'None yet (this is Round 1).';
    if (summaryMode === 'short' && summaryText.length > 320) {
      summaryText = `${summaryText.slice(0, 320)}... [shortened for context budget]`;
    } else if (summaryMode === 'none') {
      summaryText = '[Previous summary omitted for context budget]';
    }

    const sections: string[] = [];
    if (handoffNotice) {
      sections.push(handoffNotice);
    }
    const focusedLine =
      input.round.kind === 'focused' && input.round.lens
        ? `This was a focused pass with lens "${input.round.lens}"; turn each reported finding into a ledger item (${input.round.lens === 'coverage' ? 'proposal' : 'objection'}).`
        : null;
    sections.push(
      `${formatCurrentUtcDateLine(input.now)} End of Round ${input.round.number} of ${input.round.max_rounds}. Produce ledger_operations and an updated rolling_summary (max 300 words).${focusedLine ? ` ${focusedLine}` : ''}`,
      reqBlock,
      ledgerBlock
    );
    if (proposalsAwaitingBlock) {
      sections.push(proposalsAwaitingBlock);
    }
    if (objectionsReadyBlock) {
      sections.push(objectionsReadyBlock);
    }
    sections.push(
      wrapUntrustedData('Previous Rolling Summary', summaryText),
      ...(priorMemoryBlock && includePriorMemory ? [priorMemoryBlock] : []),
      outputsBlock
    );
    const provisionalItems = assignRoundProvisionalIds(input.round.agent_outputs);
    if (provisionalItems.length > 0) {
      sections.push(
        wrapUntrustedData(
          'Provisional IDs for Phase 1 Items This Round',
          formatRoundProvisionalIdsText(provisionalItems, 'orchestrator')
        )
      );
    }

    return sections.join('\n\n');
  };

  let userContent = assembleUser();
  let estimated =
    estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;

  if (estimated > budgetTokens) {
    includeResolvedLedger = false;
    userContent = assembleUser();
    estimated =
      estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }
  if (estimated > budgetTokens && input.previousSummary.trim().length > 320) {
    summaryMode = 'short';
    userContent = assembleUser();
    estimated =
      estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }
  if (estimated > budgetTokens && input.previousSummary.trim().length > 0) {
    summaryMode = 'none';
    userContent = assembleUser();
    estimated =
      estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }
  if (estimated > budgetTokens && priorMemoryBlock && includePriorMemory) {
    includePriorMemory = false;
    userContent = assembleUser();
    estimated =
      estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }

  if (estimated > budgetTokens) {
    return {
      ok: false,
      error: `Context too small for this model (estimated ${formatInt(estimated)} tokens exceeds 80% budget of ${formatInt(budgetTokens)} tokens).`,
      estimatedTokens: estimated,
      budgetTokens,
    };
  }

  const trimmedSections: string[] = [];
  if (!includeResolvedLedger) {
    trimmedSections.push('resolved/superseded ledger entries');
  }
  if (summaryMode === 'short') {
    trimmedSections.push('rolling summary detail (shortened)');
  } else if (summaryMode === 'none') {
    trimmedSections.push('rolling summary detail (omitted)');
  }

  return {
    ok: true,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
    trim: {
      estimatedTokens: estimated,
      budgetTokens,
      contextWindow: safeWindow,
      trimmedPreviousOutputs: false,
      trimmedOtherOutputs: false,
      trimmedResolvedLedger: !includeResolvedLedger,
      trimmedSummary: summaryMode !== 'full',
      trimmedAgentOlderOutputs: false,
      trimmedSections,
    },
  };
}

export function computeMinimumOrchestratorHandoffTokens(
  input: Omit<BuildOrchestratorUpdateContextInput, 'contextWindow'>
): number {
  const probe = buildOrchestratorUpdateContext({
    ...input,
    contextWindow: 10_000_000,
    previousSummary: '',
    ledger: input.ledger.filter((i) =>
      i.type === 'proposal'
        ? isOpenProposalStatus(i.status)
        : i.status === 'open' || i.status === 'active'
    ),
    handoff: input.handoff ?? { step: 'orchestrator_update' },
  });
  return probe.ok ? probe.trim.estimatedTokens : probe.estimatedTokens;
}

export interface BuildStallRulingContextInput {
  orchestrator: AgentRecord;
  orchestratorPrompt: string;
  approvedReq: RequirementRecord;
  ledger: LedgerItemRecord[];
  stalledItems: LedgerItemRecord[];
  stallReason: 'deadlock' | 'no_progress';
  rounds: RoundRecord[];
  previousSummary: string;
  roundNumber: number;
  maxRounds: number;
  contextWindow: number;
  handoff?: HandoffContextInput | null;
  /** Optional injectable timestamp/date for deterministic UTC date header in tests. */
  now?: number | Date;
}

function summarizeResponsesForItem(itemId: string, rounds: RoundRecord[]): string {
  const responses: string[] = [];
  for (const round of [...rounds].sort((a, b) => a.number - b.number)) {
    const turns = [...round.agent_outputs, ...(round.cross_review_outputs ?? [])];
    for (const turn of turns) {
      if (turn.status !== 'valid' || !turn.output) continue;
      for (const ag of turn.output.agreements) {
        if (ag.ref?.trim() === itemId) {
          responses.push(`R${round.number} ${turn.agent_name}: agreed${ag.note ? ` (${getOneLineSnippet(ag.note, 80)})` : ''}`);
        }
      }
      for (const obj of turn.output.objections) {
        if (obj.target?.trim() === itemId) {
          responses.push(`R${round.number} ${turn.agent_name}: objected [${obj.severity}] (${getOneLineSnippet(obj.text, 80)})`);
        } else if (obj.repeats?.trim() === itemId) {
          responses.push(`R${round.number} ${turn.agent_name}: repeated objection`);
        }
      }
      for (const prop of turn.output.proposals) {
        if (prop.revises?.trim() === itemId) {
          responses.push(`R${round.number} ${turn.agent_name}: proposed revision (${getOneLineSnippet(prop.text, 80)})`);
        }
      }
      for (const pc of turn.output.position_changes) {
        if (pc.ref?.trim() === itemId) {
          responses.push(`R${round.number} ${turn.agent_name}: ${pc.change}${pc.note ? ` (${getOneLineSnippet(pc.note, 80)})` : ''}`);
        }
      }
    }
  }
  return responses.length > 0 ? responses.join('; ') : 'None recorded';
}

function formatStalledItemsForContext(
  stalledItems: LedgerItemRecord[],
  roundNumber: number,
  rounds: RoundRecord[]
): string {
  if (stalledItems.length === 0) return 'None.';
  return stalledItems
    .map((item) => {
      const roundsOpen = Math.max(1, roundNumber - item.round + 1);
      const lines = [
        `- ${item.id} (${item.type}, status: ${item.status}, severity: ${item.severity ?? 'n/a'}, author: ${item.author_name}, open ${roundsOpen} round${roundsOpen === 1 ? '' : 's'}${item.requires_user_approval ? ', REQUIRES USER APPROVAL' : ''})`,
        `  Text: ${item.text}`,
      ];
      if (item.evidence?.trim()) {
        lines.push(`  Evidence: ${item.evidence.trim()}`);
      }
      if (item.fix?.trim()) {
        lines.push(`  Proposed fix: ${item.fix.trim()}`);
      }
      lines.push(`  Agent responses: ${summarizeResponsesForItem(item.id, rounds)}`);
      return lines.join('\n');
    })
    .join('\n');
}

/**
 * Compact context builder for the Orchestrator stall-ruling call.
 * Includes approved requirements, stalled items with response summaries,
 * rolling summary, and compact open-ledger view. No full transcripts.
 */
export function buildStallRulingContext(
  input: BuildStallRulingContextInput
): BuildCollabContextResult {
  const safeWindow =
    Number.isFinite(input.contextWindow) && input.contextWindow > 0
      ? input.contextWindow
      : 16_000;
  const budgetTokens = Math.floor(safeWindow * 0.8);

  const baseSystem = buildSystemPrompt(
    input.orchestrator,
    {},
    '',
    input.orchestratorPrompt
  );
  const systemPrompt = `${baseSystem}\n\n${ORCHESTRATOR_STALL_RULING_PROTOCOL}`;

  const handoff = input.handoff ?? null;
  const handoffNotice = handoff
    ? handoff.notice ??
      formatHandoffNotice({
        agentName: input.orchestrator.name,
        primaryTagName: 'Orchestrator',
        roundNumber: input.roundNumber,
        step: handoff.step ?? 'orchestrator_update',
        previousModelName: handoff.previousModelName ?? null,
      })
    : null;

  const reqBlock = wrapUntrustedData(
    `Approved Requirements (v${input.approvedReq.version})`,
    formatRequirementsForContext(input.approvedReq.content)
  );
  const stalledBlock = wrapUntrustedData(
    `Stalled Items (reason: ${input.stallReason})`,
    formatStalledItemsForContext(input.stalledItems, input.roundNumber, input.rounds)
  );
  const openLedgerBlock = wrapUntrustedData(
    'Open Shared Ledger (compact)',
    formatLedgerForContext(input.ledger, { includeResolved: false })
  );

  let summaryMode: 'full' | 'short' | 'none' = 'full';
  let includeOpenLedger = true;

  const assembleUser = (): string => {
    let summaryText = input.previousSummary.trim() || 'None yet.';
    if (summaryMode === 'short' && summaryText.length > 320) {
      summaryText = `${summaryText.slice(0, 320)}... [shortened for context budget]`;
    } else if (summaryMode === 'none') {
      summaryText = '[Rolling summary omitted for context budget]';
    }
    const sections: string[] = [];
    if (handoffNotice) sections.push(handoffNotice);
    sections.push(
      `${formatCurrentUtcDateLine(input.now)} Stall Ruling — Round ${input.roundNumber} of ${input.maxRounds}. Issue one ruling for each stalled item below and a brief summary.`,
      reqBlock,
      stalledBlock
    );
    if (includeOpenLedger) {
      sections.push(openLedgerBlock);
    }
    sections.push(wrapUntrustedData('Latest Rolling Summary', summaryText));
    return sections.join('\n\n');
  };

  let userContent = assembleUser();
  let estimated = estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;

  if (estimated > budgetTokens) {
    includeOpenLedger = false;
    userContent = assembleUser();
    estimated = estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }
  if (estimated > budgetTokens && input.previousSummary.trim().length > 320) {
    summaryMode = 'short';
    userContent = assembleUser();
    estimated = estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }
  if (estimated > budgetTokens && input.previousSummary.trim().length > 0) {
    summaryMode = 'none';
    userContent = assembleUser();
    estimated = estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }

  if (estimated > budgetTokens) {
    return {
      ok: false,
      error: `Context too small for stall ruling (estimated ${formatInt(estimated)} tokens exceeds 80% budget of ${formatInt(budgetTokens)} tokens).`,
      estimatedTokens: estimated,
      budgetTokens,
    };
  }

  const trimmedSections: string[] = [];
  if (!includeOpenLedger) trimmedSections.push('open ledger overview');
  if (summaryMode === 'short') trimmedSections.push('rolling summary detail (shortened)');
  else if (summaryMode === 'none') trimmedSections.push('rolling summary detail (omitted)');

  return {
    ok: true,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
    trim: {
      estimatedTokens: estimated,
      budgetTokens,
      contextWindow: safeWindow,
      trimmedPreviousOutputs: false,
      trimmedOtherOutputs: false,
      trimmedResolvedLedger: true,
      trimmedSummary: summaryMode !== 'full',
      trimmedAgentOlderOutputs: false,
      trimmedSections,
    },
  };
}

export function computeMinimumStallRulingHandoffTokens(
  input: Omit<BuildStallRulingContextInput, 'contextWindow'>
): number {
  const probe = buildStallRulingContext({
    ...input,
    contextWindow: 10_000_000,
    previousSummary: '',
    ledger: [],
    handoff: input.handoff ?? { step: 'orchestrator_update' },
  });
  return probe.ok ? probe.trim.estimatedTokens : probe.estimatedTokens;
}

export interface BuildFocusedPassContextInput {
  agent: AgentRecord;
  tagsById: Map<string, TagRecord>;
  agentRules: string;
  approvedReq: RequirementRecord;
  ledger: LedgerItemRecord[];
  latestSummary: string;
  lens: FocusedPassLens;
  roundNumber: number;
  maxRounds: number;
  contextWindow: number;
  handoff?: HandoffContextInput | null;
  researchEnabled?: boolean;
  agentCanResearch?: boolean;
  researchBudgetRemaining?: number;
  researchSources?: ResearchSourceRecord[];
  researchNoSourcesRetrieved?: boolean;
  /** Optional injectable timestamp/date for deterministic UTC date header in tests. */
  now?: number | Date;
}

/**
 * Lean context builder for focused passes:
 * Includes ONLY role prompt + focused pass protocol + lens instruction,
 * approved requirements, current ledger, and latest rolling summary.
 * Excludes previous-round outputs, same-round outputs, and awaiting/own-raised lists.
 */
export function buildFocusedPassContext(
  input: BuildFocusedPassContextInput
): BuildCollabContextResult {
  const safeWindow =
    Number.isFinite(input.contextWindow) && input.contextWindow > 0
      ? input.contextWindow
      : 16_000;
  const budgetTokens = Math.floor(safeWindow * 0.8);

  const researchEnabled = Boolean(input.researchEnabled);
  const canRequestResearch =
    researchEnabled && Boolean(input.agentCanResearch) && (input.researchBudgetRemaining ?? 0) > 0;
  const baseSystem = buildSystemPrompt(input.agent, input.tagsById, input.agentRules);
  const lensInstruction = getFocusedPassLensInstruction(input.lens, researchEnabled);
  const systemParts = [
    baseSystem,
    AGENT_FOCUSED_PASS_PROTOCOL,
    lensInstruction,
    ...(canRequestResearch
      ? [
          `${RESEARCH_AGENT_PROTOCOL}\n- Remaining web search/fetch budget for this run: ${input.researchBudgetRemaining}.${buildResearchGapNudge(input.approvedReq, input.researchSources, input.researchBudgetRemaining ?? 0)}`,
        ]
      : []),
    getAgentSourcePolicy(researchEnabled),
  ];
  const systemPrompt = systemParts.join('\n\n');

  const handoff = input.handoff ?? null;
  const primaryTagName = input.agent.primary_tag
    ? input.tagsById.get(input.agent.primary_tag)?.name ?? input.agent.primary_tag
    : null;
  const handoffNotice = handoff
    ? handoff.notice ??
      formatHandoffNotice({
        agentName: input.agent.name,
        primaryTagName,
        roundNumber: input.roundNumber,
        step: handoff.step ?? 'agent_turn',
        previousModelName: handoff.previousModelName ?? null,
      })
    : null;

  const reqBlock = wrapUntrustedData(
    `1. Approved Requirements (v${input.approvedReq.version})`,
    formatRequirementsForContext(input.approvedReq.content)
  );
  const numberedPartsBlock =
    input.lens === 'coverage'
      ? (() => {
          const numbered = formatNumberedRequirementParts(
            input.approvedReq.content,
            COVERAGE_REQUIREMENT_PART_OPTIONS
          );
          return wrapUntrustedData(
            '1b. Numbered Requirement Parts (check every listed ID in coverage_check)',
            numbered.text || 'No structured requirement parts listed.'
          );
        })()
      : null;
  const coverageEvidenceBlock =
    input.lens === 'coverage'
      ? (() => {
          const evidenceItems = input.ledger
            .filter(
              (item) =>
                (item.type === 'proposal' && item.status === 'accepted') ||
                (item.type === 'decision' && item.status === 'active') ||
                item.status === 'resolved'
            )
            .slice(0, 20);
          const evidenceLines = [
            'Closed or accepted items count as coverage; an empty open list does not mean a part is uncovered.',
            ...(evidenceItems.length > 0
              ? evidenceItems.map((item) => {
                  const text =
                    item.text.length > 300 ? `${item.text.slice(0, 297)}...` : item.text;
                  return `- ${item.id} (${item.type}, ${item.status}): ${text}`;
                })
              : ['No accepted proposals, active decisions, or resolved items yet.']),
          ];
          return wrapUntrustedData(
            '1c. Coverage evidence: accepted proposals, active decisions and resolved items',
            evidenceLines.join('\n')
          );
        })()
      : null;
  const researchSourcesBlock =
    input.researchNoSourcesRetrieved
      ? wrapUntrustedData(
          'Verified Research Sources',
          'No sources were retrieved for your research request(s) (the search/fetch failed or returned no usable results). Complete your turn without citing new external sources, and label any unverified figures clearly.'
        )
      : input.researchSources && input.researchSources.length > 0
        ? wrapUntrustedData(
            'Verified Research Sources',
            formatResearchSourcesForContext(input.researchSources, 10)
          )
        : null;
  const header = `${formatCurrentUtcDateLine(input.now)} Focused Pass (${input.lens}) — Round ${input.roundNumber} of ${input.maxRounds}. Your agent ID is "${input.agent.id}" (${input.agent.name}). ${lensInstruction} Return ONLY JSON.`;

  let includeResolvedLedger = true;
  let summaryMode: 'full' | 'short' | 'none' = 'full';
  let includeResearchSources = Boolean(researchSourcesBlock);

  const assembleUser = (): string => {
    const ledgerBlock = wrapUntrustedData(
      '2. Current Shared Ledger',
      formatLedgerForContext(input.ledger, {
        includeResolved: includeResolvedLedger,
        currentRound: input.roundNumber,
      })
    );
    let summaryText = input.latestSummary.trim() || 'No rolling summary yet.';
    if (summaryMode === 'short' && summaryText.length > 320) {
      summaryText = `${summaryText.slice(0, 320)}... [summary shortened for context budget]`;
    } else if (summaryMode === 'none') {
      summaryText = '[Rolling summary omitted for context budget]';
    }
    const summaryBlock = wrapUntrustedData('3. Latest Rolling Summary', summaryText);

    const sections: string[] = [];
    if (handoffNotice) sections.push(handoffNotice);
    sections.push(header, reqBlock);
    if (numberedPartsBlock) sections.push(numberedPartsBlock);
    if (coverageEvidenceBlock) sections.push(coverageEvidenceBlock);
    sections.push(ledgerBlock, summaryBlock);
    if (researchSourcesBlock && includeResearchSources) sections.push(researchSourcesBlock);
    return sections.join('\n\n');
  };

  let userContent = assembleUser();
  let estimated = estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;

  if (estimated > budgetTokens) {
    includeResolvedLedger = false;
    userContent = assembleUser();
    estimated = estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }
  if (estimated > budgetTokens && input.latestSummary.trim().length > 320) {
    summaryMode = 'short';
    userContent = assembleUser();
    estimated = estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }
  if (estimated > budgetTokens && input.latestSummary.trim().length > 0) {
    summaryMode = 'none';
    userContent = assembleUser();
    estimated = estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }
  if (estimated > budgetTokens && researchSourcesBlock && includeResearchSources) {
    includeResearchSources = false;
    userContent = assembleUser();
    estimated = estimateTokens(systemPrompt) + estimateTokens(userContent) + 16;
  }

  if (estimated > budgetTokens) {
    return {
      ok: false,
      error: `Context too small for this model (estimated ${formatInt(estimated)} tokens exceeds 80% budget of ${formatInt(budgetTokens)} tokens).`,
      estimatedTokens: estimated,
      budgetTokens,
    };
  }

  const trimmedSections: string[] = [];
  if (!includeResolvedLedger) trimmedSections.push('resolved/superseded ledger entries');
  if (summaryMode === 'short') trimmedSections.push('rolling summary shortened');
  else if (summaryMode === 'none') trimmedSections.push('rolling summary omitted');
  if (researchSourcesBlock && !includeResearchSources) {
    trimmedSections.push('verified research sources');
  }

  return {
    ok: true,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
    trim: {
      estimatedTokens: estimated,
      budgetTokens,
      contextWindow: safeWindow,
      trimmedPreviousOutputs: false,
      trimmedOtherOutputs: false,
      trimmedResolvedLedger: !includeResolvedLedger,
      trimmedSummary: summaryMode !== 'full',
      trimmedAgentOlderOutputs: false,
      trimmedSections,
    },
  };
}


