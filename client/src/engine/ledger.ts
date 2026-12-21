import type {
  AgentRecord,
  LedgerItemRecord,
  LedgerItemStatus,
  LedgerItemType,
  LedgerSeverity,
  RoundAgentOutputRecord,
  RoundRecord,
} from '@/db/types';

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
}

export interface UpdateLedgerOperation {
  op: 'update';
  id: string;
  status: LedgerItemStatus | null;
  text: string | null;
  note: string | null;
}

export type LedgerOperation = CreateLedgerOperation | UpdateLedgerOperation;

export interface ApplyLedgerResult {
  nextLedger: LedgerItemRecord[];
  appliedCreates: string[];
  appliedUpdates: string[];
  mergedObjections: string[];
  newObjections: Array<{ id: string; severity: LedgerSeverity }>;
  rejectedOps: string[];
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
  now = Date.now()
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

  // Build quick lookup of position_changes reported by agents this round.
  // Author-only rule: for an objection, 'withdrawn' or 'revised' applies only
  // when sent by that objection's author. A non-author's claim is ignored for
  // status/position-change tracking and logged as a history note (while keeping
  // the turn valid so it still counts as a response for deadlock/awaiting logic).
  const positionChangedRefs = new Set<string>();
  const positionChangedByAgent = new Set<string>();
  const authorWithdrawalRefs = new Set<string>();
  const nonAuthorWithdrawalRefs = new Set<string>();
  const ignoredClaimNotesSeen = new Set<string>();
  for (const turn of roundAgentOutputs) {
    if (turn.status !== 'valid' || !turn.output) continue;
    const agentName =
      agentsById.get(turn.agent_id)?.name ?? turn.agent_name ?? turn.agent_id;
    for (const pc of turn.output.position_changes) {
      if (pc.change !== 'revised' && pc.change !== 'withdrawn') continue;
      const refId = pc.ref?.trim();
      if (!refId) continue;
      const targetIdx = working.findIndex((i) => i.id === refId);
      const targetItem = targetIdx !== -1 ? working[targetIdx] : null;
      if (targetItem && targetItem.type === 'objection' && targetItem.author_agent !== turn.agent_id) {
        if (pc.change === 'withdrawn') {
          nonAuthorWithdrawalRefs.add(refId);
        }
        const noteKey = `${refId}::${turn.agent_id}::${pc.change}`;
        if (!ignoredClaimNotesSeen.has(noteKey)) {
          ignoredClaimNotesSeen.add(noteKey);
          const actionWord = pc.change === 'revised' ? 'revision' : 'withdrawal';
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
      positionChangedRefs.add(refId);
      positionChangedByAgent.add(`${turn.agent_id}:${refId}`);
      if (targetItem && targetItem.type === 'objection' && pc.change === 'withdrawn') {
        authorWithdrawalRefs.add(refId);
      }
    }
  }

  // Apply update operations FIRST so target revisions made this round are visible
  // when computing position_changed_since_last_raise for repeated objections.
  const orderedOps = [
    ...operations.filter((op) => op.op === 'update'),
    ...operations.filter((op) => op.op === 'create'),
  ];

  for (const op of orderedOps) {
    if (op.op === 'update') {
      const idx = working.findIndex((i) => i.id === op.id);
      if (idx === -1) {
        rejectedOps.push(`Update rejected: unknown ledger ID "${op.id}".`);
        continue;
      }
      const item = working[idx];
      const nextStatus = op.status ?? item.status;
      if (!isValidStatusForType(item.type, nextStatus)) {
        rejectedOps.push(
          `Update rejected for "${op.id}": status "${nextStatus}" is not valid for type "${item.type}".`
        );
        continue;
      }
      if (
        item.type === 'objection' &&
        nextStatus === 'withdrawn' &&
        nonAuthorWithdrawalRefs.has(item.id) &&
        !authorWithdrawalRefs.has(item.id)
      ) {
        rejectedOps.push(
          `Update rejected for "${op.id}": withdrawal ignored because the objection was not withdrawn by its author.`
        );
        continue;
      }
      const nextText = op.text && op.text.trim() ? op.text.trim() : item.text;
      const changed = nextStatus !== item.status || nextText !== item.text;
      if (!changed) continue;

      const updated: LedgerItemRecord = {
        ...item,
        status: nextStatus,
        text: nextText,
        updated_round: roundNumber,
        unresolved: nextStatus === 'open' ? item.unresolved : false,
        history: [
          ...(item.history ?? []),
          {
            round: roundNumber,
            action: 'updated',
            status: nextStatus,
            note: op.note?.trim() || `Status set to ${nextStatus}`,
            at: now,
          },
        ],
      };
      working[idx] = updated;
      appliedUpdates.push(updated.id);
      continue;
    }

    // Create operation
    const authorAgent = op.author.trim() || 'orchestrator';
    const agentRec = agentsById.get(authorAgent);
    const authorName =
      authorAgent === 'orchestrator'
        ? 'Orchestrator'
        : agentRec?.name ?? authorAgent;

    if (op.type === 'objection' && op.matches) {
      const matchIdx = working.findIndex(
        (i) => i.id === op.matches && i.type === 'objection'
      );
      if (matchIdx === -1) {
        rejectedOps.push(
          `Objection match "${op.matches}" does not exist; created as a new objection instead.`
        );
      } else {
        const existingObj = working[matchIdx];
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
        continue;
      }
    }

    const newId = nextLedgerId(working, op.type);
    const defaultStatus: LedgerItemStatus = op.type === 'decision' ? 'active' : 'open';
    const severity: LedgerSeverity | null =
      op.type === 'objection' || op.type === 'open_issue'
        ? op.severity ?? 'medium'
        : null;

    const record: LedgerItemRecord = {
      id: newId,
      project_id: projectId,
      type: op.type,
      text: op.text.trim(),
      author_agent: authorAgent,
      author_name: authorName,
      round: roundNumber,
      severity,
      status: defaultStatus,
      created_at: now,
      updated_round: roundNumber,
      ...(op.type === 'objection'
        ? {
            target_id: op.target ?? null,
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
    if (op.type === 'objection' && severity) {
      countedRaisesThisRound.add(`${newId}::${authorAgent}`);
      newObjections.push({ id: newId, severity });
    }
  }

  return {
    nextLedger: working,
    appliedCreates,
    appliedUpdates,
    mergedObjections,
    newObjections,
    rejectedOps,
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
      (item.type === 'objection' || item.type === 'open_issue' || item.type === 'proposal') &&
      item.status === 'open';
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
      author: op.author.trim() || 'orchestrator',
      normText: normalizeObjectionText(op.text),
      target: op.target?.trim() || null,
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

  for (const turn of roundAgentOutputs) {
    if (turn.status !== 'valid' || !turn.output) continue;
    const agentId = turn.agent_id;
    const agentName = agentsById.get(agentId)?.name ?? turn.agent_name ?? agentId;

    for (const obj of turn.output.objections) {
      const trimmedText = obj.text?.trim();
      if (!trimmedText) continue;
      const normText = normalizeObjectionText(trimmedText);
      const rawTarget = obj.target?.trim() || '';
      const targetId =
        rawTarget && rawTarget.toLowerCase() !== 'none' && rawTarget.toLowerCase() !== 'null'
          ? rawTarget
          : null;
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
          if (repeatItem && !repeatItem.target_id && targetId) {
            working[repeatIdx] = {
              ...repeatItem,
              target_id: targetId,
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
      //    same agent + same normalized text regardless of target (prevents duplicates
      //    when the Orchestrator created the item with no target). Backfill target_id
      //    if the existing item has none and the new objection specifies one.
      const existingExactIdx = working.findIndex(
        (item) =>
          item.type === 'objection' &&
          item.author_agent === agentId &&
          normalizeObjectionText(item.text) === normText
      );
      if (existingExactIdx !== -1) {
        const existingItem = working[existingExactIdx];
        if (!existingItem.target_id && targetId) {
          working[existingExactIdx] = {
            ...existingItem,
            target_id: targetId,
          };
        }
        const matchOp = availableOps.find(
          (e) => !e.consumed && e.author === agentId && e.normText === normText
        );
        if (matchOp) matchOp.consumed = true;
        continue;
      }

      // 3. Structured match against an unconsumed create/merge op by the same author:
      //    (a) repeats === matches, (b) same normalized text (regardless of target),
      //    or (c) an explicit merged repeat targeting the same item when the agent omitted repeats.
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

      // 4. Missed by orchestrator: create deterministically from agent output.
      const newId = nextLedgerId(working, 'objection');
      const severity: LedgerSeverity = obj.severity ?? 'medium';
      const record: LedgerItemRecord = {
        id: newId,
        project_id: projectId,
        type: 'objection',
        text: trimmedText,
        author_agent: agentId,
        author_name: agentName,
        round: roundNumber,
        severity,
        status: 'open',
        created_at: now,
        updated_round: roundNumber,
        target_id: targetId,
        evidence: obj.evidence?.trim() || null,
        fix: obj.fix?.trim() || null,
        raise_count: 1,
        raises_by_agent: { [agentId]: 1 },
        position_changed_by_agent: { [agentId]: false },
        last_raised_round: roundNumber,
        position_changed_since_last_raise: false,
        history: [
          {
            round: roundNumber,
            action: 'created',
            status: 'open',
            note: `Added automatically from ${agentName}'s output (missed by round ${roundNumber} ledger update).`,
            at: now,
          },
        ],
      };

      working.push(record);
      createdIdSet.add(newId);
      addedIds.push(newId);
      addedObjections.push({ id: newId, severity });
    }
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

export interface AutoAcceptProposalsResult {
  nextLedger: LedgerItemRecord[];
  acceptedProposalIds: string[];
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
  const latestStance = new Map<string, 'agree' | 'object' | 'position_change'>();

  const recordTurn = (turn: RoundAgentOutputRecord) => {
    if (turn.status !== 'valid' || !turn.output) return;
    const agentId = turn.agent_id;
    validAgentIds.add(agentId);

    for (const a of turn.output.agreements) {
      const ref = a.ref?.trim();
      if (ref) latestStance.set(`${agentId}::${ref}`, 'agree');
    }
    for (const p of turn.output.position_changes) {
      const ref = p.ref?.trim();
      if (ref) latestStance.set(`${agentId}::${ref}`, 'position_change');
    }
    for (const o of turn.output.objections) {
      const target = o.target?.trim();
      if (target) latestStance.set(`${agentId}::${target}`, 'object');
      const repeats = o.repeats?.trim();
      if (repeats && objectionTargetById.has(repeats)) {
        latestStance.set(`${agentId}::${objectionTargetById.get(repeats)!}`, 'object');
      }
    }
  };

  const orderedPrev = [...previousRounds]
    .filter((r) => r.number < roundNumber)
    .sort((a, b) => a.number - b.number);
  for (const round of orderedPrev) {
    for (const turn of round.agent_outputs) {
      recordTurn(turn);
    }
    for (const turn of round.cross_review_outputs ?? []) {
      recordTurn(turn);
    }
  }
  for (const turn of currentRoundOutputs) {
    recordTurn(turn);
  }

  if (validAgentIds.size < 2) {
    return { nextLedger: ledger, acceptedProposalIds: [] };
  }

  const acceptedProposalIds: string[] = [];
  const nextLedger = ledger.map((item) => {
    if (item.type !== 'proposal' || item.status !== 'open') return item;
    if (openObjectionTargets.has(item.id)) return item;

    let allAgreed = true;
    for (const agentId of validAgentIds) {
      const stance = latestStance.get(`${agentId}::${item.id}`);
      // Any agent's latest explicit objection stance blocks acceptance even if no ledger objection item exists yet.
      if (stance === 'object') {
        allAgreed = false;
        break;
      }
      if (agentId === item.author_agent) continue;
      if (stance !== 'agree') {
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

  return { nextLedger, acceptedProposalIds };
}

/**
 * Formats the ledger for shared-memory turn prompts:
 * - Open items (and active decisions) in full detail
 * - Resolved / superseded / withdrawn / accepted / rejected items as compact 1-line entries
 */
export function formatLedgerForContext(
  ledger: LedgerItemRecord[],
  options: { includeResolved?: boolean } = {}
): string {
  const includeResolved = options.includeResolved ?? true;
  if (ledger.length === 0) return 'Ledger is currently empty.';

  const openItems = ledger.filter(
    (i) => i.status === 'open' || i.status === 'active'
  );
  const closedItems = ledger.filter(
    (i) => i.status !== 'open' && i.status !== 'active'
  );

  const lines: string[] = [];
  if (openItems.length > 0) {
    lines.push('Open & Active Items (full detail):');
    for (const item of openItems) {
      const sev = item.severity ? ` [${item.severity.toUpperCase()}]` : '';
      const raises =
        item.type === 'objection' && (item.raise_count ?? 1) > 1
          ? ` (raised ${item.raise_count}x, last R${item.last_raised_round ?? item.round}, position_changed=${item.position_changed_since_last_raise ? 'true' : 'false'})`
          : '';
      const target = item.target_id ? ` -> target ${item.target_id}` : '';
      lines.push(`- ${item.id} (${item.type}, ${item.status})${sev}${target}${raises} by ${item.author_name}: ${item.text}`);
      if (item.type === 'objection') {
        if (item.evidence) lines.push(`  Evidence: ${item.evidence}`);
        if (item.fix) lines.push(`  Proposed Fix: ${item.fix}`);
      }
    }
  } else {
    lines.push('Open & Active Items: None.');
  }

  if (includeResolved && closedItems.length > 0) {
    lines.push('', 'Resolved / Closed / Superseded Items (one-line summary):');
    for (const item of closedItems) {
      const short = item.text.length > 100 ? `${item.text.slice(0, 97)}...` : item.text;
      lines.push(`- ${item.id} (${item.type}, ${item.status}, R${item.updated_round}): ${short}`);
    }
  }

  return lines.join('\n');
}
