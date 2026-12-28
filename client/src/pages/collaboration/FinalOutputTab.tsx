import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  Globe,
  RefreshCw,
  Save,
  Sparkles,
  X,
} from '@/components/icons';
import { TiltCard } from '@/components/TiltCard';
import type {
  CollabRunRecord,
  FinalOutputMode,
  FinalOutputPartKey,
  FinalOutputRecord,
  LedgerItemRecord,
  ModelSwapRecord,
  RequirementRecord,
  RoundRecord,
} from '@/db/types';
import {
  AUTO_CHECKS_NOTE,
  AUTO_CHECKS_PARAPHRASE_NOTE,
  CLAIMS_AUDIT_DISCLAIMER,
  CLAIMS_AUDIT_VERIFIED_DISCLAIMER,
  FINAL_OUTPUT_MODE_LABELS,
  FINAL_OUTPUT_PART_KEYS,
  assessCapReachedStatus,
  buildExportFilename,
  buildStructuredExportJson,
  buildUnresolvedLedgerList,
  allFlaggedClaimsChecked,
  formatClaimAuditIssueLabel,
  formatClaimsAuditText,
  formatClaimsCoverageLine,
  formatClaimsWebChecksLine,
  formatConsolidatedPromptMarkdown,
  formatDataRequirementWarningLine,
  formatFocusedPassLensLabel,
  formatFullResultMarkdown,
  formatExpandedSectionsLine,
  formatHedgingCheckLine,
  formatLengthCheckLine,
  formatSearchBackendLine,
  formatSourceAttributionsLine,
  formatSpokenLengthLine,
  fetchResearchStatus,
  generateFinalOutput,
  getFinalOutputFailureSummary,
  getFinalOutputMode,
  getFinalOutputPartLabels,
  getFinalOutputSectionSlug,
  getFirstFailedFinalOutputPart,
  getMissingFinalOutputParts,
  getPendingBlockedReason,
  hasWrittenFinalOutputContent,
  regenerateFinalOutputPart,
  resolvePreferredResearchProvider,
  retryMissingFinalOutputParts,
  runClaimsAudit,
  sanitizeResearchUrl,
  saveFinalOutputPartEdit,
  softenFlaggedClaims,
  summarizeRequirementTrace,
} from '@/engine';
import { estimateTokens } from '@/orchestrator/context';
import { humanizeErrorMessage } from '@/providers';
import { buildTextDownloadFilename, markdownToPlainText } from '@/utils/plainText';
import { formatFinalPlanSectionPlainText } from '@/utils/textExportFormatters';
import { triggerBlobDownload, triggerFileDownload, triggerTextDownload } from '@/utils/download';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { hasOpenModal } from '@/components/Modal';
import { LoadingButton } from '@/components/Loading';
import { MarkdownContent } from '@/components/MarkdownContent';
import { sanitizeModelOutput } from '@/engine/untrusted';

interface FinalOutputTabProps {
  projectId: string;
  projectName: string;
  runState: CollabRunRecord | null;
  ledger: LedgerItemRecord[];
  rounds: RoundRecord[];
  modelSwaps: ModelSwapRecord[];
  outputs: FinalOutputRecord[];
  approvedReq?: RequirementRecord | null;
  collabTestMode: boolean;
  hasOrchestratorModel: boolean;
  onRefresh: () => Promise<void>;
  onExtendRun?: (extraRounds: number) => void | Promise<void>;
  extendingRun?: boolean;
}

export function formatClaimsWebSearchNotice(providerLabel?: string | null): string {
  const cleaned = (providerLabel ?? '').trim();
  const target =
    cleaned && cleaned !== 'auto' ? cleaned : 'the configured search provider';
  return `Sends short excerpts of the deliverable to ${target} as search queries.`;
}

export function getFinalPlanFailureBannerText(
  record: Pick<FinalOutputRecord, 'version' | 'status' | 'part_status' | 'source' | 'mode'>,
  aborted = false
): string {
  if (aborted) {
    return record.status === 'partial'
      ? `Cancelled final plan v${record.version}. Finished sections were saved as partial.`
      : `Cancelled final plan v${record.version} before any section was written.`;
  }
  const summary = getFinalOutputFailureSummary(record);
  if (summary) {
    const labels = getFinalOutputPartLabels(getFinalOutputMode(record));
    const label = labels[summary.part];
    const reason = humanizeErrorMessage(summary.message, 'Please try again.');
    if (record.status === 'partial') {
      return `Saved part of final plan v${record.version} — ${label}: ${reason}`;
    }
    return `Could not finish final plan v${record.version} — ${label}: ${reason}`;
  }
  if (record.status === 'partial') {
    return `Saved part of final plan v${record.version}. You can retry missing sections below.`;
  }
  return `Could not finish final plan v${record.version}. Please try again.`;
}

function getDefaultActivePart(record: FinalOutputRecord | undefined | null): FinalOutputPartKey {
  if (!record) return 'development_prompt';
  const failed = getFirstFailedFinalOutputPart(record);
  if (failed) return failed;
  if (getFinalOutputMode(record) === 'document') return 'architecture';
  return 'development_prompt';
}

