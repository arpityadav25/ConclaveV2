import { collabRunSettingKey, db } from '../db';
import type {
  CollabRunDisplayStatus,
  CollabRunRecord,
  FinalOutputMode,
  FinalOutputPartKey,
  FinalOutputPartStatus,
  FinalOutputRecord,
  FinalOutputStatus,
  LedgerItemRecord,
  RoundDisplayStatus,
  RoundRecord,
  RoundStatus,
  RunEndReason,
  RunStatus,
} from '../db/types';
import { assessCapReachedStatus } from './exit';
import { RUN_STATUS_BLOCK_HEADER, sanitizeModelOutput } from './untrusted';

/**
 * Single shared source of truth for run, round, and Final Output status values
 * across the collaboration engine, the UI, and the Orchestrator Chat context builder.
 */
export const ENGINE_RUN_STATUS = {
  IDLE: 'idle',
  RUNNING: 'running',
  PAUSED: 'paused',
  ENDED: 'ended',
} as const satisfies Record<string, RunStatus>;

export const COLLAB_DISPLAY_STATUS = {
  IDLE: 'idle',
  RUNNING: 'running',
  PAUSED: 'paused',
  STOPPED: 'stopped',
  FINISHED: 'finished',
  FAILED: 'failed',
  INTERRUPTED: 'interrupted',
} as const satisfies Record<string, CollabRunDisplayStatus>;

export const ENGINE_ROUND_STATUS = {
  IN_PROGRESS: 'in_progress',
  COMPLETE: 'complete',
} as const satisfies Record<string, RoundStatus>;

export const ROUND_DISPLAY_STATUS = {
  PENDING: 'pending',
  RUNNING: 'running',
  COMPLETE: 'complete',
  FAILED: 'failed',
} as const satisfies Record<string, RoundDisplayStatus>;

export const FINAL_OUTPUT_STATUS = {
  GENERATING: 'generating',
  COMPLETE: 'complete',
  PARTIAL: 'partial',
  FAILED: 'failed',
} as const satisfies Record<string, FinalOutputStatus>;

export const FINAL_OUTPUT_PART_STATUS = {
  PENDING: 'pending',
  COMPLETE: 'complete',
  PARTIAL: 'partial',
  FAILED: 'failed',
} as const satisfies Record<string, FinalOutputPartStatus>;

export const RUN_END_REASON_LABELS: Record<RunEndReason, string> = {
  early_exit: 'Early wrap-up (consensus reached)',
  deadlock: 'Deadlock reached',
  cap_reached: 'Round limit reached',
  budget_reached: 'Token budget reached',
  stopped_by_user: 'Stopped by user',
};

export const RUN_DISPLAY_STATUS_META: Record<
  CollabRunDisplayStatus,
  { uiLabel: string; chatLabel: string; tone: string }
> = {
  idle: { uiLabel: 'Ready', chatLabel: 'not started', tone: 'ui-text-muted' },
  running: { uiLabel: 'Running', chatLabel: 'in progress', tone: 'ui-text-accent' },
  paused: { uiLabel: 'Paused', chatLabel: 'paused', tone: 'text-[var(--warn-text)]' },
  interrupted: {
    uiLabel: 'Interrupted',
    chatLabel: 'paused (interrupted)',
    tone: 'text-[var(--warn-text)]',
  },
  failed: { uiLabel: 'Failed', chatLabel: 'failed', tone: 'text-[var(--danger-text)]' },
  stopped: {
    uiLabel: 'Stopped',
    chatLabel: 'finished (stopped by user)',
    tone: 'text-[var(--warn-text)]',
  },
  finished: { uiLabel: 'Finished', chatLabel: 'finished', tone: 'text-[var(--ok-text)]' },
};

export const FINAL_OUTPUT_STATUS_LABELS: Record<FinalOutputStatus, string> = {
  generating: 'in progress',
  complete: 'complete',
  partial: 'partial',
  failed: 'failed',
};

const VALID_ENGINE_RUN_STATUSES = new Set<string>(Object.values(ENGINE_RUN_STATUS));

export function isValidEngineRunStatus(value: unknown): value is RunStatus {
  return typeof value === 'string' && VALID_ENGINE_RUN_STATUSES.has(value);
}

