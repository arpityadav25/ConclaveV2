import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ChevronDown, ChevronRight, Download } from '@/components/icons';
import type { LedgerItemRecord, MessageRecord, ResearchSourceRecord, RoundRecord } from '@/db/types';
import { getRoundCoverageCheckLine } from '@/engine/focusedPass';
import { getOpenAuthorObjectionIdsForRound } from '@/engine/ledger';
import { formatRoundProgressLine } from '@/engine/progress';
import { groupDiscussionMessages } from '@/engine/runStore';
import { LoadingBlock } from '@/components/Loading';
import { MarkdownContent } from '@/components/MarkdownContent';
import { TiltCard } from '@/components/TiltCard';
import { formatTokenUsageSummary } from '@/providers/adapters';
import { buildTextDownloadFilename } from '@/utils/plainText';
import { formatDiscussionPlainText } from '@/utils/textExportFormatters';
import { triggerTextDownload } from '@/utils/download';
import { severityBadgeClasses } from './utils';

export interface DiscussionMessageGroup {
  key: string;
  label: string;
  items: MessageRecord[];
}

export interface AgentDiscussionTabProps {
  projectName: string;
  allMessages: MessageRecord[];
  loading: boolean;
  discRoundFilter: string;
  onRoundFilterChange: (value: string) => void;
  discAgentFilter: string;
  onAgentFilterChange: (value: string) => void;
  roundNumbers: number[];
  discussionAuthors: string[];
  groupedMessages: DiscussionMessageGroup[];
  roundOutputLookup: Map<string, RoundRecord['agent_outputs'][number]>;
  rounds?: RoundRecord[];
  ledger?: LedgerItemRecord[];
  researchSources?: ResearchSourceRecord[];
  expandedRawIds: Set<string>;
  onToggleRaw: (id: string) => void;
}