export function FinalOutputTab({
  projectId,
  projectName,
  runState,
  ledger,
  rounds,
  modelSwaps,
  outputs,
  approvedReq = null,
  collabTestMode,
  hasOrchestratorModel,
  onRefresh,
  onExtendRun,
  extendingRun = false,
}: FinalOutputTabProps) {
  const capAssessment = useMemo(
    () => assessCapReachedStatus({ runState, ledger, rounds, approvedReq }),
    [runState, ledger, rounds, approvedReq]
  );

  const [selectedId, setSelectedId] = useState<string | null>(outputs[0]?.id ?? null);
  const [activePart, setActivePart] = useState<FinalOutputPartKey>(() =>
    getDefaultActivePart(outputs[0])
  );
  const [generating, setGenerating] = useState(false);
  const [liveStatus, setLiveStatus] = useState('');
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [exportingKey, setExportingKey] = useState<string | null>(null);
  const [exportWarning, setExportWarning] = useState<string | null>(null);
  const [pendingPdfExport, setPendingPdfExport] = useState<{
    scope: 'full' | 'section';
    warning: string;
  } | null>(null);
  const [moreFormatsOpen, setMoreFormatsOpen] = useState(false);
  const [moreFormatsAlign, setMoreFormatsAlign] = useState<'left' | 'right'>('left');
  const [editingPart, setEditingPart] = useState<FinalOutputPartKey | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [regenPart, setRegenPart] = useState<FinalOutputPartKey | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [auditRunning, setAuditRunning] = useState(false);
  const [useWebResearchAudit, setUseWebResearchAudit] = useState(Boolean(runState?.research_enabled));
  const [researchProviderLabel, setResearchProviderLabel] = useState<string | null>(null);
  const [softeningRunning, setSofteningRunning] = useState(false);
  const [auditOpen, setAuditOpen] = useState(true);
  const [pendingNav, setPendingNav] = useState<
    | { kind: 'version'; id: string }
    | { kind: 'part'; part: FinalOutputPartKey }
    | null
  >(null);
  const abortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const moreTriggerRef = useRef<HTMLButtonElement | null>(null);
  const moreItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const partTabRefs = useRef<Partial<Record<FinalOutputPartKey, HTMLButtonElement | null>>>({});
  const lastAutoSelectedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!moreFormatsOpen) return;
    const focusFirstEnabled = () => {
      const firstEnabled = moreItemRefs.current.find((el) => el && !el.disabled);
      firstEnabled?.focus();
    };
    const raf = window.requestAnimationFrame(focusFirstEnabled);
    const onPointerDown = (e: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreFormatsOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (hasOpenModal()) return;
        e.preventDefault();
        setMoreFormatsOpen(false);
        moreTriggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [moreFormatsOpen]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    resolvePreferredResearchProvider()
      .then(async (preferred) => {
        if (cancelled) return;
        if (preferred && preferred !== 'auto') {
          setResearchProviderLabel(preferred);
          return;
        }
        const status = await fetchResearchStatus();
        if (cancelled) return;
        setResearchProviderLabel(status?.defaultProvider ?? null);
      })
      .catch(() => {
        if (!cancelled) setResearchProviderLabel(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (outputs.length === 0) {
      setSelectedId(null);
      return;
    }
    if (!selectedId || !outputs.some((o) => o.id === selectedId)) {
      setSelectedId(outputs[0].id);
    }
  }, [outputs, selectedId]);

  useEffect(() => {
    setEditingPart(null);
    setEditDraft('');
  }, [projectId, selectedId, activePart]);

  useEffect(() => {
    setUseWebResearchAudit(Boolean(runState?.research_enabled));
  }, [projectId, runState?.research_enabled]);

  const currentRecord = useMemo(
    () => outputs.find((o) => o.id === selectedId) ?? outputs[0] ?? null,
    [outputs, selectedId]
  );
  const currentMode: FinalOutputMode = getFinalOutputMode(currentRecord);
  const partLabels = useMemo(() => getFinalOutputPartLabels(currentMode), [currentMode]);
  const primaryDeliverableKey: FinalOutputPartKey =
    currentMode === 'document' ? 'architecture' : 'development_prompt';

  // Auto-open the first failed section whenever a settled failed/partial record is opened.
  useEffect(() => {
    if (!currentRecord || currentRecord.status === 'generating') return;
    const failedPart = getFirstFailedFinalOutputPart(currentRecord);
    if (!failedPart) return;
    const autoKey = `${currentRecord.id}:${currentRecord.status}:${failedPart}`;
    if (lastAutoSelectedKeyRef.current === autoKey) return;
    lastAutoSelectedKeyRef.current = autoKey;
    setActivePart(failedPart);
  }, [currentRecord]);

  const hasUnsavedEdit = Boolean(
    editingPart && currentRecord && editDraft !== sanitizeModelOutput(currentRecord[editingPart])
  );

  function requestVersionChange(nextId: string) {
    if (nextId === currentRecord?.id) return;
    if (hasUnsavedEdit) {
      setPendingNav({ kind: 'version', id: nextId });
      return;
    }
    setSelectedId(nextId);
  }

  function requestPartChange(nextPart: FinalOutputPartKey, focusTab = false) {
    if (nextPart === activePart) return;
    if (hasUnsavedEdit) {
      setPendingNav({ kind: 'part', part: nextPart });
      return;
    }
    setActivePart(nextPart);
    if (focusTab) {
      partTabRefs.current[nextPart]?.focus();
    }
  }

  function confirmPendingNav() {
    if (!pendingNav) return;
    const target = pendingNav;
    setPendingNav(null);
    setEditingPart(null);
    setEditDraft('');
    if (target.kind === 'version') {
      setSelectedId(target.id);
    } else {
      setActivePart(target.part);
    }
  }

  const isRunActive = runState?.status === 'running' || runState?.status === 'paused';
  const canGenerateReason = useMemo(() => {
    if (isRunActive) {
      return `Finish or stop the current review first before creating the final plan.`;
    }
    if (runState?.status !== 'ended') {
      return 'Complete a team review first to turn the discussion into a final plan.';
    }
    if (ledger.length === 0) {
      return 'Run a review that produces notes or decisions before creating the final plan.';
    }
    if (!collabTestMode && !hasOrchestratorModel) {
      return 'Pick a model for the Orchestrator on the Agents page (or turn on practice mode in Settings).';
    }
    return null;
  }, [isRunActive, runState?.status, ledger.length, collabTestMode, hasOrchestratorModel]);

  const primaryText = currentRecord ? sanitizeModelOutput(currentRecord[primaryDeliverableKey]) : '';
  const primaryChars = primaryText.length;
  const primaryTokens = estimateTokens(primaryText);

  const unresolvedItems = useMemo(() => buildUnresolvedLedgerList(ledger), [ledger]);

  async function handleCopy(key: string, text: string) {
    const clean = sanitizeModelOutput(text);
    if (!clean) return;
    try {
      await navigator.clipboard.writeText(clean);
      setCopiedKey(key);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1800);
    } catch {
      setFeedback({
        tone: 'error',
        text: 'Could not copy automatically. Please select the text and copy it.',
      });
    }
  }

  function handleCancelGeneration() {
    if (!abortRef.current || cancelling) return;
    setCancelling(true);
    setLiveStatus('Cancelling final plan generation...');
    abortRef.current.abort();
  }

  async function handleRunClaimsAudit() {
    if (!currentRecord || auditRunning || generating) return;
    setAuditRunning(true);
    setAuditOpen(true);
    setFeedback(null);
    setLiveStatus('Checking claims to verify...');
    try {
      const result = await runClaimsAudit(
        projectId,
        currentRecord.id,
        {
          onStatus: (msg) => setLiveStatus(msg),
        },
        {},
        { useWebResearch: useWebResearchAudit }
      );
      await onRefresh();
      if (result.status === 'fallback') {
        setFeedback({
          tone: 'error',
          text: 'Claims audit fell back to an automatic scan. You can retry below.',
        });
      } else {
        setFeedback({
          tone: 'ok',
          text: `Claims audit ready for v${currentRecord.version} (${result.items.length} item${result.items.length === 1 ? '' : 's'}).`,
        });
      }
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Could not run claims audit.',
      });
    } finally {
      setAuditRunning(false);
      setLiveStatus('');
    }
  }

  async function handleSoftenClaims() {
    if (!currentRecord || softeningRunning || auditRunning || generating) return;
    if (!currentRecord.claims_audit || currentRecord.claims_audit.items.length === 0) return;
    const fromVersion = currentRecord.version;
    setSofteningRunning(true);
    setFeedback(null);
    setLiveStatus('Softening flagged claims...');
    try {
      const result = await softenFlaggedClaims(projectId, currentRecord.id, {
        onStatus: (msg) => setLiveStatus(msg),
      });
      await onRefresh();
      setSelectedId(result.record.id);
      setFeedback({
        tone: 'ok',
        text: `Created v${result.record.version} with ${result.appliedCount} softened statement${result.appliedCount === 1 ? '' : 's'}. v${fromVersion} kept unchanged.`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Could not soften flagged claims.',
      });
    } finally {
      setSofteningRunning(false);
      setLiveStatus('');
    }
  }

  function handleDownloadClaimsText() {
    if (!currentRecord?.claims_audit) return;
    const text = formatClaimsAuditText(
      currentRecord.claims_audit,
      currentRecord.version,
      currentRecord.auto_checks
    );
    const filename = buildTextDownloadFilename(projectName, `v${currentRecord.version}-claims-to-check`);
    triggerTextDownload(filename, text);
  }

  async function handleGenerateNew() {
    if (generating || canGenerateReason) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setCancelling(false);
    setGenerating(true);
    setFeedback(null);
    setLiveStatus('Writing your final plan...');
    try {
      const created = await generateFinalOutput(
        projectId,
        {
          signal: controller.signal,
          onStatus: (msg) => setLiveStatus(msg),
          onUpdate: async (rec) => {
            setSelectedId(rec.id);
            await onRefresh();
          },
        },
        {},
        { mode: 'document' }
      );
      setSelectedId(created.id);
      await onRefresh();
      if (created.status === 'complete') {
        const fbCount = created.source.deterministic_fallback_ids?.length ?? 0;
        setFeedback({
          tone: 'ok',
          text:
            fbCount > 0
              ? `Created final plan v${created.version} (included ${fbCount} open item(s) straight from your notes).`
              : `Created final plan v${created.version}.`,
        });
      } else {
        const failedPart = getFirstFailedFinalOutputPart(created);
        if (failedPart) {
          lastAutoSelectedKeyRef.current = `${created.id}:${created.status}:${failedPart}`;
          setActivePart(failedPart);
        }
        setFeedback({
          tone: 'error',
          text: getFinalPlanFailureBannerText(created, controller.signal.aborted),
        });
      }
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: humanizeErrorMessage(err, 'Could not create the final plan. Please try again.'),
      });
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setCancelling(false);
      setGenerating(false);
      setLiveStatus('');
    }
  }

  async function handleRetryMissing() {
    if (!currentRecord || generating || canGenerateReason) return;
    const toRetry = getMissingFinalOutputParts(currentRecord);
    if (toRetry.length === 0) return;

    const controller = new AbortController();
    abortRef.current = controller;
    setCancelling(false);
    setGenerating(true);
    setFeedback(null);
    setLiveStatus(`Retrying ${toRetry.length} missing section(s)...`);
    try {
      const created = await retryMissingFinalOutputParts(projectId, currentRecord.id, {
        signal: controller.signal,
        onStatus: (msg) => setLiveStatus(msg),
        onUpdate: async (rec) => {
          setSelectedId(rec.id);
          await onRefresh();
        },
      });
      setSelectedId(created.id);
      await onRefresh();
      if (created.status === 'complete') {
        setFeedback({
          tone: 'ok',
          text: `Finished final plan v${created.version}. Version v${currentRecord.version} stays saved.`,
        });
      } else {
        const failedPart = getFirstFailedFinalOutputPart(created);
        if (failedPart) {
          lastAutoSelectedKeyRef.current = `${created.id}:${created.status}:${failedPart}`;
          setActivePart(failedPart);
        }
        setFeedback({
          tone: 'error',
          text: getFinalPlanFailureBannerText(created, controller.signal.aborted),
        });
      }
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: humanizeErrorMessage(err, 'Could not retry missing sections. Please try again.'),
      });
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setCancelling(false);
      setGenerating(false);
      setLiveStatus('');
    }
  }

  async function handleRegeneratePartConfirm(part: FinalOutputPartKey) {
    if (!currentRecord || generating) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setCancelling(false);
    setRegenPart(null);
    setGenerating(true);
    setFeedback(null);
    setLiveStatus(`Rewriting ${partLabels[part]}...`);
    try {
      const created = await regenerateFinalOutputPart(projectId, currentRecord.id, part, {
        signal: controller.signal,
        onStatus: (msg) => setLiveStatus(msg),
        onUpdate: async (rec) => {
          setSelectedId(rec.id);
          await onRefresh();
        },
      });
      setSelectedId(created.id);
      setActivePart(part);
      await onRefresh();
      if (created.part_status[part] === 'complete') {
        setFeedback({
          tone: 'ok',
          text: `Updated ${partLabels[part]} as v${created.version}. Version v${currentRecord.version} stays saved.`,
        });
      } else if (created.part_status[part] === 'partial') {
        setFeedback({
          tone: 'error',
          text: controller.signal.aborted
            ? `Cancelled rewriting ${partLabels[part]} (saved as partial in v${created.version}).`
            : `${partLabels[part]} was saved as partial in v${created.version} (hit token limit). You can rewrite it again below.`,
        });
      } else {
        setFeedback({
          tone: 'error',
          text: humanizeErrorMessage(
            created.source.part_errors?.[part],
            `Could not rewrite ${partLabels[part]}. Please try again.`
          ),
        });
      }
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: humanizeErrorMessage(err, 'Could not rewrite this section. Please try again.'),
      });
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setCancelling(false);
      setGenerating(false);
      setLiveStatus('');
    }
  }

  async function handleSaveEdit() {
    if (!currentRecord || !editingPart || savingEdit) return;
    setSavingEdit(true);
    setFeedback(null);
    try {
      await saveFinalOutputPartEdit(currentRecord.id, editingPart, editDraft);
      setEditingPart(null);
      await onRefresh();
      setFeedback({
        tone: 'ok',
        text: `Saved your edits to ${partLabels[editingPart]} (v${currentRecord.version}).`,
      });
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: humanizeErrorMessage(err, 'Could not save your edits. Please try again.'),
      });
    } finally {
      setSavingEdit(false);
    }
  }

  function handleExportFullMd() {
    if (!currentRecord) return;
    setMoreFormatsOpen(false);
    const filename = buildExportFilename(projectName, currentRecord.version, 'full_md', currentMode);
    triggerFileDownload(
      filename,
      formatFullResultMarkdown(projectName, currentRecord),
      'text/markdown;charset=utf-8'
    );
  }

  function handleExportFullTxt() {
    if (!currentRecord || !hasWrittenFinalOutputContent(currentRecord)) return;
    const filename = buildTextDownloadFilename(projectName, 'final-plan');
    const txt = markdownToPlainText(formatFullResultMarkdown(projectName, currentRecord));
    triggerTextDownload(filename, txt);
  }

  function handleExportPromptMd() {
    if (!currentRecord || !primaryText.trim()) return;
    setMoreFormatsOpen(false);
    const filename = buildExportFilename(projectName, currentRecord.version, 'prompt_md', currentMode);
    triggerFileDownload(
      filename,
      formatConsolidatedPromptMarkdown(currentRecord),
      'text/markdown;charset=utf-8'
    );
  }

  function handleExportPromptTxt() {
    if (!currentRecord || !primaryText.trim()) return;
    const filename = buildTextDownloadFilename(
      projectName,
      currentMode === 'document' ? 'final-deliverable' : 'final-prompt'
    );
    const txt = markdownToPlainText(formatConsolidatedPromptMarkdown(currentRecord));
    triggerTextDownload(filename, txt);
  }

  function handleExportSectionTxt() {
    if (!currentRecord || !activePartText.trim()) return;
    const filename = buildTextDownloadFilename(
      projectName,
      getFinalOutputSectionSlug(activePart, currentMode)
    );
    const txt = formatFinalPlanSectionPlainText(projectName, currentRecord, activePart);
    if (!txt) return;
    triggerTextDownload(filename, txt);
  }

  async function handleBinaryExport(
    scope: 'full' | 'section',
    format: 'docx' | 'pdf',
    skipPdfWarning = false
  ) {
    if (!currentRecord || exportingKey) return;
    const key = `${scope}-${format}`;
    setExportingKey(key);
    setExportWarning(null);
    try {
      const mod = await import('@/utils/documentExport');
      const payload =
        scope === 'full'
          ? mod.buildFullVersionExportDocument(projectName, currentRecord)
          : mod.buildSectionExportDocument(projectName, currentRecord, activePart);
      if (!payload) return;

      if (format === 'pdf' && !skipPdfWarning) {
        const allText = [
          payload.title,
          ...payload.metaLines,
          ...payload.sections.flatMap((s) => [s.heading, s.bodyMarkdown]),
        ].join('\n');
        const unsupported = mod.detectUnsupportedPdfCharacters(allText);
        const warning = mod.buildPdfUnsupportedWarning(unsupported);
        if (warning) {
          setPendingPdfExport({
            scope,
            warning,
          });
          return;
        }
      }

      const result =
        format === 'docx'
          ? await mod.generateDocxExport(payload)
          : await mod.generatePdfExport(payload);
      triggerBlobDownload(result.filename, result.blob);
      if (result.warning) {
        setExportWarning(result.warning);
      }
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: humanizeErrorMessage(
          err,
          `Could not create the ${format === 'docx' ? 'Word' : 'PDF'} file. Try downloading Plain text (.txt) instead.`
        ),
      });
    } finally {
      setExportingKey(null);
    }
  }

  function handleExportJson() {
    if (!currentRecord) return;
    setMoreFormatsOpen(false);
    const filename = buildExportFilename(projectName, currentRecord.version, 'structured_json', currentMode);
    const json = buildStructuredExportJson(
      projectName,
      currentRecord,
      unresolvedItems,
      rounds,
      modelSwaps
    );
    triggerFileDownload(filename, json, 'application/json;charset=utf-8');
  }

  const activePartText = currentRecord ? sanitizeModelOutput(currentRecord[activePart]) : '';
  const activePartStatus = currentRecord?.part_status[activePart] ?? 'pending';
  const activePartError = currentRecord?.source.part_errors?.[activePart] ?? null;
  const activePartWarnings = currentRecord?.source.warnings?.[activePart] ?? [];
  const hasAnyPlanContent = currentRecord ? hasWrittenFinalOutputContent(currentRecord) : false;
  const missingParts = currentRecord ? getMissingFinalOutputParts(currentRecord) : [];
  const firstFailedPart = currentRecord ? getFirstFailedFinalOutputPart(currentRecord) : null;
  const pendingBlockedReason = currentRecord
    ? getPendingBlockedReason(currentRecord, activePart)
    : null;
  const showPersistentFailureBanner =
    !generating &&
    !feedback &&
    currentRecord &&
    (currentRecord.status === 'failed' || currentRecord.status === 'partial') &&
    Boolean(firstFailedPart);

  return (
    <div className="space-y-4">
      {/* Generation toolbar */}
      <TiltCard as="section" maxTilt={2.5} flattenOnFocus className="glass-panel relative z-10 space-y-3 rounded-2xl p-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <h2 className="ui-text text-sm font-semibold">
              Final deliverable
            </h2>
            <p className="ui-text-muted mt-0.5 text-xs">
              {canGenerateReason
                ? canGenerateReason
                : 'Produces the requested deliverable, lists assumptions and open issues, and includes notes for the creator.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {outputs.length > 0 && (
              <label className="ui-text-muted inline-flex items-center gap-1.5 text-xs font-medium">
                <span>Version</span>
                <select
                  aria-label="Final output version"
                  value={currentRecord?.id ?? ''}
                  onChange={(e) => requestVersionChange(e.target.value)}
                  className="glass-input rounded-xl px-2.5 py-1.5 text-xs"
                >
                  {outputs.map((o) => {
                    const m = getFinalOutputMode(o);
                    return (
                      <option key={o.id} value={o.id}>
                        {m === 'document'
                          ? `v${o.version} · document · ${o.status}`
                          : `v${o.version} · ${o.status}`}
                      </option>
                    );
                  })}
                </select>
              </label>
            )}

            {generating && (
              <button
                type="button"
                disabled={cancelling}
                aria-busy={cancelling || undefined}
                onClick={handleCancelGeneration}
                className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-xs font-medium disabled:opacity-50"
              >
                <X className="h-3.5 w-3.5" />
                <span>{cancelling ? 'Cancelling...' : 'Cancel'}</span>
              </button>
            )}

            {currentRecord && missingParts.length > 0 && !generating && (
              <button
                type="button"
                disabled={Boolean(canGenerateReason)}
                title={
                  canGenerateReason ??
                  `Regenerate only: ${missingParts.map((k) => partLabels[k]).join(', ')}`
                }
                onClick={() => void handleRetryMissing()}
                className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Retry missing sections</span>
              </button>
            )}

            <button
              type="button"
              disabled={generating || Boolean(canGenerateReason)}
              aria-busy={generating || undefined}
              title={canGenerateReason ?? 'Create a new final plan version'}
              onClick={() => void handleGenerateNew()}
              className="btn-primary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3.5 py-2 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>
                {generating
                  ? 'Writing...'
                  : outputs.length > 0
                    ? 'Create new version'
                    : 'Create final plan'}
              </span>
            </button>
          </div>
        </div>

        {capAssessment.severity === 'needs_more_rounds' && (
          <div
            role="status"
            className="notice-warn flex flex-wrap items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 text-xs"
          >
            <div className="min-w-0 space-y-0.5">
              <p className="flex items-center gap-1.5 font-medium">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{capAssessment.headline}</span>
              </p>
              {capAssessment.details.length > 0 && (
                <p className="opacity-90">{capAssessment.details.join(' · ')}</p>
              )}
            </div>
            {onExtendRun && capAssessment.canExtend && (
              <button
                type="button"
                disabled={extendingRun || generating}
                aria-busy={extendingRun || undefined}
                onClick={() => void onExtendRun(capAssessment.recommendedExtraRounds)}
                className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Continue +{capAssessment.recommendedExtraRounds} rounds</span>
              </button>
            )}
          </div>
        )}

        {liveStatus && (
          <div
            role="status"
            aria-live="polite"
            className="notice-info rounded-xl px-3 py-2 text-xs font-medium"
          >
            {liveStatus}
          </div>
        )}

        {feedback && (
          <div
            role={feedback.tone === 'error' ? 'alert' : 'status'}
            className={`flex items-start justify-between gap-2 rounded-xl px-3 py-2 text-xs ${
              feedback.tone === 'error' ? 'notice-error' : 'notice-ok'
            }`}
          >
            <span className="min-w-0 break-words">{feedback.text}</span>
            <button
              type="button"
              onClick={() => setFeedback(null)}
              aria-label="Dismiss message"
              className="shrink-0 opacity-75 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {showPersistentFailureBanner && currentRecord && (
          <div
            role="alert"
            className="notice-error flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
          >
            <span className="min-w-0 break-words">
              {getFinalPlanFailureBannerText(currentRecord, false)}
            </span>
          </div>
        )}

        {exportWarning && (
          <div
            role="alert"
            className="notice-warn flex items-start justify-between gap-2 rounded-xl px-3 py-2 text-xs"
          >
            <span className="flex min-w-0 items-start gap-1.5 break-words">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{exportWarning}</span>
            </span>
            <button
              type="button"
              onClick={() => setExportWarning(null)}
              aria-label="Dismiss warning"
              className="shrink-0 opacity-75 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </TiltCard>

      {!currentRecord ? (
        <TiltCard maxTilt={4} className="glass-panel ui-text-muted rounded-2xl border-dashed p-10 text-center text-sm">
          No final plan yet. Finish a team review and select &ldquo;Create final plan&rdquo;.
        </TiltCard>
      ) : (
        <div className="space-y-4">
          {/* Status line + prominent copy prompt + exports */}
          <TiltCard
            as="section"
            maxTilt={3}
            className={`glass-panel relative space-y-3 rounded-2xl p-4 ${
              moreFormatsOpen ? 'z-40' : 'z-20'
            }`}
          >
            <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
              <div className="ui-text-muted space-y-1 text-xs">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="ui-text font-semibold">v{currentRecord.version}</span>
                  <span aria-hidden="true">·</span>
                  <span
                    className={`capitalize font-medium ${
                      currentRecord.status === 'complete'
                        ? 'text-[var(--ok-text)]'
                        : currentRecord.status === 'failed'
                          ? 'text-[var(--danger-text)]'
                          : 'text-[var(--warn-text)]'
                    }`}
                  >
                    {currentRecord.status}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{FINAL_OUTPUT_MODE_LABELS[currentMode]}</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {(currentRecord.source.end_reason ?? 'finished').replace(/_/g, ' ')}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums">{currentRecord.source.rounds} round(s)</span>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums">
                    {currentRecord.source.unresolved_ids.length} open item(s)
                  </span>
                  {currentRecord.edited_at && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>Edited {new Date(currentRecord.edited_at).toLocaleString()}</span>
                    </>
                  )}
                </div>
                <p>
                  Written with:{' '}
                  {Object.keys(currentRecord.source.models_used).length > 0
                    ? Object.entries(currentRecord.source.models_used)
                        .map(
                          ([k, v]) =>
                            `${partLabels[k as FinalOutputPartKey] ?? k}: ${v}`
                        )
                        .join(' · ')
                    : 'Not recorded'}
                </p>
                {currentRecord.source.deterministic_fallback_ids &&
                  currentRecord.source.deterministic_fallback_ids.length > 0 && (
                    <p className="flex items-center gap-1 text-[var(--warn-text)]">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        Included directly from notes:{' '}
                        {currentRecord.source.deterministic_fallback_ids.join(', ')}
                      </span>
                    </p>
                  )}
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <span className="ui-text-muted font-mono text-[11px] tabular-nums">
                  {primaryChars.toLocaleString()} chars · ~{primaryTokens.toLocaleString()} tokens
                </span>
                <button
                  type="button"
                  disabled={!primaryText.trim()}
                  onClick={() => void handleCopy('prominent_prompt', primaryText)}
                  className="btn-success inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3.5 py-2 text-xs font-medium disabled:opacity-50"
                >
                  {copiedKey === 'prominent_prompt' ? (
                    <>
                      <Check key="check-prominent" className="animate-check-pop h-3.5 w-3.5" />
                      <span>
                        {currentMode === 'document' ? 'Copied deliverable' : 'Copied prompt'}
                      </span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>
                        {currentMode === 'document' ? 'Copy final deliverable' : 'Copy final prompt'}
                      </span>
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* Client-side export downloads */}
            <div className="glass-divider flex flex-wrap items-center gap-2 border-t pt-3">
              <span className="ui-text-muted mr-1 text-xs font-medium">Download:</span>
              <button
                type="button"
                disabled={!hasAnyPlanContent || exportingKey !== null}
                title={
                  hasAnyPlanContent
                    ? 'Download the full version as a Word document'
                    : 'No written content to download yet.'
                }
                onClick={() => void handleBinaryExport('full', 'docx')}
                className="btn-secondary inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5" />
                <span>{exportingKey === 'full-docx' ? 'Preparing...' : 'Word (.docx)'}</span>
              </button>
              <button
                type="button"
                disabled={!hasAnyPlanContent || exportingKey !== null}
                title={
                  hasAnyPlanContent
                    ? 'Download the full version as a PDF'
                    : 'No written content to download yet.'
                }
                onClick={() => void handleBinaryExport('full', 'pdf')}
                className="btn-secondary inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5" />
                <span>{exportingKey === 'full-pdf' ? 'Preparing...' : 'PDF (.pdf)'}</span>
              </button>
              <button
                type="button"
                disabled={!hasAnyPlanContent}
                title={
                  hasAnyPlanContent
                    ? 'Download the full plan as plain text'
                    : 'No written content to download yet.'
                }
                onClick={handleExportFullTxt}
                className="btn-secondary inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Full plan (.txt)</span>
              </button>
              <button
                type="button"
                disabled={!primaryText.trim()}
                title={
                  primaryText.trim()
                    ? currentMode === 'document'
                      ? 'Download the final deliverable as plain text'
                      : 'Download the prompt as plain text'
                    : currentMode === 'document'
                      ? 'No deliverable written yet.'
                      : 'No prompt written yet.'
                }
                onClick={handleExportPromptTxt}
                className="btn-secondary inline-flex min-h-[40px] shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-3 py-2 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50 md:min-h-0 md:px-2.5 md:py-1.5"
              >
                <Download className="h-3.5 w-3.5" />
                <span>
                  {currentMode === 'document' ? 'Deliverable (.txt)' : 'Prompt only (.txt)'}
                </span>
              </button>

              <div ref={moreMenuRef} className="relative">
                <button
                  ref={moreTriggerRef}
                  type="button"
                  aria-expanded={moreFormatsOpen}
                  aria-haspopup="menu"
                  aria-controls="final-output-more-formats-menu"
                  onClick={() => {
                    if (!moreFormatsOpen && moreMenuRef.current) {
                      const rect = moreMenuRef.current.getBoundingClientRect();
                      const menuWidth = 190;
                      const fitsRight = rect.left + menuWidth <= window.innerWidth - 16;
                      setMoreFormatsAlign(fitsRight ? 'left' : 'right');
                    }
                    setMoreFormatsOpen((prev) => !prev);
                  }}
                  className="btn-secondary inline-flex min-h-[40px] shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-3 py-2 text-xs font-medium md:min-h-0 md:px-2.5 md:py-1.5"
                >
                  <span>More formats</span>
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                {moreFormatsOpen && (
                  <div
                    id="final-output-more-formats-menu"
                    role="menu"
                    onKeyDown={(e) => {
                      const enabled = moreItemRefs.current.filter(
                        (el): el is HTMLButtonElement => Boolean(el && !el.disabled)
                      );
                      if (enabled.length === 0) return;
                      const currentIdx = enabled.indexOf(
                        document.activeElement as HTMLButtonElement
                      );
                      if (e.key === 'ArrowDown') {
                        e.preventDefault();
                        enabled[(currentIdx + 1) % enabled.length].focus();
                      } else if (e.key === 'ArrowUp') {
                        e.preventDefault();
                        enabled[(currentIdx - 1 + enabled.length) % enabled.length].focus();
                      } else if (e.key === 'Home') {
                        e.preventDefault();
                        enabled[0].focus();
                      } else if (e.key === 'End') {
                        e.preventDefault();
                        enabled[enabled.length - 1].focus();
                      }
                    }}
                    className={`glass-modal absolute z-30 mt-1.5 min-w-[190px] max-w-[calc(100vw-2rem)] space-y-0.5 rounded-xl p-1.5 ${
                      moreFormatsAlign === 'right' ? 'right-0' : 'left-0'
                    }`}
                  >
                    <button
                      ref={(el) => {
                        moreItemRefs.current[0] = el;
                      }}
                      type="button"
                      role="menuitem"
                      disabled={!hasAnyPlanContent}
                      onClick={handleExportFullMd}
                      className="ui-text-secondary hover:bg-[var(--glass-hover-bg)] focus:bg-[var(--glass-hover-bg)] flex min-h-[42px] w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left text-xs focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 md:min-h-0 md:px-2.5 md:py-1.5"
                    >
                      <Download className="h-3.5 w-3.5 shrink-0" />
                      <span>Full plan (.md)</span>
                    </button>
                    <button
                      ref={(el) => {
                        moreItemRefs.current[1] = el;
                      }}
                      type="button"
                      role="menuitem"
                      disabled={!primaryText.trim()}
                      onClick={handleExportPromptMd}
                      className="ui-text-secondary hover:bg-[var(--glass-hover-bg)] focus:bg-[var(--glass-hover-bg)] flex min-h-[42px] w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left text-xs focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 md:min-h-0 md:px-2.5 md:py-1.5"
                    >
                      <Download className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        {currentMode === 'document' ? 'Deliverable (.md)' : 'Prompt only (.md)'}
                      </span>
                    </button>
                    <button
                      ref={(el) => {
                        moreItemRefs.current[2] = el;
                      }}
                      type="button"
                      role="menuitem"
                      onClick={handleExportJson}
                      className="ui-text-secondary hover:bg-[var(--glass-hover-bg)] focus:bg-[var(--glass-hover-bg)] flex min-h-[42px] w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left text-xs focus:outline-none md:min-h-0 md:px-2.5 md:py-1.5"
                    >
                      <Download className="h-3.5 w-3.5 shrink-0" />
                      <span>Data (.json)</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </TiltCard>

          {/* Part sub-tabs */}
          <TiltCard as="section" maxTilt={2.5} flattenOnFocus className="glass-panel rounded-2xl">
            <div className="glass-divider flex flex-wrap items-center justify-between gap-2 border-b px-4 pt-2">
              <div
                role="tablist"
                aria-label="Final plan sections"
                className="mobile-scroll-tabs flex min-w-0 max-w-full items-center gap-1 overflow-x-auto"
              >
                {FINAL_OUTPUT_PART_KEYS.map((key, idx) => {
                  const active = activePart === key;
                  const pStatus = currentRecord.part_status[key];
                  return (
                    <button
                      key={key}
                      ref={(el) => {
                        partTabRefs.current[key] = el;
                      }}
                      id={`fo-tab-${key}`}
                      role="tab"
                      type="button"
                      aria-selected={active}
                      aria-controls={`fo-panel-${key}`}
                      tabIndex={active ? 0 : -1}
                      onClick={() => requestPartChange(key)}
                      onKeyDown={(e) => {
                        let nextIdx: number | null = null;
                        if (e.key === 'ArrowRight') nextIdx = (idx + 1) % FINAL_OUTPUT_PART_KEYS.length;
                        else if (e.key === 'ArrowLeft')
                          nextIdx = (idx - 1 + FINAL_OUTPUT_PART_KEYS.length) % FINAL_OUTPUT_PART_KEYS.length;
                        else if (e.key === 'Home') nextIdx = 0;
                        else if (e.key === 'End') nextIdx = FINAL_OUTPUT_PART_KEYS.length - 1;
                        if (nextIdx !== null) {
                          e.preventDefault();
                          requestPartChange(FINAL_OUTPUT_PART_KEYS[nextIdx], true);
                        }
                      }}
                      className={`min-h-[42px] shrink-0 whitespace-nowrap border-b-2 px-3.5 py-2 text-xs font-medium transition-colors md:min-h-0 md:px-3 ${
                        active
                          ? 'border-[var(--accent)] ui-text-accent'
                          : 'border-transparent ui-text-muted hover:ui-text'
                      }`}
                    >
                      {partLabels[key]}
                      {pStatus === 'failed'
                        ? ' (needs retry)'
                        : pStatus === 'partial'
                          ? ' (partial)'
                          : pStatus === 'pending'
                            ? ' (pending)'
                            : ''}
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-1.5 pb-2">
                {editingPart === activePart ? (
                  <>
                    <LoadingButton
                      type="button"
                      loading={savingEdit}
                      loadingLabel="Saving..."
                      idleIcon={<Save className="h-3.5 w-3.5" aria-hidden="true" />}
                      onClick={() => void handleSaveEdit()}
                      className="btn-primary inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs font-medium disabled:opacity-50"
                    >
                      Save
                    </LoadingButton>
                    <button
                      type="button"
                      onClick={() => setEditingPart(null)}
                      className="btn-secondary inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs font-medium"
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingPart(activePart);
                        setEditDraft(activePartText);
                      }}
                      className="btn-secondary inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-xs font-medium"
                    >
                      <Edit3 className="h-3.5 w-3.5" />
                      <span>Edit</span>
                    </button>
                    <button
                      type="button"
                      disabled={!activePartText.trim()}
                      onClick={() => void handleCopy(activePart, activePartText)}
                      className="btn-secondary inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-xs font-medium disabled:opacity-50"
                    >
                      {copiedKey === activePart ? (
                        <>
                          <Check key="check-part" className="animate-check-pop h-3.5 w-3.5" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={!activePartText.trim() || exportingKey !== null}
                      title={
                        activePartText.trim()
                          ? `Download ${partLabels[activePart]} as a Word document`
                          : 'No content in this section yet.'
                      }
                      onClick={() => void handleBinaryExport('section', 'docx')}
                      className="btn-secondary inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{exportingKey === 'section-docx' ? '...' : '.docx'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={!activePartText.trim() || exportingKey !== null}
                      title={
                        activePartText.trim()
                          ? `Download ${partLabels[activePart]} as a PDF`
                          : 'No content in this section yet.'
                      }
                      onClick={() => void handleBinaryExport('section', 'pdf')}
                      className="btn-secondary inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{exportingKey === 'section-pdf' ? '...' : '.pdf'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={!activePartText.trim()}
                      title={
                        activePartText.trim()
                          ? `Download ${partLabels[activePart]} as plain text`
                          : 'No content in this section yet.'
                      }
                      onClick={handleExportSectionTxt}
                      className="btn-secondary inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>.txt</span>
                    </button>
                    <button
                      type="button"
                      disabled={generating || Boolean(canGenerateReason)}
                      title={canGenerateReason ?? 'Rewrite this section into a new version'}
                      onClick={() => setRegenPart(activePart)}
                      className="btn-secondary inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-xs font-medium disabled:opacity-50"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>
                        {activePartStatus === 'failed' || activePartStatus === 'partial'
                          ? 'Retry'
                          : 'Rewrite'}
                      </span>
                    </button>
                  </>
                )}
              </div>
            </div>

            <div
              id={`fo-panel-${activePart}`}
              role="tabpanel"
              aria-labelledby={`fo-tab-${activePart}`}
              className="p-4"
            >
              {(activePartStatus === 'failed' || activePartStatus === 'partial') && activePartError && (
                <div
                  role="alert"
                  className={`${activePartStatus === 'partial' ? 'notice-warn' : 'notice-error'} mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs`}
                >
                  <span className="min-w-0 break-words">
                    <strong>
                      {activePartStatus === 'partial'
                        ? 'Section incomplete:'
                        : 'Could not finish this section:'}
                    </strong>{' '}
                    {humanizeErrorMessage(activePartError, 'Please try again in a moment.')}
                  </span>
                  <button
                    type="button"
                    disabled={generating || Boolean(canGenerateReason)}
                    onClick={() => void handleRegeneratePartConfirm(activePart)}
                    className="btn-secondary shrink-0 rounded-lg px-2 py-1 font-medium disabled:opacity-50"
                  >
                    Retry
                  </button>
                </div>
              )}

              {activePartWarnings.length > 0 && (
                <div role="status" className="notice-warn mb-3 space-y-1 rounded-xl px-3 py-2 text-xs">
                  {activePartWarnings.map((warning, idx) => (
                    <p key={idx} className="flex items-start gap-1.5">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>{warning}</span>
                    </p>
                  ))}
                </div>
              )}

              {editingPart === activePart ? (
                <textarea
                  aria-label={`Edit ${partLabels[activePart]}`}
                  rows={18}
                  value={editDraft}
                  onChange={(e) => setEditDraft(e.target.value)}
                  className="glass-input w-full rounded-xl p-3 font-mono text-xs leading-relaxed"
                />
              ) : activePartText.trim() ? (
                <div className="glass-inset ui-text-secondary max-h-[60vh] overflow-y-auto rounded-xl p-4 text-sm leading-relaxed">
                  <MarkdownContent text={activePartText} />
                </div>
              ) : pendingBlockedReason ? (
                <div className="space-y-3 py-8 text-center text-xs">
                  <p className="ui-text-secondary font-medium">{pendingBlockedReason}</p>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    {firstFailedPart && firstFailedPart !== activePart && (
                      <button
                        type="button"
                        onClick={() => requestPartChange(firstFailedPart, true)}
                        className="btn-secondary rounded-xl px-3 py-1.5 text-xs font-medium"
                      >
                        View {partLabels[firstFailedPart]}
                      </button>
                    )}
                    {missingParts.length > 0 && (
                      <button
                        type="button"
                        disabled={generating || Boolean(canGenerateReason)}
                        onClick={() => void handleRetryMissing()}
                        className="btn-primary rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                      >
                        Retry missing sections
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <p className="ui-text-muted py-8 text-center text-xs">
                  Nothing written for this section yet.
                </p>
              )}
            </div>
          </TiltCard>

          {(currentRecord.status === 'complete' ||
            currentRecord.claims_audit ||
            currentRecord.auto_checks) && (() => {
            const audit = currentRecord.claims_audit;
            const autoChecks = currentRecord.auto_checks;
            const auditCount = audit?.items.length ?? 0;
            const canRunAudit =
              currentRecord.status === 'complete' &&
              !auditRunning &&
              !generating &&
              !isRunActive &&
              (collabTestMode || hasOrchestratorModel);

            return (
              <TiltCard
                as="section"
                maxTilt={3}
                flattenOnFocus
                aria-label="Claims to check"
                className="glass-panel rounded-2xl"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--glass-border)] px-4 py-3">
                  <button
                    type="button"
                    aria-expanded={auditOpen}
                    onClick={() => setAuditOpen((prev) => !prev)}
                    className="flex min-w-0 items-center gap-2 text-left text-sm font-semibold ui-text"
                  >
                    <ChevronDown
                      className={`h-4 w-4 shrink-0 transition-transform ${auditOpen ? '' : '-rotate-90'}`}
                    />
                    <span className="truncate">
                      Claims to check ({auditCount})
                    </span>
                  </button>
                  <div className="flex flex-wrap items-center gap-2">
                    {audit && (
                      <>
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopy(
                              'claims_audit',
                              formatClaimsAuditText(audit, currentRecord.version, autoChecks)
                            )
                          }
                          className="btn-secondary inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-medium"
                        >
                          {copiedKey === 'claims_audit' ? (
                            <Check key="check-audit" className="animate-check-pop h-3.5 w-3.5" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                          {copiedKey === 'claims_audit' ? 'Copied' : 'Copy list'}
                        </button>
                        <button
                          type="button"
                          onClick={handleDownloadClaimsText}
                          className="btn-secondary inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-medium"
                        >
                          <Download className="h-3.5 w-3.5" />
                          Download claims list (.txt)
                        </button>
                      </>
                    )}
                    {currentRecord.status === 'complete' && audit && audit.items.length > 0 && (
                      <LoadingButton
                        type="button"
                        loading={softeningRunning}
                        disabled={!canRunAudit || softeningRunning || auditRunning || Boolean(audit.stale)}
                        onClick={() => void handleSoftenClaims()}
                        className="btn-secondary inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-medium disabled:opacity-50"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        Soften flagged claims
                      </LoadingButton>
                    )}
                    {currentRecord.status === 'complete' && (
                      <>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <label
                            className={`inline-flex items-center gap-1.5 rounded-xl px-2 py-1 text-xs ${
                              !canRunAudit || softeningRunning
                                ? 'ui-text-muted cursor-not-allowed opacity-60'
                                : 'ui-text-secondary cursor-pointer'
                            }`}
                            title="Search live web sources to verify numbers, statistics, and citations"
                          >
                            <input
                              type="checkbox"
                              aria-label="Verify with web search"
                              checked={useWebResearchAudit}
                              disabled={!canRunAudit || softeningRunning}
                              onChange={(e) => setUseWebResearchAudit(e.target.checked)}
                              className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                            />
                            <Globe className="h-3.5 w-3.5 ui-text-accent shrink-0" aria-hidden="true" />
                            <span className="whitespace-nowrap">Verify with web search</span>
                          </label>
                          <span className="ui-text-muted text-[11px]">
                            {formatClaimsWebSearchNotice(researchProviderLabel)}
                          </span>
                        </div>
                        <LoadingButton
                          type="button"
                          loading={auditRunning}
                          disabled={!canRunAudit || softeningRunning}
                          onClick={() => void handleRunClaimsAudit()}
                          className="btn-secondary inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-medium disabled:opacity-50"
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                          {audit ? 'Re-run claims audit' : 'Run claims audit'}
                        </LoadingButton>
                      </>
                    )}
                  </div>
                </div>

                {auditOpen && (
                  <div className="space-y-3 p-4">
                    {audit?.stale && (
                      <div className="notice-warn rounded-xl px-3 py-2 text-xs leading-relaxed">
                        Outdated audit: {audit.stale_reason || 'deliverable was edited after this audit ran.'} Re-run claims audit to refresh.
                      </div>
                    )}
                    {autoChecks && (() => {
                      const trace = summarizeRequirementTrace(autoChecks.parts);
                      const lengthIsOk = autoChecks.length.status === 'ok';
                      const lengthIsUnparsed = autoChecks.length.status === 'unparsed';
                      const idsClean = autoChecks.ids.remaining === 0;

                      return (
                        <div
                          aria-label="Automatic checks"
                          className="glass-inset space-y-2 rounded-xl p-3 text-xs leading-relaxed"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="ui-text font-semibold">Automatic checks</span>
                            <span className="ui-text-muted text-[11px]">{AUTO_CHECKS_NOTE}</span>
                          </div>
                          <ul className="space-y-1.5">
                            {autoChecks.waived_lenses &&
                              autoChecks.waived_lenses.length > 0 &&
                              autoChecks.waived_lenses.map((lens) => (
                                <li key={lens} className="flex flex-wrap items-center gap-2">
                                  <span className="ui-text-secondary font-medium">
                                    {formatFocusedPassLensLabel(lens)} check:
                                  </span>
                                  <span className="ui-text">not completed</span>
                                  <span className="notice-warn rounded-md px-1.5 py-0.5 text-[11px] font-medium">
                                    waived
                                  </span>
                                </li>
                              ))}
                            <li className="flex flex-wrap items-center gap-2">
                              <span className="ui-text-secondary font-medium">Length:</span>
                              <span className="ui-text">
                                {formatLengthCheckLine(autoChecks.length)}
                              </span>
                              {!lengthIsUnparsed && (
                                <span
                                  className={`${lengthIsOk ? 'notice-ok' : 'notice-warn'} rounded-md px-1.5 py-0.5 text-[11px] font-medium`}
                                >
                                  {lengthIsOk ? 'OK' : autoChecks.length.status}
                                </span>
                              )}
                            </li>
                            {autoChecks.spoken && (
                              <li className="flex flex-wrap items-center gap-2">
                                <span className="ui-text-secondary font-medium">
                                  Estimated spoken length:
                                </span>
                                <span className="ui-text">
                                  {formatSpokenLengthLine(autoChecks.spoken)}
                                </span>
                              </li>
                            )}
                            {autoChecks.expanded_sections && autoChecks.expanded_sections.length > 0 && (
                              <li className="flex flex-wrap items-center gap-2">
                                <span className="ui-text-secondary font-medium">
                                  Expanded sections:
                                </span>
                                <span className="ui-text">
                                  {formatExpandedSectionsLine(autoChecks.expanded_sections)}
                                </span>
                              </li>
                            )}
                            {autoChecks.sections && autoChecks.sections.length > 0 && (
                              <li className="space-y-1">
                                <span className="ui-text-secondary font-medium">Sections:</span>
                                <ul className="space-y-0.5 pl-4 text-[11px]">
                                  {autoChecks.sections.map((section) => (
                                    <li
                                      key={section.label}
                                      className="flex flex-wrap items-center gap-2"
                                    >
                                      <span className="ui-text">
                                        {section.label}: {section.actual.toLocaleString('en-US')} vs ~
                                        {section.budget.toLocaleString('en-US')} words
                                        {section.derived === 'equal_split'
                                          ? ' (derived: equal split)'
                                          : section.derived === 'time_range'
                                            ? ' (derived)'
                                            : ''}
                                      </span>
                                      <span
                                        className={`${section.status === 'ok' ? 'notice-ok' : 'notice-warn'} rounded-md px-1.5 py-0.5 text-[11px] font-medium`}
                                      >
                                        {section.status}
                                      </span>
                                    </li>
                                  ))}
                                </ul>
                              </li>
                            )}
                            {autoChecks.hedging && (
                              <li className="flex flex-wrap items-center gap-2">
                                <span className="ui-text-secondary font-medium">
                                  Hedging phrases:
                                </span>
                                <span className="ui-text">
                                  {formatHedgingCheckLine(autoChecks.hedging)}
                                </span>
                                {autoChecks.hedging.status === 'high' && (
                                  <span className="notice-warn rounded-md px-1.5 py-0.5 text-[11px] font-medium">
                                    high
                                  </span>
                                )}
                              </li>
                            )}
                            {typeof autoChecks.source_attributions === 'number' && (
                              <li className="space-y-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="ui-text-secondary font-medium">
                                    Source attributions:
                                  </span>
                                  <span className="ui-text">
                                    {formatSourceAttributionsLine(autoChecks)}
                                  </span>
                                </div>
                                {autoChecks.source_attribution_examples &&
                                  autoChecks.source_attribution_examples.length > 0 && (
                                    <ul className="ui-text-muted ml-4 list-disc space-y-0.5 text-[11px]">
                                      {autoChecks.source_attribution_examples.map((excerpt, i) => (
                                        <li key={i}>Verify: &ldquo;{excerpt}&rdquo;</li>
                                      ))}
                                    </ul>
                                  )}
                              </li>
                            )}
                            {autoChecks.search_backend && (
                              <li className="flex flex-wrap items-center gap-2">
                                <span className="ui-text-secondary font-medium">
                                  Search backend:
                                </span>
                                <span className="ui-text">
                                  {formatSearchBackendLine(autoChecks.search_backend)}
                                </span>
                                {autoChecks.search_backend.limited && (
                                  <span className="notice-warn rounded-md px-1.5 py-0.5 text-[11px] font-medium">
                                    limited
                                  </span>
                                )}
                              </li>
                            )}
                            {autoChecks.data_requirement_warnings &&
                              autoChecks.data_requirement_warnings.length > 0 &&
                              autoChecks.data_requirement_warnings.map((w) => (
                                <li
                                  key={w.part_id}
                                  className="flex flex-wrap items-center gap-2"
                                >
                                  <span className="ui-text">
                                    {formatDataRequirementWarningLine(w)}
                                  </span>
                                  <span className="notice-warn rounded-md px-1.5 py-0.5 text-[11px] font-medium">
                                    warning
                                  </span>
                                </li>
                              ))}
                            <li className="flex flex-wrap items-center gap-2">
                              <span className="ui-text-secondary font-medium">Ledger ids:</span>
                              <span className="ui-text">
                                {autoChecks.ids.removed} removed, {autoChecks.ids.remaining} remaining in text
                              </span>
                              {!idsClean && (
                                <span className="notice-warn rounded-md px-1.5 py-0.5 text-[11px] font-medium">
                                  Remaining
                                </span>
                              )}
                            </li>
                            <li className="space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="ui-text-secondary font-medium">
                                  Requirement parts:
                                </span>
                                <span className="ui-text">
                                  {trace.found} of {trace.checked} parts found in the text
                                </span>
                              </div>
                              {trace.notFound.length > 0 && (
                                <ul className="ui-text-muted list-disc space-y-0.5 pl-5 text-[11px]">
                                  {trace.notFound.map((part) => (
                                    <li key={part.part_id} className="break-words">
                                      <span className="font-mono">{part.part_id}:</span> {part.label}
                                    </li>
                                  ))}
                                </ul>
                              )}
                              {trace.styleItems.length > 0 && (
                                <ul className="ui-text-muted list-disc space-y-0.5 pl-5 text-[11px]">
                                  {trace.styleItems.map((part) => (
                                    <li key={part.part_id} className="break-words">
                                      <span className="font-mono">{part.part_id}:</span> {part.label}{' '}
                                      — not word-checked (style or format)
                                    </li>
                                  ))}
                                </ul>
                              )}
                              <p className="ui-text-muted text-[11px] italic">
                                {AUTO_CHECKS_PARAPHRASE_NOTE}
                              </p>
                            </li>
                          </ul>
                        </div>
                      );
                    })()}

                    <p className="ui-text-muted text-xs leading-relaxed">
                      {audit?.research_used
                        ? CLAIMS_AUDIT_VERIFIED_DISCLAIMER
                        : CLAIMS_AUDIT_DISCLAIMER}
                    </p>
                    {(() => {
                      const webChecksLine = audit ? formatClaimsWebChecksLine(audit) : null;
                      const coverageLine = audit ? formatClaimsCoverageLine(audit) : null;
                      return (webChecksLine || coverageLine) ? (
                        <div className="space-y-0.5">
                          {webChecksLine && (
                            <p className="ui-text-secondary text-xs font-medium">{webChecksLine}</p>
                          )}
                          {coverageLine && (
                            <p className="ui-text-secondary text-xs font-medium">{coverageLine}</p>
                          )}
                        </div>
                      ) : null;
                    })()}
                    {audit &&
                      audit.status !== 'failed' &&
                      (audit.searches_used ?? 0) > 0 &&
                      (audit.retrieved_sources?.length ?? 0) === 0 && (
                        <div role="status" className="notice-warn rounded-xl px-3 py-2 text-xs leading-relaxed">
                          No sources were saved from this audit&rsquo;s web checks (it may have run before claims-check sources were saved, or returned no results). Re-run Claims Audit to save and display them in the Sources tab and exports.
                        </div>
                      )}

                    {audit?.truncated_note && (
                      <p className="ui-text-muted text-xs italic">{audit.truncated_note}</p>
                    )}

                    {(audit?.status === 'fallback' || audit?.status === 'failed') && (
                      <div
                        role="status"
                        className="notice-warn flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                      >
                        <span className="min-w-0 break-words">
                          <strong className="font-semibold">
                            {audit.status === 'fallback'
                              ? 'Automatic scan used:'
                              : 'Claims audit could not finish:'}
                          </strong>{' '}
                          {audit.error
                            ? humanizeErrorMessage(audit.error, 'Model audit was unavailable.')
                            : 'Model audit was unavailable.'}
                        </span>
                        {currentRecord.status === 'complete' && (
                          <button
                            type="button"
                            disabled={!canRunAudit}
                            onClick={() => void handleRunClaimsAudit()}
                            className="btn-secondary shrink-0 rounded-lg px-2 py-1 font-medium disabled:opacity-50"
                          >
                            Retry
                          </button>
                        )}
                      </div>
                    )}

                    {audit?.verified_claims && audit.verified_claims.length > 0 && (
                      <div className="space-y-2">
                        <h3 className="ui-text text-xs font-semibold">
                          Verified against sources ({audit.verified_claims.length})
                        </h3>
                        <ul className="space-y-2">
                          {audit.verified_claims.map((vc) => {
                            const safeUrl = sanitizeResearchUrl(vc.source_url);
                            return (
                              <li
                                key={vc.id}
                                className="notice-ok space-y-1.5 rounded-xl p-3 text-xs leading-relaxed"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="font-mono text-[11px] font-semibold">
                                    {vc.id} · Verified against source
                                  </span>
                                  {safeUrl ? (
                                    <a
                                      href={safeUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="inline-flex items-center gap-1 font-medium underline hover:no-underline break-all"
                                    >
                                      <span>{vc.source_title}</span>
                                      <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                                    </a>
                                  ) : (
                                    <span className="font-medium break-words">{vc.source_title}</span>
                                  )}
                                </div>
                                <blockquote className="border-l-2 border-current/40 pl-2.5 font-medium break-words">
                                  &ldquo;{vc.quote}&rdquo;
                                </blockquote>
                                <p className="break-words opacity-95">{vc.explanation}</p>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}

                    {!audit ? (
                      <p className="ui-text-muted text-xs">
                        No claims audit has been run for v{currentRecord.version} yet.
                      </p>
                    ) : audit.items.length === 0 ? (
                      audit.verified_claims && audit.verified_claims.length > 0 ? (
                        allFlaggedClaimsChecked(audit) ? (
                          <p className="glass-inset ui-text-secondary rounded-xl px-3 py-3 text-xs">
                            No remaining unverified or contradicted claims flagged.
                          </p>
                        ) : null
                      ) : (
                        <p className="glass-inset ui-text-secondary rounded-xl px-3 py-3 text-xs">
                          No concerns flagged. This is not verification.
                        </p>
                      )
                    ) : (
                      <ul className="space-y-2.5">
                        {audit.items.map((item) => {
                          const safeItemUrl = item.source_url
                            ? sanitizeResearchUrl(item.source_url)
                            : null;
                          return (
                            <li
                              key={item.id}
                              className="glass-inset space-y-1.5 rounded-xl p-3 text-xs leading-relaxed"
                            >
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="ui-text font-mono text-[11px] font-semibold">
                                  {item.id}
                                </span>
                                <span className="rounded-md bg-[var(--glass-hover-bg)] px-2 py-0.5 text-[11px] font-medium ui-text">
                                  {formatClaimAuditIssueLabel(item.issue)}
                                </span>
                                {item.verification === 'contradicted' && (
                                  <span className="notice-error rounded-md px-2 py-0.5 text-[11px] font-medium">
                                    Contradicted by source
                                  </span>
                                )}
                                <span className="ui-text-muted text-[11px]">
                                  Confidence: {item.confidence}
                                </span>
                                {item.from_scan && (
                                  <span className="notice-warn rounded-md px-2 py-0.5 text-[11px] font-medium">
                                    Automatic scan
                                  </span>
                                )}
                              </div>
                              <blockquote className="border-l-2 border-[var(--glass-border-strong)] pl-2.5 font-medium ui-text break-words">
                                &ldquo;{item.quote}&rdquo;
                              </blockquote>
                              <p className="ui-text-secondary break-words">{item.explanation}</p>
                              {safeItemUrl && (
                                <p className="break-all">
                                  <a
                                    href={safeItemUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="ui-text-accent inline-flex items-center gap-1 font-medium hover:underline"
                                  >
                                    <span>Source reference</span>
                                    <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                                  </a>
                                </p>
                              )}
                              <p className="ui-text-muted break-words">
                                <span className="font-medium ui-text-secondary">Suggested fix:</span>{' '}
                                {item.suggested_fix}
                              </p>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                )}
              </TiltCard>
            );
          })()}
        </div>
      )}

      <ConfirmDialog
        open={regenPart !== null}
        title={regenPart ? `Rewrite ${partLabels[regenPart]}?` : ''}
        description={
          regenPart && currentRecord
            ? `This creates a new version (keeping v${currentRecord.version} safe) and rewrites only "${partLabels[regenPart]}".`
            : ''
        }
        confirmLabel="Rewrite section"
        onConfirm={() => {
          if (regenPart) void handleRegeneratePartConfirm(regenPart);
        }}
        onCancel={() => setRegenPart(null)}
      />

      <ConfirmDialog
        open={pendingNav !== null}
        title="Discard unsaved edits?"
        description="You have unsaved changes in this section. Switching now will discard those edits."
        confirmLabel="Discard edits"
        tone="danger"
        onConfirm={confirmPendingNav}
        onCancel={() => setPendingNav(null)}
      />

      <ConfirmDialog
        open={pendingPdfExport !== null}
        title="Unsupported characters in PDF"
        description={
          pendingPdfExport
            ? `${pendingPdfExport.warning.replace('could not display', 'cannot display').replace('and replaced them', 'and will replace them')}\n\nCancel to export as Word (.docx) or Plain text (.txt), or continue to download the PDF anyway.`
            : ''
        }
        confirmLabel="Download PDF anyway"
        cancelLabel="Cancel"
        onConfirm={() => {
          const target = pendingPdfExport;
          setPendingPdfExport(null);
          if (target) {
            void handleBinaryExport(target.scope, 'pdf', true);
          }
        }}
        onCancel={() => setPendingPdfExport(null)}
      />
    </div>
  );
}
