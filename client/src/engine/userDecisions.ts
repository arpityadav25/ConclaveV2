import { collabRunSettingKey, db } from '@/db';
import type {
  CollabRunRecord,
  LedgerHistoryEntry,
  LedgerItemRecord,
  LedgerItemStatus,
  UserLedgerDecision,
  UserLedgerDecisionValue,
} from '@/db/types';
import {
  hasRequirementChangePrefix,
  isEscalatedActiveItem,
  isOpenProposalStatus,
} from './ledger';
import { isProjectOperationLocked } from './locks';
import { notifyProjectStoresChanged } from './runStore';

export type DecisionNeededKind =
  | 'requirement_change'
  | 'proposal'
  | 'escalated_objection'
  | 'escalated_open_issue';

export interface DecisionNeededEntry {
  item: LedgerItemRecord;
  kind: DecisionNeededKind;
  isRequirementChange: boolean;
  escalationNote: string | null;
  dependentObjections: string[];
}

export interface ApplyUserDecisionResult {
  item: LedgerItemRecord;
  affectedObjectionIds: string[];
  isRequirementChange: boolean;
}

const ESCALATION_PREFIX_RE = /^Escalated to user:\s*/i;
const VALID_DECISIONS = new Set<UserLedgerDecisionValue>([
  'approved',
  'rejected',
  'resolved',
  'accepted_risk',
]);

function extractLatestEscalationNote(history: LedgerHistoryEntry[] | undefined): string | null {
  if (!history || history.length === 0) return null;
  for (let i = history.length - 1; i >= 0; i--) {
    const raw = history[i]?.note ?? '';
    if (ESCALATION_PREFIX_RE.test(raw)) {
      const stripped = raw.replace(ESCALATION_PREFIX_RE, '').trim();
      return stripped || null;
    }
  }
  return null;
}

export function isRequirementChangeProposal(item: LedgerItemRecord): boolean {
  return (
    item.type === 'proposal' &&
    (item.requires_user_approval === true || hasRequirementChangePrefix(item.text))
  );
}

/**
 * Pure helper returning ledger items awaiting a user decision:
 * - open or revised proposals with `requires_user_approval` or `escalated`
 * - escalated active objections and open issues
 */
export function getDecisionsNeeded(ledger: LedgerItemRecord[]): DecisionNeededEntry[] {
  const results: DecisionNeededEntry[] = [];

  for (const item of ledger) {
    let kind: DecisionNeededKind | null = null;
    const isReqChange = isRequirementChangeProposal(item);

    if (item.type === 'proposal') {
      if (isOpenProposalStatus(item.status) && (item.requires_user_approval === true || item.escalated === true)) {
        kind = isReqChange ? 'requirement_change' : 'proposal';
      }
    } else if (item.type === 'objection') {
      if (isEscalatedActiveItem(item)) {
        kind = 'escalated_objection';
      }
    } else if (item.type === 'open_issue') {
      if (isEscalatedActiveItem(item)) {
        kind = 'escalated_open_issue';
      }
    }

    if (!kind) continue;

    const dependentObjections =
      item.type === 'proposal'
        ? ledger
            .filter(
              (other) =>
                other.type === 'objection' &&
                Array.isArray(other.resolution_pending_decision) &&
                other.resolution_pending_decision.includes(item.id)
            )
            .map((other) => other.id)
            .sort((a, b) => a.localeCompare(b))
        : [];

    const escalationNote = item.escalated ? extractLatestEscalationNote(item.history) : null;

    results.push({
      item,
      kind,
      isRequirementChange: isReqChange,
      escalationNote,
      dependentObjections,
    });
  }

  return results;
}

function parseRunStatus(rawValue: string | undefined): CollabRunRecord['status'] | 'idle' {
  if (!rawValue) return 'idle';
  try {
    const parsed = JSON.parse(rawValue) as Partial<CollabRunRecord>;
    if (
      parsed?.status === 'idle' ||
      parsed?.status === 'running' ||
      parsed?.status === 'paused' ||
      parsed?.status === 'ended'
    ) {
      return parsed.status;
    }
    return 'idle';
  } catch {
    return 'idle';
  }
}

/**
 * Applies a post-run user decision to a single eligible ledger item inside one
 * Dexie rw transaction over `ledger_items` and `settings` (no model calls).
 */
