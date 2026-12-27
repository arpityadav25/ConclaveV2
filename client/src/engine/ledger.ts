import type {
  AgentRecord,
  LedgerHistoryEntry,
  LedgerItemRecord,
  LedgerItemStatus,
  LedgerItemType,
  LedgerSeverity,
  RoundAgentOutputRecord,
  RoundProgress,
  RoundRecord,
  StallRulingEntry,
} from '@/db/types';
import { REQUIREMENT_CHANGE_PREFIX } from './prompts';

export const NEEDS_USER_APPROVAL_HISTORY_NOTE =
  'needs user approval: changes an approved requirement';

const RESOLVES_PREFIX_RE = /^(resolves\s+[A-Z]+-\d+\s*:\s*)/i;

export function hasRequirementChangePrefix(text: string): boolean {
  const trimmed = text.trimStart();
  const reqLower = REQUIREMENT_CHANGE_PREFIX.toLowerCase();
  if (trimmed.toLowerCase().startsWith(reqLower)) return true;
  const resolvesMatch = trimmed.match(RESOLVES_PREFIX_RE);
  if (resolvesMatch) {
    return trimmed.slice(resolvesMatch[0].length).trimStart().toLowerCase().startsWith(reqLower);
  }
  return false;
}

export function stripRequirementChangePrefix(text: string): string {
  const trimmed = text.trimStart();
  if (!hasRequirementChangePrefix(trimmed)) return trimmed.trim();
  const reqLower = REQUIREMENT_CHANGE_PREFIX.toLowerCase();
  if (trimmed.toLowerCase().startsWith(reqLower)) {
    return trimmed.slice(REQUIREMENT_CHANGE_PREFIX.length).trim();
  }
  const resolvesMatch = trimmed.match(RESOLVES_PREFIX_RE);
  if (resolvesMatch) {
    const rest = trimmed.slice(resolvesMatch[0].length).trimStart();
    if (rest.toLowerCase().startsWith(reqLower)) {
      return `${resolvesMatch[0]}${rest.slice(REQUIREMENT_CHANGE_PREFIX.length).trim()}`;
    }
  }
  return trimmed.trim();
}

const STYLE_PART_RE =
  /\b(?:tone|style|format|voice|voiceover|voice-over|narration|neutral|objective)\b/i;

const SUBSTANTIVE_TOPIC_CLAUSE_RE =
  /\b(?:about|regarding|covering|exploring|detailing|analyzing|analysing|examining|explain(?:ing)?|describ(?:e|ing)|addressing|focusing\s+on)\b/i;

/**
 * Returns true when a short (<= 12 word) requirement part purely specifies
 * tone, style, format, voice, or narration without a substantive topic clause.
 */
export function isStyleOrFormatPart(part: string): boolean {
  const words = part.trim().split(/\s+/).filter(Boolean).length;
  return words <= 12 && STYLE_PART_RE.test(part) && !SUBSTANTIVE_TOPIC_CLAUSE_RE.test(part);
}

export const LEDGER_PREFIX_BY_TYPE: Record<LedgerItemType, string> = {
  decision: 'D',
  open_issue: 'I',
  proposal: 'P',
  objection: 'O',
};

export const ALLOWED_STATUS_BY_TYPE: Record<LedgerItemType, readonly LedgerItemStatus[]> = {
  proposal: ['open', 'accepted', 'rejected', 'revised', 'withdrawn'],
  objection: ['open', 'resolved', 'withdrawn', 'accepted_risk'],
  open_issue: ['open', 'resolved'],
  decision: ['active', 'superseded'],
};

export function isValidStatusForType(
  type: LedgerItemType,
  status: string
): status is LedgerItemStatus {
  return (ALLOWED_STATUS_BY_TYPE[type] as readonly string[]).includes(status);
}

/**
 * Shared predicate for proposal "open" status: 'revised' means still open
 * with updated text awaiting acceptance/rejection/withdrawal.
 */
export function isOpenProposalStatus(status: LedgerItemStatus | string): boolean {
  return status === 'open' || status === 'revised';
}

/**
 * True when an item was escalated to the user and is still open (for proposals:
 * open or revised). Once closed, the escalated flag no longer affects gating.
 */
export function isEscalatedActiveItem(
  item: Pick<LedgerItemRecord, 'type' | 'status' | 'escalated'>
): boolean {
  if (!item.escalated) return false;
  return item.type === 'proposal'
    ? isOpenProposalStatus(item.status)
    : item.status === 'open';
}

/**
 * Returns per-agent objection raise counts.
 * Treats missing raises_by_agent on legacy records as { [author_agent]: raise_count }.
 */
export function getRaisesByAgent(item: LedgerItemRecord): Record<string, number> {
  if (item.raises_by_agent && typeof item.raises_by_agent === 'object') {
    return { ...item.raises_by_agent };
  }
  return { [item.author_agent]: item.raise_count ?? 1 };
}

/**
 * Generates the next sequential project-scoped ledger ID in code (never by a model).
 * Format: D-001, I-001, P-001, O-001.
 */
export function nextLedgerId(existing: LedgerItemRecord[], type: LedgerItemType): string {
  const prefix = LEDGER_PREFIX_BY_TYPE[type];
  let maxNum = 0;
  for (const item of existing) {
    if (item.type !== type) continue;
    const match = item.id.match(new RegExp(`^${prefix}-(\\d+)$`));
    if (match) {
      const n = Number.parseInt(match[1], 10);
      if (Number.isFinite(n) && n > maxNum) {
        maxNum = n;
      }
    }
  }
  return `${prefix}-${String(maxNum + 1).padStart(3, '0')}`;
}

export interface CreateLedgerOperation {
  op: 'create';
  type: LedgerItemType;
  text: string;
  severity: LedgerSeverity | null;
  author: string;
  target: string | null;
  evidence: string | null;
  fix: string | null;
  matches: string | null;
  provisional_id?: string | null;
}

export interface UpdateLedgerOperation {
  op: 'update';
  id: string;
  status: LedgerItemStatus | null;
  text: string | null;
  note: string | null;
  source?: 'orchestrator_update' | 'stall_ruling';
}

export type LedgerOperation = CreateLedgerOperation | UpdateLedgerOperation;

export interface ApplyLedgerResult {
  nextLedger: LedgerItemRecord[];
  appliedCreates: string[];
  appliedUpdates: string[];
  mergedObjections: string[];
  newObjections: Array<{ id: string; severity: LedgerSeverity }>;
  rejectedOps: string[];
  provisionalIdMap?: Record<string, string>;
}

export interface RoundProvisionalItem {
  provisionalId: string;
  type: 'proposal' | 'objection';
  agentId: string;
  agentName: string;
  index: number;
  text: string;
  severity?: LedgerSeverity | null;
  target?: string | null;
}

/**
 * Assigns deterministic provisional IDs (NEW-P1, NEW-P2, ..., NEW-O1, NEW-O2, ...)
 * to new proposals and objections raised in Phase 1 of a round so cross-review turns
 * and Orchestrator same-batch updates bind unambiguously even when items are suppressed
 * or reordered.
 */
export function assignRoundProvisionalIds(
  agentOutputs: readonly RoundAgentOutputRecord[]
): RoundProvisionalItem[] {
  const items: RoundProvisionalItem[] = [];
  let proposalSeq = 0;
  let objectionSeq = 0;
  for (const turn of agentOutputs) {
    if (turn.status !== 'valid' || !turn.output) continue;
    turn.output.proposals.forEach((prop, index) => {
      const text = prop.text?.trim();
      if (!text) return;
      proposalSeq += 1;
      items.push({
        provisionalId: `NEW-P${proposalSeq}`,
        type: 'proposal',
        agentId: turn.agent_id,
        agentName: turn.agent_name,
        index,
        text,
        target: prop.revises?.trim() || null,
      });
    });
    turn.output.objections.forEach((obj, index) => {
      const text = obj.text?.trim();
      if (!text) return;
      objectionSeq += 1;
      items.push({
        provisionalId: `NEW-O${objectionSeq}`,
        type: 'objection',
        agentId: turn.agent_id,
        agentName: turn.agent_name,
        index,
        text,
        severity: obj.severity ?? null,
        target: obj.target?.trim() || null,
      });
    });
  }
  return items;
}

export function formatRoundProvisionalIdsText(
  items: readonly RoundProvisionalItem[],
  audience: 'cross_review' | 'orchestrator'
): string {
  if (items.length === 0) return '';
  const header =
    audience === 'cross_review'
      ? 'When agreeing with, objecting to, revising, or withdrawing a new item raised in Phase 1 of this round, cite its provisional ID (NEW-P1, NEW-O1, ...) so references bind deterministically:'
      : 'Include "provisional_id" (e.g. "NEW-P1") on create ops for Phase 1 items below. You may reference that provisional_id on same-batch update ops so references bind even if duplicates are suppressed or reordered:';
  const lines = items.map((item) => {
    const snippet =
      item.text.length > 140 ? `${item.text.slice(0, 137).trimEnd()}...` : item.text;
    const sev = item.type === 'objection' && item.severity ? `, ${item.severity}` : '';
    return `- ${item.provisionalId} (${item.type}${sev}, by ${item.agentName}): ${snippet}`;
  });
  return [header, ...lines].join('\n');
}

function hasTargetChangedSinceRound(
  ledger: LedgerItemRecord[],
  targetId: string | null | undefined,
  sinceRound: number
): boolean {
  if (!targetId) return false;
  const target = ledger.find((i) => i.id === targetId);
  if (!target) return false;
  if (target.updated_round <= sinceRound) return false;
  if (target.type === 'proposal') {
    return (
      target.status === 'revised' ||
      target.status === 'accepted' ||
      target.status === 'rejected' ||
      target.status === 'withdrawn'
    );
  }
  if (target.type === 'objection' || target.type === 'open_issue') {
    return target.status !== 'open';
  }
  return target.status === 'superseded';
}

function resolveAuthorAgent(
  rawAuthor: string | null | undefined,
  agentsById: Map<string, AgentRecord>
): { authorAgent: string; authorName: string } {
  const trimmed = (rawAuthor ?? '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'orchestrator') {
    return { authorAgent: 'orchestrator', authorName: 'Orchestrator' };
  }

  const direct = agentsById.get(trimmed);
  if (direct) {
    return { authorAgent: direct.id, authorName: direct.name };
  }

  const lower = trimmed.toLowerCase();
  for (const rec of agentsById.values()) {
    if (rec.id.toLowerCase() === lower) {
      return { authorAgent: rec.id, authorName: rec.name };
    }
  }

  // Handle formats like "Skeptic (id: agent-3)" or "Skeptic (agent-3)"
  const parenIdMatch = trimmed.match(/\((?:id:\s*)?([^()]+)\)\s*$/i);
  if (parenIdMatch) {
    const candidateId = parenIdMatch[1].trim();
    const byParenId = agentsById.get(candidateId);
    if (byParenId) {
      return { authorAgent: byParenId.id, authorName: byParenId.name };
    }
  }

  // Fall back to unique display-name match (case-insensitive)
  const nameMatches: AgentRecord[] = [];
  for (const rec of agentsById.values()) {
    if (rec.name.trim().toLowerCase() === lower) {
      nameMatches.push(rec);
    }
  }
  if (nameMatches.length === 1) {
    return { authorAgent: nameMatches[0].id, authorName: nameMatches[0].name };
  }

  return { authorAgent: trimmed, authorName: trimmed };
}

export function isAuthorOfItem(
  item: LedgerItemRecord | null | undefined,
  agentId: string,
  agentsById?: Map<string, AgentRecord>,
  agentName?: string
): boolean {
  if (!item) return false;
  if (agentsById) {
    return resolveAuthorAgent(item.author_agent, agentsById).authorAgent === agentId;
  }
  const author = (item.author_agent ?? '').trim().toLowerCase();
  if (!author) return false;
  if (author === agentId.trim().toLowerCase()) return true;
  if (agentName && author === agentName.trim().toLowerCase()) return true;
  const parenIdMatch = (item.author_agent ?? '').trim().match(/\((?:id:\s*)?([^()]+)\)\s*$/i);
  if (parenIdMatch && parenIdMatch[1].trim().toLowerCase() === agentId.trim().toLowerCase()) {
    return true;
  }
  return false;
}

export const COVERAGE_GAP_PROPOSAL_PREFIX =
  'Plan coverage gaps: the accepted plan does not yet explicitly address:';
const MAX_CONSOLIDATED_GAP_PARTS = 8;

export function isSystemCoverageGapProposal(
  item: LedgerItemRecord | null | undefined
): boolean {
  return Boolean(
    item &&
      item.type === 'proposal' &&
      item.author_agent === 'orchestrator' &&
      item.text.startsWith(COVERAGE_GAP_PROPOSAL_PREFIX)
  );
}

function extractGapPartIds(item: LedgerItemRecord): Set<string> {
  const ids = new Set<string>();
  const textToScan = [item.text, ...(item.history ?? []).map((h) => h.note ?? '')].join(' ');
  for (const match of textToScan.matchAll(/\b(R\d+)\b/gi)) {
    ids.add(match[1].toUpperCase());
  }
  return ids;
}

