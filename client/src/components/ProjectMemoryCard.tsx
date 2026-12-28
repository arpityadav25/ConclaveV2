import React, { useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Pencil,
  RefreshCw,
  Trash2,
} from '@/components/icons';
import type { ProjectMemoryRecord } from '@/db/types';
import {
  PROJECT_MEMORY_WORD_LIMIT,
  clearProjectMemory,
  countBriefWords,
  getProjectMemory,
  refreshProjectMemoryFromRun,
  saveProjectMemory,
} from '@/engine/projectMemory';
import { sanitizeModelOutput } from '@/engine/untrusted';
import { humanizeErrorMessage } from '@/providers';
import { ConfirmDialog } from './ConfirmDialog';
import { LoadingButton } from './Loading';
import { TiltCard } from './TiltCard';

interface ProjectMemoryCardProps {
  projectId: string;
  projectName?: string | null;
  memory?: ProjectMemoryRecord | null;
  collabTestMode?: boolean;
  canRefresh?: boolean;
  disabled?: boolean;
  collapsible?: boolean;
  defaultExpanded?: boolean;
  onMemoryChange?: (next: ProjectMemoryRecord | null) => void;
}

function originLabel(by: ProjectMemoryRecord['generated_by']): string {
  if (by === 'orchestrator') return 'Written by Orchestrator';
  if (by === 'user') return 'Edited by you';
  return 'Auto summary';
}

