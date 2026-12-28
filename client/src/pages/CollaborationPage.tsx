import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  Globe,
  Pause,
  Play,
  RotateCcw,
  Square,
  X,
} from '@/components/icons';
import type {
  AgentRecord,
  CollabDepth,
  CollabRunDisplayStatus,
  CollabRunRecord,
  CollabTestScenario,
  FinalOutputRecord,
  FocusedPassLens,
  LedgerItemRecord,
  LedgerItemType,
  MessageRecord,
  ModelRecord,
  ModelSwapRecord,
  ProjectRecord,
  ProjectMemoryRecord,
  RequirementRecord,
  ResearchRoleMode,
  ResearchSourceRecord,
  RoundRecord,
} from '@/db/types';
import { listRequirementsVersions } from '@/orchestrator';
import { changeAgentModel } from '@/agents';
import {
  COLLAB_DISPLAY_STATUS,
  DEFAULT_DEPTH,
  DEFAULT_RESEARCH_MAX_PER_RUN,
  DEPTH_PRESETS,
  DEPTH_PRESET_ORDER,
  ENGINE_RUN_STATUS,
  MAX_RESEARCH_MAX_PER_RUN,
  RUN_DISPLAY_STATUS_META,
  RUN_END_REASON_LABELS,
  applyUserDecision,
  assessCapReachedStatus,
  buildRunFixture,
  clampDepthLimits,
  clampResearchConfig,
  confirmThrashContinue,
  deduplicateAndAssignSourceIds,
  deriveRunDisplayStatus,
  dismissCompletionBanner,
  evaluateRunPrerequisites,
  extendCollaborationRun,
  fetchResearchStatus,
  formatDepthSummary,
  getBelowPresetMinRoundsNote,
  getProjectMemory,
  getProjectRunSnapshot,
  getRunState,
  getSavedCollabDepth,
  groupDiscussionMessages,
  hydrateTickerFromRun,
  isAgentModelReady,
  isCollabDepth,
  isFallbackSearchProvider,
  isProjectOperationLocked,
  listDiscussionMessages,
  listFinalOutputs,
  listLedgerItems,
  resolveEffectiveRequiredLenses,
  resolvePreferredResearchProvider,
  listModelSwaps,
  listRounds,
  previewNextTurn,
  recoverInterruptedRunIfNeeded,
  recoverOrphanedFinalOutputs,
  requestPause,
  resetCollaboration,
  resumeCollaborationRun,
  setSavedCollabDepth,
  setupFailoverTestModels,
  startCollaborationRun,
  stopCollaborationRun,
  subscribeToProjectRun,
  formatProjectTokensLine,
  getProjectTokenTotals,
  totalRunTokens,
  type CollabChangedStore,
  type PreviewNextTurnResult,
  type ProjectRunSnapshot,
  type ProjectTokenTotals,
  type RunPrerequisiteReport,
} from '@/engine';
import { selectLatestSubstantiveSummaryRound } from '@/engine/focusedPass';
import {
  clearExpiredCooldowns,
  formatLocalResetTime,
  humanizeErrorMessage,
  isModelNonChat,
} from '@/providers';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Modal } from '@/components/Modal';
import { ProjectMemoryCard } from '@/components/ProjectMemoryCard';
import { LoadingButton, Spinner } from '@/components/Loading';
import { TiltCard } from '@/components/TiltCard';
import { AgentDiscussionTab } from './collaboration/AgentDiscussionTab';
import { LedgerTab } from './collaboration/LedgerTab';
import { RollingSummaryTab } from './collaboration/RollingSummaryTab';
import { SourcesTab } from './collaboration/SourcesTab';
import { ModelSwapsTab } from './collaboration/ModelSwapsTab';
import { FinalOutputTab } from './collaboration/FinalOutputTab';
import { PreviewNextTurnModal } from './collaboration/PreviewNextTurnModal';
import { ProgressTicker } from './collaboration/ProgressTicker';
import { severityBadgeClasses } from './collaboration/utils';
import { buildTextDownloadFilename } from '@/utils/plainText';
import { triggerFileDownload } from '@/utils/download';

interface CollaborationPageProps {
  project: ProjectRecord | null;
  agents: AgentRecord[];
  models: ModelRecord[];
  collabTestMode: boolean;
  onOpenRequirements: () => void;
  onOpenAgents: () => void;
  onOpenSettings: () => void;
  onRefreshWorkspace: () => Promise<void>;
}

type CollabTab = 'discussion' | 'ledger' | 'summary' | 'sources' | 'swaps' | 'final_output';

const DELETE_COLLAB_DETAILS = [
  'Discussion transcript and coordinator updates',
  'Decisions, concerns, questions, and suggestions (ledger)',
  'Round summaries, progress ticker, and run state',
  'Model swap history for this project',
  'Generated final plan versions',
];

function displayStatusMeta(status: CollabRunDisplayStatus): { text: string; tone: string } {
  const meta = RUN_DISPLAY_STATUS_META[status] ?? RUN_DISPLAY_STATUS_META[COLLAB_DISPLAY_STATUS.IDLE];
  return { text: meta.uiLabel, tone: meta.tone };
}

export function CollaborationPage(props: CollaborationPageProps) {
  if (!props.project) {
    return (
      <TiltCard maxTilt={4} className="glass-panel mx-auto max-w-3xl rounded-2xl p-8 text-center">
        <h1 className="ui-text text-xl font-semibold">Team Review</h1>
        <p className="ui-text-muted mt-2 text-sm">
          Choose a project in the sidebar to run a review with your team.
        </p>
      </TiltCard>
    );
  }

  // Key inner view by project.id so all filters, dialogs, drafts, and sub-tab state
  // reset atomically on project switch with zero stale cross-project leakage (M-04).
  return (
    <CollaborationPageInner
      key={props.project.id}
      {...props}
      project={props.project}
    />
  );
}