export function isExplicitWithdrawalNote(note: string | undefined, refId?: string): boolean {
  if (!note) return false;
  if (!/\bwithdraw(?:n|ing|s)?\b|\bretract(?:ed|ing|s)?\b/i.test(note)) return false;
  // Reject explicit negations / refusals.
  if (
    /\b(?:not|n't|never|cannot|can't|won't|wouldn't|shouldn't|couldn't|refus(?:e|es|ed|ing)|declin(?:e|es|ed|ing)|without|no\s+longer\s+need\s+to|no\s+need\s+to|instead\s+of)\b.{0,24}\b(?:withdraw(?:n|ing|s)?|retract(?:ed|ing|s)?)\b/i.test(
      note
    )
  ) {
    return false;
  }
  // Reject hypothetical, conditional, future, interrogative, or request phrasing.
  if (
    /\b(?:would|will|'ll|might|may|could|should|shall|willing\s+to|ready\s+to|open\s+to|happy\s+to|prepared\s+to|consider(?:ing)?|propos(?:e|es|ed|ing)|recommend(?:s|ed|ing)?|ask(?:s|ed|ing)?(?:\s+\w+){0,3}\s+to|request(?:s|ed|ing)?(?:\s+\w+){0,3}\s+to)\s+(?:be\s+)?(?:withdraw(?:n|ing|s)?|retract(?:ed|ing|s)?)\b/i.test(
      note
    )
  ) {
    return false;
  }
  if (
    /\b(?:if|unless|until|when|once)\b[^.;]{0,60}\b(?:withdraw(?:n|ing|s)?|retract(?:ed|ing|s)?)\b/i.test(
      note
    )
  ) {
    return false;
  }
  if (/\b(?:withdraw(?:n|ing|s)?|retract(?:ed|ing|s)?)\b[^.!;]{0,20}\?/i.test(note)) {
    return false;
  }
  // Reject quoted mentions like `"withdraw"` or `'withdrawn'`.
  if (
    /["'`][^"'`]{0,24}\b(?:withdraw(?:n|ing|s)?|retract(?:ed|ing|s)?)\b[^"'`]{0,24}["'`]/i.test(
      note
    )
  ) {
    return false;
  }
  if (refId) {
    const normalizedRef = refId.trim().toUpperCase();
    const otherIds = Array.from(note.matchAll(/\b([DIPO]-\d{3,})\b/gi))
      .map((m) => m[1].toUpperCase())
      .filter((id) => id !== normalizedRef);
    if (otherIds.length > 0) {
      const escRef = normalizedRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const targetsSelf =
        new RegExp(
          `\\b(?:withdraw(?:n|ing|s)?|retract(?:ed|ing|s)?)\\s+(?:my|this|the|it\\b|${escRef}\\b)`,
          'i'
        ).test(note) ||
        new RegExp(
          `\\b${escRef}\\b\\s+(?:is|was|has been|had been|got|will be|should be)?\\s*(?:withdraw(?:n|ing|s)?|retract(?:ed|ing|s)?)\\b`,
          'i'
        ).test(note);
      if (!targetsSelf) {
        const targetsOther = otherIds.some((oid) => {
          const escOther = oid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          return (
            new RegExp(
              `\\b(?:withdraw(?:n|ing|s)?|retract(?:ed|ing|s)?)\\s+(?:the\\s+|my\\s+|their\\s+)?${escOther}\\b`,
              'i'
            ).test(note) ||
            new RegExp(
              `\\b${escOther}\\b\\s+(?:is|was|has been|had been|got|were|will be)?\\s*(?:withdraw(?:n|ing|s)?|retract(?:ed|ing|s)?)\\b`,
              'i'
            ).test(note) ||
            new RegExp(
              `(?:now that|after|once|since|because|given that|following)[^.;]*\\b${escOther}\\b[^.;]*\\b(?:withdraw(?:n|ing|s)?|retract(?:ed|ing|s)?)\\b`,
              'i'
            ).test(note)
          );
        });
        if (targetsOther) return false;
      }
    }
  }
  return true;
}

const LEDGER_REF_ID_RE = /\b([DIPO]-\d{3,})\b/g;

function extractReferencedLedgerIds(text: string | null | undefined): string[] {
  if (!text) return [];
  const ids = new Set<string>();
  for (const match of text.matchAll(LEDGER_REF_ID_RE)) {
    ids.add(match[1]);
  }
  return Array.from(ids);
}

/**
 * Checks whether an objection -> resolved update is backed by concrete ledger
 * evidence rather than vague future-tense agreement:
 * 1. The objection's own author withdrew or revised it this round, OR
 * 2. The update note/text cites a real proposal (accepted/revised) or active
 *    decision (including proposals transitioning to accepted/revised in the
 *    same batch), OR
 * 3. The objection's targeted proposal was revised or accepted in this round.
 */
function hasConcreteResolutionForObjection(
  item: LedgerItemRecord,
  op: UpdateLedgerOperation,
  roundNumber: number,
  working: LedgerItemRecord[],
  authorResolvedRefs: Set<string>,
  batchResolvedProposalIds: Set<string>,
  batchPendingApprovalIds: Set<string> = new Set()
): boolean {
  if (authorResolvedRefs.has(item.id)) return true;

  const isConcreteItem = (candidate: LedgerItemRecord | undefined): boolean => {
    if (!candidate) return false;
    if (candidate.type === 'proposal') {
      if (candidate.requires_user_approval === true || batchPendingApprovalIds.has(candidate.id)) {
        return false;
      }
      return (
        candidate.status === 'accepted' ||
        candidate.status === 'revised' ||
        batchResolvedProposalIds.has(candidate.id)
      );
    }
    if (candidate.type === 'decision') {
      return candidate.status === 'active';
    }
    return false;
  };

  const citedIds = [
    ...extractReferencedLedgerIds(op.note),
    ...extractReferencedLedgerIds(op.text),
  ];
  for (const refId of citedIds) {
    if (refId === item.id) continue;
    const refItem = working.find((i) => i.id === refId);
    if (isConcreteItem(refItem)) return true;
  }

  if (item.target_id) {
    const targetItem = working.find((i) => i.id === item.target_id);
    if (
      targetItem &&
      targetItem.type === 'proposal' &&
      targetItem.requires_user_approval !== true &&
      !batchPendingApprovalIds.has(targetItem.id) &&
      (targetItem.status === 'revised' || targetItem.status === 'accepted') &&
      (targetItem.updated_round === roundNumber || batchResolvedProposalIds.has(targetItem.id))
    ) {
      return true;
    }
  }

  return false;
}

function findPendingApprovalDependencyForObjection(
  item: LedgerItemRecord,
  op: UpdateLedgerOperation,
  roundNumber: number,
  working: LedgerItemRecord[],
  batchPendingApprovalIds: Set<string>
): string[] {
  const deps = new Set<string>();
  const isPendingApprovalProposal = (candidate: LedgerItemRecord | undefined): boolean => {
    if (!candidate || candidate.type !== 'proposal') return false;
    return candidate.requires_user_approval === true || batchPendingApprovalIds.has(candidate.id);
  };

  const citedIds = [
    ...extractReferencedLedgerIds(op.note),
    ...extractReferencedLedgerIds(op.text),
  ];
  for (const refId of citedIds) {
    if (refId === item.id) continue;
    const refItem = working.find((i) => i.id === refId);
    if (isPendingApprovalProposal(refItem)) {
      deps.add(refItem!.id);
    }
  }

  if (item.target_id) {
    const targetItem = working.find((i) => i.id === item.target_id);
    if (
      isPendingApprovalProposal(targetItem) &&
      (targetItem!.status === 'revised' ||
        targetItem!.status === 'accepted' ||
        targetItem!.updated_round === roundNumber ||
        batchPendingApprovalIds.has(targetItem!.id))
    ) {
      deps.add(targetItem!.id);
    }
  }

  return Array.from(deps).sort();
}

function findOpenPendingDecisionProposalsReferencingObjection(
  objectionId: string,
  opNote: string,
  opText: string,
  working: LedgerItemRecord[],
  roundAgentOutputs: RoundAgentOutputRecord[],
  batchPendingApprovalIds: Set<string>
): string[] {
  const matched = new Set<string>();
  const closingCited = new Set([
    ...extractReferencedLedgerIds(opNote),
    ...extractReferencedLedgerIds(opText),
  ]);

  const openApprovalProposals = working.filter(
    (i) =>
      i.type === 'proposal' &&
      isOpenProposalStatus(i.status) &&
      (i.requires_user_approval === true || batchPendingApprovalIds.has(i.id))
  );

  for (const prop of openApprovalProposals) {
    if (closingCited.has(prop.id)) {
      matched.add(prop.id);
      continue;
    }
    if (extractReferencedLedgerIds(prop.text).includes(objectionId)) {
      matched.add(prop.id);
      continue;
    }
    const propStripped = stripRequirementChangePrefix(prop.text);
    const rationaleMentions = roundAgentOutputs.some((turn) => {
      if (turn.status !== 'valid' || !turn.output) return false;
      return turn.output.proposals.some((ap) => {
        if (!ap.rationale || !extractReferencedLedgerIds(ap.rationale).includes(objectionId)) {
          return false;
        }
        if (ap.revises?.trim() === prop.id) return true;
        const apStripped = stripRequirementChangePrefix(ap.text ?? '');
        if (!apStripped) return false;
        const sim = computeSuggestionSimilarity(apStripped, propStripped);
        if (sim >= SUGGESTION_SIMILARITY_THRESHOLD) return true;
        if (hasRequirementChangePrefix(ap.text ?? '') && sim >= 0.4) return true;
        return false;
      });
    });
    if (rationaleMentions) {
      matched.add(prop.id);
    }
  }

  return Array.from(matched).sort();
}

function sanitizeNewObjectionTarget(
  rawTarget: string | null | undefined,
  authorAgent: string,
  roundNumber: number,
  working: LedgerItemRecord[]
): { targetId: string | null; rejectedReason: string | null } {
  const cleaned = normalizeLedgerTarget(rawTarget);
  if (!cleaned) return { targetId: null, rejectedReason: null };
  if (cleaned.toLowerCase() === 'requirements') {
    return { targetId: null, rejectedReason: null };
  }

  const targetItem = working.find((i) => i.id === cleaned);
  if (!targetItem) {
    if (/^[DIPO]-\d{3,}$/.test(cleaned)) {
      return {
        targetId: null,
        rejectedReason: `Objection target "${cleaned}" does not exist; cleared target_id.`,
      };
    }
    return { targetId: cleaned, rejectedReason: null };
  }

  if (
    targetItem.type === 'proposal' &&
    targetItem.round === roundNumber &&
    targetItem.author_agent === authorAgent
  ) {
    return {
      targetId: null,
      rejectedReason: `Objection cannot target author's own same-round proposal "${cleaned}"; cleared target_id.`,
    };
  }

  return { targetId: cleaned, rejectedReason: null };
}

/**
 * Pure, deterministic ledger mutation engine.
 * - Generates all new IDs in code.
 * - Rejects unknown IDs on update operations.
 * - Never hard-deletes items.
 * - Merges matched objections, increments raise_count, sets last_raised_round,
 *   and recomputes position_changed_since_last_raise.
 */