export function deriveRunDisplayStatus(
  runState: CollabRunRecord | null,
  snapshot: { active: boolean; starting: boolean } = { active: false, starting: false }
): CollabRunDisplayStatus {
  if (snapshot.active || snapshot.starting) return COLLAB_DISPLAY_STATUS.RUNNING;
  if (!runState || runState.status === ENGINE_RUN_STATUS.IDLE) {
    return COLLAB_DISPLAY_STATUS.IDLE;
  }
  if (runState.status === ENGINE_RUN_STATUS.RUNNING) {
    return runState.interrupted
      ? COLLAB_DISPLAY_STATUS.INTERRUPTED
      : COLLAB_DISPLAY_STATUS.RUNNING;
  }
  if (runState.status === ENGINE_RUN_STATUS.PAUSED) {
    if (runState.interrupted || runState.paused_error?.error_type === 'interrupted') {
      return COLLAB_DISPLAY_STATUS.INTERRUPTED;
    }
    if (runState.paused_error && runState.paused_error.error_type !== 'paused_by_user') {
      return COLLAB_DISPLAY_STATUS.FAILED;
    }
    return COLLAB_DISPLAY_STATUS.PAUSED;
  }
  if (runState.status === ENGINE_RUN_STATUS.ENDED) {
    return runState.end_reason === 'stopped_by_user'
      ? COLLAB_DISPLAY_STATUS.STOPPED
      : COLLAB_DISPLAY_STATUS.FINISHED;
  }
  return COLLAB_DISPLAY_STATUS.IDLE;
}

export function deriveRoundDisplayStatus(
  round: Pick<RoundRecord, 'status'>,
  displayStatus: CollabRunDisplayStatus
): RoundDisplayStatus {
  if (round.status === ENGINE_ROUND_STATUS.COMPLETE) {
    return ROUND_DISPLAY_STATUS.COMPLETE;
  }
  if (displayStatus === COLLAB_DISPLAY_STATUS.RUNNING) {
    return ROUND_DISPLAY_STATUS.RUNNING;
  }
  if (
    displayStatus === COLLAB_DISPLAY_STATUS.FAILED ||
    displayStatus === COLLAB_DISPLAY_STATUS.STOPPED ||
    displayStatus === COLLAB_DISPLAY_STATUS.INTERRUPTED
  ) {
    return ROUND_DISPLAY_STATUS.FAILED;
  }
  return ROUND_DISPLAY_STATUS.PENDING;
}

const PART_KEYS_ORDER: readonly FinalOutputPartKey[] = [
  'architecture',
  'unresolved_tradeoffs',
  'development_prompt',
];

const PART_LABELS_BY_MODE: Record<FinalOutputMode, Record<FinalOutputPartKey, string>> = {
  software_build: {
    architecture: 'Architecture / Plan',
    unresolved_tradeoffs: 'Unresolved Trade-offs',
    development_prompt: 'Consolidated Prompt',
  },
  document: {
    architecture: 'Final deliverable',
    unresolved_tradeoffs: 'Assumptions and open issues',
    development_prompt: 'Notes for the creator',
  },
};

export interface FinalOutputStatusSummary {
  state: 'not_generated' | FinalOutputStatus;
  label: string;
  version: number | null;
  partSummary: string | null;
  errorNote: string | null;
}

export function getFinalOutputStatusSummary(
  latestFinalOutput: FinalOutputRecord | null,
  finalOutputActive = false
): FinalOutputStatusSummary {
  if (!latestFinalOutput) {
    if (finalOutputActive) {
      return {
        state: FINAL_OUTPUT_STATUS.GENERATING,
        label: FINAL_OUTPUT_STATUS_LABELS[FINAL_OUTPUT_STATUS.GENERATING],
        version: null,
        partSummary: null,
        errorNote: null,
      };
    }
    return {
      state: 'not_generated',
      label: 'not generated yet',
      version: null,
      partSummary: null,
      errorNote: null,
    };
  }

  const effectiveStatus: FinalOutputStatus =
    finalOutputActive && latestFinalOutput.status === FINAL_OUTPUT_STATUS.GENERATING
      ? FINAL_OUTPUT_STATUS.GENERATING
      : latestFinalOutput.status;
  const mode: FinalOutputMode =
    latestFinalOutput.mode === 'document' || latestFinalOutput.source?.mode === 'document'
      ? 'document'
      : 'software_build';
  const labels = PART_LABELS_BY_MODE[mode];

  const partSummary = PART_KEYS_ORDER.map(
    (key) => `${labels[key]}=${latestFinalOutput.part_status[key]}`
  ).join(', ');

  const errorParts: string[] = [];
  const partErrors = latestFinalOutput.source?.part_errors;
  if (partErrors) {
    for (const key of PART_KEYS_ORDER) {
      const msg = partErrors[key]?.trim();
      if (msg) {
        errorParts.push(`${labels[key]}: ${msg}`);
      }
    }
  }

  return {
    state: effectiveStatus,
    label: FINAL_OUTPUT_STATUS_LABELS[effectiveStatus] ?? effectiveStatus,
    version: latestFinalOutput.version,
    partSummary,
    errorNote: errorParts.length > 0 ? errorParts.join(' | ') : null,
  };
}

