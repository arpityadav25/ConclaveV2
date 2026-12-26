import type {
  CollabRunRecord,
  FocusedPassLens,
  LedgerItemRecord,
  RequirementRecord,
  RequirementsContent,
  RoundAgentOutputRecord,
  RoundRecord,
  RunEndReason,
} from '@/db/types';
import { MIN_ROUNDS_HARD_LIMIT } from './depth';
import {
  formatFocusedPassLensLabel,
  hasSatisfiedLensGate,
  shouldSkipCoveragePass,
} from './focusedPass';
import {
  getOpenAuthorObjectionIdsForRound,
  getRaisesByAgent,
  isAuthorOfItem,
  isEscalatedActiveItem,
  isExplicitWithdrawalNote,
  isObjectionOpenAtEndOfRound,
  isOpenProposalStatus,
} from './ledger';

export const MAX_EXTENDED_ROUNDS_LIMIT = 20;

export const DEADLOCK_REPEAT_THRESHOLD = 2;

export interface EvaluateExitOptions {
  minRounds?: number;
  blockOnOpenItems?: boolean;
  requireCrossReviewSignOff?: boolean;
  minRoundsWaived?: boolean;
  minRoundsWaivedExplanation?: string;
  allowExhaustedCoverageGateInvalid?: boolean;
}

export interface ExitEvaluation {
  end: boolean;
  reason: RunEndReason | null;
  deadlockedObjectionIds: string[];
  explanation: string;
  converged: boolean;
  blockedReason?: string | null;
  openItemCount?: number;
}

function getOpenBlockingItemCounts(ledger: LedgerItemRecord[]): {
  openObjections: number;
  openIssues: number;
  total: number;
  summary: string;
} {
  let openObjections = 0;
  let openIssues = 0;
  for (const item of ledger) {
    if (item.status !== 'open') continue;
    if (isEscalatedActiveItem(item)) continue;
    if (item.type === 'objection') openObjections += 1;
    else if (item.type === 'open_issue') openIssues += 1;
  }
  const parts: string[] = [];
  if (openObjections > 0) {
    parts.push(`${openObjections} concern${openObjections === 1 ? '' : 's'}`);
  }
  if (openIssues > 0) {
    parts.push(`${openIssues} open question${openIssues === 1 ? '' : 's'}`);
  }
  const total = openObjections + openIssues;
  const summary = parts.length > 0 ? `${parts.join(' and ')} still open` : '';
  return { openObjections, openIssues, total, summary };
}

export function isSubstantiveObjectionSeverity(
  severity: LedgerItemRecord['severity']
): boolean {
  const effective = severity ?? 'medium';
  return effective === 'medium' || effective === 'high' || effective === 'critical';
}

/**
 * Counts only substantive responses by an agent OTHER than raisingAgentId:
 * - objections[].target === objectionId (counter-objection / critique targeting it)
 * - proposals[].revises === objectionId (proposal targeting / revising it)
 * - agreements[].ref === objectionId (explicit agreement entry on it)
 * Excludes objections[].repeats (echo) and all position_changes[] entries
 * ('maintained' is not a response, and non-author 'withdrawn'/'revised' claims
 * are ignored by applyLedgerOperations).
 */
function hasOtherAgentRespondedToObjection(
  objectionId: string,
  raisingAgentId: string,
  rounds: RoundRecord[]
): boolean {
  for (const round of rounds) {
    const turns = [...round.agent_outputs, ...(round.cross_review_outputs ?? [])];
    for (const turn of turns) {
      if (turn.status !== 'valid' || !turn.output) continue;
      if (turn.agent_id === raisingAgentId) continue;
      const targetedByObjection = turn.output.objections.some(
        (obj) => obj.target?.trim() === objectionId
      );
      if (targetedByObjection) return true;
      const targetedByProposal = turn.output.proposals.some(
        (prop) => prop.revises?.trim() === objectionId
      );
      if (targetedByProposal) return true;
      const referencedByAgreement = turn.output.agreements.some(
        (ag) => ag.ref?.trim() === objectionId
      );
      if (referencedByAgreement) return true;
    }
  }
  return false;
}