export function applyLedgerOperations(
  projectId: string,
  roundNumber: number,
  existingLedger: LedgerItemRecord[],
  operations: LedgerOperation[],
  agentsById: Map<string, AgentRecord>,
  roundAgentOutputs: RoundAgentOutputRecord[],
  now = Date.now(),
  previousRounds?: RoundRecord[]
): ApplyLedgerResult {
  const working: LedgerItemRecord[] = existingLedger.map((item) => ({
    ...item,
    history: item.history ? [...item.history] : [],
  }));
  const appliedCreates: string[] = [];
  const appliedUpdates: string[] = [];
  const mergedObjections: string[] = [];
  const newObjections: Array<{ id: string; severity: LedgerSeverity }> = [];
  const rejectedOps: string[] = [];
  // False-deadlock guard: count each agent's raise of a given objection at most once per round.
  const countedRaisesThisRound = new Set<string>();

  // Track each agent's most recent explicit stance on any ledger ID across
  // previousRounds plus current round (initial outputs followed by cross-review),
  // including the round number where that stance was recorded.
  const latestStanceByAgentAndRef = new Map<
    string,
    { stance: 'maintained' | 'revised' | 'withdrawn' | 'agree'; round: number }
  >();
  const checkIsAuthorOfItem = (
    item: LedgerItemRecord | null | undefined,
    agentId: string
  ): boolean => isAuthorOfItem(item, agentId, agentsById);
  const recordStanceTurn = (turn: RoundAgentOutputRecord, turnRound: number) => {
    if (turn.status !== 'valid' || !turn.output) return;
    for (const a of turn.output.agreements) {
      const ref = a.ref?.trim();
      if (ref) {
        latestStanceByAgentAndRef.set(`${turn.agent_id}::${ref}`, {
          stance: 'agree',
          round: turnRound,
        });
      }
    }
    for (const pc of turn.output.position_changes) {
      const ref = pc.ref?.trim();
      if (!ref) continue;
      if (
        pc.change === 'maintained' ||
        pc.change === 'revised' ||
        pc.change === 'withdrawn'
      ) {
        let effectiveStance: 'maintained' | 'revised' | 'withdrawn' = pc.change;
        if (pc.change === 'maintained' || pc.change === 'revised') {
          const targetItem = working.find((i) => i.id === ref);
          if (
            targetItem &&
            (targetItem.type === 'objection' || targetItem.type === 'proposal') &&
            checkIsAuthorOfItem(targetItem, turn.agent_id) &&
            isExplicitWithdrawalNote(pc.note, ref)
          ) {
            effectiveStance = 'withdrawn';
          }
        }
        latestStanceByAgentAndRef.set(`${turn.agent_id}::${ref}`, {
          stance: effectiveStance,
          round: turnRound,
        });
      }
    }
  };
  if (previousRounds && previousRounds.length > 0) {
    const orderedPrev = [...previousRounds]
      .filter((r) => r.number < roundNumber)
      .sort((a, b) => a.number - b.number);
    for (const prev of orderedPrev) {
      for (const turn of prev.agent_outputs) {
        recordStanceTurn(turn, prev.number);
      }
      for (const turn of prev.cross_review_outputs ?? []) {
        recordStanceTurn(turn, prev.number);
      }
    }
  }
  for (const turn of roundAgentOutputs) {
    recordStanceTurn(turn, roundNumber);
  }

  // Build quick lookup of position_changes reported by agents this round.
  // Author-only rule: for an objection, 'withdrawn' or 'revised' applies only
  // when sent by that objection's author. A non-author's claim is ignored for
  // status/position-change tracking and logged as a history note (while keeping
  // the turn valid so it still counts as a response for deadlock/awaiting logic).
  // Also normalize explicit withdrawal wording in author 'maintained'/'revised'
  // notes on objections or proposals.
  const positionChangedRefs = new Set<string>();
  const positionChangedByAgent = new Set<string>();
  const authorWithdrawalRefs = new Set<string>();
  const authorResolvedRefs = new Set<string>();
  const nonAuthorWithdrawalRefs = new Set<string>();
  const ignoredClaimNotesSeen = new Set<string>();
  const interpretedWithdrawNotesSeen = new Set<string>();
  for (const turn of roundAgentOutputs) {
    if (turn.status !== 'valid' || !turn.output) continue;
    const agentName =
      agentsById.get(turn.agent_id)?.name ?? turn.agent_name ?? turn.agent_id;
    for (const pc of turn.output.position_changes) {
      const refId = pc.ref?.trim();
      if (!refId) continue;
      const targetIdx = working.findIndex((i) => i.id === refId);
      const targetItem = targetIdx !== -1 ? working[targetIdx] : null;
      const isAuthor = checkIsAuthorOfItem(targetItem, turn.agent_id);

      let effectiveChange = pc.change;
      let interpretedFromNote = false;
      if (
        (pc.change === 'maintained' || pc.change === 'revised') &&
        targetItem &&
        (targetItem.type === 'objection' || targetItem.type === 'proposal') &&
        isExplicitWithdrawalNote(pc.note, refId)
      ) {
        if (isAuthor) {
          effectiveChange = 'withdrawn';
          interpretedFromNote = true;
        } else if (targetItem.type === 'objection') {
          effectiveChange = 'withdrawn';
        }
      }

      if (effectiveChange !== 'revised' && effectiveChange !== 'withdrawn') continue;

      if (
        targetItem &&
        (targetItem.type === 'objection' || isSystemCoverageGapProposal(targetItem)) &&
        !isAuthor
      ) {
        if (effectiveChange === 'withdrawn') {
          nonAuthorWithdrawalRefs.add(refId);
        }
        const noteKey = `${refId}::${turn.agent_id}::${effectiveChange}`;
        if (!ignoredClaimNotesSeen.has(noteKey)) {
          ignoredClaimNotesSeen.add(noteKey);
          const actionWord = effectiveChange === 'revised' ? 'revision' : 'withdrawal';
          working[targetIdx] = {
            ...targetItem,
            history: [
              ...(targetItem.history ?? []),
              {
                round: roundNumber,
                action: 'updated',
                status: targetItem.status,
                note: `${actionWord} ignored: not raised by ${agentName}`,
                at: now,
              },
            ],
          };
        }
        continue;
      }
      if (interpretedFromNote && targetItem && targetIdx !== -1) {
        const interpKey = `${refId}::${turn.agent_id}`;
        if (!interpretedWithdrawNotesSeen.has(interpKey)) {
          interpretedWithdrawNotesSeen.add(interpKey);
          working[targetIdx] = {
            ...working[targetIdx],
            history: [
              ...(working[targetIdx].history ?? []),
              {
                round: roundNumber,
                action: 'updated',
                status: working[targetIdx].status,
                note: 'Interpreted as withdrawn from the note',
                at: now,
              },
            ],
          };
        }
      }
      positionChangedRefs.add(refId);
      positionChangedByAgent.add(`${turn.agent_id}:${refId}`);
      if (targetItem && targetItem.type === 'objection') {
        authorResolvedRefs.add(refId);
        if (effectiveChange === 'withdrawn') {
          authorWithdrawalRefs.add(refId);
        }
      }
    }
  }

  // Apply update operations targeting existing items FIRST so target revisions
  // made this round are visible when computing position_changed_since_last_raise
  // for repeated objections. Defer updates whose IDs do not exist yet until
  // after create ops run so same-round create+update batches (e.g. Round 1 with
  // cross-review) succeed without "unknown ledger ID" rejections.
  const existingIdsBeforeBatch = new Set(working.map((i) => i.id));
  const existingUpdates = operations.filter(
    (op): op is Extract<LedgerOperation, { op: 'update' }> =>
      op.op === 'update' && existingIdsBeforeBatch.has(op.id)
  );
  const createOps = operations.filter(
    (op): op is Extract<LedgerOperation, { op: 'create' }> => op.op === 'create'
  );
  const deferredUpdates = operations.filter(
    (op): op is Extract<LedgerOperation, { op: 'update' }> =>
      op.op === 'update' && !existingIdsBeforeBatch.has(op.id)
  );

  // Track non-requirement-change proposals transitioning to accepted/revised in this
  // same batch so objection resolutions citing them aren't rejected due to op ordering.
  const batchResolvedProposalIds = new Set<string>();
  const batchPendingApprovalIds = new Set<string>();
  const unbackedNewProposalIds = new Set<string>();
  const recordBatchProposalTransition = (
    op: Extract<LedgerOperation, { op: 'update' }>
  ): void => {
    const candidate = working.find((i) => i.id === op.id);
    if (!candidate || candidate.type !== 'proposal') return;
    if (unbackedNewProposalIds.has(candidate.id)) return;
    const nextText = op.text && op.text.trim() ? op.text.trim() : candidate.text;
    const requiresApproval =
      candidate.requires_user_approval === true || hasRequirementChangePrefix(nextText);
    if (requiresApproval) {
      batchPendingApprovalIds.add(candidate.id);
      return;
    }
    if (op.status !== 'accepted' && op.status !== 'revised') return;
    batchResolvedProposalIds.add(candidate.id);
  };
  for (const op of existingUpdates) {
    recordBatchProposalTransition(op);
  }

  const processUpdateOp = (
    op: Extract<LedgerOperation, { op: 'update' }>
  ): void => {
      const idx = working.findIndex((i) => i.id === op.id);
      if (idx === -1) {
        rejectedOps.push(`Update rejected: unknown ledger ID "${op.id}".`);
        return;
      }
      const item = working[idx];
      const nextStatus = op.status ?? item.status;
      if (!isValidStatusForType(item.type, nextStatus)) {
        rejectedOps.push(
          `Update rejected for "${op.id}": status "${nextStatus}" is not valid for type "${item.type}".`
        );
        return;
      }
      if (
        (item.type === 'objection' || isSystemCoverageGapProposal(item)) &&
        nextStatus === 'withdrawn' &&
        nonAuthorWithdrawalRefs.has(item.id) &&
        !authorWithdrawalRefs.has(item.id)
      ) {
        rejectedOps.push(
          `Update rejected for "${op.id}": withdrawal ignored because the ${item.type} was not withdrawn by its author.`
        );
        return;
      }
      const isStallRuling = op.source === 'stall_ruling';
      if (!isStallRuling && unbackedNewProposalIds.has(item.id) && nextStatus !== 'open') {
        rejectedOps.push(
          `Update rejected for "${op.id}": cannot set status "${nextStatus}" on a newly created proposal in the same turn without agent review.`
        );
        return;
      }
      const trimmedNote = op.note?.trim() ?? '';
      if (isStallRuling && !trimmedNote) {
        rejectedOps.push(
          `Update rejected for "${op.id}": stall ruling requires a non-empty note.`
        );
        return;
      }
      let staleMaintainedReason: string | null = null;
      if (item.type === 'objection' && item.status === 'open' && nextStatus === 'resolved') {
        const objAuthorId = resolveAuthorAgent(item.author_agent, agentsById).authorAgent;
        const latestAuthorStance = latestStanceByAgentAndRef.get(`${objAuthorId}::${item.id}`);
        if (!isStallRuling && latestAuthorStance?.stance === 'maintained') {
          const stanceRound = latestAuthorStance.round;
          const targetItem = item.target_id
            ? working.find((i) => i.id === item.target_id)
            : undefined;
          const targetUpdatedAfterStance = Boolean(
            targetItem &&
              ((targetItem.updated_round ?? 0) > stanceRound ||
                (roundNumber > stanceRound && batchResolvedProposalIds.has(targetItem.id)))
          );
          const silentRounds = roundNumber - stanceRound;
          if (targetUpdatedAfterStance && targetItem) {
            staleMaintainedReason = `target ${targetItem.id} updated in round ${Math.max(targetItem.updated_round ?? 0, roundNumber > stanceRound && batchResolvedProposalIds.has(targetItem.id) ? roundNumber : 0)}`;
          } else if (silentRounds >= 2) {
            staleMaintainedReason = `author silent for ${silentRounds} rounds since round ${stanceRound}`;
          } else {
            rejectedOps.push(
              `Update rejected for "${op.id}": cannot mark resolved while author's latest explicit stance is "maintained".`
            );
            working[idx] = {
              ...item,
              history: [
                ...(item.history ?? []),
                {
                  round: roundNumber,
                  action: 'updated',
                  status: item.status,
                  note: `Resolution rejected: author's latest stance is "maintained" (round ${roundNumber})`,
                  at: now,
                },
              ],
            };
            return;
          }
        }
        if (
          !isStallRuling &&
          !hasConcreteResolutionForObjection(
            item,
            op,
            roundNumber,
            working,
            authorResolvedRefs,
            batchResolvedProposalIds,
            batchPendingApprovalIds
          )
        ) {
          const pendingDeps = findPendingApprovalDependencyForObjection(
            item,
            op,
            roundNumber,
            working,
            batchPendingApprovalIds
          );
          if (pendingDeps.length > 0) {
            const pendingNote = `Not resolved: depends on pending user decision ${pendingDeps.join(', ')}`;
            rejectedOps.push(`Update rejected for "${op.id}": ${pendingNote}.`);
            working[idx] = {
              ...item,
              history: [
                ...(item.history ?? []),
                {
                  round: roundNumber,
                  action: 'updated',
                  status: item.status,
                  note: pendingNote,
                  at: now,
                },
              ],
            };
          } else {
            rejectedOps.push(
              `Update rejected for "${op.id}": cannot mark resolved without author withdrawal/revision or a cited accepted/revised proposal (P-xxx) or active decision (D-xxx).`
            );
          }
          return;
        }
      }
      const nextText = op.text && op.text.trim() ? op.text.trim() : item.text;
      const nextRequiresApproval =
        item.type === 'proposal' &&
        (item.requires_user_approval === true || hasRequirementChangePrefix(nextText));
      if (nextRequiresApproval && nextStatus === 'accepted') {
        rejectedOps.push(
          `Update rejected for "${op.id}": proposal changes an approved requirement and cannot be accepted without user approval.`
        );
        return;
      }
      const changed =
        nextStatus !== item.status ||
        nextText !== item.text ||
        (nextRequiresApproval && !item.requires_user_approval) ||
        isStallRuling;
      if (!changed) return;

      const isClosingObjection =
        item.type === 'objection' &&
        item.status === 'open' &&
        (nextStatus === 'resolved' || nextStatus === 'withdrawn');
      const pendingDecisionIds = isClosingObjection
        ? findOpenPendingDecisionProposalsReferencingObjection(
            item.id,
            trimmedNote,
            op.text ?? '',
            working,
            roundAgentOutputs,
            batchPendingApprovalIds
          )
        : [];
      const mergedPendingDecisionIds =
        pendingDecisionIds.length > 0
          ? Array.from(new Set([...(item.resolution_pending_decision ?? []), ...pendingDecisionIds])).sort()
          : item.resolution_pending_decision;

      const historyNote = isStallRuling
        ? `Orchestrator ruling (stall): ${trimmedNote}`
        : trimmedNote || `Status set to ${nextStatus}`;

      const nextHistory: LedgerHistoryEntry[] = [
        ...(item.history ?? []),
        ...(staleMaintainedReason
          ? [
              {
                round: roundNumber,
                action: 'updated' as const,
                status: nextStatus,
                note: `Stale maintained stance ignored (${staleMaintainedReason})`,
                at: now,
              },
            ]
          : []),
        {
          round: roundNumber,
          action: 'updated',
          status: nextStatus,
          note: historyNote,
          at: now,
        },
      ];
      if (pendingDecisionIds.length > 0) {
        nextHistory.push({
          round: roundNumber,
          action: 'updated',
          status: nextStatus,
          note: `Closed on the basis of pending user decision ${pendingDecisionIds.join(', ')}`,
          at: now,
        });
      }

      const updated: LedgerItemRecord = {
        ...item,
        status: nextStatus,
        text: nextText,
        updated_round: roundNumber,
        unresolved: nextStatus === 'open' ? item.unresolved : false,
        ...(isStallRuling ? { ruled_round: roundNumber } : {}),
        ...(nextRequiresApproval ? { requires_user_approval: true } : {}),
        ...(mergedPendingDecisionIds && mergedPendingDecisionIds.length > 0
          ? { resolution_pending_decision: mergedPendingDecisionIds }
          : {}),
        history: nextHistory,
      };
      working[idx] = updated;
      appliedUpdates.push(updated.id);
  };

  for (const op of existingUpdates) {
    processUpdateOp(op);
  }

  const provisionalToRealId = new Map<string, string>();
  const inferredProvisionalItems = assignRoundProvisionalIds(roundAgentOutputs);
  const matchedProvisionalIds = new Set<string>();
  const normalizeProvisionalIdKey = (rawId: string | null | undefined): string => {
    if (!rawId) return '';
    const cleaned = rawId
      .trim()
      .replace(/^[\[\(]+|[\]\):.,;]+$/g, '')
      .trim()
      .toUpperCase();
    const m = /^NEW-([PO])0*(\d+)$/.exec(cleaned);
    return m ? `NEW-${m[1]}${Number(m[2])}` : cleaned;
  };
  const knownProvisionalKeys = new Set(
    inferredProvisionalItems.map((item) => normalizeProvisionalIdKey(item.provisionalId))
  );
  const recordProvisionalBinding = (rawId: string | null | undefined, realId: string): void => {
    const key = normalizeProvisionalIdKey(rawId);
    if (!key) return;
    provisionalToRealId.set(key, realId);
    matchedProvisionalIds.add(key);
  };
  const inferProvisionalId = (
    opType: LedgerItemType,
    authorAgent: string,
    opText: string
  ): string | null => {
    if (opType !== 'proposal' && opType !== 'objection') return null;
    const candidates = inferredProvisionalItems.filter(
      (item) =>
        item.type === opType &&
        item.agentId === authorAgent &&
        !matchedProvisionalIds.has(normalizeProvisionalIdKey(item.provisionalId))
    );
    if (candidates.length === 0) return null;
    let best = candidates[0];
    let bestScore = computeSuggestionSimilarity(opText, best.text);
    for (let i = 1; i < candidates.length; i += 1) {
      const score = computeSuggestionSimilarity(opText, candidates[i].text);
      if (score > bestScore) {
        bestScore = score;
        best = candidates[i];
      }
    }
    return bestScore >= 0.35 ? best.provisionalId : null;
  };
  const resolveProvisionalRef = (rawRef: string | null | undefined): string | null => {
    if (!rawRef) return null;
    const trimmed = rawRef.trim();
    if (!trimmed) return null;
    const key = normalizeProvisionalIdKey(trimmed);
    return provisionalToRealId.get(key) ?? provisionalToRealId.get(trimmed.toUpperCase()) ?? trimmed;
  };
  const pendingReorderedObjectionTargets = new Map<string, string>();

  for (const op of createOps) {
    // Create operation
    const resolvedAuthor = resolveAuthorAgent(op.author, agentsById);
    const effectiveProvisionalId =
      normalizeProvisionalIdKey(op.provisional_id) ||
      inferProvisionalId(op.type, resolvedAuthor.authorAgent, op.text ?? '');
    const hasExplicitProvisionalId = Boolean(normalizeProvisionalIdKey(op.provisional_id));
    const isAgentBackedProposal =
      op.type === 'proposal' &&
      Boolean(effectiveProvisionalId && knownProvisionalKeys.has(effectiveProvisionalId));
    const isUnbackedResolvesProposal =
      op.type === 'proposal' &&
      !isAgentBackedProposal &&
      /^(?:REQUIREMENT CHANGE:\s*)?Resolves\s+[OI]-\d+\s*:/i.test((op.text ?? '').trim());
    const isOrchestratorInventedProposal =
      op.type === 'proposal' &&
      !isAgentBackedProposal &&
      (isUnbackedResolvesProposal ||
        resolvedAuthor.authorAgent === 'orchestrator' ||
        hasExplicitProvisionalId);
    const authorAgent = isUnbackedResolvesProposal ? 'orchestrator' : resolvedAuthor.authorAgent;
    const authorName = isUnbackedResolvesProposal ? 'Orchestrator' : resolvedAuthor.authorName;

    if (op.type === 'objection' && op.matches) {
      const resolvedMatchId = resolveProvisionalRef(op.matches) ?? op.matches;
      const matchIdx = working.findIndex(
        (i) => i.id === resolvedMatchId && i.type === 'objection'
      );
      if (matchIdx === -1) {
        rejectedOps.push(
          `Objection match "${op.matches}" does not exist; created as a new objection instead.`
        );
      } else {
        const existingObj = working[matchIdx];
        if (existingObj.status !== 'open') {
          const incomingEv = op.evidence?.trim() ?? '';
          const existingEv = existingObj.evidence?.trim() ?? '';
          const normIncoming = incomingEv.toLowerCase().replace(/\s+/g, ' ');
          const normExisting = existingEv.toLowerCase().replace(/\s+/g, ' ');
          const hasNewEvidence =
            incomingEv.length > 0 &&
            (existingEv.length === 0 ||
              (normIncoming !== normExisting &&
                computeSuggestionSimilarity(incomingEv, existingEv) < 0.6));
          if (!hasNewEvidence) {
            working[matchIdx] = {
              ...existingObj,
              history: [
                ...(existingObj.history ?? []),
                {
                  round: roundNumber,
                  action: 'merged_raise',
                  status: existingObj.status,
                  note: `Re-raise without new evidence ignored, round ${roundNumber}`,
                  at: now,
                },
              ],
            };
            mergedObjections.push(existingObj.id);
            recordProvisionalBinding(effectiveProvisionalId, existingObj.id);
            continue;
          }
        }
        const prevRaiseRound = existingObj.last_raised_round ?? existingObj.round;
        const targetChanged = hasTargetChangedSinceRound(
          working,
          existingObj.target_id ?? op.target,
          prevRaiseRound
        );
        const pcReported =
          positionChangedRefs.has(existingObj.id) ||
          (existingObj.target_id ? positionChangedRefs.has(existingObj.target_id) : false) ||
          positionChangedByAgent.has(`${authorAgent}:${existingObj.id}`) ||
          (op.target ? positionChangedByAgent.has(`${authorAgent}:${op.target}`) : false);

        const positionChanged = targetChanged || pcReported;
        const raiseKey = `${existingObj.id}::${authorAgent}`;
        const alreadyRaisedThisRound =
          countedRaisesThisRound.has(raiseKey) ||
          (existingObj.round === roundNumber && existingObj.author_agent === authorAgent);
        const raisesByAgent = getRaisesByAgent(existingObj);
        const positionChangedByAgentMap: Record<string, boolean> =
          existingObj.position_changed_by_agent &&
          typeof existingObj.position_changed_by_agent === 'object'
            ? { ...existingObj.position_changed_by_agent }
            : { [existingObj.author_agent]: existingObj.position_changed_since_last_raise ?? false };

        let nextRaiseCount = existingObj.raise_count ?? 1;
        let nextAgentCount = raisesByAgent[authorAgent] ?? 0;
        let historyNote: string;
        if (alreadyRaisedThisRound) {
          positionChangedByAgentMap[authorAgent] = Boolean(
            positionChangedByAgentMap[authorAgent] || positionChanged
          );
          historyNote = `Re-referenced by ${authorName} in same round (counted once for round ${roundNumber}; agent raise #${nextAgentCount}, total #${nextRaiseCount})`;
        } else {
          nextRaiseCount += 1;
          nextAgentCount += 1;
          raisesByAgent[authorAgent] = nextAgentCount;
          positionChangedByAgentMap[authorAgent] = positionChanged;
          countedRaisesThisRound.add(raiseKey);
          historyNote = `Re-raised by ${authorName} (agent raise #${nextAgentCount}, total #${nextRaiseCount}, position changed: ${positionChanged ? 'yes' : 'no'})`;
        }

        working[matchIdx] = {
          ...existingObj,
          status: 'open',
          severity: op.severity ?? existingObj.severity ?? 'medium',
          evidence: op.evidence || existingObj.evidence || null,
          fix: op.fix || existingObj.fix || null,
          raise_count: nextRaiseCount,
          raises_by_agent: raisesByAgent,
          position_changed_by_agent: positionChangedByAgentMap,
          last_raised_round: roundNumber,
          updated_round: roundNumber,
          position_changed_since_last_raise: alreadyRaisedThisRound
            ? Boolean(existingObj.position_changed_since_last_raise || positionChanged)
            : positionChanged,
          history: [
            ...(existingObj.history ?? []),
            {
              round: roundNumber,
              action: 'merged_raise',
              status: 'open',
              note: historyNote,
              at: now,
            },
          ],
        };
        mergedObjections.push(existingObj.id);
        recordProvisionalBinding(effectiveProvisionalId, existingObj.id);
        continue;
      }
    }

    const trimmedOpText = op.text.trim();
    if (op.type === 'proposal') {
      const resolvedPropTarget = resolveProvisionalRef(op.target);
      const normalizedTarget = normalizeLedgerTarget(resolvedPropTarget);
      const isExplicitRevision =
        normalizedTarget !== null &&
        working.some((i) => i.type === 'proposal' && i.id === normalizedTarget);
      if (!isExplicitRevision) {
        const dup = findBestMatchingProposal(working, trimmedOpText);
        if (dup) {
          const dupItem = working[dup.index];
          const note = `Re-proposed by ${authorName} in round ${roundNumber} (duplicate suppressed) [jaccard ${dup.jaccard.toFixed(2)}, overlap ${dup.overlap.toFixed(2)}]`;
          const alreadyLogged = (dupItem.history ?? []).some(
            (h) => h.round === roundNumber && h.action === 'merged_raise' && h.note === note
          );
          if (!alreadyLogged) {
            working[dup.index] = {
              ...dupItem,
              history: [
                ...(dupItem.history ?? []),
                {
                  round: roundNumber,
                  action: 'merged_raise',
                  status: dupItem.status,
                  note,
                  at: now,
                },
              ],
            };
          }
          recordProvisionalBinding(effectiveProvisionalId, dupItem.id);
          continue;
        }
      }
    }

    if (op.type === 'objection') {
      const dupObj = findBestMatchingObjection(working, trimmedOpText, authorAgent, op.evidence);
      if (dupObj) {
        const dupItem = working[dupObj.index];
        const normIncoming = normalizeObjectionText(trimmedOpText);
        const existingPaired = dupItem.paired_norm_texts ?? [];
        const nextPaired =
          dupItem.author_agent === authorAgent && !existingPaired.includes(normIncoming)
            ? [...existingPaired, normIncoming]
            : existingPaired;
        const note = `Duplicate of ${dupItem.id} suppressed in round ${roundNumber} (no new evidence) [overlap ${dupObj.overlap.toFixed(2)}, jaccard ${dupObj.jaccard.toFixed(2)}]`;
        const alreadyLogged = (dupItem.history ?? []).some(
          (h) => h.round === roundNumber && h.action === 'merged_raise' && h.note === note
        );
        if (!alreadyLogged) {
          working[dupObj.index] = {
            ...dupItem,
            ...(nextPaired.length > 0 ? { paired_norm_texts: nextPaired } : {}),
            history: [
              ...(dupItem.history ?? []),
              {
                round: roundNumber,
                action: 'merged_raise',
                status: dupItem.status,
                note,
                at: now,
              },
            ],
          };
        }
        mergedObjections.push(dupItem.id);
        recordProvisionalBinding(effectiveProvisionalId, dupItem.id);
        continue;
      }
    }

    const newId = nextLedgerId(working, op.type);
    const defaultStatus: LedgerItemStatus = op.type === 'decision' ? 'active' : 'open';
    const severity: LedgerSeverity | null =
      op.type === 'objection' || op.type === 'open_issue'
        ? op.severity ?? 'medium'
        : null;

    const requiresUserApproval =
      op.type === 'proposal' && hasRequirementChangePrefix(trimmedOpText);

    const resolvedTarget = resolveProvisionalRef(op.target);
    let sanitizedObjectionTarget: string | null = null;
    let deferredProvisionalTarget: string | null = null;
    if (op.type === 'objection') {
      const targetKey = normalizeProvisionalIdKey(op.target);
      if (/^NEW-[PO]\d+$/.test(targetKey) && resolvedTarget === op.target?.trim()) {
        deferredProvisionalTarget = targetKey;
      } else {
        const sanitized = sanitizeNewObjectionTarget(
          resolvedTarget,
          authorAgent,
          roundNumber,
          working
        );
        sanitizedObjectionTarget = sanitized.targetId;
        if (sanitized.rejectedReason) {
          rejectedOps.push(sanitized.rejectedReason);
        }
      }
    }

    const record: LedgerItemRecord = {
      id: newId,
      project_id: projectId,
      type: op.type,
      text: trimmedOpText,
      author_agent: authorAgent,
      author_name: authorName,
      round: roundNumber,
      severity,
      status: defaultStatus,
      created_at: now,
      updated_round: roundNumber,
      ...(requiresUserApproval ? { requires_user_approval: true } : {}),
      ...(op.type === 'objection'
        ? {
            target_id: sanitizedObjectionTarget,
            evidence: op.evidence ?? null,
            fix: op.fix ?? null,
            raise_count: 1,
            raises_by_agent: { [authorAgent]: 1 },
            position_changed_by_agent: { [authorAgent]: false },
            last_raised_round: roundNumber,
            position_changed_since_last_raise: false,
          }
        : {}),
      history: [
        {
          round: roundNumber,
          action: 'created',
          status: defaultStatus,
          note: `Created by ${authorName} in round ${roundNumber}`,
          at: now,
        },
      ],
    };

    working.push(record);
    appliedCreates.push(newId);
    if (isOrchestratorInventedProposal) {
      unbackedNewProposalIds.add(newId);
    }
    if (deferredProvisionalTarget) {
      pendingReorderedObjectionTargets.set(newId, deferredProvisionalTarget);
    }
    recordProvisionalBinding(effectiveProvisionalId, newId);
    if (op.type === 'objection' && severity) {
      countedRaisesThisRound.add(`${newId}::${authorAgent}`);
      newObjections.push({ id: newId, severity });
    }
  }

  // Resolve objection targets referencing provisional IDs (e.g. NEW-P3) emitted later in createOps.
  for (const [objId, provKey] of pendingReorderedObjectionTargets.entries()) {
    const objIdx = working.findIndex((i) => i.id === objId);
    if (objIdx === -1) continue;
    const obj = working[objIdx];
    const resolved = provisionalToRealId.get(provKey) ?? provKey;
    const sanitized = sanitizeNewObjectionTarget(resolved, obj.author_agent, roundNumber, working);
    working[objIdx] = { ...obj, target_id: sanitized.targetId };
    if (sanitized.rejectedReason) {
      rejectedOps.push(sanitized.rejectedReason);
    }
  }

  if (deferredUpdates.length > 0) {
    const appliedCreatesSet = new Set(appliedCreates);
    const resolvedDeferred = deferredUpdates.map((op) => {
      const mapped = resolveProvisionalRef(op.id) ?? op.id;
      return mapped !== op.id ? { ...op, id: mapped } : op;
    });
    const provisionalTargets = new Map<string, Set<string>>();
    for (const [provKey, realId] of provisionalToRealId.entries()) {
      const existing = provisionalTargets.get(realId) ?? new Set<string>();
      existing.add(provKey);
      provisionalTargets.set(realId, existing);
    }

    for (const op of resolvedDeferred) {
      const isKnownNow = appliedCreatesSet.has(op.id) || working.some((i) => i.id === op.id);
      if (!isKnownNow) continue;
      recordBatchProposalTransition(op);
      const createdItem = working.find((i) => i.id === op.id);
      if (createdItem && createdItem.type === 'objection') {
        const provKeys = provisionalTargets.get(createdItem.id);
        for (const turn of roundAgentOutputs) {
          if (turn.status !== 'valid' || !turn.output) continue;
          for (const pc of turn.output.position_changes) {
            const pcRef = pc.ref?.trim() ?? '';
            const matchesItem =
              pcRef === createdItem.id ||
              (provKeys ? provKeys.has(pcRef.toUpperCase()) : false);
            if (!matchesItem) continue;
            const isAuthor = checkIsAuthorOfItem(createdItem, turn.agent_id);
            const eff =
              (pc.change === 'maintained' || pc.change === 'revised') &&
              isExplicitWithdrawalNote(pc.note, createdItem.id)
                ? 'withdrawn'
                : pc.change;
            if (eff === 'withdrawn') {
              if (isAuthor) authorWithdrawalRefs.add(createdItem.id);
              else nonAuthorWithdrawalRefs.add(createdItem.id);
            }
            if (isAuthor && (eff === 'revised' || eff === 'withdrawn')) {
              authorResolvedRefs.add(createdItem.id);
            }
          }
        }
      }
    }
    for (const op of resolvedDeferred) {
      const isKnownNow = appliedCreatesSet.has(op.id) || working.some((i) => i.id === op.id);
      if (!isKnownNow) {
        rejectedOps.push(`Update rejected: unknown ledger ID "${op.id}".`);
        continue;
      }
      processUpdateOp(op);
    }
  }

  return {
    nextLedger: working,
    appliedCreates,
    appliedUpdates,
    mergedObjections,
    newObjections,
    rejectedOps,
    ...(provisionalToRealId.size > 0
      ? { provisionalIdMap: Object.fromEntries(provisionalToRealId.entries()) }
      : {}),
  };
}

