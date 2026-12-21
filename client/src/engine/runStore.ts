import type {
  CollabRunRecord,
  CollabTickerItem,
  CollabTickerState,
  FinalOutputRecord,
  MessageRecord,
} from '../db/types.ts';
import { deriveRunDisplayStatus } from './runStatus.ts';
export { deriveRunDisplayStatus };

export type CollabChangedStore =
  | 'run_state'
  | 'rounds'
  | 'ledger'
  | 'messages'
  | 'swaps'
  | 'final_outputs'
  | 'workspace';

export interface CollabCompletionBanner {
  id: string;
  text: string;
  tone: 'ok' | 'warn';
}

export interface ProjectRunSnapshot {
  projectId: string;
  active: boolean;
  starting: boolean;
  finalOutputActive: boolean;
  liveStatus: string;
  statusState: CollabTickerState;
  lastActivityAt: number;
  startedAt: number | null;
  ticker: CollabTickerItem[];
  completionBanner: CollabCompletionBanner | null;
  version: number;
}

export type ProjectRunListener = (
  snapshot: ProjectRunSnapshot,
  changedStores: CollabChangedStore[]
) => void;

export const MAX_TICKER_ITEMS = 200;
export const STILL_WORKING_THRESHOLD_MS = 15_000;

const snapshots = new Map<string, ProjectRunSnapshot>();
const listeners = new Map<string, Set<ProjectRunListener>>();

function makeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `t-${crypto.randomUUID()}`;
  }
  return `t-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createEmptySnapshot(projectId: string): ProjectRunSnapshot {
  return {
    projectId,
    active: false,
    starting: false,
    finalOutputActive: false,
    liveStatus: '',
    statusState: 'in_progress',
    lastActivityAt: 0,
    startedAt: null,
    ticker: [],
    completionBanner: null,
    version: 0,
  };
}

/**
 * Keeps ticker labels short and scannable (~6 words max, no raw output).
 */
export function clampTickerLabel(label: string, maxChars = 64): string {
  const collapsed = label.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

export function getProjectRunSnapshot(projectId: string): ProjectRunSnapshot {
  return snapshots.get(projectId) ?? createEmptySnapshot(projectId);
}

export function getProjectTicker(projectId: string): CollabTickerItem[] {
  return getProjectRunSnapshot(projectId).ticker;
}

function notifyListeners(
  projectId: string,
  snapshot: ProjectRunSnapshot,
  changedStores: CollabChangedStore[]
): void {
  const set = listeners.get(projectId);
  if (!set || set.size === 0) return;
  for (const listener of Array.from(set)) {
    try {
      listener(snapshot, changedStores);
    } catch (err) {
      // Never allow a UI subscriber error to crash the collaboration engine
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[runStore] subscriber error:', err);
      }
    }
  }
}

export function subscribeToProjectRun(
  projectId: string,
  listener: ProjectRunListener
): () => void {
  let set = listeners.get(projectId);
  if (!set) {
    set = new Set();
    listeners.set(projectId, set);
  }
  set.add(listener);
  return () => {
    const current = listeners.get(projectId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listeners.delete(projectId);
    }
  };
}

export function updateProjectRunSnapshot(
  projectId: string,
  patch: Partial<Omit<ProjectRunSnapshot, 'projectId' | 'version'>>,
  changedStores: CollabChangedStore[] = []
): ProjectRunSnapshot {
  const prev = getProjectRunSnapshot(projectId);
  const next: ProjectRunSnapshot = {
    ...prev,
    ...patch,
    projectId,
    version: prev.version + 1,
  };
  snapshots.set(projectId, next);
  notifyListeners(projectId, next, changedStores);
  return next;
}

export function notifyProjectStoresChanged(
  projectId: string,
  changedStores: CollabChangedStore[]
): void {
  if (changedStores.length === 0) return;
  const prev = getProjectRunSnapshot(projectId);
  const next: ProjectRunSnapshot = {
    ...prev,
    version: prev.version + 1,
  };
  snapshots.set(projectId, next);
  notifyListeners(projectId, next, changedStores);
}

export interface AppendTickerOptions {
  key?: string;
  at?: number;
  setLiveStatus?: boolean;
  changedStores?: CollabChangedStore[];
}

export function appendTickerEvent(
  projectId: string,
  label: string,
  state: CollabTickerState,
  options: AppendTickerOptions = {}
): CollabTickerItem {
  const now = options.at ?? Date.now();
  const prev = getProjectRunSnapshot(projectId);
  const cleanLabel = clampTickerLabel(label);

  let nextTicker: CollabTickerItem[];
  let item: CollabTickerItem;

  if (options.key) {
    const idx = prev.ticker.findIndex((t) => t.key === options.key);
    if (idx >= 0) {
      item = { ...prev.ticker[idx], label: cleanLabel, state, at: now };
      nextTicker = [...prev.ticker];
      nextTicker[idx] = item;
    } else {
      item = { id: makeId(), label: cleanLabel, state, at: now, key: options.key };
      nextTicker = [...prev.ticker, item];
    }
  } else {
    item = { id: makeId(), label: cleanLabel, state, at: now };
    nextTicker = [...prev.ticker, item];
  }

  if (nextTicker.length > MAX_TICKER_ITEMS) {
    nextTicker = nextTicker.slice(nextTicker.length - MAX_TICKER_ITEMS);
  }

  const updateLive =
    options.setLiveStatus ?? (state === 'in_progress' || state === 'waiting');

  const next: ProjectRunSnapshot = {
    ...prev,
    ticker: nextTicker,
    lastActivityAt: now,
    liveStatus: updateLive ? cleanLabel : prev.liveStatus,
    statusState: updateLive ? state : prev.statusState,
    version: prev.version + 1,
  };
  snapshots.set(projectId, next);
  notifyListeners(projectId, next, options.changedStores ?? []);
  return item;
}

export function markTickerItemState(
  projectId: string,
  key: string,
  state: CollabTickerState,
  label?: string,
  at = Date.now()
): void {
  const prev = getProjectRunSnapshot(projectId);
  const idx = prev.ticker.findIndex((t) => t.key === key);
  if (idx < 0) {
    if (label) {
      appendTickerEvent(projectId, label, state, { key, at, setLiveStatus: false });
    }
    return;
  }
  const nextTicker = [...prev.ticker];
  nextTicker[idx] = {
    ...nextTicker[idx],
    state,
    label: label ? clampTickerLabel(label) : nextTicker[idx].label,
    at,
  };
  const next: ProjectRunSnapshot = {
    ...prev,
    ticker: nextTicker,
    lastActivityAt: at,
    version: prev.version + 1,
  };
  snapshots.set(projectId, next);
  notifyListeners(projectId, next, []);
}

export function hasOpenTickerItems(events: CollabTickerItem[] | undefined): boolean {
  if (!events || events.length === 0) return false;
  return events.some((item) => item.state === 'in_progress' || item.state === 'waiting');
}

function formatClosedTickerLabel(label: string, suffix: string): string {
  const base = label.replace(/\s*(?:\.{3}|…)\s*$/, '').trim();
  const lower = base.toLowerCase();
  if (
    lower.includes('interrupted') ||
    lower.includes('cancelled') ||
    lower.includes('failed') ||
    lower.includes('stopped')
  ) {
    return clampTickerLabel(base);
  }
  return clampTickerLabel(`${base} (${suffix})`);
}

/**
 * Pure helper: when no operation is active, converts any stale `in_progress`
 * or `waiting` ticker items to `problem` with an interrupted/cancelled label.
 */
export function sanitizeTickerItems(
  items: CollabTickerItem[],
  options: { isActive: boolean; suffix?: string; now?: number }
): { items: CollabTickerItem[]; changed: boolean } {
  if (options.isActive || items.length === 0) {
    return { items, changed: false };
  }
  const suffix = options.suffix ?? 'interrupted';
  const now = options.now ?? Date.now();
  let changed = false;
  const next = items.map((item) => {
    if (item.state !== 'in_progress' && item.state !== 'waiting') {
      return item;
    }
    changed = true;
    return {
      ...item,
      state: 'problem' as const,
      label: formatClosedTickerLabel(item.label, suffix),
      at: item.at || now,
    };
  });
  return { items: next, changed };
}

/**
 * Closes every open `in_progress` or `waiting` ticker item in the project snapshot
 * so no spinner or waiting indicator can survive past a terminal state.
 */
export function closeOpenTickerItems(
  projectId: string,
  state: Exclude<CollabTickerState, 'in_progress' | 'waiting'> = 'problem',
  suffix = 'interrupted',
  at = Date.now()
): { items: CollabTickerItem[]; changed: boolean } {
  const prev = getProjectRunSnapshot(projectId);
  let changed = false;
  const nextTicker = prev.ticker.map((item) => {
    if (item.state !== 'in_progress' && item.state !== 'waiting') {
      return item;
    }
    changed = true;
    return {
      ...item,
      state,
      label: state === 'problem' ? formatClosedTickerLabel(item.label, suffix) : item.label,
      at,
    };
  });

  if (!changed) {
    return { items: prev.ticker, changed: false };
  }

  const next: ProjectRunSnapshot = {
    ...prev,
    ticker: nextTicker,
    lastActivityAt: at,
    liveStatus: '',
    statusState: state,
    version: prev.version + 1,
  };
  snapshots.set(projectId, next);
  notifyListeners(projectId, next, []);
  return { items: nextTicker, changed: true };
}

/**
 * Collapses repeated identical `problem` items (ignoring any trailing attempt
 * marker) into a single line showing `(attempt N)` so retries do not spam the ticker.
 */
export function collapseRepeatedTickerItems(items: CollabTickerItem[]): CollabTickerItem[] {
  if (items.length <= 1) return items;

  const stripAttempt = (label: string) =>
    label.replace(/\s*\(attempt \d+\)\s*$/i, '').trim();

  const counts = new Map<string, number>();
  const lastIndex = new Map<string, number>();

  items.forEach((item, idx) => {
    if (item.state !== 'problem') return;
    const base = stripAttempt(item.label).toLowerCase();
    counts.set(base, (counts.get(base) ?? 0) + 1);
    lastIndex.set(base, idx);
  });

  const result: CollabTickerItem[] = [];
  items.forEach((item, idx) => {
    if (item.state !== 'problem') {
      result.push(item);
      return;
    }
    const base = stripAttempt(item.label).toLowerCase();
    const total = counts.get(base) ?? 1;
    if (total <= 1) {
      result.push(item);
      return;
    }
    if (lastIndex.get(base) !== idx) {
      return;
    }
    const cleanBase = stripAttempt(item.label);
    result.push({
      ...item,
      label: clampTickerLabel(`${cleanBase} (attempt ${total})`),
    });
  });

  return result;
}

export interface HydrateTickerOptions {
  /** When true, keeps open in_progress/waiting items untouched (operation is live locally or in another tab). */
  isActive?: boolean;
  /** Optional callback to persist cleaned items back to IndexedDB when stale spinners were fixed. */
  onCleaned?: (cleaned: CollabTickerItem[]) => void;
}

export function hydrateTickerFromRun(
  projectId: string,
  events: CollabTickerItem[] | undefined,
  options: HydrateTickerOptions = {}
): void {
  const prev = getProjectRunSnapshot(projectId);
  const liveActive = Boolean(
    options.isActive || prev.active || prev.starting || prev.finalOutputActive
  );
  if (prev.active || prev.starting || prev.finalOutputActive) return;

  if (!events || events.length === 0) {
    if (prev.ticker.length > 0 && !liveActive) {
      const sanitized = sanitizeTickerItems(prev.ticker, { isActive: false });
      if (sanitized.changed) {
        const next: ProjectRunSnapshot = {
          ...prev,
          ticker: sanitized.items,
          liveStatus: '',
          version: prev.version + 1,
        };
        snapshots.set(projectId, next);
        notifyListeners(projectId, next, []);
        options.onCleaned?.(sanitized.items);
      }
    }
    return;
  }

  // If already hydrated, still sanitize any stale open items when nothing is active.
  if (prev.ticker.length > 0) {
    if (!liveActive) {
      const sanitized = sanitizeTickerItems(prev.ticker, { isActive: false });
      if (sanitized.changed) {
        const next: ProjectRunSnapshot = {
          ...prev,
          ticker: sanitized.items,
          liveStatus: '',
          version: prev.version + 1,
        };
        snapshots.set(projectId, next);
        notifyListeners(projectId, next, []);
        options.onCleaned?.(sanitized.items);
      }
    }
    return;
  }

  const sliced = events.slice(-MAX_TICKER_ITEMS);
  const sanitized = sanitizeTickerItems(sliced, { isActive: liveActive });
  const next: ProjectRunSnapshot = {
    ...prev,
    ticker: sanitized.items,
    ...(sanitized.changed ? { liveStatus: '' } : {}),
    version: prev.version + 1,
  };
  snapshots.set(projectId, next);
  notifyListeners(projectId, next, []);
  if (sanitized.changed) {
    options.onCleaned?.(sanitized.items);
  }
}

export function dismissCompletionBanner(projectId: string): void {
  const prev = getProjectRunSnapshot(projectId);
  if (!prev.completionBanner) return;
  updateProjectRunSnapshot(projectId, { completionBanner: null }, []);
}

export function clearProjectRunSnapshot(projectId: string): void {
  const prev = getProjectRunSnapshot(projectId);
  const next: ProjectRunSnapshot = {
    ...createEmptySnapshot(projectId),
    version: prev.version + 1,
  };
  snapshots.set(projectId, next);
  notifyListeners(projectId, next, []);
}

export function resetAllRunSnapshotsForTests(): void {
  snapshots.clear();
  listeners.clear();
}

export function shouldShowStillWorking(
  snapshot: Pick<ProjectRunSnapshot, 'active' | 'finalOutputActive' | 'lastActivityAt'>,
  now: number,
  thresholdMs = STILL_WORKING_THRESHOLD_MS
): boolean {
  if (!snapshot.active && !snapshot.finalOutputActive) return false;
  if (snapshot.lastActivityAt <= 0) return false;
  return now - snapshot.lastActivityAt >= thresholdMs;
}

export function formatElapsedShort(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

export function decideInterruptedRunRecovery(input: {
  storedStatus: CollabRunRecord['status'];
  localLoopActive: boolean;
  localStarting: boolean;
  lockAcquired: boolean;
}): 'recover' | 'keep_other_tab' | 'noop' {
  if (input.storedStatus !== 'running') return 'noop';
  if (input.localLoopActive || input.localStarting) return 'noop';
  if (!input.lockAcquired) return 'keep_other_tab';
  return 'recover';
}

export function recoverOrphanedFinalOutputRecord(
  record: FinalOutputRecord,
  now = Date.now()
): FinalOutputRecord | null {
  if (record.status !== 'generating') return null;

  const note =
    'Generation was interrupted before this section finished. Retry this section to finish it.';
  const nextPartStatus = { ...record.part_status };
  const nextErrors = { ...(record.source.part_errors ?? {}) };
  let hasWrittenContent = false;

  for (const key of ['architecture', 'unresolved_tradeoffs', 'development_prompt'] as const) {
    if (nextPartStatus[key] === 'complete') {
      hasWrittenContent = true;
    } else if (nextPartStatus[key] === 'partial' && record[key].trim().length > 0) {
      hasWrittenContent = true;
    } else if (nextPartStatus[key] === 'pending') {
      nextPartStatus[key] = 'failed';
      if (!nextErrors[key]) {
        nextErrors[key] = note;
      }
    }
  }

  return {
    ...record,
    status: hasWrittenContent ? 'partial' : 'failed',
    part_status: nextPartStatus,
    source: {
      ...record.source,
      part_errors: nextErrors,
    },
    edited_at: record.edited_at ?? null,
    created_at: record.created_at || now,
  };
}

/**
 * Deterministic ordering for Agent Discussion messages (M-09):
 * compares monotonic insertion `seq` when both present, then `created_at`, then `id`.
 */
export function sortDiscussionMessages(messages: MessageRecord[]): MessageRecord[] {
  return [...messages].sort((a, b) => {
    if (typeof a.seq === 'number' && typeof b.seq === 'number' && a.seq !== b.seq) {
      return a.seq - b.seq;
    }
    if (a.created_at !== b.created_at) {
      return a.created_at - b.created_at;
    }
    if (typeof a.seq === 'number' && typeof b.seq !== 'number') return 1;
    if (typeof a.seq !== 'number' && typeof b.seq === 'number') return -1;
    return a.id.localeCompare(b.id);
  });
}

export interface DiscussionMessageGroup {
  key: string;
  label: string;
  items: MessageRecord[];
}

/**
 * Groups Discussion messages so end-of-run exit events ALWAYS appear in their
 * own trailing "Run ended" group instead of the top "Review updates" group (M-09).
 */
export function groupDiscussionMessages(messages: MessageRecord[]): DiscussionMessageGroup[] {
  const ordered = sortDiscussionMessages(messages);
  const leadingEvents: MessageRecord[] = [];
  const trailingExits: MessageRecord[] = [];
  const roundBuckets = new Map<number, MessageRecord[]>();

  for (const msg of ordered) {
    if (msg.event_kind === 'exit') {
      trailingExits.push(msg);
      continue;
    }
    if (msg.round === null) {
      leadingEvents.push(msg);
      continue;
    }
    const existing = roundBuckets.get(msg.round);
    if (existing) existing.push(msg);
    else roundBuckets.set(msg.round, [msg]);
  }

  const groups: DiscussionMessageGroup[] = [];
  if (leadingEvents.length > 0) {
    groups.push({ key: 'run-events', label: 'Review updates', items: leadingEvents });
  }
  const sortedRounds = Array.from(roundBuckets.keys()).sort((a, b) => a - b);
  for (const roundNum of sortedRounds) {
    groups.push({
      key: `r-${roundNum}`,
      label: `Round ${roundNum}`,
      items: roundBuckets.get(roundNum)!,
    });
  }
  if (trailingExits.length > 0) {
    groups.push({ key: 'run-ended', label: 'Run ended', items: trailingExits });
  }
  return groups;
}
