import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, AlertCircle } from '@/components/icons';
import type { CollabRunRecord, LedgerItemRecord, UserLedgerDecisionValue } from '@/db/types';
import { MarkdownContent } from '@/components/MarkdownContent';
import { TiltCard } from '@/components/TiltCard';
import { stripRequirementChangePrefix } from '@/engine/ledger';
import type { ApplyUserDecisionResult, DecisionNeededEntry } from '@/engine/userDecisions';
import { severityBadgeClasses } from './utils';

export interface ApprovedReqChangeNotice {
  itemId: string;
  text: string;
}

export interface DecisionsNeededPanelProps {
  entries: DecisionNeededEntry[];
  runStatus?: CollabRunRecord['status'];
  onApplyDecision?: (
    itemId: string,
    decision: UserLedgerDecisionValue,
    note?: string
  ) => Promise<ApplyUserDecisionResult>;
  onApprovedRequirementChange?: (notice: ApprovedReqChangeNotice) => void;
}

interface PendingConfirm {
  itemId: string;
  decision: UserLedgerDecisionValue;
  noteRequired: boolean;
}

const DECISION_LABELS: Record<UserLedgerDecisionValue, string> = {
  approved: 'Approve',
  rejected: 'Reject',
  resolved: 'Mark resolved',
  accepted_risk: 'Accept as risk',
};

const DECISION_CONFIRM_LABELS: Record<UserLedgerDecisionValue, string> = {
  approved: 'Confirm approve',
  rejected: 'Confirm reject',
  resolved: 'Confirm resolved',
  accepted_risk: 'Confirm accept as risk',
};

