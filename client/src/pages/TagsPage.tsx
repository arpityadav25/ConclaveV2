import React, { useMemo, useRef, useState } from 'react';
import { Download, Pencil, Plus, RotateCcw, Search, Trash2, Upload } from '@/components/icons';
import type { TagRecord } from '@/db/types';
import {
  deleteTag,
  importTagFiles,
  resetSeededTags,
  slugifyTagId,
  upsertTag,
} from '@/tags';
import { humanizeErrorMessage } from '@/providers';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { LoadingButton } from '@/components/Loading';
import { TiltCard } from '@/components/TiltCard';
import { triggerBlobDownload } from '@/utils/download';

interface TagsPageProps {
  tags: TagRecord[];
  onRefresh: () => Promise<void>;
}

interface TagDraft {
  id: string;
  name: string;
  category: string;
  mission: string;
  focus_areas: string;
  challenges: string;
  out_of_scope: string;
  output_format: string;
}

const EMPTY_DRAFT: TagDraft = {
  id: '',
  name: '',
  category: 'Technical',
  mission: '',
  focus_areas: '',
  challenges: '',
  out_of_scope: '',
  output_format: '',
};

function draftFromTag(tag: TagRecord): TagDraft {
  return {
    id: tag.id,
    name: tag.name,
    category: tag.category,
    mission: tag.mission,
    focus_areas: tag.focus_areas.join('\n'),
    challenges: tag.challenges.join('\n'),
    out_of_scope: tag.out_of_scope.join('\n'),
    output_format: tag.output_format,
  };
}