/**
 * When a collaboration run ends for any reason, flag every still-open
 * proposal, objection, and open_issue as unresolved without fabricating agreement.
 */
export function markUnresolvedItemsOnRunEnd(
  ledger: LedgerItemRecord[],
  roundNumber: number,
  now = Date.now()
): { nextLedger: LedgerItemRecord[]; unresolvedIds: string[] } {
  const unresolvedIds: string[] = [];
  const nextLedger = ledger.map((item) => {
    const isOpen =
      item.type === 'proposal'
        ? isOpenProposalStatus(item.status)
        : (item.type === 'objection' || item.type === 'open_issue') && item.status === 'open';
    if (!isOpen) return item;
    unresolvedIds.push(item.id);
    return {
      ...item,
      unresolved: true,
      history: [
        ...(item.history ?? []),
        {
          round: roundNumber,
          action: 'marked_unresolved' as const,
          status: item.status,
          note: 'Run ended with item still open (recorded as unresolved).',
          at: now,
        },
      ],
    };
  });
  return { nextLedger, unresolvedIds };
}

function normalizeObjectionText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

export interface EnsureObjectionCoverageResult {
  nextLedger: LedgerItemRecord[];
  addedIds: string[];
  addedObjections: Array<{ id: string; severity: LedgerSeverity }>;
  note: string | null;
}

