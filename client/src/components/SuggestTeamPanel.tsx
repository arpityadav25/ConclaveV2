import React, { useEffect, useRef, useState } from 'react';
import { Check, Sparkles, X } from '@/components/icons';
import type { TagRecord, TeamSuggestionAgent, TeamSuggestionDraft } from '@/db/types';
import { MAX_SECONDARY_TAGS } from '@/agents/prompt';
import {
  applyApprovedSuggestions,
  clearSuggestionDraft,
  getLatestProjectRequirements,
  loadSuggestionDraft,
  saveSuggestionDraft,
  suggestTeamWithOrchestrator,
  validateApprovedSuggestions,
} from '@/agents/suggestions';
import { previewApplySlotsToProject, type SlotApplyPlan } from '@/presets';
import { humanizeErrorMessage } from '@/providers';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { LoadingBlock, LoadingButton } from '@/components/Loading';
import { TiltCard } from '@/components/TiltCard';

interface SuggestTeamPanelProps {
  projectId: string;
  tags: TagRecord[];
  collabTestMode: boolean;
  hasOrchestratorModel: boolean;
  onApplied: () => Promise<void>;
}

export function SuggestTeamPanel({
  projectId,
  tags,
  collabTestMode,
  hasOrchestratorModel,
  onApplied,
}: SuggestTeamPanelProps) {
  const [hasRequirements, setHasRequirements] = useState(false);
  const [draft, setDraft] = useState<TeamSuggestionDraft | null>(null);
  const [suggesting, setSuggesting] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [applyPlan, setApplyPlan] = useState<SlotApplyPlan | null>(null);
  const [previewingApply, setPreviewingApply] = useState(false);
  const [applying, setApplying] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const mountedRef = useRef(true);
  const activeProjectIdRef = useRef(projectId);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  useEffect(() => {
    activeProjectIdRef.current = projectId;
    abortRef.current?.abort();
    abortRef.current = null;
    setSuggesting(false);
    setCancelling(false);
    setStatusMsg('');
    let cancelled = false;
    setFeedback(null);
    setApplyPlan(null);
    void Promise.all([
      getLatestProjectRequirements(projectId),
      loadSuggestionDraft(projectId),
    ]).then(([req, savedDraft]) => {
      if (cancelled || !mountedRef.current) return;
      setHasRequirements(Boolean(req));
      setDraft(savedDraft);
    });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const disabledReason = !hasRequirements
    ? 'Create or approve your project requirements first to get team suggestions.'
    : !collabTestMode && !hasOrchestratorModel
      ? 'Pick a model for the Orchestrator first (or turn on practice mode in Settings).'
      : null;

  function handleCancelSuggest() {
    if (!abortRef.current || cancelling) return;
    setCancelling(true);
    setStatusMsg('Cancelling suggestions...');
    abortRef.current.abort();
  }

  async function handleSuggest() {
    if (suggesting || disabledReason) return;
    const pid = projectId;
    const controller = new AbortController();
    abortRef.current = controller;
    setCancelling(false);
    setSuggesting(true);
    setFeedback(null);
    setStatusMsg('Drafting team suggestions...');
    try {
      const nextDraft = await suggestTeamWithOrchestrator(pid, {
        signal: controller.signal,
        onStatus: (m) => {
          if (mountedRef.current && activeProjectIdRef.current === pid) {
            setStatusMsg(m);
          }
        },
      });
      if (!mountedRef.current || activeProjectIdRef.current !== pid) return;
      setDraft(nextDraft);
      setFeedback({
        tone: 'ok',
        text: `Suggested ${nextDraft.agents.length} team roles from requirements v${nextDraft.requirements_version}. Review or adjust them before applying.`,
      });
    } catch (err) {
      if (!mountedRef.current || activeProjectIdRef.current !== pid) return;
      setFeedback({
        tone: 'error',
        text: controller.signal.aborted
          ? 'Team suggestion cancelled.'
          : humanizeErrorMessage(err, 'Could not suggest a team right now. Please try again.'),
      });
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (mountedRef.current && activeProjectIdRef.current === pid) {
        setSuggesting(false);
        setCancelling(false);
        setStatusMsg('');
      }
    }
  }

  async function updateDraftAgent(agentId: string, patch: Partial<TeamSuggestionAgent>) {
    if (!draft) return;
    const nextDraft: TeamSuggestionDraft = {
      ...draft,
      agents: draft.agents.map((a) => (a.id === agentId ? { ...a, ...patch } : a)),
    };
    setDraft(nextDraft);
    await saveSuggestionDraft(nextDraft);
  }

  async function handleToggleSecondary(agent: TeamSuggestionAgent, tagId: string) {
    if (!tagId) return;
    if (agent.secondary_tags.includes(tagId)) {
      await updateDraftAgent(agent.id, {
        secondary_tags: agent.secondary_tags.filter((id) => id !== tagId),
      });
      return;
    }
    if (agent.secondary_tags.length >= MAX_SECONDARY_TAGS || tagId === agent.primary_tag) return;
    await updateDraftAgent(agent.id, {
      secondary_tags: [...agent.secondary_tags, tagId],
    });
  }

  async function handleDismissDraft() {
    await clearSuggestionDraft(projectId);
    setDraft(null);
    setFeedback(null);
  }

  const approvedAgents = draft?.agents.filter((a) => a.approved && !a.rejected) ?? [];

  async function handleRequestApply() {
    if (!draft || previewingApply) return;
    const checked = validateApprovedSuggestions(draft.agents);
    if (!checked.ok) {
      setFeedback({
        tone: 'error',
        text: humanizeErrorMessage(checked.errors.join(' '), 'Please review the selected roles.'),
      });
      return;
    }
    const pid = projectId;
    setFeedback(null);
    setPreviewingApply(true);
    try {
      const plan = await previewApplySlotsToProject(pid, checked.slots);
      if (mountedRef.current && activeProjectIdRef.current === pid) {
        setApplyPlan(plan);
      }
    } catch (err) {
      if (mountedRef.current && activeProjectIdRef.current === pid) {
        setFeedback({
          tone: 'error',
          text: humanizeErrorMessage(err, 'Could not prepare the team preview.'),
        });
      }
    } finally {
      if (mountedRef.current && activeProjectIdRef.current === pid) {
        setPreviewingApply(false);
      }
    }
  }

  async function handleConfirmApply() {
    if (!draft || approvedAgents.length === 0) return;
    setApplying(true);
    setFeedback(null);
    try {
      const res = await applyApprovedSuggestions(projectId, draft.agents);
      setApplyPlan(null);
      setDraft(null);
      await onApplied();
      const warnings = [
        ...res.missingTagWarnings,
        ...(res.teamSizeWarning ? [res.teamSizeWarning] : []),
      ];
      const warningText = warnings.length > 0 ? ` Notes: ${warnings.join(' ')}` : '';
      setFeedback({
        tone: 'ok',
        text: `Updated ${res.appliedCount} team member(s). Your assigned models and backups were kept.${warningText}`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: humanizeErrorMessage(err, 'Could not apply these team suggestions.'),
      });
    } finally {
      setApplying(false);
    }
  }

  return (
    <>
    <TiltCard as="section" maxTilt={3.5} flattenOnFocus className="glass-panel space-y-3 rounded-2xl p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="ui-text text-sm font-semibold">Suggested team</h2>
          <p className="ui-text-muted text-xs">
            {disabledReason
              ? disabledReason
              : 'Let the Orchestrator propose roles based on your latest requirements. Nothing changes until you approve.'}
          </p>
        </div>

        <LoadingButton
          type="button"
          loading={suggesting}
          loadingLabel="Suggesting..."
          idleIcon={<Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
          disabled={Boolean(disabledReason)}
          title={disabledReason ?? 'Ask the Orchestrator to suggest team roles'}
          onClick={() => void handleSuggest()}
          className="btn-soft inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
        >
          Suggest team
        </LoadingButton>
      </div>

      {suggesting && (
        <LoadingBlock
          label={statusMsg || 'Drafting team suggestions...'}
          size="sm"
          variant="inset"
          showStillWorking
          onCancel={handleCancelSuggest}
          cancelling={cancelling}
        />
      )}

      {feedback && (
        <div
          role={feedback.tone === 'error' ? 'alert' : 'status'}
          className={`rounded-xl px-3 py-2 text-xs ${
            feedback.tone === 'error' ? 'notice-error' : 'notice-ok'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {draft && (
        <div className="glass-divider space-y-3 border-t pt-3">
          <div className="ui-text-muted flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>
              Draft from requirements v{draft.requirements_version} · model:{' '}
              <span className="ui-text font-medium">{draft.model_used}</span>
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleDismissDraft()}
                className="btn-secondary rounded-lg px-2.5 py-1 text-xs font-medium"
              >
                Dismiss
              </button>
              <LoadingButton
                type="button"
                loading={previewingApply}
                loadingLabel="Checking..."
                idleIcon={<Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                disabled={approvedAgents.length === 0 || applying}
                onClick={() => void handleRequestApply()}
                className="btn-primary inline-flex items-center gap-1 rounded-lg px-3 py-1 text-xs font-medium disabled:opacity-50"
              >
                {`Apply approved (${approvedAgents.length})`}
              </LoadingButton>
            </div>
          </div>

          {draft.notes && (
            <p className="glass-inset ui-text-secondary rounded-xl px-3 py-2 text-xs">
              {draft.notes}
            </p>
          )}

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {draft.agents.map((agent) => (
              <TiltCard
                key={agent.id}
                maxTilt={5}
                liftPx={3}
                flattenOnFocus
                className={`glass-inset space-y-2 rounded-xl p-3 text-xs ${
                  agent.rejected ? 'opacity-55' : ''
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <input
                    type="text"
                    aria-label="Suggested agent name"
                    value={agent.name}
                    disabled={agent.rejected}
                    onChange={(e) => void updateDraftAgent(agent.id, { name: e.target.value })}
                    className="glass-input flex-1 rounded-lg px-2 py-1 text-xs font-medium"
                  />
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        void updateDraftAgent(agent.id, { approved: true, rejected: false })
                      }
                      aria-label={`Approve ${agent.name}`}
                      className={`rounded-lg px-2 py-1 text-[11px] font-medium transition-colors ${
                        agent.approved && !agent.rejected ? 'notice-ok' : 'btn-secondary'
                      }`}
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void updateDraftAgent(agent.id, { approved: false, rejected: true })
                      }
                      aria-label={`Reject ${agent.name}`}
                      className={`rounded-lg px-2 py-1 text-[11px] font-medium transition-colors ${
                        agent.rejected ? 'notice-error' : 'btn-secondary'
                      }`}
                    >
                      Skip
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <select
                    aria-label={`Primary tag for ${agent.name}`}
                    disabled={agent.rejected}
                    value={agent.primary_tag}
                    onChange={(e) => {
                      const nextPrimary = e.target.value;
                      void updateDraftAgent(agent.id, {
                        primary_tag: nextPrimary,
                        secondary_tags: agent.secondary_tags.filter((id) => id !== nextPrimary),
                      });
                    }}
                    className="glass-input rounded-lg px-2 py-1 text-xs"
                  >
                    {tags.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label={`Add secondary tag for ${agent.name}`}
                    disabled={agent.rejected || agent.secondary_tags.length >= MAX_SECONDARY_TAGS}
                    value=""
                    onChange={(e) => void handleToggleSecondary(agent, e.target.value)}
                    className="glass-input rounded-lg px-2 py-1 text-xs disabled:opacity-50"
                  >
                    <option value="">
                      {agent.secondary_tags.length >= MAX_SECONDARY_TAGS
                        ? 'Max 2 extra roles'
                        : 'Add extra role...'}
                    </option>
                    {tags
                      .filter(
                        (t) => t.id !== agent.primary_tag && !agent.secondary_tags.includes(t.id)
                      )
                      .map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                  </select>
                </div>

                {agent.secondary_tags.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {agent.secondary_tags.map((secId) => (
                      <span
                        key={secId}
                        className="btn-secondary inline-flex items-center gap-1 rounded-lg px-1.5 py-0.5 text-[11px]"
                      >
                        <span>{tags.find((t) => t.id === secId)?.name ?? secId}</span>
                        {!agent.rejected && (
                          <button
                            type="button"
                            onClick={() => void handleToggleSecondary(agent, secId)}
                            aria-label={`Remove ${secId}`}
                            className="ui-text-muted hover:text-[var(--danger-text)]"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        )}
                      </span>
                    ))}
                  </div>
                )}

                <p className="ui-text-muted text-[11px]">{agent.why}</p>
              </TiltCard>
            ))}
          </div>
        </div>
      )}
    </TiltCard>

      <ConfirmDialog
        open={Boolean(applyPlan)}
        title="Apply approved team?"
        description="This updates your team member names and role tags. Assigned models and backups will stay the same."
        details={
          applyPlan
            ? [
                ...applyPlan.overwriteSummary,
                ...(approvedAgents.length < 2
                  ? ['Note: Only 1 member is approved. You need at least 2 ready members to start a review.']
                  : []),
                ...(applyPlan.missingTagWarnings.length > 0
                  ? applyPlan.missingTagWarnings.map((w) => `Note: ${w}`)
                  : []),
              ]
            : undefined
        }
        confirmLabel="Apply approved"
        busy={applying}
        onConfirm={() => void handleConfirmApply()}
        onCancel={() => setApplyPlan(null)}
      />
    </>
  );
}