function CollaborationPageInner({
  project,
  agents,
  models,
  collabTestMode,
  onOpenRequirements,
  onOpenAgents,
  onOpenSettings,
  onRefreshWorkspace,
}: CollaborationPageProps & { project: ProjectRecord }) {
  const projectId = project.id;

  const [runState, setRunState] = useState<CollabRunRecord | null>(null);
  const [runSnapshot, setRunSnapshot] = useState<ProjectRunSnapshot>(() =>
    getProjectRunSnapshot(projectId)
  );
  const [heldInOtherTab, setHeldInOtherTab] = useState(false);
  const [prereq, setPrereq] = useState<RunPrerequisiteReport | null>(null);
  const [requirementsVersions, setRequirementsVersions] = useState<RequirementRecord[]>([]);
  const [selectedReqId, setSelectedReqId] = useState<string | null>(null);
  const [projectMemory, setProjectMemory] = useState<ProjectMemoryRecord | null>(null);
  const [usePriorMemory, setUsePriorMemory] = useState(true);
  const hadProjectMemoryRef = useRef(false);
  const [rounds, setRounds] = useState<RoundRecord[]>([]);
  const [ledger, setLedger] = useState<LedgerItemRecord[]>([]);
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [modelSwaps, setModelSwaps] = useState<ModelSwapRecord[]>([]);
  const [finalOutputs, setFinalOutputs] = useState<FinalOutputRecord[]>([]);
  const [projectTokenTotals, setProjectTokenTotals] = useState<ProjectTokenTotals | null>(null);
  const [settingUpTestModels, setSettingUpTestModels] = useState(false);
  const [loading, setLoading] = useState(true);

  const defaultPreset = DEPTH_PRESETS[DEFAULT_DEPTH];
  const [depth, setDepth] = useState<CollabDepth>(DEFAULT_DEPTH);
  const [minRounds, setMinRounds] = useState(defaultPreset.minRounds);
  const [minRoundsDraft, setMinRoundsDraft] = useState(String(defaultPreset.minRounds));
  const [maxRounds, setMaxRounds] = useState(defaultPreset.maxRounds);
  const [maxRoundsDraft, setMaxRoundsDraft] = useState(String(defaultPreset.maxRounds));
  const [tokenBudget, setTokenBudget] = useState(defaultPreset.tokenBudget);
  const [tokenBudgetDraft, setTokenBudgetDraft] = useState(String(defaultPreset.tokenBudget));
  const [claimsLensOverride, setClaimsLensOverride] = useState<boolean | null>(null);
  const [consistencyLensOverride, setConsistencyLensOverride] = useState<boolean | null>(null);
  const [researchEnabled, setResearchEnabled] = useState(false);
  const [researchMaxPerRun, setResearchMaxPerRun] = useState(DEFAULT_RESEARCH_MAX_PER_RUN);
  const [researchMaxPerRunDraft, setResearchMaxPerRunDraft] = useState(
    String(DEFAULT_RESEARCH_MAX_PER_RUN)
  );
  const [researchRoleMode, setResearchRoleMode] = useState<ResearchRoleMode>('tagged');
  const [resolvedResearchProvider, setResolvedResearchProvider] = useState<string | null>(null);
  const [testScenario, setTestScenario] = useState<CollabTestScenario>('early_exit');
  const [activeTab, setActiveTab] = useState<CollabTab>('discussion');
  const mainTabRefs = useRef<Partial<Record<CollabTab, HTMLButtonElement | null>>>({});
  const [feedback, setFeedback] = useState<{
    tone: 'ok' | 'error';
    text: string;
    kind?: 'pause_pending' | 'general';
  } | null>(null);

  // Action flags & dialogs (M-02)
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [confirmStopOpen, setConfirmStopOpen] = useState(false);
  const [confirmDiscardStartOpen, setConfirmDiscardStartOpen] = useState(false);
  const [confirmApproveDraftStartOpen, setConfirmApproveDraftStartOpen] = useState(false);
  const pendingDiscardForDraftStartRef = useRef(false);
  const [startingOrResuming, setStartingOrResuming] = useState(false);
  const [pausePending, setPausePending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [swappingModel, setSwappingModel] = useState(false);

  // Preview next turn modal
  const [previewData, setPreviewData] = useState<PreviewNextTurnResult | null>(null);

  // Discussion filters & raw response toggles
  const [discRoundFilter, setDiscRoundFilter] = useState<string>('all');
  const [discAgentFilter, setDiscAgentFilter] = useState<string>('all');
  const [expandedRawIds, setExpandedRawIds] = useState<Set<string>>(new Set());

  // Ledger filters & detail selection
  const [ledgerTypeFilter, setLedgerTypeFilter] = useState<string>('all');
  const [ledgerStatusFilter, setLedgerStatusFilter] = useState<string>('all');
  const [ledgerSeverityFilter, setLedgerSeverityFilter] = useState<string>('all');
  const [ledgerRoundFilter, setLedgerRoundFilter] = useState<string>('all');
  const [ledgerAuthorFilter, setLedgerAuthorFilter] = useState<string>('all');
  const [selectedLedgerId, setSelectedLedgerId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const initialLoadDoneRef = useRef(false);
  const pendingRefreshStoresRef = useRef<Set<CollabChangedStore>>(new Set());
  const refreshTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    resolvePreferredResearchProvider()
      .then(async (preferred) => {
        if (cancelled) return;
        if (preferred && preferred !== 'auto') {
          setResolvedResearchProvider(preferred);
          return;
        }
        const status = await fetchResearchStatus();
        if (cancelled) return;
        setResolvedResearchProvider(status?.defaultProvider ?? null);
      })
      .catch(() => {
        if (!cancelled) setResolvedResearchProvider(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshStores = useCallback(
    async (stores: CollabChangedStore[]) => {
      if (!mountedRef.current || stores.length === 0) return;
      const storeSet = new Set(stores);
      try {
        const tasks: Array<Promise<unknown>> = [];
        if (storeSet.has('run_state')) {
          tasks.push(
            getRunState(projectId).then((st) => {
              if (!mountedRef.current) return;
              setRunState(st);
              if (st.status === 'running' || st.status === 'paused') {
                const stDepth = isCollabDepth(st.depth) ? st.depth : DEFAULT_DEPTH;
                const limits = clampDepthLimits({
                  depth: stDepth,
                  minRounds: typeof st.min_rounds === 'number' ? st.min_rounds : 2,
                  maxRounds: st.max_rounds,
                  tokenBudget: typeof st.token_budget === 'number' ? st.token_budget : 0,
                });
                setDepth(limits.depth);
                setMinRounds(limits.minRounds);
                setMinRoundsDraft(String(limits.minRounds));
                setMaxRounds(limits.maxRounds);
                setMaxRoundsDraft(String(limits.maxRounds));
                setTokenBudget(limits.tokenBudget);
                setTokenBudgetDraft(String(limits.tokenBudget));
                if (Array.isArray(st.required_lenses)) {
                  setClaimsLensOverride(st.required_lenses.includes('claims'));
                  setConsistencyLensOverride(st.required_lenses.includes('consistency'));
                }
                const rCfg = clampResearchConfig({
                  enabled: st.research_enabled,
                  maxPerRun: st.research_max_per_run,
                  maxPerRound: st.research_max_per_round,
                  roleMode: st.research_role_mode,
                });
                setResearchEnabled(rCfg.enabled);
                setResearchMaxPerRun(rCfg.maxPerRun);
                setResearchMaxPerRunDraft(String(rCfg.maxPerRun));
                setResearchRoleMode(rCfg.roleMode);
              }
              hydrateTickerFromRun(projectId, st.ticker_events, {
                isActive:
                  st.status === 'running' ||
                  isProjectOperationLocked(`final-output:${projectId}`),
              });
              if (st.status !== 'running') {
                setPausePending(false);
              }
            })
          );
        }
        if (storeSet.has('rounds')) {
          tasks.push(
            listRounds(projectId).then((rds) => {
              if (mountedRef.current) setRounds(rds);
            })
          );
        }
        if (storeSet.has('ledger')) {
          tasks.push(
            listLedgerItems(projectId).then((led) => {
              if (mountedRef.current) setLedger(led);
            })
          );
        }
        if (storeSet.has('messages')) {
          tasks.push(
            listDiscussionMessages(projectId).then((msgs) => {
              if (mountedRef.current) setMessages(msgs);
            })
          );
        }
        if (storeSet.has('swaps')) {
          tasks.push(
            listModelSwaps(projectId).then((swaps) => {
              if (mountedRef.current) setModelSwaps(swaps);
            })
          );
        }
        if (storeSet.has('final_outputs')) {
          tasks.push(
            listFinalOutputs(projectId).then((outputs) => {
              if (mountedRef.current) setFinalOutputs(outputs);
            })
          );
        }
        if (storeSet.has('workspace')) {
          tasks.push(
            listRequirementsVersions(projectId).then((vers) => {
              if (!mountedRef.current) return;
              setRequirementsVersions(vers);
              setSelectedReqId((prev) => {
                if (prev && vers.some((v) => v.id === prev)) return prev;
                return vers.find((v) => v.status === 'approved')?.id ?? vers[0]?.id ?? null;
              });
            })
          );
          tasks.push(
            getProjectMemory(projectId).then((mem) => {
              if (!mountedRef.current) return;
              const hasMem = Boolean(mem?.brief.trim());
              if (!hadProjectMemoryRef.current && hasMem) {
                setUsePriorMemory(true);
              }
              hadProjectMemoryRef.current = hasMem;
              setProjectMemory(mem);
            })
          );
          tasks.push(onRefreshWorkspace());
        }
        await Promise.all(tasks);
      } catch (err) {
        if (!mountedRef.current) return;
        setFeedback({
          tone: 'error',
          kind: 'general',
          text: humanizeErrorMessage(err, 'Could not refresh review data.'),
        });
      }
    },
    [projectId, onRefreshWorkspace]
  );

  const scheduleStoreRefresh = useCallback(
    (stores: CollabChangedStore[]) => {
      if (stores.length === 0) return;
      for (const s of stores) pendingRefreshStoresRef.current.add(s);
      if (refreshTimerRef.current !== null) return;
      refreshTimerRef.current = window.setTimeout(() => {
        refreshTimerRef.current = null;
        const batch = Array.from(pendingRefreshStoresRef.current);
        pendingRefreshStoresRef.current.clear();
        void refreshStores(batch);
      }, 60);
    },
    [refreshStores]
  );

  const loadFullData = useCallback(async () => {
    try {
      const [recovery] = await Promise.all([
        recoverInterruptedRunIfNeeded(projectId),
        recoverOrphanedFinalOutputs(projectId),
      ]);
      if (!mountedRef.current) return;
      setHeldInOtherTab(recovery.heldElsewhere);

      const [state, savedDepth, reqVersions, mem, rds, led, msgs, swaps, outputs] = await Promise.all([
        getRunState(projectId),
        getSavedCollabDepth(),
        listRequirementsVersions(projectId),
        getProjectMemory(projectId),
        listRounds(projectId),
        listLedgerItems(projectId),
        listDiscussionMessages(projectId),
        listModelSwaps(projectId),
        listFinalOutputs(projectId),
      ]);
      const defaultReqId =
        reqVersions.find((v) => v.status === 'approved')?.id ?? reqVersions[0]?.id ?? null;
      const p = await evaluateRunPrerequisites(
        projectId,
        collabTestMode,
        defaultReqId ?? undefined
      );
      if (!mountedRef.current) return;

      hydrateTickerFromRun(projectId, state.ticker_events, {
        isActive:
          recovery.heldElsewhere ||
          state.status === 'running' ||
          isProjectOperationLocked(`final-output:${projectId}`),
      });
      setRunState(state);
      setRunSnapshot(getProjectRunSnapshot(projectId));
      setRequirementsVersions(reqVersions);
      setSelectedReqId(defaultReqId);
      setProjectMemory(mem);
      hadProjectMemoryRef.current = Boolean(mem?.brief.trim());
      setUsePriorMemory(true);
      setPrereq(p);
      setRounds(rds);
      setLedger(led);
      setMessages(msgs);
      setModelSwaps(swaps);
      setFinalOutputs(outputs);
      if (state.status === 'idle') {
        const preset = DEPTH_PRESETS[savedDepth];
        setDepth(savedDepth);
        setMinRounds(preset.minRounds);
        setMinRoundsDraft(String(preset.minRounds));
        setMaxRounds(preset.maxRounds);
        setMaxRoundsDraft(String(preset.maxRounds));
        setTokenBudget(preset.tokenBudget);
        setTokenBudgetDraft(String(preset.tokenBudget));
        setResearchEnabled(false);
        setResearchMaxPerRun(DEFAULT_RESEARCH_MAX_PER_RUN);
        setResearchMaxPerRunDraft(String(DEFAULT_RESEARCH_MAX_PER_RUN));
        setResearchRoleMode('tagged');
        setClaimsLensOverride(null);
        setConsistencyLensOverride(null);
      } else {
        const stDepth = isCollabDepth(state.depth) ? state.depth : savedDepth;
        const limits = clampDepthLimits({
          depth: stDepth,
          minRounds: typeof state.min_rounds === 'number' ? state.min_rounds : 2,
          maxRounds: state.max_rounds,
          tokenBudget: typeof state.token_budget === 'number' ? state.token_budget : 0,
        });
        setDepth(limits.depth);
        setMinRounds(limits.minRounds);
        setMinRoundsDraft(String(limits.minRounds));
        setMaxRounds(limits.maxRounds);
        setMaxRoundsDraft(String(limits.maxRounds));
        setTokenBudget(limits.tokenBudget);
        setTokenBudgetDraft(String(limits.tokenBudget));
        if (Array.isArray(state.required_lenses)) {
          setClaimsLensOverride(state.required_lenses.includes('claims'));
          setConsistencyLensOverride(state.required_lenses.includes('consistency'));
        }
        const rCfg = clampResearchConfig({
          enabled: state.research_enabled,
          maxPerRun: state.research_max_per_run,
          maxPerRound: state.research_max_per_round,
          roleMode: state.research_role_mode,
        });
        setResearchEnabled(rCfg.enabled);
        setResearchMaxPerRun(rCfg.maxPerRun);
        setResearchMaxPerRunDraft(String(rCfg.maxPerRun));
        setResearchRoleMode(rCfg.roleMode);
      }
      if (state.status !== 'running') {
        setPausePending(false);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setFeedback({
        tone: 'error',
        kind: 'general',
        text: humanizeErrorMessage(err, 'Could not load this project review. Please try again.'),
      });
    }
  }, [projectId, collabTestMode]);

  // Initial load & recovery on mount
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setRunState(null);
    setPrereq(null);
    setRequirementsVersions([]);
    setSelectedReqId(null);
    setProjectMemory(null);
    hadProjectMemoryRef.current = false;
    setUsePriorMemory(true);
    setConfirmApproveDraftStartOpen(false);
    setRounds([]);
    setLedger([]);
    setMessages([]);
    setModelSwaps([]);
    setFinalOutputs([]);
    setClaimsLensOverride(null);
    setConsistencyLensOverride(null);
    setResearchEnabled(false);
    setResearchMaxPerRun(DEFAULT_RESEARCH_MAX_PER_RUN);
    setResearchMaxPerRunDraft(String(DEFAULT_RESEARCH_MAX_PER_RUN));
    setResearchRoleMode('tagged');
    initialLoadDoneRef.current = false;

    void loadFullData().finally(() => {
      if (!cancelled) {
        initialLoadDoneRef.current = true;
        setLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [loadFullData]);

  // Subscribe to module-level run store for THIS project only (C-01, M-11)
  useEffect(() => {
    setRunSnapshot(getProjectRunSnapshot(projectId));
    return subscribeToProjectRun(projectId, (nextSnapshot, changedStores) => {
      if (!mountedRef.current || nextSnapshot.projectId !== projectId) return;
      setRunSnapshot(nextSnapshot);
      if (changedStores.length > 0) {
        scheduleStoreRefresh(changedStores);
      }
    });
  }, [projectId, scheduleStoreRefresh]);

  // Re-evaluate prerequisites when agents, models, test mode, requirements versions, or selected version change AFTER initial load (M-11)
  useEffect(() => {
    if (!initialLoadDoneRef.current) return;
    let cancelled = false;
    evaluateRunPrerequisites(projectId, collabTestMode, selectedReqId ?? undefined)
      .then((p) => {
        if (!cancelled && mountedRef.current) setPrereq(p);
      })
      .catch((err) => {
        if (!cancelled && mountedRef.current) {
          setFeedback({
            tone: 'error',
            kind: 'general',
            text: humanizeErrorMessage(err, 'Could not check review readiness.'),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, agents, models, collabTestMode, selectedReqId, requirementsVersions]);

  // Clear "Pausing after the current step finishes." once run is no longer active (M-02)
  useEffect(() => {
    if (
      feedback?.kind === 'pause_pending' &&
      runState?.status !== 'running' &&
      !runSnapshot.active &&
      !runSnapshot.starting
    ) {
      setFeedback(null);
      setPausePending(false);
    }
  }, [feedback, runState?.status, runSnapshot.active, runSnapshot.starting]);

  function applyDepthPreset(nextDepth: CollabDepth) {
    const preset = DEPTH_PRESETS[nextDepth];
    setDepth(nextDepth);
    setMinRounds(preset.minRounds);
    setMinRoundsDraft(String(preset.minRounds));
    setMaxRounds(preset.maxRounds);
    setMaxRoundsDraft(String(preset.maxRounds));
    setTokenBudget(preset.tokenBudget);
    setTokenBudgetDraft(String(preset.tokenBudget));
    setClaimsLensOverride(null);
    setConsistencyLensOverride(null);
    void setSavedCollabDepth(nextDepth);
  }

  function commitMaxRoundsDraft(): number {
    const parsed = Number.parseInt(maxRoundsDraft.trim(), 10);
    const clamped = Number.isFinite(parsed) ? Math.min(10, Math.max(1, parsed)) : maxRounds;
    setMaxRounds(clamped);
    setMaxRoundsDraft(String(clamped));
    if (minRounds > clamped) {
      setMinRounds(clamped);
      setMinRoundsDraft(String(clamped));
    }
    return clamped;
  }

  function commitMinRoundsDraft(overrideMax?: number): number {
    const cap = overrideMax ?? maxRounds;
    const parsed = Number.parseInt(minRoundsDraft.trim(), 10);
    const clamped = Number.isFinite(parsed) ? Math.min(cap, Math.max(1, parsed)) : Math.min(minRounds, cap);
    setMinRounds(clamped);
    setMinRoundsDraft(String(clamped));
    return clamped;
  }

  function commitTokenBudgetDraft(): number {
    const raw = tokenBudgetDraft.trim();
    const parsed = raw === '' ? 0 : Number.parseInt(raw, 10);
    const clamped = Number.isFinite(parsed) ? Math.max(0, parsed) : tokenBudget;
    setTokenBudget(clamped);
    setTokenBudgetDraft(String(clamped));
    return clamped;
  }

  function commitResearchMaxDraft(): number {
    const parsed = Number.parseInt(researchMaxPerRunDraft.trim(), 10);
    const clamped = Number.isFinite(parsed)
      ? Math.min(MAX_RESEARCH_MAX_PER_RUN, Math.max(1, parsed))
      : researchMaxPerRun;
    setResearchMaxPerRun(clamped);
    setResearchMaxPerRunDraft(String(clamped));
    return clamped;
  }

  function computeSelectedLenses(): {
    lenses: FocusedPassLens[];
    autoAdded: FocusedPassLens[];
  } {
    const preset = DEPTH_PRESETS[depth];
    const chosenReq =
      (selectedReqId ? requirementsVersions.find((v) => v.id === selectedReqId) : undefined) ??
      prereq?.approvedReq ??
      null;
    const briefContent = chosenReq?.content;
    const briefText = briefContent
      ? [
          briefContent.project_overview?.project_name,
          briefContent.project_overview?.objective,
          briefContent.project_overview?.problem,
          briefContent.project_overview?.intended_outcome,
          briefContent.final_output?.deliverable,
          ...(briefContent.functional_requirements ?? []),
          ...(briefContent.constraints ?? []),
        ]
          .filter(Boolean)
          .join('\n')
      : '';
    const auto = resolveEffectiveRequiredLenses({
      depth,
      baseLenses: preset.requiredLenses,
      briefText,
      autoDetectClaims: true,
      autoDetectConsistency: false,
    });
    const lensSet = new Set<FocusedPassLens>(auto.lenses);
    const autoAdded = [...auto.autoAdded];
    if (depth === 'quick') {
      return { lenses: [], autoAdded: [] };
    }
    if (claimsLensOverride === true) {
      lensSet.add('claims');
    } else if (claimsLensOverride === false) {
      lensSet.delete('claims');
    }
    if (consistencyLensOverride === true) {
      lensSet.add('consistency');
    } else if (consistencyLensOverride === false) {
      lensSet.delete('consistency');
    }
    return {
      lenses: Array.from(lensSet),
      autoAdded: autoAdded.filter((l) =>
        l === 'claims' ? claimsLensOverride === null : consistencyLensOverride === null
      ),
    };
  }

  async function handleStart(discardExisting = false, approveDraftOnStart = false) {
    if (startingOrResuming) return;
    const chosenReq =
      (selectedReqId ? requirementsVersions.find((v) => v.id === selectedReqId) : undefined) ??
      prereq?.approvedReq ??
      null;
    if (chosenReq?.status === 'draft' && !approveDraftOnStart) {
      pendingDiscardForDraftStartRef.current = discardExisting;
      setConfirmApproveDraftStartOpen(true);
      return;
    }
    const effectiveMaxRounds = commitMaxRoundsDraft();
    const effectiveMinRounds = commitMinRoundsDraft(effectiveMaxRounds);
    const effectiveTokenBudget = commitTokenBudgetDraft();
    const effectiveResearchMax = commitResearchMaxDraft();
    setFeedback(null);
    setStartingOrResuming(true);
    try {
      await setSavedCollabDepth(depth);
      const selectedLenses = computeSelectedLenses();
      await startCollaborationRun(projectId, {
        depth,
        minRounds: effectiveMinRounds,
        maxRounds: effectiveMaxRounds,
        tokenBudget: effectiveTokenBudget,
        requiredLenses: selectedLenses.lenses,
        testScenario,
        discardExisting,
        requirementsId: selectedReqId ?? undefined,
        approveDraftOnStart,
        usePriorMemory: Boolean(projectMemory?.brief.trim()) && usePriorMemory,
        researchEnabled,
        researchMaxPerRun: effectiveResearchMax,
        researchMaxPerRound: Math.min(3, effectiveResearchMax),
        researchRoleMode,
      });
      if (!mountedRef.current) return;
      await refreshStores([
        'run_state',
        'rounds',
        'ledger',
        'messages',
        'swaps',
        'final_outputs',
        'workspace',
      ]);
      const updatedPrereq = await evaluateRunPrerequisites(
        projectId,
        collabTestMode,
        selectedReqId ?? undefined
      );
      if (mountedRef.current) setPrereq(updatedPrereq);
    } catch (err) {
      if (!mountedRef.current) return;
      setFeedback({
        tone: 'error',
        kind: 'general',
        text: humanizeErrorMessage(err, 'Could not start the team review. Please try again.'),
      });
      await refreshStores(['run_state', 'workspace']);
    } finally {
      if (mountedRef.current) setStartingOrResuming(false);
    }
  }

  async function handleDiscardAndStartConfirm() {
    setConfirmDiscardStartOpen(false);
    await handleStart(true);
  }

  async function handleApproveDraftAndStartConfirm() {
    const discard = pendingDiscardForDraftStartRef.current;
    setConfirmApproveDraftStartOpen(false);
    await handleStart(discard, true);
  }

  async function handleResume() {
    if (startingOrResuming) return;
    setFeedback(null);
    setHeldInOtherTab(false);
    setStartingOrResuming(true);
    try {
      await resumeCollaborationRun(projectId);
      if (!mountedRef.current) return;
      await refreshStores(['run_state', 'rounds', 'ledger', 'messages', 'swaps', 'workspace']);
    } catch (err) {
      if (!mountedRef.current) return;
      setFeedback({
        tone: 'error',
        kind: 'general',
        text: humanizeErrorMessage(err, 'Could not resume the team review. Please try again.'),
      });
      await refreshStores(['run_state', 'workspace']);
    } finally {
      if (mountedRef.current) setStartingOrResuming(false);
    }
  }

  async function handleExtendRun(extraRounds: number) {
    if (startingOrResuming || isLoopActiveHere || heldInOtherTab) return;
    setFeedback(null);
    setHeldInOtherTab(false);
    setStartingOrResuming(true);
    try {
      await extendCollaborationRun(projectId, extraRounds);
      if (!mountedRef.current) return;
      await refreshStores(['run_state', 'rounds', 'ledger', 'messages', 'swaps', 'workspace']);
    } catch (err) {
      if (!mountedRef.current) return;
      setFeedback({
        tone: 'error',
        kind: 'general',
        text: humanizeErrorMessage(err, 'Could not extend the team review. Please try again.'),
      });
      await refreshStores(['run_state', 'workspace']);
    } finally {
      if (mountedRef.current) setStartingOrResuming(false);
    }
  }

  async function handlePause() {
    if (pausePending || runState?.pause_requested) return;
    setPausePending(true);
    try {
      await requestPause(projectId);
      if (!mountedRef.current) return;
      setFeedback({
        tone: 'ok',
        kind: 'pause_pending',
        text: 'Pausing after the current step finishes.',
      });
      await refreshStores(['run_state']);
    } catch (err) {
      if (!mountedRef.current) return;
      setPausePending(false);
      setFeedback({
        tone: 'error',
        kind: 'general',
        text: humanizeErrorMessage(err, 'Could not pause the review. Please try again.'),
      });
    }
  }

  async function handleStopConfirm() {
    if (stopping) return;
    setStopping(true);
    try {
      await stopCollaborationRun(projectId);
      if (!mountedRef.current) return;
      setConfirmStopOpen(false);
      await refreshStores(['run_state', 'rounds', 'ledger', 'messages', 'workspace']);
      setFeedback({
        tone: 'ok',
        kind: 'general',
        text: 'Review stopped. Any open items were saved under unresolved trade-offs.',
      });
    } catch (err) {
      if (!mountedRef.current) return;
      setConfirmStopOpen(false);
      setFeedback({
        tone: 'error',
        kind: 'general',
        text: humanizeErrorMessage(err, 'Could not stop the review. Please try again.'),
      });
      await refreshStores(['run_state', 'workspace']);
    } finally {
      if (mountedRef.current) setStopping(false);
    }
  }

  async function handleResetConfirm(clearMemory = false) {
    if (resetting) return;
    setResetting(true);
    try {
      await resetCollaboration(projectId, { clearMemory });
      if (!mountedRef.current) return;
      dismissCompletionBanner(projectId);
      setConfirmResetOpen(false);
      setPreviewData(null);
      setPausePending(false);
      pendingDiscardForDraftStartRef.current = false;
      setSelectedLedgerId(null);
      setDiscRoundFilter('all');
      setDiscAgentFilter('all');
      setLedgerTypeFilter('all');
      setLedgerStatusFilter('all');
      setLedgerSeverityFilter('all');
      setLedgerRoundFilter('all');
      setLedgerAuthorFilter('all');
      setExpandedRawIds(new Set());
      await loadFullData();
      await onRefreshWorkspace();
      if (!mountedRef.current) return;
      setFeedback({
        tone: 'ok',
        kind: 'general',
        text: clearMemory
          ? 'Cleared this project’s review history, decisions, swaps, final plans, and project memory.'
          : 'Cleared this project’s review history, decisions, swaps, and final plans. Project memory was kept.',
      });
    } catch (err) {
      if (!mountedRef.current) return;
      setConfirmResetOpen(false);
      setFeedback({
        tone: 'error',
        kind: 'general',
        text: humanizeErrorMessage(err, 'Could not reset this review. Please try again.'),
      });
    } finally {
      if (mountedRef.current) setResetting(false);
    }
  }

  async function handlePreview() {
    if (previewing) return;
    setPreviewing(true);
    try {
      const effectiveResearchMax = commitResearchMaxDraft();
      const res = await previewNextTurn(projectId, {
        requirementsId: selectedReqId,
        usePriorMemory: Boolean(projectMemory?.brief.trim()) && usePriorMemory,
        researchEnabled,
        researchRoleMode,
        researchMaxPerRun: effectiveResearchMax,
      });
      if (mountedRef.current) setPreviewData(res);
    } catch (err) {
      if (!mountedRef.current) return;
      setFeedback({
        tone: 'error',
        kind: 'general',
        text: humanizeErrorMessage(err, 'Could not preview the next step.'),
      });
    } finally {
      if (mountedRef.current) setPreviewing(false);
    }
  }

  async function handleSwapPausedAgentModel(agentId: string, modelId: string) {
    if (swappingModel) return;
    setSwappingModel(true);
    try {
      await changeAgentModel(agentId, modelId || null, 'manual', {
        detail: 'Manual swap while run paused',
        round: runState?.current_round ?? null,
        step: 'manual',
      });
      await onRefreshWorkspace();
      await refreshStores(['run_state', 'swaps']);
      if (!mountedRef.current) return;
      setFeedback({
        tone: 'ok',
        kind: 'general',
        text: 'Model updated for this member. Select Resume to try the step again.',
      });
    } catch (err) {
      if (!mountedRef.current) return;
      setFeedback({
        tone: 'error',
        kind: 'general',
        text: humanizeErrorMessage(err, 'Could not switch the model for this member.'),
      });
    } finally {
      if (mountedRef.current) setSwappingModel(false);
    }
  }

  async function handleThrashContinue() {
    if (startingOrResuming) return;
    setFeedback(null);
    setStartingOrResuming(true);
    try {
      await confirmThrashContinue(projectId);
      if (!mountedRef.current) return;
      await refreshStores(['run_state', 'rounds', 'ledger', 'messages', 'swaps', 'workspace']);
    } catch (err) {
      if (!mountedRef.current) return;
      setFeedback({
        tone: 'error',
        kind: 'general',
        text: humanizeErrorMessage(err, 'Could not continue the review. Please try again.'),
      });
      await refreshStores(['run_state', 'workspace']);
    } finally {
      if (mountedRef.current) setStartingOrResuming(false);
    }
  }

  async function handleSetupFailoverTestModels() {
    if (settingUpTestModels) return;
    setSettingUpTestModels(true);
    setFeedback(null);
    try {
      const res = await setupFailoverTestModels(projectId);
      await onRefreshWorkspace();
      const p = await evaluateRunPrerequisites(
        projectId,
        collabTestMode,
        selectedReqId ?? undefined
      );
      if (!mountedRef.current) return;
      setPrereq(p);
      setFeedback({
        tone: 'ok',
        kind: 'general',
        text: `Added ${res.models.length} practice models and set backup order on ${res.wiredSlots} member(s). No API calls are used.`,
      });
    } catch (err) {
      if (!mountedRef.current) return;
      setFeedback({
        tone: 'error',
        kind: 'general',
        text: humanizeErrorMessage(err, 'Could not set up practice models.'),
      });
    } finally {
      if (mountedRef.current) setSettingUpTestModels(false);
    }
  }

  const toggleRaw = (id: string) => {
    setExpandedRawIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const discussionAuthors = useMemo(() => {
    const names = new Set<string>();
    for (const m of messages) {
      if (m.author_name) names.add(m.author_name);
    }
    return Array.from(names).sort();
  }, [messages]);

  const roundNumbers = useMemo(() => {
    const nums = new Set<number>();
    for (const r of rounds) nums.add(r.number);
    for (const m of messages) {
      if (m.round !== null) nums.add(m.round);
    }
    return Array.from(nums).sort((a, b) => a - b);
  }, [rounds, messages]);

  const filteredMessages = useMemo(() => {
    return messages.filter((m) => {
      if (discRoundFilter !== 'all') {
        if (discRoundFilter === 'events' && m.round !== null && m.event_kind !== 'exit') {
          return false;
        }
        if (discRoundFilter !== 'events' && String(m.round) !== discRoundFilter) return false;
      }
      if (discAgentFilter !== 'all' && m.author_name !== discAgentFilter) return false;
      return true;
    });
  }, [messages, discRoundFilter, discAgentFilter]);

  // Deterministic tie-break order + trailing "Run ended" group for exit events (M-09)
  const groupedMessages = useMemo(
    () => groupDiscussionMessages(filteredMessages),
    [filteredMessages]
  );

  const roundOutputLookup = useMemo(() => {
    const map = new Map<string, RoundRecord['agent_outputs'][number]>();
    for (const r of rounds) {
      for (const out of r.agent_outputs) {
        map.set(`${r.number}:${out.agent_id}`, out);
      }
      for (const out of r.cross_review_outputs ?? []) {
        map.set(`${r.number}:${out.agent_id}:cross_review`, out);
      }
    }
    return map;
  }, [rounds]);

  const ledgerAuthors = useMemo(() => {
    return Array.from(new Set(ledger.map((i) => i.author_name))).sort();
  }, [ledger]);

  const ledgerStatuses = useMemo(() => {
    return Array.from(new Set(ledger.map((i) => i.status))).sort();
  }, [ledger]);

  const filteredLedger = useMemo(() => {
    return ledger.filter((item) => {
      if (ledgerTypeFilter !== 'all' && item.type !== ledgerTypeFilter) return false;
      if (ledgerStatusFilter !== 'all' && item.status !== ledgerStatusFilter) return false;
      if (ledgerSeverityFilter !== 'all' && (item.severity ?? 'none') !== ledgerSeverityFilter) {
        return false;
      }
      if (ledgerRoundFilter !== 'all' && String(item.round) !== ledgerRoundFilter) return false;
      if (ledgerAuthorFilter !== 'all' && item.author_name !== ledgerAuthorFilter) return false;
      return true;
    });
  }, [
    ledger,
    ledgerTypeFilter,
    ledgerStatusFilter,
    ledgerSeverityFilter,
    ledgerRoundFilter,
    ledgerAuthorFilter,
  ]);

  const selectedLedgerItem = useMemo(
    () => ledger.find((i) => i.id === selectedLedgerId) ?? null,
    [ledger, selectedLedgerId]
  );

  const relatedLedgerItems = useMemo(() => {
    if (!selectedLedgerItem) return [];
    return ledger.filter(
      (i) =>
        i.id !== selectedLedgerItem.id &&
        (i.id === selectedLedgerItem.target_id || i.target_id === selectedLedgerItem.id)
    );
  }, [ledger, selectedLedgerItem]);

  const unresolvedGrouped = useMemo(() => {
    const open = ledger.filter(
      (i) =>
        (i.type === 'objection' || i.type === 'open_issue' || i.type === 'proposal') &&
        i.status === 'open'
    );
    const byType: Record<Exclude<LedgerItemType, 'decision'>, LedgerItemRecord[]> = {
      objection: [],
      open_issue: [],
      proposal: [],
    };
    for (const item of open) {
      if (item.type === 'objection') byType.objection.push(item);
      else if (item.type === 'open_issue') byType.open_issue.push(item);
      else if (item.type === 'proposal') byType.proposal.push(item);
    }
    const sevOrder: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
    byType.objection.sort(
      (a, b) => (sevOrder[a.severity ?? 'low'] ?? 9) - (sevOrder[b.severity ?? 'low'] ?? 9)
    );
    byType.open_issue.sort(
      (a, b) => (sevOrder[a.severity ?? 'low'] ?? 9) - (sevOrder[b.severity ?? 'low'] ?? 9)
    );
    return { total: open.length, byType };
  }, [ledger]);

  const latestSummaryRound = useMemo(
    () => selectLatestSubstantiveSummaryRound(rounds),
    [rounds]
  );

  const latestAuditedOutput = useMemo(() => {
    return [...finalOutputs]
      .sort((a, b) => b.version - a.version)
      .find((o) => Boolean(o.claims_audit));
  }, [finalOutputs]);

  const collectedSources = useMemo<ResearchSourceRecord[]>(() => {
    const baseSources =
      runState?.research_sources && runState.research_sources.length > 0
        ? runState.research_sources
        : deduplicateAndAssignSourceIds(
            [],
            rounds.flatMap((r) => r.research_sources ?? [])
          );
    const seenIds = new Set(baseSources.map((s) => s.id.toUpperCase()));
    const latestAuditSources = latestAuditedOutput?.claims_audit?.retrieved_sources ?? [];
    const extras = latestAuditSources
      .filter((s) => !seenIds.has(s.id.toUpperCase()))
      .map((s) => ({ ...s, source_origin: 'claims_audit' as const }));
    return extras.length > 0 ? [...baseSources, ...extras] : baseSources;
  }, [runState?.research_sources, rounds, latestAuditedOutput]);

  const claimsAuditSearchesUsed = latestAuditedOutput?.claims_audit?.searches_used ?? 0;
  const claimsAuditSourcesMissing =
    claimsAuditSearchesUsed > 0 &&
    (latestAuditedOutput?.claims_audit?.retrieved_sources?.length ?? 0) === 0;

  const displayStatus = deriveRunDisplayStatus(runState, runSnapshot);
  const statusMeta = displayStatusMeta(displayStatus);
  const isLoopActiveHere = runSnapshot.active || runSnapshot.starting;
  const isRunning = runState?.status === ENGINE_RUN_STATUS.RUNNING || isLoopActiveHere;
  const isPaused = runState?.status === ENGINE_RUN_STATUS.PAUSED && !isLoopActiveHere;
  const isInterrupted =
    displayStatus === COLLAB_DISPLAY_STATUS.INTERRUPTED ||
    Boolean(runState?.interrupted) ||
    runState?.paused_error?.error_type === 'interrupted';
  const isEnded = runState?.status === ENGINE_RUN_STATUS.ENDED && !isLoopActiveHere;
  const selectedReq = useMemo(
    () =>
      (selectedReqId ? requirementsVersions.find((v) => v.id === selectedReqId) : undefined) ??
      prereq?.approvedReq ??
      null,
    [requirementsVersions, selectedReqId, prereq?.approvedReq]
  );
  const lockedRunReq = useMemo(() => {
    if (!runState?.approved_requirements_id) return null;
    return requirementsVersions.find((v) => v.id === runState.approved_requirements_id) ?? null;
  }, [requirementsVersions, runState?.approved_requirements_id]);
  const effectiveRunReq =
    (isRunning || isPaused || isEnded) && lockedRunReq
      ? lockedRunReq
      : (prereq?.approvedReq ?? null);
  const capAssessment = useMemo(
    () =>
      assessCapReachedStatus({
        runState,
        ledger,
        rounds,
        approvedReq: effectiveRunReq,
      }),
    [runState, ledger, rounds, effectiveRunReq]
  );
  const totalTokens = totalRunTokens(runState);
  const isPauseDisabled = pausePending || Boolean(runState?.pause_requested) || stopping;

  useEffect(() => {
    let cancelled = false;
    void getProjectTokenTotals(projectId)
      .then((totals) => {
        if (!cancelled) setProjectTokenTotals(totals);
      })
      .catch(() => {
        // Non-fatal: keep previous totals on transient read error
      });
    return () => {
      cancelled = true;
    };
  }, [
    projectId,
    runState?.tokens_in,
    runState?.tokens_out,
    runState?.tokens_thinking,
    finalOutputs,
  ]);

  const onRefreshWorkspaceRef = useRef(onRefreshWorkspace);
  useEffect(() => {
    onRefreshWorkspaceRef.current = onRefreshWorkspace;
  }, [onRefreshWorkspace]);

  // Auto-refresh models when an active cooldown expires so Paused badges clear on time
  useEffect(() => {
    const activeCooldowns = models
      .filter((m) => m.status === 'exhausted' && m.cooldown_until !== null)
      .map((m) => m.cooldown_until as number);
    if (activeCooldowns.length === 0) return;

    let cancelled = false;
    const now = Date.now();
    const hasExpired = activeCooldowns.some((ts) => ts <= now);
    if (hasExpired) {
      void clearExpiredCooldowns(now).then((changed) => {
        if (!cancelled && changed > 0) void onRefreshWorkspaceRef.current();
      });
      return () => {
        cancelled = true;
      };
    }

    const soonest = Math.min(...activeCooldowns);
    const MAX_TIMEOUT_MS = 2_147_483_647;
    let timer: number | null = null;

    const scheduleNext = () => {
      if (cancelled) return;
      const remaining = soonest - Date.now() + 100;
      if (remaining <= 0) {
        void clearExpiredCooldowns(Date.now()).then((changed) => {
          if (!cancelled && changed > 0) void onRefreshWorkspaceRef.current();
        });
        return;
      }
      timer = window.setTimeout(scheduleNext, Math.max(250, Math.min(remaining, MAX_TIMEOUT_MS)));
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [models]);

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      {/* Header */}
      <header className="glass-divider flex flex-col gap-4 border-b pb-5 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0">
          <h1 className="ui-text text-2xl font-semibold tracking-tight">Team Review</h1>
          <p className="ui-text-muted mt-1 text-sm">
            <span>{project.name}</span>
            <span className="mx-2 opacity-60">·</span>
            <span className={`font-medium ${statusMeta.tone}`}>
              {heldInOtherTab ? 'Running in another tab' : statusMeta.text}
            </span>
            {runState && runState.current_round > 0 && (
              <>
                <span className="mx-2 opacity-60">·</span>
                <span className="tabular-nums">
                  Round {runState.current_round} of {runState.max_rounds}
                </span>
              </>
            )}
            {runState?.current_agent_name && isRunning && (
              <>
                <span className="mx-2 opacity-60">·</span>
                <span className="inline-flex items-center gap-1.5 ui-text-accent font-medium">
                  <span className="live-dot" aria-hidden="true" />
                  <span>{runState.current_agent_name}</span>
                </span>
              </>
            )}
            <span className="mx-2 opacity-60">·</span>
            <span className="tabular-nums">{totalTokens.toLocaleString('en-US')} tokens used</span>
            {runState?.research_enabled && (
              <>
                <span className="mx-2 opacity-60">·</span>
                <span className="inline-flex items-center gap-1 tabular-nums">
                  <Globe className="h-3.5 w-3.5 ui-text-accent" aria-hidden="true" />
                  <span>
                    {runState.research_searches_used ?? 0} /{' '}
                    {runState.research_max_per_run ?? DEFAULT_RESEARCH_MAX_PER_RUN} searches
                  </span>
                </span>
              </>
            )}
          </p>
          {projectTokenTotals && (
            <p className="ui-text-muted mt-0.5 text-xs tabular-nums">
              {formatProjectTokensLine(projectTokenTotals)}
            </p>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <LoadingButton
            type="button"
            loading={previewing}
            loadingLabel="Building preview..."
            idleIcon={<Eye className="h-4 w-4" aria-hidden="true" />}
            onClick={() => void handlePreview()}
            className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-sm font-medium disabled:opacity-50"
          >
            Preview next step
          </LoadingButton>

          {(isRunning ||
            isPaused ||
            isEnded ||
            rounds.length > 0 ||
            ledger.length > 0 ||
            modelSwaps.length > 0 ||
            finalOutputs.length > 0) && (
            <LoadingButton
              type="button"
              loading={resetting}
              loadingLabel="Resetting..."
              idleIcon={<RotateCcw className="h-4 w-4" aria-hidden="true" />}
              onClick={() => setConfirmResetOpen(true)}
              disabled={isRunning || heldInOtherTab}
              className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-sm font-medium disabled:opacity-50"
            >
              Start fresh
            </LoadingButton>
          )}
        </div>
      </header>

      {/* Practice mode banner */}
      {collabTestMode && (
        <div className="notice-info flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-2.5 text-xs">
          <span>
            <strong>Practice mode is on</strong> — using sample replies with no API calls or cost.
          </span>
          <button
            type="button"
            onClick={onOpenSettings}
            className="whitespace-nowrap font-semibold underline hover:no-underline"
          >
            Change in Settings
          </button>
        </div>
      )}

      {/* Dismissible completion banner (M-01) */}
      {runSnapshot.completionBanner && (
        <div
          role="status"
          aria-live="polite"
          className={`animate-notice-in flex items-start justify-between gap-3 rounded-xl px-4 py-3 text-sm ${
            runSnapshot.completionBanner.tone === 'warn' ? 'notice-warn' : 'notice-ok'
          }`}
        >
          <span className="flex min-w-0 items-start gap-2 font-medium">
            {runSnapshot.completionBanner.tone === 'warn' ? (
              <AlertTriangle className="animate-warn-nudge mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="animate-check-pop mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            )}
            <span className="min-w-0 break-words">{runSnapshot.completionBanner.text}</span>
          </span>
          <button
            type="button"
            onClick={() => dismissCompletionBanner(projectId)}
            aria-label="Dismiss completion notice"
            className="rounded-lg p-0.5 opacity-75 hover:opacity-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Feedback banner */}
      {feedback && (
        <div
          role={feedback.tone === 'error' ? 'alert' : 'status'}
          className={`animate-notice-in flex items-start justify-between gap-3 rounded-xl px-4 py-3 text-sm ${
            feedback.tone === 'error' ? 'notice-error' : 'notice-ok'
          }`}
        >
          <span>{feedback.text}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            aria-label="Dismiss message"
            className="rounded-lg p-0.5 opacity-75 hover:opacity-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Compact progress ticker (Part 2 + M-01 + M-05) */}
      <ProgressTicker
        displayStatus={displayStatus}
        snapshot={runSnapshot}
        currentRound={runState?.current_round}
        maxRounds={runState?.max_rounds}
        fallbackSummary={
          heldInOtherTab
            ? 'Active in another browser tab'
            : isInterrupted
              ? 'Interrupted before completion — ready to resume'
              : isEnded
                ? runState?.end_reason
                  ? RUN_END_REASON_LABELS[runState.end_reason] ?? runState.end_reason.replace(/_/g, ' ')
                  : 'finished'
                : isPaused
                  ? runState?.paused_error
                    ? `Paused on ${runState.paused_error.agent_name}`
                    : 'Paused'
                  : null
        }
      />

      {/* Active in another tab notice */}
      {heldInOtherTab && (
        <div role="status" className="notice-info flex items-center gap-2 rounded-xl px-4 py-3 text-xs">
          <Spinner size="sm" className="ui-text-accent" />
          <span>
            This project&apos;s review is currently running in another browser tab. Controls are locked here so both tabs stay safe.
          </span>
        </div>
      )}

      {/* Automatic swap notice banner */}
      {runState?.last_swap_notice && (
        <div
          role="status"
          className="notice-info flex flex-wrap items-center justify-between gap-2 rounded-xl px-4 py-2.5 text-xs"
        >
          <span>
            <strong>Backup model stepped in:</strong> {runState.last_swap_notice.agent_name} moved
            from <span className="font-medium">{runState.last_swap_notice.from_model_name}</span>{' '}
            to <span className="font-medium">{runState.last_swap_notice.to_model_name}</span> (
            {runState.last_swap_notice.detail
              ? humanizeErrorMessage(runState.last_swap_notice.detail)
              : runState.last_swap_notice.reason.replace(/_/g, ' ')}
            {runState.last_swap_notice.round !== null
              ? `, round ${runState.last_swap_notice.round}`
              : ''}
            ).
          </span>
          <button
            type="button"
            onClick={() => setActiveTab('swaps')}
            className="whitespace-nowrap font-semibold underline hover:no-underline"
          >
            See swap log
          </button>
        </div>
      )}

      {/* Paused / Interrupted banner — NEVER shown while loop is active locally (H-05) */}
      {isPaused && !isLoopActiveHere && !heldInOtherTab && (
        <div className="notice-warn space-y-3 rounded-2xl p-4 text-sm">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="min-w-0 flex-1">
                <p className="break-words font-semibold">
                  {isInterrupted
                    ? 'Interrupted run — ready to resume'
                    : runState?.paused_error?.error_type === 'proxy_auth_error'
                      ? 'Paused — server access token required'
                      : runState?.paused_error?.is_thrash_guard
                        ? `Paused after ${runState.swap_count ?? 6} automatic model swaps`
                        : runState?.paused_error
                          ? `Paused on ${runState.paused_error.agent_name} (${runState.paused_error.model_name})`
                          : `Paused at Round ${runState?.current_round ?? 0} of ${runState?.max_rounds ?? 10}`}
                </p>
                <p className="mt-0.5 whitespace-pre-wrap break-words text-xs opacity-90">
                  {isInterrupted
                    ? runState?.paused_error?.message ||
                      'This review was interrupted before it finished. Select Resume to pick up where it left off.'
                    : runState?.paused_error
                      ? runState.paused_error.is_thrash_guard ||
                        runState.paused_error.error_type === 'proxy_auth_error' ||
                        (runState.paused_error.skipped_candidates?.length ?? 0) > 0 ||
                        Boolean(runState.pending_thrash_swap)
                        ? runState.paused_error.message
                        : humanizeErrorMessage(
                            runState.paused_error.message,
                            'Something interrupted this turn. Try resuming or switching models below.',
                            { cooldownUntilMs: runState.paused_error.earliest_cooldown_until }
                          )
                      : 'Your progress is saved after every turn. Select Resume whenever you are ready.'}
                </p>

                {!isInterrupted && runState?.pending_thrash_swap && (
                  <p className="mt-2 break-words text-xs font-medium opacity-95">
                    Next backup ready: {runState.pending_thrash_swap.from_model_name} →{' '}
                    {runState.pending_thrash_swap.to_model_name}
                  </p>
                )}

                {!isInterrupted &&
                  runState?.paused_error?.tried_models &&
                  runState.paused_error.tried_models.length > 0 && (
                    <p className="mt-1.5 break-words text-xs opacity-85">
                      Models tried: {runState.paused_error.tried_models.join(', ')}
                    </p>
                  )}

                {!isInterrupted &&
                  runState?.paused_error?.skipped_candidates &&
                  runState.paused_error.skipped_candidates.length > 0 && (
                    <ul className="mt-2 space-y-0.5 break-words text-xs opacity-90">
                      {runState.paused_error.skipped_candidates.map((cand) => (
                        <li key={`${cand.model_id}-${cand.reason}`}>
                          <span className="font-medium">{cand.model_name}:</span> {cand.reason}
                        </li>
                      ))}
                    </ul>
                  )}

                {!isInterrupted && runState?.paused_error?.earliest_cooldown_until && (
                  <p className="mt-1.5 break-words text-xs font-medium opacity-90">
                    Paused until{' '}
                    {formatLocalResetTime(runState.paused_error.earliest_cooldown_until)}
                  </p>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {runState?.paused_error?.error_type === 'proxy_auth_error' && (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="btn-secondary inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-medium"
                >
                  <span>Open Settings</span>
                </button>
              )}
              {runState?.paused_error?.is_thrash_guard ? (
                <button
                  type="button"
                  onClick={() => void handleThrashContinue()}
                  disabled={startingOrResuming}
                  aria-busy={startingOrResuming || undefined}
                  className="btn-primary inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5" />
                  <span>Keep going</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleResume()}
                  disabled={startingOrResuming}
                  aria-busy={startingOrResuming || undefined}
                  className="btn-primary inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5" />
                  <span>Resume</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setConfirmStopOpen(true)}
                disabled={stopping}
                aria-busy={stopping || undefined}
                className="btn-secondary inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium disabled:opacity-50"
              >
                <Square className="h-3 w-3" />
                <span>Stop</span>
              </button>
            </div>
          </div>

          {runState?.paused_error && !isInterrupted && (() => {
            const pausedAgent = agents.find((a) => a.id === runState.paused_error?.agent_id);
            if (!pausedAgent) return null;
            const pausedAgentModelId = pausedAgent.model_id ?? '';
            return (
            <div className="glass-divider flex flex-col gap-2 border-t pt-3 text-xs sm:flex-row sm:flex-wrap sm:items-center">
              <label htmlFor="paused-model-swap" className="inline-flex items-center gap-1.5 font-medium">
                <span>Switch model for {runState.paused_error.agent_name}:</span>
                {swappingModel && <Spinner size="sm" className="ui-text-accent" />}
              </label>
              <select
                id="paused-model-swap"
                value={pausedAgentModelId}
                disabled={swappingModel}
                aria-busy={swappingModel || undefined}
                onChange={(e) => {
                  if (!e.target.value) return;
                  void handleSwapPausedAgentModel(runState.paused_error!.agent_id, e.target.value);
                }}
                className="glass-input w-full min-w-0 max-w-full rounded-lg px-2.5 py-1.5 text-xs disabled:opacity-50 sm:w-auto sm:py-1"
              >
                {!pausedAgentModelId && (
                  <option value="" disabled>
                    Choose a model to resume
                  </option>
                )}
                {models.map((m) => {
                  const nonChat = isModelNonChat(m);
                  const statusLabel = nonChat
                    ? 'Not a chat model'
                    : m.disabled
                      ? 'disabled'
                      : m.status === 'exhausted' && m.cooldown_until && m.cooldown_until > Date.now()
                        ? `Paused until ${formatLocalResetTime(m.cooldown_until)}`
                        : m.status === 'error' || m.last_error?.trim()
                          ? 'Check failed'
                          : 'Ready';
                  return (
                    <option key={m.id} value={m.id} disabled={Boolean(m.disabled) || nonChat}>
                      {m.display_name} ({statusLabel})
                    </option>
                  );
                })}
              </select>
              {swappingModel && (
                <span role="status" aria-live="polite" className="ui-text-muted">
                  Updating model...
                </span>
              )}
              {!pausedAgentModelId && (
                <span className="text-[var(--warn-text)]">
                  Resume needs an assigned model.
                </span>
              )}
            </div>
            );
          })()}
        </div>
      )}

      {/* Run controls & prerequisites card */}
      <TiltCard as="section" maxTilt={3} flattenOnFocus className="glass-panel rounded-2xl p-5">
        {/* Band 1: Readiness */}
        <div className="space-y-3 border-b border-[var(--glass-border)] pb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="ui-text text-sm font-semibold">Before you start</h2>
            {prereq && !prereq.canStart && (
              <div className="flex flex-wrap items-center gap-3 text-xs">
                {!prereq.approvedReq && (
                  <button
                    type="button"
                    onClick={onOpenRequirements}
                    className="ui-text-accent font-semibold hover:underline"
                  >
                    Open Requirements
                  </button>
                )}
                {prereq.readyAgents.length < 2 && (
                  <button
                    type="button"
                    onClick={onOpenAgents}
                    className="ui-text-accent font-semibold hover:underline"
                  >
                    Set up your team
                  </button>
                )}
              </div>
            )}
          </div>

          {prereq && (
            <ul className="grid gap-2 text-xs md:grid-cols-3 md:gap-4">
              {prereq.checks.map((c) => (
                <li
                  key={c.id}
                  className="flex items-start gap-2 rounded-xl border border-[var(--glass-border)] bg-[var(--glass-inset-bg)] px-3 py-2"
                >
                  {c.ok ? (
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ok-text)]" />
                  ) : (
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--warn-text)]" />
                  )}
                  <span className="min-w-0 leading-snug">
                    <span className="ui-text block font-medium">{c.label}</span>
                    <span className="ui-text-muted mt-0.5 block text-[11px]">{c.detail}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}

          {prereq?.modelDiversityWarning && (
            <p className="notice-info rounded-xl px-3.5 py-2 text-xs leading-relaxed">
              {prereq.modelDiversityWarning}
            </p>
          )}

          {prereq && prereq.skippedAgents.length > 0 && (
            <p className="ui-text-muted text-xs">
              Sitting out:{' '}
              {prereq.skippedAgents.map((s) => `${s.agent_name} (${s.reason})`).join(' · ')}
            </p>
          )}
        </div>

        {/* Band 2: Context & Run Settings */}
        <div className="grid gap-5 py-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)] lg:gap-6">
          {/* Left column: Context & sources */}
          <div className="space-y-3">
            <h3 className="ui-text-muted text-[11px] font-medium uppercase tracking-wider">
              Context &amp; sources
            </h3>

            <label
              className={`flex items-start gap-2.5 text-xs ${
                projectMemory?.brief.trim() && !isRunning && !isPaused && !heldInOtherTab
                  ? 'ui-text-secondary cursor-pointer'
                  : 'ui-text-muted cursor-not-allowed opacity-75'
              }`}
            >
              <input
                type="checkbox"
                aria-label="Include prior run memory"
                checked={
                  isRunning || isPaused
                    ? Boolean(runState?.use_prior_memory)
                    : Boolean(projectMemory?.brief.trim()) && usePriorMemory
                }
                disabled={
                  !projectMemory?.brief.trim() || isRunning || isPaused || heldInOtherTab
                }
                onChange={(e) => setUsePriorMemory(e.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded accent-[var(--accent)]"
              />
              <span className="min-w-0">
                <span className="ui-text block font-medium">Include prior run memory</span>
                <span className="ui-text-muted mt-0.5 block text-[11px] leading-snug">
                  {isRunning || isPaused
                    ? runState?.use_prior_memory
                      ? 'Active (non-binding snapshot locked for this review)'
                      : 'Off for this review (clean-slate run)'
                    : projectMemory?.brief.trim()
                      ? 'Passes non-binding notes from earlier runs. Uncheck for a clean-slate run.'
                      : 'No rolling brief saved yet — created automatically after a completed review.'}
                </span>
              </span>
            </label>

            <div className="space-y-2.5">
              <label
                className={`flex items-start gap-2.5 text-xs ${
                  !isRunning && !isPaused && !heldInOtherTab
                    ? 'ui-text-secondary cursor-pointer'
                    : 'ui-text-muted cursor-not-allowed opacity-75'
                }`}
              >
                <input
                  type="checkbox"
                  aria-label="Enable live web research"
                  checked={
                    isRunning || isPaused
                      ? Boolean(runState?.research_enabled)
                      : researchEnabled
                  }
                  disabled={isRunning || isPaused || heldInOtherTab}
                  onChange={(e) => setResearchEnabled(e.target.checked)}
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded accent-[var(--accent)]"
                />
                <span className="min-w-0">
                  <span className="ui-text block font-medium">Web research</span>
                  <span className="ui-text-muted mt-0.5 block text-[11px] leading-snug">
                    {isRunning || isPaused
                      ? runState?.research_enabled
                        ? `On for this review (${runState.research_searches_used ?? 0} / ${runState.research_max_per_run ?? DEFAULT_RESEARCH_MAX_PER_RUN} searches used)`
                        : 'Off for this review'
                      : 'Lets permitted specialists search & inspect live web sources within a run budget.'}
                  </span>
                </span>
              </label>

              {(isRunning || isPaused ? Boolean(runState?.research_enabled) : researchEnabled) && (
                <div className="glass-inset ml-6 space-y-2.5 rounded-xl p-3">
                  <div className="grid grid-cols-[5.5rem_minmax(0,1fr)] items-end gap-3">
                    <label className="ui-text-secondary flex flex-col gap-1 text-[11px] font-medium">
                      <span>Max searches</span>
                      <input
                        type="number"
                        aria-label="Maximum web searches per run"
                        min={1}
                        max={MAX_RESEARCH_MAX_PER_RUN}
                        value={researchMaxPerRunDraft}
                        disabled={isRunning || isPaused || heldInOtherTab}
                        onChange={(e) => setResearchMaxPerRunDraft(e.target.value)}
                        onBlur={() => commitResearchMaxDraft()}
                        className="glass-input h-10 md:h-8 w-full rounded-lg px-2 text-xs tabular-nums disabled:opacity-50"
                      />
                    </label>
                    <label className="ui-text-secondary flex flex-col gap-1 text-[11px] font-medium">
                      <span>Who can search</span>
                      <select
                        aria-label="Who can perform web research"
                        value={
                          isRunning || isPaused
                            ? (runState?.research_role_mode ?? 'tagged')
                            : researchRoleMode
                        }
                        disabled={isRunning || isPaused || heldInOtherTab}
                        onChange={(e) => setResearchRoleMode(e.target.value as ResearchRoleMode)}
                        className="glass-input h-10 md:h-8 w-full rounded-lg px-2.5 text-xs disabled:opacity-50"
                      >
                        <option value="tagged">Research &amp; fact-check roles</option>
                        <option value="all">All specialists</option>
                      </select>
                    </label>
                  </div>
                  {resolvedResearchProvider && isFallbackSearchProvider(resolvedResearchProvider) && (
                    <p role="status" className="notice-warn rounded-lg px-2.5 py-2 text-[11px] leading-relaxed">
                      Only the {resolvedResearchProvider} fallback is configured: results will be thin for data-heavy topics. Add a Tavily, Brave or Serper key in Settings for better results.
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Right column: Run settings */}
          <div className="space-y-3 lg:border-l lg:border-[var(--glass-border)] lg:pl-6">
            <h3 className="ui-text-muted text-[11px] font-medium uppercase tracking-wider">
              Run settings
            </h3>

            <div
              className={`grid gap-3 ${
                requirementsVersions.length > 0 ? 'sm:grid-cols-2' : 'grid-cols-1'
              }`}
            >
              {requirementsVersions.length > 0 && (
                <div className="flex flex-col gap-1">
                  <label className="ui-text-secondary flex flex-col gap-1 text-xs font-medium">
                    <span>Requirements version</span>
                    <select
                      aria-label="Requirements version for review"
                      value={
                        (isRunning || isPaused) && lockedRunReq
                          ? lockedRunReq.id
                          : (selectedReqId ?? '')
                      }
                      disabled={isRunning || isPaused || heldInOtherTab}
                      onChange={(e) => setSelectedReqId(e.target.value || null)}
                      className="glass-input h-11 md:h-9 w-full rounded-xl px-2.5 text-sm disabled:opacity-50"
                    >
                      {requirementsVersions.map((ver) => (
                        <option key={ver.id} value={ver.id}>
                          {`v${ver.version} — ${
                            ver.status === 'approved'
                              ? 'Active'
                              : ver.status === 'superseded'
                                ? 'Earlier (superseded)'
                                : 'Draft'
                          }`}
                        </option>
                      ))}
                    </select>
                  </label>
                  {isRunning || isPaused ? (
                    <span className="ui-text-muted text-[11px] leading-snug">
                      {runState?.approved_requirements_version
                        ? `Locked to v${runState.approved_requirements_version} for this review`
                        : 'Locked for this review'}
                    </span>
                  ) : selectedReq?.status === 'superseded' ? (
                    <span className="ui-text-muted text-[11px] leading-snug">
                      Earlier version — starting reactivates it.
                    </span>
                  ) : selectedReq?.status === 'draft' ? (
                    <span className="text-[11px] leading-snug text-[var(--warn-text)]">
                      Draft — you’ll approve it before starting.
                    </span>
                  ) : (
                    <span className="ui-text-muted text-[11px] leading-snug">
                      Locked onto the run when you start.
                    </span>
                  )}
                </div>
              )}

              <div className="flex flex-col gap-1">
                <label className="ui-text-secondary flex flex-col gap-1 text-xs font-medium">
                  <span>Depth</span>
                  <select
                    aria-label="Review depth"
                    value={depth}
                    disabled={isRunning || isPaused || heldInOtherTab}
                    onChange={(e) => applyDepthPreset(e.target.value as CollabDepth)}
                    className="glass-input h-11 md:h-9 w-full rounded-xl px-2.5 text-sm disabled:opacity-50"
                  >
                    {DEPTH_PRESET_ORDER.map((id) => (
                      <option key={id} value={id}>
                        {DEPTH_PRESETS[id].label}
                      </option>
                    ))}
                  </select>
                </label>
                <span className="ui-text-muted text-[11px] leading-snug">
                  {formatDepthSummary({ depth, minRounds, maxRounds, tokenBudget })}
                </span>
                {(() => {
                  const belowMinNote = getBelowPresetMinRoundsNote(depth, minRounds);
                  return belowMinNote ? (
                    <span className="ui-text-muted text-[11px] leading-snug">{belowMinNote}</span>
                  ) : null;
                })()}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
              <label className="ui-text-secondary flex flex-col gap-1 text-xs font-medium">
                <span>Min rounds</span>
                <input
                  type="number"
                  min={1}
                  max={maxRounds}
                  value={minRoundsDraft}
                  disabled={isRunning || isPaused || heldInOtherTab}
                  onChange={(e) => setMinRoundsDraft(e.target.value)}
                  onBlur={() => commitMinRoundsDraft()}
                  className="glass-input h-11 md:h-9 w-full rounded-xl px-2.5 text-sm tabular-nums disabled:opacity-50"
                />
              </label>

              <label className="ui-text-secondary flex flex-col gap-1 text-xs font-medium">
                <span>Max rounds</span>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={maxRoundsDraft}
                  disabled={isRunning || isPaused || heldInOtherTab}
                  onChange={(e) => setMaxRoundsDraft(e.target.value)}
                  onBlur={() => commitMaxRoundsDraft()}
                  className="glass-input h-11 md:h-9 w-full rounded-xl px-2.5 text-sm tabular-nums disabled:opacity-50"
                />
              </label>

              <label className="ui-text-secondary col-span-2 flex flex-col gap-1 text-xs font-medium md:col-span-1">
                <span>Token cap</span>
                <input
                  type="number"
                  min={0}
                  step={10000}
                  value={tokenBudgetDraft}
                  disabled={isRunning || isPaused || heldInOtherTab}
                  title="0 means no token cap"
                  onChange={(e) => setTokenBudgetDraft(e.target.value)}
                  onBlur={() => commitTokenBudgetDraft()}
                  className="glass-input h-11 md:h-9 w-full rounded-xl px-2.5 text-sm tabular-nums disabled:opacity-50"
                />
              </label>
            </div>
          </div>
        </div>

        {/* Band 3: Footer options & primary action */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--glass-border)] pt-4">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            {depth !== 'quick' && (() => {
              const effectiveLenses = computeSelectedLenses();
              const claimsChecked = effectiveLenses.lenses.includes('claims');
              const consistencyChecked = effectiveLenses.lenses.includes('consistency');
              const claimsAutoAdded = effectiveLenses.autoAdded.includes('claims');
              const lensDisabled = isRunning || isPaused || heldInOtherTab;
              return (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                  <span className="ui-text-muted text-[11px] font-medium uppercase tracking-wider">
                    Extra checks
                  </span>
                  <label
                    className="ui-text-secondary inline-flex min-h-[40px] cursor-pointer items-center gap-2 text-xs md:min-h-0 md:gap-1.5"
                    title="Run a focused claims & sources pass before final drafting"
                  >
                    <input
                      type="checkbox"
                      checked={claimsChecked}
                      disabled={lensDisabled}
                      onChange={(e) => setClaimsLensOverride(e.target.checked)}
                      className="h-4 w-4 rounded border-[color:var(--glass-border-strong)] accent-[color:var(--accent)] disabled:opacity-50 md:h-3.5 md:w-3.5"
                    />
                    <span>Claims</span>
                  </label>
                  <label
                    className="ui-text-secondary inline-flex min-h-[40px] cursor-pointer items-center gap-2 text-xs md:min-h-0 md:gap-1.5"
                    title="Run a focused consistency check across accepted items and requirements"
                  >
                    <input
                      type="checkbox"
                      checked={consistencyChecked}
                      disabled={lensDisabled}
                      onChange={(e) => setConsistencyLensOverride(e.target.checked)}
                      className="h-4 w-4 rounded border-[color:var(--glass-border-strong)] accent-[color:var(--accent)] disabled:opacity-50 md:h-3.5 md:w-3.5"
                    />
                    <span>Consistency</span>
                  </label>
                  {claimsAutoAdded && (
                    <span className="ui-text-muted text-[11px]">
                      (Claims auto-enabled for research brief)
                    </span>
                  )}
                </div>
              );
            })()}

            {collabTestMode && (
              <div className="flex flex-wrap items-center gap-2">
                <label className="ui-text-secondary flex items-center gap-2 text-xs font-medium">
                  <span>Practice</span>
                  <select
                    aria-label="Practice scenario"
                    value={testScenario}
                    disabled={isRunning || isPaused || heldInOtherTab}
                    onChange={(e) => setTestScenario(e.target.value as CollabTestScenario)}
                    className="glass-input h-8 rounded-lg px-2 text-xs disabled:opacity-50"
                  >
                    <option value="early_exit">Early wrap-up (by round 3)</option>
                    <option value="open_items">Open items stay open past R2</option>
                    <option value="deadlock">Deadlock (repeats R2→R3)</option>
                    <option value="cap">Reaches max rounds</option>
                    <option value="failover">Backup model takeover</option>
                    <option value="all_exhausted">All models unavailable</option>
                    <option value="orchestrator_failover">Orchestrator backup takeover</option>
                  </select>
                </label>

                <LoadingButton
                  type="button"
                  loading={settingUpTestModels}
                  loadingLabel="Setting up..."
                  disabled={isRunning || isPaused || heldInOtherTab}
                  onClick={() => void handleSetupFailoverTestModels()}
                  className="btn-soft inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Load practice models
                </LoadingButton>
              </div>
            )}
          </div>

          <div className="flex w-full shrink-0 flex-wrap items-center gap-2 md:w-auto md:flex-nowrap">
            {isRunning && !heldInOtherTab ? (
              <>
                <button
                  type="button"
                  onClick={() => void handlePause()}
                  disabled={isPauseDisabled}
                  aria-busy={isPauseDisabled || undefined}
                  className="btn-secondary inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50 md:min-h-0 md:flex-none"
                >
                  <Pause className="h-4 w-4" />
                  <span>{isPauseDisabled ? 'Pausing...' : 'Pause'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmStopOpen(true)}
                  disabled={stopping}
                  aria-busy={stopping || undefined}
                  className="btn-danger-outline inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50 md:min-h-0 md:flex-none"
                >
                  <Square className="h-4 w-4" />
                  <span>{stopping ? 'Stopping...' : 'Stop'}</span>
                </button>
              </>
            ) : isPaused && !heldInOtherTab ? (
              <button
                type="button"
                onClick={() => setConfirmDiscardStartOpen(true)}
                disabled={!prereq?.canStart || startingOrResuming}
                aria-busy={startingOrResuming || undefined}
                title={
                  prereq && !prereq.canStart
                    ? prereq.reasons.join(' ')
                    : 'Discard paused review and start over'
                }
                className="btn-danger-outline inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50 md:min-h-0 md:w-auto"
              >
                <RotateCcw className="h-4 w-4" />
                <span>Discard &amp; restart</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleStart(false)}
                disabled={!prereq?.canStart || startingOrResuming || heldInOtherTab}
                aria-busy={startingOrResuming || undefined}
                title={
                  heldInOtherTab
                    ? 'Review is active in another tab'
                    : prereq && !prereq.canStart
                      ? prereq.reasons.join(' ')
                      : 'Start team review'
                }
                className="btn-primary inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-xl px-5 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50 md:min-h-0 md:w-auto"
              >
                <Play className="h-4 w-4" />
                <span>Start review</span>
              </button>
            )}
          </div>
        </div>
      </TiltCard>

      <ProjectMemoryCard
        projectId={projectId}
        projectName={project.name}
        memory={projectMemory}
        collabTestMode={collabTestMode}
        canRefresh={!isRunning && !heldInOtherTab}
        disabled={isRunning || heldInOtherTab}
        collapsible
        defaultExpanded={false}
        onMemoryChange={(next) => {
          const hasMem = Boolean(next?.brief.trim());
          if (!hadProjectMemoryRef.current && hasMem) {
            setUsePriorMemory(true);
          }
          hadProjectMemoryRef.current = hasMem;
          setProjectMemory(next);
        }}
      />

      {/* Run Result Panel */}
      {isEnded && runState && (
        <TiltCard as="section" maxTilt={3} flattenOnFocus className="glass-panel space-y-4 rounded-2xl p-5">
          <div className="glass-divider flex flex-wrap items-start justify-between gap-2 border-b pb-3">
            <div>
              <h2 className="ui-text text-base font-semibold">
                Review finished:{' '}
                <span>
                  {runState.end_reason
                    ? RUN_END_REASON_LABELS[runState.end_reason] ?? runState.end_reason.replace(/_/g, ' ')
                    : 'ended'}
                </span>
              </h2>
              <p className="ui-text-secondary mt-1 text-sm">{runState.end_explanation}</p>
              {runState.deadlocked_objection_ids.length > 0 && (
                <p className="mt-1 text-xs font-medium text-[var(--danger-text)]">
                  Repeated concerns: {runState.deadlocked_objection_ids.join(', ')}
                </p>
              )}
            </div>
            <span className="ui-text-muted tabular-nums text-xs">
              {unresolvedGrouped.total} open item(s)
            </span>
          </div>

          {capAssessment.severity !== 'none' && (
            <div
              role="status"
              className={`flex flex-wrap items-center justify-between gap-3 rounded-xl px-3.5 py-3 text-sm ${
                capAssessment.severity === 'needs_more_rounds' ? 'notice-warn' : 'notice-info'
              }`}
            >
              <div className="min-w-0 space-y-1">
                <p className="flex items-center gap-1.5 font-medium">
                  <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{capAssessment.headline}</span>
                </p>
                {capAssessment.details.length > 0 && (
                  <p className="text-xs opacity-90">{capAssessment.details.join(' · ')}</p>
                )}
              </div>
              {capAssessment.canExtend && (
                <button
                  type="button"
                  disabled={startingOrResuming || isLoopActiveHere || heldInOtherTab}
                  aria-busy={startingOrResuming || undefined}
                  title={
                    heldInOtherTab
                      ? 'Review is active in another tab'
                      : `Extend round cap by +${capAssessment.recommendedExtraRounds} rounds and continue`
                  }
                  onClick={() => void handleExtendRun(capAssessment.recommendedExtraRounds)}
                  className={`${
                    capAssessment.severity === 'needs_more_rounds'
                      ? 'btn-primary'
                      : 'btn-secondary'
                  } inline-flex min-h-[44px] w-full shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl px-3.5 py-2 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50 md:min-h-0 md:w-auto`}
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Continue +{capAssessment.recommendedExtraRounds} rounds</span>
                </button>
              )}
            </div>
          )}

          {unresolvedGrouped.total === 0 ? (
            <p className="ui-text-secondary text-sm">
              Everyone resolved their open concerns before wrapping up.
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              {(['objection', 'open_issue', 'proposal'] as const).map((type) => {
                const items = unresolvedGrouped.byType[type];
                const heading =
                  type === 'objection'
                    ? 'Concerns'
                    : type === 'open_issue'
                      ? 'Open questions'
                      : 'Suggestions';
                return (
                  <div key={type} className="glass-inset space-y-2 rounded-xl p-3">
                    <h3 className="ui-text text-xs font-semibold">
                      {heading} ({items.length})
                    </h3>
                    {items.length === 0 ? (
                      <p className="ui-text-muted text-xs">None open.</p>
                    ) : (
                      <ul className="space-y-2 text-xs">
                        {items.map((item) => (
                          <li key={item.id} className="space-y-0.5">
                            <div className="flex items-center gap-1.5">
                              <span className="ui-text font-mono font-semibold">{item.id}</span>
                              {item.severity && (
                                <span
                                  className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium uppercase ${severityBadgeClasses(item.severity)}`}
                                >
                                  {item.severity}
                                </span>
                              )}
                            </div>
                            <p className="ui-text-secondary">{item.text}</p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </TiltCard>
      )}

      {/* Tabs */}
      {(() => {
        const tabs: Array<{ id: CollabTab; label: string }> = [
          { id: 'discussion', label: `Discussion (${messages.length})` },
          { id: 'ledger', label: `Decisions & notes (${ledger.length})` },
          { id: 'summary', label: 'Summary' },
          { id: 'sources', label: `Sources (${collectedSources.length})` },
          { id: 'swaps', label: `Model swaps (${modelSwaps.length})` },
          { id: 'final_output', label: `Final plan (${finalOutputs.length})` },
        ];
        return (
          <div
            role="tablist"
            aria-label="Team review sections"
            className="glass-divider mobile-scroll-tabs flex max-w-full items-center gap-1 overflow-x-auto border-b"
          >
            {tabs.map((tab, idx) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  ref={(el) => {
                    mainTabRefs.current[tab.id] = el;
                  }}
                  id={`collab-tab-${tab.id}`}
                  role="tab"
                  type="button"
                  aria-selected={active}
                  aria-controls={`collab-panel-${tab.id}`}
                  tabIndex={active ? 0 : -1}
                  onClick={() => setActiveTab(tab.id)}
                  onKeyDown={(e) => {
                    let nextIdx: number | null = null;
                    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
                    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
                    else if (e.key === 'Home') nextIdx = 0;
                    else if (e.key === 'End') nextIdx = tabs.length - 1;
                    if (nextIdx !== null) {
                      e.preventDefault();
                      const nextTab = tabs[nextIdx].id;
                      setActiveTab(nextTab);
                      mainTabRefs.current[nextTab]?.focus();
                    }
                  }}
                  className={`tab-underline min-h-[44px] shrink-0 whitespace-nowrap px-3.5 py-2.5 text-sm font-medium transition-colors duration-150 active:scale-[0.98] md:min-h-0 md:px-4 ${
                    active
                      ? 'ui-text-accent'
                      : 'ui-text-muted hover:ui-text'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        );
      })()}

      <div
        key={activeTab}
        id={`collab-panel-${activeTab}`}
        role="tabpanel"
        aria-labelledby={`collab-tab-${activeTab}`}
        className="animate-view-in min-w-0"
      >
        {activeTab === 'discussion' && (
          <AgentDiscussionTab
            projectName={project.name}
            allMessages={messages}
            loading={loading}
            discRoundFilter={discRoundFilter}
            onRoundFilterChange={setDiscRoundFilter}
            discAgentFilter={discAgentFilter}
            onAgentFilterChange={setDiscAgentFilter}
            roundNumbers={roundNumbers}
            discussionAuthors={discussionAuthors}
            groupedMessages={groupedMessages}
            roundOutputLookup={roundOutputLookup}
            rounds={rounds}
            ledger={ledger}
            researchSources={collectedSources}
            expandedRawIds={expandedRawIds}
            onToggleRaw={toggleRaw}
          />
        )}

        {activeTab === 'ledger' && (
          <LedgerTab
            projectName={project.name}
            engineRulesVersion={runState?.engine_rules_version ?? null}
            runStatus={runState?.status ?? 'idle'}
            onApplyDecision={async (itemId, decision, note) => {
              const res = await applyUserDecision(project.id, itemId, decision, note);
              const updated = await listLedgerItems(project.id);
              if (mountedRef.current) setLedger(updated);
              return res;
            }}
            allLedger={ledger}
            ledgerTypeFilter={ledgerTypeFilter}
            onTypeFilterChange={setLedgerTypeFilter}
            ledgerStatusFilter={ledgerStatusFilter}
            onStatusFilterChange={setLedgerStatusFilter}
            ledgerSeverityFilter={ledgerSeverityFilter}
            onSeverityFilterChange={setLedgerSeverityFilter}
            ledgerRoundFilter={ledgerRoundFilter}
            onRoundFilterChange={setLedgerRoundFilter}
            ledgerAuthorFilter={ledgerAuthorFilter}
            onAuthorFilterChange={setLedgerAuthorFilter}
            ledgerStatuses={ledgerStatuses}
            roundNumbers={roundNumbers}
            ledgerAuthors={ledgerAuthors}
            filteredLedger={filteredLedger}
            selectedLedgerId={selectedLedgerId}
            onSelectLedgerId={setSelectedLedgerId}
            selectedLedgerItem={selectedLedgerItem}
            relatedLedgerItems={relatedLedgerItems}
            onDownloadFixture={
              runState &&
              (runState.status === 'ended' || runState.status === 'paused') &&
              effectiveRunReq
                ? () => {
                    const fixture = buildRunFixture({
                      projectName: project.name,
                      runState,
                      requirements: effectiveRunReq,
                      agents,
                      rounds,
                      messages,
                      models,
                      ledger,
                    });
                    const filename = buildTextDownloadFilename(
                      project.name,
                      'run-fixture'
                    ).replace(/\.txt$/, '.json');
                    triggerFileDownload(
                      filename,
                      JSON.stringify(fixture, null, 2),
                      'application/json;charset=utf-8'
                    );
                  }
                : undefined
            }
          />
        )}

        {activeTab === 'summary' && (
          <RollingSummaryTab
            projectName={project.name}
            latestSummaryRound={latestSummaryRound}
            rounds={rounds}
            runDisplayStatus={displayStatus}
          />
        )}

        {activeTab === 'sources' && (
          <SourcesTab
            sources={collectedSources}
            researchEnabled={Boolean(runState?.research_enabled)}
            searchesUsed={runState?.research_searches_used ?? 0}
            maxSearches={runState?.research_max_per_run ?? DEFAULT_RESEARCH_MAX_PER_RUN}
            claimsAuditSearchesUsed={claimsAuditSearchesUsed}
            claimsAuditSourcesMissing={claimsAuditSourcesMissing}
            researchDisabledReason={runState?.research_disabled_reason ?? null}
            loading={loading}
          />
        )}

        {activeTab === 'swaps' && (
          <ModelSwapsTab key={projectId} swaps={modelSwaps} loading={loading} />
        )}

        {activeTab === 'final_output' && (
          <FinalOutputTab
            key={projectId}
            projectId={projectId}
            projectName={project.name}
            runState={runState}
            ledger={ledger}
            rounds={rounds}
            modelSwaps={modelSwaps}
            outputs={finalOutputs}
            approvedReq={effectiveRunReq}
            collabTestMode={collabTestMode}
            hasOrchestratorModel={(() => {
              const orch = agents.find((a) => a.kind === 'orchestrator');
              return orch ? isAgentModelReady(orch, models, Date.now()).ready : false;
            })()}
            onRefresh={() => refreshStores(['final_outputs'])}
            onExtendRun={handleExtendRun}
            extendingRun={startingOrResuming || isLoopActiveHere || heldInOtherTab}
          />
        )}
      </div>

      <PreviewNextTurnModal previewData={previewData} onClose={() => setPreviewData(null)} />

      <ConfirmDialog
        open={confirmStopOpen}
        title="Stop this review?"
        description="Stopping ends the review right away and saves any still-open points under unresolved trade-offs."
        confirmLabel="Stop review"
        tone="danger"
        busy={stopping}
        onConfirm={() => void handleStopConfirm()}
        onCancel={() => setConfirmStopOpen(false)}
      />

      <Modal
        open={confirmResetOpen}
        onClose={() => setConfirmResetOpen(false)}
        labelledBy="reset-collab-dialog-title"
        busy={resetting}
        closeOnBackdrop={!resetting}
        backdropClassName="glass-backdrop fixed inset-0 z-50 flex items-end md:items-center justify-center overflow-y-auto overscroll-contain p-2 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-[calc(0.75rem+env(safe-area-inset-top))] md:p-4"
        panelClassName="glass-modal max-h-[calc(100dvh-1.5rem)] w-full max-w-md overflow-y-auto overscroll-contain rounded-2xl p-5 md:max-h-[calc(100dvh-2rem)] md:p-6"
      >
        <div className="flex items-start justify-between gap-4">
          <h2 id="reset-collab-dialog-title" className="ui-text text-base font-semibold">
            Start fresh?
          </h2>
          <button
            type="button"
            onClick={() => setConfirmResetOpen(false)}
            disabled={resetting}
            aria-label="Close dialog"
            className="btn-ghost -mr-2 -mt-2 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg disabled:opacity-50 md:mr-0 md:mt-0 md:h-auto md:w-auto md:p-1"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="ui-text-secondary mt-2 text-sm leading-relaxed">
          This permanently deletes the following collaboration data for &ldquo;{project.name}&rdquo;.
          Your Orchestrator chat, requirements, team, models, and uploaded files are kept.
        </p>

        <ul className="glass-inset ui-text-secondary mt-3 max-h-40 space-y-1 overflow-y-auto rounded-xl px-3 py-2 text-xs">
          {DELETE_COLLAB_DETAILS.map((item, idx) => (
            <li key={`${item}-${idx}`} className="break-words">
              {item}
            </li>
          ))}
        </ul>

        <div className="mt-5 flex flex-col gap-2">
          <LoadingButton
            type="button"
            data-modal-autofocus
            onClick={() => void handleResetConfirm(false)}
            loading={resetting}
            loadingLabel="Resetting..."
            className="btn-primary inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-xl px-4 py-2.5 text-sm font-medium disabled:opacity-50 md:min-h-0"
          >
            Keep project memory
          </LoadingButton>
          <button
            type="button"
            onClick={() => void handleResetConfirm(true)}
            disabled={resetting}
            className="btn-danger-outline min-h-[44px] w-full rounded-xl px-4 py-2 text-sm font-medium disabled:opacity-50 md:min-h-0"
          >
            Clear everything (including memory)
          </button>
          <button
            type="button"
            onClick={() => setConfirmResetOpen(false)}
            disabled={resetting}
            className="btn-secondary min-h-[44px] w-full rounded-xl px-4 py-2 text-sm font-medium disabled:opacity-50 md:min-h-0"
          >
            Cancel
          </button>
        </div>
      </Modal>

      <ConfirmDialog
        open={confirmDiscardStartOpen}
        title="Discard paused review and restart?"
        description={`This permanently deletes the following paused collaboration data for "${project.name}" before starting a new review. Your Orchestrator chat, requirements, team, models, uploaded files, and saved project memory are kept.`}
        details={DELETE_COLLAB_DETAILS}
        confirmLabel="Discard & restart"
        tone="danger"
        busy={startingOrResuming}
        onConfirm={() => void handleDiscardAndStartConfirm()}
        onCancel={() => setConfirmDiscardStartOpen(false)}
      />

      <ConfirmDialog
        open={confirmApproveDraftStartOpen}
        title={
          selectedReq
            ? `Approve Draft v${selectedReq.version} and start review?`
            : 'Approve draft and start review?'
        }
        description={
          selectedReq
            ? `Version v${selectedReq.version} is still an unapproved draft. Confirming will approve it as the active requirements brief (keeping earlier versions in history) and lock it onto this review run.`
            : 'Confirming will approve this draft and lock it onto the review run.'
        }
        confirmLabel="Approve & start"
        busy={startingOrResuming}
        onConfirm={() => void handleApproveDraftAndStartConfirm()}
        onCancel={() => {
          pendingDiscardForDraftStartRef.current = false;
          setConfirmApproveDraftStartOpen(false);
        }}
      />
    </div>
  );
}