export type RunStatusContextSnapshot =
  | {
      kind: 'ok';
      displayStatus: CollabRunDisplayStatus;
      runState: CollabRunRecord;
      rounds: RoundRecord[];
      ledgerItems: LedgerItemRecord[];
      latestFinalOutput: FinalOutputRecord | null;
    }
  | {
      kind: 'unreadable';
      reason: string;
    };

export const UNREADABLE_RUN_STATUS_MESSAGE = "I couldn't read the run status";

function buildDefaultIdleRunRecord(projectId: string): CollabRunRecord {
  return {
    project_id: projectId,
    status: ENGINE_RUN_STATUS.IDLE,
    max_rounds: 10,
    current_round: 0,
    current_agent_id: null,
    current_agent_name: null,
    end_reason: null,
    end_explanation: null,
    deadlocked_objection_ids: [],
    skipped_agents: [],
    tokens_in: 0,
    tokens_out: 0,
    test_mode: false,
    test_scenario: null,
    approved_requirements_id: null,
    approved_requirements_version: null,
    paused_error: null,
    pause_requested: false,
    started_at: null,
    ended_at: null,
    updated_at: 0,
  };
}

/**
 * Reads the current persisted collaboration run state, rounds, ledger, and latest
 * Final Output directly from Dexie. Never falls back to "not started" on corrupt
 * JSON, unknown/mismatched status strings, or database read errors.
 */
export async function readPersistedRunStatus(
  projectId: string
): Promise<RunStatusContextSnapshot> {
  try {
    const [setting, roundRows, ledgerItems, finalOutputRows] = await Promise.all([
      db.settings.get(collabRunSettingKey(projectId)),
      db.rounds.where('project_id').equals(projectId).toArray(),
      db.ledger_items.where('project_id').equals(projectId).toArray(),
      db.final_outputs.where('project_id').equals(projectId).toArray(),
    ]);

    const rounds = [...roundRows].sort((a, b) => a.number - b.number);
    const finalOutputs = [...finalOutputRows].sort(
      (a, b) => b.version - a.version || b.created_at - a.created_at
    );

    let runState: CollabRunRecord;
    if (setting && setting.value !== undefined && setting.value !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(setting.value);
      } catch {
        return { kind: 'unreadable', reason: UNREADABLE_RUN_STATUS_MESSAGE };
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { kind: 'unreadable', reason: UNREADABLE_RUN_STATUS_MESSAGE };
      }
      const record = parsed as Partial<CollabRunRecord>;
      if (!isValidEngineRunStatus(record.status)) {
        return { kind: 'unreadable', reason: UNREADABLE_RUN_STATUS_MESSAGE };
      }
      runState = {
        ...buildDefaultIdleRunRecord(projectId),
        ...record,
        project_id: projectId,
      };
    } else {
      // If rounds or final outputs exist without a persisted run-state record,
      // never falsely report "not started".
      if (rounds.length > 0 || finalOutputs.length > 0) {
        return { kind: 'unreadable', reason: UNREADABLE_RUN_STATUS_MESSAGE };
      }
      runState = buildDefaultIdleRunRecord(projectId);
    }

    const displayStatus = deriveRunDisplayStatus(runState);
    return {
      kind: 'ok',
      displayStatus,
      runState,
      rounds,
      ledgerItems,
      latestFinalOutput: finalOutputs[0] ?? null,
    };
  } catch {
    return { kind: 'unreadable', reason: UNREADABLE_RUN_STATUS_MESSAGE };
  }
}

export const DEFAULT_RUN_STATUS_MAX_CHARS = 2_400;
const RUN_STATUS_TRUNCATION_NOTE =
  '[Run status truncated to fit context budget; older or longer details omitted.]';

