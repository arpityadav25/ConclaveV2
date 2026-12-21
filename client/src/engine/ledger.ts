import type {
  AgentRecord,
  LedgerItemRecord,
  LedgerItemStatus,
  LedgerItemType,
  LedgerSeverity,
  RoundAgentOutputRecord,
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

  // Build quick lookup of position_changes reported by agents this round
  const positionChangedRefs = new Set<string>();
  const positionChangedByAgent = new Set<string>();
  for (const turn of roundAgentOutputs) {
    if (turn.status !== 'valid' || !turn.output) continue;
    for (const pc of turn.output.position_changes) {
      if (pc.change === 'revised' || pc.change === 'withdrawn') {
        positionChangedRefs.add(pc.ref);
        positionChangedByAgent.add(`${turn.agent_id}:${pc.ref}`);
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