export function isObjectionDeadlocked(
  item: LedgerItemRecord,
  rounds: RoundRecord[]
): boolean {
  if (item.type !== 'objection' || item.status !== 'open') return false;
  if (isEscalatedActiveItem(item)) return false;
  if (!isSubstantiveObjectionSeverity(item.severity)) return false;
  const raisesByAgent = getRaisesByAgent(item);
  for (const [agentId, count] of Object.entries(raisesByAgent)) {
    if (count < DEADLOCK_REPEAT_THRESHOLD) continue;
    const posChanged =
      item.position_changed_by_agent &&
      Object.prototype.hasOwnProperty.call(item.position_changed_by_agent, agentId)
        ? item.position_changed_by_agent[agentId]
        : item.position_changed_since_last_raise;
    if (posChanged === false && hasOtherAgentRespondedToObjection(item.id, agentId, rounds)) {
      return true;
    }
  }
  return false;
}

/**
 * Pure, code-driven exit evaluation executed at the end of every round.
 * Evaluated strictly in order:
 * 1. Deadlock (checked ONLY when roundNumber >= effectiveMinRounds): same agent
 *    raised the same open medium/high/critical objection (null treated as medium)
 *    >= DEADLOCK_REPEAT_THRESHOLD times with position_changed_since_last_raise === false
 *    for that agent's last raise AND at least one OTHER agent has substantively
 *    responded (objection targeting it, proposal revising it, or agreement on it)
 *    without it being resolved.
 * 2. Early exit: allowed ONLY from effectiveMinRounds onwards, when the round
 *    created NO new objections of severity medium|high|critical, NO turn in the round
 *    was invalid, and (when blockOnOpenItems is true) zero objections, open_issues,
 *    and open or revised non-approval proposals remain open.
 * 3. Cap: roundNumber >= maxRounds.
 */
