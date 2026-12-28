import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  Download,
  MessageSquarePlus,
  Pencil,
  RotateCcw,
  Sparkles,
  X,
} from '@/components/icons';
import type {
  NonFunctionalRequirementGroup,
  ProjectRecord,
  RequirementRecord,
  RequirementsContent,
} from '@/db/types';
import {
  BOILERPLATE_OVERLAP_THRESHOLD,
  activateRequirementsVersion,
  approveRequirementsVersion,
  buildApproveDialogDescription,
  checkDraftThinness,
  computeTokenOverlap,
  createRevisionDraftFromVersion,
  generateRequirementsDraft,
  getUnconfirmedVersionBannerText,
  listOrchestratorMessages,
  listRequirementsVersions,
  sendOrchestratorMessage,
  updateDraftRequirements,
  validateRequirementsContent,
  type DraftThinnessFlag,
} from '@/orchestrator';
import { executeGenerateDraftFlow } from '@/orchestrator/requirementsDraftFlow';
import { inferFinalOutputMode } from '@/engine/finalOutputLogic';
import { humanizeErrorMessage } from '@/providers';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { LoadingBlock, LoadingButton } from '@/components/Loading';
import { TiltCard } from '@/components/TiltCard';
import { buildTextDownloadFilename } from '@/utils/plainText';
import { formatRequirementsPlainText } from '@/utils/textExportFormatters';
import { triggerTextDownload } from '@/utils/download';
import { sanitizeModelOutput } from '@/engine/untrusted';

interface RequirementsPageProps {
  project: ProjectRecord | null;
  focusVersionId?: string | null;
  requirementsLocked?: boolean;
  onRequestChangesInChat: (promptText: string) => void;
  onOpenChat?: () => void;
  onRefreshWorkspace: () => Promise<void>;
}