function splitLines(value: string): string[] {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function downloadJson(fileName: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  triggerBlobDownload(fileName, blob);
}

export function TagsPage({ tags, onRefresh }: TagsPageProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedCategory, setSelectedCategory] = useState<string>('All');
  const [search, setSearch] = useState('');
  const [selectedTagId, setSelectedTagId] = useState<string | null>(tags[0]?.id ?? null);

  const [editing, setEditing] = useState<'new' | 'edit' | null>(null);
  const [draft, setDraft] = useState<TagDraft>(EMPTY_DRAFT);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [resetting, setResetting] = useState(false);

  const [confirmDelete, setConfirmDelete] = useState<TagRecord | null>(null);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [feedback, setFeedback] = useState<{
    tone: 'ok' | 'error';
    message: string;
    details?: string[];
  } | null>(null);

  const categories = useMemo(() => {
    const unique = Array.from(new Set(tags.map((t) => t.category))).sort();
    return ['All', ...unique];
  }, [tags]);

  const filteredTags = useMemo(() => {
    const q = search.trim().toLowerCase();
    return tags.filter((t) => {
      if (selectedCategory !== 'All' && t.category !== selectedCategory) return false;
      if (!q) return true;
      return (
        t.name.toLowerCase().includes(q) ||
        t.id.toLowerCase().includes(q) ||
        t.mission.toLowerCase().includes(q) ||
        t.category.toLowerCase().includes(q)
      );
    });
  }, [tags, selectedCategory, search]);

  const selectedTag = useMemo(() => {
    return tags.find((t) => t.id === selectedTagId) ?? filteredTags[0] ?? null;
  }, [tags, selectedTagId, filteredTags]);

  function startCreate() {
    setEditing('new');
    setDraft(EMPTY_DRAFT);
    setFormError(null);
    setFeedback(null);
  }

  function startEdit(tag: TagRecord) {
    setEditing('edit');
    setDraft(draftFromTag(tag));
    setFormError(null);
    setFeedback(null);
  }

  async function handleSaveTag(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    setSaving(true);
    try {
      const id = draft.id.trim() || slugifyTagId(draft.name);
      const saved = await upsertTag({
        id,
        name: draft.name,
        category: draft.category,
        mission: draft.mission,
        focus_areas: splitLines(draft.focus_areas),
        challenges: splitLines(draft.challenges),
        out_of_scope: splitLines(draft.out_of_scope),
        output_format: draft.output_format,
      });
      await onRefresh();
      setSelectedTagId(saved.id);
      setEditing(null);
      setFeedback({
        tone: 'ok',
        message: `${editing === 'new' ? 'Created' : 'Updated'} role "${saved.name}".`,
      });
    } catch (err) {
      setFormError(humanizeErrorMessage(err, 'Could not save this role. Please check the fields.'));
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmDelete() {
    if (!confirmDelete || deleting) return;
    setDeleting(true);
    try {
      const target = confirmDelete;
      const cleared = await deleteTag(target.id);
      await onRefresh();
      if (selectedTagId === target.id) {
        setSelectedTagId(null);
      }
      setFeedback({
        tone: 'ok',
        message:
          cleared > 0
            ? `Deleted "${target.name}" and removed it from ${cleared} team member(s).`
            : `Deleted "${target.name}".`,
      });
      setConfirmDelete(null);
      setEditing(null);
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, 'Could not delete this role. Please try again.'),
      });
      setConfirmDelete(null);
    } finally {
      setDeleting(false);
    }
  }

  async function handleResetDefaults() {
    if (resetting) return;
    setResetting(true);
    try {
      const count = await resetSeededTags();
      await onRefresh();
      setConfirmResetOpen(false);
      setEditing(null);
      setFeedback({
        tone: 'ok',
        message: `Restored ${count} built-in role tags.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, 'Could not restore built-in role tags.'),
      });
      setConfirmResetOpen(false);
    } finally {
      setResetting(false);
    }
  }

  function handleExportAll() {
    const exportList = tags.map((t) => ({
      id: t.id,
      name: t.name,
      category: t.category,
      mission: t.mission,
      focus_areas: t.focus_areas,
      challenges: t.challenges,
      out_of_scope: t.out_of_scope,
      output_format: t.output_format,
    }));
    const dateStamp = new Date().toISOString().slice(0, 10);
    downloadJson(`conclave-tags-${dateStamp}.json`, exportList);
    setFeedback({
      tone: 'ok',
      message: `Exported ${exportList.length} role tags.`,
    });
  }

  async function handleImportFiles(e: React.ChangeEvent<HTMLInputElement>) {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;
    if (importing) return;
    setImporting(true);
    setFeedback(null);
    try {
      const files = await Promise.all(
        Array.from(fileList).map(async (f) => ({
          name: f.name,
          text: await f.text(),
        }))
      );
      const summary = await importTagFiles(files);
      await onRefresh();

      if (summary.errors.length > 0 && summary.importedCount === 0) {
        setFeedback({
          tone: 'error',
          message: 'No roles were imported because the file format was not valid.',
          details: summary.errors.map((err) => humanizeErrorMessage(err, err)),
        });
      } else if (summary.errors.length > 0) {
        setFeedback({
          tone: 'error',
          message: `Imported ${summary.importedCount} role(s) (${summary.createdIds.length} new, ${summary.updatedIds.length} updated), with ${summary.errors.length} issue(s).`,
          details: summary.errors.map((err) => humanizeErrorMessage(err, err)),
        });
      } else {
        setFeedback({
          tone: 'ok',
          message: `Imported ${summary.importedCount} role(s): ${summary.createdIds.length} new, ${summary.updatedIds.length} updated.`,
        });
      }
    } catch (err) {
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(err, 'Could not import those role files.'),
      });
    } finally {
      setImporting(false);
      e.target.value = '';
    }
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <header className="glass-divider flex flex-col gap-3 border-b pb-5 lg:flex-row lg:items-end lg:justify-between">
        <div className="max-w-md">
          <h1 className="ui-text text-2xl font-semibold tracking-tight">Role Tags</h1>
          <p className="ui-text-muted mt-1 text-sm">
            Reusable specialist profiles saved in your browser. Give each team member one main role
            and up to two extra roles.
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 lg:flex-nowrap">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".json,application/json"
            className="hidden"
            onChange={handleImportFiles}
            aria-label="Import tag JSON files"
          />
          <LoadingButton
            type="button"
            loading={importing}
            loadingLabel="Importing..."
            idleIcon={<Upload className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            onClick={() => fileInputRef.current?.click()}
            className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-xs font-medium disabled:opacity-50"
          >
            Import
          </LoadingButton>
          <button
            type="button"
            onClick={handleExportAll}
            className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-xs font-medium"
          >
            <Download className="h-3.5 w-3.5" />
            <span>Export</span>
          </button>
          <button
            type="button"
            onClick={() => setConfirmResetOpen(true)}
            className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-xs font-medium"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>Restore defaults</span>
          </button>
          <button
            type="button"
            onClick={startCreate}
            className="btn-primary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3.5 py-2 text-xs font-medium"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>New role</span>
          </button>
        </div>
      </header>

      {feedback && (
        <div
          role={feedback.tone === 'error' ? 'alert' : 'status'}
          className={`rounded-xl px-4 py-3 text-sm ${
            feedback.tone === 'error' ? 'notice-error' : 'notice-ok'
          }`}
        >
          <p>{feedback.message}</p>
          {feedback.details && feedback.details.length > 0 && (
            <ul className="mt-2 list-disc space-y-1 pl-5 text-xs">
              {feedback.details.map((err, i) => (
                <li key={i}>{err}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Search + category filter bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div
          role="group"
          aria-label="Filter roles by category"
          className="glass-inset mobile-scroll-tabs flex flex-nowrap items-center gap-1 overflow-x-auto rounded-xl p-1 md:flex-wrap md:overflow-visible"
        >
          {categories.map((cat) => {
            const active = selectedCategory === cat;
            return (
              <button
                key={cat}
                type="button"
                aria-pressed={active}
                onClick={() => setSelectedCategory(cat)}
                className={`min-h-[38px] shrink-0 whitespace-nowrap rounded-lg px-3.5 py-2 text-xs font-medium transition-colors md:min-h-0 md:px-3 md:py-1.5 ${
                  active
                    ? 'bg-[var(--glass-active-bg)] ui-text font-semibold'
                    : 'ui-text-muted hover:ui-text hover:bg-[var(--glass-hover-bg)]'
                }`}
              >
                {cat}
              </button>
            );
          })}
        </div>

        <div className="relative w-full sm:w-64">
          <Search className="ui-text-muted pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search roles..."
            aria-label="Search role tags"
            className="glass-input w-full rounded-xl py-1.5 pl-8 pr-3 text-sm"
          />
        </div>
      </div>

      {/* Master-detail grid */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* List */}
        <div className="space-y-1.5 lg:col-span-5">
          {filteredTags.length === 0 ? (
            <TiltCard className="glass-panel ui-text-muted rounded-2xl border-dashed p-6 text-center text-sm">
              No roles match your search.
            </TiltCard>
          ) : (
            filteredTags.map((tag) => {
              const active = editing === null && selectedTag?.id === tag.id;
              return (
                <TiltCard
                  key={tag.id}
                  maxTilt={6}
                  liftPx={4}
                  scaleOnHover={1.016}
                  className={`rounded-2xl ${
                    active ? 'glass-panel-orchestrator' : 'glass-panel'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setEditing(null);
                      setSelectedTagId(tag.id);
                    }}
                    className="w-full rounded-2xl p-3.5 text-left"
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="ui-text font-medium">{tag.name}</span>
                      <span className="ui-text-muted shrink-0 text-xs">{tag.category}</span>
                    </div>
                    <p className="ui-text-muted mt-1 line-clamp-2 text-xs leading-relaxed">
                      {tag.mission}
                    </p>
                  </button>
                </TiltCard>
              );
            })
          )}
        </div>

        {/* Detail or Editor */}
        <div className="lg:sticky lg:top-8 lg:col-span-7 lg:self-start">
          {editing ? (
            <TiltCard maxTilt={3.5} flattenOnFocus className="glass-panel rounded-2xl p-5">
            <form onSubmit={handleSaveTag} className="space-y-4">
              <div className="glass-divider flex items-center justify-between border-b pb-3">
                <h2 className="ui-text text-base font-semibold">
                  {editing === 'new' ? 'Create role' : `Edit ${draft.name}`}
                </h2>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="tag-name"
                    className="ui-text-secondary mb-1 block text-xs font-medium"
                  >
                    Name
                  </label>
                  <input
                    id="tag-name"
                    type="text"
                    required
                    value={draft.name}
                    onChange={(e) => {
                      const nextName = e.target.value;
                      setDraft((d) => ({
                        ...d,
                        name: nextName,
                        id: editing === 'new' ? slugifyTagId(nextName) : d.id,
                      }));
                    }}
                    className="glass-input w-full rounded-xl px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label
                    htmlFor="tag-id"
                    className="ui-text-secondary mb-1 block text-xs font-medium"
                  >
                    Short ID
                  </label>
                  <input
                    id="tag-id"
                    type="text"
                    required
                    disabled={editing === 'edit'}
                    value={draft.id}
                    onChange={(e) => setDraft((d) => ({ ...d, id: e.target.value }))}
                    placeholder="e.g. security-reviewer"
                    className="glass-input w-full rounded-xl px-3 py-2 font-mono text-sm disabled:opacity-60"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="tag-category"
                  className="ui-text-secondary mb-1 block text-xs font-medium"
                >
                  Category
                </label>
                <input
                  id="tag-category"
                  type="text"
                  required
                  value={draft.category}
                  onChange={(e) => setDraft((d) => ({ ...d, category: e.target.value }))}
                  placeholder="Technical, Writing, Research, Business, Cross-cutting"
                  className="glass-input w-full rounded-xl px-3 py-2 text-sm"
                />
              </div>

              <div>
                <label
                  htmlFor="tag-mission"
                  className="ui-text-secondary mb-1 block text-xs font-medium"
                >
                  Mission
                </label>
                <textarea
                  id="tag-mission"
                  required
                  rows={2}
                  value={draft.mission}
                  onChange={(e) => setDraft((d) => ({ ...d, mission: e.target.value }))}
                  className="glass-input w-full rounded-xl px-3 py-2 text-sm"
                />
              </div>

              <div>
                <label
                  htmlFor="tag-focus"
                  className="ui-text-secondary mb-1 block text-xs font-medium"
                >
                  Focus areas (one per line)
                </label>
                <textarea
                  id="tag-focus"
                  required
                  rows={3}
                  value={draft.focus_areas}
                  onChange={(e) => setDraft((d) => ({ ...d, focus_areas: e.target.value }))}
                  className="glass-input w-full rounded-xl px-3 py-2 text-sm"
                />
              </div>

              <div>
                <label
                  htmlFor="tag-challenges"
                  className="ui-text-secondary mb-1 block text-xs font-medium"
                >
                  What this role should push back on (one per line)
                </label>
                <textarea
                  id="tag-challenges"
                  required
                  rows={3}
                  value={draft.challenges}
                  onChange={(e) => setDraft((d) => ({ ...d, challenges: e.target.value }))}
                  className="glass-input w-full rounded-xl px-3 py-2 text-sm"
                />
              </div>

              <div>
                <label
                  htmlFor="tag-out"
                  className="ui-text-secondary mb-1 block text-xs font-medium"
                >
                  Out of scope (one per line)
                </label>
                <textarea
                  id="tag-out"
                  required
                  rows={2}
                  value={draft.out_of_scope}
                  onChange={(e) => setDraft((d) => ({ ...d, out_of_scope: e.target.value }))}
                  className="glass-input w-full rounded-xl px-3 py-2 text-sm"
                />
              </div>

              <div>
                <label
                  htmlFor="tag-format"
                  className="ui-text-secondary mb-1 block text-xs font-medium"
                >
                  Expected reply style
                </label>
                <textarea
                  id="tag-format"
                  required
                  rows={2}
                  value={draft.output_format}
                  onChange={(e) => setDraft((d) => ({ ...d, output_format: e.target.value }))}
                  className="glass-input w-full rounded-xl px-3 py-2 text-sm"
                />
              </div>

              {formError && (
                <p role="alert" className="notice-error rounded-xl px-3 py-2 text-xs">
                  {formError}
                </p>
              )}

              <div className="flex items-center gap-2 pt-1">
                <LoadingButton
                  type="submit"
                  loading={saving}
                  loadingLabel="Saving..."
                  className="btn-primary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-medium disabled:opacity-50"
                >
                  Save role
                </LoadingButton>
                <button
                  type="button"
                  onClick={() => {
                    setEditing(null);
                    setFormError(null);
                  }}
                  className="btn-secondary rounded-xl px-4 py-2 text-sm font-medium"
                >
                  Cancel
                </button>
              </div>
            </form>
            </TiltCard>
          ) : selectedTag ? (
            <TiltCard as="article" maxTilt={3.5} className="glass-panel space-y-5 rounded-2xl p-6">
              <div className="glass-divider flex flex-wrap items-start justify-between gap-3 border-b pb-4">
                <div>
                  <div className="ui-text-muted flex flex-wrap items-center gap-2 text-xs">
                    <span>{selectedTag.category}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono">{selectedTag.id}</span>
                    <span aria-hidden="true">·</span>
                    <span>{selectedTag.is_seeded ? 'Built-in' : 'Custom'}</span>
                  </div>
                  <h2 className="ui-text mt-1 text-xl font-semibold">{selectedTag.name}</h2>
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => startEdit(selectedTag)}
                    className="btn-secondary inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                    <span>Edit</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(selectedTag)}
                    aria-label={`Delete tag ${selectedTag.name}`}
                    className="btn-danger-outline inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Delete</span>
                  </button>
                </div>
              </div>

              <div>
                <h3 className="ui-text-muted text-xs font-semibold">Mission</h3>
                <p className="ui-text-secondary mt-1 text-sm leading-relaxed">
                  {selectedTag.mission}
                </p>
              </div>

              <div>
                <h3 className="ui-text-muted text-xs font-semibold">Focus areas</h3>
                <ul className="ui-text-secondary mt-1.5 list-disc space-y-1 pl-5 text-sm">
                  {selectedTag.focus_areas.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>

              <div>
                <h3 className="ui-text-muted text-xs font-semibold">Pushes back on</h3>
                <ul className="ui-text-secondary mt-1.5 list-disc space-y-1 pl-5 text-sm">
                  {selectedTag.challenges.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>

              <div>
                <h3 className="ui-text-muted text-xs font-semibold">Out of scope</h3>
                <ul className="ui-text-secondary mt-1.5 list-disc space-y-1 pl-5 text-sm">
                  {selectedTag.out_of_scope.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>

              <div>
                <h3 className="ui-text-muted text-xs font-semibold">Expected reply style</h3>
                <p className="ui-text-secondary mt-1 text-sm leading-relaxed">
                  {selectedTag.output_format}
                </p>
              </div>
            </TiltCard>
          ) : (
            <TiltCard className="glass-panel ui-text-muted rounded-2xl border-dashed p-10 text-center text-sm">
              Choose a role to see its details.
            </TiltCard>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={Boolean(confirmDelete)}
        title="Delete role tag?"
        description={
          confirmDelete
            ? `Delete "${confirmDelete.name}"? Team members using it will have that role cleared.`
            : ''
        }
        confirmLabel="Delete role"
        tone="danger"
        busy={deleting}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setConfirmDelete(null)}
      />

      <ConfirmDialog
        open={confirmResetOpen}
        title="Restore built-in roles?"
        description="This restores all built-in role tags to their default descriptions. Any custom roles you created with different IDs are kept."
        confirmLabel="Restore defaults"
        busy={resetting}
        onConfirm={() => void handleResetDefaults()}
        onCancel={() => setConfirmResetOpen(false)}
      />
    </div>
  );
}
