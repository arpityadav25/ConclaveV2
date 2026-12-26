import type {
  FocusedPassLens,
  LedgerHistoryEntry,
  LedgerItemRecord,
  RoundKind,
  RoundProgress,
  RoundRecord,
} from '@/db/types';
import { MIN_ROUNDS_HARD_LIMIT } from './depth';
import {
  evaluateExit,
  isObjectionDeadlocked,
  isSubstantiveObjectionSeverity,
} from './exit';
import { isEscalatedActiveItem, isOpenProposalStatus } from './ledger';

export type StallReason = 'deadlock' | 'no_progress' | null;

export interface StallDetectionResult {
  stalled: boolean;
  reason: StallReason;
  itemIds: string[];
}

export interface DetectStallDepthConfig {
  minRounds?: number;
  maxRounds?: number;
  blockOnOpenItems?: boolean;
  requireCrossReviewSignOff?: boolean;
  stallRulingEnabled?: boolean;
}

/**
 * Items ruled on in the current or previous round (`ruled_round >= currentRound - 1`)
 * are excluded from stall detection so the team has room to respond.
 */
export function isRecentlyRuledItem(
  item: Pick<LedgerItemRecord, 'ruled_round'>,
  currentRound: number
): boolean {
  return typeof item.ruled_round === 'number' && item.ruled_round >= currentRound - 1;
}

/**
 * Deterministic per-round progress metrics (no model calls).
 * Re-raises and suppressed duplicates are counted separately and never contribute
 * to `progress_score`.
 */
export function computeRoundProgress(
  roundNumber: number,
  ledgerBefore: LedgerItemRecord[],
  ledgerAfter: LedgerItemRecord[],
  ledgerHistory: LedgerHistoryEntry[]
): RoundProgress {
  const beforeById = new Map<string, LedgerItemRecord>();
  for (const item of ledgerBefore) {
    beforeById.set(item.id, item);
  }

  const newObjectionsBySeverity: RoundProgress['new_objections_by_severity'] = {
    low: 0,
    medium: 0,
    high: 0,
    critical: 0,
    null: 0,
  };
  let newProposals = 0;
  let newIssues = 0;

  const closed: RoundProgress['closed'] = {
    objections_resolved: 0,
    objections_withdrawn: 0,
    objections_accepted_risk: 0,
    proposals_accepted: 0,
    proposals_rejected: 0,
    proposals_withdrawn: 0,
  };
  let revisedCount = 0;

  const openAfter: RoundProgress['open_after'] = {
    objections: 0,
    proposals: 0,
    issues: 0,
  };

  for (const after of ledgerAfter) {
    const before = beforeById.get(after.id);
    if (!before) {
      if (after.type === 'objection') {
        if (after.severity === 'low') newObjectionsBySeverity.low += 1;
        else if (after.severity === 'medium') newObjectionsBySeverity.medium += 1;
        else if (after.severity === 'high') newObjectionsBySeverity.high += 1;
        else if (after.severity === 'critical') newObjectionsBySeverity.critical += 1;
        else newObjectionsBySeverity.null += 1;
      } else if (after.type === 'proposal') {
        newProposals += 1;
      } else if (after.type === 'open_issue') {
        newIssues += 1;
      }
    } else if (after.status !== before.status) {
      if (after.type === 'objection' && before.status === 'open') {
        if (after.status === 'resolved') closed.objections_resolved += 1;
        else if (after.status === 'withdrawn') closed.objections_withdrawn += 1;
        else if (after.status === 'accepted_risk') closed.objections_accepted_risk += 1;
      } else if (after.type === 'proposal') {
        if (isOpenProposalStatus(before.status)) {
          if (after.status === 'accepted') closed.proposals_accepted += 1;
          else if (after.status === 'rejected') closed.proposals_rejected += 1;
          else if (after.status === 'withdrawn') closed.proposals_withdrawn += 1;
        }
        if (after.status === 'revised') {
          revisedCount += 1;
        }
      }
    } else if (
      after.type === 'proposal' &&
      after.status === 'revised' &&
      before.status === 'revised' &&
      after.text !== before.text
    ) {
      revisedCount += 1;
    }

    if (after.type === 'objection' && after.status === 'open') {
      openAfter.objections += 1;
    } else if (after.type === 'proposal' && isOpenProposalStatus(after.status)) {
      openAfter.proposals += 1;
    } else if (after.type === 'open_issue' && after.status === 'open') {
      openAfter.issues += 1;
    }
  }

  let reraises = 0;
  let duplicatesSuppressed = 0;
  for (const entry of ledgerHistory) {
    if (entry.round !== roundNumber || entry.action !== 'merged_raise') continue;
    if (/duplicate suppressed/i.test(entry.note)) {
      duplicatesSuppressed += 1;
    } else {
      reraises += 1;
    }
  }

  const newTotal =
    newObjectionsBySeverity.low +
    newObjectionsBySeverity.medium +
    newObjectionsBySeverity.high +
    newObjectionsBySeverity.critical +
    newObjectionsBySeverity.null +
    newProposals +
    newIssues;
  const closedTotal =
    closed.objections_resolved +
    closed.objections_withdrawn +
    closed.objections_accepted_risk +
    closed.proposals_accepted +
    closed.proposals_rejected +
    closed.proposals_withdrawn;

  return {
    new_objections_by_severity: newObjectionsBySeverity,
    new_proposals: newProposals,
    new_issues: newIssues,
    reraises,
    duplicates_suppressed: duplicatesSuppressed,
    closed,
    revised_count: revisedCount,
    open_after: openAfter,
    progress_score: newTotal + closedTotal + revisedCount,
  };
}