export function ProjectMemoryCard({
  projectId,
  projectName,
  memory: controlledMemory,
  collabTestMode = false,
  canRefresh = true,
  disabled = false,
  collapsible = false,
  defaultExpanded = true,
  onMemoryChange,
}: ProjectMemoryCardProps) {
  const isControlled = controlledMemory !== undefined;
  const [internalMemory, setInternalMemory] = useState<ProjectMemoryRecord | null>(null);
  const memory = isControlled ? controlledMemory : internalMemory;

  const [expanded, setExpanded] = useState(collapsible ? defaultExpanded : true);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (isControlled) return;
    let cancelled = false;
    setInternalMemory(null);
    getProjectMemory(projectId)
      .then((rec) => {
        if (!cancelled) setInternalMemory(rec);
      })
      .catch(() => {
        if (!cancelled) setInternalMemory(null);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, isControlled]);

  useEffect(() => {
    setEditing(false);
    setDraft('');
    setFeedback(null);
    setConfirmClearOpen(false);
  }, [projectId]);

  const applyUpdate = (next: ProjectMemoryRecord | null) => {
    if (!isControlled) setInternalMemory(next);
    onMemoryChange?.(next);
  };

  const hasBrief = Boolean(memory?.brief.trim());
  const briefWords = countBriefWords(memory?.brief ?? '');
  const draftWords = countBriefWords(draft);

  function openEditor() {
    setDraft(memory?.brief ?? '');
    setEditing(true);
    setExpanded(true);
    setFeedback(null);
  }

  async function handleSave() {
    if (saving || disabled) return;
    if (!draft.trim()) {
      setFeedback({ tone: 'error', text: 'Write a brief before saving, or use Clear to remove it.' });
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const saved = await saveProjectMemory(projectId, draft, 'user');
      applyUpdate(saved);
      setEditing(false);
      setFeedback({
        tone: 'ok',
        text:
          draftWords > PROJECT_MEMORY_WORD_LIMIT
            ? `Saved project memory (trimmed to ${PROJECT_MEMORY_WORD_LIMIT} words).`
            : 'Saved project memory.',
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: humanizeErrorMessage(err, 'Could not save project memory.'),
      });
    } finally {
      setSaving(false);
    }
  }

  async function handleRefresh() {
    if (refreshing || disabled) return;
    setRefreshing(true);
    setFeedback(null);
    try {
      const updated = await refreshProjectMemoryFromRun(projectId, {
        testMode: collabTestMode,
      });
      if (!updated) {
        setFeedback({
          tone: 'error',
          text: 'No review run data found yet. Finish a team review first, or add your own notes.',
        });
        return;
      }
      applyUpdate(updated);
      setExpanded(true);
      setEditing(false);
      setFeedback({
        tone: 'ok',
        text:
          updated.generated_by === 'orchestrator'
            ? 'Refreshed rolling brief using the Orchestrator.'
            : 'Refreshed rolling brief from the latest review.',
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: humanizeErrorMessage(err, 'Could not refresh project memory.'),
      });
    } finally {
      setRefreshing(false);
    }
  }

  async function handleClearConfirm() {
    if (clearing || disabled) return;
    setClearing(true);
    setFeedback(null);
    try {
      await clearProjectMemory(projectId);
      applyUpdate(null);
      setConfirmClearOpen(false);
      setEditing(false);
      setFeedback({ tone: 'ok', text: 'Cleared project memory.' });
    } catch (err) {
      setConfirmClearOpen(false);
      setFeedback({
        tone: 'error',
        text: humanizeErrorMessage(err, 'Could not clear project memory.'),
      });
    } finally {
      setClearing(false);
    }
  }

  const metaParts: string[] = [];
  if (memory) {
    metaParts.push(`${briefWords} / ${PROJECT_MEMORY_WORD_LIMIT} words`);
    metaParts.push(originLabel(memory.generated_by));
    if (memory.source_requirements_version) {
      metaParts.push(`v${memory.source_requirements_version}`);
    }
    if (memory.source_rounds > 0) {
      metaParts.push(`${memory.source_rounds} round${memory.source_rounds === 1 ? '' : 's'}`);
    }
    metaParts.push(new Date(memory.updated_at).toLocaleString());
  }

  const bodyVisible = !collapsible || expanded;

  return (
    <>
    <TiltCard as="section" maxTilt={3.5} flattenOnFocus className="glass-panel rounded-2xl p-5">
      <div className="flex flex-col gap-3 md:flex-row md:flex-wrap md:items-start md:justify-between">
        <div className="w-full min-w-0 md:w-auto md:flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="ui-text text-sm font-semibold sm:text-base">
              Project memory (rolling brief)
            </h2>
            {hasBrief && (
              <span className="ui-text-muted text-[11px] tabular-nums">
                {briefWords} words
              </span>
            )}
          </div>
          <p className="ui-text-muted mt-0.5 text-xs">
            {projectName
              ? `Non-binding cross-run context for "${projectName}". Never overrides your selected requirements.`
              : 'Non-binding cross-run context carried between reviews. Never overrides your selected requirements.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {collapsible && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
              className="btn-secondary inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs font-medium"
            >
              {expanded ? (
                <>
                  <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Hide</span>
                </>
              ) : (
                <>
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{hasBrief ? 'View brief' : 'Open'}</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {!bodyVisible && hasBrief && (
        <p className="ui-text-secondary mt-2 line-clamp-2 text-xs">
          {sanitizeModelOutput(memory!.brief).replace(/\s+/g, ' ')}
        </p>
      )}

      {bodyVisible && (
        <div className="mt-4 space-y-3">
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

          {editing ? (
            <div className="space-y-2">
              <textarea
                aria-label="Project memory brief"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                rows={9}
                disabled={saving || disabled}
                placeholder="Accepted decisions, open gaps, unverified claims, and what changed in requirements..."
                className="glass-input w-full rounded-xl p-3 text-base leading-relaxed sm:text-xs"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span
                  className={`text-[11px] tabular-nums ${
                    draftWords > PROJECT_MEMORY_WORD_LIMIT
                      ? 'text-[var(--warn-text)]'
                      : 'ui-text-muted'
                  }`}
                >
                  {draftWords} / {PROJECT_MEMORY_WORD_LIMIT} words
                  {draftWords > PROJECT_MEMORY_WORD_LIMIT ? ' (will trim on save)' : ''}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      setEditing(false);
                      setFeedback(null);
                    }}
                    className="btn-secondary rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <LoadingButton
                    type="button"
                    loading={saving}
                    loadingLabel="Saving..."
                    disabled={disabled || !draft.trim()}
                    onClick={() => void handleSave()}
                    className="btn-primary inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                  >
                    Save brief
                  </LoadingButton>
                </div>
              </div>
            </div>
          ) : hasBrief ? (
            <>
              <div className="glass-inset rounded-xl p-3.5 text-xs leading-relaxed whitespace-pre-wrap ui-text-secondary">
                {sanitizeModelOutput(memory!.brief)}
              </div>
              <p className="ui-text-muted text-[11px] tabular-nums">
                {metaParts.join(' · ')}
              </p>
            </>
          ) : (
            <p className="glass-inset ui-text-muted rounded-xl px-3.5 py-3 text-xs">
              No project memory yet. It updates automatically when a review finishes, or you can
              write your own internal brief here.
            </p>
          )}

          {!editing && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={disabled}
                onClick={openEditor}
                className="btn-secondary inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
              >
                <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{hasBrief ? 'Edit' : 'Add notes'}</span>
              </button>
              {canRefresh && (
                <LoadingButton
                  type="button"
                  loading={refreshing}
                  loadingLabel="Refreshing..."
                  idleIcon={<RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
                  disabled={disabled}
                  onClick={() => void handleRefresh()}
                  className="btn-secondary inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                >
                  Refresh from latest run
                </LoadingButton>
              )}
              {hasBrief && (
                <button
                  type="button"
                  disabled={disabled || clearing}
                  onClick={() => setConfirmClearOpen(true)}
                  className="btn-danger-outline inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Clear</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </TiltCard>

      <ConfirmDialog
        open={confirmClearOpen}
        title="Clear project memory?"
        description="This permanently removes the saved rolling internal brief for this project. Past runs and requirements versions are not affected."
        confirmLabel="Clear memory"
        tone="danger"
        busy={clearing}
        onConfirm={() => void handleClearConfirm()}
        onCancel={() => setConfirmClearOpen(false)}
      />
    </>
  );
}