export async function applyUserDecision(
  projectId: string,
  itemId: string,
  decision: UserLedgerDecisionValue,
  note?: string
): Promise<ApplyUserDecisionResult> {
  if (!projectId.trim()) {
    throw new Error('Project ID is required to apply a decision.');
  }
  if (!itemId.trim()) {
    throw new Error('Ledger item ID is required to apply a decision.');
  }
  if (!VALID_DECISIONS.has(decision)) {
    throw new Error(`Unsupported decision "${String(decision)}".`);
  }

  const lockKey = `final-output:${projectId}`;
  if (isProjectOperationLocked(lockKey)) {
    throw new Error(
      'Cannot apply a decision while final output generation is in progress. Please wait for it to finish.'
    );
  }

  const trimmedNote = typeof note === 'string' ? note.trim() : '';

  const result = await db.transaction('rw', [db.ledger_items, db.settings], async () => {
    if (isProjectOperationLocked(lockKey)) {
      throw new Error(
        'Cannot apply a decision while final output generation is in progress. Please wait for it to finish.'
      );
    }

    const runRec = await db.settings.get(collabRunSettingKey(projectId));
    const runStatus = parseRunStatus(runRec?.value);
    if (runStatus !== 'ended') {
      throw new Error(
        `Decisions can only be made after the review has finished (current status: ${runStatus}).`
      );
    }

    const item = await db.ledger_items.get([projectId, itemId]);
    if (!item) {
      throw new Error(`Ledger item ${itemId} was not found.`);
    }

    let nextStatus: LedgerItemStatus;
    if (item.type === 'proposal') {
      const eligible =
        isOpenProposalStatus(item.status) &&
        (item.requires_user_approval === true || item.escalated === true);
      if (!eligible) {
        throw new Error(
          `Proposal ${itemId} is not eligible for a user decision (status: ${item.status}).`
        );
      }
      if (decision === 'approved') {
        nextStatus = 'accepted';
      } else if (decision === 'rejected') {
        nextStatus = 'rejected';
      } else {
        throw new Error(
          `Proposal ${itemId} can only be approved or rejected (received "${decision}").`
        );
      }
    } else if (item.type === 'objection') {
      if (!isEscalatedActiveItem(item)) {
        throw new Error(
          `Concern ${itemId} is not eligible for a user decision (must be open and escalated).`
        );
      }
      if (decision === 'resolved') {
        nextStatus = 'resolved';
      } else if (decision === 'accepted_risk') {
        nextStatus = 'accepted_risk';
      } else {
        throw new Error(
          `Concern ${itemId} can only be marked resolved or accepted as risk (received "${decision}").`
        );
      }
      if (!trimmedNote) {
        throw new Error(
          'A note is required when resolving or accepting risk on an escalated concern.'
        );
      }
    } else if (item.type === 'open_issue') {
      if (!isEscalatedActiveItem(item)) {
        throw new Error(
          `Open issue ${itemId} is not eligible for a user decision (must be open and escalated).`
        );
      }
      if (decision === 'resolved') {
        nextStatus = 'resolved';
      } else {
        throw new Error(
          `Open issue ${itemId} can only be marked resolved (received "${decision}").`
        );
      }
      if (!trimmedNote) {
        throw new Error('A note is required when resolving an escalated open issue.');
      }
    } else {
      throw new Error(
        `Ledger item ${itemId} (${item.type}) is not eligible for a user decision.`
      );
    }

    const now = Date.now();
    const userDecision: UserLedgerDecision = {
      decision,
      ...(trimmedNote ? { note: trimmedNote } : {}),
      decided_at: now,
    };
    const historyNote = trimmedNote
      ? `Decided by you: ${decision} ${trimmedNote}`
      : `Decided by you: ${decision}`;

    const updatedItem: LedgerItemRecord = {
      ...item,
      status: nextStatus,
      user_decision: userDecision,
      history: [
        ...(item.history ?? []),
        {
          round: item.updated_round,
          action: 'updated',
          status: nextStatus,
          note: historyNote,
          at: now,
        },
      ],
    };
    delete updatedItem.unresolved;
    delete updatedItem.escalated;
    // Keep `requires_user_approval` as-is on proposals by explicit contract.

    await db.ledger_items.put(updatedItem);

    const isReqChange = isRequirementChangeProposal(item);
    const affectedObjectionIds: string[] = [];

    if (isReqChange) {
      const projectItems = await db.ledger_items
        .where('project_id')
        .equals(projectId)
        .toArray();
      const dependents = projectItems.filter(
        (other) =>
          other.type === 'objection' &&
          Array.isArray(other.resolution_pending_decision) &&
          other.resolution_pending_decision.includes(item.id)
      );

      for (const obj of dependents) {
        const remainingPending = (obj.resolution_pending_decision ?? []).filter(
          (id) => id !== item.id
        );
        if (decision === 'approved') {
          const nextObj: LedgerItemRecord = {
            ...obj,
            history: [
              ...(obj.history ?? []),
              {
                round: obj.updated_round,
                action: 'updated',
                status: obj.status,
                note: `Pending decision ${item.id} approved`,
                at: now,
              },
            ],
          };
          if (remainingPending.length > 0) {
            nextObj.resolution_pending_decision = remainingPending;
          } else {
            delete nextObj.resolution_pending_decision;
          }
          await db.ledger_items.put(nextObj);
          affectedObjectionIds.push(obj.id);
        } else if (decision === 'rejected') {
          const nextObj: LedgerItemRecord = {
            ...obj,
            status: 'open',
            unresolved: true,
            history: [
              ...(obj.history ?? []),
              {
                round: obj.updated_round,
                action: 'updated',
                status: 'open',
                note: `Reopened: ${item.id} was rejected by you`,
                at: now,
              },
            ],
          };
          if (remainingPending.length > 0) {
            nextObj.resolution_pending_decision = remainingPending;
          } else {
            delete nextObj.resolution_pending_decision;
          }
          await db.ledger_items.put(nextObj);
          affectedObjectionIds.push(obj.id);
        }
      }
    }

    return {
      item: updatedItem,
      affectedObjectionIds,
      isRequirementChange: isReqChange,
    };
  });

  notifyProjectStoresChanged(projectId, ['ledger']);
  return result;
}