/**
 * Formats the compact one-line progress summary shown in the Discussion tab
 * and Discussion `.txt` export.
 * Example: "Round 3 progress: 0 new, 1 closed, 1 duplicate suppressed, 2 open"
 */
export function formatRoundProgressLine(
  roundNumber: number,
  progress: RoundProgress,
  options?: {
    kind?: RoundKind;
    lens?: FocusedPassLens;
    beyondRoundCap?: boolean;
    crossReviewSkippedReason?: string | null;
  }
): string {
  const newCount =
    progress.new_objections_by_severity.low +
    progress.new_objections_by_severity.medium +
    progress.new_objections_by_severity.high +
    progress.new_objections_by_severity.critical +
    progress.new_objections_by_severity.null +
    progress.new_proposals +
    progress.new_issues;
  const closedCount =
    progress.closed.objections_resolved +
    progress.closed.objections_withdrawn +
    progress.closed.objections_accepted_risk +
    progress.closed.proposals_accepted +
    progress.closed.proposals_rejected +
    progress.closed.proposals_withdrawn;
  const openCount =
    progress.open_after.objections +
    progress.open_after.proposals +
    progress.open_after.issues;

  const parts: string[] = [`${newCount} new`, `${closedCount} closed`];
  if (progress.revised_count > 0) {
    parts.push(`${progress.revised_count} revised`);
  }
  if (progress.reraises > 0) {
    parts.push(`${progress.reraises} re-raise${progress.reraises === 1 ? '' : 's'}`);
  }
  if (progress.duplicates_suppressed > 0) {
    parts.push(
      `${progress.duplicates_suppressed} duplicate${progress.duplicates_suppressed === 1 ? '' : 's'} suppressed`
    );
  }
  parts.push(`${openCount} open`);
  if (options?.crossReviewSkippedReason?.trim()) {
    const raw = options.crossReviewSkippedReason.trim().toLowerCase();
    const shortNote = raw.includes('housekeeping')
      ? 'housekeeping'
      : raw.includes('no new')
        ? 'no new items'
        : options.crossReviewSkippedReason.trim();
    parts.push(`cross-review skipped: ${shortNote}`);
  }
  const lensLabel = options?.lens
    ? `${options.lens.charAt(0).toUpperCase()}${options.lens.slice(1)}`
    : '';
  const prefix =
    options?.kind === 'focused' && options.lens
      ? options.beyondRoundCap
        ? `Focused pass: ${lensLabel} (beyond round cap): `
        : `Focused pass (${lensLabel}): `
      : '';
  return `${prefix}Round ${roundNumber} progress: ${parts.join(', ')}`;
}

