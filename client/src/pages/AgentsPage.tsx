import React, { Suspense, lazy, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Plus, Send, Trash2, X } from '@/components/icons';
import type {
  AgentRecord,
  AgentResearchPermission,
  ModelRecord,
  ProjectRecord,
  TagRecord,
  TeamPresetRecord,
} from '@/db/types';
import {
  MAX_AGENTS_PER_PROJECT,
  MAX_SECONDARY_TAGS,
  addAgentToProject,
  buildSystemPrompt,
  changeAgentModel,
  removeAgent,
  updateAgent,
} from '@/agents';
import { isAgentResearchAllowed } from '@/engine/research';
import {
  callModel,
  formatLocalResetTime,
  humanizeErrorMessage,
  isModelNonChat,
  isModelUsable,
  type CallModelResult,
} from '@/providers';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { TeamPresetsSection } from '@/components/TeamPresetsSection';
import { LoadingBlock, LoadingButton } from '@/components/Loading';
import { TiltCard } from '@/components/TiltCard';

const SuggestTeamPanel = lazy(() =>
  import('@/components/SuggestTeamPanel').then((m) => ({ default: m.SuggestTeamPanel }))
);

interface AgentsPageProps {
  project: ProjectRecord | null;
  agents: AgentRecord[];
  models: ModelRecord[];
  tags: TagRecord[];
  teamPresets: TeamPresetRecord[];
  collabTestMode: boolean;
  agentRules: string;
  orchestratorPrompt: string;
  onRefresh: () => Promise<void>;
  onCreateFirstProject: (name: string) => Promise<void>;
}

interface SlotCardProps {
  agent: AgentRecord;
  models: ModelRecord[];
  tags: TagRecord[];
  tagsById: Map<string, TagRecord>;
  agentRules: string;
  orchestratorPrompt: string;
  onUpdate: (
    agentId: string,
    patch: {
      name?: string;
      primary_tag?: string | null;
      secondary_tags?: string[];
      model_id?: string | null;
      fallback_model_ids?: string[];
      fallback_mode?: 'manual' | 'all_models';
      research_permission?: AgentResearchPermission;
    }
  ) => Promise<void>;
  onChangePrimaryModel: (agentId: string, modelId: string | null) => Promise<void>;
  onRequestRemove?: (agent: AgentRecord) => void;
  onModelCalled: () => Promise<void>;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
}

