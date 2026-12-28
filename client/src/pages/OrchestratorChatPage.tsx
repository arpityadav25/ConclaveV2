import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  Copy,
  Download,
  FileText,
  FileUp,
  Layers,
  PanelRightClose,
  PanelRightOpen,
  Paperclip,
  RefreshCw,
  Send,
  Trash2,
  X,
} from '@/components/icons';
import type {
  AgentRecord,
  DraftPermission,
  MessageRecord,
  ModelRecord,
  ProjectFileRecord,
  ProjectRecord,
  ProjectSummaryRecord,
  RequirementRecord,
} from '@/db/types';
import {
  DEFAULT_DRAFT_PERMISSION,
  DRAFT_PERMISSION_OPTIONS,
  FILE_INPUT_ACCEPT,
  acceptDraftProposal,
  deleteProjectFileExplicitly,
  dismissDraftProposal,
  formatBytes,
  getDraftPermission,
  getProjectSummary,
  ingestUploadedFile,
  listOrchestratorMessages,
  listProjectFiles,
  listRequirementsVersions,
  promoteAttachmentToProjectFile,
  retryOrchestratorMessage,
  sendOrchestratorMessage,
  setDraftPermission,
  stripReadyToDraftMarker,
  updateRollingSummary,
  type ContextBuildStats,
} from '@/orchestrator';
import { executeGenerateDraftFlow } from '@/orchestrator/requirementsDraftFlow';
import { humanizeErrorMessage } from '@/providers';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { LoadingBlock, LoadingButton } from '@/components/Loading';
import { MarkdownContent } from '@/components/MarkdownContent';
import { TiltCard } from '@/components/TiltCard';
import { sanitizeModelOutput } from '@/engine/untrusted';
import { buildTextDownloadFilename } from '@/utils/plainText';
import { formatOrchestratorChatPlainText } from '@/utils/textExportFormatters';
import { triggerTextDownload } from '@/utils/download';

interface OrchestratorChatPageProps {
  project: ProjectRecord | null;
  agents: AgentRecord[];
  models: ModelRecord[];
  requirementsLocked?: boolean;
  prefillMessage: string | null;
  onConsumePrefill: () => void;
  onOpenAgents: () => void;
  onOpenRequirements: (focusVersionId?: string) => void;
  onRefreshWorkspace: () => Promise<void>;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function extractionLabel(file: ProjectFileRecord): { text: string; tone: string } {
  if (file.extraction_status === 'failed') {
    return { text: 'Couldn’t read', tone: 'text-[var(--danger-text)]' };
  }
  if (file.extraction_status === 'empty') {
    return { text: 'No text found', tone: 'text-[var(--warn-text)]' };
  }
  if (file.truncated) {
    return { text: 'Ready · Shortened', tone: 'text-[var(--warn-text)]' };
  }
  return { text: 'Ready', tone: 'text-[var(--ok-text)]' };
}

export function OrchestratorChatPage({
  project,
  agents,
  models,
  requirementsLocked = false,
  prefillMessage,
  onConsumePrefill,
  onOpenAgents,
  onOpenRequirements,
  onRefreshWorkspace,
}: OrchestratorChatPageProps) {
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [files, setFiles] = useState<ProjectFileRecord[]>([]);
  const [requirements, setRequirements] = useState<RequirementRecord[]>([]);
  const [summary, setSummary] = useState<ProjectSummaryRecord | null>(null);
  const [draftPermission, setDraftPermissionState] = useState<DraftPermission>(
    DEFAULT_DRAFT_PERMISSION
  );
  const [savingPermission, setSavingPermission] = useState(false);
  const [draftingMessageId, setDraftingMessageId] = useState<string | null>(null);
  const [draftingStatus, setDraftingStatus] = useState('');
  const [cancellingDraft, setCancellingDraft] = useState(false);
  const [loading, setLoading] = useState(false);

  const [composerText, setComposerText] = useState('');
  const [pendingAttachmentIds, setPendingAttachmentIds] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [liveStatus, setLiveStatus] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [contextStats, setContextStats] = useState<ContextBuildStats | null>(null);
  const [fileToDelete, setFileToDelete] = useState<ProjectFileRecord | null>(null);
  const [desktopFilesOpen, setDesktopFilesOpen] = useState(true);
  const [mobileFilesOpen, setMobileFilesOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadScope, setUploadScope] = useState<'project' | 'attachment' | null>(null);
  const [promotingFileId, setPromotingFileId] = useState<string | null>(null);
  const [deletingFile, setDeletingFile] = useState(false);
  const [cancellingCall, setCancellingCall] = useState(false);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);