export function evaluateExit(
  ledger: LedgerItemRecord[],
  rounds: RoundRecord[],
  roundNumber: number,
  maxRounds: number,
  options: EvaluateExitOptions = {}
): ExitEvaluation {
  const effectiveMinRounds = Math.max(
    MIN_ROUNDS_HARD_LIMIT,
    typeof options.minRounds === 'number' && Number.isFinite(options.minRounds)
      ? Math.round(options.minRounds)
      : MIN_ROUNDS_HARD_LIMIT
  );

  // 1. Deadlock check (only from effectiveMinRounds onwards)
  if (roundNumber >= effectiveMinRounds) {
    const deadlockedObjectionIds = ledger
      .filter((item) => isObjectionDeadlocked(item, rounds))
      .map((item) => item.id);

    if (deadlockedObjectionIds.length > 0) {
      return {
        end: true,
        reason: 'deadlock',
        deadlockedObjectionIds,
        converged: false,
        explanation: `Deadlock detected: objection(s) ${deadlockedObjectionIds.join(', ')} repeated unchanged by the same agent at least ${DEADLOCK_REPEAT_THRESHOLD} times after another agent responded without resolving it.`,
      };
    }
  }

  // 2. Convergence check (evaluated regardless of min rounds to expose `converged`;
  //    only triggers early_exit when roundNumber >= effectiveMinRounds or minRoundsWaived)
  const blockOnOpenItems = Boolean(options.blockOnOpenItems);
  const requireCrossReviewSignOff = Boolean(options.requireCrossReviewSignOff);
  const minRoundsWaived = Boolean(options.minRoundsWaived);
  let blockedReason: string | null = null;
  let openItemCount = 0;
  let converged = false;
  let convergedExtras: string[] = [];
  let waivedInvalidCurrentRound = false;

  const currentRound = rounds.find((r) => r.number === roundNumber);
  if (currentRound) {
    // Only a focused pass round may reuse sign-offs from the latest prior normal round
    // with cross-review outputs. A normal round that skipped cross-review must NOT
    // reuse prior sign-offs to satisfy requireCrossReviewSignOff.
    const crossReviewSkippedThisRound =
      currentRound.kind !== 'focused' &&
      Boolean(currentRound.cross_review_skipped_reason) &&
      (currentRound.cross_review_outputs?.length ?? 0) === 0;
    const canReusePriorSignOff =
      currentRound.kind === 'focused' &&
      (currentRound.cross_review_outputs?.length ?? 0) === 0;
    const crossOutputs = canReusePriorSignOff
      ? [...rounds]
          .filter(
            (r) =>
              r.number < roundNumber &&
              r.kind !== 'focused' &&
              (r.cross_review_outputs?.length ?? 0) > 0
          )
          .sort((a, b) => b.number - a.number)[0]?.cross_review_outputs ?? []
      : currentRound.cross_review_outputs ?? [];
    const currentRoundHasInvalidTurns = currentRound.agent_outputs.some(
      (t) => t.status === 'invalid'
    );
    const hasInvalidNormalTurn =
      !options.allowExhaustedCoverageGateInvalid && currentRoundHasInvalidTurns;
    const hasInvalidCrossTurn =
      requireCrossReviewSignOff && crossOutputs.some((t) => t.status === 'invalid');
    const hasInvalidTurn = hasInvalidNormalTurn || hasInvalidCrossTurn;
    const newSeverities = currentRound.new_objection_severities ?? [];
    const hasSubstantiveNewObjection = newSeverities.some(
      (sev) => sev === 'medium' || sev === 'high' || sev === 'critical'
    );

    waivedInvalidCurrentRound =
      Boolean(options.allowExhaustedCoverageGateInvalid) && currentRoundHasInvalidTurns;
    if (!hasInvalidTurn && !hasSubstantiveNewObjection) {
      const blockParts: string[] = [];

      if (blockOnOpenItems) {
        const openCounts = getOpenBlockingItemCounts(ledger);
        if (openCounts.total > 0) {
          blockParts.push(openCounts.summary);
          openItemCount = openCounts.total;
        }

        const openProposals = ledger.filter(
          (item) =>
            item.type === 'proposal' &&
            isOpenProposalStatus(item.status) &&
            !item.requires_user_approval &&
            !isEscalatedActiveItem(item)
        );
        if (openProposals.length > 0) {
          blockParts.push(
            `${openProposals.length} open proposal${openProposals.length === 1 ? '' : 's'} awaiting disposition`
          );
          openItemCount += openProposals.length;
        }
      }

      if (requireCrossReviewSignOff) {
        if (crossReviewSkippedThisRound) {
          blockParts.push('Confirmation needed: cross-review was skipped this round');
        } else {
          const validCross = crossOutputs.filter((t) => t.status === 'valid');
          const objecting = validCross.filter((t) => t.output?.sign_off?.verdict === 'object');
          const missing = validCross.filter((t) => !t.output?.sign_off);
          const conflicted = validCross.filter((t) => {
            if (t.output?.sign_off?.verdict !== 'approve') return false;
            const ownOpen = getOpenAuthorObjectionIdsForRound(
              ledger.filter((item) => !isEscalatedActiveItem(item)),
              t.agent_id,
              roundNumber
            );
            if (ownOpen.length > 0) return true;
            const maintainsOpenObjection = (t.output.position_changes ?? []).some((pc) => {
              if (pc.change !== 'maintained') return false;
              const ref = pc.ref?.trim();
              if (!ref) return false;
              const item = ledger.find((i) => i.id === ref && i.type === 'objection');
              return item && !isEscalatedActiveItem(item)
                ? isObjectionOpenAtEndOfRound(item, roundNumber)
                : false;
            });
            if (maintainsOpenObjection) return true;
            return false;
          });
          if (objecting.length === 1) {
            blockParts.push(`${objecting[0].agent_name} objected at sign-off`);
          } else if (objecting.length > 1) {
            blockParts.push(`${objecting.length} agents objected at sign-off`);
          }
          if (missing.length > 0) {
            blockParts.push(`${missing.length} missing sign-off`);
          }
          if (conflicted.length === 1) {
            blockParts.push(`${conflicted[0].agent_name} approved despite open objection`);
          } else if (conflicted.length > 1) {
            blockParts.push(`${conflicted.length} agents approved despite open objections`);
          }
        }
      }

      if (blockParts.length === 0) {
        converged = true;
        convergedExtras = [];
        if (blockOnOpenItems) convergedExtras.push('no concerns or open questions remain open');
        if (requireCrossReviewSignOff) convergedExtras.push('all agents signed off');
      } else if (roundNumber >= effectiveMinRounds) {
        blockedReason = blockParts.join('; ');
      }
    }
  }

  if (converged && (roundNumber >= effectiveMinRounds || minRoundsWaived)) {
    const suffix = convergedExtras.length > 0 ? `, and ${convergedExtras.join(' and ')}` : '';
    const escalatedCount = ledger.filter((item) => isEscalatedActiveItem(item)).length;
    const escalatedNote =
      escalatedCount > 0
        ? ` Ended with ${escalatedCount} item(s) awaiting your decision.`
        : '';
    const validityClause = waivedInvalidCurrentRound
      ? ''
      : ', all agent turns were valid';
    const waivedRoundNote = waivedInvalidCurrentRound
      ? ' (focused pass ended after invalid turns)'
      : '';
    const explanation =
      roundNumber < effectiveMinRounds && minRoundsWaived && options.minRoundsWaivedExplanation
        ? `${options.minRoundsWaivedExplanation}${escalatedNote}`
        : `Early exit after round ${roundNumber}: no new medium, high, or critical objections${validityClause}${suffix}${waivedRoundNote}.${escalatedNote}`;
    return {
      end: true,
      reason: 'early_exit',
      deadlockedObjectionIds: [],
      converged: true,
      explanation,
    };
  }

  // 3. Round cap check
  if (roundNumber >= maxRounds) {
    return {
      end: true,
      reason: 'cap_reached',
      deadlockedObjectionIds: [],
      converged,
      explanation: `Reached maximum round cap (${maxRounds} rounds).`,
    };
  }

  if (blockedReason) {
    return {
      end: false,
      reason: null,
      deadlockedObjectionIds: [],
      converged: false,
      explanation: `Continuing to round ${roundNumber + 1} of ${maxRounds}: ${blockedReason}.`,
      blockedReason,
      openItemCount,
    };
  }

  return {
    end: false,
    reason: null,
    deadlockedObjectionIds: [],
    converged,
    explanation: `Continuing to round ${roundNumber + 1} of ${maxRounds}.`,
  };
}