function hasStructuredRaiseInRound(
  item: LedgerItemRecord,
  agentId: string,
  agentName: string,
  roundNumber: number
): boolean {
  if (item.type !== 'objection') return false;
  if (item.round === roundNumber && item.author_agent === agentId) return true;
  const raisedPrefix = `Re-raised by ${agentName} (`;
  const referencedPrefix = `Re-referenced by ${agentName} in same round`;
  return (item.history ?? []).some(
    (h) =>
      h.round === roundNumber &&
      h.action === 'merged_raise' &&
      (h.note.startsWith(raisedPrefix) || h.note.startsWith(referencedPrefix))
  );
}

function normalizeLedgerTarget(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() || '';
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'none' || lower === 'null') return null;
  return trimmed;
}

function targetsMatchWithWildcard(
  opTarget: string | null,
  objTarget: string | null
): boolean {
  // null counts as a wildcard ONLY when the other side has a target.
  if (opTarget === null && objTarget === null) return false;
  if (opTarget === null || objTarget === null) return true;
  return opTarget === objTarget;
}

export const MAX_AUTO_PROPOSALS_PER_ROUND = 2;
export const SUGGESTION_SIMILARITY_THRESHOLD = 0.5;
export const PROPOSAL_DUPLICATE_OVERLAP_THRESHOLD = 0.6;
export const PROPOSAL_DUPLICATE_MIN_JACCARD = 0.35;
export const PROPOSAL_DUPLICATE_MIN_CONTENT_TOKENS = 12;

const SUGGESTION_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'could', 'do', 'does',
  'for', 'from', 'has', 'have', 'if', 'in', 'into', 'is', 'it', 'its', 'may',
  'might', 'more', 'must', 'no', 'not', 'of', 'on', 'or', 'our', 'should', 'so',
  'some', 'such', 'than', 'that', 'the', 'their', 'them', 'then', 'there',
  'these', 'this', 'those', 'to', 'use', 'using', 'via', 'we', 'when', 'where',
  'which', 'while', 'who', 'will', 'with', 'would', 'you', 'your',
]);

function extractContentWords(text: string): Set<string> {
  const cleaned = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = new Set<string>();
  if (!cleaned) return words;
  for (const token of cleaned.split(' ')) {
    if (token && !SUGGESTION_STOPWORDS.has(token)) {
      words.add(token);
    }
  }
  return words;
}