  const projectFileInputRef = useRef<HTMLInputElement | null>(null);
  const attachFileInputRef = useRef<HTMLInputElement | null>(null);
  const messagesFeedRef = useRef<HTMLDivElement | null>(null);
  const prevMessageCountRef = useRef<number>(0);
  const initialMessageIdsRef = useRef<Set<string>>(new Set());
  const copyTimerRef = useRef<number | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const activeProjectIdRef = useRef<string | null>(project?.id ?? null);
  const callAbortRef = useRef<AbortController | null>(null);
  const draftAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      callAbortRef.current?.abort();
      callAbortRef.current = null;
      draftAbortRef.current?.abort();
      draftAbortRef.current = null;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    activeProjectIdRef.current = project?.id ?? null;
  }, [project?.id]);

  const orchestrator = useMemo(
    () => agents.find((a) => a.kind === 'orchestrator') ?? null,
    [agents]
  );
  const assignedModel = useMemo(
    () => (orchestrator?.model_id ? models.find((m) => m.id === orchestrator.model_id) ?? null : null),
    [orchestrator, models]
  );

  const loadProjectData = useCallback(
    async (projectId: string, options: { silent?: boolean } = {}) => {
      const seq = ++loadSeqRef.current;
      if (!options.silent) setLoading(true);
      try {
        const [msgs, projFiles, reqs, sum, perm] = await Promise.all([
          listOrchestratorMessages(projectId),
          listProjectFiles(projectId),
          listRequirementsVersions(projectId),
          getProjectSummary(projectId),
          getDraftPermission(projectId),
        ]);
        if (loadSeqRef.current !== seq) return;
        if (!options.silent) {
          initialMessageIdsRef.current = new Set(msgs.map((m) => m.id));
        }
        setMessages(msgs);
        setFiles(projFiles);
        setRequirements(reqs);
        setSummary(sum ?? null);
        setDraftPermissionState(perm);
      } catch (err) {
        if (loadSeqRef.current === seq) {
          setBanner({
            tone: 'error',
            text: humanizeErrorMessage(err, "Couldn't load this project's chat."),
          });
        }
      } finally {
        if (!options.silent && loadSeqRef.current === seq) setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    callAbortRef.current?.abort();
    callAbortRef.current = null;
    draftAbortRef.current?.abort();
    draftAbortRef.current = null;
    setSending(false);
    setSummarizing(false);
    setCancellingCall(false);
    setDraftingMessageId(null);
    setDraftingStatus('');
    setCancellingDraft(false);
    setPendingAttachmentIds([]);
    setBanner(null);
    setContextStats(null);
    setLiveStatus(null);
    setCopiedMsgId(null);
    prevMessageCountRef.current = 0;
    initialMessageIdsRef.current = new Set();
    if (!project) {
      loadSeqRef.current += 1;
      setLoading(false);
      setMessages([]);
      setFiles([]);
      setRequirements([]);
      setSummary(null);
      setDraftPermissionState(DEFAULT_DRAFT_PERMISSION);
      return;
    }
    void loadProjectData(project.id);
  }, [project, loadProjectData]);

  useEffect(() => {
    if (prefillMessage) {
      setComposerText(prefillMessage);
      onConsumePrefill();
      composerRef.current?.focus();
    }
  }, [prefillMessage, onConsumePrefill]);

  const scrollMessagesToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    const el = messagesFeedRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
  }, []);

  const isFeedNearBottom = useCallback(() => {
    const el = messagesFeedRef.current;
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 140;
  }, []);

  const handleCopyMessage = useCallback(async (msgId: string, rawContent: string) => {
    const text = stripReadyToDraftMarker(rawContent).trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMsgId(msgId);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedMsgId((prev) => (prev === msgId ? null : prev));
      }, 1800);
    } catch {
      setBanner({
        tone: 'error',
        text: 'Could not copy automatically. Please select the message text and copy it.',
      });
    }
  }, []);

  useEffect(() => {
    if (loading) return;
    const prevCount = prevMessageCountRef.current;
    prevMessageCountRef.current = messages.length;
    if (prevCount === 0 && messages.length > 0) {
      scrollMessagesToBottom('auto');
    } else if (sending) {
      scrollMessagesToBottom('smooth');
    } else if (messages.length > prevCount && isFeedNearBottom()) {
      scrollMessagesToBottom('smooth');
    }
  }, [loading, messages.length, sending, scrollMessagesToBottom, isFeedNearBottom]);

  const filesById = useMemo(() => {
    const map = new Map<string, ProjectFileRecord>();
    for (const f of files) map.set(f.id, f);
    return map;
  }, [files]);

  const projectRefFiles = useMemo(() => files.filter((f) => f.scope === 'project'), [files]);
  const attachmentFiles = useMemo(() => files.filter((f) => f.scope === 'attachment'), [files]);
  const approvedReq = useMemo(
    () => requirements.find((r) => r.status === 'approved') ?? null,
    [requirements]
  );
  const draftReq = useMemo(
    () => requirements.find((r) => r.status === 'draft') ?? null,
    [requirements]
  );

  async function handleFileUpload(
    event: React.ChangeEvent<HTMLInputElement>,
    scope: 'project' | 'attachment'
  ) {
    if (!project) return;
    const picked = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (picked.length === 0) return;

    if (uploading) return;
    const projectId = project.id;
    setUploading(true);
    setUploadScope(scope);
    setBanner(null);
    const errors: string[] = [];
    const addedIds: string[] = [];
    const warningNames: string[] = [];

    try {
      for (const file of picked) {
        try {
          const saved = await ingestUploadedFile(projectId, file, scope);
          addedIds.push(saved.id);
          if (saved.extraction_status !== 'ready') {
            warningNames.push(saved.filename);
          }
        } catch (err) {
          errors.push(
            humanizeErrorMessage(
              err instanceof Error ? err.message : null,
              `Couldn't upload ${file.name}.`
            )
          );
        }
      }

      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return;

      if (scope === 'attachment' && addedIds.length > 0) {
        setPendingAttachmentIds((prev) => Array.from(new Set([...prev, ...addedIds])));
      }

      await loadProjectData(projectId, { silent: true });
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return;

      if (errors.length > 0) {
        setBanner({ tone: 'error', text: errors.join(' ') });
      } else if (warningNames.length > 0) {
        setBanner({
          tone: 'error',
          text: `Saved, but we couldn't read text from: ${warningNames.join(', ')}.`,
        });
      } else {
        setBanner({
          tone: 'ok',
          text:
            scope === 'project'
              ? `Added ${addedIds.length} reference file${addedIds.length === 1 ? '' : 's'}.`
              : `Attached ${addedIds.length} file${addedIds.length === 1 ? '' : 's'} to your next message.`,
        });
      }
    } finally {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setUploading(false);
        setUploadScope(null);
      }
    }
  }

  function handleCancelCall() {
    if (!callAbortRef.current || cancellingCall) return;
    setCancellingCall(true);
    setLiveStatus('Cancelling...');
    callAbortRef.current.abort();
  }

  function handleCancelDraftProposal() {
    if (!draftAbortRef.current || cancellingDraft) return;
    setCancellingDraft(true);
    setDraftingStatus('Cancelling draft...');
    draftAbortRef.current.abort();
  }

  async function handleChangeDraftPermission(next: DraftPermission) {
    if (!project || savingPermission || next === draftPermission) return;
    const projectId = project.id;
    setSavingPermission(true);
    try {
      await setDraftPermission(projectId, next);
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setDraftPermissionState(next);
      }
    } catch (err) {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setBanner({
          tone: 'error',
          text: humanizeErrorMessage(err, "Couldn't update draft permission."),
        });
      }
    } finally {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setSavingPermission(false);
      }
    }
  }

  async function handleAcceptDraftProposal(messageId: string) {
    if (!project || draftingMessageId || requirementsLocked) return;
    const projectId = project.id;
    const controller = new AbortController();
    draftAbortRef.current = controller;
    setDraftingMessageId(messageId);
    setCancellingDraft(false);
    setDraftingStatus('Drafting requirements...');
    setBanner(null);

    try {
      await executeGenerateDraftFlow(projectId, controller, {
        generate: (pid, opts) => acceptDraftProposal(pid, messageId, opts),
        isCurrentProject: (pid) => mountedRef.current && activeProjectIdRef.current === pid,
        onSuccess: async (pid) => {
          await loadProjectData(pid, { silent: true });
          await onRefreshWorkspace();
        },
        onStateChange: (next) => {
          if (next.generating) {
            setDraftingMessageId(messageId);
            setCancellingDraft(next.cancelling);
            setDraftingStatus(next.status);
          } else {
            setDraftingMessageId(null);
            setCancellingDraft(false);
            setDraftingStatus('');
            if (next.feedback) {
              setBanner({
                tone: next.feedback.tone,
                text: next.feedback.message,
              });
            }
          }
        },
        formatError: (err, fallback) =>
          humanizeErrorMessage(typeof err === 'string' || err instanceof Error ? err : null, fallback),
      });
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        await loadProjectData(projectId, { silent: true });
      }
    } finally {
      if (draftAbortRef.current === controller) {
        draftAbortRef.current = null;
      }
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setDraftingMessageId(null);
        setCancellingDraft(false);
        setDraftingStatus('');
      }
    }
  }

  async function handleDismissDraftProposal(messageId: string) {
    if (!project || draftingMessageId === messageId) return;
    const projectId = project.id;
    try {
      await dismissDraftProposal(projectId, messageId);
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        await loadProjectData(projectId, { silent: true });
      }
    } catch (err) {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setBanner({
          tone: 'error',
          text: humanizeErrorMessage(err, "Couldn't dismiss this draft suggestion."),
        });
      }
    }
  }

  async function handleSend(e?: React.FormEvent) {
    e?.preventDefault();
    if (!project || sending || summarizing) return;
    const text = composerText.trim();
    if (!text) return;

    const projectId = project.id;
    const controller = new AbortController();
    callAbortRef.current = controller;
    const toAttach = [...pendingAttachmentIds];
    setSending(true);
    setCancellingCall(false);
    setBanner(null);
    setLiveStatus('Thinking...');
    setComposerText('');
    setPendingAttachmentIds([]);

    try {
      const res = await sendOrchestratorMessage(projectId, text, toAttach, {
        signal: controller.signal,
        onStatus: (msg) => {
          if (mountedRef.current && activeProjectIdRef.current === projectId) {
            setLiveStatus(msg);
          }
        },
      });
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return;
      await loadProjectData(projectId, { silent: true });
      await onRefreshWorkspace();
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return;
      if (res.contextStats) setContextStats(res.contextStats);
      if (res.error) {
        setBanner({ tone: 'error', text: humanizeErrorMessage(res.error) });
      }
    } catch (err) {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setBanner({
          tone: 'error',
          text: humanizeErrorMessage(
            err instanceof Error ? err.message : null,
            "Couldn't send your message. Please try again."
          ),
        });
      }
    } finally {
      if (callAbortRef.current === controller) callAbortRef.current = null;
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setSending(false);
        setCancellingCall(false);
        setLiveStatus(null);
      }
    }
  }

  async function handleRetry(userMessageId: string) {
    if (!project || sending || summarizing) return;
    const projectId = project.id;
    const controller = new AbortController();
    callAbortRef.current = controller;
    setSending(true);
    setCancellingCall(false);
    setBanner(null);
    setLiveStatus('Retrying...');
    try {
      const res = await retryOrchestratorMessage(projectId, userMessageId, {
        signal: controller.signal,
        onStatus: (msg) => {
          if (mountedRef.current && activeProjectIdRef.current === projectId) {
            setLiveStatus(msg);
          }
        },
      });
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return;
      await loadProjectData(projectId, { silent: true });
      await onRefreshWorkspace();
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return;
      if (res.contextStats) setContextStats(res.contextStats);
      if (res.error) {
        setBanner({ tone: 'error', text: humanizeErrorMessage(res.error) });
      }
    } catch (err) {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setBanner({
          tone: 'error',
          text: humanizeErrorMessage(err, "Couldn't retry your message. Please try again."),
        });
      }
    } finally {
      if (callAbortRef.current === controller) callAbortRef.current = null;
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setSending(false);
        setCancellingCall(false);
        setLiveStatus(null);
      }
    }
  }

  async function handleSummarizeOlder() {
    if (!project || summarizing || sending) return;
    const projectId = project.id;
    const controller = new AbortController();
    callAbortRef.current = controller;
    setSummarizing(true);
    setCancellingCall(false);
    setBanner(null);
    setLiveStatus('Summarizing earlier messages...');
    try {
      const res = await updateRollingSummary(projectId, {
        signal: controller.signal,
        onStatus: (msg) => {
          if (mountedRef.current && activeProjectIdRef.current === projectId) {
            setLiveStatus(msg);
          }
        },
      });
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return;
      await loadProjectData(projectId, { silent: true });
      await onRefreshWorkspace();
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return;
      if (res.error) {
        setBanner({ tone: 'error', text: humanizeErrorMessage(res.error) });
      } else if (res.summary) {
        setBanner({
          tone: 'ok',
          text: `Summarized ${res.summary.message_count_covered} earlier messages. Your full chat is still saved.`,
        });
      }
    } catch (err) {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setBanner({
          tone: 'error',
          text: humanizeErrorMessage(err, "Couldn't summarize earlier messages. Please try again."),
        });
      }
    } finally {
      if (callAbortRef.current === controller) callAbortRef.current = null;
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setSummarizing(false);
        setCancellingCall(false);
        setLiveStatus(null);
      }
    }
  }

  async function handlePromoteFile(fileId: string) {
    if (!project || promotingFileId) return;
    const projectId = project.id;
    setPromotingFileId(fileId);
    try {
      await promoteAttachmentToProjectFile(fileId);
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return;
      await loadProjectData(projectId, { silent: true });
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setBanner({
          tone: 'ok',
          text: 'Moved file to project references.',
        });
      }
    } catch (err) {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setBanner({
          tone: 'error',
          text: humanizeErrorMessage(err, "Couldn't move this file. Please try again."),
        });
      }
    } finally {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setPromotingFileId(null);
      }
    }
  }

  async function confirmDeleteFile() {
    if (!project || !fileToDelete || deletingFile) return;
    const projectId = project.id;
    const targetId = fileToDelete.id;
    setDeletingFile(true);
    try {
      await deleteProjectFileExplicitly(targetId);
      if (!mountedRef.current || activeProjectIdRef.current !== projectId) return;
      setPendingAttachmentIds((prev) => prev.filter((id) => id !== targetId));
      setFileToDelete(null);
      await loadProjectData(projectId, { silent: true });
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setBanner({ tone: 'ok', text: 'File removed.' });
      }
    } catch (err) {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setFileToDelete(null);
        setBanner({
          tone: 'error',
          text: humanizeErrorMessage(err, "Couldn't remove this file. Please try again."),
        });
      }
    } finally {
      if (mountedRef.current && activeProjectIdRef.current === projectId) {
        setDeletingFile(false);
      }
    }
  }

  if (!project) {
    return (
      <TiltCard maxTilt={4} className="glass-panel mx-auto max-w-3xl rounded-2xl p-10 text-center">
        <h1 className="text-xl font-semibold ui-text">
          Orchestrator Chat
        </h1>
        <p className="mt-2 text-sm ui-text-muted">
          Create or pick a project in the sidebar to start planning your idea.
        </p>
      </TiltCard>
    );
  }

  const reqStatusLabel = approvedReq
    ? draftReq
      ? `Approved v${approvedReq.version} · Draft v${draftReq.version}`
      : `Approved v${approvedReq.version}`
    : draftReq
      ? `Draft v${draftReq.version} (unapproved)`
      : 'No requirements yet';

  const contextHasNotice =
    contextStats &&
    (contextStats.excludedMessages > 0 ||
      contextStats.truncatedFiles.length > 0 ||
      contextStats.omittedFiles.length > 0);

  const filesPanel = (
    <TiltCard maxTilt={3.5} flattenOnFocus className="glass-panel flex h-full flex-col gap-5 rounded-2xl p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold ui-text">Files</h2>
          <p className="text-xs ui-text-muted">
            Saved in this browser
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <LoadingButton
            type="button"
            onClick={() => projectFileInputRef.current?.click()}
            loading={uploading && uploadScope === 'project'}
            loadingLabel="Reading..."
            idleIcon={<FileUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            disabled={uploading}
            className="btn-secondary inline-flex min-h-[40px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-xs font-medium disabled:opacity-50 md:min-h-0 md:px-2.5 md:py-1.5"
          >
            Add file
          </LoadingButton>
          <button
            type="button"
            onClick={() => setMobileFilesOpen(false)}
            aria-label="Close files panel"
            className="btn-ghost flex h-10 w-10 shrink-0 items-center justify-center rounded-xl md:hidden"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <input
          ref={projectFileInputRef}
          type="file"
          multiple
          accept={FILE_INPUT_ACCEPT}
          aria-label="Upload project reference file"
          className="hidden"
          onChange={(e) => handleFileUpload(e, 'project')}
        />
      </div>

      {/* Persistent Project Reference Files */}
      <div className="space-y-2">
        <div className="flex items-center justify-between text-xs font-medium ui-text-muted">
          <span>Project references</span>
          <span className="tabular-nums">{projectRefFiles.length}</span>
        </div>
        {projectRefFiles.length === 0 ? (
          <p className="glass-inset rounded-xl border-dashed px-3 py-3 text-xs ui-text-muted">
            Add PDFs, docs, notes, or code to keep them handy throughout this project.
          </p>
        ) : (
          <ul className="space-y-2">
            {projectRefFiles.map((file) => {
              const st = extractionLabel(file);
              return (
                <li
                  key={file.id}
                  className="glass-inset rounded-xl p-2.5 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate font-medium ui-text" title={file.filename}>
                        {file.filename}
                      </p>
                      <p className="mt-0.5 tabular-nums ui-text-muted">
                        {formatBytes(file.size)} · <span className={st.tone}>{st.text}</span>
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setFileToDelete(file)}
                      aria-label={`Delete file ${file.filename}`}
                      className="-mr-1 -mt-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-md ui-text-muted hover:bg-[var(--danger-soft-bg)] hover:text-[var(--danger-text)] md:mr-0 md:mt-0 md:h-auto md:w-auto md:p-1"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  {file.extraction_error && (
                    <p className="mt-1.5 text-[11px] leading-snug text-[var(--danger-text)]">
                      {humanizeErrorMessage(file.extraction_error)}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Message Attachments */}
      <div className="glass-divider space-y-2 border-t pt-4">
        <div className="flex items-center justify-between text-xs font-medium ui-text-muted">
          <span>Chat attachments</span>
          <span className="tabular-nums">{attachmentFiles.length}</span>
        </div>
        {attachmentFiles.length === 0 ? (
          <p className="text-xs ui-text-muted">
            Files you attach to a message appear here.
          </p>
        ) : (
          <ul className="space-y-2">
            {attachmentFiles.map((file) => {
              const st = extractionLabel(file);
              return (
                <li
                  key={file.id}
                  className="glass-inset rounded-xl p-2.5 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate font-medium ui-text" title={file.filename}>
                        {file.filename}
                      </p>
                      <p className="mt-0.5 tabular-nums ui-text-muted">
                        {formatBytes(file.size)} · <span className={st.tone}>{st.text}</span>
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setFileToDelete(file)}
                      aria-label={`Delete attachment ${file.filename}`}
                      className="-mr-1 -mt-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-md ui-text-muted hover:bg-[var(--danger-soft-bg)] hover:text-[var(--danger-text)] md:mr-0 md:mt-0 md:h-auto md:w-auto md:p-1"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  {file.extraction_error && (
                    <p className="mt-1.5 text-[11px] leading-snug text-[var(--danger-text)]">
                      {humanizeErrorMessage(file.extraction_error)}
                    </p>
                  )}
                  <LoadingButton
                    type="button"
                    loading={promotingFileId === file.id}
                    loadingLabel="Saving..."
                    idleIcon={<ArrowUpRight className="h-3 w-3 shrink-0" aria-hidden="true" />}
                    onClick={() => void handlePromoteFile(file.id)}
                    className="mt-2 inline-flex min-h-[36px] items-center gap-1 text-[11px] font-medium ui-text-accent hover:underline disabled:opacity-50 md:min-h-0"
                  >
                    Save as project reference
                  </LoadingButton>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Optional AI Summary status */}
      {summary && (
        <div className="glass-divider space-y-1 border-t pt-4 text-xs">
          <p className="font-medium ui-text-secondary">
            Earlier chat summary
          </p>
          <p className="ui-text-muted">
            Covers {summary.message_count_covered} earlier messages · full chat kept intact.
          </p>
        </div>
      )}
    </TiltCard>
  );

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-4">
      {/* Header */}
      <header className="glass-divider flex flex-col gap-3 border-b pb-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 max-w-2xl">
          <h1 className="text-2xl font-semibold tracking-tight ui-text">
            Orchestrator Chat
          </h1>
          <p className="mt-1 text-sm ui-text-muted">
            <span>{project.name}</span>
            <span className="mx-2">·</span>
            <span>
              {assignedModel ? assignedModel.display_name : 'No model chosen'}
            </span>
            <span className="mx-2">·</span>
            <button
              type="button"
              onClick={() => onOpenRequirements()}
              className="font-medium ui-text-accent hover:underline"
            >
              {reqStatusLabel}
            </button>
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 lg:flex-nowrap">
          {messages.length > 6 && (
            <LoadingButton
              type="button"
              onClick={() => void handleSummarizeOlder()}
              loading={summarizing}
              loadingLabel="Summarizing..."
              idleIcon={<Layers className="h-4 w-4 shrink-0" aria-hidden="true" />}
              disabled={sending}
              className="btn-secondary inline-flex min-h-[40px] items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-sm font-medium disabled:opacity-50 md:min-h-0"
            >
              Summarize older
            </LoadingButton>
          )}
          <button
            type="button"
            disabled={messages.length === 0}
            title={messages.length === 0 ? 'No chat messages to download yet.' : undefined}
            onClick={() => {
              const txt = formatOrchestratorChatPlainText(
                project.name,
                messages,
                filesById,
                orchestrator?.name ?? 'Orchestrator'
              );
              if (!txt) return;
              triggerTextDownload(
                buildTextDownloadFilename(project.name, 'orchestrator-chat'),
                txt
              );
            }}
            className="btn-secondary inline-flex min-h-[40px] items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-sm font-medium disabled:opacity-50 md:min-h-0"
          >
            <Download className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Download .txt</span>
          </button>
          <button
            type="button"
            onClick={() => setDesktopFilesOpen((v) => !v)}
            title={desktopFilesOpen ? 'Hide files panel to widen chat' : 'Show files panel'}
            className="btn-secondary hidden items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-sm font-medium lg:inline-flex"
          >
            {desktopFilesOpen ? (
              <PanelRightClose className="h-4 w-4 shrink-0" aria-hidden="true" />
            ) : (
              <PanelRightOpen className="h-4 w-4 shrink-0" aria-hidden="true" />
            )}
            <span>{desktopFilesOpen ? 'Hide files' : `Files (${files.length})`}</span>
          </button>
          <button
            type="button"
            onClick={() => setMobileFilesOpen((v) => !v)}
            className="btn-secondary inline-flex min-h-[40px] items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-sm font-medium md:min-h-0 lg:hidden"
          >
            <FileText className="h-4 w-4" />
            <span>Files ({files.length})</span>
          </button>
        </div>
      </header>

      {/* Per-project draft permission selector */}
      <fieldset
        disabled={savingPermission}
        className="glass-inset flex flex-col gap-2 rounded-2xl px-4 py-3"
      >
        <legend className="sr-only">Draft permission</legend>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-semibold ui-text-secondary">
            Orchestrator draft permission
          </span>
          <div className="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="Draft permission">
            {DRAFT_PERMISSION_OPTIONS.map((opt) => {
              const selected = draftPermission === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => void handleChangeDraftPermission(opt.id)}
                  title={opt.description}
                  className={`min-h-[38px] rounded-xl px-3.5 py-1.5 text-xs font-medium transition-colors md:min-h-0 md:px-3 md:py-1 ${
                    selected
                      ? 'btn-primary'
                      : 'btn-secondary opacity-85 hover:opacity-100'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
        <div className="grid grid-cols-1 gap-1 text-[11px] ui-text-muted sm:grid-cols-3 sm:gap-3">
          {DRAFT_PERMISSION_OPTIONS.map((opt) => (
            <p
              key={opt.id}
              className={draftPermission === opt.id ? 'ui-text-secondary font-medium' : 'opacity-80'}
            >
              <span className="font-semibold">{opt.label}:</span> {opt.description}
            </p>
          ))}
        </div>
      </fieldset>

      {/* Unassigned model warning */}
      {!assignedModel && (
        <div className="notice-warn flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3 text-sm">
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              Pick a model for {orchestrator?.name ?? 'your orchestrator'} to get replies. Anything you type is saved so you can retry right after.
            </span>
          </div>
          <button
            type="button"
            onClick={onOpenAgents}
            className="btn-secondary whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium"
          >
            Choose model
          </button>
        </div>
      )}

      {/* Feedback banner */}
      {banner && (
        <div
          role={banner.tone === 'error' ? 'alert' : 'status'}
          className={`flex items-start justify-between gap-3 rounded-2xl px-4 py-3 text-sm ${
            banner.tone === 'error' ? 'notice-error' : 'notice-ok'
          }`}
        >
          <span>{banner.text}</span>
          <button
            type="button"
            onClick={() => setBanner(null)}
            aria-label="Dismiss message"
            className="rounded p-0.5 opacity-70 hover:opacity-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Context truncation notice */}
      {contextHasNotice && contextStats && (
        <div className="glass-inset rounded-2xl px-4 py-2 text-xs ui-text-muted">
          This chat is getting long, so older messages or parts of large files were shortened to fit the model&apos;s memory.
          {contextStats.excludedMessages > 0 && (
            <span> ({contextStats.excludedMessages} earlier message{contextStats.excludedMessages === 1 ? '' : 's'} left out.)</span>
          )}
        </div>
      )}

      {/* Main workspace grid */}
      <div
        className={`grid grid-cols-1 gap-4 ${
          desktopFilesOpen ? 'lg:grid-cols-[minmax(0,1fr)_272px]' : ''
        }`}
      >
        {/* Chat column */}
        <TiltCard
          as="section"
          maxTilt={2}
          liftPx={2}
          scaleOnHover={1.003}
          flattenOnFocus
          className="glass-panel flex h-[calc(100dvh-7.75rem)] min-h-[240px] flex-col overflow-hidden rounded-2xl sm:h-[calc(100dvh-10.5rem)] md:h-[calc(100dvh-10rem)] md:min-h-[360px] [@media(min-height:760px)]:md:min-h-[560px]"
        >
          {/* Messages feed */}
          <div ref={messagesFeedRef} className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-3.5 py-4 sm:px-6 sm:py-5">
            {loading ? (
              <LoadingBlock label="Loading conversation..." size="md" variant="inset" />
            ) : messages.length === 0 ? (
              <div className="flex h-full min-h-[200px] flex-col items-center justify-center py-6 text-center">
                <p className="text-base font-medium ui-text">
                  Start planning {project.name}
                </p>
                <p className="mt-1.5 max-w-md text-sm ui-text-muted">
                  Share your idea, goals, or any reference files. When you&apos;re ready, create and approve your plan on the Requirements page.
                </p>
              </div>
            ) : (
              messages.map((msg) => {
                const isNewMessage = !initialMessageIdsRef.current.has(msg.id);
                if (msg.event_kind === 'model_swap') {
                  return (
                    <div
                      key={msg.id}
                      role="status"
                      className={`flex justify-center py-0.5 ${isNewMessage ? 'animate-msg-in' : ''}`}
                    >
                      <p className="notice-info max-w-[92%] rounded-xl px-3 py-1.5 text-center text-xs">
                        <span className="tabular-nums opacity-80">
                          {formatTime(msg.created_at)}
                        </span>{' '}
                        · {sanitizeModelOutput(msg.content)}
                      </p>
                    </div>
                  );
                }

                const isUser = msg.author === 'user';
                const msgAttachments = (msg.attachment_ids ?? [])
                  .map((id) => filesById.get(id))
                  .filter((f): f is ProjectFileRecord => Boolean(f));

                return (
                  <article
                    key={msg.id}
                    className={`group flex flex-col ${isUser ? 'items-end' : 'items-start'} ${
                      isNewMessage ? 'animate-msg-in' : ''
                    }`}
                  >
                    <TiltCard
                      maxTilt={3.5}
                      liftPx={2.5}
                      scaleOnHover={1.008}
                      className={`interactive-panel max-w-[92%] sm:max-w-[85%] rounded-2xl px-4 py-3 text-sm leading-relaxed ${
                        isUser ? 'glass-bubble-user' : 'glass-bubble-assistant'
                      }`}
                    >
                      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] font-medium ui-text-muted">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="ui-text-secondary">
                            {isUser ? 'You' : orchestrator?.name ?? 'Orchestrator'}
                          </span>
                          <span>·</span>
                          <span className="tabular-nums">{formatTime(msg.created_at)}</span>
                          {!isUser && msg.model_used && (
                            <>
                              <span>·</span>
                              <span>{msg.model_used}</span>
                            </>
                          )}
                        </div>
                        {!isUser && (
                          <button
                            type="button"
                            onClick={() => void handleCopyMessage(msg.id, msg.content)}
                            aria-label={copiedMsgId === msg.id ? 'Copied message' : 'Copy message'}
                            className={`btn-ghost -mr-1 inline-flex min-h-[34px] items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] transition-opacity duration-150 md:min-h-0 md:px-1.5 md:py-0.5 ${
                              copiedMsgId === msg.id
                                ? 'opacity-100 text-[var(--ok-text)]'
                                : 'opacity-70 hover:opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100'
                            }`}
                          >
                            {copiedMsgId === msg.id ? (
                              <>
                                <Check
                                  key="copied"
                                  className="animate-check-pop h-3 w-3"
                                  aria-hidden="true"
                                />
                                <span>Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" aria-hidden="true" />
                                <span>Copy</span>
                              </>
                            )}
                          </button>
                        )}
                      </div>

                      <MarkdownContent
                        text={isUser ? msg.content : stripReadyToDraftMarker(msg.content)}
                      />

                      {msgAttachments.length > 0 && (
                        <div className="glass-divider mt-2.5 flex flex-wrap gap-2 border-t pt-2 text-[11px] ui-text-muted">
                          {msgAttachments.map((file) => (
                            <span
                              key={file.id}
                              className="inline-flex items-center gap-1 font-mono"
                            >
                              <Paperclip className="h-3 w-3" />
                              {file.filename}
                            </span>
                          ))}
                        </div>
                      )}
                    </TiltCard>

                    {!isUser && msg.draft_proposal && msg.draft_proposal !== 'dismissed' && (
                      <>
                        {msg.draft_proposal === 'pending' && draftPermission !== 'off' && (
                          <div className="glass-inset mt-2 max-w-[92%] space-y-2 rounded-2xl px-4 py-3 text-xs sm:max-w-[85%]">
                            {draftingMessageId === msg.id ? (
                              <LoadingBlock
                                label={draftingStatus || 'Drafting requirements...'}
                                size="sm"
                                variant="inset"
                                showStillWorking
                                onCancel={handleCancelDraftProposal}
                                cancelling={cancellingDraft}
                              />
                            ) : (
                              <>
                                <p className="ui-text font-medium">
                                  Ready to create a requirements draft from this conversation.
                                </p>
                                {requirementsLocked && (
                                  <p className="text-[var(--warn-text)]">
                                    Draft not created because a review is running.
                                  </p>
                                )}
                                <div className="flex flex-wrap items-center gap-2">
                                  <button
                                    type="button"
                                    disabled={requirementsLocked || Boolean(draftingMessageId)}
                                    onClick={() => void handleAcceptDraftProposal(msg.id)}
                                    className="btn-primary min-h-[40px] rounded-xl px-3.5 py-2 text-xs font-medium disabled:opacity-50 md:min-h-0 md:px-3 md:py-1.5"
                                  >
                                    Create draft
                                  </button>
                                  <button
                                    type="button"
                                    disabled={draftingMessageId === msg.id}
                                    onClick={() => void handleDismissDraftProposal(msg.id)}
                                    className="btn-secondary min-h-[40px] rounded-xl px-3.5 py-2 text-xs font-medium disabled:opacity-50 md:min-h-0 md:px-3 md:py-1.5"
                                  >
                                    Not now
                                  </button>
                                </div>
                              </>
                            )}
                          </div>
                        )}

                        {msg.draft_proposal === 'creating' && (
                          <div className="glass-inset mt-2 max-w-[92%] rounded-2xl px-4 py-2.5 text-xs sm:max-w-[85%]">
                            <LoadingBlock
                              label={draftingStatus || 'Creating draft...'}
                              size="sm"
                              variant="inset"
                              showStillWorking
                              onCancel={
                                draftingMessageId === msg.id
                                  ? handleCancelDraftProposal
                                  : undefined
                              }
                              cancelling={cancellingDraft}
                            />
                          </div>
                        )}

                        {msg.draft_proposal === 'created' && (
                          <div className="notice-ok mt-2 flex max-w-[92%] flex-wrap items-center gap-2 rounded-2xl px-4 py-2.5 text-xs sm:max-w-[85%]">
                            <span>
                              Draft{msg.draft_proposal_version ? ` v${msg.draft_proposal_version}` : ''}{' '}
                              created. Review and approve it in the Requirements tab.
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                onOpenRequirements(msg.draft_proposal_draft_id ?? undefined)
                              }
                              className="font-semibold underline hover:no-underline"
                            >
                              Open Requirements
                            </button>
                          </div>
                        )}

                        {msg.draft_proposal === 'blocked_locked' && (
                          <div className="notice-warn mt-2 flex max-w-[92%] flex-wrap items-center gap-2 rounded-2xl px-4 py-2.5 text-xs sm:max-w-[85%]">
                            <span>
                              {msg.draft_proposal_error ||
                                'Draft not created because a review is running'}
                            </span>
                            {!requirementsLocked && (
                              <button
                                type="button"
                                disabled={Boolean(draftingMessageId)}
                                onClick={() => void handleAcceptDraftProposal(msg.id)}
                                className="inline-flex items-center gap-1 font-semibold underline hover:no-underline disabled:opacity-50"
                              >
                                <RefreshCw className="h-3 w-3" />
                                Retry
                              </button>
                            )}
                          </div>
                        )}

                        {msg.draft_proposal === 'failed' && (
                          <div className="notice-error mt-2 flex max-w-[92%] flex-wrap items-center gap-2 rounded-2xl px-4 py-2.5 text-xs sm:max-w-[85%]">
                            <span>
                              {humanizeErrorMessage(
                                msg.draft_proposal_error,
                                'Could not create requirements draft.'
                              )}
                            </span>
                            <button
                              type="button"
                              disabled={requirementsLocked || Boolean(draftingMessageId)}
                              onClick={() => void handleAcceptDraftProposal(msg.id)}
                              className="inline-flex items-center gap-1 font-semibold underline hover:no-underline disabled:opacity-50"
                            >
                              <RefreshCw className="h-3 w-3" />
                              Retry
                            </button>
                          </div>
                        )}
                      </>
                    )}

                    {isUser && msg.error && (
                      <div className="notice-error mt-1.5 flex max-w-[88%] flex-wrap items-center gap-2 rounded-xl px-3 py-1.5 text-xs">
                        <span>{humanizeErrorMessage(msg.error)}</span>
                        <LoadingButton
                          type="button"
                          onClick={() => void handleRetry(msg.id)}
                          loading={sending}
                          loadingLabel="Retrying..."
                          idleIcon={<RefreshCw className="h-3 w-3 shrink-0" aria-hidden="true" />}
                          disabled={summarizing}
                          className="inline-flex items-center gap-1 font-semibold underline hover:no-underline disabled:opacity-50"
                        >
                          Retry
                        </LoadingButton>
                      </div>
                    )}
                  </article>
                );
              })
            )}

            {liveStatus && (
              <div className="animate-msg-in space-y-1.5">
                {(sending || summarizing) && (
                  <div
                    aria-hidden="true"
                    className="glass-bubble-assistant inline-flex items-center gap-2 rounded-2xl px-3.5 py-2 text-xs ui-text-secondary"
                  >
                    <span className="typing-indicator ui-text-accent">
                      <span />
                      <span />
                      <span />
                    </span>
                    <span>{orchestrator?.name ?? 'Orchestrator'} is thinking…</span>
                  </div>
                )}
                <LoadingBlock
                  label={liveStatus}
                  size="sm"
                  variant="inset"
                  showStillWorking={sending || summarizing}
                  onCancel={sending || summarizing ? handleCancelCall : undefined}
                  cancelling={cancellingCall}
                />
              </div>
            )}
          </div>

          {/* Composer */}
          <form
            onSubmit={handleSend}
            className="glass-divider space-y-2 border-t p-3 md:space-y-2.5 md:p-4"
          >
            {pendingAttachmentIds.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                {pendingAttachmentIds.map((id) => {
                  const file = filesById.get(id);
                  if (!file) return null;
                  return (
                    <span
                      key={id}
                      className="glass-inset inline-flex items-center gap-1.5 rounded-lg py-1 pl-2 pr-1 ui-text-secondary md:px-2"
                    >
                      <Paperclip className="h-3 w-3 shrink-0" />
                      <span title={file.filename} className="max-w-[160px] truncate md:max-w-[180px]">{file.filename}</span>
                      <button
                        type="button"
                        onClick={() =>
                          setPendingAttachmentIds((prev) => prev.filter((item) => item !== id))
                        }
                        aria-label={`Remove pending attachment ${file.filename}`}
                        className="flex h-7 w-7 items-center justify-center rounded-md ui-text-muted hover:text-[var(--text-primary)] md:h-auto md:w-auto md:rounded-none"
                      >
                        <X className="h-3.5 w-3.5 md:h-3 md:w-3" />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}

            <textarea
              ref={composerRef}
              rows={2}
              value={composerText}
              onChange={(e) => setComposerText(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              aria-label="Message orchestrator"
              placeholder="Write your ideas, questions, or decisions... (Enter to send, Shift+Enter for a new line)"
              className="glass-input [field-sizing:content] min-h-[52px] max-h-[150px] w-full resize-y rounded-xl px-3.5 py-2.5 text-sm leading-relaxed md:min-h-[108px] md:max-h-[280px] md:px-4 md:py-3"
            />

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <input
                  ref={attachFileInputRef}
                  type="file"
                  multiple
                  accept={FILE_INPUT_ACCEPT}
                  aria-label="Attach file to message"
                  className="hidden"
                  onChange={(e) => handleFileUpload(e, 'attachment')}
                />
                <LoadingButton
                  type="button"
                  onClick={() => attachFileInputRef.current?.click()}
                  loading={uploading && uploadScope === 'attachment'}
                  loadingLabel="Adding..."
                  idleIcon={<Paperclip className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                  disabled={uploading}
                  className="btn-secondary inline-flex min-h-[42px] items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-medium disabled:opacity-50 md:min-h-0 md:px-3 md:py-1.5"
                >
                  Attach file
                </LoadingButton>
                <span className="hidden text-xs ui-text-muted sm:inline tabular-nums">
                  {messages.length} message{messages.length === 1 ? '' : 's'}
                </span>
              </div>

              <LoadingButton
                type="submit"
                loading={sending}
                loadingLabel="Sending..."
                idleIcon={<Send className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                disabled={summarizing || composerText.trim().length === 0}
                className="btn-primary inline-flex min-h-[42px] items-center gap-1.5 rounded-xl px-5 py-2 text-sm font-medium disabled:opacity-50 md:min-h-0 md:px-4 md:py-1.5"
              >
                Send
              </LoadingButton>
            </div>
          </form>
        </TiltCard>

        {/* Desktop Files panel */}
        {desktopFilesOpen && (
          <aside className="hidden lg:block lg:self-start lg:sticky lg:top-6">{filesPanel}</aside>
        )}
      </div>

      {/* Mobile Files drawer (bottom sheet on <768px phones, inline on md tablet) */}
      {mobileFilesOpen && (
        <div
          data-no-swipe
          className="max-md:fixed max-md:inset-0 max-md:z-40 max-md:flex max-md:items-end max-md:justify-center max-md:p-2 max-md:pb-[calc(0.5rem+env(safe-area-inset-bottom))] lg:hidden"
        >
          <div
            className="glass-backdrop animate-backdrop-in fixed inset-0 md:hidden"
            onClick={() => setMobileFilesOpen(false)}
            aria-hidden="true"
          />
          <div className="mobile-sheet-in relative z-10 w-full max-md:max-h-[80dvh] max-md:overflow-y-auto max-md:overscroll-contain max-md:rounded-2xl">
            {filesPanel}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(fileToDelete)}
        title="Remove file?"
        description={
          fileToDelete
            ? `This removes "${fileToDelete.filename}" from your browser storage.`
            : ''
        }
        confirmLabel="Remove file"
        tone="danger"
        busy={deletingFile}
        onConfirm={() => void confirmDeleteFile()}
        onCancel={() => setFileToDelete(null)}
      />
    </div>
  );
}
