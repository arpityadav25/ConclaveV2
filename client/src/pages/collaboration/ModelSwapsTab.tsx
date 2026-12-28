import React, { useMemo, useState } from 'react';
import type { ModelSwapRecord } from '@/db/types';
import { LoadingBlock } from '@/components/Loading';
import { TiltCard } from '@/components/TiltCard';

export interface ModelSwapsTabProps {
  swaps: ModelSwapRecord[];
  loading: boolean;
}

const REASON_LABELS: Record<ModelSwapRecord['reason'], string> = {
  quota_exhausted: 'Limit reached',
  rate_limit: 'Cooling down',
  auth_error: 'Key issue',
  network_error: 'Connection issue',
  manual: 'Switched manually',
};

const STEP_LABELS: Record<ModelSwapRecord['step'], string> = {
  agent_turn: 'Team turn',
  orchestrator_update: 'Summary update',
  orchestrator_chat: 'Orchestrator chat',
  final_output: 'Final plan',
  tag_suggestions: 'Team suggestions',
  manual: 'Manual',
};

function reasonToneClasses(reason: ModelSwapRecord['reason']): string {
  switch (reason) {
    case 'quota_exhausted':
    case 'rate_limit':
      return 'notice-warn';
    case 'auth_error':
    case 'network_error':
      return 'notice-error';
    default:
      return 'glass-inset ui-text-secondary';
  }
}

function formatSwapTime(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function ModelSwapsTab({ swaps, loading }: ModelSwapsTabProps) {
  const [agentFilter, setAgentFilter] = useState<string>('all');

  const agentOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of swaps) {
      if (!map.has(s.agent_id)) {
        map.set(s.agent_id, s.agent_name);
      }
    }
    return Array.from(map.entries()).sort((a, b) => a[1].localeCompare(b[1]));
  }, [swaps]);

  const effectiveAgentFilter =
    agentFilter === 'all' || agentOptions.some(([id]) => id === agentFilter)
      ? agentFilter
      : 'all';

  const filteredSwaps = useMemo(() => {
    const list =
      effectiveAgentFilter === 'all'
        ? swaps
        : swaps.filter((s) => s.agent_id === effectiveAgentFilter);
    return [...list].sort((a, b) => b.at - a.at);
  }, [swaps, effectiveAgentFilter]);

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <select
          aria-label="Filter model swaps by agent"
          value={effectiveAgentFilter}
          onChange={(e) => setAgentFilter(e.target.value)}
          className="glass-input rounded-xl px-2.5 py-1.5 text-xs"
        >
          <option value="all">Everyone</option>
          {agentOptions.map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>

        <span className="ui-text-muted tabular-nums text-xs">
          {filteredSwaps.length} swap{filteredSwaps.length === 1 ? '' : 's'}
        </span>
      </div>

      {loading ? (
        <LoadingBlock label="Loading swap log..." size="md" variant="inset" />
      ) : filteredSwaps.length === 0 ? (
        <TiltCard maxTilt={4} className="glass-panel rounded-2xl border-dashed p-10 text-center">
          <p className="ui-text text-base font-medium">No model swaps yet</p>
          <p className="ui-text-muted mt-1 text-sm">
            Whenever a backup model steps in or you switch models manually, it will be logged here.
          </p>
        </TiltCard>
      ) : (
        <TiltCard maxTilt={2.5} liftPx={2} scaleOnHover={1.004} className="glass-panel rounded-2xl">
          <div className="overflow-x-auto rounded-2xl">
          <table className="min-w-full divide-y divide-[var(--glass-border)] text-left text-xs">
            <thead className="glass-inset ui-text-muted text-[11px] font-semibold uppercase tracking-wide">
              <tr>
                <th scope="col" className="whitespace-nowrap px-3.5 py-2.5">
                  Time
                </th>
                <th scope="col" className="whitespace-nowrap px-3.5 py-2.5">
                  Member
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  From
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  To
                </th>
                <th scope="col" className="whitespace-nowrap px-3.5 py-2.5">
                  Reason
                </th>
                <th scope="col" className="whitespace-nowrap px-3.5 py-2.5">
                  Round
                </th>
                <th scope="col" className="whitespace-nowrap px-3.5 py-2.5">
                  Step
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  Handoff size
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--glass-border)]">
              {filteredSwaps.map((swap) => (
                <tr
                  key={swap.id}
                  className="ui-text-secondary align-top hover:bg-[var(--glass-hover-bg)]"
                >
                  <td className="ui-text-muted whitespace-nowrap px-3.5 py-3 tabular-nums">
                    {formatSwapTime(swap.at)}
                  </td>
                  <td className="ui-text whitespace-nowrap px-3.5 py-3 font-medium">
                    {swap.agent_name}
                  </td>
                  <td className="px-3.5 py-3">{swap.from_model_name}</td>
                  <td className="ui-text px-3.5 py-3 font-medium">{swap.to_model_name}</td>
                  <td className="px-3.5 py-3">
                    <span
                      className={`inline-block whitespace-nowrap rounded-md px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${reasonToneClasses(swap.reason)}`}
                    >
                      {REASON_LABELS[swap.reason]}
                    </span>
                    {swap.detail && (
                      <p className="ui-text-muted mt-1 max-w-xs break-words text-[11px] leading-snug">
                        {swap.detail}
                      </p>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3.5 py-3 tabular-nums">
                    {swap.round !== null ? `R${swap.round}` : 'Chat'}
                  </td>
                  <td className="whitespace-nowrap px-3.5 py-3">{STEP_LABELS[swap.step]}</td>
                  <td className="ui-text-muted px-3.5 py-3 text-[11px]">
                    {swap.brief ? (
                      <div className="space-y-0.5">
                        <p className="ui-text-secondary font-mono tabular-nums">
                          ~{swap.brief.estimated_tokens.toLocaleString()} /{' '}
                          {swap.brief.context_window.toLocaleString()} tok
                        </p>
                        {swap.brief.trimmed_sections.length > 0 ? (
                          <p>Shortened: {swap.brief.trimmed_sections.join(', ')}</p>
                        ) : (
                          <p className="opacity-75">Full brief kept</p>
                        )}
                      </div>
                    ) : (
                      <span className="opacity-60">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </TiltCard>
      )}
    </section>
  );
}