function linesToArray(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function statusLabel(status: RequirementRecord['status']): { text: string; tone: string } {
  if (status === 'approved') {
    return { text: 'Approved', tone: 'text-[var(--ok-text)]' };
  }
  if (status === 'superseded') {
    return { text: 'Earlier version', tone: 'ui-text-muted' };
  }
  return { text: 'Draft', tone: 'text-[var(--warn-text)]' };
}

function createdByLabel(createdBy: RequirementRecord['created_by']): string | null {
  if (createdBy === 'orchestrator') return 'Written by Orchestrator';
  if (createdBy === 'user') return 'Written by you';
  return null;
}

const LOCKED_ACTION_TITLE =
  'Locked while a team review is running or paused. Stop or reset the review on the Collaboration page first.';

export interface UnconfirmedVersionBannerProps {
  selected: { status: string; content: RequirementsContent } | null | undefined;
  draftVersion: { id: string; version: number } | null | undefined;
  creatingRevision: boolean;
  requirementsLocked: boolean;
  onSelectDraft: (draftId: string) => void;
  onCreateRevision: () => void;
}

export function UnconfirmedVersionBanner({
  selected,
  draftVersion,
  creatingRevision,
  requirementsLocked,
  onSelectDraft,
  onCreateRevision,
}: UnconfirmedVersionBannerProps) {
  const unconfirmedBanner = getUnconfirmedVersionBannerText(selected, draftVersion);
  if (!unconfirmedBanner) return null;
  return (
    <div className="notice-warn flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-3 text-sm">
      <span>{unconfirmedBanner}</span>
      {draftVersion ? (
        <button
          type="button"
          onClick={() => onSelectDraft(draftVersion.id)}
          className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium"
        >
          <span>Open draft v{draftVersion.version}</span>
        </button>
      ) : (
        <LoadingButton
          type="button"
          loading={creatingRevision}
          loadingLabel="Starting draft..."
          idleIcon={<Copy className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
          disabled={requirementsLocked}
          title={requirementsLocked ? LOCKED_ACTION_TITLE : undefined}
          onClick={onCreateRevision}
          className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
        >
          Start new draft
        </LoadingButton>
      )}
    </div>
  );
}

export type AssumptionAction = 'confirm' | 'move_to_questions' | 'delete';

export function applyAssumptionAction(
  content: RequirementsContent,
  index: number,
  action: AssumptionAction
): RequirementsContent {
  const item = content.assumptions[index];
  if (item === undefined) return content;
  const assumptions = content.assumptions.filter((_, i) => i !== index);
  const important_decisions = [...content.important_decisions];
  const open_questions = [...content.open_questions];

  if (action === 'confirm') {
    const confirmedText = `Confirmed by you: ${item}`;
    if (!important_decisions.includes(confirmedText)) {
      important_decisions.push(confirmedText);
    }
  } else if (action === 'move_to_questions') {
    if (!open_questions.includes(item)) {
      open_questions.push(item);
    }
  }

  return {
    ...content,
    assumptions,
    important_decisions,
    open_questions,
  };
}

export function hasFinalOutputContent(content: RequirementsContent): boolean {
  const fo = content.final_output;
  if (!fo) return false;
  return Boolean(fo.deliverable.trim() || fo.structure.trim() || fo.format.trim());
}

export function applyBulkAssumptionAction(
  content: RequirementsContent,
  action: 'confirm_all' | 'delete_all'
): RequirementsContent {
  if (content.assumptions.length === 0) return content;
  const important_decisions = [...content.important_decisions];
  if (action === 'confirm_all') {
    for (const item of content.assumptions) {
      const confirmedText = `Confirmed by you: ${item}`;
      if (!important_decisions.includes(confirmedText)) {
        important_decisions.push(confirmedText);
      }
    }
  }
  return {
    ...content,
    assumptions: [],
    important_decisions,
  };
}

export function toggleFinalOutputConfirmed(
  content: RequirementsContent,
  confirmed: boolean
): RequirementsContent {
  if (!hasFinalOutputContent(content) || !content.final_output) return content;
  return {
    ...content,
    final_output: {
      ...content.final_output,
      confirmed,
    },
  };
}

export function buildThinnessFollowUpPrompt(flags: readonly DraftThinnessFlag[]): string {
  const items = flags.map((f) => f.label).join('; ');
  return `The current requirements draft looks thin on: ${items}. Please ask me focused questions to cover these gaps before I revise or approve it.`;
}

export interface DraftThinnessBannerProps {
  flags: readonly DraftThinnessFlag[];
  busy: boolean;
  onAskOrchestrator: () => void;
}

export function DraftThinnessBanner({
  flags,
  busy,
  onAskOrchestrator,
}: DraftThinnessBannerProps) {
  if (flags.length === 0) return null;
  return (
    <div className="notice-warn flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-3 text-sm">
      <span>This draft looks thin: {flags.map((f) => f.label).join(', ')}.</span>
      <LoadingButton
        type="button"
        loading={busy}
        loadingLabel="Sending..."
        disabled={busy}
        onClick={onAskOrchestrator}
        className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
      >
        Ask the Orchestrator to cover these
      </LoadingButton>
    </div>
  );
}

function formatDate(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatNfrForEdit(groups: NonFunctionalRequirementGroup[]): string {
  return groups
    .map((g) => `[${g.category}]\n${g.items.join('\n')}`)
    .join('\n\n');
}

function parseNfrFromEdit(text: string): NonFunctionalRequirementGroup[] {
  const groups: NonFunctionalRequirementGroup[] = [];
  let current: NonFunctionalRequirementGroup | null = null;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const headerMatch = line.match(/^\[(.+)\]$/);
    if (headerMatch) {
      if (current && current.items.length > 0) groups.push(current);
      current = { category: headerMatch[1].trim(), items: [] };
      continue;
    }
    if (!current) {
      current = { category: 'General', items: [] };
    }
    current.items.push(line.replace(/^[-*]\s*/, ''));
  }
  if (current && current.items.length > 0) groups.push(current);
  return groups;
}

export function RequirementsPage({
  project,
  focusVersionId,
  requirementsLocked = false,
  onRequestChangesInChat,
  onOpenChat,
  onRefreshWorkspace,
}: RequirementsPageProps) {
  const [versions, setVersions] = useState<RequirementRecord[]>([]);
  const [userCorpus, setUserCorpus] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [cancellingGen, setCancellingGen] = useState(false);
  const [genStatus, setGenStatus] = useState('');
  const [savingDraft, setSavingDraft] = useState(false);
  const [sendingThinnessPrompt, setSendingThinnessPrompt] = useState(false);
  const [creatingRevision, setCreatingRevision] = useState(false);
  const [approving, setApproving] = useState(false);
  const [activatingId, setActivatingId] = useState<string | null>(null);
  const [confirmApproveOpen, setConfirmApproveOpen] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; message: string } | null>(null);
  const mountedRef = useRef(true);
  const activeProjectIdRef = useRef<string | null>(project?.id ?? null);
  const loadSeqRef = useRef(0);
  const genAbortRef = useRef<AbortController | null>(null);
  const approveTriggerRef = useRef<HTMLButtonElement | null>(null);
  const approveRegionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      genAbortRef.current?.abort();
      genAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    activeProjectIdRef.current = project?.id ?? null;
  }, [project?.id]);

  // Edit mode state (drafts only)
  const [editing, setEditing] = useState(false);
  const [editProjectName, setEditProjectName] = useState('');
  const [editObjective, setEditObjective] = useState('');
  const [editProblem, setEditProblem] = useState('');
  const [editOutcome, setEditOutcome] = useState('');
  const [editOutputDeliverable, setEditOutputDeliverable] = useState('');
  const [editOutputStructure, setEditOutputStructure] = useState('');
  const [editOutputFormat, setEditOutputFormat] = useState('');
  const [editOutputConfirmed, setEditOutputConfirmed] = useState(false);
  const [editFunctional, setEditFunctional] = useState('');
  const [editNfr, setEditNfr] = useState('');
  const [editConstraints, setEditConstraints] = useState('');
  const [editAssumptions, setEditAssumptions] = useState('');
  const [editQuestions, setEditQuestions] = useState('');
  const [editDecisions, setEditDecisions] = useState('');

  const loadVersions = useCallback(
    async (projectId: string, preferredId?: string | null) => {
      const seq = ++loadSeqRef.current;
      setLoading(true);
      try {
        const [rows, messages] = await Promise.all([
          listRequirementsVersions(projectId),
          listOrchestratorMessages(projectId),
        ]);
        if (!mountedRef.current || activeProjectIdRef.current !== projectId || loadSeqRef.current !== seq) {
          return;
        }
        setVersions(rows);
        setUserCorpus(
          messages
            .filter((m) => m.author === 'user' && m.event_kind !== 'model_swap')
            .map((m) => m.content)
            .join('\n')
        );
        const match =
          (preferredId ? rows.find((r) => r.id === preferredId) : undefined) ??
          rows[0] ??
          null;
        setSelectedId(match?.id ?? null);
      } catch (err) {
        if (mountedRef.current && activeProjectIdRef.current === projectId && loadSeqRef.current === seq) {
          setFeedback({
            tone: 'error',
            message: humanizeErrorMessage(
              err,
              'Could not load requirements versions. Please try again.'
            ),
          });
        }
      } finally {
        if (mountedRef.current && activeProjectIdRef.current === projectId && loadSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    if (genAbortRef.current) {
      genAbortRef.current.abort();
      genAbortRef.current = null;
    }
    setGenerating(false);
    setCancellingGen(false);
    setGenStatus('');
    setSavingDraft(false);
    setSendingThinnessPrompt(false);
    setCreatingRevision(false);
    setActivatingId(null);
    setConfirmApproveOpen(false);
    setEditing(false);
    setFeedback(null);
    if (!project) {
      loadSeqRef.current += 1;
      setLoading(false);
      setVersions([]);
      setUserCorpus('');
      setSelectedId(null);
      return;
    }
    void loadVersions(project.id, focusVersionId);
  }, [project, focusVersionId, loadVersions]);

  const selected = useMemo(
    () => versions.find((v) => v.id === selectedId) ?? null,
    [versions, selectedId]
  );

  const approvedVersion = useMemo(
    () => versions.find((v) => v.status === 'approved') ?? null,
    [versions]
  );
  const draftVersion = useMemo(
    () => versions.find((v) => v.status === 'draft') ?? null,
    [versions]
  );

  const thinnessFlags = useMemo(() => {
    if (!selected || selected.status !== 'draft') return [];
    const mode = inferFinalOutputMode(selected.content, project?.name);
    return checkDraftThinness(selected.content, mode);
  }, [selected, project?.name]);

  const showInlineApproveOptions =
    confirmApproveOpen &&
    selected?.status === 'draft' &&
    ((hasFinalOutputContent(selected.content) && !selected.content.final_output?.confirmed) ||
      selected.content.assumptions.length > 0);

  useEffect(() => {
    if (!showInlineApproveOptions) return;
    approveRegionRef.current?.focus({ preventScroll: false });
  }, [showInlineApproveOptions]);

  async function handleAskOrchestratorAboutThinness() {
    if (!project || !selected || selected.status !== 'draft') return;
    if (thinnessFlags.length === 0 || sendingThinnessPrompt) return;
    const projectId = project.id;
    const promptText = buildThinnessFollowUpPrompt(thinnessFlags);
    setSendingThinnessPrompt(true);
    setFeedback(null);
    try {
      const res = await sendOrchestratorMessage(projectId, promptText, []);
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return;
      if (res.error) {
        setFeedback({
          tone: 'error',
          message: humanizeErrorMessage(res.error, 'Could not send message to the Orchestrator.'),
        });
        return;
      }
      onOpenChat?.();
    } catch (err) {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setFeedback({
          tone: 'error',
          message: humanizeErrorMessage(err, 'Could not send message to the Orchestrator.'),
        });
      }
    } finally {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setSendingThinnessPrompt(false);
      }
    }
  }

  async function saveQuickDraftUpdate(
    nextContent: RequirementsContent,
    errorFallback: string,
    okMessage?: string
  ) {
    if (!project || !selected || selected.status !== 'draft') return false;
    if (requirementsLocked || savingDraft) return false;
    const validation = validateRequirementsContent(nextContent);
    if (!validation.ok) {
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(validation.errors.join(' '), errorFallback),
      });
      return false;
    }
    const projectId = project.id;
    const targetId = selected.id;
    setSavingDraft(true);
    setFeedback(null);
    try {
      await updateDraftRequirements(targetId, validation.content);
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return false;
      await loadVersions(projectId, targetId);
      await onRefreshWorkspace();
      if (okMessage && mountedRef.current && activeProjectIdRef.current === projectId) {
        setFeedback({ tone: 'ok', message: okMessage });
      }
      return true;
    } catch (err) {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setFeedback({
          tone: 'error',
          message: humanizeErrorMessage(err, 'Could not update your draft. Please try again.'),
        });
      }
      return false;
    } finally {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setSavingDraft(false);
      }
    }
  }

  async function handleAssumptionAction(index: number, action: AssumptionAction) {
    if (!selected) return;
    await saveQuickDraftUpdate(
      applyAssumptionAction(selected.content, index, action),
      'Could not update this assumption.'
    );
  }

  async function handleBulkAssumptionAction(action: 'confirm_all' | 'delete_all') {
    if (!selected) return;
    const count = selected.content.assumptions.length;
    if (count === 0) return;
    await saveQuickDraftUpdate(
      applyBulkAssumptionAction(selected.content, action),
      'Could not update assumptions.',
      action === 'confirm_all'
        ? `Moved ${count} assumption${count === 1 ? '' : 's'} to Confirmed decisions.`
        : `Cleared ${count} assumption${count === 1 ? '' : 's'} from Draft v${selected.version}.`
    );
  }

  async function handleToggleFinalOutputConfirmed(confirmed: boolean) {
    if (!selected) return;
    await saveQuickDraftUpdate(
      toggleFinalOutputConfirmed(selected.content, confirmed),
      'Could not update Final Output confirmation.',
      confirmed
        ? `Final Output confirmed on Draft v${selected.version}.`
        : `Final Output marked as awaiting confirmation on Draft v${selected.version}.`
    );
  }

  function startEditing(record: RequirementRecord) {
    setEditProjectName(record.content.project_overview.project_name);
    setEditObjective(record.content.project_overview.objective);
    setEditProblem(record.content.project_overview.problem);
    setEditOutcome(record.content.project_overview.intended_outcome);
    setEditOutputDeliverable(record.content.final_output?.deliverable ?? '');
    setEditOutputStructure(record.content.final_output?.structure ?? '');
    setEditOutputFormat(record.content.final_output?.format ?? '');
    setEditOutputConfirmed(Boolean(record.content.final_output?.confirmed));
    setEditFunctional(record.content.functional_requirements.join('\n'));
    setEditNfr(formatNfrForEdit(record.content.non_functional_requirements));
    setEditConstraints(record.content.constraints.join('\n'));
    setEditAssumptions(record.content.assumptions.join('\n'));
    setEditQuestions(record.content.open_questions.join('\n'));
    setEditDecisions(record.content.important_decisions.join('\n'));
    setEditing(true);
    setFeedback(null);
  }

  async function saveDraftEdits(e: React.FormEvent) {
    e.preventDefault();
    if (!project || !selected || selected.status !== 'draft') return;

    const deliverableTrim = editOutputDeliverable.trim();
    const structureTrim = editOutputStructure.trim();
    const formatTrim = editOutputFormat.trim();
    const hasFinalOutput = Boolean(deliverableTrim || structureTrim || formatTrim);

    const candidate: RequirementsContent = {
      project_overview: {
        project_name: editProjectName.trim(),
        objective: editObjective.trim(),
        problem: editProblem.trim(),
        intended_outcome: editOutcome.trim(),
      },
      ...(hasFinalOutput
        ? {
            final_output: {
              deliverable: deliverableTrim,
              structure: structureTrim,
              format: formatTrim,
              confirmed: editOutputConfirmed,
            },
          }
        : {}),
      functional_requirements: linesToArray(editFunctional),
      non_functional_requirements: parseNfrFromEdit(editNfr),
      constraints: linesToArray(editConstraints),
      assumptions: linesToArray(editAssumptions),
      open_questions: linesToArray(editQuestions),
      important_decisions: linesToArray(editDecisions),
    };

    const validation = validateRequirementsContent(candidate);
    if (!validation.ok) {
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(
          validation.errors.join(' '),
          'Please check the highlighted sections and try saving again.'
        ),
      });
      return;
    }

    if (savingDraft) return;
    const projectId = project.id;
    const targetId = selected.id;
    const targetVersion = selected.version;
    setSavingDraft(true);
    try {
      await updateDraftRequirements(targetId, validation.content);
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return;
      setEditing(false);
      await loadVersions(projectId, targetId);
      await onRefreshWorkspace();
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setFeedback({ tone: 'ok', message: `Saved your changes to Draft v${targetVersion}.` });
      }
    } catch (err) {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setFeedback({
          tone: 'error',
          message: humanizeErrorMessage(err, 'Could not save your draft. Please try again.'),
        });
      }
    } finally {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setSavingDraft(false);
      }
    }
  }

  function handleCancelGenerate() {
    if (!genAbortRef.current || cancellingGen) return;
    setCancellingGen(true);
    setGenStatus('Cancelling draft...');
    genAbortRef.current.abort();
  }

  async function handleGenerateDraft() {
    if (!project || generating) return;
    const projectId = project.id;
    const controller = new AbortController();
    genAbortRef.current = controller;
    try {
      await executeGenerateDraftFlow(projectId, controller, {
        generate: generateRequirementsDraft,
        isCurrentProject: (pid) => mountedRef.current && activeProjectIdRef.current === pid,
        onSuccess: async (pid, draftId) => {
          setEditing(false);
          await loadVersions(pid, draftId);
          await onRefreshWorkspace();
        },
        onStateChange: (next) => {
          setGenerating(next.generating);
          setCancellingGen(next.cancelling);
          setGenStatus(next.status);
          if (next.feedback) setFeedback(next.feedback);
          else if (next.generating) setFeedback(null);
        },
        formatError: (err, fallback) =>
          humanizeErrorMessage(typeof err === 'string' || err instanceof Error ? err : null, fallback),
      });
    } finally {
      if (genAbortRef.current === controller) {
        genAbortRef.current = null;
      }
    }
  }

  async function handleApproveWithQuickFix(opts: {
    confirmOutput?: boolean;
    assumptions?: 'confirm_all' | 'delete_all';
  }) {
    if (!project || !selected || selected.status !== 'draft' || approving || savingDraft) return;
    const projectId = project.id;
    const targetId = selected.id;
    let nextContent = selected.content;
    if (opts.confirmOutput && hasFinalOutputContent(nextContent) && !nextContent.final_output?.confirmed) {
      nextContent = toggleFinalOutputConfirmed(nextContent, true);
    }
    if (opts.assumptions && nextContent.assumptions.length > 0) {
      nextContent = applyBulkAssumptionAction(nextContent, opts.assumptions);
    }
    const validation = validateRequirementsContent(nextContent);
    if (!validation.ok) {
      setFeedback({
        tone: 'error',
        message: humanizeErrorMessage(
          validation.errors.join(' '),
          'Could not update this draft before approving.'
        ),
      });
      return;
    }
    setApproving(true);
    try {
      await updateDraftRequirements(targetId, validation.content);
      const approved = await approveRequirementsVersion(targetId, 'user');
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return;
      setConfirmApproveOpen(false);
      setEditing(false);
      await loadVersions(projectId, approved.id);
      await onRefreshWorkspace();
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setFeedback({
          tone: 'ok',
          message: `Approved version v${approved.version}. Earlier approved versions stay saved in history.`,
        });
      }
    } catch (err) {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setFeedback({
          tone: 'error',
          message: humanizeErrorMessage(err, 'Could not approve this version. Please try again.'),
        });
        setConfirmApproveOpen(false);
      }
    } finally {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setApproving(false);
      }
    }
  }

  async function handleApprove() {
    if (!project || !selected || selected.status !== 'draft' || approving) return;
    const projectId = project.id;
    setApproving(true);
    try {
      const approved = await approveRequirementsVersion(selected.id, 'user');
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return;
      setConfirmApproveOpen(false);
      setEditing(false);
      await loadVersions(projectId, approved.id);
      await onRefreshWorkspace();
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setFeedback({
          tone: 'ok',
          message: `Approved version v${approved.version}. Earlier approved versions stay saved in history.`,
        });
      }
    } catch (err) {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setFeedback({
          tone: 'error',
          message: humanizeErrorMessage(err, 'Could not approve this version. Please try again.'),
        });
        setConfirmApproveOpen(false);
      }
    } finally {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setApproving(false);
      }
    }
  }

  async function handleActivateVersion(ver: RequirementRecord) {
    if (!project || activatingId || requirementsLocked) return;
    if (ver.status === 'approved') return;
    if (ver.status === 'draft') {
      setSelectedId(ver.id);
      setEditing(false);
      setFeedback(null);
      setConfirmApproveOpen(true);
      return;
    }
    const projectId = project.id;
    setActivatingId(ver.id);
    setFeedback(null);
    try {
      const activated = await activateRequirementsVersion(ver.id, 'user');
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return;
      await loadVersions(projectId, activated.id);
      await onRefreshWorkspace();
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setFeedback({
          tone: 'ok',
          message: `Version v${activated.version} is now active for review. All version history was kept.`,
        });
      }
    } catch (err) {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setFeedback({
          tone: 'error',
          message: humanizeErrorMessage(
            err,
            'Could not switch the active requirements version. Please try again.'
          ),
        });
      }
    } finally {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setActivatingId(null);
      }
    }
  }

  async function handleCreateRevision() {
    if (!project || !selected || creatingRevision) return;
    const projectId = project.id;
    const sourceId = selected.id;
    const sourceVersion = selected.version;
    setCreatingRevision(true);
    try {
      const rev = await createRevisionDraftFromVersion(sourceId);
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return;
      await loadVersions(projectId, rev.id);
      await onRefreshWorkspace();
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setFeedback({
          tone: 'ok',
          message: `Started Draft v${rev.version} from v${sourceVersion}. The original stays safe in history.`,
        });
      }
    } catch (err) {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setFeedback({
          tone: 'error',
          message: humanizeErrorMessage(err, 'Could not start a new draft. Please try again.'),
        });
      }
    } finally {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setCreatingRevision(false);
      }
    }
  }

  if (!project) {
    return (
      <TiltCard maxTilt={4} className="glass-panel mx-auto max-w-3xl rounded-2xl p-8 text-center">
        <h1 className="ui-text text-xl font-semibold">Requirements</h1>
        <p className="ui-text-muted mt-2 text-sm">
          Choose a project in the sidebar to review or approve its requirements.
        </p>
      </TiltCard>
    );
  }

  const statusSummary = approvedVersion
    ? draftVersion
      ? `Approved v${approvedVersion.version} · Draft v${draftVersion.version} waiting for review`
      : `Approved v${approvedVersion.version}`
    : draftVersion
      ? `Draft v${draftVersion.version} waiting for approval`
      : 'No draft yet';

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      {/* Header */}
      <header className="glass-divider flex flex-col gap-4 border-b pb-5 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="ui-text text-2xl font-semibold tracking-tight">Requirements</h1>
          <p className="ui-text-muted mt-1 text-sm">
            <span>{project.name}</span>
            <span className="mx-2 opacity-60">·</span>
            <span>{statusSummary}</span>
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={!selected}
            title={!selected ? 'No requirements version to download yet.' : undefined}
            onClick={() => {
              if (!selected) return;
              const txt = formatRequirementsPlainText(project.name, selected);
              if (!txt) return;
              triggerTextDownload(
                buildTextDownloadFilename(project.name, `requirements-v${selected.version}`),
                txt
              );
            }}
            className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-sm font-medium disabled:opacity-50"
          >
            <Download className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Download .txt</span>
          </button>
          <LoadingButton
            type="button"
            onClick={() => void handleGenerateDraft()}
            loading={generating}
            loadingLabel="Generating..."
            idleIcon={<Sparkles className="h-4 w-4 shrink-0" aria-hidden="true" />}
            disabled={requirementsLocked}
            title={requirementsLocked ? LOCKED_ACTION_TITLE : undefined}
            className="btn-primary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-4 py-2 text-sm font-medium disabled:opacity-50"
          >
            Generate draft
          </LoadingButton>
        </div>
      </header>

      {requirementsLocked && (
        <div className="notice-warn rounded-xl px-4 py-3 text-sm">
          Approved requirements are locked while a team review is running or paused. Stop or reset
          the review on the Collaboration page before making changes.
        </div>
      )}

      {feedback && (
        <div
          role={feedback.tone === 'error' ? 'alert' : 'status'}
          className={`flex items-start justify-between gap-3 rounded-xl px-4 py-3 text-sm ${
            feedback.tone === 'error' ? 'notice-error' : 'notice-ok'
          }`}
        >
          <span>{feedback.message}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            aria-label="Dismiss message"
            className="-mr-1 -mt-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg opacity-75 hover:opacity-100 md:mr-0 md:mt-0 md:h-auto md:w-auto md:p-0.5"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {generating && (
        <LoadingBlock
          label={genStatus || 'Generating draft...'}
          size="md"
          variant="panel"
          showStillWorking
          onCancel={handleCancelGenerate}
          cancelling={cancellingGen}
        />
      )}

      {loading ? (
        <LoadingBlock label="Loading requirements..." size="md" variant="panel" />
      ) : versions.length === 0 ? (
        <TiltCard maxTilt={4} className="glass-panel rounded-2xl border-dashed p-10 text-center">
          <p className="ui-text text-base font-medium">No requirements yet</p>
          <p className="ui-text-muted mx-auto mt-1.5 max-w-md text-sm">
            Chat through your idea with the Orchestrator, then select Generate draft to turn the
            conversation into a clear, reviewable brief.
          </p>
          <button
            type="button"
            onClick={() =>
              onRequestChangesInChat(
                'Let us clarify the core objective, functional scope, constraints, and open questions before generating a requirements draft.'
              )
            }
            className="btn-secondary mt-4 inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-medium"
          >
            <MessageSquarePlus className="h-4 w-4" />
            <span>Open Orchestrator Chat</span>
          </button>
        </TiltCard>
      ) : (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[260px_minmax(0,1fr)]">
          {/* Version History List */}
          <aside className="lg:sticky lg:top-8 lg:self-start">
            <TiltCard maxTilt={4} className="glass-panel space-y-2 rounded-2xl p-3">
              <h2 className="ui-text-muted px-2 py-1 text-xs font-semibold">
              Versions ({versions.length})
            </h2>
            <ul className="space-y-1">
              {versions.map((ver) => {
                const active = ver.id === selectedId;
                const st = statusLabel(ver.status);
                const isActivating = activatingId === ver.id;
                return (
                  <li
                    key={ver.id}
                    className={`rounded-xl transition-colors ${
                      active
                        ? 'bg-[var(--glass-active-bg)]'
                        : 'hover:bg-[var(--glass-hover-bg)]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedId(ver.id);
                        setEditing(false);
                        setFeedback(null);
                      }}
                      className={`w-full rounded-xl px-3 py-2 text-left transition-colors ${
                        active ? 'ui-text font-medium' : 'ui-text-secondary'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 text-sm font-medium">
                        <span className="tabular-nums">v{ver.version}</span>
                        <span className={`text-xs ${st.tone}`}>{st.text}</span>
                      </div>
                      <p className="ui-text-muted mt-0.5 tabular-nums text-[11px]">
                        {formatDate(ver.approved_at ?? ver.updated_at)}
                      </p>
                      {createdByLabel(ver.created_by) && (
                        <p className="ui-text-muted mt-0.5 text-[11px]">
                          {createdByLabel(ver.created_by)}
                        </p>
                      )}
                    </button>
                    {(ver.status === 'superseded' || ver.status === 'draft') && (
                      <div className="flex items-center justify-end px-2.5 pb-2">
                        <button
                          type="button"
                          disabled={
                            requirementsLocked ||
                            activatingId !== null ||
                            (ver.status === 'draft' && approving)
                          }
                          title={
                            requirementsLocked
                              ? LOCKED_ACTION_TITLE
                              : ver.status === 'superseded'
                                ? `Make v${ver.version} the active requirements brief for the next review`
                                : `Approve Draft v${ver.version} to use it for review`
                          }
                          onClick={() => void handleActivateVersion(ver)}
                          className="ui-text-accent inline-flex min-h-[36px] items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium hover:bg-[var(--glass-hover-bg)] disabled:cursor-not-allowed disabled:opacity-50 md:min-h-0 md:px-2 md:py-0.5"
                        >
                          <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span>
                            {ver.status === 'superseded'
                              ? isActivating
                                ? 'Activating...'
                                : 'Reactivate'
                              : 'Use for review'}
                          </span>
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            </TiltCard>
          </aside>

          {/* Selected version detail */}
          {selected && (
            <TiltCard as="section" maxTilt={3} flattenOnFocus className="glass-panel space-y-5 rounded-2xl p-5 sm:p-6">
              <div className="glass-divider flex flex-wrap items-start justify-between gap-3 border-b pb-4">
                <div>
                  <h2 className="ui-text text-lg font-semibold">Version {selected.version}</h2>
                  <p className="ui-text-muted mt-0.5 text-xs">
                    <span className={statusLabel(selected.status).tone}>
                      {statusLabel(selected.status).text}
                    </span>
                    <span className="mx-1.5">·</span>
                    <span className="tabular-nums">Updated {formatDate(selected.updated_at)}</span>
                    {selected.approved_at && (
                      <>
                        <span className="mx-1.5">·</span>
                        <span className="tabular-nums">
                          Approved {formatDate(selected.approved_at)}
                        </span>
                      </>
                    )}
                    {createdByLabel(selected.created_by) && (
                      <>
                        <span className="mx-1.5">·</span>
                        <span>{createdByLabel(selected.created_by)}</span>
                      </>
                    )}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {selected.status === 'draft' && !editing && (
                    <>
                      <button
                        type="button"
                        disabled={requirementsLocked}
                        title={requirementsLocked ? LOCKED_ACTION_TITLE : undefined}
                        onClick={() => startEditing(selected)}
                        className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        <span>Edit draft</span>
                      </button>
                      <button
                        ref={approveTriggerRef}
                        type="button"
                        disabled={requirementsLocked}
                        title={requirementsLocked ? LOCKED_ACTION_TITLE : undefined}
                        onClick={() => setConfirmApproveOpen(true)}
                        className="btn-success inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        <span>Approve version</span>
                      </button>
                    </>
                  )}
                  {selected.status === 'superseded' && (
                    <LoadingButton
                      type="button"
                      loading={activatingId === selected.id}
                      loadingLabel="Activating..."
                      idleIcon={<RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                      aria-label={`Use version ${selected.version} for review`}
                      disabled={requirementsLocked || activatingId !== null}
                      title={
                        requirementsLocked
                          ? LOCKED_ACTION_TITLE
                          : `Switch active requirements back to v${selected.version} without losing version history.`
                      }
                      onClick={() => void handleActivateVersion(selected)}
                      className="btn-primary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                    >
                      Use for review
                    </LoadingButton>
                  )}
                  {selected.status !== 'draft' && (
                    <LoadingButton
                      type="button"
                      loading={creatingRevision}
                      loadingLabel="Starting draft..."
                      idleIcon={<Copy className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                      disabled={requirementsLocked}
                      title={requirementsLocked ? LOCKED_ACTION_TITLE : undefined}
                      onClick={() => void handleCreateRevision()}
                      className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                    >
                      Start new draft
                    </LoadingButton>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      onRequestChangesInChat(
                        `Regarding requirements v${selected.version} (${selected.status}), please propose revisions for the following items: `
                      )
                    }
                    className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium"
                  >
                    <MessageSquarePlus className="h-3.5 w-3.5" />
                    <span>Discuss changes</span>
                  </button>
                </div>
              </div>

              <UnconfirmedVersionBanner
                selected={selected}
                draftVersion={draftVersion}
                creatingRevision={creatingRevision}
                requirementsLocked={requirementsLocked}
                onSelectDraft={(draftId) => {
                  setSelectedId(draftId);
                  setEditing(false);
                  setFeedback(null);
                }}
                onCreateRevision={() => void handleCreateRevision()}
              />

              {selected.status === 'draft' && (
                <DraftThinnessBanner
                  flags={thinnessFlags}
                  busy={sendingThinnessPrompt}
                  onAskOrchestrator={() => void handleAskOrchestratorAboutThinness()}
                />
              )}

              {confirmApproveOpen &&
                selected.status === 'draft' &&
                ((hasFinalOutputContent(selected.content) && !selected.content.final_output?.confirmed) ||
                  selected.content.assumptions.length > 0) && (() => {
                  const needsOutputConfirm =
                    hasFinalOutputContent(selected.content) && !selected.content.final_output?.confirmed;
                  const assumptionCount = selected.content.assumptions.length;
                  const parts: string[] = [];
                  if (needsOutputConfirm) parts.push('Final Output is not confirmed yet');
                  if (assumptionCount > 0) {
                    parts.push(
                      `${assumptionCount} assumption${assumptionCount === 1 ? ' is' : 's are'} still unconfirmed`
                    );
                  }
                  return (
                    <div
                      ref={approveRegionRef}
                      tabIndex={-1}
                      role="region"
                      aria-label="Approve draft options"
                      onKeyDown={(e) => {
                        if (e.key === 'Escape' && !approving && !savingDraft) {
                          e.preventDefault();
                          setConfirmApproveOpen(false);
                          approveTriggerRef.current?.focus({ preventScroll: true });
                        }
                      }}
                      className="notice-warn space-y-3 rounded-xl px-4 py-3 text-sm outline-none focus:ring-2 focus:ring-[var(--accent)]"
                    >
                      <p className="font-medium">
                        Before approving v{selected.version}: {parts.join(' and ')}.
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={approving || savingDraft}
                          onClick={() =>
                            void handleApproveWithQuickFix({
                              confirmOutput: needsOutputConfirm,
                              assumptions: assumptionCount > 0 ? 'confirm_all' : undefined,
                            })
                          }
                          className="btn-success rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                        >
                          {needsOutputConfirm && assumptionCount > 0
                            ? 'Confirm all & approve'
                            : needsOutputConfirm
                              ? 'Confirm output & approve'
                              : 'Confirm assumptions & approve'}
                        </button>
                        {assumptionCount > 0 && (
                          <button
                            type="button"
                            disabled={approving || savingDraft}
                            onClick={() =>
                              void handleApproveWithQuickFix({
                                confirmOutput: needsOutputConfirm,
                                assumptions: 'delete_all',
                              })
                            }
                            className="btn-secondary rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                          >
                            {needsOutputConfirm
                              ? 'Confirm output, clear assumptions & approve'
                              : 'Clear assumptions & approve'}
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={approving || savingDraft}
                          onClick={() => void handleApprove()}
                          className="btn-secondary rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                        >
                          Approve as-is
                        </button>
                        <button
                          type="button"
                          disabled={approving || savingDraft}
                          onClick={() => setConfirmApproveOpen(false)}
                          className="rounded-xl px-2.5 py-1.5 text-xs font-medium opacity-80 hover:opacity-100 disabled:opacity-50"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  );
                })()}

              {editing ? (
                <form onSubmit={saveDraftEdits} className="space-y-4">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <label className="ui-text-secondary block space-y-1 text-xs font-medium">
                      <span>Project name</span>
                      <input
                        type="text"
                        required
                        value={editProjectName}
                        onChange={(e) => setEditProjectName(e.target.value)}
                        className="glass-input w-full rounded-xl px-3 py-2 text-sm"
                      />
                    </label>
                    <label className="ui-text-secondary block space-y-1 text-xs font-medium">
                      <span>Main goal</span>
                      <input
                        type="text"
                        required
                        value={editObjective}
                        onChange={(e) => setEditObjective(e.target.value)}
                        className="glass-input w-full rounded-xl px-3 py-2 text-sm"
                      />
                    </label>
                  </div>

                  <label className="ui-text-secondary block space-y-1 text-xs font-medium">
                    <span>Problem to solve</span>
                    <textarea
                      rows={2}
                      required
                      value={editProblem}
                      onChange={(e) => setEditProblem(e.target.value)}
                      className="glass-input w-full rounded-xl px-3 py-2 text-sm"
                    />
                  </label>

                  <label className="ui-text-secondary block space-y-1 text-xs font-medium">
                    <span>What success looks like</span>
                    <textarea
                      rows={2}
                      required
                      value={editOutcome}
                      onChange={(e) => setEditOutcome(e.target.value)}
                      className="glass-input w-full rounded-xl px-3 py-2 text-sm"
                    />
                  </label>

                  <div className="glass-inset space-y-3 rounded-xl p-4">
                    <div>
                      <h3 className="ui-text text-xs font-semibold uppercase tracking-wider">
                        Final Output
                      </h3>
                      <p className="ui-text-muted mt-0.5 text-xs">
                        Defines what the Final plan produces and how you want to download it.
                      </p>
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <label className="ui-text-secondary block space-y-1 text-xs font-medium">
                        <span>What is being produced</span>
                        <input
                          type="text"
                          value={editOutputDeliverable}
                          onChange={(e) => setEditOutputDeliverable(e.target.value)}
                          placeholder="e.g. Video script, business report, software build"
                          className="glass-input w-full rounded-xl px-3 py-2 text-sm"
                        />
                      </label>
                      <label className="ui-text-secondary block space-y-1 text-xs font-medium">
                        <span>Preferred format</span>
                        <input
                          type="text"
                          value={editOutputFormat}
                          onChange={(e) => setEditOutputFormat(e.target.value)}
                          placeholder="e.g. Word (.docx), PDF (.pdf), plain text (.txt)"
                          className="glass-input w-full rounded-xl px-3 py-2 text-sm"
                        />
                      </label>
                    </div>
                    <label className="ui-text-secondary block space-y-1 text-xs font-medium">
                      <span>Structure, length &amp; style cues</span>
                      <textarea
                        rows={2}
                        value={editOutputStructure}
                        onChange={(e) => setEditOutputStructure(e.target.value)}
                        placeholder="e.g. 12-minute script with hook, 4 acts, B-roll notes, and sources section"
                        className="glass-input w-full rounded-xl px-3 py-2 text-sm"
                      />
                    </label>
                    <label className="ui-text-secondary inline-flex cursor-pointer items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        checked={editOutputConfirmed}
                        onChange={(e) => setEditOutputConfirmed(e.target.checked)}
                        className="h-4 w-4 rounded accent-[var(--accent)]"
                      />
                      <span>I confirm these Final Output expectations</span>
                    </label>
                  </div>

                  <label className="ui-text-secondary block space-y-1 text-xs font-medium">
                    <span>Key features (one per line)</span>
                    <textarea
                      rows={5}
                      required
                      value={editFunctional}
                      onChange={(e) => setEditFunctional(e.target.value)}
                      className="glass-input w-full rounded-xl px-3 py-2 font-mono text-xs"
                    />
                  </label>

                  <label className="ui-text-secondary block space-y-1 text-xs font-medium">
                    <span>Quality goals (group with [Category] headings)</span>
                    <textarea
                      rows={5}
                      value={editNfr}
                      onChange={(e) => setEditNfr(e.target.value)}
                      className="glass-input w-full rounded-xl px-3 py-2 font-mono text-xs"
                    />
                  </label>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <label className="ui-text-secondary block space-y-1 text-xs font-medium">
                      <span>Limits &amp; boundaries (one per line)</span>
                      <textarea
                        rows={4}
                        value={editConstraints}
                        onChange={(e) => setEditConstraints(e.target.value)}
                        className="glass-input w-full rounded-xl px-3 py-2 font-mono text-xs"
                      />
                    </label>
                    <label className="block space-y-1 text-xs font-medium text-[var(--warn-text)]">
                      <span>Assumptions — not yet confirmed (one per line)</span>
                      <textarea
                        rows={4}
                        value={editAssumptions}
                        onChange={(e) => setEditAssumptions(e.target.value)}
                        className="glass-input w-full rounded-xl px-3 py-2 font-mono text-xs"
                      />
                    </label>
                    <label className="ui-text-secondary block space-y-1 text-xs font-medium">
                      <span>Open questions (one per line)</span>
                      <textarea
                        rows={4}
                        value={editQuestions}
                        onChange={(e) => setEditQuestions(e.target.value)}
                        className="glass-input w-full rounded-xl px-3 py-2 font-mono text-xs"
                      />
                    </label>
                    <label className="ui-text-secondary block space-y-1 text-xs font-medium">
                      <span>Confirmed decisions (one per line)</span>
                      <textarea
                        rows={4}
                        value={editDecisions}
                        onChange={(e) => setEditDecisions(e.target.value)}
                        className="glass-input w-full rounded-xl px-3 py-2 font-mono text-xs"
                      />
                    </label>
                  </div>

                  <div className="flex justify-end gap-2 pt-2">
                    <button
                      type="button"
                      disabled={savingDraft}
                      onClick={() => setEditing(false)}
                      className="btn-secondary rounded-xl px-4 py-2 text-sm font-medium disabled:opacity-50"
                    >
                      Cancel
                    </button>
                    <LoadingButton
                      type="submit"
                      loading={savingDraft}
                      loadingLabel="Saving..."
                      className="btn-primary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-medium disabled:opacity-50"
                    >
                      Save draft
                    </LoadingButton>
                  </div>
                </form>
              ) : (
                <div className="space-y-6 text-sm">
                  {/* 1. Project Overview */}
                  <div className="space-y-2">
                    <h3 className="ui-text-muted text-xs font-semibold uppercase tracking-wider">
                      1. Overview
                    </h3>
                    <dl className="glass-inset grid grid-cols-1 gap-3 rounded-xl p-4 sm:grid-cols-2">
                      <div>
                        <dt className="ui-text-muted text-xs">Project name</dt>
                        <dd className="ui-text mt-0.5 font-medium">
                          {sanitizeModelOutput(selected.content.project_overview.project_name)}
                        </dd>
                      </div>
                      <div>
                        <dt className="ui-text-muted text-xs">Main goal</dt>
                        <dd className="ui-text mt-0.5">
                          {sanitizeModelOutput(selected.content.project_overview.objective)}
                        </dd>
                      </div>
                      <div>
                        <dt className="ui-text-muted text-xs">Problem to solve</dt>
                        <dd className="ui-text mt-0.5">
                          {sanitizeModelOutput(selected.content.project_overview.problem)}
                        </dd>
                      </div>
                      <div>
                        <dt className="ui-text-muted text-xs">What success looks like</dt>
                        <dd className="ui-text mt-0.5">
                          {sanitizeModelOutput(selected.content.project_overview.intended_outcome)}
                        </dd>
                      </div>
                    </dl>
                  </div>

                  {/* Final Output */}
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="ui-text-muted text-xs font-semibold uppercase tracking-wider">
                        Final Output
                      </h3>
                      {hasFinalOutputContent(selected.content) && selected.content.final_output && (
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`text-xs font-medium ${
                              selected.content.final_output.confirmed
                                ? 'text-[var(--ok-text)]'
                                : 'text-[var(--warn-text)]'
                            }`}
                          >
                            {selected.content.final_output.confirmed
                              ? 'Confirmed'
                              : 'Proposed — awaiting confirmation'}
                          </span>
                          {selected.status === 'draft' && (
                            <button
                              type="button"
                              disabled={requirementsLocked || savingDraft}
                              title={requirementsLocked ? LOCKED_ACTION_TITLE : undefined}
                              onClick={() =>
                                void handleToggleFinalOutputConfirmed(
                                  !selected.content.final_output?.confirmed
                                )
                              }
                              className="btn-secondary rounded-lg px-2.5 py-1 text-xs font-medium disabled:opacity-50"
                            >
                              {selected.content.final_output.confirmed ? 'Unconfirm' : 'Confirm output'}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                    {!selected.content.final_output ||
                    (!selected.content.final_output.deliverable.trim() &&
                      !selected.content.final_output.structure.trim() &&
                      !selected.content.final_output.format.trim()) ? (
                      <div className="glass-inset rounded-xl p-4">
                        <p className="ui-text-muted text-sm">Not set</p>
                      </div>
                    ) : (
                      <dl className="glass-inset grid grid-cols-1 gap-3 rounded-xl p-4 sm:grid-cols-2">
                        <div>
                          <dt className="ui-text-muted text-xs">What is being produced</dt>
                          <dd className="ui-text mt-0.5 font-medium">
                            {sanitizeModelOutput(selected.content.final_output.deliverable) || 'Not set'}
                          </dd>
                        </div>
                        <div>
                          <dt className="ui-text-muted text-xs">Preferred format</dt>
                          <dd className="ui-text mt-0.5">
                            {sanitizeModelOutput(selected.content.final_output.format) || 'Not set'}
                          </dd>
                        </div>
                        <div className="sm:col-span-2">
                          <dt className="ui-text-muted text-xs">Structure, length &amp; style cues</dt>
                          <dd className="ui-text mt-0.5">
                            {sanitizeModelOutput(selected.content.final_output.structure) || 'Not set'}
                          </dd>
                        </div>
                      </dl>
                    )}
                  </div>

                  {/* 2. Functional Requirements */}
                  <div className="space-y-2">
                    <h3 className="ui-text-muted text-xs font-semibold uppercase tracking-wider">
                      2. Key Features
                    </h3>
                    <ul className="ui-text-secondary list-disc space-y-1.5 pl-5">
                      {selected.content.functional_requirements.map((item, idx) => (
                        <li key={idx}>{sanitizeModelOutput(item)}</li>
                      ))}
                    </ul>
                  </div>

                  {/* 3. Non-Functional Requirements */}
                  <div className="space-y-2">
                    <h3 className="ui-text-muted text-xs font-semibold uppercase tracking-wider">
                      3. Quality Goals
                    </h3>
                    {selected.content.non_functional_requirements.length === 0 ? (
                      <p className="ui-text-muted">None listed.</p>
                    ) : (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        {selected.content.non_functional_requirements.map((group) => (
                          <div key={group.category} className="glass-inset rounded-xl p-3">
                            <p className="ui-text text-xs font-semibold">
                              {sanitizeModelOutput(group.category)}
                            </p>
                            <ul className="ui-text-secondary mt-1.5 list-disc space-y-1 pl-4">
                              {group.items.map((item, idx) => (
                                <li key={idx}>{sanitizeModelOutput(item)}</li>
                              ))}
                            </ul>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* 4. Constraints */}
                  <div className="space-y-2">
                    <h3 className="ui-text-muted text-xs font-semibold uppercase tracking-wider">
                      4. Limits &amp; Boundaries
                    </h3>
                    {selected.content.constraints.length === 0 ? (
                      <p className="ui-text-muted">None listed.</p>
                    ) : (
                      <ul className="ui-text-secondary list-disc space-y-1.5 pl-5">
                        {selected.content.constraints.map((item, idx) => (
                          <li key={idx}>{sanitizeModelOutput(item)}</li>
                        ))}
                      </ul>
                    )}
                  </div>

                  {/* 5. Assumptions — visibly separated */}
                  <div className="notice-warn space-y-2 rounded-xl p-4">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <h3 className="text-xs font-semibold uppercase tracking-wider">
                          5. Assumptions
                        </h3>
                        <p className="mt-0.5 text-xs opacity-85">
                          Kept separate from confirmed requirements until you verify them.
                        </p>
                      </div>
                      {selected.status === 'draft' && selected.content.assumptions.length >= 2 && (
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            disabled={requirementsLocked || savingDraft}
                            title={requirementsLocked ? LOCKED_ACTION_TITLE : undefined}
                            onClick={() => void handleBulkAssumptionAction('confirm_all')}
                            className="btn-secondary rounded-lg px-2.5 py-1 text-xs font-medium disabled:opacity-50"
                          >
                            Confirm all
                          </button>
                          <button
                            type="button"
                            disabled={requirementsLocked || savingDraft}
                            title={requirementsLocked ? LOCKED_ACTION_TITLE : undefined}
                            onClick={() => void handleBulkAssumptionAction('delete_all')}
                            className="btn-secondary rounded-lg px-2.5 py-1 text-xs font-medium disabled:opacity-50"
                          >
                            Clear all
                          </button>
                        </div>
                      )}
                    </div>
                    {selected.content.assumptions.length === 0 ? (
                      <p className="opacity-80">None recorded.</p>
                    ) : selected.status === 'draft' ? (
                      <ul className="space-y-2">
                        {selected.content.assumptions.map((item, idx) => {
                          const ungrounded =
                            computeTokenOverlap(item, userCorpus) < BOILERPLATE_OVERLAP_THRESHOLD;
                          return (
                            <li
                              key={`${idx}-${item}`}
                              className="glass-inset flex flex-col gap-2.5 rounded-xl px-3 py-2.5 text-sm md:flex-row md:flex-wrap md:items-center md:justify-between md:gap-2 md:py-2"
                            >
                              <div className="w-full min-w-0 space-y-1 md:w-auto md:flex-1">
                                <span>{sanitizeModelOutput(item)}</span>
                                {ungrounded && (
                                  <div>
                                    <span className="inline-block rounded-md border border-[var(--warn-soft-border)] px-2 py-0.5 text-[11px] font-medium">
                                      not found in your messages
                                    </span>
                                  </div>
                                )}
                              </div>
                              <div className="flex w-full shrink-0 flex-wrap items-center gap-1.5 md:w-auto">
                                <button
                                  type="button"
                                  disabled={requirementsLocked || savingDraft}
                                  title={requirementsLocked ? LOCKED_ACTION_TITLE : undefined}
                                  onClick={() => void handleAssumptionAction(idx, 'confirm')}
                                  className="btn-secondary min-h-[38px] rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-50 md:min-h-0 md:px-2.5 md:py-1"
                                >
                                  Confirm
                                </button>
                                <button
                                  type="button"
                                  disabled={requirementsLocked || savingDraft}
                                  title={requirementsLocked ? LOCKED_ACTION_TITLE : undefined}
                                  onClick={() =>
                                    void handleAssumptionAction(idx, 'move_to_questions')
                                  }
                                  className="btn-secondary min-h-[38px] rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-50 md:min-h-0 md:px-2.5 md:py-1"
                                >
                                  Move to open questions
                                </button>
                                <button
                                  type="button"
                                  disabled={requirementsLocked || savingDraft}
                                  title={requirementsLocked ? LOCKED_ACTION_TITLE : undefined}
                                  onClick={() => void handleAssumptionAction(idx, 'delete')}
                                  className="btn-secondary min-h-[38px] rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-50 md:min-h-0 md:px-2.5 md:py-1"
                                >
                                  Delete
                                </button>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    ) : (
                      <ul className="list-disc space-y-1.5 pl-5">
                        {selected.content.assumptions.map((item, idx) => (
                          <li key={idx}>{sanitizeModelOutput(item)}</li>
                        ))}
                      </ul>
                    )}
                  </div>

                  {/* 6. Open Questions */}
                  <div className="space-y-2">
                    <h3 className="ui-text-muted text-xs font-semibold uppercase tracking-wider">
                      6. Open Questions
                    </h3>
                    {selected.content.open_questions.length === 0 ? (
                      <p className="ui-text-muted">No open questions.</p>
                    ) : (
                      <ul className="ui-text-secondary list-disc space-y-1.5 pl-5">
                        {selected.content.open_questions.map((item, idx) => (
                          <li key={idx}>{sanitizeModelOutput(item)}</li>
                        ))}
                      </ul>
                    )}
                  </div>

                  {/* 7. Important Decisions */}
                  <div className="space-y-2">
                    <h3 className="ui-text-muted text-xs font-semibold uppercase tracking-wider">
                      7. Confirmed Decisions
                    </h3>
                    {selected.content.important_decisions.length === 0 ? (
                      <p className="ui-text-muted">No confirmed decisions yet.</p>
                    ) : (
                      <ul className="ui-text-secondary list-disc space-y-1.5 pl-5">
                        {selected.content.important_decisions.map((item, idx) => (
                          <li key={idx}>{sanitizeModelOutput(item)}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              )}
            </TiltCard>
          )}
        </div>
      )}

      <ConfirmDialog
        open={
          confirmApproveOpen &&
          !(
            selected?.status === 'draft' &&
            ((hasFinalOutputContent(selected.content) && !selected.content.final_output?.confirmed) ||
              selected.content.assumptions.length > 0)
          )
        }
        title={selected ? `Approve requirements v${selected.version}?` : 'Approve requirements?'}
        description={buildApproveDialogDescription(selected, approvedVersion)}
        confirmLabel="Approve version"
        busy={approving}
        onConfirm={handleApprove}
        onCancel={() => setConfirmApproveOpen(false)}
      />
    </div>
  );
}
