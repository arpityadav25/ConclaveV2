import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Download } from '@/components/icons';
import type {
  CollabRunRecord,
  LedgerItemRecord,
  UserLedgerDecisionValue,
} from '@/db/types';
import { buildTextDownloadFilename } from '@/utils/plainText';
import { formatLedgerPlainText } from '@/utils/textExportFormatters';
import { triggerTextDownload } from '@/utils/download';
import { MarkdownContent } from '@/components/MarkdownContent';
import { TiltCard } from '@/components/TiltCard';
import { sanitizeModelOutput } from '@/engine/untrusted';
import {
  getDecisionsNeeded,
  type ApplyUserDecisionResult,
} from '@/engine/userDecisions';
import {
  ApprovedRequirementChangeNotice,
  DecisionsNeededPanel,
  type ApprovedReqChangeNotice,
} from './DecisionsNeededPanel';
import { severityBadgeClasses } from './utils';

export interface LedgerTabProps {
  projectName: string;
  engineRulesVersion?: number | null;
  allLedger: LedgerItemRecord[];
  ledgerTypeFilter: string;
  onTypeFilterChange: (value: string) => void;
  ledgerStatusFilter: string;
  onStatusFilterChange: (value: string) => void;
  ledgerSeverityFilter: string;
  onSeverityFilterChange: (value: string) => void;
  ledgerRoundFilter: string;
  onRoundFilterChange: (value: string) => void;
  ledgerAuthorFilter: string;
  onAuthorFilterChange: (value: string) => void;
  ledgerStatuses: string[];
  roundNumbers: number[];
  ledgerAuthors: string[];
  filteredLedger: LedgerItemRecord[];
  selectedLedgerId: string | null;
  onSelectLedgerId: (id: string) => void;
  selectedLedgerItem: LedgerItemRecord | null;
  relatedLedgerItems: LedgerItemRecord[];
  onDownloadFixture?: () => void;
  runStatus?: CollabRunRecord['status'];
  onApplyDecision?: (
    itemId: string,
    decision: UserLedgerDecisionValue,
    note?: string
  ) => Promise<ApplyUserDecisionResult>;
}

