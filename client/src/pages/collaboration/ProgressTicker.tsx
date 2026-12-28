import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
} from '@/components/icons';
import { Spinner } from '@/components/Loading';
import { TiltCard } from '@/components/TiltCard';
import type { CollabRunDisplayStatus, CollabTickerItem, CollabTickerState } from '@/db/types';
import {
  collapseRepeatedTickerItems,
  formatElapsedShort,
  shouldShowStillWorking,
  type ProjectRunSnapshot,
} from '@/engine';

interface ProgressTickerProps {
  displayStatus: CollabRunDisplayStatus;
  snapshot: ProjectRunSnapshot;
  /** Latest fallback message when run is paused/failed/interrupted and ticker is empty */
  fallbackSummary?: string | null;
  /** Optional real round progress for the animated progress bar */
  currentRound?: number;
  maxRounds?: number;
}

const DEFAULT_VISIBLE_COUNT = 5;

const STATUS_BADGE: Record<
  CollabRunDisplayStatus,
  { label: string; toneClass: string }
> = {
  idle: { label: 'Ready', toneClass: 'ui-text-muted' },
  running: { label: 'Running', toneClass: 'ui-text-accent' },
  paused: { label: 'Paused', toneClass: 'text-[var(--warn-text)]' },
  stopped: { label: 'Stopped', toneClass: 'text-[var(--warn-text)]' },
  finished: { label: 'Finished', toneClass: 'text-[var(--ok-text)]' },
  failed: { label: 'Failed', toneClass: 'text-[var(--danger-text)]' },
  interrupted: { label: 'Interrupted', toneClass: 'text-[var(--warn-text)]' },
};

function TickerIcon({ state, isBusy }: { state: CollabTickerState; isBusy: boolean }) {
  switch (state) {
    case 'done':
      return (
        <CheckCircle2
          className="animate-check-pop h-3.5 w-3.5 shrink-0 text-[var(--ok-text)]"
          aria-hidden="true"
        />
      );
    case 'in_progress':
      return isBusy ? (
        <Spinner size="sm" className="ui-text-accent" />
      ) : (
        <AlertTriangle
          className="animate-warn-nudge h-3.5 w-3.5 shrink-0 text-[var(--warn-text)]"
          aria-hidden="true"
        />
      );
    case 'waiting':
      return <Clock className="h-3.5 w-3.5 shrink-0 text-[var(--warn-text)]" aria-hidden="true" />;
    case 'problem':
      return (
        <AlertTriangle
          className="animate-warn-nudge h-3.5 w-3.5 shrink-0 text-[var(--danger-text)]"
          aria-hidden="true"
        />
      );
  }
}

