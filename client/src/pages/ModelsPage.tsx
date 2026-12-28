import React, { useEffect, useMemo, useRef, useState } from 'react';
import { KeyRound, Plus, RefreshCw, Trash2, X } from '@/components/icons';
import type { ModelRecord, ProviderType } from '@/db/types';
import {
  PROVIDER_PRESETS,
  clearExpiredCooldowns,
  computeCooldownMs,
  createModelRecord,
  deleteModelAndUnassign,
  detectNonChatModel,
  formatLocalResetTime,
  humanizeErrorMessage,
  isLocalProviderUrl,
  isModelNonChat,
  recheckModel,
  replaceModelKey,
  resetModelTokenUsage,
  updateModelSettings,
  validateAndDiscoverModels,
  type DiscoveredModel,
  type ProviderPreset,
} from '@/providers';
import {
  findAssignmentsForModel,
  listFallbackModelUsage,
  type ModelAssignmentRef,
} from '@/agents';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Modal } from '@/components/Modal';
import { LoadingBlock, LoadingButton, Spinner } from '@/components/Loading';
import { TiltCard } from '@/components/TiltCard';

interface ModelsPageProps {
  models: ModelRecord[];
  onRefresh: () => Promise<void>;
}

const PROVIDER_TYPE_LABELS: Record<ProviderType, string> = {
  openai_compatible: 'OpenAI-compatible',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
};

function getModelStatusDisplay(
  model: ModelRecord,
  nowMs: number
): { label: string; className: string } {
  if (isModelNonChat(model)) {
    return { label: 'Not a chat model', className: 'text-[var(--danger-text)]' };
  }
  if (model.disabled) {
    return { label: 'Disabled', className: 'ui-text-muted' };
  }
  if (model.status === 'exhausted') {
    if (model.cooldown_until && model.cooldown_until > nowMs) {
      return {
        label: `Paused until ${formatLocalResetTime(model.cooldown_until)}`,
        className: 'text-[var(--warn-text)]',
      };
    }
    if (model.last_error?.trim()) {
      return { label: 'Check failed', className: 'text-[var(--danger-text)]' };
    }
    return { label: 'Ready', className: 'text-[var(--ok-text)]' };
  }
  if (model.status === 'error' || model.last_error?.trim()) {
    return { label: 'Check failed', className: 'text-[var(--danger-text)]' };
  }
  return { label: 'Ready', className: 'text-[var(--ok-text)]' };
}