export interface LowChangeCrossReviewDecision {
  skip: boolean;
  reason: string | null;
}

/**
 * Decides whether Phase 2 cross-review can safely be skipped for a low-change or
 * housekeeping normal round (round >= 2, live runs only).
 * Skips only when:
 * - all Phase 1 turns are valid (>= 2 turns) and raised zero new objections/proposals;
 * - the latest prior normal round with cross-review had no 'object' sign-off verdicts; and
 * - either zero open objections/non-approval proposals remain in the ledger, OR every
 *   remaining open item has a Phase 1 withdrawal/resolution from its own author.
 */
export function shouldSkipCrossReviewForLowChangeRound(input: {
  roundNumber: number;
  testMode: boolean;
  phase1Outputs: readonly RoundAgentOutputRecord[];
  ledger: readonly LedgerItemRecord[];
  priorRounds: readonly RoundRecord[];
  maxRounds?: number;
  minRounds?: number;
}): LowChangeCrossReviewDecision {
  if (input.testMode || input.roundNumber < 2) {
    return { skip: false, reason: null };
  }
  // Never skip a round at or past the round cap (it would otherwise end the run).
  if (typeof input.maxRounds === 'number' && input.roundNumber >= input.maxRounds) {
    return { skip: false, reason: null };
  }
  if (input.phase1Outputs.length < 2) {
    return { skip: false, reason: null };
  }
  for (const turn of input.phase1Outputs) {
    if (turn.status !== 'valid' || !turn.output) {
      return { skip: false, reason: null };
    }
    if (turn.output.objections.length > 0 || turn.output.proposals.length > 0) {
      return { skip: false, reason: null };
    }
  }

  // Never skip two normal rounds in a row.
  const prevNormalRound = [...input.priorRounds]
    .filter((r) => r.number < input.roundNumber && r.kind !== 'focused')
    .sort((a, b) => b.number - a.number)[0];
  if (prevNormalRound && Boolean(prevNormalRound.cross_review_skipped_reason)) {
    return { skip: false, reason: null };
  }

  // Require a clean prior normal-round cross-review (no active 'object' verdict).
  const prevCrossRound = [...input.priorRounds]
    .filter(
      (r) =>
        r.number < input.roundNumber &&
        r.kind !== 'focused' &&
        (r.cross_review_outputs?.length ?? 0) > 0
    )
    .sort((a, b) => b.number - a.number)[0];
  if (!prevCrossRound) {
    return { skip: false, reason: null };
  }
  const prevCrossOutputs = prevCrossRound.cross_review_outputs ?? [];
  const hasInvalidPriorCrossTurn = prevCrossOutputs.some((t) => t.status === 'invalid');
  const hasMissingPriorSignOff = prevCrossOutputs.some(
    (t) => t.status === 'valid' && !t.output?.sign_off
  );
  const hasPriorSignOffObjection = prevCrossOutputs.some(
    (t) => t.status === 'valid' && t.output?.sign_off?.verdict === 'object'
  );
  if (hasInvalidPriorCrossTurn || hasMissingPriorSignOff || hasPriorSignOffObjection) {
    return { skip: false, reason: null };
  }

  const openItems = input.ledger.filter((item) => {
    if (isEscalatedActiveItem(item)) return false;
    if (item.type === 'objection') return item.status === 'open';
    if (item.type === 'proposal') {
      return isOpenProposalStatus(item.status) && !item.requires_user_approval;
    }
    return false;
  });

  if (openItems.length === 0) {
    // Never skip a round that would otherwise be eligible for early_exit.
    if (typeof input.minRounds === 'number' && input.roundNumber >= input.minRounds) {
      return { skip: false, reason: null };
    }
    return {
      skip: true,
      reason: 'no new objections or proposals and no open items remaining',
    };
  }

  const AUTHOR_RESOLVED_BY_REF_RE = /\bresolved\s+by\b/i;
  const LEDGER_SOLUTION_REF_RE = /\b[PD]-\d+\b/i;

  const allWithdrawnOrResolvedByAuthor = openItems.every((item) =>
    input.phase1Outputs.some((turn) => {
      if (turn.status !== 'valid' || !turn.output) return false;
      if (!isAuthorOfItem(item, turn.agent_id, undefined, turn.agent_name)) return false;
      return turn.output.position_changes.some((pc) => {
        if (pc.ref?.trim() !== item.id) return false;
        if (pc.change === 'withdrawn') return true;
        if (isExplicitWithdrawalNote(pc.note)) return true;
        return (
          item.type === 'objection' &&
          pc.change === 'revised' &&
          AUTHOR_RESOLVED_BY_REF_RE.test(pc.note ?? '') &&
          LEDGER_SOLUTION_REF_RE.test(pc.note ?? '')
        );
      });
    })
  );

  if (allWithdrawnOrResolvedByAuthor) {
    return {
      skip: true,
      reason: 'housekeeping round: no new objections or proposals, all open items withdrawn or resolved by author',
    };
  }

  return { skip: false, reason: null };
}