export function ProgressTicker({
  displayStatus,
  snapshot,
  fallbackSummary,
  currentRound,
  maxRounds,
}: ProgressTickerProps) {
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const isBusy = snapshot.active || snapshot.starting || snapshot.finalOutputActive;

  useEffect(() => {
    if (!isBusy) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isBusy]);

  const items: CollabTickerItem[] = collapseRepeatedTickerItems(snapshot.ticker);
  const hiddenCount = Math.max(0, items.length - DEFAULT_VISIBLE_COUNT);
  const visibleItems = expanded ? items : items.slice(-DEFAULT_VISIBLE_COUNT);
  const stillWorking = shouldShowStillWorking(snapshot, now);
  const idleElapsedMs =
    snapshot.lastActivityAt > 0 ? Math.max(0, now - snapshot.lastActivityAt) : 0;
  const totalElapsedMs =
    isBusy && snapshot.startedAt ? Math.max(0, now - snapshot.startedAt) : 0;

  const badge = STATUS_BADGE[displayStatus];
  const liveLabel = isBusy
    ? snapshot.liveStatus || (snapshot.finalOutputActive ? 'Synthesizing final plan' : 'Working...')
    : fallbackSummary || badge.label;

  if (items.length === 0 && !isBusy && displayStatus === 'idle') {
    return null;
  }

  const hasRoundProgress =
    typeof currentRound === 'number' &&
    typeof maxRounds === 'number' &&
    maxRounds > 0 &&
    currentRound > 0;
  const roundPct =
    displayStatus === 'finished'
      ? 100
      : hasRoundProgress
        ? Math.min(100, Math.max(4, Math.round((currentRound / maxRounds) * 100)))
        : 0;

  return (
    <TiltCard
      as="section"
      maxTilt={3.5}
      aria-label="Review progress"
      className={`glass-panel interactive-panel rounded-2xl px-4 py-3 text-xs ${
        isBusy ? 'agent-active-ring' : ''
      }`}
    >
      <div className="flex flex-col items-stretch gap-y-1.5 md:flex-row md:flex-wrap md:items-center md:justify-between md:gap-x-3">
        <div
          role="status"
          aria-live="polite"
          className="flex min-w-0 items-center gap-2 md:flex-1"
        >
          {isBusy ? (
            <span className="conclave-orbit-3d ui-text-accent" aria-hidden="true">
              <span />
              <span />
            </span>
          ) : displayStatus === 'finished' ? (
            <CheckCircle2
              key="ticker-done"
              className="animate-check-pop h-3.5 w-3.5 shrink-0 text-[var(--ok-text)]"
              aria-hidden="true"
            />
          ) : displayStatus === 'failed' || displayStatus === 'interrupted' || displayStatus === 'stopped' ? (
            <AlertTriangle
              key={`ticker-${displayStatus}`}
              className="animate-warn-nudge h-3.5 w-3.5 shrink-0 text-[var(--warn-text)]"
              aria-hidden="true"
            />
          ) : (
            <Clock className="h-3.5 w-3.5 shrink-0 ui-text-muted" aria-hidden="true" />
          )}

          <span className={`shrink-0 font-semibold transition-colors duration-150 ${badge.toneClass}`}>
            {snapshot.finalOutputActive ? 'Final plan' : badge.label}
          </span>
          <span aria-hidden="true" className="ui-text-muted shrink-0">·</span>
          <span className="ui-text-secondary min-w-0 truncate">{liveLabel}</span>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {stillWorking && (
            <span
              role="status"
              aria-live="polite"
              className="inline-flex items-center gap-1 whitespace-nowrap font-medium text-[var(--warn-text)] tabular-nums"
            >
              <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>Still working… {formatElapsedShort(idleElapsedMs)}</span>
            </span>
          )}
          {isBusy && totalElapsedMs >= 1000 && !stillWorking && (
            <span className="ui-text-muted whitespace-nowrap tabular-nums">
              {formatElapsedShort(totalElapsedMs)}
            </span>
          )}
          {hiddenCount > 0 && (
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              aria-expanded={expanded}
              className="ui-text-accent inline-flex items-center gap-1 whitespace-nowrap font-medium hover:underline"
            >
              {expanded ? (
                <>
                  <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Show latest {DEFAULT_VISIBLE_COUNT}</span>
                </>
              ) : (
                <>
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Show earlier ({hiddenCount})</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {hasRoundProgress && (
        <div
          role="progressbar"
          aria-label="Review round progress"
          aria-valuenow={displayStatus === 'finished' ? maxRounds : currentRound}
          aria-valuemin={0}
          aria-valuemax={maxRounds}
          className="progress-track mt-2.5"
        >
          <div
            className={`progress-fill ${isBusy ? 'progress-fill-active' : ''}`}
            style={{ width: `${roundPct}%` }}
          />
        </div>
      )}

      {visibleItems.length > 0 && (
        <ul className="glass-divider mt-2.5 space-y-1.5 border-t pt-2.5">
          {visibleItems.map((item) => (
            <li
              key={item.id}
              className={`animate-notice-in flex min-w-0 items-start gap-2 transition-colors duration-200 ${
                item.state === 'done'
                  ? 'ui-text-muted'
                  : item.state === 'problem'
                    ? 'text-[var(--danger-text)]'
                    : item.state === 'waiting'
                      ? 'text-[var(--warn-text)]'
                      : 'ui-text'
              }`}
            >
              <span className="mt-0.5 shrink-0">
                <TickerIcon state={item.state} isBusy={isBusy} />
              </span>
              <span className="min-w-0 flex-1 break-words">{item.label}</span>
            </li>
          ))}
        </ul>
      )}
    </TiltCard>
  );
}