export function ModelsPage({ models, onRefresh }: ModelsPageProps) {
  const [formOpen, setFormOpen] = useState(false);
  const [providerType, setProviderType] = useState<ProviderType>('openai_compatible');
  const [baseUrl, setBaseUrl] = useState('https://api.openai.com/v1');
  const [apiKey, setApiKey] = useState('');
  const [modelId, setModelId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [contextWindow, setContextWindow] = useState('32000');
  const [maxOutputTokens, setMaxOutputTokens] = useState('');
  const [isFree, setIsFree] = useState(false);
  const [disabledFlag, setDisabledFlag] = useState(false);

  const [discoveredModels, setDiscoveredModels] = useState<DiscoveredModel[] | null>(null);
  const [showNonChatModels, setShowNonChatModels] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  const [validating, setValidating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [pageFeedback, setPageFeedback] = useState<{ tone: 'ok' | 'error'; message: string } | null>(null);
  const [busyModelId, setBusyModelId] = useState<string | null>(null);
  const [flagBusyModelId, setFlagBusyModelId] = useState<string | null>(null);
  const [checkingDeleteId, setCheckingDeleteId] = useState<string | null>(null);

  // Replace key modal state
  const [replaceTarget, setReplaceTarget] = useState<ModelRecord | null>(null);
  const [newKeyInput, setNewKeyInput] = useState('');
  const [replaceError, setReplaceError] = useState<string | null>(null);
  const [replaceBusy, setReplaceBusy] = useState(false);
  const [replaceStatus, setReplaceStatus] = useState<string | null>(null);

  // Delete confirmation state
  const [deleteTarget, setDeleteTarget] = useState<{
    model: ModelRecord;
    assignments: ModelAssignmentRef[];
  } | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [fallbackUsage, setFallbackUsage] = useState<Map<string, number>>(new Map());

  useEffect(() => {
    let cancelled = false;
    void listFallbackModelUsage().then((counts) => {
      if (!cancelled) setFallbackUsage(counts);
    });
    return () => {
      cancelled = true;
    };
  }, [models]);

  const onRefreshRef = useRef(onRefresh);
  useEffect(() => {
    onRefreshRef.current = onRefresh;
  }, [onRefresh]);

  // Automatically flip "Paused until <time>" badges back to Ready once cooldown passes
  useEffect(() => {
    const activeCooldowns = models
      .filter((m) => m.status === 'exhausted' && m.cooldown_until !== null)
      .map((m) => m.cooldown_until as number);
    if (activeCooldowns.length === 0) return;

    let cancelled = false;
    const now = Date.now();
    const hasAlreadyExpired = activeCooldowns.some((ts) => ts <= now);
    if (hasAlreadyExpired) {
      void clearExpiredCooldowns(now).then((changed) => {
        if (cancelled) return;
        if (changed > 0) {
          setNowMs(now);
          void onRefreshRef.current();
        }
      });
      return () => {
        cancelled = true;
      };
    }

    const soonest = Math.min(...activeCooldowns);
    const delayMs = Math.max(250, Math.min(soonest - now + 100, 1000));
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      const tickNow = Date.now();
      setNowMs(tickNow);
      if (tickNow >= soonest) {
        void clearExpiredCooldowns(tickNow).then((changed) => {
          if (!cancelled && changed > 0) void onRefreshRef.current();
        });
      }
    }, delayMs);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [models, nowMs]);

  const isLocal = isLocalProviderUrl(baseUrl);

  const nonChatDiscoveredCount = useMemo(
    () => (discoveredModels ? discoveredModels.filter((m) => m.isNonChat).length : 0),
    [discoveredModels]
  );

  const filteredDiscovered = useMemo(() => {
    if (!discoveredModels) return [];
    const base = showNonChatModels
      ? discoveredModels
      : discoveredModels.filter((m) => !m.isNonChat);
    const q = modelSearch.trim().toLowerCase();
    if (!q) return base;
    return base.filter((m) => m.id.toLowerCase().includes(q));
  }, [discoveredModels, modelSearch, showNonChatModels]);

  function applyPreset(preset: ProviderPreset) {
    setProviderType(preset.providerType);
    setBaseUrl(preset.baseUrl);
    setContextWindow(String(preset.defaultContextWindow));
    setModelId('');
    setDisplayName('');
    setDiscoveredModels(null);
    setShowNonChatModels(false);
    setModelSearch('');
    setFormError(null);
    setStatusNote(null);
  }

  function resetForm() {
    setProviderType('openai_compatible');
    setBaseUrl('https://api.openai.com/v1');
    setApiKey('');
    setModelId('');
    setDisplayName('');
    setContextWindow('32000');
    setMaxOutputTokens('');
    setIsFree(false);
    setDisabledFlag(false);
    setDiscoveredModels(null);
    setShowNonChatModels(false);
    setModelSearch('');
    setFormError(null);
    setStatusNote(null);
  }

  async function handleValidateAndSave(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    setStatusNote(null);

    if (!baseUrl.trim()) {
      setFormError('Please enter a provider link.');
      return;
    }
    if (!isLocal && !apiKey.trim()) {
      setFormError('Please paste an API key for this provider.');
      return;
    }

    // If not yet validated, validate key and discover available models
    if (discoveredModels === null) {
      setValidating(true);
      try {
        const res = await validateAndDiscoverModels(
          {
            providerType,
            baseUrl: baseUrl.trim(),
            apiKey: apiKey.trim(),
            modelId: modelId.trim() || undefined,
          },
          {
            skipCompletionTest: !modelId.trim(),
            onStatus: (msg) => setStatusNote(msg),
          }
        );
        if (!res.ok) {
          if (res.learnedMaxOutputTokens) {
            setMaxOutputTokens(String(res.learnedMaxOutputTokens));
          }
          if (res.learnedContextWindow) {
            setContextWindow(String(res.learnedContextWindow));
          }
          setFormError(humanizeErrorMessage(res.error.message));
          return;
        }
        const detailed: DiscoveredModel[] =
          res.discoveredModels ??
          res.models.map((id) => {
            const check = detectNonChatModel(id);
            return { id, isNonChat: check.isNonChat, nonChatReason: check.reason };
          });
        setDiscoveredModels(detailed);
        setShowNonChatModels(false);
        const firstChat = detailed.find((m) => !m.isNonChat) ?? detailed[0];
        if (!modelId.trim() && firstChat) {
          setModelId(firstChat.id);
          if (!displayName.trim()) {
            setDisplayName(firstChat.id);
          }
        }
        if (res.learnedMaxOutputTokens) {
          setMaxOutputTokens(String(res.learnedMaxOutputTokens));
        }
        if (res.learnedContextWindow) {
          setContextWindow(String(res.learnedContextWindow));
        }
        const chatCount = detailed.filter((m) => !m.isNonChat).length;
        const hiddenCount = detailed.length - chatCount;
        setStatusNote(
          res.validatedVia === 'list_models'
            ? `Key verified. Showing ${chatCount} chat model${chatCount === 1 ? '' : 's'}${
                hiddenCount > 0 ? ` (${hiddenCount} non-chat hidden)` : ''
              } — pick one below and click Save model.`
            : 'Key verified. Review the name and click Save model.'
        );
      } finally {
        setValidating(false);
      }
      return;
    }

    // Already validated: require a model ID, run tiny completion check, and save honest status
    const trimmedModelId = modelId.trim();
    if (!trimmedModelId) {
      setFormError('Choose or type a model before saving.');
      return;
    }

    setSaving(true);
    try {
      const matched = discoveredModels.find((m) => m.id === trimmedModelId);
      const nonChatCheck = matched
        ? { isNonChat: matched.isNonChat, reason: matched.nonChatReason }
        : detectNonChatModel(trimmedModelId);

      const parsedMaxOut = maxOutputTokens.trim() ? Number(maxOutputTokens.trim()) : null;
      let resolvedMaxOut =
        parsedMaxOut !== null && Number.isFinite(parsedMaxOut) && parsedMaxOut > 0
          ? Math.floor(parsedMaxOut)
          : null;
      let resolvedContext = Number(contextWindow) || 32000;
      let savedStatus: ModelRecord['status'] = nonChatCheck.isNonChat ? 'error' : 'active';
      let savedCooldown: number | null = null;
      let savedError: string | null = null;
      let feedbackTone: 'ok' | 'error' = 'ok';
      let learnedNotes: string[] = [];

      if (!nonChatCheck.isNonChat) {
        setStatusNote(`Testing ${trimmedModelId} with a tiny request...`);
        const check = await validateAndDiscoverModels(
          {
            providerType,
            baseUrl: baseUrl.trim(),
            apiKey: apiKey.trim(),
            modelId: trimmedModelId,
          },
          { onStatus: (msg) => setStatusNote(msg) }
        );

        if (check.learnedMaxOutputTokens) {
          resolvedMaxOut = check.learnedMaxOutputTokens;
          learnedNotes.push(`max output ${check.learnedMaxOutputTokens.toLocaleString()}`);
        }
        if (check.learnedContextWindow) {
          resolvedContext = check.learnedContextWindow;
          learnedNotes.push(`context ${check.learnedContextWindow.toLocaleString()}`);
        }

        if (!check.ok) {
          const now = Date.now();
          const isLimitError =
            check.error.type === 'quota_exhausted' || check.error.type === 'rate_limit';
          const cdMs = isLimitError
            ? computeCooldownMs(check.error.type, check.error.retryAfter, now, check.error.message)
            : null;
          savedStatus = isLimitError ? 'exhausted' : 'error';
          savedCooldown = isLimitError && cdMs ? now + cdMs : null;
          savedError = humanizeErrorMessage(check.error.message, undefined, {
            cooldownUntilMs: savedCooldown,
            retryAfterHeader: check.error.retryAfter,
            now,
          });
          feedbackTone = 'error';
        }
      }

      const saved = await createModelRecord({
        displayName: displayName.trim() || trimmedModelId,
        providerType,
        baseUrl: baseUrl.trim(),
        modelId: trimmedModelId,
        apiKey: apiKey.trim(),
        contextWindow: resolvedContext,
        maxOutputTokens: resolvedMaxOut,
        isFree,
        disabled: disabledFlag,
        nonChat: nonChatCheck.isNonChat,
        nonChatReason: nonChatCheck.reason,
        status: savedStatus,
        cooldownUntil: savedCooldown,
        lastError: savedError,
      });
      await onRefresh();
      const learnedText =
        learnedNotes.length > 0 ? ` Stored limits: ${learnedNotes.join(', ')}.` : '';
      if (nonChatCheck.isNonChat) {
        setPageFeedback({
          tone: 'error',
          message: `Added "${saved.display_name}", marked "Not a chat model". It cannot be assigned to agents, backups, or the Orchestrator.`,
        });
      } else if (feedbackTone === 'error') {
        setPageFeedback({
          tone: 'error',
          message: `Added "${saved.display_name}" as ${
            savedStatus === 'exhausted' && savedCooldown
              ? `Paused until ${formatLocalResetTime(savedCooldown)}`
              : 'Check failed'
          }. ${savedError ?? ''}${learnedText}`,
        });
      } else {
        setPageFeedback({
          tone: 'ok',
          message: `Added "${saved.display_name}" to your models.${learnedText}`,
        });
      }
      resetForm();
      setFormOpen(false);
    } catch (err) {
      setFormError(humanizeErrorMessage(err instanceof Error ? err.message : null, 'Could not save this model.'));
    } finally {
      setSaving(false);
      setStatusNote(null);
    }
  }

  async function handleRecheck(model: ModelRecord) {
    setBusyModelId(model.id);
    setPageFeedback(null);
    try {
      const res = await recheckModel(model.id, (msg) =>
        setPageFeedback({ tone: 'ok', message: msg })
      );
      await onRefresh();
      if (res.ok) {
        if (isModelNonChat(res.record)) {
          setPageFeedback({
            tone: 'error',
            message: `"${model.display_name}" is marked "Not a chat model" and cannot be assigned to agents, backups, or the Orchestrator.`,
          });
        } else {
          setPageFeedback({ tone: 'ok', message: `"${model.display_name}" is connected and ready.` });
        }
      } else {
        setPageFeedback({
          tone: 'error',
          message: `Check failed for "${model.display_name}". ${res.error}`,
        });
      }
    } catch (err) {
      setPageFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, `Could not check "${model.display_name}".`),
      });
    } finally {
      setBusyModelId(null);
    }
  }

  async function handleReplaceKeySubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!replaceTarget) return;
    setReplaceError(null);
    setReplaceStatus(null);
    setReplaceBusy(true);
    try {
      const res = await replaceModelKey(replaceTarget.id, newKeyInput, (msg) => setReplaceStatus(msg));
      if (!res.ok) {
        setReplaceError(humanizeErrorMessage(res.error));
        return;
      }
      await onRefresh();
      setPageFeedback({
        tone: 'ok',
        message: `Updated key for "${replaceTarget.display_name}".`,
      });
      setReplaceTarget(null);
      setNewKeyInput('');
    } catch (err) {
      setReplaceError(humanizeErrorMessage(err, 'Could not update the API key.'));
    } finally {
      setReplaceBusy(false);
      setReplaceStatus(null);
    }
  }

  async function openDeleteConfirm(model: ModelRecord) {
    if (checkingDeleteId) return;
    setCheckingDeleteId(model.id);
    try {
      const assignments = await findAssignmentsForModel(model.id);
      setDeleteTarget({ model, assignments });
    } catch (err) {
      setPageFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, 'Could not check where this model is used.'),
      });
    } finally {
      setCheckingDeleteId(null);
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    try {
      await deleteModelAndUnassign(deleteTarget.model.id);
      await onRefresh();
      setPageFeedback({
        tone: 'ok',
        message: `Removed "${deleteTarget.model.display_name}" and its saved key.`,
      });
      setDeleteTarget(null);
    } finally {
      setDeleteBusy(false);
    }
  }

  async function handleUpdateModelFlags(
    model: ModelRecord,
    patch: { is_free?: boolean; disabled?: boolean; max_output_tokens?: number | null }
  ) {
    setFlagBusyModelId(model.id);
    setPageFeedback(null);
    try {
      await updateModelSettings(model.id, patch);
      await onRefresh();
    } catch (err) {
      setPageFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, `Could not update settings for "${model.display_name}".`),
      });
    } finally {
      setFlagBusyModelId(null);
    }
  }

  async function handleResetTokenUsage(model: ModelRecord) {
    setFlagBusyModelId(model.id);
    setPageFeedback(null);
    try {
      await resetModelTokenUsage(model.id);
      await onRefresh();
      setPageFeedback({
        tone: 'ok',
        message: `Reset lifetime token counter for "${model.display_name}".`,
      });
    } catch (err) {
      setPageFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, `Could not reset token counter for "${model.display_name}".`),
      });
    } finally {
      setFlagBusyModelId(null);
    }
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <header className="glass-divider flex flex-col gap-3 border-b pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight ui-text">
            Models
          </h1>
          <p className="mt-1 text-sm ui-text-muted">
            Connect the AI models you want to use across your projects. Keys are checked before saving and stay in this browser.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            if (formOpen) {
              setFormOpen(false);
              resetForm();
            } else {
              setFormOpen(true);
              setPageFeedback(null);
            }
          }}
          className="btn-primary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-xl px-4 py-2 text-sm font-medium"
        >
          {formOpen ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
          <span>{formOpen ? 'Close form' : 'Add model'}</span>
        </button>
      </header>

      {pageFeedback && (
        <div
          role={pageFeedback.tone === 'error' ? 'alert' : 'status'}
          className={`rounded-2xl px-4 py-3 text-sm ${
            pageFeedback.tone === 'error' ? 'notice-error' : 'notice-ok'
          }`}
        >
          {pageFeedback.message}
        </div>
      )}

      {formOpen && (
        <TiltCard
          as="section"
          maxTilt={3.5}
          flattenOnFocus
          aria-label="Add model form"
          className="glass-panel rounded-2xl p-5 sm:p-6"
        >
          <div className="mb-4">
            <h2 className="text-sm font-semibold ui-text">
              Choose a provider
            </h2>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {PROVIDER_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => applyPreset(preset)}
                  className={`rounded-xl px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                    baseUrl === preset.baseUrl
                      ? 'btn-soft'
                      : 'btn-secondary'
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          <form onSubmit={handleValidateAndSave} className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="add-provider-type"
                  className="mb-1 block text-xs font-medium ui-text-muted"
                >
                  Provider type
                </label>
                <select
                  id="add-provider-type"
                  value={providerType}
                  onChange={(e) => {
                    setProviderType(e.target.value as ProviderType);
                    setDiscoveredModels(null);
                  }}
                  className="glass-input w-full rounded-xl px-3 py-2 text-sm"
                >
                  <option value="openai_compatible">OpenAI-compatible</option>
                  <option value="anthropic">Anthropic</option>
                  <option value="gemini">Gemini</option>
                </select>
              </div>

              <div>
                <label
                  htmlFor="add-base-url"
                  className="mb-1 block text-xs font-medium ui-text-muted"
                >
                  Provider URL
                </label>
                <input
                  id="add-base-url"
                  type="url"
                  required
                  value={baseUrl}
                  onChange={(e) => {
                    setBaseUrl(e.target.value);
                    setDiscoveredModels(null);
                  }}
                  placeholder="https://api.openai.com/v1"
                  className="glass-input w-full rounded-xl px-3 py-2 font-mono text-sm"
                />
              </div>

              <div>
                <label
                  htmlFor="add-api-key"
                  className="mb-1 block text-xs font-medium ui-text-muted"
                >
                  API key {isLocal ? '(optional for local Ollama)' : '(required)'}
                </label>
                <input
                  id="add-api-key"
                  type="password"
                  autoComplete="off"
                  required={!isLocal}
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    setDiscoveredModels(null);
                  }}
                  placeholder={isLocal ? 'Optional for local use' : 'Paste your API key'}
                  className="glass-input w-full rounded-xl px-3 py-2 font-mono text-sm placeholder:font-sans"
                />
              </div>

              <div>
                <label
                  htmlFor="add-context-window"
                  className="mb-1 block text-xs font-medium ui-text-muted"
                >
                  Context window (tokens per request)
                </label>
                <input
                  id="add-context-window"
                  type="number"
                  min={512}
                  step={512}
                  value={contextWindow}
                  onChange={(e) => setContextWindow(e.target.value)}
                  className="glass-input w-full rounded-xl px-3 py-2 font-mono text-sm tabular-nums"
                />
              </div>
            </div>

            {discoveredModels !== null && discoveredModels.length > 0 && (
              <div className="glass-inset space-y-2 rounded-xl p-3">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex flex-wrap items-center gap-3">
                    <label
                      htmlFor="discovered-model-search"
                      className="text-xs font-medium ui-text-secondary"
                    >
                      Available models ({filteredDiscovered.length}
                      {!showNonChatModels && nonChatDiscoveredCount > 0
                        ? ` of ${discoveredModels.length}`
                        : ''}
                      )
                    </label>
                    {nonChatDiscoveredCount > 0 && (
                      <label className="ui-text-muted inline-flex cursor-pointer items-center gap-1.5 text-xs">
                        <input
                          type="checkbox"
                          checked={showNonChatModels}
                          onChange={(e) => setShowNonChatModels(e.target.checked)}
                          className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                        />
                        <span>Show non-chat models ({nonChatDiscoveredCount})</span>
                      </label>
                    )}
                  </div>
                  <input
                    id="discovered-model-search"
                    type="search"
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                    placeholder="Filter models..."
                    className="glass-input rounded-lg px-2.5 py-1 text-xs"
                  />
                </div>
                <select
                  aria-label="Select discovered model ID"
                  size={Math.min(6, Math.max(3, filteredDiscovered.length))}
                  value={modelId}
                  onChange={(e) => {
                    setModelId(e.target.value);
                    if (!displayName.trim() || displayName === modelId) {
                      setDisplayName(e.target.value);
                    }
                  }}
                  className="glass-input w-full rounded-lg p-1 font-mono text-xs"
                >
                  {filteredDiscovered.map((entry) => (
                    <option key={entry.id} value={entry.id} className="px-2 py-1">
                      {entry.id}
                      {entry.isNonChat ? ' — Not a chat model' : ''}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="add-model-id"
                  className="mb-1 block text-xs font-medium ui-text-muted"
                >
                  Model ID {discoveredModels === null ? '(optional while checking)' : '(required to save)'}
                </label>
                <input
                  id="add-model-id"
                  type="text"
                  value={modelId}
                  onChange={(e) => setModelId(e.target.value)}
                  placeholder="e.g. gpt-4o-mini"
                  className="glass-input w-full rounded-xl px-3 py-2 font-mono text-sm placeholder:font-sans"
                />
              </div>

              <div>
                <label
                  htmlFor="add-display-name"
                  className="mb-1 block text-xs font-medium ui-text-muted"
                >
                  Friendly name
                </label>
                <input
                  id="add-display-name"
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="e.g. GPT-4o Mini"
                  className="glass-input w-full rounded-xl px-3 py-2 text-sm"
                />
              </div>

              <div>
                <label
                  htmlFor="add-max-output-tokens"
                  className="mb-1 block text-xs font-medium ui-text-muted"
                >
                  Max output tokens (optional)
                </label>
                <input
                  id="add-max-output-tokens"
                  type="number"
                  min={1}
                  step={1}
                  value={maxOutputTokens}
                  onChange={(e) => setMaxOutputTokens(e.target.value)}
                  placeholder="Leave blank for default"
                  className="glass-input w-full rounded-xl px-3 py-2 font-mono text-sm tabular-nums placeholder:font-sans"
                />
              </div>

              <div className="flex flex-wrap items-center gap-5 self-end pb-1.5">
                <label className="ui-text-secondary inline-flex cursor-pointer items-center gap-2 text-xs font-medium">
                  <input
                    type="checkbox"
                    checked={isFree}
                    onChange={(e) => setIsFree(e.target.checked)}
                    className="h-4 w-4 rounded accent-[var(--accent)]"
                  />
                  <span>Free model</span>
                </label>

                <label className="ui-text-secondary inline-flex cursor-pointer items-center gap-2 text-xs font-medium">
                  <input
                    type="checkbox"
                    checked={disabledFlag}
                    onChange={(e) => setDisabledFlag(e.target.checked)}
                    className="h-4 w-4 rounded accent-[var(--accent)]"
                  />
                  <span>Disabled</span>
                </label>
              </div>
            </div>

            {validating || saving ? (
              <LoadingBlock
                label={statusNote || (validating ? 'Checking key and listing models...' : 'Saving model...')}
                size="sm"
                variant="inset"
                showStillWorking={validating}
              />
            ) : (
              statusNote && <p className="text-xs ui-text-secondary">{statusNote}</p>
            )}

            {formError && (
              <div
                role="alert"
                className="notice-error rounded-xl px-3.5 py-2.5 text-xs leading-relaxed"
              >
                {formError} Nothing was saved yet.
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <LoadingButton
                type="submit"
                loading={validating || saving}
                loadingLabel={validating ? 'Checking key...' : 'Saving model...'}
                className="btn-primary inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 rounded-xl px-4 py-2 text-sm font-medium disabled:opacity-50"
              >
                {discoveredModels === null ? 'Check key & list models' : 'Save model'}
              </LoadingButton>
              {discoveredModels !== null && (
                <button
                  type="button"
                  onClick={() => {
                    setDiscoveredModels(null);
                    setStatusNote(null);
                  }}
                  className="btn-secondary whitespace-nowrap shrink-0 rounded-xl px-3 py-2 text-sm font-medium"
                >
                  Check again
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  resetForm();
                  setFormOpen(false);
                }}
                className="btn-ghost whitespace-nowrap shrink-0 rounded-xl px-3 py-2 text-sm font-medium"
              >
                Cancel
              </button>
            </div>
          </form>
        </TiltCard>
      )}

      {/* Registry list */}
      {models.length === 0 ? (
        <TiltCard className="glass-panel rounded-2xl border-dashed p-10 text-center">
          <p className="text-sm font-medium ui-text">
            No models added yet
          </p>
          <p className="mt-1 text-xs ui-text-muted">
            Connect OpenAI, Anthropic, Gemini, DeepSeek, Groq, Together, Mistral, OpenRouter, or a local Ollama model.
          </p>
          {!formOpen && (
            <button
              type="button"
              onClick={() => setFormOpen(true)}
              className="btn-primary mt-4 rounded-xl px-4 py-2 text-sm font-medium"
            >
              Add your first model
            </button>
          )}
        </TiltCard>
      ) : (
        <div className="space-y-3">
          {models.map((model) => {
            const isBusy = busyModelId === model.id;
            const isFlagBusy = flagBusyModelId === model.id;
            const isCheckingDelete = checkingDeleteId === model.id;
            const nonChat = isModelNonChat(model);
            const fallbackCount = fallbackUsage.get(model.id) ?? 0;
            const { label: statusText, className: statusClass } = getModelStatusDisplay(model, nowMs);
            return (
              <TiltCard
                key={model.id}
                maxTilt={4.5}
                liftPx={4}
                scaleOnHover={1.01}
                flattenOnFocus
                className={`glass-panel rounded-2xl p-4 sm:p-5 ${model.disabled ? 'opacity-80' : ''}`}
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <h3 className="text-base font-semibold ui-text">
                        {model.display_name}
                      </h3>
                      <span aria-hidden="true" className="ui-text-muted">
                        ·
                      </span>
                      <span className={`text-xs font-semibold ${statusClass}`}>
                        {statusText}
                      </span>
                      {model.is_free && (
                        <>
                          <span aria-hidden="true" className="ui-text-muted">
                            ·
                          </span>
                          <span className="text-xs font-medium text-[var(--ok-text)]">
                            Free
                          </span>
                        </>
                      )}
                      {isFlagBusy && (
                        <span role="status" aria-live="polite" className="inline-flex items-center gap-1 text-xs ui-text-muted">
                          <Spinner size="sm" className="ui-text-accent" />
                          <span>Saving...</span>
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs ui-text-muted">
                      <span>{PROVIDER_TYPE_LABELS[model.provider_type]}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono ui-text-secondary break-all">
                        {model.model_id}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span
                        className="font-mono tabular-nums"
                        title="Maximum tokens this model can process in a single request (not a total usage quota)."
                      >
                        {model.context_window.toLocaleString()} context/req
                      </span>
                      {model.max_output_tokens ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">
                            max out {model.max_output_tokens.toLocaleString()}
                          </span>
                        </>
                      ) : null}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs ui-text-muted">
                      <span>
                        {model.has_key
                          ? `Key ending in ...${model.key_last4}`
                          : 'No key needed'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span
                        className="font-mono tabular-nums"
                        title="Cumulative tokens used across all requests to this key. Does not reset automatically when a rate limit refreshes."
                      >
                        Used total: {model.total_tokens_in.toLocaleString()} in /{' '}
                        {model.total_tokens_out.toLocaleString()} out
                      </span>
                      {(model.total_tokens_in > 0 || model.total_tokens_out > 0) && (
                        <button
                          type="button"
                          disabled={isBusy || isFlagBusy}
                          onClick={() => void handleResetTokenUsage(model)}
                          aria-label={`Reset token usage counter for ${model.display_name}`}
                          className="ui-text-secondary hover:ui-text underline underline-offset-2 disabled:opacity-50"
                        >
                          Reset
                        </button>
                      )}
                      {fallbackCount > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums ui-text-secondary">
                            Backup on {fallbackCount} agent{fallbackCount === 1 ? '' : 's'}
                          </span>
                        </>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-1.5 text-xs">
                      <label className="ui-text-secondary inline-flex cursor-pointer items-center gap-1.5 font-medium">
                        <input
                          type="checkbox"
                          disabled={isBusy || isFlagBusy}
                          checked={Boolean(model.is_free)}
                          onChange={(e) =>
                            void handleUpdateModelFlags(model, { is_free: e.target.checked })
                          }
                          aria-label={`Free model: ${model.display_name}`}
                          className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                        />
                        <span>Free model</span>
                      </label>

                      <label className="ui-text-secondary inline-flex cursor-pointer items-center gap-1.5 font-medium">
                        <input
                          type="checkbox"
                          disabled={isBusy || isFlagBusy}
                          checked={Boolean(model.disabled)}
                          onChange={(e) =>
                            void handleUpdateModelFlags(model, { disabled: e.target.checked })
                          }
                          aria-label={`Disabled: ${model.display_name}`}
                          className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                        />
                        <span>Disabled</span>
                      </label>

                      <label className="ui-text-muted inline-flex items-center gap-1.5">
                        <span>Max out:</span>
                        <input
                          type="number"
                          min={1}
                          step={1}
                          disabled={isBusy || isFlagBusy}
                          key={`${model.id}-${model.max_output_tokens ?? ''}`}
                          defaultValue={model.max_output_tokens ?? ''}
                          placeholder="Default"
                          aria-label={`Max output tokens for ${model.display_name}`}
                          onBlur={(e) => {
                            const raw = e.target.value.trim();
                            const nextVal = raw ? Number(raw) : null;
                            const normalized =
                              nextVal !== null && Number.isFinite(nextVal) && nextVal > 0
                                ? Math.floor(nextVal)
                                : null;
                            if (normalized !== (model.max_output_tokens ?? null)) {
                              void handleUpdateModelFlags(model, { max_output_tokens: normalized });
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                            if (e.key === 'Enter') {
                              e.currentTarget.blur();
                            }
                          }}
                          className="glass-input w-24 rounded-lg px-2 py-0.5 font-mono text-xs tabular-nums"
                        />
                      </label>
                    </div>

                    {nonChat && (
                      <p className="mt-1 text-xs text-[var(--danger-text)]">
                        Not a chat model{model.non_chat_reason ? ` (${model.non_chat_reason})` : ''} — blocked from agents, backups, All-models auto-failover, and the Orchestrator.
                      </p>
                    )}

                    {model.disabled && (
                      <p className="ui-text-muted mt-1 text-xs">
                        Disabled — skipped by all agents, manual backups, and All-models auto-failover.
                      </p>
                    )}

                    {model.last_error && (
                      <p className="notice-error mt-1.5 rounded-xl px-3 py-1.5 text-xs">
                        {humanizeErrorMessage(model.last_error, undefined, {
                          cooldownUntilMs: model.cooldown_until,
                          now: nowMs,
                        })}
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <LoadingButton
                      type="button"
                      loading={isBusy}
                      loadingLabel="Checking..."
                      idleIcon={<RefreshCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                      disabled={isFlagBusy || isCheckingDelete}
                      onClick={() => void handleRecheck(model)}
                      className="btn-secondary inline-flex min-h-[40px] items-center gap-1 whitespace-nowrap rounded-xl px-3 py-2 text-xs font-medium disabled:opacity-50 md:min-h-0 md:px-2.5 md:py-1.5"
                    >
                      Re-check
                    </LoadingButton>
                    <button
                      type="button"
                      disabled={isBusy || isCheckingDelete}
                      onClick={() => {
                        setReplaceTarget(model);
                        setNewKeyInput('');
                        setReplaceError(null);
                      }}
                      className="btn-secondary inline-flex min-h-[40px] items-center gap-1 whitespace-nowrap rounded-xl px-3 py-2 text-xs font-medium disabled:opacity-50 md:min-h-0 md:px-2.5 md:py-1.5"
                    >
                      <KeyRound className="h-3.5 w-3.5" />
                      <span>Replace key</span>
                    </button>
                    <LoadingButton
                      type="button"
                      loading={isCheckingDelete}
                      loadingLabel="Checking..."
                      idleIcon={<Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                      disabled={isBusy}
                      onClick={() => void openDeleteConfirm(model)}
                      aria-label={`Delete model ${model.display_name}`}
                      className="btn-danger-outline inline-flex min-h-[40px] items-center gap-1 whitespace-nowrap rounded-xl px-3 py-2 text-xs font-medium disabled:opacity-50 md:min-h-0 md:px-2.5 md:py-1.5"
                    >
                      Delete
                    </LoadingButton>
                  </div>
                </div>
              </TiltCard>
            );
          })}
        </div>
      )}

      {/* Replace Key Modal */}
      <Modal
        open={Boolean(replaceTarget)}
        onClose={() => setReplaceTarget(null)}
        labelledBy="replace-key-title"
        busy={replaceBusy}
        closeOnBackdrop={!replaceBusy}
      >
        {replaceTarget && (
          <form onSubmit={handleReplaceKeySubmit} className="space-y-4">
            <div className="flex items-start justify-between">
              <h2
                id="replace-key-title"
                className="text-base font-semibold ui-text"
              >
                Replace key for {replaceTarget.display_name}
              </h2>
              <button
                type="button"
                aria-label="Close dialog"
                disabled={replaceBusy}
                onClick={() => setReplaceTarget(null)}
                className="btn-ghost -mr-2 -mt-2 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg disabled:opacity-50 md:mr-0 md:mt-0 md:h-auto md:w-auto md:p-1"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <p className="text-xs ui-text-muted">
              We&apos;ll verify the new key before replacing the saved one.
            </p>

            <div>
              <label
                htmlFor="replace-key-input"
                className="mb-1 block text-xs font-medium ui-text-secondary"
              >
                New API key
              </label>
              <input
                id="replace-key-input"
                type="password"
                autoComplete="off"
                data-modal-autofocus
                required={!isLocalProviderUrl(replaceTarget.base_url)}
                value={newKeyInput}
                onChange={(e) => setNewKeyInput(e.target.value)}
                placeholder="Paste your new API key"
                className="glass-input w-full rounded-xl px-3 py-2 font-mono text-sm placeholder:font-sans"
              />
            </div>

            {replaceBusy ? (
              <LoadingBlock
                label={replaceStatus || 'Verifying new key...'}
                size="sm"
                variant="inset"
                showStillWorking
              />
            ) : (
              replaceStatus && <p className="text-xs ui-text-accent">{replaceStatus}</p>
            )}

            {replaceError && (
              <p
                role="alert"
                className="notice-error rounded-xl px-3 py-2 text-xs"
              >
                {replaceError}
              </p>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={replaceBusy}
                onClick={() => setReplaceTarget(null)}
                className="btn-secondary rounded-xl px-4 py-2 text-sm font-medium"
              >
                Cancel
              </button>
              <LoadingButton
                type="submit"
                loading={replaceBusy}
                loadingLabel="Verifying..."
                className="btn-primary inline-flex items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-sm font-medium disabled:opacity-50"
              >
                Verify &amp; update
              </LoadingButton>
            </div>
          </form>
        )}
      </Modal>

      {/* Delete confirmation dialog */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Remove model?"
        description={
          deleteTarget
            ? deleteTarget.assignments.length > 0
              ? `"${deleteTarget.model.display_name}" is currently assigned below. Removing it will clear those assignments and delete the saved key.`
              : `Permanently remove "${deleteTarget.model.display_name}" and its saved key?`
            : ''
        }
        details={deleteTarget?.assignments.map(
          (a) =>
            `${a.projectName} · ${a.agentName} (${a.kind} — ${
              a.usage === 'fallback'
                ? `backup #${a.fallbackPosition ?? '?'}`
                : 'primary'
            })`
        )}
        confirmLabel="Remove model"
        tone="danger"
        busy={deleteBusy}
        onConfirm={confirmDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}
