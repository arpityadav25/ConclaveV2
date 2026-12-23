import type { LedgerItemRecord, RoundRecord, RunEndReason } from '@/db/types';
import { MIN_ROUNDS_HARD_LIMIT } from './depth';
import {
  getOpenAuthorObjectionIdsForRound,
  getRaisesByAgent,
  isEscalatedActiveItem,
  isObjectionOpenAtEndOfRound,
  isOpenProposalStatus,
} from './ledger';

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
    // For a focused pass round (which has no cross_review_outputs of its own),
    // evaluate sign-off against the latest completed normal round with cross-review outputs.
    const crossOutputs =
      currentRound.kind === 'focused' && (currentRound.cross_review_outputs?.length ?? 0) === 0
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