export function computeSuggestionSimilarity(a: string, b: string): number {
  const setA = extractContentWords(a);
  const setB = extractContentWords(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const word of setA) {
    if (setB.has(word)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function computeProposalDuplicateMetrics(
  a: string,
  b: string
): { jaccard: number; overlap: number; minTokens: number; isDuplicate: boolean } {
  const setA = extractContentWords(a);
  const setB = extractContentWords(b);
  const minTokens = Math.min(setA.size, setB.size);
  if (minTokens === 0) {
    return { jaccard: 0, overlap: 0, minTokens: 0, isDuplicate: false };
  }
  let intersection = 0;
  for (const word of setA) {
    if (setB.has(word)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  const jaccard = union === 0 ? 0 : intersection / union;
  const overlap = intersection / minTokens;
  const isDuplicate =
    jaccard >= SUGGESTION_SIMILARITY_THRESHOLD ||
    (overlap >= PROPOSAL_DUPLICATE_OVERLAP_THRESHOLD &&
      jaccard >= PROPOSAL_DUPLICATE_MIN_JACCARD &&
      minTokens >= PROPOSAL_DUPLICATE_MIN_CONTENT_TOKENS);
  return { jaccard, overlap, minTokens, isDuplicate };
}

function findBestMatchingProposal(
  ledger: LedgerItemRecord[],
  text: string
): { index: number; jaccard: number; overlap: number } | null {
  let best: { index: number; jaccard: number; overlap: number } | null = null;
  for (let i = 0; i < ledger.length; i += 1) {
    const item = ledger[i];
    if (item.type !== 'proposal') continue;
    const metrics = computeProposalDuplicateMetrics(item.text, text);
    if (metrics.isDuplicate && (!best || metrics.jaccard > best.jaccard)) {
      best = { index: i, jaccard: metrics.jaccard, overlap: metrics.overlap };
    }
  }
  return best;
}

function findBestMatchingObjection(
  ledger: LedgerItemRecord[],
  text: string,
  authorAgent: string,
  incomingEvidence?: string | null
): { index: number; jaccard: number; overlap: number } | null {
  const incomingEv = incomingEvidence?.trim() ?? '';
  let best: { index: number; jaccard: number; overlap: number } | null = null;
  for (let i = 0; i < ledger.length; i += 1) {
    const item = ledger[i];
    if (item.type !== 'objection') continue;
    // Match strictly within the same author so paired_norm_texts keeps
    // ensureObjectionCoverage consistent and avoids phantom re-creation.
    if (item.author_agent !== authorAgent) continue;
    const metrics = computeProposalDuplicateMetrics(item.text, text);
    const isStrongMatch = metrics.isDuplicate;
    const isResolvedSameAuthorRepeat =
      (item.status === 'resolved' || item.status === 'withdrawn') &&
      metrics.overlap >= 0.55 &&
      metrics.jaccard >= 0.16 &&
      metrics.minTokens >= 8;
    if (!isStrongMatch && !isResolvedSameAuthorRepeat) continue;

    // Allow genuinely new evidence to reopen/register an objection.
    const existingEv = item.evidence?.trim() ?? '';
    if (
      item.status !== 'open' &&
      incomingEv.length > 0 &&
      existingEv.length > 0 &&
      computeSuggestionSimilarity(incomingEv, existingEv) < 0.25 &&
      !isStrongMatch
    ) {
      continue;
    }

    if (!best || metrics.overlap > best.overlap || (metrics.overlap === best.overlap && metrics.jaccard > best.jaccard)) {
      best = { index: i, jaccard: metrics.jaccard, overlap: metrics.overlap };
    }
  }
  return best;
}

/**
 * Deterministic safety net run after applyLedgerOperations and before
 * autoAcceptAgreedProposals:
 * Every objection present in a valid agent turn this round must end up either
 * as a new ledger item or as a merged repeat of an existing objection.
 * Matching is strictly structured (never fuzzy text similarity) and idempotent:
 * running this check twice on the same round creates nothing new.
 */
export function ensureObjectionCoverage(
  projectId: string,
  roundNumber: number,
  ledger: LedgerItemRecord[],
  operations: LedgerOperation[],
  agentsById: Map<string, AgentRecord>,
  roundAgentOutputs: RoundAgentOutputRecord[],
  appliedResult: Pick<ApplyLedgerResult, 'mergedObjections' | 'appliedCreates'>,
  now = Date.now()
): EnsureObjectionCoverageResult {
  const working: LedgerItemRecord[] = ledger.map((item) => ({
    ...item,
    history: item.history ? [...item.history] : [],
  }));

  const mergedIdSet = new Set(appliedResult.mergedObjections);
  const createdIdSet = new Set(appliedResult.appliedCreates);

  // Build list of successful/matched objection create operations from this round
  const availableOps = operations
    .filter((op): op is CreateLedgerOperation => op.op === 'create' && op.type === 'objection')
    .map((op) => ({
      op,
      author: resolveAuthorAgent(op.author, agentsById).authorAgent,
      normText: normalizeObjectionText(op.text),
      target: normalizeLedgerTarget(op.target),
      severity: op.severity ?? null,
      matches: op.matches?.trim() || null,
      consumed: false,
    }))
    // Ignore ops whose explicit matches ID does not exist and wasn't created
    .filter((entry) => {
      if (entry.matches) {
        return (
          mergedIdSet.has(entry.matches) ||
          working.some((i) => i.id === entry.matches && i.type === 'objection')
        );
      }
      return createdIdSet.size > 0;
    });

  // Deduplicate identical objections from the same agent within the same round
  // regardless of target (for example, repeated between initial turn and cross-review
  // or when the Orchestrator omitted target_id).
  const seenAgentObjectionKeys = new Set<string>();
  const addedIds: string[] = [];
  const addedObjections: Array<{ id: string; severity: LedgerSeverity }> = [];

  const pendingForSlotPairing: Array<{
    agentId: string;
    agentName: string;
    trimmedText: string;
    normText: string;
    targetId: string | null;
    sanitizedTargetId: string | null;
    objSeverity: LedgerSeverity;
    evidence: string | null;
    fix: string | null;
  }> = [];

  for (const turn of roundAgentOutputs) {
    if (turn.status !== 'valid' || !turn.output) continue;
    const agentId = turn.agent_id;
    const agentName = agentsById.get(agentId)?.name ?? turn.agent_name ?? agentId;

    for (const obj of turn.output.objections) {
      const trimmedText = obj.text?.trim();
      if (!trimmedText) continue;
      const normText = normalizeObjectionText(trimmedText);
      const targetId = normalizeLedgerTarget(obj.target);
      const sanitizedTargetId = sanitizeNewObjectionTarget(
        obj.target,
        agentId,
        roundNumber,
        working
      ).targetId;
      const objSeverity: LedgerSeverity = obj.severity ?? 'medium';
      const repeatsId = obj.repeats?.trim() || null;

      const dedupeKey = `${agentId}::${normText}`;
      if (seenAgentObjectionKeys.has(dedupeKey)) continue;
      seenAgentObjectionKeys.add(dedupeKey);

      // 1. Structured repeat match: if repeatsId already exists in ledger and was
      //    merged this round (or already records a raise by this agent in this round).
      if (repeatsId) {
        const repeatIdx = working.findIndex(
          (item) => item.type === 'objection' && item.id === repeatsId
        );
        const repeatItem = repeatIdx !== -1 ? working[repeatIdx] : null;
        if (
          mergedIdSet.has(repeatsId) ||
          (repeatItem && hasStructuredRaiseInRound(repeatItem, agentId, agentName, roundNumber))
        ) {
          if (repeatItem && !repeatItem.target_id && sanitizedTargetId) {
            working[repeatIdx] = {
              ...repeatItem,
              target_id: sanitizedTargetId,
            };
          }
          const matchOp = availableOps.find(
            (e) => !e.consumed && e.author === agentId && e.matches === repeatsId
          );
          if (matchOp) matchOp.consumed = true;
          continue;
        }
      }

      // 2. Structured match against an existing ledger objection:
      //    same agent + same normalized text (or previously paired normText for idempotency),
      //    regardless of target. Backfill target_id if existing item has none and new one does.
      //    Never reopens closed items.
      const existingExactIdx = working.findIndex(
        (item) =>
          item.type === 'objection' &&
          item.author_agent === agentId &&
          (normalizeObjectionText(item.text) === normText ||
            (item.paired_norm_texts?.includes(normText) ?? false))
      );
      if (existingExactIdx !== -1) {
        const existingItem = working[existingExactIdx];
        if (!existingItem.target_id && sanitizedTargetId) {
          working[existingExactIdx] = {
            ...existingItem,
            target_id: sanitizedTargetId,
          };
        }
        const matchOp = availableOps.find(
          (e) =>
            !e.consumed &&
            e.author === agentId &&
            (e.normText === normText ||
              (e.matches === null &&
                targetsMatchWithWildcard(e.target, targetId) &&
                e.severity === objSeverity))
        );
        if (matchOp) matchOp.consumed = true;
        continue;
      }

      // 3. Structured match against an unconsumed create/merge op by the same author:
      //    (a) repeats === matches, (b) same normalized text (regardless of target),
      //    (c) an explicit merged repeat targeting the same item when the agent omitted repeats.
      let matchedOp = repeatsId
        ? availableOps.find(
            (e) => !e.consumed && e.author === agentId && e.matches === repeatsId
          )
        : undefined;
      if (!matchedOp) {
        matchedOp = availableOps.find(
          (e) => !e.consumed && e.author === agentId && e.normText === normText
        );
      }
      if (!matchedOp && !repeatsId) {
        matchedOp = availableOps.find(
          (e) =>
            !e.consumed &&
            e.author === agentId &&
            e.matches !== null &&
            mergedIdSet.has(e.matches) &&
            e.target === targetId
        );
      }
      if (matchedOp) {
        matchedOp.consumed = true;
        continue;
      }

      // Defer Tier (d) null-target slot pairing until all uncaptured objections are known
      // so we only pair when a unique 1-to-1 candidate pair exists.
      pendingForSlotPairing.push({
        agentId,
        agentName,
        trimmedText,
        normText,
        targetId,
        sanitizedTargetId,
        objSeverity,
        evidence: obj.evidence?.trim() || null,
        fix: obj.fix?.trim() || null,
      });
    }
  }

  const recordTierDPair = (
    pending: (typeof pendingForSlotPairing)[number],
    matchedOp: (typeof availableOps)[number]
  ) => {
    matchedOp.consumed = true;
    const pairedIdx = working.findIndex(
      (item) =>
        item.type === 'objection' &&
        item.round === roundNumber &&
        item.author_agent === pending.agentId &&
        item.severity === pending.objSeverity &&
        normalizeObjectionText(item.text) === matchedOp.normText
    );
    if (pairedIdx !== -1) {
      const pairedItem = working[pairedIdx];
      const prevPaired = pairedItem.paired_norm_texts ?? [];
      if (!prevPaired.includes(pending.normText)) {
        working[pairedIdx] = {
          ...pairedItem,
          paired_norm_texts: [...prevPaired, pending.normText],
        };
      }
    }
  };

  // Tier (d) pass 1: exact non-null target pairing (consumed once per op).
  const remainingForWildcard: typeof pendingForSlotPairing = [];
  for (const pending of pendingForSlotPairing) {
    if (pending.targetId !== null) {
      const exactTargetOp = availableOps.find(
        (e) =>
          !e.consumed &&
          e.matches === null &&
          e.author === pending.agentId &&
          e.severity === pending.objSeverity &&
          e.target !== null &&
          e.target === pending.targetId
      );
      if (exactTargetOp) {
        recordTierDPair(pending, exactTargetOp);
        continue;
      }
    }
    remainingForWildcard.push(pending);
  }

  // Tier (d) pass 2: null-target wildcard pairing ONLY when strictly 1-to-1.
  const unmatchedPendings: typeof pendingForSlotPairing = [];
  for (const pending of remainingForWildcard) {
    const candidateOps = availableOps.filter(
      (e) =>
        !e.consumed &&
        e.matches === null &&
        e.author === pending.agentId &&
        e.severity === pending.objSeverity &&
        (e.target === null || pending.targetId === null) &&
        targetsMatchWithWildcard(e.target, pending.targetId)
    );
    if (candidateOps.length === 1) {
      const candidateOp = candidateOps[0];
      const candidateObjs = remainingForWildcard.filter(
        (other) =>
          other.agentId === candidateOp.author &&
          other.objSeverity === candidateOp.severity &&
          (candidateOp.target === null || other.targetId === null) &&
          targetsMatchWithWildcard(candidateOp.target, other.targetId)
      );
      if (candidateObjs.length === 1) {
        recordTierDPair(pending, candidateOp);
        continue;
      }
    }
    unmatchedPendings.push(pending);
  }

  for (const pending of unmatchedPendings) {
    // 4. Missed by orchestrator (or ambiguous null-target Tier (d)): create deterministically from agent output.
    const newId = nextLedgerId(working, 'objection');
    const severity: LedgerSeverity = pending.objSeverity;
    const record: LedgerItemRecord = {
      id: newId,
      project_id: projectId,
      type: 'objection',
      text: pending.trimmedText,
      author_agent: pending.agentId,
      author_name: pending.agentName,
      round: roundNumber,
      severity,
      status: 'open',
      created_at: now,
      updated_round: roundNumber,
      target_id: pending.sanitizedTargetId,
      evidence: pending.evidence,
      fix: pending.fix,
      raise_count: 1,
      raises_by_agent: { [pending.agentId]: 1 },
      position_changed_by_agent: { [pending.agentId]: false },
      last_raised_round: roundNumber,
      position_changed_since_last_raise: false,
      history: [
        {
          round: roundNumber,
          action: 'created',
          status: 'open',
          note: `Added automatically from ${pending.agentName}'s output (missed by round ${roundNumber} ledger update).`,
          at: now,
        },
      ],
    };

    working.push(record);
    createdIdSet.add(newId);
    addedIds.push(newId);
    addedObjections.push({ id: newId, severity });
  }

  const note =
    addedIds.length > 0
      ? `Coverage check added ${addedIds.length} missed objection(s): ${addedIds.join(', ')}.`
      : null;

  return {
    nextLedger: working,
    addedIds,
    addedObjections,
    note,
  };
}

export interface EnsureProposalCoverageResult {
  nextLedger: LedgerItemRecord[];
  addedIds: string[];
  note: string | null;
}

/**
 * Deterministic proposal coverage safety net run after ensureObjectionCoverage
 * and before autoAcceptAgreedProposals:
 * Clusters suggestions from valid agent turns (first pass and cross-review) using
 * stopword-filtered Jaccard similarity (>= 0.5). Any cluster endorsed by >= 2 distinct
 * agents that is not similar (< 0.5) to any existing proposal (any status) creates an
 * open proposal using the earliest suggestion's verbatim text and author, recording
 * all clustered agents in `implicit_agreed_by`. Creates at most 2 per round and is
 * idempotent on re-run.
 */
export function ensureProposalCoverage(
  projectId: string,
  roundNumber: number,
  ledger: LedgerItemRecord[],
  agentsById: Map<string, AgentRecord>,
  roundAgentOutputs: RoundAgentOutputRecord[],
  now = Date.now()
): EnsureProposalCoverageResult {
  const working: LedgerItemRecord[] = ledger.map((item) => ({
    ...item,
    history: item.history ? [...item.history] : [],
    ...(item.implicit_agreed_by ? { implicit_agreed_by: [...item.implicit_agreed_by] } : {}),
  }));

  interface SuggestionCluster {
    representativeText: string;
    authorAgent: string;
    authorName: string;
    agentIds: string[];
    agentNames: string[];
    requiresUserApproval: boolean;
  }

  const clusters: SuggestionCluster[] = [];
  for (const turn of roundAgentOutputs) {
    if (turn.status !== 'valid' || !turn.output) continue;
    const agentId = turn.agent_id;
    const agentName = agentsById.get(agentId)?.name ?? turn.agent_name ?? agentId;

    for (const prop of turn.output.proposals) {
      const trimmedText = prop.text?.trim();
      if (!trimmedText) continue;
      if (extractContentWords(trimmedText).size === 0) continue;
      const propRequiresApproval = hasRequirementChangePrefix(trimmedText);

      const match = clusters.find(
        (c) =>
          computeSuggestionSimilarity(c.representativeText, trimmedText) >=
          SUGGESTION_SIMILARITY_THRESHOLD
      );
      if (match) {
        if (!match.agentIds.includes(agentId)) {
          match.agentIds.push(agentId);
          match.agentNames.push(agentName);
        }
        if (propRequiresApproval) {
          match.requiresUserApproval = true;
        }
      } else {
        clusters.push({
          representativeText: trimmedText,
          authorAgent: agentId,
          authorName: agentName,
          agentIds: [agentId],
          agentNames: [agentName],
          requiresUserApproval: propRequiresApproval,
        });
      }
    }
  }

  const addedIds: string[] = [];
  for (const cluster of clusters) {
    if (addedIds.length >= MAX_AUTO_PROPOSALS_PER_ROUND) break;
    if (cluster.agentIds.length < 2) continue;

    const dup = findBestMatchingProposal(working, cluster.representativeText);
    if (dup) {
      const dupItem = working[dup.index];
      const note = `Re-proposed by ${cluster.authorName} in round ${roundNumber} (duplicate suppressed) [jaccard ${dup.jaccard.toFixed(2)}, overlap ${dup.overlap.toFixed(2)}]`;
      const alreadyLogged = (dupItem.history ?? []).some(
        (h) => h.round === roundNumber && h.action === 'merged_raise' && h.note === note
      );
      if (!alreadyLogged) {
        working[dup.index] = {
          ...dupItem,
          history: [
            ...(dupItem.history ?? []),
            {
              round: roundNumber,
              action: 'merged_raise',
              status: dupItem.status,
              note,
              at: now,
            },
          ],
        };
      }
      continue;
    }

    const newId = nextLedgerId(working, 'proposal');
    const record: LedgerItemRecord = {
      id: newId,
      project_id: projectId,
      type: 'proposal',
      text: cluster.representativeText,
      author_agent: cluster.authorAgent,
      author_name: cluster.authorName,
      round: roundNumber,
      severity: null,
      status: 'open',
      created_at: now,
      updated_round: roundNumber,
      target_id: null,
      implicit_agreed_by: [...cluster.agentIds],
      ...(cluster.requiresUserApproval ? { requires_user_approval: true } : {}),
      history: [
        {
          round: roundNumber,
          action: 'created',
          status: 'open',
          note: `Added automatically from consensus suggestion (agents: ${cluster.agentNames.join(', ')}) (round ${roundNumber})`,
          at: now,
        },
      ],
    };

    working.push(record);
    addedIds.push(newId);
  }

  const note =
    addedIds.length > 0
      ? `Proposal coverage added ${addedIds.length} consensus proposal(s): ${addedIds.join(', ')}.`
      : null;

  return {
    nextLedger: working,
    addedIds,
    note,
  };
}

/**
 * Deterministically creates one open gap proposal for every `partial` or `not_covered`
 * entry in a valid coverage focused-pass turn (subject to existing proposal duplicate
 * suppression). Uses the coverage agent as author.
 */
export function ensureCoverageGapProposals(
  projectId: string,
  roundNumber: number,
  ledger: LedgerItemRecord[],
  agentsById: Map<string, AgentRecord>,
  roundAgentOutputs: RoundAgentOutputRecord[],
  requirementParts: readonly string[],
  now = Date.now()
): EnsureProposalCoverageResult {
  const working: LedgerItemRecord[] = ledger.map((item) => ({
    ...item,
    history: item.history ? [...item.history] : [],
    ...(item.implicit_agreed_by ? { implicit_agreed_by: [...item.implicit_agreed_by] } : {}),
  }));

  const addedIds: string[] = [];
  let suppressed = 0;

  for (const turn of roundAgentOutputs) {
    if (turn.status !== 'valid' || !turn.output?.coverage_check) continue;
    const gapEntries = turn.output.coverage_check.filter(
      (e) => e.status === 'partial' || e.status === 'not_covered'
    );
    if (gapEntries.length === 0) continue;

    const substantiveGaps: Array<{ partId: string; partText: string; status: string }> = [];
    const seenGapIds = new Set<string>();
    for (const entry of gapEntries) {
      const match = /^R(\d+)$/i.exec(entry.part_id.trim());
      if (!match) continue;
      const idx = Number.parseInt(match[1], 10) - 1;
      if (idx < 0 || idx >= requirementParts.length) continue;

      const partId = `R${idx + 1}`;
      if (seenGapIds.has(partId)) continue;
      const normalizedPart = requirementParts[idx].trim().replace(/\s+/g, ' ');
      if (isStyleOrFormatPart(normalizedPart)) continue;
      seenGapIds.add(partId);
      const partText =
        normalizedPart.length <= 80
          ? normalizedPart
          : `${normalizedPart.slice(0, 77).replace(/\s+\S*$/, '').trimEnd()}...`;
      substantiveGaps.push({ partId, partText, status: entry.status });
    }

    if (substantiveGaps.length === 0) continue;

    const agentProposalCount = Array.isArray(turn.output.proposals)
      ? turn.output.proposals.length
      : 0;
    if (agentProposalCount >= substantiveGaps.length) continue;

    const agentName = agentsById.get(turn.agent_id)?.name ?? turn.agent_name ?? turn.agent_id;
    const newGapIds = substantiveGaps.map((g) => g.partId);

    // If an open or accepted gap proposal already covers all new gap part IDs, create nothing.
    const existingSupersetIdx = working.findIndex((item) => {
      if (item.type !== 'proposal') return false;
      if (item.status !== 'open' && item.status !== 'accepted') return false;
      if (!item.text.startsWith(COVERAGE_GAP_PROPOSAL_PREFIX)) return false;
      const existingIds = extractGapPartIds(item);
      return newGapIds.every((id) => existingIds.has(id));
    });

    if (existingSupersetIdx !== -1) {
      suppressed += 1;
      const dupItem = working[existingSupersetIdx];
      const dupNote = `Coverage gaps (${newGapIds.join(', ')}) noted by ${agentName} in round ${roundNumber} (already covered by ${dupItem.id})`;
      const alreadyLogged = (dupItem.history ?? []).some(
        (h) => h.round === roundNumber && h.action === 'merged_raise' && h.note === dupNote
      );
      if (!alreadyLogged) {
        working[existingSupersetIdx] = {
          ...dupItem,
          history: [
            ...(dupItem.history ?? []),
            {
              round: roundNumber,
              action: 'merged_raise',
              status: dupItem.status,
              note: dupNote,
              at: now,
            },
          ],
        };
      }
      continue;
    }

    const shownParts = substantiveGaps
      .slice(0, MAX_CONSOLIDATED_GAP_PARTS)
      .map((g) => `${g.partId} (${g.partText})`);
    const remainingCount = substantiveGaps.length - shownParts.length;
    const proposalText = `${COVERAGE_GAP_PROPOSAL_PREFIX} ${shownParts.join('; ')}${
      remainingCount > 0 ? `; and ${remainingCount} more` : ''
    }`;

    const newId = nextLedgerId(working, 'proposal');
    const record: LedgerItemRecord = {
      id: newId,
      project_id: projectId,
      type: 'proposal',
      text: proposalText,
      author_agent: 'orchestrator',
      author_name: 'Orchestrator',
      round: roundNumber,
      severity: null,
      status: 'open',
      created_at: now,
      updated_round: roundNumber,
      target_id: null,
      history: [
        {
          round: roundNumber,
          action: 'created',
          status: 'open',
          note: `Added automatically from coverage check in round ${roundNumber}. Coverage gap part IDs: ${newGapIds.join(', ')}`,
          at: now,
        },
      ],
    };

    working.push(record);
    addedIds.push(newId);
  }

  const noteParts: string[] = [];
  if (addedIds.length > 0) {
    noteParts.push(
      `Coverage check added ${addedIds.length} consolidated gap proposal(s): ${addedIds.join(', ')}.`
    );
  }
  if (suppressed > 0) {
    noteParts.push(`Suppressed ${suppressed} duplicate coverage gap proposal(s).`);
  }

  return {
    nextLedger: working,
    addedIds,
    note: noteParts.length > 0 ? noteParts.join(' ') : null,
  };
}

export interface EnforceRequirementChangeFlagsResult {
  nextLedger: LedgerItemRecord[];
  flaggedIds: string[];
}

/**
 * Safety net run after ledger operations (and consensus proposal creation) and before
 * autoAcceptAgreedProposals:
 * If a valid agent proposal this round starts with "REQUIREMENT CHANGE:" (case-insensitive)
 * and a proposal created this round by the same author lacks requires_user_approval yet has
 * content-word Jaccard similarity >= 0.5 with the stripped text, set requires_user_approval = true.
 */
export function enforceRequirementChangeApprovalFlags(
  roundNumber: number,
  ledger: LedgerItemRecord[],
  roundAgentOutputs: RoundAgentOutputRecord[]
): EnforceRequirementChangeFlagsResult {
  const flaggedAgentProposals: Array<{ agentId: string; strippedText: string }> = [];
  for (const turn of roundAgentOutputs) {
    if (turn.status !== 'valid' || !turn.output) continue;
    for (const prop of turn.output.proposals) {
      const trimmed = prop.text?.trim();
      if (!trimmed || !hasRequirementChangePrefix(trimmed)) continue;
      const stripped = stripRequirementChangePrefix(trimmed);
      if (!stripped) continue;
      flaggedAgentProposals.push({ agentId: turn.agent_id, strippedText: stripped });
    }
  }

  if (flaggedAgentProposals.length === 0) {
    return { nextLedger: ledger, flaggedIds: [] };
  }

  const flaggedIds: string[] = [];
  const nextLedger = ledger.map((item) => {
    if (item.type !== 'proposal' || item.round !== roundNumber) return item;
    if (item.requires_user_approval) return item;

    const matched = flaggedAgentProposals.some(
      (entry) =>
        entry.agentId === item.author_agent &&
        computeSuggestionSimilarity(item.text, entry.strippedText) >=
          SUGGESTION_SIMILARITY_THRESHOLD
    );
    if (!matched) return item;

    flaggedIds.push(item.id);
    return {
      ...item,
      requires_user_approval: true,
    };
  });

  return { nextLedger, flaggedIds };
}

export interface AutoAcceptProposalsResult {
  nextLedger: LedgerItemRecord[];
  acceptedProposalIds: string[];
  needsUserApprovalIds: string[];
}

/**
 * Automatically accepts open proposals when:
 * - Only agents with at least one valid turn anywhere in the review are considered,
 *   and each such agent's latest explicit stance from any valid turn is used
 *   (so an agent whose current-round turn is invalid still participates via its
 *   latest valid stance from earlier rounds).
 * - Every considered agent has either authored the proposal or has its latest
 *   explicit stance on that proposal ID as agreement ('agree').
 * - No open ledger objection targets the proposal AND no considered agent's latest
 *   explicit stance on the proposal is 'object' (even if no ledger objection item
 *   exists yet).
 * Never touches objections or non-open statuses.
 */
export function autoAcceptAgreedProposals(
  ledger: LedgerItemRecord[],
  roundNumber: number,
  previousRounds: RoundRecord[],
  currentRoundOutputs: RoundAgentOutputRecord[],
  now = Date.now()
): AutoAcceptProposalsResult {
  const objectionTargetById = new Map<string, string>();
  const openObjectionTargets = new Set<string>();
  for (const item of ledger) {
    if (item.type === 'objection' && item.target_id) {
      objectionTargetById.set(item.id, item.target_id);
      if (item.status === 'open') {
        openObjectionTargets.add(item.target_id);
      }
    }
  }

  const validAgentIds = new Set<string>();
  const latestStance = new Map<
    string,
    { stance: 'agree' | 'object' | 'position_change'; round: number }
  >();

  const proposalAuthorById = new Map<string, string>();
  for (const item of ledger) {
    if (item.type === 'proposal') {
      proposalAuthorById.set(item.id, item.author_agent);
    }
  }

  const recordTurn = (turn: RoundAgentOutputRecord, turnRound: number) => {
    if (turn.status !== 'valid' || !turn.output) return;
    const agentId = turn.agent_id;
    validAgentIds.add(agentId);

    for (const a of turn.output.agreements) {
      const ref = a.ref?.trim();
      if (!ref) continue;
      // Ignore self-agreements so an author cannot endorse their own proposal as consensus signal.
      if (proposalAuthorById.get(ref) === agentId) continue;
      latestStance.set(`${agentId}::${ref}`, { stance: 'agree', round: turnRound });
    }
    for (const p of turn.output.position_changes) {
      const ref = p.ref?.trim();
      if (ref) {
        latestStance.set(`${agentId}::${ref}`, { stance: 'position_change', round: turnRound });
      }
    }
    for (const o of turn.output.objections) {
      const target = o.target?.trim();
      if (target) {
        latestStance.set(`${agentId}::${target}`, { stance: 'object', round: turnRound });
      }
      const repeats = o.repeats?.trim();
      if (repeats && objectionTargetById.has(repeats)) {
        latestStance.set(`${agentId}::${objectionTargetById.get(repeats)!}`, {
          stance: 'object',
          round: turnRound,
        });
      }
    }
  };

  const orderedPrev = [...previousRounds]
    .filter((r) => r.number < roundNumber)
    .sort((a, b) => a.number - b.number);
  for (const round of orderedPrev) {
    for (const turn of round.agent_outputs) {
      recordTurn(turn, round.number);
    }
    for (const turn of round.cross_review_outputs ?? []) {
      recordTurn(turn, round.number);
    }
  }
  for (const turn of currentRoundOutputs) {
    recordTurn(turn, roundNumber);
  }

  if (validAgentIds.size < 2) {
    return { nextLedger: ledger, acceptedProposalIds: [], needsUserApprovalIds: [] };
  }

  const acceptedProposalIds: string[] = [];
  const needsUserApprovalIds: string[] = [];
  const nextLedger = ledger.map((item) => {
    if (item.type !== 'proposal' || !isOpenProposalStatus(item.status)) return item;

    if (item.requires_user_approval || hasRequirementChangePrefix(item.text)) {
      needsUserApprovalIds.push(item.id);
      const alreadyNoted = (item.history ?? []).some(
        (h) => h.note === NEEDS_USER_APPROVAL_HISTORY_NOTE
      );
      if (alreadyNoted && item.requires_user_approval) return item;
      return {
        ...item,
        requires_user_approval: true,
        ...(alreadyNoted
          ? {}
          : {
              history: [
                ...(item.history ?? []),
                {
                  round: roundNumber,
                  action: 'updated' as const,
                  status: item.status,
                  note: NEEDS_USER_APPROVAL_HISTORY_NOTE,
                  at: now,
                },
              ],
            }),
      };
    }

    if (openObjectionTargets.has(item.id)) return item;

    const isRevised = item.status === 'revised';
    const implicitAgreed = new Set(item.implicit_agreed_by ?? []);
    let allAgreed = true;
    for (const agentId of validAgentIds) {
      const entry = latestStance.get(`${agentId}::${item.id}`);
      // Any agent's latest explicit objection stance blocks acceptance even if no ledger objection item exists yet.
      if (entry?.stance === 'object') {
        allAgreed = false;
        break;
      }
      if (agentId === item.author_agent) continue;
      if (isRevised) {
        // Revised proposals require agreement expressed in a round >= updated_round.
        if (entry?.stance !== 'agree' || entry.round < item.updated_round) {
          allAgreed = false;
          break;
        }
      } else if (entry?.stance !== 'agree' && !implicitAgreed.has(agentId)) {
        allAgreed = false;
        break;
      }
    }
    if (!allAgreed) return item;

    acceptedProposalIds.push(item.id);
    return {
      ...item,
      status: 'accepted' as const,
      updated_round: roundNumber,
      unresolved: false,
      history: [
        ...(item.history ?? []),
        {
          round: roundNumber,
          action: 'updated' as const,
          status: 'accepted' as const,
          note: `accepted: all agents agreed (round ${roundNumber})`,
          at: now,
        },
      ],
    };
  });

  return { nextLedger, acceptedProposalIds, needsUserApprovalIds };
}

/**
 * Formats the ledger for shared-memory turn prompts:
 * - Open items (and active decisions) in full detail
 * - Resolved / superseded / withdrawn / accepted / rejected items as compact 1-line entries
 */
export function formatLedgerForContext(
  ledger: LedgerItemRecord[],
  options: { includeResolved?: boolean; currentRound?: number; compactOlderClosed?: boolean } = {}
): string {
  const includeResolved = options.includeResolved ?? true;
  if (ledger.length === 0) return 'Ledger is currently empty.';

  const isOpenOrActive = (i: LedgerItemRecord): boolean =>
    i.type === 'proposal'
      ? isOpenProposalStatus(i.status)
      : i.status === 'open' || i.status === 'active';
  const openItems = ledger.filter(isOpenOrActive);
  const closedItems = ledger.filter((i) => !isOpenOrActive(i));

  const lines: string[] = [];
  if (openItems.length > 0) {
    lines.push('Open & Active Items (full detail):');
    for (const item of openItems) {
      const sev = item.severity ? ` [${item.severity.toUpperCase()}]` : '';
      const approvalTag = item.requires_user_approval ? ' [NEEDS YOUR DECISION]' : '';
      const escalatedTag = isEscalatedActiveItem(item)
        ? ' [ESCALATED: awaiting user decision]'
        : '';
      const raises =
        item.type === 'objection' && (item.raise_count ?? 1) > 1
          ? ` (raised ${item.raise_count}x, last R${item.last_raised_round ?? item.round}, position_changed=${item.position_changed_since_last_raise ? 'true' : 'false'})`
          : '';
      const target = item.target_id ? ` -> target ${item.target_id}` : '';
      lines.push(`- ${item.id} (${item.type}, ${item.status})${sev}${approvalTag}${escalatedTag}${target}${raises} by ${item.author_name}: ${item.text}`);
      if (item.type === 'objection') {
        if (item.evidence) lines.push(`  Evidence: ${item.evidence}`);
        if (item.fix) lines.push(`  Proposed Fix: ${item.fix}`);
      }
    }
  } else {
    lines.push('Open & Active Items: None.');
  }

  if (includeResolved && closedItems.length > 0) {
    const useCompactOlder =
      options.compactOlderClosed !== false &&
      typeof options.currentRound === 'number' &&
      options.currentRound >= 3;
    const recentClosed = useCompactOlder
      ? closedItems.filter((item) => item.updated_round >= (options.currentRound as number) - 1)
      : closedItems;
    const olderClosed = useCompactOlder
      ? closedItems.filter((item) => item.updated_round < (options.currentRound as number) - 1)
      : [];

    if (recentClosed.length > 0) {
      lines.push('', 'Resolved / Closed / Superseded Items (one-line summary):');
      for (const item of recentClosed) {
        const short = item.text.length > 100 ? `${item.text.slice(0, 97)}...` : item.text;
        const pendingDecisionTag =
          item.resolution_pending_decision && item.resolution_pending_decision.length > 0
            ? ` [closed pending decision ${item.resolution_pending_decision.join(', ')}]`
            : '';
        lines.push(`- ${item.id} (${item.type}, ${item.status}, R${item.updated_round})${pendingDecisionTag}: ${short}`);
      }
    }
    if (olderClosed.length > 0) {
      const compactEntries = olderClosed.map((item) => {
        const pendingTag =
          item.resolution_pending_decision && item.resolution_pending_decision.length > 0
            ? ` pending ${item.resolution_pending_decision.join('/')}`
            : '';
        return `${item.id} (${item.status}, R${item.updated_round}${pendingTag})`;
      });
      lines.push(
        '',
        `Closed earlier (before R${(options.currentRound as number) - 1}): ${compactEntries.join('; ')}`
      );
    }
  }

  return lines.join('\n');
}

const SUMMARY_CLOSING_WORD_RE =
  /\b(resolved|withdrawn|closed|accepted|rejected|merged|superseded)\b/i;
const SUMMARY_REFERENCE_PREFIX_RE =
  /\b(?:duplicate\s+of|in\s+favou?r\s+of|merged\s+into|superseded\s+by|replaced\s+by|same\s+as)\b/gi;

function isFollowingReferencePhrase(sentence: string, idIndex: number): boolean {
  const prefix = sentence.slice(0, idIndex);
  SUMMARY_REFERENCE_PREFIX_RE.lastIndex = 0;
  let lastPhraseEnd = -1;
  for (const match of prefix.matchAll(SUMMARY_REFERENCE_PREFIX_RE)) {
    lastPhraseEnd = (match.index ?? 0) + match[0].length;
  }
  if (lastPhraseEnd < 0) return false;
  const between = prefix.slice(lastPhraseEnd);
  if (/[;:]/.test(between)) return false;
  if (SUMMARY_CLOSING_WORD_RE.test(between)) return false;
  if (/,\s*(?:and|but|while)?\s*$/i.test(between)) return false;
  return true;
}

/**
 * Pure consistency check run after round ledger updates:
 * Scans the Orchestrator summary sentence by sentence for ledger IDs ([DIPO]-\d{3})
 * appearing in a sentence with a closing word. Any such ID whose ledger status is
 * still open (or active for a decision) is flagged without modifying any status.
 */
export function checkSummaryLedgerConsistency(
  summary: string,
  ledger: LedgerItemRecord[]
): string | null {
  const trimmed = summary.trim();
  if (!trimmed || ledger.length === 0) return null;

  const byId = new Map(ledger.map((item) => [item.id, item]));
  const sentences = trimmed
    .split(/(?<=[.!?])(?:\s+|$)|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const entries: string[] = [];
  const seenIds = new Set<string>();

  for (const sentence of sentences) {
    const closingMatch = sentence.match(SUMMARY_CLOSING_WORD_RE);
    if (!closingMatch) continue;
    const closingWord = closingMatch[1].toLowerCase();

    for (const match of sentence.matchAll(LEDGER_REF_ID_RE)) {
      const id = match[1];
      if (isFollowingReferencePhrase(sentence, match.index ?? 0)) continue;
      if (seenIds.has(id)) continue;
      const item = byId.get(id);
      if (!item) continue;
      const isStillOpen =
        item.status === 'open' || (item.type === 'decision' && item.status === 'active');
      if (!isStillOpen) continue;
      seenIds.add(id);
      entries.push(`Summary says ${id} ${closingWord} but ledger shows ${item.status}`);
    }
  }

  return entries.length > 0 ? entries.join('; ') : null;
}

const NUMBER_WORDS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
] as const;

const NUMBER_WORD_TO_INT = new Map<string, number>(
  NUMBER_WORDS.map((word, idx) => [word, idx])
);

const SUMMARY_NEW_COUNT_RE =
  /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d+)\s+new\s+(?:open\s+)?(objection|proposal|issue)s?\b/gi;

function formatCountLike(count: number, useWord: boolean): string {
  if (useWord && count >= 0 && count < NUMBER_WORDS.length) {
    return NUMBER_WORDS[count];
  }
  return String(count);
}

/**
 * Pure non-destructive check comparing explicit "<n> new (open )?(objection|proposal|issue)s?"
 * counts in the Orchestrator rolling summary against deterministic RoundProgress counts.
 */
export function checkSummaryCountConsistency(
  summary: string,
  progress: RoundProgress
): string | null {
  const trimmed = summary.trim();
  if (!trimmed) return null;

  const actualByKind = {
    objection:
      progress.new_objections_by_severity.low +
      progress.new_objections_by_severity.medium +
      progress.new_objections_by_severity.high +
      progress.new_objections_by_severity.critical +
      progress.new_objections_by_severity.null,
    proposal: progress.new_proposals,
    issue: progress.new_issues,
  };

  const entries: string[] = [];
  const seen = new Set<string>();

  for (const match of trimmed.matchAll(SUMMARY_NEW_COUNT_RE)) {
    const rawNum = match[1].toLowerCase();
    const kind = match[2].toLowerCase() as keyof typeof actualByKind;
    const isWord = NUMBER_WORD_TO_INT.has(rawNum);
    const claimed = isWord ? NUMBER_WORD_TO_INT.get(rawNum)! : Number.parseInt(rawNum, 10);
    if (!Number.isFinite(claimed)) continue;

    const actual = actualByKind[kind];
    if (claimed === actual) continue;

    const dedupeKey = `${kind}:${claimed}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const noun = claimed === 1 ? kind : `${kind}s`;
    const claimedLabel = isWord ? rawNum : String(claimed);
    const actualLabel = formatCountLike(actual, isWord);
    entries.push(`Summary says ${claimedLabel} new ${noun}; ledger shows ${actualLabel}.`);
  }

  return entries.length > 0 ? entries.join(' ') : null;
}

/**
 * Appends an authoritative ledger correction line to the round's rolling summary
 * whenever a ledger-id or count consistency note is produced.
 */
export function appendSummaryCorrection(
  rollingSummary: string,
  consistencyNote: string | null | undefined
): string {
  const trimmedSummary = rollingSummary.trim();
  const trimmedNote = consistencyNote?.trim() ?? '';
  if (!trimmedNote) return trimmedSummary;
  const line = `Correction (the ledger is authoritative): ${trimmedNote}`;
  if (trimmedSummary.includes(line)) return trimmedSummary;
  return trimmedSummary ? `${trimmedSummary}\n${line}` : line;
}

export function isObjectionOpenAtEndOfRound(
  item: LedgerItemRecord,
  roundNumber: number
): boolean {
  if (item.type !== 'objection') return false;
  if (item.round > roundNumber) return false;

  const relevantHistory = (item.history ?? []).filter((h) => h.round <= roundNumber);
  if (relevantHistory.length > 0) {
    return relevantHistory[relevantHistory.length - 1].status === 'open';
  }

  if (item.status === 'open') return true;
  return item.updated_round > roundNumber;
}

export function getOpenAuthorObjectionIdsForRound(
  ledger: LedgerItemRecord[],
  agentId: string,
  roundNumber: number
): string[] {
  return ledger
    .filter(
      (item) =>
        item.author_agent === agentId && isObjectionOpenAtEndOfRound(item, roundNumber)
    )
    .map((item) => item.id);
}

export interface ApplyStallRulingsResult {
  nextLedger: LedgerItemRecord[];
  appliedIds: string[];
  escalatedIds: string[];
  rejectedOps: string[];
}

function decisionToLedgerStatus(
  decision: StallRulingEntry['decision']
): LedgerItemStatus | null {
  switch (decision) {
    case 'resolve':
      return 'resolved';
    case 'accept_risk':
      return 'accepted_risk';
    case 'accept':
      return 'accepted';
    case 'reject':
      return 'rejected';
    case 'escalate':
      return null;
  }
}

/**
 * Applies validated Orchestrator stall rulings through `applyLedgerOperations`
 * with `source: 'stall_ruling'`. `'escalate'` leaves item status unchanged and
 * records history `"Escalated to user: <note>"` while still setting `ruled_round`.
 */
export function applyStallRulings(
  projectId: string,
  roundNumber: number,
  existingLedger: LedgerItemRecord[],
  rulings: StallRulingEntry[],
  agentsById: Map<string, AgentRecord>,
  roundAgentOutputs: RoundAgentOutputRecord[],
  now = Date.now(),
  previousRounds?: RoundRecord[]
): ApplyStallRulingsResult {
  const ops: UpdateLedgerOperation[] = [];
  const escalations: StallRulingEntry[] = [];

  for (const ruling of rulings) {
    const trimmedNote = ruling.note.trim();
    if (!trimmedNote) continue;
    if (ruling.decision === 'escalate') {
      escalations.push({ ...ruling, note: trimmedNote });
      continue;
    }
    const targetStatus = decisionToLedgerStatus(ruling.decision);
    if (!targetStatus) continue;
    ops.push({
      op: 'update',
      id: ruling.item_id,
      status: targetStatus,
      text: null,
      note: trimmedNote,
      source: 'stall_ruling',
    });
  }

  const applied =
    ops.length > 0
      ? applyLedgerOperations(
          projectId,
          roundNumber,
          existingLedger,
          ops,
          agentsById,
          roundAgentOutputs,
          now,
          previousRounds
        )
      : {
          nextLedger: existingLedger.map((item) => ({
            ...item,
            history: item.history ? [...item.history] : [],
          })),
          appliedCreates: [],
          appliedUpdates: [],
          mergedObjections: [],
          newObjections: [],
          rejectedOps: [],
        };

  const nextLedger = applied.nextLedger.map((item) => ({
    ...item,
    history: item.history ? [...item.history] : [],
  }));
  const escalatedIds: string[] = [];
  const rejectedOps = [...applied.rejectedOps];

  for (const esc of escalations) {
    const idx = nextLedger.findIndex((i) => i.id === esc.item_id);
    if (idx === -1) {
      rejectedOps.push(`Escalation rejected: unknown ledger ID "${esc.item_id}".`);
      continue;
    }
    const item = nextLedger[idx];
    nextLedger[idx] = {
      ...item,
      ruled_round: roundNumber,
      escalated: true,
      history: [
        ...(item.history ?? []),
        {
          round: roundNumber,
          action: 'updated',
          status: item.status,
          note: `Escalated to user: ${esc.note}`,
          at: now,
        },
      ],
    };
    escalatedIds.push(item.id);
  }

  return {
    nextLedger,
    appliedIds: applied.appliedUpdates,
    escalatedIds,
    rejectedOps,
  };
}