function truncateText(text: string, maxLen: number): { text: string; truncated: boolean } {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return { text: collapsed, truncated: false };
  const safeMax = Math.max(12, maxLen);
  return {
    text: `${collapsed.slice(0, safeMax - 3).trimEnd()}...`,
    truncated: true,
  };
}

function formatTimestamp(ts: number | null | undefined): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) {
    return 'Not yet completed';
  }
  return new Date(ts).toISOString();
}

function formatRoundOutcomeLine(
  round: RoundRecord,
  displayStatus: CollabRunDisplayStatus,
  ledgerItems: LedgerItemRecord[]
): { line: string; truncated: boolean } {
  const roundStatus = deriveRoundDisplayStatus(round, displayStatus);
  let truncated = false;

  if (roundStatus !== ROUND_DISPLAY_STATUS.COMPLETE) {
    return {
      line: `- Round ${round.number}: ${roundStatus} (step: ${round.step})`,
      truncated: false,
    };
  }

  const verdictReason = round.end_reason ?? round.outcome;
  const verdict = verdictReason
    ? RUN_END_REASON_LABELS[verdictReason] ?? verdictReason
    : 'continue';
  const completedStr = round.completed_at
    ? ` | completed: ${new Date(round.completed_at).toISOString()}`
    : '';

  const summaryRaw = sanitizeModelOutput(round.summary ?? '') || 'Round completed.';
  const summaryRes = truncateText(summaryRaw, 180);
  if (summaryRes.truncated) truncated = true;

  const agreementsCount = (round.agent_outputs ?? []).reduce(
    (sum, out) => sum + (out.output?.agreements?.length ?? 0),
    0
  );

  const roundItems = ledgerItems.filter((item) => item.round === round.number);
  const findings = roundItems.filter(
    (item) => item.type === 'decision' || item.type === 'proposal'
  );
  const issues = roundItems.filter(
    (item) =>
      (item.type === 'open_issue' || item.type === 'objection') &&
      (item.status === 'open' || item.unresolved)
  );

  const findingSnippets = findings.slice(0, 2).map((item) => {
    const t = truncateText(sanitizeModelOutput(item.text) || item.text, 60);
    if (t.truncated) truncated = true;
    return `${item.id}: ${t.text}`;
  });
  const issueSnippets = issues.slice(0, 2).map((item) => {
    const t = truncateText(sanitizeModelOutput(item.text) || item.text, 60);
    if (t.truncated) truncated = true;
    return `${item.id}${item.severity ? ` [${item.severity}]` : ''}: ${t.text}`;
  });

  const outcomeParts = [`${agreementsCount} agreement(s)`];
  if (findingSnippets.length > 0) {
    const extra = findings.length > 2 ? ` (+${findings.length - 2} more)` : '';
    outcomeParts.push(`findings: ${findingSnippets.join('; ')}${extra}`);
  }
  if (issueSnippets.length > 0) {
    const extra = issues.length > 2 ? ` (+${issues.length - 2} more)` : '';
    outcomeParts.push(`open issues: ${issueSnippets.join('; ')}${extra}`);
  } else {
    outcomeParts.push('open issues: 0');
  }

  const blockedNote = round.exit_blocked_reason
    ? ` | held open: ${round.exit_blocked_reason}`
    : '';

  return {
    line: `- Round ${round.number}: ${roundStatus} | verdict: ${verdict}${blockedNote}${completedStr} | summary: ${summaryRes.text} | outcomes: ${outcomeParts.join('; ')}`,
    truncated,
  };
}

/**
 * Formats a compact "Run status" block for Orchestrator Chat context.
 * Never includes full reviewer transcripts and enforces `maxChars` safely.
 */