export type CapReachedSeverity = 'none' | 'housekeeping' | 'needs_more_rounds';

export interface CapReachedAssessment {
  severity: CapReachedSeverity;
  openObjectionCount: number;
  openHighObjectionCount: number;
  openIssueCount: number;
  openProposalCount: number;
  missingRequiredLenses: FocusedPassLens[];
  recommendedExtraRounds: number;
  canExtend: boolean;
  headline: string;
  details: string[];
}

export interface AssessCapReachedInput {
  runState:
    | Pick<CollabRunRecord, 'end_reason' | 'max_rounds' | 'required_lenses' | 'coverage_gate_enabled'>
    | null
    | undefined;
  ledger: readonly LedgerItemRecord[];
  rounds: readonly RoundRecord[];
  approvedReq?: RequirementRecord | RequirementsContent | null;
  requiredLenses?: readonly FocusedPassLens[];
}

/**
 * Classifies a `cap_reached` run based on remaining non-escalated open items
 * (excluding proposals awaiting user approval) and unsatisfied required lenses.
 */
export function assessCapReachedStatus(input: AssessCapReachedInput): CapReachedAssessment {
  const { runState, ledger, rounds, approvedReq } = input;
  if (!runState || runState.end_reason !== 'cap_reached') {
    return {
      severity: 'none',
      openObjectionCount: 0,
      openHighObjectionCount: 0,
      openIssueCount: 0,
      openProposalCount: 0,
      missingRequiredLenses: [],
      recommendedExtraRounds: 0,
      canExtend: false,
      headline: '',
      details: [],
    };
  }

  let openObjectionCount = 0;
  let openHighObjectionCount = 0;
  let openIssueCount = 0;
  let openProposalCount = 0;

  for (const item of ledger) {
    if (isEscalatedActiveItem(item)) continue;
    if (item.type === 'objection' && item.status === 'open') {
      openObjectionCount += 1;
      if (item.severity === 'high' || item.severity === 'critical') {
        openHighObjectionCount += 1;
      }
    } else if (item.type === 'open_issue' && item.status === 'open') {
      openIssueCount += 1;
    } else if (
      item.type === 'proposal' &&
      isOpenProposalStatus(item.status) &&
      !item.requires_user_approval
    ) {
      openProposalCount += 1;
    }
  }

  const baseRequiredLenses: readonly FocusedPassLens[] =
    input.requiredLenses ??
    (Array.isArray(runState.required_lenses)
      ? runState.required_lenses
      : runState.coverage_gate_enabled === true
        ? ['coverage']
        : []);

  const reqContent =
    approvedReq && 'content' in approvedReq ? approvedReq.content : approvedReq ?? null;
  const skipCoverage = reqContent ? shouldSkipCoveragePass(reqContent) : false;
  const effectiveRequiredLenses = skipCoverage
    ? baseRequiredLenses.filter((lens) => lens !== 'coverage')
    : [...baseRequiredLenses];

  const missingRequiredLenses = effectiveRequiredLenses.filter(
    (lens) => !hasSatisfiedLensGate(rounds as RoundRecord[], lens)
  );

  let severity: CapReachedSeverity = 'none';
  if (
    openObjectionCount > 0 ||
    openIssueCount > 0 ||
    missingRequiredLenses.length > 0 ||
    openProposalCount >= 2
  ) {
    severity = 'needs_more_rounds';
  } else if (openProposalCount === 1) {
    severity = 'housekeeping';
  }

  const remainingRoom = Math.max(0, MAX_EXTENDED_ROUNDS_LIMIT - (runState.max_rounds ?? 0));
  const rawRecommended =
    severity === 'none'
      ? 0
      : severity === 'housekeeping'
        ? 2
        : Math.min(
            4,
            Math.max(2, missingRequiredLenses.length + (openHighObjectionCount > 0 ? 2 : 1))
          );
  const recommendedExtraRounds = Math.min(remainingRoom, rawRecommended);
  const canExtend = severity !== 'none' && remainingRoom > 0;

  const details: string[] = [];
  if (openObjectionCount > 0) {
    const highNote =
      openHighObjectionCount > 0 ? ` (${openHighObjectionCount} high priority)` : '';
    details.push(
      `${openObjectionCount} open concern${openObjectionCount === 1 ? '' : 's'}${highNote}`
    );
  }
  if (openIssueCount > 0) {
    details.push(`${openIssueCount} open question${openIssueCount === 1 ? '' : 's'}`);
  }
  if (openProposalCount > 0) {
    details.push(
      `${openProposalCount} open suggestion${openProposalCount === 1 ? '' : 's'} awaiting consensus`
    );
  }
  if (missingRequiredLenses.length > 0) {
    const labels = missingRequiredLenses.map((lens) => formatFocusedPassLensLabel(lens)).join(', ');
    details.push(
      `${missingRequiredLenses.length} missing focused review${missingRequiredLenses.length === 1 ? '' : 's'} (${labels})`
    );
  }

  const headline =
    severity === 'none'
      ? ''
      : severity === 'housekeeping'
        ? 'Almost finished — one suggestion is still awaiting sign-off.'
        : canExtend
          ? 'This topic needed more rounds than the current cap to wrap up cleanly.'
          : `Reached the extended limit of ${MAX_EXTENDED_ROUNDS_LIMIT} rounds with items still open.`;

  return {
    severity,
    openObjectionCount,
    openHighObjectionCount,
    openIssueCount,
    openProposalCount,
    missingRequiredLenses,
    recommendedExtraRounds,
    canExtend,
    headline,
    details,
  };
}