function SlotCard({
  agent,
  models,
  tags,
  tagsById,
  agentRules,
  orchestratorPrompt,
  onUpdate,
  onChangePrimaryModel,
  onRequestRemove,
  onModelCalled,
  collapsed = false,
  onToggleCollapse,
}: SlotCardProps) {
  const isOrchestrator = agent.kind === 'orchestrator';
  const [nameDraft, setNameDraft] = useState(agent.name);
  const [promptOpen, setPromptOpen] = useState(false);
  const [tagError, setTagError] = useState<string | null>(null);
  const [question, setQuestion] = useState('');
  const [testing, setTesting] = useState(false);
  const [cancellingTest, setCancellingTest] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<CallModelResult | null>(null);
  const testAbortRef = React.useRef<AbortController | null>(null);
  const mountedRef = React.useRef(true);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      testAbortRef.current?.abort();
      testAbortRef.current = null;
    };
  }, []);

  // Sync draft when agent switches project or updates externally
  React.useEffect(() => {
    setNameDraft(agent.name);
  }, [agent.id, agent.name]);

  const assembledPrompt = useMemo(
    () => buildSystemPrompt(agent, tagsById, agentRules, orchestratorPrompt),
    [agent, tagsById, agentRules, orchestratorPrompt]
  );

  const activeModels = models.filter((m) => isModelUsable(m));
  const assignedModel = models.find((m) => m.id === agent.model_id) ?? null;
  const assignedUnavailable = assignedModel && !isModelUsable(assignedModel);
  const modelsById = useMemo(() => new Map(models.map((m) => [m.id, m])), [models]);
  const fallbackIds = useMemo(() => agent.fallback_model_ids ?? [], [agent.fallback_model_ids]);
  const availableFallbackModels = useMemo(
    () => models.filter((m) => m.id !== agent.model_id && !fallbackIds.includes(m.id)),
    [models, agent.model_id, fallbackIds]
  );

  async function handleAddFallback(modelId: string) {
    if (!modelId || modelId === agent.model_id || fallbackIds.includes(modelId)) return;
    await onUpdate(agent.id, { fallback_model_ids: [...fallbackIds, modelId] });
  }

  async function handleRemoveFallback(modelId: string) {
    await onUpdate(agent.id, {
      fallback_model_ids: fallbackIds.filter((id) => id !== modelId),
    });
  }

  async function handleMoveFallback(index: number, direction: -1 | 1) {
    const target = index + direction;
    if (target < 0 || target >= fallbackIds.length) return;
    const next = [...fallbackIds];
    [next[index], next[target]] = [next[target], next[index]];
    await onUpdate(agent.id, { fallback_model_ids: next });
  }

  function modelStatusHint(model: ModelRecord | undefined): string | null {
    if (!model) return 'Removed from models';
    if (isModelNonChat(model)) return 'Not a chat model';
    if (model.disabled) return 'Disabled';
    if (isModelUsable(model)) return null;
    if (model.status === 'exhausted' && model.cooldown_until && model.cooldown_until > Date.now()) {
      return `Paused until ${formatLocalResetTime(model.cooldown_until)}`;
    }
    return model.status === 'error' || model.last_error?.trim() ? 'Check failed' : 'Unavailable';
  }

  const groupedTags = useMemo(() => {
    const groups = new Map<string, TagRecord[]>();
    for (const tag of tags) {
      const list = groups.get(tag.category) ?? [];
      list.push(tag);
      groups.set(tag.category, list);
    }
    return Array.from(groups.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [tags]);

  async function commitName() {
    const trimmed = nameDraft.trim();
    if (!trimmed) {
      setNameDraft(agent.name);
      return;
    }
    if (trimmed !== agent.name) {
      await onUpdate(agent.id, { name: trimmed });
    }
  }

  async function handlePrimaryTagChange(tagId: string) {
    setTagError(null);
    const nextPrimary = tagId || null;
    const nextSecondary = nextPrimary
      ? agent.secondary_tags.filter((id) => id !== nextPrimary)
      : agent.secondary_tags;
    await onUpdate(agent.id, {
      primary_tag: nextPrimary,
      secondary_tags: nextSecondary,
    });
  }

  async function handleAddSecondaryTag(tagId: string) {
    if (!tagId) return;
    setTagError(null);
    if (agent.secondary_tags.length >= MAX_SECONDARY_TAGS) {
      setTagError(`You can add up to ${MAX_SECONDARY_TAGS} secondary tags.`);
      return;
    }
    if (tagId === agent.primary_tag || agent.secondary_tags.includes(tagId)) {
      setTagError('That tag is already added to this agent.');
      return;
    }
    try {
      await onUpdate(agent.id, {
        secondary_tags: [...agent.secondary_tags, tagId],
      });
    } catch (err) {
      setTagError(humanizeErrorMessage(err instanceof Error ? err.message : null, 'Could not add that tag.'));
    }
  }

  async function handleRemoveSecondaryTag(tagId: string) {
    setTagError(null);
    await onUpdate(agent.id, {
      secondary_tags: agent.secondary_tags.filter((id) => id !== tagId),
    });
  }

  function handleCancelTest() {
    if (!testAbortRef.current || cancellingTest) return;
    setCancellingTest(true);
    setStatusMessage('Cancelling test...');
    testAbortRef.current.abort();
  }

  async function handleRunTest(e: React.FormEvent) {
    e.preventDefault();
    if (testing) return;
    if (!agent.model_id) {
      setTestResult({
        text: '',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        error: { type: 'bad_request', message: 'Pick a model first so this agent can reply.' },
        modelId: '',
        modelDisplayName: 'No model',
        latencyMs: 0,
      });
      return;
    }
    if (!question.trim()) return;

    const controller = new AbortController();
    testAbortRef.current = controller;
    setCancellingTest(false);
    setTesting(true);
    setStatusMessage('Sending test message...');
    setTestResult(null);
    try {
      const result = await callModel(
        agent.model_id,
        [
          { role: 'system', content: assembledPrompt },
          { role: 'user', content: question.trim() },
        ],
        {
          signal: controller.signal,
          onStatus: (msg) => {
            if (mountedRef.current) setStatusMessage(msg);
          },
        }
      );
      if (!mountedRef.current) return;
      setTestResult(result);
      await onModelCalled();
    } catch (err) {
      if (!mountedRef.current) return;
      setTestResult({
        text: '',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        error: {
          type: controller.signal.aborted ? 'bad_request' : 'network_error',
          message: controller.signal.aborted
            ? 'Test cancelled.'
            : humanizeErrorMessage(err, 'Could not complete the quick test.'),
        },
        modelId: agent.model_id,
        modelDisplayName: assignedModel?.display_name ?? agent.model_id,
        latencyMs: 0,
      });
    } finally {
      if (testAbortRef.current === controller) testAbortRef.current = null;
      if (mountedRef.current) {
        setTesting(false);
        setCancellingTest(false);
        setStatusMessage(null);
      }
    }
  }

  const slotTitleLabel = isOrchestrator ? 'Orchestrator · Lead coordinator' : `Team member ${agent.position}`;
  const primaryRoleName = agent.primary_tag
    ? tagsById.get(agent.primary_tag)?.name ?? agent.primary_tag
    : 'No main role';
  const assignedModelLabel = assignedModel
    ? `${assignedModel.display_name}`
    : 'No model';

  return (
    <TiltCard
      maxTilt={collapsed ? 5 : 2.2}
      liftPx={collapsed ? 4 : 2}
      scaleOnHover={collapsed ? 1.012 : 1.004}
      flattenOnFocus={!collapsed}
      role="region"
      aria-label={isOrchestrator ? 'Orchestrator slot' : `Agent slot: ${agent.name}`}
      className={`rounded-2xl ${collapsed ? 'px-5 py-3.5 sm:px-6' : 'p-5 sm:p-6'} ${
        isOrchestrator ? 'glass-panel-orchestrator' : 'glass-panel'
      }`}
    >
      {/* Top row: identity + model selector + optional remove */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className={collapsed ? 'flex-1' : 'flex-1 space-y-3.5'}>
          <div className="flex items-center justify-between gap-2">
            {onToggleCollapse ? (
              <button
                type="button"
                aria-expanded={!collapsed}
                onClick={onToggleCollapse}
                className="flex min-w-0 flex-1 items-center gap-2 text-left transition-colors hover:text-[var(--text-primary)]"
              >
                <ChevronRight
                  className="chevron-rotate h-4 w-4 shrink-0 ui-text-muted"
                  data-open={!collapsed}
                  aria-hidden="true"
                />
                <span className="min-w-0 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="text-xs font-medium ui-text-muted">
                    {slotTitleLabel}
                  </span>
                  {collapsed && (
                    <>
                      <span className="text-sm font-semibold ui-text">
                        {agent.name}
                      </span>
                      {!isOrchestrator && (
                        <span className="text-xs ui-text-secondary">
                          {primaryRoleName}
                        </span>
                      )}
                      <span className="text-xs ui-text-muted">·</span>
                      <span className="text-xs ui-text-muted truncate max-w-[16rem]">
                        {assignedModelLabel}
                      </span>
                      {fallbackIds.length > 0 && (
                        <span className="text-[11px] ui-text-muted tabular-nums">
                          · {fallbackIds.length} backup{fallbackIds.length === 1 ? '' : 's'}
                        </span>
                      )}
                    </>
                  )}
                </span>
              </button>
            ) : (
              <span className="text-xs font-medium ui-text-muted">
                {slotTitleLabel}
              </span>
            )}
            {!isOrchestrator && onRequestRemove && (
              <button
                type="button"
                onClick={() => onRequestRemove(agent)}
                aria-label={`Remove ${agent.name}`}
                className="flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium ui-text-muted transition-colors hover:bg-[var(--danger-soft-bg)] hover:text-[var(--danger-text)]"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Remove</span>
              </button>
            )}
          </div>

          {!collapsed && (
          <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor={`name-${agent.id}`}
                className="mb-1 block text-xs font-medium ui-text-muted"
              >
                Name
              </label>
              <input
                id={`name-${agent.id}`}
                type="text"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                onBlur={commitName}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') {
                    e.currentTarget.blur();
                  }
                }}
                className="glass-input w-full rounded-xl px-3 py-2 text-sm font-medium"
              />
            </div>

            <div>
              <label
                htmlFor={`model-${agent.id}`}
                className="mb-1 block text-xs font-medium ui-text-muted"
              >
                Model
              </label>
              <select
                id={`model-${agent.id}`}
                value={agent.model_id ?? ''}
                onChange={(e) => void onChangePrimaryModel(agent.id, e.target.value || null)}
                className="glass-input w-full rounded-xl px-3 py-2 text-sm"
              >
                <option value="">No model selected</option>
                {assignedUnavailable && assignedModel && (
                  <option value={assignedModel.id} disabled>
                    {assignedModel.display_name} (
                    {isModelNonChat(assignedModel)
                      ? 'Not a chat model'
                      : assignedModel.disabled
                        ? 'disabled'
                        : assignedModel.status === 'exhausted' &&
                            assignedModel.cooldown_until &&
                            assignedModel.cooldown_until > Date.now()
                          ? `Paused until ${formatLocalResetTime(assignedModel.cooldown_until)}`
                          : 'Check failed'}
                    )
                  </option>
                )}
                {activeModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.display_name} ({m.model_id}){m.is_free ? ' · free' : ''}
                  </option>
                ))}
              </select>
              {assignedUnavailable && assignedModel && (
                <p className="mt-1 text-xs text-[var(--warn-text)]">
                  {isModelNonChat(assignedModel)
                    ? 'Not a chat model — cannot be used for agents or the Orchestrator. Pick a chat model instead.'
                    : assignedModel.disabled
                      ? 'This model is disabled and will not be used. Enable it on the Models page or pick another one.'
                      : "This model isn't available right now. Check it on the Models page or pick another one."}
                </p>
              )}
              {models.length === 0 && (
                <p className="mt-1 text-xs ui-text-muted">
                  Add a model on the Models page to assign one here.
                </p>
              )}
            </div>
          </div>

          {/* Role tags (agents only, never orchestrator) */}
          {!isOrchestrator && (
            <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2">
              <div>
                <label
                  htmlFor={`primary-tag-${agent.id}`}
                  className="mb-1 block text-xs font-medium ui-text-muted"
                >
                  Main role
                </label>
                <select
                  id={`primary-tag-${agent.id}`}
                  value={agent.primary_tag ?? ''}
                  onChange={(e) => handlePrimaryTagChange(e.target.value)}
                  className="glass-input w-full rounded-xl px-3 py-2 text-sm"
                >
                  <option value="">No role chosen</option>
                  {groupedTags.map(([category, items]) => (
                    <optgroup key={category} label={category}>
                      {items.map((tag) => (
                        <option key={tag.id} value={tag.id}>
                          {tag.name}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor={`secondary-tag-${agent.id}`}
                  className="mb-1 flex items-center justify-between text-xs font-medium ui-text-muted"
                >
                  <span>Extra roles</span>
                  <span className="tabular-nums">
                    {agent.secondary_tags.length} / {MAX_SECONDARY_TAGS}
                  </span>
                </label>
                <select
                  id={`secondary-tag-${agent.id}`}
                  value=""
                  disabled={agent.secondary_tags.length >= MAX_SECONDARY_TAGS}
                  onChange={(e) => handleAddSecondaryTag(e.target.value)}
                  className="glass-input w-full rounded-xl px-3 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <option value="">
                    {agent.secondary_tags.length >= MAX_SECONDARY_TAGS
                      ? 'Maximum reached (2 extra roles)'
                      : 'Add an extra role...'}
                  </option>
                  {groupedTags.map(([category, items]) => {
                    const available = items.filter(
                      (t) => t.id !== agent.primary_tag && !agent.secondary_tags.includes(t.id)
                    );
                    if (available.length === 0) return null;
                    return (
                      <optgroup key={category} label={category}>
                        {available.map((tag) => (
                          <option key={tag.id} value={tag.id}>
                            {tag.name}
                          </option>
                        ))}
                      </optgroup>
                    );
                  })}
                </select>

                {agent.secondary_tags.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1.5">
                    {agent.secondary_tags.map((tagId) => {
                      const tag = tagsById.get(tagId);
                      return (
                        <span
                          key={tagId}
                          className="glass-inset inline-flex items-center gap-1.5 rounded-lg px-2 py-0.5 text-xs ui-text-secondary"
                        >
                          <span>{tag?.name ?? tagId}</span>
                          <button
                            type="button"
                            onClick={() => handleRemoveSecondaryTag(tagId)}
                            aria-label={`Remove secondary tag ${tag?.name ?? tagId} from ${agent.name}`}
                            className="ui-text-muted hover:text-[var(--danger-text)]"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      );
                    })}
                  </div>
                )}
                {tagError && (
                  <p role="alert" className="mt-1 text-xs text-[var(--danger-text)]">
                    {tagError}
                  </p>
                )}
              </div>

              <div className="sm:col-span-2">
                <label
                  htmlFor={`research-perm-${agent.id}`}
                  className="mb-1 block text-xs font-medium ui-text-muted"
                >
                  Web research access
                </label>
                <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
                  <select
                    id={`research-perm-${agent.id}`}
                    value={agent.research_permission ?? 'role_default'}
                    onChange={(e) =>
                      void onUpdate(agent.id, {
                        research_permission: e.target.value as AgentResearchPermission,
                      })
                    }
                    className="glass-input w-full rounded-xl px-3 py-1.5 text-xs sm:w-auto"
                  >
                    <option value="role_default">Role default (research &amp; fact-check roles)</option>
                    <option value="allow">Always allow searches</option>
                    <option value="deny">Never allow searches</option>
                  </select>
                  <span className="text-[11px] ui-text-muted">
                    {agent.research_permission === 'deny'
                      ? 'Never allowed to run web searches, even when "All specialists" is selected.'
                      : isAgentResearchAllowed(agent, 'tagged')
                        ? 'Active when Web research is enabled for a review.'
                        : 'Excluded in role-filtered runs unless switched to Always allow or All specialists.'}
                  </span>
                </div>
              </div>
            </div>
          )}

          {/* Ordered fallback models (orchestrator and specialist agents) */}
          <div className="glass-divider space-y-2 border-t pt-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor={`fallback-mode-${agent.id}`}
                className="text-xs font-medium ui-text-muted"
              >
                Backup models
              </label>
              <span className="text-[11px] ui-text-muted">
                Used automatically if the main model is busy or unavailable
              </span>
            </div>

            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
              <select
                id={`fallback-mode-${agent.id}`}
                aria-label="Backup mode"
                value={agent.fallback_mode ?? 'manual'}
                onChange={(e) =>
                  void onUpdate(agent.id, {
                    fallback_mode: e.target.value as 'manual' | 'all_models',
                  })
                }
                className="glass-input w-full min-w-0 max-w-full rounded-xl px-3 py-1.5 text-xs sm:w-auto"
              >
                <option value="manual">Specific backups</option>
                <option value="all_models">All models (auto)</option>
              </select>
              {(agent.fallback_mode ?? 'manual') === 'all_models' && (
                <p className="min-w-0 break-words text-[11px] ui-text-muted">
                  Tries free models first, then other models (ready before cooled-down). Skips disabled, cooling-down, error, and keyless models.
                </p>
              )}
            </div>

            {(agent.fallback_mode ?? 'manual') === 'manual' && (
              <>
            {fallbackIds.length > 0 && (
              <ol className="space-y-1.5">
                {fallbackIds.map((fbId, idx) => {
                  const fbModel = modelsById.get(fbId);
                  const statusHint = modelStatusHint(fbModel);
                  return (
                    <li
                      key={fbId}
                      className="glass-inset flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-1.5 text-xs"
                    >
                      <div className="min-w-0 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="font-mono font-semibold ui-text-muted">
                          #{idx + 1}
                        </span>
                        <span className="font-medium ui-text">
                          {fbModel?.display_name ?? fbId}
                        </span>
                        {fbModel && (
                          <span className="font-mono ui-text-muted">
                            {fbModel.model_id}
                          </span>
                        )}
                        {statusHint && (
                          <span className="text-[var(--warn-text)]">
                            {statusHint}
                          </span>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-0.5 md:gap-1">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => void handleMoveFallback(idx, -1)}
                          aria-label={`Move fallback ${fbModel?.display_name ?? fbId} up`}
                          className="btn-ghost flex h-9 w-9 items-center justify-center rounded-md disabled:cursor-not-allowed disabled:opacity-40 md:h-auto md:w-auto md:p-1"
                        >
                          <ArrowUp className="h-4 w-4 md:h-3.5 md:w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === fallbackIds.length - 1}
                          onClick={() => void handleMoveFallback(idx, 1)}
                          aria-label={`Move fallback ${fbModel?.display_name ?? fbId} down`}
                          className="btn-ghost flex h-9 w-9 items-center justify-center rounded-md disabled:cursor-not-allowed disabled:opacity-40 md:h-auto md:w-auto md:p-1"
                        >
                          <ArrowDown className="h-4 w-4 md:h-3.5 md:w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleRemoveFallback(fbId)}
                          aria-label={`Remove fallback ${fbModel?.display_name ?? fbId}`}
                          className="flex h-9 w-9 items-center justify-center rounded-md ui-text-muted hover:bg-[var(--danger-soft-bg)] hover:text-[var(--danger-text)] md:h-auto md:w-auto md:p-1"
                        >
                          <X className="h-4 w-4 md:h-3.5 md:w-3.5" />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}

            <select
              id={`fallback-add-${agent.id}`}
              value=""
              disabled={availableFallbackModels.length === 0}
              onChange={(e) => void handleAddFallback(e.target.value)}
              className="glass-input w-full rounded-xl px-3 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-60"
            >
              <option value="">
                {availableFallbackModels.length === 0
                  ? models.length <= 1
                    ? 'Add another model to set up a backup'
                    : 'All other models are already listed'
                  : 'Add backup model...'}
              </option>
              {availableFallbackModels.map((m) => {
                const nonChat = isModelNonChat(m);
                const hint = modelStatusHint(m);
                return (
                  <option key={m.id} value={m.id} disabled={nonChat}>
                    {m.display_name} ({m.model_id})
                    {hint ? ` — ${hint}` : ''}
                  </option>
                );
              })}
            </select>
              </>
            )}
          </div>

          {/* Collapsible View System Prompt */}
          <div className="glass-divider border-t pt-3">
            <button
              type="button"
              aria-expanded={promptOpen}
              onClick={() => setPromptOpen((v) => !v)}
              className="flex items-center gap-1.5 text-xs font-medium ui-text-muted transition-colors hover:text-[var(--text-primary)]"
            >
              {promptOpen ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
              <span>View instructions</span>
            </button>
            {promptOpen && (
              <pre className="glass-inset mt-2 max-h-64 overflow-y-auto whitespace-pre-wrap rounded-xl p-3 font-mono text-xs leading-relaxed ui-text-secondary">
                {assembledPrompt}
              </pre>
            )}
          </div>

          {/* Test box */}
          <form
            onSubmit={handleRunTest}
            className="glass-divider border-t pt-3.5"
          >
            <label
              htmlFor={`test-${agent.id}`}
              className="mb-1.5 block text-xs font-medium ui-text-muted"
            >
              Quick test
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id={`test-${agent.id}`}
                type="text"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder={`Ask ${agent.name} a quick question...`}
                className="glass-input flex-1 rounded-xl px-3 py-2 text-sm"
              />
              <LoadingButton
                type="submit"
                loading={testing}
                loadingLabel="Sending..."
                idleIcon={<Send className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                disabled={!question.trim() || !agent.model_id}
                className="btn-primary inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 rounded-xl px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50"
              >
                Send test
              </LoadingButton>
            </div>

            {testing && (
              <div className="mt-2.5">
                <LoadingBlock
                  label={statusMessage || 'Sending test message...'}
                  size="sm"
                  variant="inset"
                  showStillWorking
                  onCancel={handleCancelTest}
                  cancelling={cancellingTest}
                />
              </div>
            )}

            {testResult && (
              <div className="glass-inset mt-3 rounded-xl p-3 text-xs">
                {testResult.error ? (
                  <div className="space-y-1 text-[var(--danger-text)]">
                    <p className="font-semibold">Couldn&apos;t get a reply</p>
                    <p className="whitespace-pre-wrap">{humanizeErrorMessage(testResult.error.message)}</p>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 ui-text-muted">
                      <span className="font-medium ui-text">
                        {testResult.modelDisplayName}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {testResult.usage.inputTokens} in / {testResult.usage.outputTokens} out
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">{testResult.latencyMs} ms</span>
                    </div>
                    <p className="whitespace-pre-wrap text-sm leading-relaxed ui-text">
                      {testResult.text || '(No text returned)'}
                    </p>
                  </div>
                )}
              </div>
            )}
          </form>
          </>
          )}
        </div>
      </div>
    </TiltCard>
  );
}

export function AgentsPage({
  project,
  agents,
  models,
  tags,
  teamPresets,
  collabTestMode,
  agentRules,
  orchestratorPrompt,
  onRefresh,
  onCreateFirstProject,
}: AgentsPageProps) {
  const [newProjectName, setNewProjectName] = useState('');
  const [agentToRemove, setAgentToRemove] = useState<AgentRecord | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());

  const tagsById = useMemo(() => new Map(tags.map((t) => [t.id, t])), [tags]);

  if (!project) {
    return (
      <TiltCard maxTilt={4} flattenOnFocus className="glass-panel mx-auto max-w-lg rounded-2xl p-10 text-center">
        <h1 className="text-xl font-semibold ui-text">
          Create your first project
        </h1>
        <p className="mt-2 text-sm ui-text-muted">
          Each project starts with one lead orchestrator and three ready-to-customize team slots.
        </p>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!newProjectName.trim()) return;
            setBusy(true);
            try {
              await onCreateFirstProject(newProjectName.trim());
              setNewProjectName('');
            } finally {
              setBusy(false);
            }
          }}
          className="mt-6 flex flex-col gap-2 sm:flex-row"
        >
          <input
            type="text"
            required
            value={newProjectName}
            onChange={(e) => setNewProjectName(e.target.value)}
            placeholder="e.g. App Planning"
            aria-label="Project name"
            className="glass-input flex-1 rounded-xl px-3 py-2 text-sm"
          />
          <LoadingButton
            type="submit"
            loading={busy}
            loadingLabel="Creating..."
            className="btn-primary inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 rounded-xl px-4 py-2 text-sm font-medium disabled:opacity-50"
          >
            Create project
          </LoadingButton>
        </form>
      </TiltCard>
    );
  }

  const orchestrator = agents.find((a) => a.kind === 'orchestrator') ?? null;
  const specialistAgents = agents.filter((a) => a.kind === 'agent');
  const atLimit = specialistAgents.length >= MAX_AGENTS_PER_PROJECT;
  const allSpecialistsCollapsed =
    specialistAgents.length > 0 && specialistAgents.every((a) => collapsedIds.has(a.id));

  function toggleAgentCollapse(agentId: string) {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(agentId)) next.delete(agentId);
      else next.add(agentId);
      return next;
    });
  }

  function handleSetAllSpecialistsCollapsed(collapse: boolean) {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      for (const a of specialistAgents) {
        if (collapse) next.add(a.id);
        else next.delete(a.id);
      }
      return next;
    });
  }

  async function handleUpdate(
    agentId: string,
    patch: {
      name?: string;
      primary_tag?: string | null;
      secondary_tags?: string[];
      model_id?: string | null;
      fallback_model_ids?: string[];
      fallback_mode?: 'manual' | 'all_models';
      research_permission?: AgentResearchPermission;
    }
  ) {
    setPageError(null);
    try {
      await updateAgent(agentId, patch);
      await onRefresh();
    } catch (err) {
      setPageError(humanizeErrorMessage(err instanceof Error ? err.message : null, 'Could not update this slot.'));
      throw err;
    }
  }

  async function handleChangePrimaryModel(agentId: string, modelId: string | null) {
    setPageError(null);
    try {
      await changeAgentModel(agentId, modelId, 'manual', {
        detail: 'Manual model change on Agents page',
        step: 'manual',
      });
      await onRefresh();
    } catch (err) {
      setPageError(humanizeErrorMessage(err instanceof Error ? err.message : null, 'Could not change the model.'));
      throw err;
    }
  }

  async function handleAddAgent() {
    if (!project) return;
    setPageError(null);
    setBusy(true);
    try {
      await addAgentToProject(project.id);
      await onRefresh();
    } catch (err) {
      setPageError(humanizeErrorMessage(err instanceof Error ? err.message : null, 'Could not add an agent.'));
    } finally {
      setBusy(false);
    }
  }

  async function confirmRemoveAgent() {
    if (!agentToRemove) return;
    setBusy(true);
    setPageError(null);
    try {
      await removeAgent(agentToRemove.id);
      setAgentToRemove(null);
      await onRefresh();
    } catch (err) {
      setPageError(humanizeErrorMessage(err instanceof Error ? err.message : null, 'Could not remove that agent.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <header className="glass-divider flex flex-col gap-3 border-b pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div className="max-w-xl">
          <h1 className="text-2xl font-semibold tracking-tight ui-text">
            {project.name}
          </h1>
          <p className="mt-1 text-sm ui-text-muted">
            Set up your orchestrator and team members. You can swap models anytime without losing roles or progress.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <span className="tabular-nums text-xs font-medium ui-text-muted whitespace-nowrap">
            {specialistAgents.length} / {MAX_AGENTS_PER_PROJECT} agents
          </span>
          <LoadingButton
            type="button"
            onClick={() => void handleAddAgent()}
            loading={busy}
            loadingLabel="Adding..."
            idleIcon={<Plus className="h-4 w-4 shrink-0" aria-hidden="true" />}
            disabled={atLimit}
            className="btn-primary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-xl px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50"
          >
            Add agent
          </LoadingButton>
        </div>
      </header>

      {pageError && (
        <div
          role="alert"
          className="notice-error rounded-2xl px-4 py-3 text-sm"
        >
          {pageError}
        </div>
      )}

      {/* Pinned Orchestrator */}
      {orchestrator && (
        <SlotCard
          agent={orchestrator}
          models={models}
          tags={tags}
          tagsById={tagsById}
          agentRules={agentRules}
          orchestratorPrompt={orchestratorPrompt}
          onUpdate={handleUpdate}
          onChangePrimaryModel={handleChangePrimaryModel}
          onModelCalled={onRefresh}
        />
      )}

      {/* Team Presets & Orchestrator Suggestions */}
      <div className="space-y-4">
        <TeamPresetsSection
          projectId={project.id}
          specialistCount={specialistAgents.length}
          presets={teamPresets}
          onRefresh={onRefresh}
        />
        <Suspense fallback={null}>
          <SuggestTeamPanel
            projectId={project.id}
            tags={tags}
            collabTestMode={collabTestMode}
            hasOrchestratorModel={Boolean(orchestrator?.model_id)}
            onApplied={onRefresh}
          />
        </Suspense>
      </div>

      {/* Specialist Agent Slots */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h2 className="text-sm font-semibold ui-text">
              Team agents
            </h2>
            {specialistAgents.length > 1 && (
              <button
                type="button"
                onClick={() => handleSetAllSpecialistsCollapsed(!allSpecialistsCollapsed)}
                className="text-xs font-medium ui-text-muted transition-colors hover:text-[var(--text-primary)]"
              >
                {allSpecialistsCollapsed ? 'Expand all' : 'Collapse all'}
              </button>
            )}
          </div>
          {atLimit && (
            <span className="text-xs ui-text-muted">
              Maximum of {MAX_AGENTS_PER_PROJECT} team agents reached
            </span>
          )}
        </div>

        {specialistAgents.length === 0 ? (
          <TiltCard maxTilt={4.5} className="glass-panel rounded-2xl border-dashed p-8 text-center text-sm ui-text-muted">
            No team agents yet. Click &ldquo;Add agent&rdquo; to create one.
          </TiltCard>
        ) : (
          specialistAgents.map((agent) => (
            <SlotCard
              key={agent.id}
              agent={agent}
              models={models}
              tags={tags}
              tagsById={tagsById}
              agentRules={agentRules}
              orchestratorPrompt={orchestratorPrompt}
              onUpdate={handleUpdate}
              onChangePrimaryModel={handleChangePrimaryModel}
              onRequestRemove={setAgentToRemove}
              onModelCalled={onRefresh}
              collapsed={collapsedIds.has(agent.id)}
              onToggleCollapse={() => toggleAgentCollapse(agent.id)}
            />
          ))
        )}
      </div>

      <ConfirmDialog
        open={Boolean(agentToRemove)}
        title="Remove team member?"
        description={
          agentToRemove
            ? `Remove "${agentToRemove.name}" from this project? Their role and model choices will be cleared.`
            : ''
        }
        confirmLabel="Remove agent"
        tone="danger"
        busy={busy}
        onConfirm={confirmRemoveAgent}
        onCancel={() => setAgentToRemove(null)}
      />
    </div>
  );
}