export function formatRunStatusBlock(
  snapshot: RunStatusContextSnapshot,
  maxChars = DEFAULT_RUN_STATUS_MAX_CHARS
): { text: string; truncated: boolean } {
  const safeMax = Math.max(240, Math.floor(maxChars));

  if (snapshot.kind === 'unreadable') {
    const raw = [
      'Run status: unreadable',
      `${snapshot.reason}. Do not guess or claim that reviews have not started.`,
    ].join('\n');
    if (raw.length <= safeMax) {
      return { text: raw, truncated: false };
    }
    return {
      text: `${raw.slice(0, safeMax - 3).trimEnd()}...`,
      truncated: true,
    };
  }

  const { displayStatus, runState, rounds, ledgerItems, latestFinalOutput } = snapshot;
  const statusMeta = RUN_DISPLAY_STATUS_META[displayStatus];
  const completedCount = rounds.filter(
    (r) => r.status === ENGINE_ROUND_STATUS.COMPLETE
  ).length;

  let truncated = false;

  const headerLines: string[] = [RUN_STATUS_BLOCK_HEADER];

  if (displayStatus === COLLAB_DISPLAY_STATUS.RUNNING) {
    const stepDetail = runState.current_agent_name
      ? ` (active: ${runState.current_agent_name})`
      : '';
    headerLines.push(`Overall state: ${statusMeta.chatLabel}${stepDetail}`);
  } else if (
    displayStatus === COLLAB_DISPLAY_STATUS.FINISHED ||
    displayStatus === COLLAB_DISPLAY_STATUS.STOPPED
  ) {
    const verdict = runState.end_reason
      ? RUN_END_REASON_LABELS[runState.end_reason] ?? runState.end_reason
      : 'finished';
    headerLines.push(`Overall state: ${statusMeta.chatLabel} (verdict: ${verdict})`);
    if (runState.end_explanation?.trim()) {
      const exp = truncateText(runState.end_explanation, 160);
      if (exp.truncated) truncated = true;
      headerLines.push(`Verdict note: ${exp.text}`);
    }
    if (runState.deadlocked_objection_ids.length > 0) {
      headerLines.push(
        `Deadlocked concerns: ${runState.deadlocked_objection_ids.join(', ')}`
      );
    }
    if (runState.end_reason === 'cap_reached') {
      const cap = assessCapReachedStatus({ runState, ledger: ledgerItems, rounds });
      if (cap.severity === 'needs_more_rounds' && cap.details.length > 0) {
        const extendSuffix = cap.canExtend
          ? ` Can continue with +${cap.recommendedExtraRounds} rounds.`
          : '';
        headerLines.push(`Capacity note: ${cap.details.join('; ')}.${extendSuffix}`);
      }
    }
  } else if (
    displayStatus === COLLAB_DISPLAY_STATUS.FAILED ||
    displayStatus === COLLAB_DISPLAY_STATUS.INTERRUPTED
  ) {
    headerLines.push(`Overall state: ${statusMeta.chatLabel}`);
    if (runState.paused_error) {
      const msg = truncateText(runState.paused_error.message || 'Unknown error', 160);
      if (msg.truncated) truncated = true;
      headerLines.push(
        `Error detail: ${runState.paused_error.agent_name} (${runState.paused_error.model_name}): ${msg.text}`
      );
    }
  } else {
    headerLines.push(`Overall state: ${statusMeta.chatLabel}`);
  }

  headerLines.push(
    `Rounds: current round ${runState.current_round} of ${runState.max_rounds} total max (${completedCount} completed)`
  );

  if (runState.ended_at) {
    headerLines.push(
      `Review completed at: ${formatTimestamp(runState.ended_at)}`
    );
  } else if (runState.started_at) {
    headerLines.push(
      `Review started at: ${formatTimestamp(runState.started_at)} | Review completed at: Not yet completed`
    );
  } else {
    headerLines.push('Review completed at: Not yet completed');
  }

  const finalSummary = getFinalOutputStatusSummary(latestFinalOutput);
  if (finalSummary.state === 'not_generated') {
    headerLines.push(`Final Output / Final plan: ${finalSummary.label}`);
  } else {
    const partsText = finalSummary.partSummary ? `; parts: ${finalSummary.partSummary}` : '';
    let errorPart = '';
    if (finalSummary.errorNote) {
      const errTrunc = truncateText(finalSummary.errorNote, 160);
      if (errTrunc.truncated) truncated = true;
      errorPart = `; error: ${errTrunc.text}`;
    }
    const verPart = finalSummary.version !== null ? `v${finalSummary.version}` : 'in progress';
    headerLines.push(
      `Final Output / Final plan: ${finalSummary.label} (${verPart}${partsText}${errorPart})`
    );
  }

  if (ledgerItems.length > 0) {
    const decisions = ledgerItems.filter(
      (i) => i.type === 'decision' && i.status === 'active'
    ).length;
    const acceptedProposals = ledgerItems.filter(
      (i) => i.type === 'proposal' && i.status === 'accepted'
    ).length;
    const openOrUnresolved = ledgerItems.filter(
      (i) =>
        (i.type === 'open_issue' || i.type === 'objection') &&
        (i.status === 'open' || i.unresolved)
    );
    headerLines.push(
      `Ledger summary: ${decisions} active decision(s), ${acceptedProposals} accepted proposal(s), ${openOrUnresolved.length} open issue(s)/objection(s)`
    );
    if (openOrUnresolved.length > 0) {
      const openSnips = openOrUnresolved.slice(0, 3).map((item) => {
        const s = truncateText(sanitizeModelOutput(item.text) || item.text, 70);
        if (s.truncated) truncated = true;
        return `${item.id}${item.severity ? ` [${item.severity}]` : ''}: ${s.text}`;
      });
      const more = openOrUnresolved.length > 3 ? ` (+${openOrUnresolved.length - 3} more)` : '';
      headerLines.push(`Open issues: ${openSnips.join('; ')}${more}`);
    }
  }

  const roundLines: string[] = [];
  for (const r of rounds) {
    const formatted = formatRoundOutcomeLine(r, displayStatus, ledgerItems);
    if (formatted.truncated) truncated = true;
    roundLines.push(formatted.line);
  }

  if (
    displayStatus === COLLAB_DISPLAY_STATUS.IDLE &&
    rounds.length === 0 &&
    runState.max_rounds > 0
  ) {
    roundLines.push(
      `- Rounds 1..${runState.max_rounds}: ${ROUND_DISPLAY_STATUS.PENDING} (not started)`
    );
  } else if (
    (displayStatus === COLLAB_DISPLAY_STATUS.RUNNING ||
      displayStatus === COLLAB_DISPLAY_STATUS.PAUSED ||
      displayStatus === COLLAB_DISPLAY_STATUS.FAILED ||
      displayStatus === COLLAB_DISPLAY_STATUS.INTERRUPTED) &&
    rounds.length < runState.max_rounds
  ) {
    const nextPending = rounds.length + 1;
    const range =
      nextPending === runState.max_rounds
        ? `Round ${nextPending}`
        : `Rounds ${nextPending}..${runState.max_rounds}`;
    roundLines.push(`- ${range}: ${ROUND_DISPLAY_STATUS.PENDING}`);
  }

  const headerText = headerLines.join('\n');
  const noteReserve = RUN_STATUS_TRUNCATION_NOTE.length + 2;

  if (roundLines.length === 0) {
    if (headerText.length <= safeMax && !truncated) {
      return { text: headerText, truncated: false };
    }
    if (headerText.length + (truncated ? noteReserve : 0) <= safeMax) {
      return {
        text: truncated ? `${headerText}\n${RUN_STATUS_TRUNCATION_NOTE}` : headerText,
        truncated,
      };
    }
    const sliced = headerText.slice(0, Math.max(40, safeMax - noteReserve)).trimEnd();
    return {
      text: `${sliced}\n${RUN_STATUS_TRUNCATION_NOTE}`,
      truncated: true,
    };
  }

  const fullText = `${headerText}\nPer-round status:\n${roundLines.join('\n')}`;
  if (fullText.length <= safeMax && !truncated) {
    return { text: fullText, truncated: false };
  }
  if (fullText.length + noteReserve <= safeMax && truncated) {
    return {
      text: `${fullText}\n${RUN_STATUS_TRUNCATION_NOTE}`,
      truncated: true,
    };
  }

  // Keep header + as many newest round lines as fit within safeMax - noteReserve.
  const maxBodyChars = Math.max(60, safeMax - noteReserve);
  const basePrefix = `${headerText}\nPer-round status:`;
  if (basePrefix.length >= maxBodyChars) {
    const sliced = headerText.slice(0, maxBodyChars).trimEnd();
    return {
      text: `${sliced}\n${RUN_STATUS_TRUNCATION_NOTE}`,
      truncated: true,
    };
  }

  const keptReversed: string[] = [];
  let usedChars = basePrefix.length;
  let omittedAny = false;
  for (let i = roundLines.length - 1; i >= 0; i -= 1) {
    const line = roundLines[i];
    const addition = 1 + line.length;
    if (usedChars + addition <= maxBodyChars) {
      keptReversed.push(line);
      usedChars += addition;
    } else {
      omittedAny = true;
    }
  }

  const kept = keptReversed.reverse();
  const body =
    kept.length > 0
      ? `${basePrefix}\n${kept.join('\n')}`
      : headerText.slice(0, maxBodyChars).trimEnd();

  return {
    text: `${body}\n${RUN_STATUS_TRUNCATION_NOTE}`,
    truncated: truncated || omittedAny || body.length < fullText.length,
  };
}