export function LedgerTab({
  projectName,
  engineRulesVersion,
  allLedger,
  ledgerTypeFilter,
  onTypeFilterChange,
  ledgerStatusFilter,
  onStatusFilterChange,
  ledgerSeverityFilter,
  onSeverityFilterChange,
  ledgerRoundFilter,
  onRoundFilterChange,
  ledgerAuthorFilter,
  onAuthorFilterChange,
  ledgerStatuses,
  roundNumbers,
  ledgerAuthors,
  filteredLedger,
  selectedLedgerId,
  onSelectLedgerId,
  selectedLedgerItem,
  relatedLedgerItems,
  onDownloadFixture,
  runStatus = 'idle',
  onApplyDecision,
}: LedgerTabProps) {
  const detailRef = useRef<HTMLElement | null>(null);
  const rowButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [approvedNotice, setApprovedNotice] = useState<ApprovedReqChangeNotice | null>(null);
  const decisionsNeeded = useMemo(() => getDecisionsNeeded(allLedger), [allLedger]);
  const canDownload = allLedger.length > 0;

  const handleDownloadTxt = () => {
    if (!canDownload) return;
    const text = formatLedgerPlainText(
      projectName,
      allLedger,
      new Date(),
      typeof engineRulesVersion === 'number' ? { engineRulesVersion } : undefined
    );
    if (!text) return;
    triggerTextDownload(buildTextDownloadFilename(projectName, 'decisions-notes'), text);
  };

  const scrollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (scrollTimerRef.current !== null) {
        window.clearTimeout(scrollTimerRef.current);
      }
    };
  }, []);

  const selectRow = (id: string, focusRow = false) => {
    onSelectLedgerId(id);
    if (focusRow) {
      rowButtonRefs.current.get(id)?.focus();
    } else if (typeof window !== 'undefined' && window.innerWidth < 1280) {
      if (scrollTimerRef.current !== null) {
        window.clearTimeout(scrollTimerRef.current);
      }
      scrollTimerRef.current = window.setTimeout(() => {
        detailRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 30);
    }
  };

  return (
    <section className="space-y-4">
      {approvedNotice && (
        <ApprovedRequirementChangeNotice
          notice={approvedNotice}
          onDismiss={() => setApprovedNotice(null)}
        />
      )}
      <DecisionsNeededPanel
        entries={decisionsNeeded}
        runStatus={runStatus}
        onApplyDecision={onApplyDecision}
        onApprovedRequirementChange={setApprovedNotice}
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Filter ledger by type"
            value={ledgerTypeFilter}
            onChange={(e) => onTypeFilterChange(e.target.value)}
            className="glass-input rounded-xl px-2.5 py-1.5 text-xs"
          >
            <option value="all">All types</option>
            <option value="proposal">Suggestion</option>
            <option value="objection">Concern</option>
            <option value="open_issue">Open question</option>
            <option value="decision">Decision</option>
          </select>

          <select
            aria-label="Filter ledger by status"
            value={ledgerStatusFilter}
            onChange={(e) => onStatusFilterChange(e.target.value)}
            className="glass-input min-h-[40px] rounded-xl px-2.5 py-2 text-xs md:min-h-0 md:py-1.5"
          >
            <option value="all">All statuses</option>
            {ledgerStatuses.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter ledger by severity"
            value={ledgerSeverityFilter}
            onChange={(e) => onSeverityFilterChange(e.target.value)}
            className="glass-input min-h-[40px] rounded-xl px-2.5 py-2 text-xs md:min-h-0 md:py-1.5"
          >
            <option value="all">All priorities</option>
            <option value="critical">critical</option>
            <option value="high">high</option>
            <option value="medium">medium</option>
            <option value="low">low</option>
          </select>

          <select
            aria-label="Filter ledger by round"
            value={ledgerRoundFilter}
            onChange={(e) => onRoundFilterChange(e.target.value)}
            className="glass-input min-h-[40px] rounded-xl px-2.5 py-2 text-xs md:min-h-0 md:py-1.5"
          >
            <option value="all">All rounds</option>
            {roundNumbers.map((n) => (
              <option key={n} value={String(n)}>
                Round {n}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter ledger by author"
            value={ledgerAuthorFilter}
            onChange={(e) => onAuthorFilterChange(e.target.value)}
            className="glass-input min-h-[40px] rounded-xl px-2.5 py-2 text-xs md:min-h-0 md:py-1.5"
          >
            <option value="all">All speakers</option>
            {ledgerAuthors.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={!canDownload}
            title={canDownload ? 'Download all decisions & notes as plain text' : 'No decisions or notes to download yet.'}
            onClick={handleDownloadTxt}
            className="btn-secondary inline-flex min-h-[40px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50 md:min-h-0 md:px-2.5 md:py-1.5"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Download .txt</span>
          </button>
          {onDownloadFixture && (
            <button
              type="button"
              title="Download replayable run fixture JSON (no secrets or real model IDs)"
              onClick={onDownloadFixture}
              className="btn-secondary inline-flex min-h-[40px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-xs font-medium md:min-h-0 md:px-2.5 md:py-1.5"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Run fixture (.json)</span>
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
        <TiltCard maxTilt={2.5} liftPx={2} scaleOnHover={1.003} className="glass-panel rounded-2xl">
          <div className="overflow-x-auto rounded-2xl">
            <table className="w-full text-left text-xs">
              <thead className="glass-inset glass-divider ui-text-muted border-b">
                <tr>
                  <th className="px-2.5 py-2.5 font-medium">ID</th>
                  <th className="px-2.5 py-2.5 font-medium">Type</th>
                  <th className="px-2.5 py-2.5 font-medium">Note</th>
                  <th className="px-2.5 py-2.5 font-medium">Status</th>
                  <th className="px-2.5 py-2.5 font-medium">Priority</th>
                  <th className="px-2.5 py-2.5 font-medium">Round</th>
                  <th className="px-2.5 py-2.5 font-medium">By</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--glass-border)]">
                {filteredLedger.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="ui-text-muted px-4 py-8 text-center">
                      No notes match your filters.
                    </td>
                  </tr>
                ) : (
                  filteredLedger.map((item, idx) => {
                    const active = item.id === selectedLedgerId;
                    return (
                      <tr
                        key={item.id}
                        data-selected={active ? 'true' : 'false'}
                        onClick={() => selectRow(item.id)}
                        className={`cursor-pointer transition-colors ${
                          active
                            ? 'bg-[var(--glass-active-bg)]'
                            : 'hover:bg-[var(--glass-hover-bg)]'
                        }`}
                      >
                        <td className="ui-text whitespace-nowrap px-2.5 py-2.5 font-mono font-semibold">
                          <button
                            ref={(el) => {
                              if (el) rowButtonRefs.current.set(item.id, el);
                              else rowButtonRefs.current.delete(item.id);
                            }}
                            type="button"
                            aria-pressed={active}
                            onClick={(e) => {
                              e.stopPropagation();
                              selectRow(item.id);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'ArrowDown' && idx < filteredLedger.length - 1) {
                                e.preventDefault();
                                selectRow(filteredLedger[idx + 1].id, true);
                              } else if (e.key === 'ArrowUp' && idx > 0) {
                                e.preventDefault();
                                selectRow(filteredLedger[idx - 1].id, true);
                              }
                            }}
                            className="rounded px-1 py-0.5 text-left font-mono font-semibold focus:outline-none focus:ring-2 focus:ring-[var(--accent)]"
                          >
                            {item.id}
                          </button>
                        </td>
                        <td className="ui-text-secondary whitespace-nowrap px-2.5 py-2.5 capitalize">
                          {item.type.replace(/_/g, ' ')}
                        </td>
                        <td
                          title={sanitizeModelOutput(item.text)}
                          className="ui-text-secondary max-w-[240px] px-2.5 py-2.5 align-top"
                        >
                          <div className="line-clamp-2 break-words leading-snug">
                            <MarkdownContent inline text={item.text} />
                          </div>
                        </td>
                        <td className="ui-text-secondary whitespace-nowrap px-2.5 py-2.5">
                          <span>
                            {item.status}
                            {item.unresolved ? ' · open' : ''}
                          </span>
                          {item.user_decision && (
                            <span className="glass-inset ui-text ml-1.5 inline-block rounded-md px-1.5 py-0.5 text-[10px] font-medium">
                              Decided by you
                            </span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-2.5">
                          {item.severity ? (
                            <span
                              className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium uppercase ${severityBadgeClasses(item.severity)}`}
                            >
                              {item.severity}
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="ui-text-muted whitespace-nowrap px-2.5 py-2.5 tabular-nums">
                          R{item.round}
                          {item.updated_round !== item.round ? `→R${item.updated_round}` : ''}
                        </td>
                        <td className="ui-text-muted whitespace-nowrap px-2.5 py-2.5">
                          {item.author_name}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </TiltCard>

        <aside
          ref={detailRef}
          aria-label="Selected note details"
          className="xl:sticky xl:top-8 xl:self-start"
        >
          <TiltCard maxTilt={4} className="glass-panel min-w-0 rounded-2xl p-4 text-xs">
          {!selectedLedgerItem ? (
            <p className="ui-text-muted">
              Select any row to see its full text, history, and linked items.
            </p>
          ) : (
            <div className="space-y-3">
              <div className="glass-divider border-b pb-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="ui-text font-mono text-sm font-semibold">
                    {selectedLedgerItem.id}
                  </span>
                  <span className="ui-text-muted capitalize">
                    {selectedLedgerItem.type.replace(/_/g, ' ')} · {selectedLedgerItem.status}
                  </span>
                </div>
                <div className="ui-text mt-1.5 text-sm">
                  <MarkdownContent text={selectedLedgerItem.text} />
                </div>
              </div>

              {selectedLedgerItem.user_decision && (
                <div className="glass-inset ui-text-secondary space-y-1 rounded-xl p-2.5">
                  <p className="ui-text font-semibold">Decided by you</p>
                  <p>
                    <span className="font-medium">
                      {selectedLedgerItem.user_decision.decision}
                    </span>
                    {selectedLedgerItem.user_decision.note
                      ? ` — ${selectedLedgerItem.user_decision.note}`
                      : ''}
                  </p>
                </div>
              )}

              {selectedLedgerItem.type === 'objection' && (
                <div className="ui-text-secondary space-y-1.5">
                  <p>
                    <strong className="font-semibold">Times raised:</strong>{' '}
                    <span className="tabular-nums">{selectedLedgerItem.raise_count ?? 1}</span> ·{' '}
                    <strong className="font-semibold">View changed:</strong>{' '}
                    {selectedLedgerItem.position_changed_since_last_raise ? 'Yes' : 'No'}
                  </p>
                  {selectedLedgerItem.evidence && (
                    <p>
                      <strong className="font-semibold">Why:</strong>{' '}
                      <MarkdownContent inline text={selectedLedgerItem.evidence} />
                    </p>
                  )}
                  {selectedLedgerItem.fix && (
                    <p>
                      <strong className="font-semibold">Suggested fix:</strong>{' '}
                      <MarkdownContent inline text={selectedLedgerItem.fix} />
                    </p>
                  )}
                </div>
              )}

              {relatedLedgerItems.length > 0 && (
                <div className="glass-divider space-y-1 border-t pt-2.5">
                  <p className="ui-text font-semibold">Linked items</p>
                  <ul className="space-y-1">
                    {relatedLedgerItems.map((rel) => (
                      <li key={rel.id}>
                        <button
                          type="button"
                          onClick={() => onSelectLedgerId(rel.id)}
                          className="ui-text-accent text-left hover:underline"
                        >
                          <span className="font-mono font-semibold">{rel.id}</span> ({rel.type},{' '}
                          {rel.status})
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {selectedLedgerItem.history && selectedLedgerItem.history.length > 0 && (
                <div className="glass-divider space-y-1.5 border-t pt-2.5">
                  <p className="ui-text font-semibold">History</p>
                  <ul className="ui-text-secondary space-y-1.5">
                    {selectedLedgerItem.history.map((h, idx) => (
                      <li key={idx}>
                        <span className="font-mono tabular-nums">R{h.round}</span> ·{' '}
                        <span className="capitalize">{h.action.replace(/_/g, ' ')}</span> (
                        {h.status}): <MarkdownContent inline text={h.note} />
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
          </TiltCard>
        </aside>
      </div>
    </section>
  );
}