/**
 * Pure stall detector (no model calls).
 * - Excludes items with `ruled_round >= roundNumber - 1` from both detections.
 * - `'deadlock'`: reuses `isObjectionDeadlocked` from `exit.ts`.
 * - `'no_progress'`: last 2 completed rounds (up to `roundNumber`) both have
 *   `progress_score === 0` AND blocking items remain open (medium+ objections,
 *   open or revised non-approval proposals, open issues).
 * - Not stalled before `effectiveMinRounds`, when exit conditions are otherwise
 *   met (`early_exit`), or when nothing blocking is open.
 */
export function detectStall(
  rounds: RoundRecord[],
  ledger: LedgerItemRecord[],
  roundNumber: number,
  depthConfig: DetectStallDepthConfig = {}
): StallDetectionResult {
  const effectiveMinRounds = Math.max(
    MIN_ROUNDS_HARD_LIMIT,
    typeof depthConfig.minRounds === 'number' && Number.isFinite(depthConfig.minRounds)
      ? Math.round(depthConfig.minRounds)
      : MIN_ROUNDS_HARD_LIMIT
  );
  if (roundNumber < effectiveMinRounds) {
    return { stalled: false, reason: null, itemIds: [] };
  }

  const eligibleLedger = ledger.filter(
    (item) => !isRecentlyRuledItem(item, roundNumber) && !isEscalatedActiveItem(item)
  );

  // Blocking items remaining open (excluding recently ruled items)
  const blockingItems = eligibleLedger.filter((item) => {
    if (item.type === 'objection') {
      return item.status === 'open' && isSubstantiveObjectionSeverity(item.severity);
    }
    if (item.type === 'proposal') {
      return isOpenProposalStatus(item.status) && !item.requires_user_approval;
    }
    if (item.type === 'open_issue') {
      return item.status === 'open';
    }
    return false;
  });

  if (blockingItems.length === 0) {
    return { stalled: false, reason: null, itemIds: [] };
  }

  // 1. Deadlock check (reusing the existing predicate from exit.ts)
  const deadlockedIds = eligibleLedger
    .filter((item) => isObjectionDeadlocked(item, rounds))
    .map((item) => item.id);
  if (deadlockedIds.length > 0) {
    return {
      stalled: true,
      reason: 'deadlock',
      itemIds: deadlockedIds,
    };
  }

  // If early exit conditions are already satisfied, the run is not stalled.
  const effectiveMaxRounds =
    typeof depthConfig.maxRounds === 'number' && Number.isFinite(depthConfig.maxRounds)
      ? Math.max(roundNumber + 1, Math.round(depthConfig.maxRounds))
      : Math.max(roundNumber + 1, effectiveMinRounds);
  const exitCheck = evaluateExit(eligibleLedger, rounds, roundNumber, effectiveMaxRounds, {
    minRounds: effectiveMinRounds,
    blockOnOpenItems: depthConfig.blockOnOpenItems,
    requireCrossReviewSignOff: depthConfig.requireCrossReviewSignOff,
  });
  if (exitCheck.end && exitCheck.reason === 'early_exit') {
    return { stalled: false, reason: null, itemIds: [] };
  }

  // 2. No-progress check: last 2 completed rounds (or current round with progress computed)
  const candidateRounds = rounds
    .filter(
      (r) =>
        r.number <= roundNumber &&
        (r.status === 'complete' || (r.number === roundNumber && r.progress !== undefined))
    )
    .sort((a, b) => a.number - b.number);

  if (candidateRounds.length >= 2) {
    const lastTwo = candidateRounds.slice(-2);
    const bothZeroProgress = lastTwo.every(
      (r) =>
        r.progress !== undefined &&
        typeof r.progress.progress_score === 'number' &&
        r.progress.progress_score === 0
    );
    if (bothZeroProgress) {
      return {
        stalled: true,
        reason: 'no_progress',
        itemIds: blockingItems.map((i) => i.id),
      };
    }
  }

  return { stalled: false, reason: null, itemIds: [] };
}