export function AgentDiscussionTab({
  projectName,
  allMessages,
  loading,
  discRoundFilter,
  onRoundFilterChange,
  discAgentFilter,
  onAgentFilterChange,
  roundNumbers,
  discussionAuthors,
  groupedMessages,
  roundOutputLookup,
  rounds = [],
  ledger = [],
  researchSources = [],
  expandedRawIds,
  onToggleRaw,
}: AgentDiscussionTabProps) {
  const roundByNumber = useMemo(
    () => new Map<number, RoundRecord>(rounds.map((r) => [r.number, r])),
    [rounds]
  );
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [expandedGroupKeys, setExpandedGroupKeys] = useState<Set<string>>(new Set());
  const [collapsedGroupKeys, setCollapsedGroupKeys] = useState<Set<string>>(new Set());
  const prevCountRef = useRef(0);
  const nearBottomRef = useRef(true);

  const totalMessageCount = useMemo(
    () => groupedMessages.reduce((sum, g) => sum + g.items.length, 0),
    [groupedMessages]
  );
  const isFiltered = discRoundFilter !== 'all' || discAgentFilter !== 'all';
  const toggleGroup = (key: string, currentlyOpen: boolean) => {
    if (currentlyOpen) {
      setExpandedGroupKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      setCollapsedGroupKeys((prev) => {
        const next = new Set(prev);
        next.add(key);
        return next;
      });
    } else {
      setCollapsedGroupKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      setExpandedGroupKeys((prev) => {
        const next = new Set(prev);
        next.add(key);
        return next;
      });
    }
  };

  useEffect(() => {
    const checkScroll = () => {
      const distanceFromBottom =
        document.documentElement.scrollHeight - (window.scrollY + window.innerHeight);
      const isNearBottom = distanceFromBottom < 220;
      nearBottomRef.current = isNearBottom;
      if (isNearBottom) {
        setShowJumpToLatest(false);
      }
    };
    checkScroll();
    window.addEventListener('scroll', checkScroll, { passive: true });
    window.addEventListener('resize', checkScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', checkScroll);
      window.removeEventListener('resize', checkScroll);
    };
  }, []);

  useEffect(() => {
    const prevCount = prevCountRef.current;
    prevCountRef.current = allMessages.length;
    if (allMessages.length <= prevCount || prevCount === 0 || isFiltered) return;
    if (nearBottomRef.current) {
      bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    } else {
      setShowJumpToLatest(true);
    }
  }, [allMessages.length, isFiltered]);

  const handleJumpToLatest = () => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    setShowJumpToLatest(false);
    nearBottomRef.current = true;
  };

  const canDownload = allMessages.length > 0;
  const handleDownloadTxt = () => {
    if (!canDownload) return;
    const allGroups = groupDiscussionMessages(allMessages);
    const text = formatDiscussionPlainText(projectName, allGroups, roundOutputLookup, new Date(), {
      rounds,
      ledger,
      researchSources,
    });
    if (!text) return;
    triggerTextDownload(buildTextDownloadFilename(projectName, 'discussion'), text);
  };

  return (
    <section className="relative space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <select
            aria-label="Filter discussion by round"
            value={discRoundFilter}
            onChange={(e) => onRoundFilterChange(e.target.value)}
            className="glass-input rounded-xl px-2.5 py-1.5 text-xs"
          >
            <option value="all">All rounds &amp; updates</option>
            <option value="events">Updates only</option>
            {roundNumbers.map((n) => (
              <option key={n} value={String(n)}>
                Round {n}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter discussion by agent"
            value={discAgentFilter}
            onChange={(e) => onAgentFilterChange(e.target.value)}
            className="glass-input rounded-xl px-2.5 py-1.5 text-xs"
          >
            <option value="all">All speakers</option>
            {discussionAuthors.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>

        <button
          type="button"
          disabled={!canDownload}
          title={canDownload ? 'Download the full discussion as plain text' : 'No discussion messages to download yet.'}
          onClick={handleDownloadTxt}
          className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Download className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Download .txt</span>
        </button>
      </div>

      {loading ? (
        <LoadingBlock label="Loading discussion..." size="md" variant="inset" />
      ) : groupedMessages.length === 0 ? (
        <TiltCard maxTilt={4} className="glass-panel rounded-2xl border-dashed p-10 text-center">
          <p className="ui-text text-base font-medium">No discussion yet</p>
          <p className="ui-text-muted mt-1 text-sm">
            Start a review above to see your team debate ideas and trade-offs round by round.
          </p>
        </TiltCard>
      ) : (
        <div className="space-y-5">
          {groupedMessages.map((group, groupIdx) => {
            const isLatestGroup = groupIdx === groupedMessages.length - 1;
            const defaultOpen = isFiltered || groupedMessages.length <= 2 || isLatestGroup;
            const isGroupOpen = collapsedGroupKeys.has(group.key)
              ? false
              : expandedGroupKeys.has(group.key)
                ? true
                : defaultOpen;
            return (
            <div key={group.key} className="space-y-3">
              <button
                type="button"
                aria-expanded={isGroupOpen}
                onClick={() => toggleGroup(group.key, isGroupOpen)}
                className="section-label-heading ui-text-muted hover:ui-text flex w-full items-center gap-1.5 text-left text-xs font-semibold uppercase tracking-wider"
              >
                <ChevronRight
                  className="chevron-rotate h-3.5 w-3.5 shrink-0"
                  data-open={isGroupOpen}
                  aria-hidden="true"
                />
                <span className="truncate">{group.label}</span>
                <span className="shrink-0 font-normal normal-case tabular-nums opacity-75">
                  ({group.items.length})
                </span>
              </button>
              {isGroupOpen && group.items.map((msg) => {
                const isOrchestratorEvent = msg.author === 'orchestrator';
                const isCrossReviewMsg = msg.turn_phase === 'cross_review';
                const isFocusedMsg = msg.turn_phase === 'focused';
                const msgRound = msg.round !== null ? roundByNumber.get(msg.round) : undefined;
                const focusedLensText = msgRound?.lens ? msgRound.lens[0].toUpperCase() + msgRound.lens.slice(1) : null;
                const structured =
                  msg.round !== null && msg.author_agent_id
                    ? roundOutputLookup.get(
                        isCrossReviewMsg
                          ? `${msg.round}:${msg.author_agent_id}:cross_review`
                          : `${msg.round}:${msg.author_agent_id}`
                      )
                    : undefined;
                const rawOpen = expandedRawIds.has(msg.id);

                if (isOrchestratorEvent) {
                  const eventTone =
                    msg.event_kind === 'warning'
                      ? 'notice-warn'
                      : msg.event_kind === 'exit'
                        ? 'glass-inset ui-text'
                        : 'notice-info';
                  return (
                    <TiltCard
                      as="article"
                      key={msg.id}
                      maxTilt={3.5}
                      liftPx={2.5}
                      scaleOnHover={1.006}
                      className={`animate-notice-in rounded-2xl px-4 py-3 text-sm ${eventTone}`}
                    >
                      <div className="mb-1 flex flex-wrap items-center gap-x-2 text-xs font-medium opacity-85">
                        <span>Orchestrator</span>
                        {msg.turn_phase === 'stall_ruling' && (
                          <>
                            <span>·</span>
                            <span className="font-semibold">Orchestrator ruling</span>
                          </>
                        )}
                        {msg.event_kind === 'round_summary' &&
                          msgRound?.kind === 'focused' &&
                          focusedLensText && (
                            <>
                              <span>·</span>
                              <span className="font-semibold">Focused pass: {focusedLensText}</span>
                            </>
                          )}
                        {msg.event_kind && (
                          <>
                            <span>·</span>
                            <span className="capitalize">
                              {msg.event_kind.replace(/_/g, ' ')}
                            </span>
                          </>
                        )}
                        {msg.model_used && (
                          <>
                            <span>·</span>
                            <span>{msg.model_used}</span>
                          </>
                        )}
                        {(msg.tokens_in > 0 || msg.tokens_out > 0 || (msg.tokens_thinking ?? 0) > 0) && (
                          <>
                            <span>·</span>
                            <span className="tabular-nums">
                              {formatTokenUsageSummary({
                                tokensIn: msg.tokens_in,
                                tokensOut: msg.tokens_out,
                                tokensThinking: msg.tokens_thinking,
                              })}
                            </span>
                          </>
                        )}
                      </div>
                      <MarkdownContent text={msg.content} />
                      {msg.event_kind === 'round_summary' &&
                        msg.round !== null &&
                        msgRound?.progress && (
                          <p className="mt-2 text-xs font-medium opacity-80 tabular-nums">
                            {formatRoundProgressLine(msg.round, msgRound.progress, {
                              kind: msgRound.kind,
                              lens: msgRound.lens,
                              beyondRoundCap: msgRound.beyond_round_cap,
                              crossReviewSkippedReason: msgRound.cross_review_skipped_reason,
                            })}
                          </p>
                        )}
                      {msg.event_kind === 'round_summary' &&
                        msg.round !== null &&
                        getRoundCoverageCheckLine(msgRound) && (
                          <p className="mt-1 text-xs font-medium opacity-85 tabular-nums">
                            {getRoundCoverageCheckLine(msgRound)}
                          </p>
                        )}
                      {msg.event_kind === 'round_summary' &&
                        msg.round !== null &&
                        roundByNumber.get(msg.round)?.consistency_note?.trim() && (
                          <p className="notice-warn mt-2 rounded-xl px-3 py-1.5 text-xs font-medium">
                            Consistency note: {roundByNumber.get(msg.round)!.consistency_note!.trim()}
                          </p>
                        )}
                      {(msg.repair_info || (msg.token_breakdown && msg.token_breakdown.length > 0)) && (
                        <p className="mt-1.5 text-[11px] opacity-80">
                          {msg.repair_info && (
                            <span>
                              Repair retry: {msg.repair_info.original_model} →{' '}
                              {msg.repair_info.repair_model}
                            </span>
                          )}
                          {msg.repair_info && msg.token_breakdown && msg.token_breakdown.length > 0 && ' · '}
                          {msg.token_breakdown && msg.token_breakdown.length > 0 && (
                            <span className="tabular-nums">
                              {msg.token_breakdown
                                .map(
                                  (e) =>
                                    `${e.model} (${e.role}): ${formatTokenUsageSummary({
                                      tokensIn: e.tokens_in,
                                      tokensOut: e.tokens_out,
                                      tokensThinking: e.tokens_thinking,
                                    })}`
                                )
                                .join(' · ')}
                            </span>
                          )}
                        </p>
                      )}
                      {msg.raw_response && (
                        <div className="mt-2">
                          <button
                            type="button"
                            onClick={() => onToggleRaw(msg.id)}
                            className="inline-flex items-center gap-1 text-xs font-medium opacity-80 hover:opacity-100"
                          >
                            {rawOpen ? (
                              <ChevronDown className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5" />
                            )}
                            <span>Original reply</span>
                          </button>
                          {rawOpen && (
                            <pre className="glass-inset ui-text-secondary mt-1.5 overflow-x-auto rounded-xl p-2.5 font-mono text-xs">
                              {msg.raw_response}
                            </pre>
                          )}
                        </div>
                      )}
                    </TiltCard>
                  );
                }

                return (
                  <TiltCard
                    as="article"
                    key={msg.id}
                    maxTilt={3.5}
                    liftPx={3}
                    scaleOnHover={1.006}
                    className={`glass-panel interactive-panel animate-notice-in space-y-3 rounded-2xl p-4 ${
                      msg.invalid_turn ? 'border-[var(--danger-soft-border)]' : ''
                    }`}
                  >
                    <div className="glass-divider flex flex-wrap items-center justify-between gap-2 border-b pb-2 text-xs">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="ui-text text-sm font-semibold">
                          {msg.author_name ?? 'Team member'}
                        </span>
                        {msg.author_primary_tag && (
                          <span className="ui-text-muted">{msg.author_primary_tag}</span>
                        )}
                        {isCrossReviewMsg ? (
                          <span className="notice-info rounded-md px-1.5 py-0.5 font-medium">
                            {msg.round !== null
                              ? `Round ${msg.round}, Cross-review`
                              : 'Cross-review'}
                          </span>
                        ) : isFocusedMsg ? (
                          <span className="notice-info rounded-md px-1.5 py-0.5 font-medium">
                            {focusedLensText
                              ? msg.round !== null
                                ? `Round ${msg.round}, Focused pass: ${focusedLensText}`
                                : `Focused pass: ${focusedLensText}`
                              : msg.round !== null
                                ? `Round ${msg.round}, Focused pass`
                                : 'Focused pass'}
                          </span>
                        ) : (
                          <span className="glass-inset ui-text-muted rounded-md px-1.5 py-0.5 font-medium">
                            {msg.round !== null ? `Round ${msg.round}, first pass` : 'First pass'}
                          </span>
                        )}
                        {msg.invalid_turn && (
                          <span className="notice-error rounded-md px-1.5 py-0.5 font-medium">
                            Invalid output (skipped)
                          </span>
                        )}
                      </div>
                      <div className="ui-text-muted flex flex-wrap items-center gap-x-2 tabular-nums">
                        {msg.model_used && <span>{msg.model_used}</span>}
                        <span>·</span>
                        <span>
                          {formatTokenUsageSummary({
                            tokensIn: msg.tokens_in,
                            tokensOut: msg.tokens_out,
                            tokensThinking: msg.tokens_thinking ?? structured?.tokens_thinking,
                          })}
                        </span>
                        {msg.latency_ms != null && (
                          <>
                            <span>·</span>
                            <span>{msg.latency_ms} ms</span>
                          </>
                        )}
                      </div>
                    </div>

                    {(() => {
                      const repair = msg.repair_info ?? structured?.repair_info ?? null;
                      const breakdown =
                        msg.token_breakdown ?? structured?.token_breakdown ?? null;
                      if (!repair && (!breakdown || breakdown.length === 0)) return null;
                      return (
                        <p className="ui-text-muted glass-inset rounded-xl px-2.5 py-1.5 text-[11px]">
                          {repair && (
                            <span>
                              Repair retry: {repair.original_model} → {repair.repair_model}
                            </span>
                          )}
                          {repair && breakdown && breakdown.length > 0 && ' · '}
                          {breakdown && breakdown.length > 0 && (
                            <span className="tabular-nums">
                              {breakdown
                                .map(
                                  (e) =>
                                    `${e.model} (${e.role}): ${formatTokenUsageSummary({
                                      tokensIn: e.tokens_in,
                                      tokensOut: e.tokens_out,
                                      tokensThinking: e.tokens_thinking,
                                    })}`
                                )
                                .join(' · ')}
                            </span>
                          )}
                        </p>
                      );
                    })()}

                    {structured?.output ? (
                      <div className="space-y-3 text-sm">
                        {structured.output.agreements.length > 0 && (
                          <div>
                            <p className="text-xs font-semibold text-[var(--ok-text)]">
                              Agreements
                            </p>
                            <ul className="ui-text-secondary mt-1 space-y-1">
                              {structured.output.agreements.map((a, idx) => (
                                <li key={idx}>
                                  <span className="ui-text font-mono text-xs font-semibold">
                                    [{a.ref}]
                                  </span>{' '}
                                  <MarkdownContent inline text={a.note || 'Agreed'} />
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {structured.output.objections.length > 0 && (
                          <div className="space-y-2">
                            <p className="text-xs font-semibold text-[var(--danger-text)]">
                              Concerns
                            </p>
                            {structured.output.objections.map((o, idx) => (
                              <div key={idx} className="glass-inset space-y-1 rounded-xl p-3 text-xs">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span
                                    className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold uppercase ${severityBadgeClasses(o.severity)}`}
                                  >
                                    {o.severity}
                                  </span>
                                  <span className="ui-text-muted font-mono">
                                    about: {o.target}
                                  </span>
                                  {o.repeats && (
                                    <span className="font-mono text-[var(--warn-text)]">
                                      repeats: {o.repeats}
                                    </span>
                                  )}
                                </div>
                                <div className="ui-text text-sm">
                                  <MarkdownContent inline text={o.text} />
                                </div>
                                <p className="ui-text-secondary">
                                  <strong className="font-semibold">Why:</strong>{' '}
                                  <MarkdownContent inline text={o.evidence} />
                                </p>
                                <p className="ui-text-secondary">
                                  <strong className="font-semibold">Suggested fix:</strong>{' '}
                                  <MarkdownContent inline text={o.fix} />
                                </p>
                              </div>
                            ))}
                          </div>
                        )}

                        {structured.output.proposals.length > 0 && (
                          <div>
                            <p className="ui-text-accent text-xs font-semibold">Suggestions</p>
                            <ul className="ui-text-secondary mt-1 space-y-1.5">
                              {structured.output.proposals.map((p, idx) => (
                                <li key={idx}>
                                  <p>
                                    <MarkdownContent inline text={p.text} />{' '}
                                    {p.revises && (
                                      <span className="ui-text-muted font-mono text-xs">
                                        (updates {p.revises})
                                      </span>
                                    )}
                                  </p>
                                  {p.rationale && (
                                    <p className="ui-text-muted text-xs">
                                      Reason: <MarkdownContent inline text={p.rationale} />
                                    </p>
                                  )}
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {structured.output.position_changes.length > 0 && (
                          <div>
                            <p className="ui-text-muted text-xs font-semibold">Changed views</p>
                            <ul className="ui-text-secondary mt-1 space-y-1 text-xs">
                              {structured.output.position_changes.map((pc, idx) => (
                                <li key={idx}>
                                  <span className="ui-text font-mono font-semibold">[{pc.ref}]</span>{' '}
                                  <span className="capitalize">{pc.change}</span>
                                  {pc.note ? (
                                    <>
                                      {' '}
                                      — <MarkdownContent inline text={pc.note} />
                                    </>
                                  ) : (
                                    ''
                                  )}
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {structured.output.sign_off && (() => {
                          const conflictIds =
                            structured.output.sign_off.verdict === 'approve' &&
                            msg.round !== null &&
                            msg.author_agent_id
                              ? getOpenAuthorObjectionIdsForRound(
                                  ledger,
                                  msg.author_agent_id,
                                  msg.round
                                )
                              : [];
                          return (
                            <div className="glass-inset flex flex-wrap items-baseline gap-2 rounded-xl px-3 py-2 text-xs">
                              <span className="section-label-heading ui-text-muted font-semibold uppercase tracking-wide text-[10px]">
                                Sign-off
                              </span>
                              <span
                                className={`font-semibold ${
                                  structured.output.sign_off.verdict === 'approve'
                                    ? 'text-[var(--ok-text)]'
                                    : 'text-[var(--danger-text)]'
                                }`}
                              >
                                {structured.output.sign_off.verdict === 'approve'
                                  ? 'Approve'
                                  : 'Object'}
                              </span>
                              {conflictIds.length > 0 && (
                                <span className="font-medium text-[var(--warn-text)]">
                                  (sign-off conflicts with own open objection {conflictIds.join(', ')})
                                </span>
                              )}
                              {structured.output.sign_off.note && (
                                <span className="ui-text-secondary">
                                  — <MarkdownContent inline text={structured.output.sign_off.note} />
                                </span>
                              )}
                            </div>
                          );
                        })()}
                        {structured.output.warnings && structured.output.warnings.length > 0 && (
                          <div className="text-xs text-[var(--warn-text)]">
                            {structured.output.warnings.join(' · ')}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="ui-text-secondary text-sm">
                        <MarkdownContent text={msg.content} />
                      </div>
                    )}

                    {msg.raw_response && (
                      <div className="glass-divider border-t pt-2">
                        <button
                          type="button"
                          onClick={() => onToggleRaw(msg.id)}
                          className="ui-text-muted hover:ui-text inline-flex items-center gap-1 text-xs font-medium"
                        >
                          {rawOpen ? (
                            <ChevronDown className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5" />
                          )}
                          <span>Original reply</span>
                        </button>
                        {rawOpen && (
                          <pre className="glass-inset ui-text-secondary mt-1.5 overflow-x-auto rounded-xl p-2.5 font-mono text-xs">
                            {msg.raw_response}
                          </pre>
                        )}
                      </div>
                    )}
                  </TiltCard>
                );
              })}
            </div>
            );
          })}
          <div ref={bottomRef} aria-hidden="true" />
        </div>
      )}

      {showJumpToLatest && totalMessageCount > 0 && (
        <div className="sticky bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-20 flex justify-center px-2 md:bottom-3">
          <button
            type="button"
            onClick={handleJumpToLatest}
            className="btn-primary inline-flex min-h-[42px] max-w-full items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-medium shadow-lg md:min-h-0"
          >
            <ArrowDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">Jump to latest</span>
          </button>
        </div>
      )}
    </section>
  );
}
