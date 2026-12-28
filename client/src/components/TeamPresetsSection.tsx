import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronRight,
  Download,
  Edit3,
  Plus,
  RotateCcw,
  Trash2,
  Upload,
  Users,
} from '@/components/icons';
import type { TeamPresetRecord } from '@/db/types';
import {
  applySlotsToProject,
  createTeamPresetFromProject,
  deleteTeamPreset,
  formatPresetExportJson,
  importTeamPresets,
  parsePresetImportJson,
  previewApplySlotsToProject,
  renameTeamPreset,
  resetBuiltinTeamPresetsToDefaults,
  type SlotApplyPlan,
} from '@/presets';
import { humanizeErrorMessage } from '@/providers';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Modal } from '@/components/Modal';
import { LoadingButton } from '@/components/Loading';
import { TiltCard } from '@/components/TiltCard';
import { triggerBlobDownload } from '@/utils/download';

interface TeamPresetsSectionProps {
  projectId: string;
  specialistCount: number;
  presets: TeamPresetRecord[];
  onRefresh: () => Promise<void>;
}

export function TeamPresetsSection({
  projectId,
  specialistCount,
  presets,
  onRefresh,
}: TeamPresetsSectionProps) {
  const importRef = useRef<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const [checkingPresetId, setCheckingPresetId] = useState<string | null>(null);

  // Create preset modal
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');

  // Rename preset modal
  const [renameTarget, setRenameTarget] = useState<TeamPresetRecord | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameDescDraft, setRenameDescDraft] = useState('');

  // Delete confirm
  const [deleteTarget, setDeleteTarget] = useState<TeamPresetRecord | null>(null);

  // Apply confirm with overwrite preview
  const [applyTarget, setApplyTarget] = useState<{
    preset: TeamPresetRecord;
    plan: SlotApplyPlan;
  } | null>(null);

  useEffect(() => {
    setCreateOpen(false);
    setNewName('');
    setNewDesc('');
    setRenameTarget(null);
    setRenameDraft('');
    setRenameDescDraft('');
    setDeleteTarget(null);
    setApplyTarget(null);
    setCheckingPresetId(null);
    setFeedback(null);
  }, [projectId]);

  async function handleCreatePreset(e: React.FormEvent) {
    e.preventDefault();
    if (!newName.trim()) return;
    setBusy(true);
    setFeedback(null);
    try {
      const created = await createTeamPresetFromProject(projectId, newName, newDesc);
      setCreateOpen(false);
      setNewName('');
      setNewDesc('');
      await onRefresh();
      setFeedback({
        tone: 'ok',
        text: `Saved preset "${created.name}" (${created.agents.length} roles).`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: humanizeErrorMessage(err, 'Could not save that team preset.'),
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleRenamePreset(e: React.FormEvent) {
    e.preventDefault();
    if (!renameTarget || !renameDraft.trim()) return;
    setBusy(true);
    setFeedback(null);
    try {
      await renameTeamPreset(renameTarget.id, renameDraft, renameDescDraft);
      setRenameTarget(null);
      await onRefresh();
      setFeedback({ tone: 'ok', text: `Renamed preset to "${renameDraft.trim()}".` });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: humanizeErrorMessage(err, 'Could not rename that team preset.'),
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteConfirm() {
    if (!deleteTarget) return;
    setBusy(true);
    setFeedback(null);
    try {
      const name = deleteTarget.name;
      await deleteTeamPreset(deleteTarget.id);
      setDeleteTarget(null);
      await onRefresh();
      setFeedback({ tone: 'ok', text: `Deleted preset "${name}".` });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: humanizeErrorMessage(err, 'Could not delete that preset.'),
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleRequestApply(preset: TeamPresetRecord) {
    if (checkingPresetId) return;
    setFeedback(null);
    setCheckingPresetId(preset.id);
    try {
      const plan = await previewApplySlotsToProject(projectId, preset.agents);
      setApplyTarget({ preset, plan });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: humanizeErrorMessage(err, 'Could not prepare the team preview.'),
      });
    } finally {
      setCheckingPresetId(null);
    }
  }

  async function handleApplyConfirm() {
    if (!applyTarget) return;
    setBusy(true);
    setFeedback(null);
    try {
      const name = applyTarget.preset.name;
      const res = await applySlotsToProject(projectId, applyTarget.preset.agents);
      setApplyTarget(null);
      await onRefresh();
      const warningText =
        res.missingTagWarnings.length > 0 ? ` Notes: ${res.missingTagWarnings.join(' ')}` : '';
      setFeedback({
        tone: 'ok',
        text: `Applied "${name}" (${res.appliedCount} members). Your assigned models and backups were kept.${warningText}`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: humanizeErrorMessage(err, 'Could not apply that preset.'),
      });
    } finally {
      setBusy(false);
    }
  }

  function handleExportPreset(preset: TeamPresetRecord) {
    const json = formatPresetExportJson(preset);
    const blob = new Blob([json], { type: 'application/json' });
    triggerBlobDownload(`preset-${preset.id}.json`, blob);
  }

  async function handleImportFiles(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    if (files.length === 0) return;
    if (importing) return;
    setImporting(true);
    setFeedback(null);
    try {
      const valid = [];
      const errors: string[] = [];
      for (const file of files) {
        const text = await file.text();
        const res = parsePresetImportJson(file.name, text);
        valid.push(...res.presets);
        errors.push(...res.errors);
      }
      if (valid.length > 0) {
        const summary = await importTeamPresets(valid);
        await onRefresh();
        setFeedback({
          tone: errors.length > 0 ? 'error' : 'ok',
          text: `Imported ${summary.created} new and updated ${summary.updated} preset(s).${
            errors.length > 0 ? ` Issues: ${errors.join(' | ')}` : ''
          }`,
        });
      } else {
        setFeedback({
          tone: 'error',
          text: humanizeErrorMessage(
            errors.join(' | '),
            'No valid team presets were found in the selected file(s).'
          ),
        });
      }
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: humanizeErrorMessage(err, 'Could not import team preset files.'),
      });
    } finally {
      setImporting(false);
      e.target.value = '';
    }
  }

  async function handleResetBuiltins() {
    setBusy(true);
    setFeedback(null);
    try {
      const count = await resetBuiltinTeamPresetsToDefaults();
      await onRefresh();
      setFeedback({
        tone: 'ok',
        text: `Restored ${count} built-in team presets. Your custom presets were kept.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: humanizeErrorMessage(err, 'Could not restore built-in presets.'),
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
    <TiltCard as="section" maxTilt={3.5} flattenOnFocus className="glass-panel rounded-2xl">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="section-label-heading ui-text hover:ui-text-accent flex items-center gap-2 text-sm font-semibold transition-colors"
        >
          <ChevronRight
            className="chevron-rotate h-4 w-4 shrink-0"
            data-open={open}
            aria-hidden="true"
          />
          <Users className="ui-text-muted h-4 w-4" />
          <span>Saved teams ({presets.length})</span>
        </button>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={specialistCount === 0}
            onClick={() => {
              setOpen(true);
              setCreateOpen(true);
            }}
            className="btn-secondary inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-xs font-medium disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Save current team</span>
          </button>

          <input
            ref={importRef}
            type="file"
            multiple
            accept=".json,application/json"
            className="hidden"
            onChange={(e) => void handleImportFiles(e)}
            aria-label="Import team preset JSON files"
          />
          <LoadingButton
            type="button"
            loading={importing}
            loadingLabel="Importing..."
            idleIcon={<Upload className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            onClick={() => {
              setOpen(true);
              importRef.current?.click();
            }}
            className="btn-secondary inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-xs font-medium disabled:opacity-50"
          >
            Import
          </LoadingButton>

          <LoadingButton
            type="button"
            loading={busy}
            loadingLabel="Restoring..."
            idleIcon={<RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            onClick={() => void handleResetBuiltins()}
            className="btn-secondary inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-xs font-medium disabled:opacity-50"
          >
            Restore built-ins
          </LoadingButton>
        </div>
      </div>

      {feedback && (
        <div
          role={feedback.tone === 'error' ? 'alert' : 'status'}
          className={`animate-notice-in mx-4 mb-3 rounded-xl px-3 py-2 text-xs ${
            feedback.tone === 'error' ? 'notice-error' : 'notice-ok'
          }`}
        >
          {feedback.text}
        </div>
      )}

      <div className="collapse-region" data-open={open} aria-hidden={!open}>
        <div className="collapse-inner">
          <div className="glass-divider border-t p-4">
            <p className="ui-text-muted mb-3 text-xs">
              Saved teams store member names and roles only (up to 6 members, up to 2 extra roles
              each). Applying a preset never changes your assigned models or backups.
            </p>

            {presets.length === 0 ? (
              <p className="ui-text-muted py-4 text-center text-xs">No saved teams yet.</p>
            ) : (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {presets.map((preset) => (
                  <TiltCard
                    key={preset.id}
                    maxTilt={7}
                    liftPx={5}
                    scaleOnHover={1.02}
                    className="glass-inset flex flex-col justify-between gap-3 rounded-xl p-3"
                  >
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="ui-text text-xs font-semibold">{preset.name}</h3>
                      <span className="ui-text-muted text-[10px] font-medium uppercase">
                        {preset.builtin ? 'Built-in' : 'Custom'} · {preset.agents.length} roles
                      </span>
                    </div>
                    {preset.description && (
                      <p className="ui-text-muted text-xs">{preset.description}</p>
                    )}
                    <ul className="ui-text-secondary space-y-0.5 pt-1 text-[11px]">
                      {preset.agents.map((a, idx) => (
                        <li key={idx}>
                          <span className="ui-text font-medium">{a.name}</span>:{' '}
                          {a.primary_tag ?? 'no main role'}
                          {a.secondary_tags.length > 0 ? ` + ${a.secondary_tags.join(', ')}` : ''}
                        </li>
                      ))}
                    </ul>
                  </div>

                  <div className="glass-divider flex flex-wrap items-center gap-1.5 border-t pt-2">
                    <LoadingButton
                      type="button"
                      loading={checkingPresetId === preset.id}
                      loadingLabel="Checking..."
                      idleIcon={<Check className="h-3 w-3 shrink-0" aria-hidden="true" />}
                      onClick={() => void handleRequestApply(preset)}
                      className="btn-primary inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium disabled:opacity-50"
                    >
                      Apply
                    </LoadingButton>
                    <button
                      type="button"
                      onClick={() => {
                        setRenameTarget(preset);
                        setRenameDraft(preset.name);
                        setRenameDescDraft(preset.description);
                      }}
                      className="btn-secondary inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium"
                    >
                      <Edit3 className="h-3 w-3" />
                      <span>Rename</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleExportPreset(preset)}
                      className="btn-secondary inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium"
                    >
                      <Download className="h-3 w-3" />
                      <span>Export</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(preset)}
                      className="btn-danger-outline inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>Delete</span>
                    </button>
                  </div>
                  </TiltCard>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </TiltCard>

      {/* Save preset modal */}
      <Modal
        open={createOpen}
        labelledBy="preset-create-title"
        onClose={() => setCreateOpen(false)}
      >
        <h2 id="preset-create-title" className="ui-text mb-3 text-base font-semibold">
          Save current team
        </h2>
        <form onSubmit={(e) => void handleCreatePreset(e)} className="space-y-3">
          <div>
            <label
              htmlFor="preset-new-name"
              className="ui-text-secondary mb-1 block text-xs font-medium"
            >
              Team name
            </label>
            <input
              id="preset-new-name"
              type="text"
              required
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="e.g. Security Review Squad"
              className="glass-input w-full rounded-xl px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label
              htmlFor="preset-new-desc"
              className="ui-text-secondary mb-1 block text-xs font-medium"
            >
              Description (optional)
            </label>
            <input
              id="preset-new-desc"
              type="text"
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
              placeholder="Short note on when to use this team"
              className="glass-input w-full rounded-xl px-3 py-2 text-sm"
            />
          </div>
          <p className="ui-text-muted text-xs">
            Saves only member names and roles. Assigned models and backups stay separate.
          </p>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setCreateOpen(false)}
              className="btn-secondary rounded-xl px-3 py-1.5 text-xs font-medium"
            >
              Cancel
            </button>
            <LoadingButton
              type="submit"
              loading={busy}
              loadingLabel="Saving..."
              className="btn-primary inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
            >
              Save team
            </LoadingButton>
          </div>
        </form>
      </Modal>

      {/* Rename preset modal */}
      <Modal
        open={Boolean(renameTarget)}
        labelledBy="preset-rename-title"
        onClose={() => setRenameTarget(null)}
      >
        <h2 id="preset-rename-title" className="ui-text mb-3 text-base font-semibold">
          Rename saved team
        </h2>
        <form onSubmit={(e) => void handleRenamePreset(e)} className="space-y-3">
          <div>
            <label
              htmlFor="preset-rename-name"
              className="ui-text-secondary mb-1 block text-xs font-medium"
            >
              Team name
            </label>
            <input
              id="preset-rename-name"
              type="text"
              required
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              className="glass-input w-full rounded-xl px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label
              htmlFor="preset-rename-desc"
              className="ui-text-secondary mb-1 block text-xs font-medium"
            >
              Description
            </label>
            <input
              id="preset-rename-desc"
              type="text"
              value={renameDescDraft}
              onChange={(e) => setRenameDescDraft(e.target.value)}
              className="glass-input w-full rounded-xl px-3 py-2 text-sm"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setRenameTarget(null)}
              className="btn-secondary rounded-xl px-3 py-1.5 text-xs font-medium"
            >
              Cancel
            </button>
            <LoadingButton
              type="submit"
              loading={busy}
              loadingLabel="Saving..."
              className="btn-primary inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
            >
              Save changes
            </LoadingButton>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Delete saved team?"
        description={
          deleteTarget
            ? `Delete "${deleteTarget.name}"? Built-in presets can be restored later with "Restore built-ins".`
            : ''
        }
        confirmLabel="Delete team"
        tone="danger"
        busy={busy}
        onConfirm={() => void handleDeleteConfirm()}
        onCancel={() => setDeleteTarget(null)}
      />

      <ConfirmDialog
        open={Boolean(applyTarget)}
        title={applyTarget ? `Apply "${applyTarget.preset.name}"?` : ''}
        description="This updates your team member names and roles. Assigned models and backups will stay the same."
        details={
          applyTarget
            ? [
                ...applyTarget.plan.overwriteSummary,
                ...(applyTarget.plan.missingTagWarnings.length > 0
                  ? applyTarget.plan.missingTagWarnings.map((w) => `Note: ${w}`)
                  : []),
              ]
            : undefined
        }
        confirmLabel="Apply team"
        busy={busy}
        onConfirm={() => void handleApplyConfirm()}
        onCancel={() => setApplyTarget(null)}
      />
    </>
  );
}
