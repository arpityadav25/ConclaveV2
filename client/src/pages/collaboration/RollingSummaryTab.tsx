import React from 'react';
import { Download } from '@/components/icons';
import type { CollabRunDisplayStatus, RoundRecord } from '@/db/types';
import { COLLAB_DISPLAY_STATUS, deriveRoundDisplayStatus } from '@/engine';
import {
  getRoundCoverageCheckLine,
  getTrailingNoFindingsFocusedRounds,
} from '@/engine/focusedPass';
import { formatRoundProgressLine } from '@/engine/progress';
import { buildTextDownloadFilename } from '@/utils/plainText';
import { formatSummaryPlainText } from '@/utils/textExportFormatters';
import { triggerTextDownload } from '@/utils/download';
import { MarkdownContent } from '@/components/MarkdownContent';
import { TiltCard } from '@/components/TiltCard';

export interface RollingSummaryTabProps {
  projectName: string;
  latestSummaryRound: RoundRecord | null;
  rounds: RoundRecord[];
  runDisplayStatus?: CollabRunDisplayStatus;
}

function RoundMetaLines({ round }: { round: RoundRecord }) {
  const coverageLine = getRoundCoverageCheckLine(round);
  const consistencyNote = round.consistency_note?.trim() ?? '';
  if (!round.progress && !coverageLine && !consistencyNote) return null;
  return (
    <>
      {round.progress && (
        <p className="mt-2 text-xs font-medium opacity-80 tabular-nums">
          {formatRoundProgressLine(round.number, round.progress, {
            kind: round.kind,
            lens: round.lens,
            beyondRoundCap: round.beyond_round_cap,
            crossReviewSkippedReason: round.cross_review_skipped_reason,
          })}
        </p>
      )}
      {coverageLine && (
        <p className="mt-1 text-xs font-medium opacity-85 tabular-nums">{coverageLine}</p>
      )}
      {consistencyNote && (
        <p className="notice-warn mt-2 rounded-xl px-3 py-1.5 text-xs font-medium">
          Consistency note: {consistencyNote}
        </p>
      )}
    </>
  );
}

export function RollingSummaryTab({
  projectName,
  latestSummaryRound,
  rounds,
  runDisplayStatus = COLLAB_DISPLAY_STATUS.IDLE,
}: RollingSummaryTabProps) {
  const latestEndReason = latestSummaryRound
    ? latestSummaryRound.end_reason ?? latestSummaryRound.outcome
    : null;
  const trailingFocusedNotes = getTrailingNoFindingsFocusedRounds(
    rounds,
    latestSummaryRound
  );
  const canDownload = rounds.some((r) => r.summary.trim().length > 0);

  const handleDownloadTxt = () => {
    if (!canDownload) return;
    const text = formatSummaryPlainText(projectName, rounds);
    if (!text) return;
    triggerTextDownload(buildTextDownloadFilename(projectName, 'summary'), text);
  };

  return (
    <section className="min-w-0 space-y-4">
      <TiltCard maxTilt={3.5} className="glass-panel min-w-0 rounded-2xl p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="ui-text text-sm font-semibold">Latest summary</h2>
          <button
            type="button"
            disabled={!canDownload}
            title={canDownload ? 'Download summary as plain text' : 'No summary written yet.'}
            onClick={handleDownloadTxt}
            className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Download .txt</span>
          </button>
        </div>
        {latestSummaryRound ? (
          <>
            <p className="ui-text-muted mt-1 break-words text-xs">
              Written after Round {latestSummaryRound.number}
              {latestEndReason ? ` · ${latestEndReason.replace(/_/g, ' ')}` : ''}
            </p>
            <div className="ui-text-secondary mt-3 text-sm leading-relaxed">
              <MarkdownContent text={latestSummaryRound.summary} />
            </div>
            <RoundMetaLines round={latestSummaryRound} />
            {trailingFocusedNotes.length > 0 && (
              <div className="glass-divider mt-3 space-y-1 border-t pt-2.5 text-xs ui-text-muted">
                {trailingFocusedNotes.map((r) => (
                  <p key={r.id}>
                    After Round {r.number}: {r.summary}
                  </p>
                ))}
              </div>
            )}
          </>
        ) : (
          <p className="ui-text-muted mt-2 text-sm">
            No summary yet. Finish Round 1 to generate one.
          </p>
        )}
      </TiltCard>

      {rounds.length > 0 && (
        <div className="min-w-0 space-y-3">
          <h3 className="ui-text-muted text-xs font-semibold uppercase tracking-wider">
            Earlier rounds
          </h3>
          {[...rounds].reverse().map((r) => {
            const roundReason = r.end_reason ?? r.outcome;
            const roundDisplayStatus = deriveRoundDisplayStatus(r, runDisplayStatus);
            return (
              <TiltCard key={r.id} maxTilt={4} className="glass-panel min-w-0 rounded-2xl p-4">
                <div className="ui-text-muted flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs">
                  <span className="ui-text font-semibold">Round {r.number}</span>
                  <span className="break-words">
                    {roundDisplayStatus}
                    {roundReason ? ` · ${roundReason.replace(/_/g, ' ')}` : ''}
                  </span>
                </div>
                <div className="ui-text-secondary mt-2 text-sm">
                  {r.summary ? (
                    <MarkdownContent text={r.summary} />
                  ) : (
                    <p>In progress — summary will appear once this round wraps up.</p>
                  )}
                </div>
                <RoundMetaLines round={r} />
              </TiltCard>
            );
          })}
        </div>
      )}
    </section>
  );
}
