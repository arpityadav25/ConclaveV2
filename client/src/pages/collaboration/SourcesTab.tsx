import React, { useMemo, useState } from 'react';
import { ExternalLink, Globe, Search } from '@/components/icons';
import type { ResearchSourceRecord } from '@/db/types';
import { sanitizeResearchUrl } from '@/engine';
import { LoadingBlock } from '@/components/Loading';
import { TiltCard } from '@/components/TiltCard';

export interface SourcesTabProps {
  sources: ResearchSourceRecord[];
  researchEnabled: boolean;
  searchesUsed: number;
  maxSearches: number;
  claimsAuditSearchesUsed?: number;
  claimsAuditSourcesMissing?: boolean;
  researchDisabledReason?: string | null;
  loading?: boolean;
}

function formatSourceTime(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function SourcesTab({
  sources,
  researchEnabled,
  searchesUsed,
  maxSearches,
  claimsAuditSearchesUsed = 0,
  claimsAuditSourcesMissing = false,
  researchDisabledReason = null,
  loading = false,
}: SourcesTabProps) {
  const [roundFilter, setRoundFilter] = useState<string>('all');

  const hasAuditSources = useMemo(
    () => sources.some((s) => s.source_origin === 'claims_audit'),
    [sources]
  );

  const roundNumbers = useMemo(() => {
    const nums = new Set<number>();
    for (const s of sources) {
      if (s.source_origin === 'claims_audit') continue;
      if (typeof s.round === 'number' && Number.isFinite(s.round)) {
        nums.add(s.round);
      }
    }
    return Array.from(nums).sort((a, b) => a - b);
  }, [sources]);

  const effectiveRoundFilter =
    roundFilter === 'all' ||
    (roundFilter === 'claims_audit' && hasAuditSources) ||
    roundNumbers.includes(Number(roundFilter))
      ? roundFilter
      : 'all';

  const filteredSources = useMemo(() => {
    if (effectiveRoundFilter === 'all') return sources;
    if (effectiveRoundFilter === 'claims_audit') {
      return sources.filter((s) => s.source_origin === 'claims_audit');
    }
    return sources.filter(
      (s) => s.source_origin !== 'claims_audit' && String(s.round ?? 'none') === effectiveRoundFilter
    );
  }, [sources, effectiveRoundFilter]);

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {(roundNumbers.length > 0 || hasAuditSources) && (
            <select
              aria-label="Filter sources by round"
              value={effectiveRoundFilter}
              onChange={(e) => setRoundFilter(e.target.value)}
              className="glass-input rounded-xl px-2.5 py-1.5 text-xs"
            >
              <option value="all">All sources ({sources.length})</option>
              {roundNumbers.map((num) => (
                <option key={num} value={String(num)}>
                  Round {num}
                </option>
              ))}
              {hasAuditSources && (
                <option value="claims_audit">Claims audit</option>
              )}
            </select>
          )}
          <span className="ui-text-secondary inline-flex items-center gap-1.5 text-xs font-medium">
            <Globe className="ui-text-accent h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>
              {researchEnabled
                ? `Live research active · ${searchesUsed} / ${maxSearches} searches used`
                : 'Live research off for this run'}
              {claimsAuditSearchesUsed > 0 ? ` · +${claimsAuditSearchesUsed} claims check` : ''}
            </span>
          </span>
        </div>

        <span className="ui-text-muted tabular-nums text-xs">
          {filteredSources.length} source{filteredSources.length === 1 ? '' : 's'}
        </span>
      </div>

      {researchDisabledReason && (
        <div role="status" className="notice-warn rounded-xl px-3 py-2 text-xs leading-relaxed">
          Web research disabled for the rest of this run: {researchDisabledReason}
        </div>
      )}

      {claimsAuditSourcesMissing && (
        <div role="status" className="notice-warn rounded-xl px-3 py-2 text-xs leading-relaxed">
          No sources were saved from this run&rsquo;s {claimsAuditSearchesUsed} claims-audit web check{claimsAuditSearchesUsed === 1 ? '' : 's'} (it may have run before claims-check sources were saved, or returned no results). Re-run Claims Audit in the Final plan tab to save and list them here.
        </div>
      )}

      {loading ? (
        <LoadingBlock label="Loading retrieved sources..." size="md" variant="inset" />
      ) : filteredSources.length === 0 ? (
        <TiltCard maxTilt={4} className="glass-panel rounded-2xl border-dashed p-10 text-center">
          <p className="ui-text text-base font-medium">
            {claimsAuditSourcesMissing
              ? 'Claims-audit sources were not saved'
              : researchEnabled
                ? 'No external sources fetched yet'
                : 'Web research was not enabled'}
          </p>
          <p className="ui-text-muted mx-auto mt-1 max-w-lg text-sm">
            {claimsAuditSourcesMissing
              ? 'Re-run Claims Audit in the Final plan tab to save and list those web-check sources here.'
              : researchEnabled
                ? 'When team members request web searches or reference page lookups during their turns, every sanitized source snippet and URL appears here.'
                : 'Turn on Web research in Before you start before running a team review so permitted specialists can ground quantitative claims and references.'}
          </p>
        </TiltCard>
      ) : (
        <ul className="space-y-3">
          {filteredSources.map((source) => {
            const safeUrl = sanitizeResearchUrl(source.url);
            return (
              <TiltCard
                as="li"
                key={source.id}
                maxTilt={4}
                className="glass-panel space-y-2 rounded-2xl p-4 text-xs leading-relaxed"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="ui-text rounded-md bg-[var(--glass-hover-bg)] px-2 py-0.5 font-mono text-[11px] font-semibold">
                      {source.id}
                    </span>
                    <span className="notice-info inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium">
                      {source.action === 'fetch_page' ? (
                        <Globe className="h-3 w-3" aria-hidden="true" />
                      ) : (
                        <Search className="h-3 w-3" aria-hidden="true" />
                      )}
                      {source.action === 'fetch_page' ? 'Fetched page' : 'Web search'}
                    </span>
                    {source.source_origin === 'claims_audit' ? (
                      <span className="glass-inset ui-text-secondary rounded-md px-2 py-0.5 text-[11px]">
                        Claims audit
                      </span>
                    ) : (
                      typeof source.round === 'number' && (
                        <span className="glass-inset ui-text-secondary rounded-md px-2 py-0.5 text-[11px] tabular-nums">
                          Round {source.round}
                        </span>
                      )
                    )}
                    <span className="ui-text-muted text-[11px]">
                      via {source.provider}
                    </span>
                  </div>

                  <div className="ui-text-muted flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]">
                    {source.requested_by_name && (
                      <span>Requested by {source.requested_by_name}</span>
                    )}
                    <span className="tabular-nums">{formatSourceTime(source.retrieved_at)}</span>
                  </div>
                </div>

                {source.query && (
                  <p className="ui-text-muted text-[11px]">
                    Query: <span className="ui-text-secondary font-medium">&ldquo;{source.query}&rdquo;</span>
                  </p>
                )}

                <div>
                  {safeUrl ? (
                    <a
                      href={safeUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="ui-text-accent inline-flex items-center gap-1 text-sm font-semibold hover:underline break-all"
                    >
                      <span>{source.title || source.domain || safeUrl}</span>
                      <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    </a>
                  ) : (
                    <span className="ui-text text-sm font-semibold break-words">
                      {source.title || source.domain || 'External source'}
                    </span>
                  )}
                  <p className="ui-text-muted mt-0.5 font-mono text-[11px] break-all">
                    {safeUrl ?? source.domain}
                  </p>
                </div>

                {source.snippet && (
                  <p className="glass-inset ui-text-secondary rounded-xl p-3 text-xs leading-relaxed break-words">
                    {source.snippet}
                  </p>
                )}
              </TiltCard>
            );
          })}
        </ul>
      )}
    </section>
  );
}