export function DecisionsNeededPanel({
  entries,
  runStatus = 'idle',
  onApplyDecision,
  onApprovedRequirementChange,
}: DecisionsNeededPanelProps) {
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  if (entries.length === 0) return null;

  const canDecide = runStatus === 'ended' && Boolean(onApplyDecision);

  const startConfirm = (
    itemId: string,
    decision: UserLedgerDecisionValue,
    noteRequired: boolean
  ) => {
    setErrorMsg(null);
    setPending({ itemId, decision, noteRequired });
    setNoteDraft('');
  };

  const cancelConfirm = () => {
    setPending(null);
    setNoteDraft('');
    setErrorMsg(null);
  };

  const submitDecision = async (entry: DecisionNeededEntry) => {
    if (!pending || pending.itemId !== entry.item.id || !onApplyDecision) return;
    const trimmed = noteDraft.trim();
    if (pending.noteRequired && !trimmed) {
      setErrorMsg('Please enter a short note before confirming this decision.');
      return;
    }

    setSubmittingId(entry.item.id);
    setErrorMsg(null);
    try {
      const result = await onApplyDecision(
        entry.item.id,
        pending.decision,
        trimmed || undefined
      );
      setPending(null);
      setNoteDraft('');
      if (result.isRequirementChange && pending.decision === 'approved') {
        onApprovedRequirementChange?.({
          itemId: entry.item.id,
          text: entry.item.text,
        });
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Could not save your decision. Please try again.'
      );
    } finally {
      setSubmittingId(null);
    }
  };

  return (
    <TiltCard
      as="section"
      maxTilt={3}
      flattenOnFocus
      aria-label={`Decisions needed (${entries.length})`}
      className="glass-panel rounded-2xl border border-[var(--glass-border)] p-4"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="ui-text text-sm font-semibold">
          Decisions needed ({entries.length})
        </h2>
        {runStatus !== 'ended' && (
          <p className="ui-text-muted flex items-center gap-1.5 text-xs">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>Decisions can be made after the review has finished</span>
          </p>
        )}
      </div>

      {errorMsg && (
        <div role="alert" className="notice-error mb-3 rounded-xl px-3 py-2 text-xs">
          {errorMsg}
        </div>
      )}

      <div className="space-y-3">
        {entries.map((entry) => {
          const { item, isRequirementChange, escalationNote, dependentObjections } = entry;
          const isProposal = item.type === 'proposal';
          const isObjection = item.type === 'objection';
          const isOpenConfirm = pending?.itemId === item.id;
          const isBusy = submittingId === item.id;

          return (
            <TiltCard
              key={item.id}
              maxTilt={4.5}
              liftPx={3}
              flattenOnFocus
              data-decision-item-id={item.id}
              className="glass-inset rounded-xl p-3 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="ui-text font-mono font-semibold">{item.id}</span>
                  <span className="ui-text-muted capitalize">
                    {item.type.replace(/_/g, ' ')}
                  </span>
                  {item.severity && (
                    <span
                      className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium uppercase ${severityBadgeClasses(item.severity)}`}
                    >
                      {item.severity}
                    </span>
                  )}
                  <span className="ui-text-muted">by {item.author_name}</span>
                </div>
              </div>

              <div className="ui-text mt-2 text-sm">
                <MarkdownContent text={item.text} />
              </div>

              <div className="ui-text-secondary mt-2 space-y-1">
                {isRequirementChange && (
                  <p className="font-medium">
                    Requirement change: needs your approval
                  </p>
                )}
                {escalationNote && (
                  <p>
                    <strong className="font-semibold">Escalation note:</strong>{' '}
                    <MarkdownContent inline text={escalationNote} />
                  </p>
                )}
                {!isRequirementChange && !escalationNote && (
                  <p>Escalated to you for a decision</p>
                )}
                {isRequirementChange && dependentObjections.length > 0 && (
                  <p>
                    Objections closed on the basis of this change:{' '}
                    <span className="font-mono font-medium">
                      {dependentObjections.join(', ')}
                    </span>
                  </p>
                )}
              </div>

              {!isOpenConfirm ? (
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {isProposal ? (
                    <>
                      <button
                        type="button"
                        disabled={!canDecide || isBusy}
                        onClick={() => startConfirm(item.id, 'approved', false)}
                        className="btn-primary rounded-xl px-3 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {DECISION_LABELS.approved}
                      </button>
                      <button
                        type="button"
                        disabled={!canDecide || isBusy}
                        onClick={() => startConfirm(item.id, 'rejected', false)}
                        className="btn-secondary rounded-xl px-3 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {DECISION_LABELS.rejected}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled={!canDecide || isBusy}
                        onClick={() => startConfirm(item.id, 'resolved', true)}
                        className="btn-primary rounded-xl px-3 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {DECISION_LABELS.resolved}
                      </button>
                      {isObjection && (
                        <button
                          type="button"
                          disabled={!canDecide || isBusy}
                          onClick={() => startConfirm(item.id, 'accepted_risk', true)}
                          className="btn-secondary rounded-xl px-3 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {DECISION_LABELS.accepted_risk}
                        </button>
                      )}
                    </>
                  )}
                </div>
              ) : (
                <div className="glass-divider mt-3 space-y-2 border-t pt-3">
                  <label className="ui-text block font-medium" htmlFor={`decision-note-${item.id}`}>
                    {pending.noteRequired
                      ? 'Note (required for this decision)'
                      : 'Note (optional)'}
                  </label>
                  <textarea
                    id={`decision-note-${item.id}`}
                    rows={2}
                    value={noteDraft}
                    onChange={(e) => {
                      setNoteDraft(e.target.value);
                      if (errorMsg) setErrorMsg(null);
                    }}
                    placeholder={
                      pending.noteRequired
                        ? 'Explain briefly why you are marking this decided...'
                        : 'Optional note about your decision...'
                    }
                    className="glass-input w-full rounded-xl px-3 py-2 text-xs"
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void submitDecision(entry)}
                      className="btn-primary rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                    >
                      {isBusy ? 'Saving...' : DECISION_CONFIRM_LABELS[pending.decision]}
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={cancelConfirm}
                      className="btn-secondary rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </TiltCard>
          );
        })}
      </div>
    </TiltCard>
  );
}

export function ApprovedRequirementChangeNotice({
  notice,
  onDismiss,
}: {
  notice: ApprovedReqChangeNotice;
  onDismiss: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    const cleanText = stripRequirementChangePrefix(notice.text);
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cleanText);
        setCopied(true);
        if (typeof window !== 'undefined') {
          if (copyTimerRef.current !== null) {
            window.clearTimeout(copyTimerRef.current);
          }
          copyTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
        }
      }
    } catch {
      setCopied(false);
    }
  };

  return (
    <div role="status" className="animate-notice-in notice-info space-y-2 rounded-2xl px-4 py-3 text-xs">
      <p>
        <strong>{notice.itemId}:</strong> Approved. This does not edit your Requirements. To apply
        it, open Requirements, start a new draft, add the change and approve it before the next
        review. To include it in the deliverable now, open Final Output and click{' '}
        &quot;Create new version&quot; (or &quot;Create final plan&quot; if none exists yet).
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="btn-secondary inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1 text-xs font-medium"
        >
          {copied ? (
            <>
              <Check key="check-decision" className="animate-check-pop h-3.5 w-3.5" aria-hidden="true" />
              <span>Copied</span>
            </>
          ) : (
            <>
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Copy change text</span>
            </>
          )}
        </button>
        <button
          type="button"
          onClick={onDismiss}
          className="ui-text-muted rounded-xl px-2 py-1 text-xs hover:underline"
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}

export function formatUserDecisionBadge(decision: NonNullable<LedgerItemRecord['user_decision']>): string {
  return decision.note?.trim()
    ? `${decision.decision} — ${decision.note.trim()}`
    : decision.decision;
}
