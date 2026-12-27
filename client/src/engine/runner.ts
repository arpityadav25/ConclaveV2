import { DEFAULT_AGENT_RULES, DEFAULT_ORCHESTRATOR_PROMPT } from '@seed/index';
import {
  SETTING_KEYS,
  collabRunSettingKey,
  db,
  getSetting,
  setSetting,
} from '@/db';
import type {
  AgentRecord,
  AgentStructuredOutput,
  CollabDepth,
  CollabRunRecord,
  CollabTestScenario,
  FocusedPassLens,
  LedgerItemRecord,
  MessageRecord,
  MinRoundsMode,
  ModelRecord,
  ModelTokenBreakdownEntry,
  RepairRetryInfo,
  RequirementRecord,
  ResearchRequestItem,
  ResearchRoleMode,
  ResearchSourceRecord,
  RoundAgentOutputRecord,
  RoundRecord,
  RunEndReason,
  TagRecord,
} from '@/db/types';
import { changeAgentModel, listModelSwaps } from '@/agents';
import { activateRequirementsVersion, getLatestApprovedRequirements } from '@/orchestrator/requirements';
import {
  getProjectMemory,
  refreshProjectMemoryFromRun,
} from './projectMemory';
import { projectMemorySettingKey } from '@/db';
import { callModel, computeCooldownMs, isModelUsable } from '@/providers';
import type { ProviderMessage } from '@/providers/types';
import { getModelKey, isVaultUnlocked } from '@/vault';
import { callAgentModel, type CallAgentModelDeps, type CallAgentModelHandoff } from './callAgentModel';
import { isAgentModelReady, type RunFailedModelEntry } from './failover';
import { resolveOutputMaxTokens } from './finalOutputLogic';
import {
  GEMINI_AGENT_TURN_MAX_TOKENS,
  GEMINI_ORCH_UPDATE_MAX_TOKENS,
  appendBreakdownEntry,
  buildTruncationPauseMessage,
  executeWithTruncationRetries,
  getEscalatedOutputMaxTokens,
  getThinkingEffortForAttempt,
} from './truncation';
import { wrapUntrustedData } from './untrusted';
import {
  buildAgentTurnContext,
  buildFocusedPassContext,
  buildOrchestratorUpdateContext,
  buildStallRulingContext,
  computeMinimumHandoffTokens,
  computeMinimumOrchestratorHandoffTokens,
  computeMinimumStallRulingHandoffTokens,
  computeRepairRawCharLimit,
  resolveContextWindow,
  type CollabContextTrimInfo,
} from './context';
import {
  COLLAB_DEPTH_SETTING_KEY,
  DEFAULT_DEPTH,
  DEFAULT_TEST_DEPTH,
  DEPTH_PRESETS,
  ENGINE_RULES_VERSION,
  clampDepthLimits,
  formatInt,
  getEngineRulesVersion,
  isCollabDepth,
  isCrossReviewEnabled,
  isStallRulingEnabled,
  resolveEffectiveRequiredLenses,
  totalRunTokens,
} from './depth';
export { ENGINE_RULES_VERSION, getEngineRulesVersion };
import {
  MAX_EXTENDED_ROUNDS_LIMIT,
  evaluateExit,
  shouldSkipCrossReviewForLowChangeRound,
  type EvaluateExitOptions,
} from './exit';
import {
  appendSummaryCorrection,
  applyLedgerOperations,
  applyStallRulings,
  autoAcceptAgreedProposals,
  checkSummaryCountConsistency,
  checkSummaryLedgerConsistency,
  enforceRequirementChangeApprovalFlags,
  ensureCoverageGapProposals,
  ensureObjectionCoverage,
  ensureProposalCoverage,
  isEscalatedActiveItem,
  isOpenProposalStatus,
  markUnresolvedItemsOnRunEnd,
} from './ledger';
import { computeRoundProgress, detectStall } from './progress';
import {
  COVERAGE_CHECK_FAILED_WARNING,
  MAX_EXTRA_REQUIRED_LENS_ROUNDS,
  MAX_REQUIRED_LENS_ATTEMPTS,
  buildEmptyFocusedProgress,
  buildEmptyFocusedSummary,
  countCompletedLensPassRounds,
  formatFocusedPassLensLabel,
  formatUncheckedLensExitSentence,
  formatWaivedLensExitSentence,
  getLastFocusedRound,
  getLensCheckFailedWarning,
  COVERAGE_REQUIREMENT_PART_OPTIONS,
  getListedCoveragePartIds,
  getMissingRequiredLenses,
  getNextFocusedPassLens,
  getNextUnsatisfiedRequiredLens,
  getRoundCoverageCheckLine,
  getValidCoverageLedgerIds,
  getWaivedRequiredLenses,
  isFocusedPassAllNoFindings,
  isFocusedPassLens,
  isLensGateExhausted,
  isValidLensPassRound,
  listCoverageParts,
  selectFocusedPassAgents,
  shouldSkipCoveragePass,
} from './focusedPass';
import {
  FAILOVER_TEST_FALLBACK1_ID,
  FAILOVER_TEST_FALLBACK2_ID,
  FAILOVER_TEST_PRIMARY_ID,
  generateTestAgentResponse,
  generateTestFocusedPassResponse,
  generateTestOrchestratorResponse,
  generateTestStallRulingResponse,
  isFailoverTestScenario,
} from './testStandIn';
import {
  isEmptyAgentTurn,
  isIdenticalCrossReviewCopy,
  parseAndValidateAgentTurn,
  parseAndValidateOrchestratorUpdate,
  parseAndValidateStallRuling,
  renderAgentTurnTranscript,
} from './validation';
import { isProjectOperationLocked } from './locks';
import {
  DEFAULT_RESEARCH_MAX_PER_ROUND,
  DEFAULT_RESEARCH_MAX_PER_RUN,
  MAX_RESEARCH_REQUESTS_PER_TURN,
  clampResearchConfig,
  classifyResearchErrorKind,
  deduplicateAndAssignSourceIds,
  executeResearchRequest,
  generateTestResearchSources,
  getRemainingResearchBudget,
  isAgentResearchAllowed,
  isCircuitBreakerResearchError,
} from './research';
import {
  appendTickerEvent,
  clearProjectRunSnapshot,
  closeOpenTickerItems,
  decideInterruptedRunRecovery,
  getProjectTicker,
  hasOpenTickerItems,
  hydrateTickerFromRun,
  markTickerItemState,
  notifyProjectStoresChanged,
  sortDiscussionMessages,
  updateProjectRunSnapshot,
  type CollabChangedStore,
} from './runStore';

import {
  ENGINE_ROUND_STATUS,
  ENGINE_RUN_STATUS,
  isValidEngineRunStatus,
} from './runStatus';

export { listModelSwaps };

export async function getSavedCollabDepth(): Promise<CollabDepth> {
  const raw = await getSetting(COLLAB_DEPTH_SETTING_KEY);
  return isCollabDepth(raw) ? raw : DEFAULT_DEPTH;
}

export async function setSavedCollabDepth(depth: CollabDepth): Promise<void> {
  await setSetting(COLLAB_DEPTH_SETTING_KEY, depth);
}

function resolveRunExitOptions(state: CollabRunRecord): EvaluateExitOptions {
  if (isCollabDepth(state.depth)) {
    const preset = DEPTH_PRESETS[state.depth];
    return {
      minRounds: typeof state.min_rounds === 'number' ? state.min_rounds : preset.minRounds,
      blockOnOpenItems: preset.blockOnOpenItems,
      requireCrossReviewSignOff: isCrossReviewEnabled(state.depth),
    };
  }
  return {
    minRounds: typeof state.min_rounds === 'number' ? state.min_rounds : 2,
    blockOnOpenItems: false,
    requireCrossReviewSignOff: false,
  };
}

function isRunFocusedPassesEnabled(state: CollabRunRecord): boolean {
  return state.focused_passes_enabled === true;
}

export function getRunRequiredLenses(state: CollabRunRecord): FocusedPassLens[] {
  if (Array.isArray(state.required_lenses)) {
    return state.required_lenses;
  }
  return state.coverage_gate_enabled === true ? ['coverage'] : [];
}

function filterRequiredLensesForRequirements(
  lenses: readonly FocusedPassLens[],
  approvedReq: RequirementRecord | null | undefined
): FocusedPassLens[] {
  if (lenses.length === 0 || !approvedReq) return [...lenses];
  if (shouldSkipCoveragePass(approvedReq.content)) {
    return lenses.filter((lens) => lens !== 'coverage');
  }
  return [...lenses];
}

function getRunMinRoundsMode(state: CollabRunRecord): MinRoundsMode {
  return state.min_rounds_mode === 'strict' ? 'strict' : 'soft';
}

function hasBlockingOpenItems(ledger: readonly LedgerItemRecord[]): boolean {
  return ledger.some((item) => {
    if (isEscalatedActiveItem(item)) return false;
    if (item.type === 'objection' && item.status === 'open') return true;
    if (item.type === 'open_issue' && item.status === 'open') return true;
    if (item.type === 'proposal' && isOpenProposalStatus(item.status) && !item.requires_user_approval) {
      return true;
    }
    return false;
  });
}

function buildNextFocusedRoundRecord(
  projectId: string,
  state: CollabRunRecord,
  roundsForExit: RoundRecord[],
  readyAgents: AgentRecord[],
  forceLensOrCoverage: boolean | FocusedPassLens,
  options?: { beyondRoundCap?: boolean }
): RoundRecord {
  const nextNum = roundsForExit.reduce((max, r) => Math.max(max, r.number), 0) + 1;
  const lens = getNextFocusedPassLens(
    roundsForExit,
    typeof forceLensOrCoverage === 'string'
      ? { forceLens: forceLensOrCoverage }
      : { forceCoverage: forceLensOrCoverage }
  );
  const prevFocused = getLastFocusedRound(roundsForExit);
  const focusAgents = selectFocusedPassAgents(
    readyAgents,
    lens,
    prevFocused?.focus_agent_ids ?? []
  );
  return {
    id: `${projectId}:r${nextNum}`,
    project_id: projectId,
    number: nextNum,
    summary: '',
    outcome: null,
    status: ENGINE_ROUND_STATUS.IN_PROGRESS,
    step: 'focused_turns',
    kind: 'focused',
    lens,
    ...(options?.beyondRoundCap ? { beyond_round_cap: true } : {}),
    focus_agent_ids: focusAgents.map((a) => a.id),
    end_reason: null,
    max_rounds: state.max_rounds,
    skipped_agents: state.skipped_agents,
    next_agent_position: focusAgents[0]?.position ?? 1,
    agent_outputs: [],
    new_objection_severities: [],
    started_at: Date.now(),
    completed_at: null,
  };
}

function parseStoredRunState(projectId: string, raw: string | undefined | null): CollabRunRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CollabRunRecord>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (parsed.status !== undefined && !isValidEngineRunStatus(parsed.status)) return null;
    return { ...createIdleRunState(projectId), ...parsed, project_id: projectId };
  } catch {
    return null;
  }
}

function withPersistedTicker(state: CollabRunRecord): CollabRunRecord {
  const ticker = getProjectTicker(state.project_id);
  return {
    ...state,
    ticker_events: ticker.length > 0 ? ticker : state.ticker_events ?? [],
  };
}

function safeCallStatus(cb: RunnerCallbacks['onStatus'], message: string): void {
  if (!cb) return;
  try {
    cb(message);
  } catch (err) {
    if (typeof console !== 'undefined' && console.warn) {
      console.warn('[runner] onStatus callback error:', err);
    }
  }
}

async function safeCallUpdate(cb: RunnerCallbacks['onUpdate']): Promise<void> {
  if (!cb) return;
  try {
    await cb();
  } catch (err) {
    if (typeof console !== 'undefined' && console.warn) {
      console.warn('[runner] onUpdate callback error:', err);
    }
  }
}

async function emitStoreUpdate(
  projectId: string,
  changedStores: CollabChangedStore[],
  callbacks?: RunnerCallbacks
): Promise<void> {
  notifyProjectStoresChanged(projectId, changedStores);
  if (callbacks?.onUpdate) {
    await safeCallUpdate(callbacks.onUpdate);
  }
}

async function emitStatusAndTicker(
  projectId: string,
  statusText: string,
  tickerLabel: string,
  state: import('@/db/types').CollabTickerState,
  callbacks?: RunnerCallbacks,
  options: { key?: string; setLiveStatus?: boolean } = {}
): Promise<void> {
  appendTickerEvent(projectId, tickerLabel, state, {
    key: options.key,
    setLiveStatus: options.setLiveStatus ?? (state === 'in_progress' || state === 'waiting'),
  });
  safeCallStatus(callbacks?.onStatus, statusText);
}

async function putDiscussionMessageInTx(
  projectId: string,
  msg: MessageRecord
): Promise<MessageRecord> {
  const existing = await db.messages
    .where('[project_id+channel]')
    .equals([projectId, 'agent_discussion'])
    .toArray();
  const maxSeq = existing.reduce(
    (max, m) => (typeof m.seq === 'number' ? Math.max(max, m.seq) : max),
    0
  );
  const withSeq: MessageRecord = { ...msg, seq: maxSeq + 1 };
  await db.messages.put(withSeq);
  return withSeq;
}

export function createIdleRunState(projectId: string): CollabRunRecord {
  return {
    project_id: projectId,
    status: ENGINE_RUN_STATUS.IDLE,
    max_rounds: 10,
    current_round: 0,
    current_agent_id: null,
    current_agent_name: null,
    end_reason: null,
    end_explanation: null,
    deadlocked_objection_ids: [],
    skipped_agents: [],
    tokens_in: 0,
    tokens_out: 0,
    test_mode: false,
    test_scenario: null,
    approved_requirements_id: null,
    approved_requirements_version: null,
    paused_error: null,
    pause_requested: false,
    swap_count: 0,
    thrash_confirmed_at_count: 0,
    pending_thrash_swap: null,
    last_swap_notice: null,
    started_at: null,
    ended_at: null,
    updated_at: Date.now(),
  };
}

/**
 * One-click Developer Test Mode helper: creates/resets 3 clearly named dummy models
 * (zero API keys, zero network) and wires them as primary + fallbacks on the
 * project's orchestrator and agent slots so failover scenarios can be run safely.
 */
export async function setupFailoverTestModels(projectId: string): Promise<{
  models: ModelRecord[];
  wiredSlots: number;
}> {
  const now = Date.now();
  const dummyDefs: ModelRecord[] = [
    {
      id: FAILOVER_TEST_PRIMARY_ID,
      display_name: 'Test Primary (Quota Fail)',
      provider_type: 'openai_compatible',
      base_url: 'http://localhost:0/test-stand-in',
      model_id: 'test-primary-quota',
      key_last4: '',
      has_key: false,
      context_window: 32_000,
      status: 'active',
      cooldown_until: null,
      last_error: null,
      total_tokens_in: 0,
      total_tokens_out: 0,
      created_at: now,
      updated_at: now,
    },
    {
      id: FAILOVER_TEST_FALLBACK1_ID,
      display_name: 'Test Fallback 1 (Usable)',
      provider_type: 'openai_compatible',
      base_url: 'http://localhost:0/test-stand-in',
      model_id: 'test-fallback-1',
      key_last4: '',
      has_key: false,
      context_window: 32_000,
      status: 'active',
      cooldown_until: null,
      last_error: null,
      total_tokens_in: 0,
      total_tokens_out: 0,
      created_at: now + 1,
      updated_at: now + 1,
    },
    {
      id: FAILOVER_TEST_FALLBACK2_ID,
      display_name: 'Test Fallback 2 (Backup)',
      provider_type: 'openai_compatible',
      base_url: 'http://localhost:0/test-stand-in',
      model_id: 'test-fallback-2',
      key_last4: '',
      has_key: false,
      context_window: 32_000,
      status: 'active',
      cooldown_until: null,
      last_error: null,
      total_tokens_in: 0,
      total_tokens_out: 0,
      created_at: now + 2,
      updated_at: now + 2,
    },
  ];

  const existingAgents = await db.agents.where('project_id').equals(projectId).toArray();
  const orchestrator = existingAgents.find((a) => a.kind === 'orchestrator');
  const specialists = existingAgents
    .filter((a) => a.kind === 'agent')
    .sort((a, b) => a.position - b.position);

  const primaryAgent = specialists.find((a) => Boolean(a.primary_tag)) ?? specialists[0] ?? null;
  let wiredSlots = 0;

  await db.transaction('rw', [db.models, db.agents, db.projects], async () => {
    for (const def of dummyDefs) {
      const existing = await db.models.get(def.id);
      await db.models.put({
        ...def,
        created_at: existing?.created_at ?? def.created_at,
        status: 'active',
        cooldown_until: null,
        last_error: null,
        updated_at: now,
      });
    }

    if (orchestrator) {
      await db.agents.put({
        ...orchestrator,
        model_id: FAILOVER_TEST_PRIMARY_ID,
        fallback_model_ids: [FAILOVER_TEST_FALLBACK1_ID, FAILOVER_TEST_FALLBACK2_ID],
        updated_at: now,
      });
      wiredSlots += 1;
    }

    for (const agent of specialists) {
      if (primaryAgent && agent.id === primaryAgent.id) {
        await db.agents.put({
          ...agent,
          model_id: FAILOVER_TEST_PRIMARY_ID,
          fallback_model_ids: [FAILOVER_TEST_FALLBACK1_ID, FAILOVER_TEST_FALLBACK2_ID],
          updated_at: now,
        });
      } else {
        await db.agents.put({
          ...agent,
          model_id: FAILOVER_TEST_FALLBACK1_ID,
          fallback_model_ids: [FAILOVER_TEST_FALLBACK2_ID],
          updated_at: now,
        });
      }
      wiredSlots += 1;
    }

    await db.projects.update(projectId, { updated_at: now });
  });

  return { models: dummyDefs, wiredSlots };
}

async function resetDummyTestModelsIfPresent(): Promise<void> {
  const ids = [FAILOVER_TEST_PRIMARY_ID, FAILOVER_TEST_FALLBACK1_ID, FAILOVER_TEST_FALLBACK2_ID];
  const now = Date.now();
  await db.transaction('rw', [db.models], async () => {
    for (const id of ids) {
      const m = await db.models.get(id);
      if (m) {
        await db.models.update(id, {
          status: 'active',
          cooldown_until: null,
          last_error: null,
          updated_at: now,
        });
      }
    }
  });
}

export async function getCollabTestMode(): Promise<boolean> {
  const val = await getSetting(SETTING_KEYS.COLLAB_TEST_MODE);
  return val === 'true';
}

export async function setCollabTestMode(enabled: boolean): Promise<void> {
  await setSetting(SETTING_KEYS.COLLAB_TEST_MODE, enabled ? 'true' : 'false');
}

export async function getRunState(projectId: string): Promise<CollabRunRecord> {
  const raw = await getSetting(collabRunSettingKey(projectId));
  return parseStoredRunState(projectId, raw) ?? createIdleRunState(projectId);
}

export async function saveRunState(state: CollabRunRecord): Promise<void> {
  await setSetting(
    collabRunSettingKey(state.project_id),
    JSON.stringify({ ...withPersistedTicker(state), updated_at: Date.now() })
  );
}

export async function isRequirementsLockedByRun(projectId: string): Promise<boolean> {
  const state = await getRunState(projectId);
  return state.status === 'running' || state.status === 'paused';
}

export async function listRounds(projectId: string): Promise<RoundRecord[]> {
  const rows = await db.rounds.where('project_id').equals(projectId).toArray();
  return rows.sort((a, b) => a.number - b.number);
}

export async function listLedgerItems(projectId: string): Promise<LedgerItemRecord[]> {
  const rows = await db.ledger_items.where('project_id').equals(projectId).toArray();
  return rows.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
}

export async function listDiscussionMessages(projectId: string): Promise<MessageRecord[]> {
  const rows = await db.messages
    .where('[project_id+channel]')
    .equals([projectId, 'agent_discussion'])
    .toArray();
  return sortDiscussionMessages(rows);
}

export interface RunPrerequisiteReport {
  canStart: boolean;
  reasons: string[];
  checks: Array<{ id: string; label: string; ok: boolean; detail: string }>;
  approvedReq: RequirementRecord | null;
  orchestrator: AgentRecord | null;
  readyAgents: AgentRecord[];
  skippedAgents: Array<{ agent_id: string; agent_name: string; reason: string }>;
  testMode: boolean;
  modelDiversityWarning?: string | null;
}

function defaultHasModelKey(model: ModelRecord): boolean {
  if (!model.has_key) return false;
  if (!isVaultUnlocked()) return true;
  return Boolean(getModelKey(model.id));
}

function appendTokenBreakdown(
  breakdown: ModelTokenBreakdownEntry[],
  model: string,
  tokensIn: number,
  tokensOut: number,
  role: ModelTokenBreakdownEntry['role'],
  tokensThinking = 0
): void {
  appendBreakdownEntry(breakdown, model, tokensIn, tokensOut, role, tokensThinking);
}

async function recordFailedModelInRun(
  projectId: string,
  modelId: string,
  entry: RunFailedModelEntry
): Promise<void> {
  await db.transaction('rw', [db.settings], async () => {
    const raw = await db.settings.get(collabRunSettingKey(projectId));
    const current = parseStoredRunState(projectId, raw?.value);
    if (!current || current.status !== 'running') return;
    const now = Date.now();
    const next: CollabRunRecord = {
      ...current,
      tried_failed_models: {
        ...(current.tried_failed_models ?? {}),
        [modelId]: { ...entry, at: now },
      },
      updated_at: now,
    };
    await db.settings.put({
      key: collabRunSettingKey(projectId),
      value: JSON.stringify(next),
      updated_at: next.updated_at,
    });
  });
}

export async function evaluateRunPrerequisites(
  projectId: string,
  testModeOverride?: boolean,
  selectedRequirementsId?: string | null
): Promise<RunPrerequisiteReport> {
  const testMode = testModeOverride ?? (await getCollabTestMode());
  const [selectedReq, agents, models] = await Promise.all([
    selectedRequirementsId
      ? db.requirements.get(selectedRequirementsId).then((rec) =>
          rec && rec.project_id === projectId ? rec : undefined
        )
      : getLatestApprovedRequirements(projectId),
    db.agents.where('project_id').equals(projectId).toArray(),
    db.models.toArray(),
  ]);
  const approvedReq = selectedReq;

  const orchestrator = agents.find((a) => a.kind === 'orchestrator') ?? null;
  const specialistAgents = agents
    .filter((a) => a.kind === 'agent')
    .sort((a, b) => a.position - b.position);

  const readyAgents: AgentRecord[] = [];
  const skippedAgents: Array<{ agent_id: string; agent_name: string; reason: string }> = [];

  for (const agent of specialistAgents) {
    if (!agent.primary_tag) {
      skippedAgents.push({
        agent_id: agent.id,
        agent_name: agent.name,
        reason: 'No primary role tag assigned',
      });
      continue;
    }
    if (!testMode) {
      const readiness = isAgentModelReady(agent, models, Date.now(), {
        hasModelKey: defaultHasModelKey,
      });
      if (!readiness.ready) {
        skippedAgents.push({
          agent_id: agent.id,
          agent_name: agent.name,
          reason: readiness.reason,
        });
        continue;
      }
    }
    readyAgents.push(agent);
  }

  const orchReadiness = orchestrator
    ? isAgentModelReady(orchestrator, models, Date.now(), {
        hasModelKey: defaultHasModelKey,
      })
    : { ready: false as const, model: null, usingFallback: false, reason: 'No orchestrator slot found.' };
  const orchModel = orchReadiness.ready ? orchReadiness.model : null;
  const orchOk = testMode ? Boolean(orchestrator) : orchReadiness.ready;
  const reqOk = Boolean(approvedReq);
  const agentsOk = readyAgents.length >= 2;

  const checks: RunPrerequisiteReport['checks'] = [
    {
      id: 'approved_req',
      label: 'Requirements brief',
      ok: reqOk,
      detail: approvedReq
        ? approvedReq.status === 'approved'
          ? `Version v${approvedReq.version} active`
          : approvedReq.status === 'superseded'
            ? `Version v${approvedReq.version} selected (earlier version — will reactivate on start)`
            : `Version v${approvedReq.version} selected (draft — approval required to start)`
        : 'Approve or select a requirements version on the Requirements page first.',
    },
    {
      id: 'orchestrator_model',
      label: testMode ? 'Orchestrator slot (Test Mode stand-in)' : 'Orchestrator active model',
      ok: orchOk,
      detail: testMode
        ? 'Scripted stand-in active — no model or API key required.'
        : orchOk && orchModel && orchReadiness.ready
          ? orchReadiness.usingFallback
            ? `Fallback ready: ${orchModel.display_name} (${orchReadiness.reason})`
            : `Assigned: ${orchModel.display_name} (${orchModel.status === 'exhausted' ? 'cooldown expired — usable' : 'active'})`
          : orchReadiness.reason,
    },
    {
      id: 'ready_agents',
      label: testMode
        ? 'At least 2 agents with primary tags'
        : 'At least 2 agents with primary tag & usable model',
      ok: agentsOk,
      detail: `${readyAgents.length} ready${skippedAgents.length > 0 ? `, ${skippedAgents.length} skipped` : ''}`,
    },
  ];

  const reasons = checks.filter((c) => !c.ok).map((c) => c.detail);
  let modelDiversityWarning: string | null = null;
  if (!testMode && orchModel && readyAgents.length >= 2) {
    const normalizeFamily = (m: ModelRecord): string => {
      const modelId = (m.model_id ?? '').trim().toLowerCase();
      if (modelId) {
        return modelId.replace(/[-_\s]+(?:slot|copy|alt|backup)[-_\s]*\d*$/, '').trim();
      }
      const display = (m.display_name ?? '').trim().toLowerCase();
      return display.replace(/[-_\s]+(?:[1-9]\d*|slot\d+|alt\d*|backup\d*)$/, '').trim();
    };
    const roleFamilies = new Set<string>([normalizeFamily(orchModel)]);
    for (const ag of readyAgents) {
      const agReady = isAgentModelReady(ag, models, Date.now(), {
        hasModelKey: defaultHasModelKey,
      });
      if (agReady.ready && agReady.model) {
        roleFamilies.add(normalizeFamily(agReady.model));
      }
    }
    roleFamilies.delete('');
    if (roleFamilies.size === 1) {
      const [onlyFamily] = Array.from(roleFamilies);
      modelDiversityWarning = `All active roles use the same model (${onlyFamily}). Assigning a different model to your Skeptic or Orchestrator can reduce early consensus and sharpen pushback.`;
    }
  }
  return {
    canStart: reqOk && orchOk && agentsOk,
    reasons,
    checks,
    approvedReq: approvedReq ?? null,
    orchestrator,
    readyAgents,
    skippedAgents,
    testMode,
    modelDiversityWarning,
  };
}

export interface PreviewNextTurnResult {
  ok: boolean;
  error?: string;
  step?: 'agent_turn' | 'cross_review' | 'orchestrator_update';
  roundNumber?: number;
  agentName?: string;
  modelName?: string;
  systemPrompt?: string;
  userPrompt?: string;
  trim?: CollabContextTrimInfo;
}

export interface PreviewNextTurnOptions {
  requirementsId?: string | null;
  usePriorMemory?: boolean;
  researchEnabled?: boolean;
  researchRoleMode?: ResearchRoleMode;
  researchMaxPerRun?: number;
}

/**
 * Builds the exact shared-memory context the next collaboration step would receive
 * (either the next agent turn or the coordinator summary update), returning token
 * estimates with ZERO API calls.
 */
export async function previewNextTurn(
  projectId: string,
  options: PreviewNextTurnOptions = {}
): Promise<PreviewNextTurnResult> {
  const state = await getRunState(projectId);
  if (state.status === 'ended') {
    return {
      ok: false,
      error: 'This review has already ended. Start fresh or start a new review to preview the next step.',
    };
  }

  const isActiveOrPaused = state.status === 'running' || state.status === 'paused';
  const effectiveReqId =
    isActiveOrPaused && state.approved_requirements_id
      ? state.approved_requirements_id
      : options.requirementsId ?? undefined;

  const [prereq, rounds, ledger, tags, agentRulesRaw, orchPromptRaw, projectMem] =
    await Promise.all([
      evaluateRunPrerequisites(projectId, undefined, effectiveReqId),
      listRounds(projectId),
      listLedgerItems(projectId),
      db.tags.toArray(),
      getSetting(SETTING_KEYS.AGENT_RULES),
      getSetting(SETTING_KEYS.ORCHESTRATOR_PROMPT),
      !isActiveOrPaused && options.usePriorMemory !== false
        ? getProjectMemory(projectId)
        : Promise.resolve(null),
    ]);

  if (!prereq.approvedReq) {
    return { ok: false, error: 'Approved requirements are required to preview a turn.' };
  }

  const effectivePriorMemory = isActiveOrPaused
    ? state.use_prior_memory
      ? (state.prior_memory_snapshot ?? null)
      : null
    : options.usePriorMemory !== false && projectMem?.brief.trim()
      ? projectMem.brief.trim()
      : null;

  const activeRound =
    rounds.find((r) => r.status === 'in_progress') ?? null;
  const roundNumber = activeRound ? activeRound.number : rounds.length + 1;
  const prevRound = rounds.find((r) => r.number === roundNumber - 1) ?? null;
  const prevNormalRound =
    [...rounds]
      .filter((r) => r.number < roundNumber && r.kind !== 'focused')
      .sort((a, b) => b.number - a.number)[0] ?? null;
  const prevSummary = prevRound?.summary?.trim()
    ? prevRound.summary
    : prevNormalRound?.summary ?? '';
  const carriedFocusDirective =
    prevRound?.focus_directive ?? prevNormalRound?.focus_directive ?? null;
  const models = await db.models.toArray();

  if (activeRound?.step === 'orchestrator_update') {
    if (!prereq.orchestrator) {
      return { ok: false, error: 'Coordinator slot is missing.' };
    }
    const orchReadiness = isAgentModelReady(prereq.orchestrator, models, Date.now(), {
      hasModelKey: defaultHasModelKey,
    });
    const orchModel = orchReadiness.ready
      ? orchReadiness.model
      : prereq.orchestrator.model_id
        ? models.find((m) => m.id === prereq.orchestrator!.model_id)
        : undefined;
    const contextWindow = resolveContextWindow(orchModel, prereq.testMode);
    const built = buildOrchestratorUpdateContext({
      orchestrator: prereq.orchestrator,
      orchestratorPrompt: orchPromptRaw ?? DEFAULT_ORCHESTRATOR_PROMPT,
      approvedReq: prereq.approvedReq,
      ledger,
      previousSummary: prevSummary,
      round: activeRound,
      contextWindow,
      priorRunMemory: effectivePriorMemory,
    });
    if (!built.ok) {
      return { ok: false, error: built.error };
    }
    return {
      ok: true,
      step: 'orchestrator_update',
      roundNumber,
      agentName: `${prereq.orchestrator.name} (round summary)`,
      modelName: prereq.testMode
        ? 'Developer Test Mode Stand-In'
        : orchReadiness.ready && orchReadiness.usingFallback
          ? `${orchModel?.display_name ?? 'Backup'} (fallback)`
          : orchModel?.display_name ?? 'Unassigned',
      systemPrompt: built.messages[0]?.content ?? '',
      userPrompt: built.messages[1]?.content ?? '',
      trim: built.trim,
    };
  }

  if (prereq.readyAgents.length === 0) {
    return { ok: false, error: 'No ready agents with a primary role tag found.' };
  }

  const isCrossReview = activeRound?.step === 'cross_review';
  const isFocusedTurn = activeRound?.step === 'focused_turns';
  const completedInPhase = new Set(
    (isCrossReview ? activeRound?.cross_review_outputs ?? [] : activeRound?.agent_outputs ?? []).map(
      (o) => o.agent_id
    )
  );
  const focusedCandidates = isFocusedTurn
    ? (activeRound?.focus_agent_ids ?? [])
        .map((id) => prereq.readyAgents.find((a) => a.id === id))
        .filter((a): a is AgentRecord => Boolean(a))
    : [];
  const candidateAgents =
    isFocusedTurn && focusedCandidates.length > 0 ? focusedCandidates : prereq.readyAgents;
  const nextAgent =
    candidateAgents.find((a) => !completedInPhase.has(a.id)) ?? candidateAgents[0];

  const readiness = isAgentModelReady(nextAgent, models, Date.now(), {
    hasModelKey: defaultHasModelKey,
  });
  const model = readiness.ready
    ? readiness.model
    : nextAgent.model_id
      ? models.find((m) => m.id === nextAgent.model_id)
      : undefined;
  const contextWindow = resolveContextWindow(model, prereq.testMode);

  const effectiveResearchEnabled = isActiveOrPaused
    ? Boolean(state.research_enabled)
    : Boolean(options.researchEnabled);
  const effectiveResearchRoleMode: ResearchRoleMode = isActiveOrPaused
    ? (state.research_role_mode ?? 'tagged')
    : (options.researchRoleMode ?? 'tagged');
  const effectiveResearchMaxPerRun = isActiveOrPaused
    ? (state.research_max_per_run ?? DEFAULT_RESEARCH_MAX_PER_RUN)
    : (options.researchMaxPerRun ?? DEFAULT_RESEARCH_MAX_PER_RUN);
  const agentCanResearch =
    effectiveResearchEnabled &&
    isAgentResearchAllowed(nextAgent, effectiveResearchRoleMode, prereq.readyAgents);
  const researchBudgetRemaining = getRemainingResearchBudget({
    enabled: effectiveResearchEnabled,
    maxPerRun: effectiveResearchMaxPerRun,
    maxPerRound: isActiveOrPaused ? state.research_max_per_round : undefined,
    searchesUsedInRun: isActiveOrPaused ? (state.research_searches_used ?? 0) : 0,
    searchesUsedInRound: isActiveOrPaused ? countRoundResearchSearchesUsed(activeRound) : 0,
  });
  const researchSources = isActiveOrPaused ? (state.research_sources ?? []) : [];

  const tagsById = new Map<string, TagRecord>(tags.map((t) => [t.id, t]));
  const built = isFocusedTurn
    ? buildFocusedPassContext({
        agent: nextAgent,
        tagsById,
        agentRules: agentRulesRaw ?? DEFAULT_AGENT_RULES,
        approvedReq: prereq.approvedReq,
        ledger,
        latestSummary: prevSummary,
        lens: isFocusedPassLens(activeRound?.lens) ? activeRound!.lens : 'coverage',
        roundNumber,
        maxRounds: state.max_rounds || 10,
        contextWindow,
        researchEnabled: effectiveResearchEnabled,
        agentCanResearch,
        researchBudgetRemaining,
        researchSources,
      })
    : buildAgentTurnContext({
        agent: nextAgent,
        tagsById,
        agentRules: agentRulesRaw ?? DEFAULT_AGENT_RULES,
        approvedReq: prereq.approvedReq,
        ledger,
        latestSummary: prevSummary,
        previousRoundOutputs: prevRound?.agent_outputs ?? [],
        previousRoundCrossReviewOutputs: prevRound?.cross_review_outputs ?? [],
        agentHistoryOutputs: collectAgentAllValidOutputs(
          rounds,
          activeRound ?? { number: roundNumber, agent_outputs: [] },
          nextAgent.id,
          isCrossReview
        ),
        currentRoundOutputs: activeRound?.agent_outputs ?? [],
        roundNumber,
        maxRounds: state.max_rounds || 10,
        contextWindow,
        phase: isCrossReview ? 'cross_review' : 'agent_turn',
        focusDirective: carriedFocusDirective,
        priorRunMemory: effectivePriorMemory,
        researchEnabled: effectiveResearchEnabled,
        agentCanResearch,
        researchBudgetRemaining,
        researchSources,
      });

  if (!built.ok) {
    return { ok: false, error: built.error };
  }

  return {
    ok: true,
    step: isCrossReview ? 'cross_review' : 'agent_turn',
    roundNumber,
    agentName: isCrossReview ? `${nextAgent.name} (cross-review)` : nextAgent.name,
    modelName: prereq.testMode
      ? 'Developer Test Mode Stand-In'
      : readiness.ready && readiness.usingFallback
        ? `${model?.display_name ?? 'Backup'} (fallback)`
        : model?.display_name ?? 'Unassigned',
    systemPrompt: built.messages[0]?.content ?? '',
    userPrompt: built.messages[1]?.content ?? '',
    trim: built.trim,
  };
}

function buildDiscussionEventMessage(
  projectId: string,
  round: number | null,
  eventKind: 'kickoff' | 'round_summary' | 'exit' | 'warning' | 'model_swap' | null,
  content: string,
  extra: Partial<MessageRecord> = {}
): MessageRecord {
  return {
    id: `msg-${crypto.randomUUID()}`,
    project_id: projectId,
    channel: 'agent_discussion',
    author: 'orchestrator',
    author_agent_id: 'orchestrator',
    author_name: 'Orchestrator',
    ...(extra.turn_phase ? { turn_phase: extra.turn_phase } : {}),
    event_kind: eventKind,
    content,
    round,
    model_used: extra.model_used ?? null,
    tokens_in: extra.tokens_in ?? 0,
    tokens_out: extra.tokens_out ?? 0,
    ...(extra.tokens_thinking && extra.tokens_thinking > 0 ? { tokens_thinking: extra.tokens_thinking } : {}),
    latency_ms: extra.latency_ms ?? null,
    created_at: Date.now(),
    attachment_ids: [],
    raw_response: extra.raw_response ?? null,
    invalid_turn: extra.invalid_turn ?? false,
    ...(extra.repair_info ? { repair_info: extra.repair_info } : {}),
    ...(extra.token_breakdown?.length ? { token_breakdown: extra.token_breakdown } : {}),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function countRoundResearchSearchesUsed(round: RoundRecord | null | undefined): number {
  if (!round) return 0;
  let fromSources = 0;
  if (round.research_sources?.length) {
    const keys = new Set<string>();
    for (const s of round.research_sources) {
      keys.add(`${s.requested_by_agent_id ?? ''}:${s.retrieved_at}:${s.query ?? s.url}`);
    }
    fromSources = keys.size;
  }
  return Math.max(round.research_searches_count ?? 0, fromSources);
}

function isResearchRequestOnlyTurn(output: AgentStructuredOutput): boolean {
  if (output.no_findings === true) return false;
  if (Array.isArray(output.coverage_check) && output.coverage_check.length > 0) return false;
  return isEmptyAgentTurn(output, { allowResearchRequestOnly: false });
}

async function executeTurnResearchHop(params: {
  projectId: string;
  agent: AgentRecord;
  round: RoundRecord;
  state: CollabRunRecord;
  step: 'agent_turns' | 'cross_review' | 'focused_turns';
  requests: ResearchRequestItem[];
  remainingBudget: number;
  priorBreakerErrorCount?: number;
  testMode: boolean;
  signal: AbortSignal;
  callbacks: RunnerCallbacks;
}): Promise<{
  round: RoundRecord;
  state: CollabRunRecord;
  addedCount: number;
  executedCount: number;
  allFailed: boolean;
  breakerErrorsDelta: number;
  disabledReason?: string | null;
  discardedState?: CollabRunRecord | null;
}> {
  const cap = Math.max(0, Math.min(MAX_RESEARCH_REQUESTS_PER_TURN, params.remainingBudget));
  const toExecute = params.requests.slice(0, cap);
  if (toExecute.length === 0 || params.state.research_disabled_reason) {
    return {
      round: params.round,
      state: params.state,
      addedCount: 0,
      executedCount: 0,
      allFailed: false,
      breakerErrorsDelta: 0,
      disabledReason: params.state.research_disabled_reason ?? null,
    };
  }

  const researchKey = `research-r${params.round.number}-${params.agent.id}-${Date.now()}`;
  await emitStatusAndTicker(
    params.projectId,
    `Round ${params.round.number}/${params.state.max_rounds} · ${params.agent.name} searching web sources...`,
    `${params.agent.name} checking web sources (${toExecute.length})`,
    'in_progress',
    params.callbacks,
    { key: researchKey, setLiveStatus: true }
  );

  const incomingSources: Array<Omit<ResearchSourceRecord, 'id'>> = [];
  let executedCount = 0;
  let failedCount = 0;
  let lastError: string | null = null;
  let breakerErrorsDelta = 0;
  let disabledReason: string | null = params.state.research_disabled_reason ?? null;
  const priorBreaker = params.priorBreakerErrorCount ?? 0;

  if (params.testMode) {
    executedCount = toExecute.length;
    const generated = generateTestResearchSources({
      requests: toExecute,
      agentId: params.agent.id,
      agentName: params.agent.name,
      roundNumber: params.round.number,
      startingIndex: (params.state.research_sources?.length ?? 0) + 1,
    });
    incomingSources.push(...generated);
  } else {
    for (const req of toExecute) {
      if (params.signal.aborted || stopRequests.has(params.projectId)) break;
      executedCount += 1;
      const res = await executeResearchRequest(req, {
        agentId: params.agent.id,
        agentName: params.agent.name,
        roundNumber: params.round.number,
        step: params.step,
        signal: params.signal,
      });
      if (res.ok && res.sources.length > 0) {
        incomingSources.push(...res.sources);
      } else if (!res.ok) {
        failedCount += 1;
        if (res.error) {
          lastError = res.error;
        }
        const errKind = res.errorKind ?? classifyResearchErrorKind(res.error);
        if (isCircuitBreakerResearchError(errKind)) {
          breakerErrorsDelta += 1;
          if (priorBreaker + breakerErrorsDelta >= 2) {
            const label =
              errKind === 'auth'
                ? 'authentication error'
                : errKind === 'quota'
                  ? 'quota exhausted'
                  : 'rate limit';
            const rawErr = res.error ?? label;
            const shortErr = rawErr.length > 90 ? `${rawErr.slice(0, 87)}...` : rawErr;
            disabledReason = `Search provider returned repeated ${label} errors (${shortErr})`;
            break;
          }
        }
      }
    }
  }

  const allFailed = executedCount > 0 && failedCount === executedCount && incomingSources.length === 0;
  const prevRunSources = params.state.research_sources ?? [];
  const nextRunSources = deduplicateAndAssignSourceIds(prevRunSources, incomingSources);
  const newlyAdded = nextRunSources.slice(prevRunSources.length);
  const nextRoundSearchCount = countRoundResearchSearchesUsed(params.round) + executedCount;
  const nextRound: RoundRecord = {
    ...params.round,
    research_sources: [...(params.round.research_sources ?? []), ...newlyAdded],
    research_searches_count: nextRoundSearchCount,
  };

  if (params.signal.aborted || stopRequests.has(params.projectId)) {
    markTickerItemState(
      params.projectId,
      researchKey,
      'problem',
      `${params.agent.name}: search cancelled`
    );
  } else if (disabledReason && !params.state.research_disabled_reason) {
    markTickerItemState(
      params.projectId,
      researchKey,
      'problem',
      `Web research disabled for rest of run: ${disabledReason}`
    );
  } else if (newlyAdded.length === 0 && lastError) {
    const shortErr = lastError.length > 70 ? `${lastError.slice(0, 67)}...` : lastError;
    markTickerItemState(
      params.projectId,
      researchKey,
      'problem',
      `${params.agent.name}: search error (${shortErr})`
    );
  } else {
    markTickerItemState(
      params.projectId,
      researchKey,
      'done',
      newlyAdded.length > 0
        ? `${params.agent.name}: found ${newlyAdded.length} source${newlyAdded.length === 1 ? '' : 's'}`
        : `${params.agent.name}: no new sources found`
    );
  }

  const nextState: CollabRunRecord = withPersistedTicker({
    ...params.state,
    research_searches_used: (params.state.research_searches_used ?? 0) + executedCount,
    research_sources: nextRunSources,
    ...(disabledReason ? { research_disabled_reason: disabledReason } : {}),
  });

  let discardedState: CollabRunRecord | null = null;
  await db.transaction('rw', [db.rounds, db.settings], async () => {
    const freshRaw = await db.settings.get(collabRunSettingKey(params.projectId));
    const fresh = parseStoredRunState(params.projectId, freshRaw?.value);
    if (!fresh || fresh.status !== 'running' || stopRequests.has(params.projectId)) {
      discardedState = fresh ?? createIdleRunState(params.projectId);
      return;
    }
    await db.rounds.put(nextRound);
    const now = Date.now();
    await db.settings.put({
      key: collabRunSettingKey(params.projectId),
      value: JSON.stringify({ ...nextState, updated_at: now }),
      updated_at: now,
    });
  });

  if (discardedState) {
    return {
      round: params.round,
      state: params.state,
      addedCount: 0,
      executedCount: 0,
      allFailed: false,
      breakerErrorsDelta: 0,
      disabledReason: params.state.research_disabled_reason ?? null,
      discardedState,
    };
  }

  await emitStoreUpdate(params.projectId, ['rounds', 'run_state'], params.callbacks);
  return {
    round: nextRound,
    state: nextState,
    addedCount: newlyAdded.length,
    executedCount,
    allFailed,
    breakerErrorsDelta,
    disabledReason,
  };
}

function collectAgentOwnOutputs(
  allRounds: RoundRecord[],
  currentRound: RoundRecord,
  agentId: string,
  includeCurrentRound = false
): RoundAgentOutputRecord[] {
  const ordered = allRounds
    .filter((r) => r.number < currentRound.number)
    .sort((a, b) => a.number - b.number);
  const out: RoundAgentOutputRecord[] = [];
  for (const r of ordered) {
    const match = r.agent_outputs.find((o) => o.agent_id === agentId);
    if (match) out.push(match);
  }
  if (includeCurrentRound) {
    const currentMatch = currentRound.agent_outputs.find((o) => o.agent_id === agentId);
    if (currentMatch) out.push(currentMatch);
  }
  return out;
}

function collectAgentAllValidOutputs(
  allRounds: RoundRecord[],
  currentRound: Pick<RoundRecord, 'number' | 'agent_outputs'>,
  agentId: string,
  includeCurrentFirstPass = false
): RoundAgentOutputRecord[] {
  const ordered = allRounds
    .filter((r) => r.number < currentRound.number)
    .sort((a, b) => a.number - b.number);
  const out: RoundAgentOutputRecord[] = [];
  for (const r of ordered) {
    for (const o of r.agent_outputs) {
      if (o.agent_id === agentId && o.status === 'valid' && o.output) {
        out.push(o);
      }
    }
    for (const o of r.cross_review_outputs ?? []) {
      if (o.agent_id === agentId && o.status === 'valid' && o.output) {
        out.push(o);
      }
    }
  }
  if (includeCurrentFirstPass) {
    for (const o of currentRound.agent_outputs) {
      if (o.agent_id === agentId && o.status === 'valid' && o.output) {
        out.push(o);
      }
    }
  }
  return out;
}

function makeTestFailoverInvokeModel(options: {
  scenario: 'failover' | 'all_exhausted' | 'orchestrator_failover';
  roundNumber: number;
  step: 'agent_turn' | 'orchestrator_update';
  agent: AgentRecord;
  agentIndex: number;
  initialModelId: string | null;
  ledger: LedgerItemRecord[];
  roundOutputs: RoundAgentOutputRecord[];
  crossReviewOutputs?: RoundAgentOutputRecord[];
  phase?: 'agent_turn' | 'cross_review';
  signal: AbortSignal;
}): NonNullable<CallAgentModelDeps['invokeModel']> {
  return async (modelId, _messages, callOpts) => {
    const slept = await sleepAbortable(60, callOpts.signal ?? options.signal);
    if (!slept) {
      return {
        text: '',
        modelDisplayName: modelId,
        modelId,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        latencyMs: 0,
        error: { type: 'other', message: 'Request cancelled' },
      };
    }

    const modelRec = await db.models.get(modelId);
    const displayName = modelRec?.display_name ?? modelId;

    const shouldFailQuota =
      (options.scenario === 'failover' &&
        options.step === 'agent_turn' &&
        options.roundNumber === 2 &&
        options.agentIndex === 0 &&
        modelId === options.initialModelId) ||
      (options.scenario === 'all_exhausted' &&
        options.step === 'agent_turn' &&
        options.roundNumber === 2 &&
        options.agentIndex === 0) ||
      (options.scenario === 'orchestrator_failover' &&
        options.step === 'orchestrator_update' &&
        options.roundNumber === 1 &&
        modelId === options.initialModelId);

    if (shouldFailQuota) {
      const cooldownMs = computeCooldownMs('quota_exhausted') ?? 60 * 60 * 1000;
      const errMsg = `Simulated quota exhausted on ${displayName} (Developer Test Mode).`;
      await db.models.update(modelId, {
        status: 'exhausted',
        cooldown_until: Date.now() + cooldownMs,
        last_error: errMsg,
        updated_at: Date.now(),
      });
      return {
        text: '',
        modelDisplayName: displayName,
        modelId: modelRec?.model_id ?? modelId,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        latencyMs: 40,
        error: { type: 'quota_exhausted', message: errMsg },
      };
    }

    const simulated =
      options.step === 'agent_turn'
        ? generateTestAgentResponse({
            scenario: options.scenario,
            roundNumber: options.roundNumber,
            agent: options.agent,
            agentIndex: options.agentIndex,
            ledger: options.ledger,
            phase: options.phase,
          })
        : generateTestOrchestratorResponse({
            scenario: options.scenario,
            roundNumber: options.roundNumber,
            ledger: options.ledger,
            roundOutputs: options.roundOutputs,
            crossReviewOutputs: options.crossReviewOutputs,
          });

    return {
      text: simulated.rawText,
      modelDisplayName: `${displayName} (Test Stand-In)`,
      modelId: modelRec?.model_id ?? modelId,
      usage: {
        inputTokens: simulated.tokensIn,
        outputTokens: simulated.tokensOut,
        totalTokens: simulated.tokensIn + simulated.tokensOut,
      },
      latencyMs: simulated.latencyMs,
      error: null,
    };
  };
}

function makeCommitRunModelSwap(
  projectId: string,
  roundNumber: number,
  stepLabel: 'agent_turn' | 'orchestrator_update'
): typeof changeAgentModel {
  return (agentId, newModelId, reason, details) =>
    changeAgentModel(agentId, newModelId, reason, {
      ...details,
      incrementRunSwapCount: true,
      canCommit: () => !stopRequests.has(projectId),
      buildDiscussionEvent: (swap) => {
        const briefNote = swap.brief
          ? `Handoff brief: ~${formatInt(swap.brief.estimated_tokens)} / ${formatInt(swap.brief.context_window)} tokens${swap.brief.trimmed_sections.length > 0 ? ` (trimmed: ${swap.brief.trimmed_sections.join(', ')})` : ''}.`
          : '';
        const lines = [
          `Model swap (${swap.reason.replace(/_/g, ' ')}) on ${swap.agent_name} at round ${roundNumber} (${stepLabel.replace(/_/g, ' ')}): ${swap.from_model_name} → ${swap.to_model_name}.`,
          ...(swap.detail ? [`Reason: ${swap.detail}`] : []),
          ...(briefNote ? [briefNote] : []),
        ];
        return buildDiscussionEventMessage(projectId, roundNumber, 'model_swap', lines.join('\n'), {
          model_used: swap.to_model_name,
        });
      },
    });
}

async function handleRunModelSwap(
  projectId: string,
  _roundNumber: number,
  _stepLabel: 'agent_turn' | 'orchestrator_update',
  _event: {
    swap: {
      agent_id: string;
      agent_name: string;
      from_model_name: string;
      to_model_name: string;
      reason: import('@/db/types').ModelSwapReason;
      detail: string;
      brief?: import('@/db/types').ModelSwapBriefInfo;
      at: number;
    };
  },
  callbacks: RunnerCallbacks
): Promise<CollabRunRecord | null> {
  // swap_count, last_swap_notice, and the model_swap discussion event were all
  // committed atomically inside changeAgentModel's Dexie transaction (H-07).
  const fresh = await getRunState(projectId);
  if (fresh.status !== 'running' || stopRequests.has(projectId)) return null;
  await emitStoreUpdate(projectId, ['swaps', 'messages', 'run_state', 'workspace'], callbacks);
  return fresh;
}

async function pauseRunForWrapperResult(
  projectId: string,
  state: CollabRunRecord,
  agent: AgentRecord,
  res:
    | {
        kind: 'failed';
        model: ModelRecord | null;
        error: { type: string; message: string };
      }
    | {
        kind: 'all_exhausted';
        model: ModelRecord | null;
        error: { type: string; message: string };
        skipped: Array<{ model_id: string; model_name: string; reason: string }>;
        earliestCooldownUntil: number | null;
      }
    | {
        kind: 'thrash_guard';
        model: ModelRecord | null;
        error: { type: string; message: string };
        pendingSwap: NonNullable<CollabRunRecord['pending_thrash_swap']>;
        triedModels?: string[];
      },
  callbacks: RunnerCallbacks,
  tokenDelta: { in: number; out: number; thinking?: number } = { in: 0, out: 0 }
): Promise<CollabRunRecord> {
  const isProxyAuth = res.error.type === 'proxy_auth_error';
  closeOpenTickerItems(projectId, 'problem', 'interrupted');
  appendTickerEvent(
    projectId,
    isProxyAuth
      ? 'Paused: server access token'
      : res.kind === 'thrash_guard'
        ? 'Paused: too many swaps'
        : res.kind === 'all_exhausted'
          ? 'Paused: all models unavailable'
          : `Paused on ${agent.name}`,
    'problem',
    { setLiveStatus: false }
  );

  const fresh = await getRunState(projectId);
  const totalThinking =
    Math.max(fresh.tokens_thinking ?? 0, state.tokens_thinking ?? 0) + (tokenDelta.thinking ?? 0);
  const nextState: CollabRunRecord = withPersistedTicker({
    ...fresh,
    tokens_in: Math.max(fresh.tokens_in, state.tokens_in) + tokenDelta.in,
    tokens_out: Math.max(fresh.tokens_out, state.tokens_out) + tokenDelta.out,
    ...(totalThinking > 0 ? { tokens_thinking: totalThinking } : {}),
    status: 'paused',
    interrupted: false,
    pending_thrash_swap: res.kind === 'thrash_guard' ? res.pendingSwap : null,
    paused_error: {
      agent_id: agent.id,
      agent_name: agent.name,
      kind: agent.kind,
      model_id: res.model?.id ?? null,
      model_name: res.model?.display_name ?? 'Unassigned',
      error_type: res.error.type,
      message: res.error.message,
      skipped_candidates:
        res.kind === 'all_exhausted'
          ? res.skipped.map((s) => ({
              model_id: s.model_id,
              model_name: s.model_name,
              reason: s.reason,
            }))
          : undefined,
      earliest_cooldown_until:
        res.kind === 'all_exhausted' ? res.earliestCooldownUntil : undefined,
      is_thrash_guard: res.kind === 'thrash_guard' ? true : undefined,
      tried_models:
        res.kind === 'thrash_guard' && res.triedModels?.length ? res.triedModels : undefined,
      at: Date.now(),
    },
  });
  const discarded = await saveRunStateIfRunning(projectId, nextState);
  if (discarded) return discarded;
  await emitStoreUpdate(projectId, ['run_state', 'workspace'], callbacks);
  return nextState;
}

const STOP_WAIT_TIMEOUT_MS = 3_500;
const RUN_LOCK_PREFIX = 'agent-council-run-';

// Active in-memory guards, controllers, and pause/stop flags per project tab session
const startingProjects = new Set<string>();
const activeLoops = new Set<string>();
const activeControllers = new Map<string, AbortController>();
const activeLoopPromises = new Map<string, Promise<CollabRunRecord>>();
const pauseRequests = new Set<string>();
const stopRequests = new Set<string>();

export function isRunLoopActive(projectId: string): boolean {
  return activeLoops.has(projectId) || startingProjects.has(projectId);
}

export function cleanupProjectRunRuntime(projectId: string): void {
  pauseRequests.delete(projectId);
  stopRequests.delete(projectId);
  clearProjectRunSnapshot(projectId);
}

function runLockName(projectId: string): string {
  return `${RUN_LOCK_PREFIX}${projectId}`;
}

async function withProjectRunLock<T>(
  projectId: string,
  fn: () => Promise<T>
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  if (typeof navigator !== 'undefined' && navigator.locks?.request) {
    return navigator.locks.request(
      runLockName(projectId),
      { ifAvailable: true },
      async (lock) => {
        if (!lock) return { acquired: false as const };
        const value = await fn();
        return { acquired: true as const, value };
      }
    );
  }
  const value = await fn();
  return { acquired: true as const, value };
}

async function isRunLockHeldElsewhere(projectId: string): Promise<boolean> {
  if (typeof navigator === 'undefined') return false;
  if (navigator.locks?.query) {
    const state = await navigator.locks.query();
    const targetName = runLockName(projectId);
    return (state.held ?? []).some((lock) => lock.name === targetName);
  }
  return false;
}

/**
 * Checks on load whether a run is marked 'running' in IndexedDB while no loop
 * is active locally and no other tab holds the project Web Lock. If so, moves
 * the run honestly to 'paused' with an interrupted-run note so Resume works.
 * Never takes over a run active in another tab.
 */
export async function recoverInterruptedRunIfNeeded(projectId: string): Promise<{
  recovered: boolean;
  heldElsewhere: boolean;
  state: CollabRunRecord;
}> {
  const initial = await getRunState(projectId);
  if (initial.status !== 'running') {
    const finalOutputLocked = isProjectOperationLocked(`final-output:${projectId}`);
    if (!finalOutputLocked && hasOpenTickerItems(initial.ticker_events)) {
      let cleanToPersist: import('@/db/types').CollabTickerItem[] | null = null;
      hydrateTickerFromRun(projectId, initial.ticker_events, {
        isActive: false,
        onCleaned: (cleaned) => {
          cleanToPersist = cleaned;
        },
      });
      if (cleanToPersist) {
        const cleanedState: CollabRunRecord = {
          ...initial,
          ticker_events: cleanToPersist,
          updated_at: Date.now(),
        };
        await setSetting(collabRunSettingKey(projectId), JSON.stringify(cleanedState)).catch(
          () => undefined
        );
        return { recovered: false, heldElsewhere: false, state: cleanedState };
      }
    } else {
      hydrateTickerFromRun(projectId, initial.ticker_events, {
        isActive: finalOutputLocked,
      });
    }
    return { recovered: false, heldElsewhere: false, state: initial };
  }
  if (activeLoops.has(projectId) || startingProjects.has(projectId)) {
    return { recovered: false, heldElsewhere: false, state: initial };
  }

  const locked = await withProjectRunLock(projectId, async () => {
    const fresh = await getRunState(projectId);
    const decision = decideInterruptedRunRecovery({
      storedStatus: fresh.status,
      localLoopActive: activeLoops.has(projectId),
      localStarting: startingProjects.has(projectId),
      lockAcquired: true,
    });
    if (decision !== 'recover') {
      return { recovered: false, state: fresh };
    }

    hydrateTickerFromRun(projectId, fresh.ticker_events, { isActive: false });
    closeOpenTickerItems(projectId, 'problem', 'interrupted');
    appendTickerEvent(projectId, 'Run interrupted', 'problem', {
      key: 'run-interrupted',
      setLiveStatus: false,
    });

    const now = Date.now();
    const recovered: CollabRunRecord = withPersistedTicker({
      ...fresh,
      status: 'paused',
      interrupted: true,
      pause_requested: false,
      current_agent_id: null,
      current_agent_name: null,
      paused_error: {
        agent_id: fresh.current_agent_id ?? 'orchestrator',
        agent_name: fresh.current_agent_name ?? 'Orchestrator',
        kind: fresh.current_agent_id ? 'agent' : 'orchestrator',
        model_id: null,
        model_name: 'Interrupted',
        error_type: 'interrupted',
        message:
          'This review was interrupted before it finished (the page closed or reloaded). Select Resume to pick up where it left off.',
        at: now,
      },
      updated_at: now,
    });
    await setSetting(collabRunSettingKey(projectId), JSON.stringify(recovered));
    notifyProjectStoresChanged(projectId, ['run_state', 'workspace']);
    return { recovered: true, state: recovered };
  });

  if (!locked.acquired) {
    // Another tab genuinely holds the Web Lock — never take over.
    return { recovered: false, heldElsewhere: true, state: initial };
  }

  return {
    recovered: locked.value.recovered,
    heldElsewhere: false,
    state: locked.value.state,
  };
}

/**
 * Persists run state ONLY if the stored run is still 'running' and not stopped.
 * Returns the stored non-running state if discarded, or null if saved.
 */
async function saveRunStateIfRunning(
  projectId: string,
  state: CollabRunRecord
): Promise<CollabRunRecord | null> {
  if (stopRequests.has(projectId)) {
    return getRunState(projectId);
  }
  let discarded: CollabRunRecord | null = null;
  await db.transaction('rw', [db.settings], async () => {
    const raw = await db.settings.get(collabRunSettingKey(projectId));
    const current = parseStoredRunState(projectId, raw?.value);
    if (!current) {
      discarded = createIdleRunState(projectId);
      return;
    }
    if (current.status !== 'running') {
      discarded = current;
      return;
    }
    const now = Date.now();
    await db.settings.put({
      key: collabRunSettingKey(projectId),
      value: JSON.stringify({ ...withPersistedTicker(state), updated_at: now }),
      updated_at: now,
    });
  });
  return discarded;
}

export interface RunnerCallbacks {
  onUpdate?: () => void | Promise<void>;
  onStatus?: (status: string) => void;
}

export async function requestPause(projectId: string): Promise<void> {
  pauseRequests.add(projectId);
  const runKey = collabRunSettingKey(projectId);
  let didMark = false;
  await db.transaction('rw', [db.settings], async () => {
    const rec = await db.settings.get(runKey);
    const state = parseStoredRunState(projectId, rec?.value);
    if (!state || state.status !== 'running') return;
    const now = Date.now();
    await db.settings.put({
      key: runKey,
      value: JSON.stringify({
        ...withPersistedTicker(state),
        pause_requested: true,
        updated_at: now,
      }),
      updated_at: now,
    });
    didMark = true;
  });
  if (didMark) {
    appendTickerEvent(projectId, 'Pausing after current step', 'waiting', {
      key: 'pause-req',
      setLiveStatus: true,
      changedStores: ['run_state'],
    });
  }
}

async function finalizeRun(
  state: CollabRunRecord,
  reason: RunEndReason,
  explanation: string,
  deadlockedIds: string[],
  roundNumber: number,
  options: { requireRunning?: boolean } = {}
): Promise<CollabRunRecord> {
  const runKey = collabRunSettingKey(state.project_id);
  let resultState: CollabRunRecord = state;

  appendTickerEvent(
    state.project_id,
    reason === 'stopped_by_user' ? 'Review stopped' : 'Done',
    reason === 'stopped_by_user' ? 'problem' : 'done',
    { setLiveStatus: false }
  );

  await db.transaction(
    'rw',
    [db.settings, db.ledger_items, db.messages, db.rounds, db.requirements],
    async () => {
      const raw = await db.settings.get(runKey);
      const current = parseStoredRunState(state.project_id, raw?.value) ?? createIdleRunState(state.project_id);

      if (current.status === 'ended' || current.status === 'idle') {
        resultState = current;
        return;
      }
      if (
        options.requireRunning &&
        (current.status !== 'running' || stopRequests.has(state.project_id))
      ) {
        resultState = current;
        return;
      }

      const ledger = await db.ledger_items
        .where('project_id')
        .equals(state.project_id)
        .toArray();
      const { nextLedger, unresolvedIds } = markUnresolvedItemsOnRunEnd(ledger, roundNumber);
      if (unresolvedIds.length > 0) {
        await db.ledger_items.bulkPut(nextLedger);
      }

      let finalExplanation = explanation;
      const baseRequiredLenses = getRunRequiredLenses(current);
      if (current.depth !== 'quick' && baseRequiredLenses.length > 0) {
        const roundsForProject = await db.rounds
          .where('project_id')
          .equals(state.project_id)
          .toArray();
        const reqRecord = current.approved_requirements_id
          ? await db.requirements.get(current.approved_requirements_id)
          : undefined;
        const effectiveRequiredLenses = filterRequiredLensesForRequirements(
          baseRequiredLenses,
          reqRecord
        );
        if (effectiveRequiredLenses.length > 0) {
          const waivedLenses = getWaivedRequiredLenses(roundsForProject, effectiveRequiredLenses);
          const missingLenses = getMissingRequiredLenses(roundsForProject, effectiveRequiredLenses);
          const extras: string[] = [];
          for (const lens of missingLenses) {
            const label = formatFocusedPassLensLabel(lens);
            if (finalExplanation.includes(`${label} was not checked`)) continue;
            extras.push(
              waivedLenses.includes(lens)
                ? formatWaivedLensExitSentence(lens)
                : formatUncheckedLensExitSentence(lens)
            );
          }
          if (extras.length > 0) {
            finalExplanation = finalExplanation.trim()
              ? `${finalExplanation.trim()} ${extras.join(' ')}`
              : extras.join(' ');
          }
        }
      }

      const extensions = current.round_extensions ?? [];
      if (extensions.length > 0) {
        const extParts = extensions.map((n) => `+${n}`).join(', ');
        const initialCap = current.initial_max_rounds ?? current.max_rounds;
        const singleOne = extensions.length === 1 && extensions[0] === 1;
        const extLine = `Extended ${extParts} round${singleOne ? '' : 's'} from initial cap of ${initialCap}.`;
        finalExplanation = finalExplanation.trim()
          ? `${finalExplanation.trim()} ${extLine}`
          : extLine;
      }

      if (current.research_disabled_reason) {
        const cleanedReason = current.research_disabled_reason.trim();
        const suffix = /[.!?]$/.test(cleanedReason) ? '' : '.';
        const disabledLine = `Web research was disabled during this run: ${cleanedReason}${suffix}`;
        finalExplanation = finalExplanation.trim()
          ? `${finalExplanation.trim()} ${disabledLine}`
          : disabledLine;
      }

      const now = Date.now();
      const exitMessage: MessageRecord = {
        id: `msg-${crypto.randomUUID()}`,
        project_id: state.project_id,
        channel: 'agent_discussion',
        author: 'orchestrator',
        author_agent_id: 'orchestrator',
        author_name: 'Orchestrator',
        author_primary_tag: null,
        event_kind: 'exit',
        content: [
          `Run ended: ${reason.replace(/_/g, ' ')}`,
          finalExplanation,
          unresolvedIds.length > 0
            ? `Unresolved open items (${unresolvedIds.length}): ${unresolvedIds.join(', ')}.`
            : 'No open unresolved items remained.',
        ].join('\n'),
        round: roundNumber > 0 ? roundNumber : null,
        model_used: null,
        tokens_in: 0,
        tokens_out: 0,
        created_at: now,
        attachment_ids: [],
        error: null,
      };
      const priorExitIds = (
        await db.messages
          .where('[project_id+channel]')
          .equals([state.project_id, 'agent_discussion'])
          .toArray()
      )
        .filter((m) => m.event_kind === 'exit')
        .map((m) => m.id);
      if (priorExitIds.length > 0) {
        await db.messages.bulkDelete(priorExitIds);
      }
      await putDiscussionMessageInTx(state.project_id, exitMessage);

      closeOpenTickerItems(
        state.project_id,
        'problem',
        reason === 'stopped_by_user' ? 'cancelled' : 'interrupted',
        now
      );
      const ended: CollabRunRecord = withPersistedTicker({
        ...current,
        status: ENGINE_RUN_STATUS.ENDED,
        interrupted: false,
        current_agent_id: null,
        current_agent_name: null,
        end_reason: reason,
        end_explanation: finalExplanation,
        deadlocked_objection_ids: deadlockedIds,
        pause_requested: false,
        paused_error: null,
        ended_at: now,
        updated_at: now,
      });
    await db.settings.put({
      key: runKey,
      value: JSON.stringify(ended),
      updated_at: now,
    });
    resultState = ended;
  });

  if (resultState.status === 'ended') {
    if (reason !== 'stopped_by_user') {
      try {
        await refreshProjectMemoryFromRun(state.project_id, {
          testMode: resultState.test_mode,
          useModel: false,
        });
      } catch {
        // Non-fatal: never fail run finalization if rolling brief refresh encounters an issue
      }
    }
    const label =
      reason === 'stopped_by_user'
        ? 'Review stopped. Open items were saved under unresolved trade-offs.'
        : reason === 'budget_reached'
          ? 'Review finished: token budget reached.'
          : `Review finished: ${reason.replace(/_/g, ' ')}.`;
    updateProjectRunSnapshot(
      state.project_id,
      {
        completionBanner: {
          id: `done-${Date.now()}`,
          text: label,
          tone: reason === 'stopped_by_user' ? 'warn' : 'ok',
        },
        liveStatus: '',
      },
      ['run_state', 'ledger', 'messages', 'workspace']
    );
  }

  return resultState;
}

export async function stopCollaborationRun(projectId: string): Promise<CollabRunRecord> {
  stopRequests.add(projectId);
  pauseRequests.add(projectId);
  appendTickerEvent(projectId, 'Stopping review...', 'waiting', {
    key: 'stop-req',
    setLiveStatus: true,
  });

  const controller = activeControllers.get(projectId);
  if (controller && !controller.signal.aborted) {
    controller.abort('stopped');
  }

  const inFlight = activeLoopPromises.get(projectId);
  if (inFlight) {
    await Promise.race([
      inFlight.catch(() => undefined),
      sleep(STOP_WAIT_TIMEOUT_MS),
    ]);
  }

  const state = await getRunState(projectId);
  if (state.status === 'ended' || state.status === 'idle') return state;
  return finalizeRun(
    state,
    'stopped_by_user',
    'Collaboration run was stopped manually by the user.',
    [],
    state.current_round
  );
}

async function clearCollaborationData(
  projectId: string,
  options: { clearMemory?: boolean } = {}
): Promise<void> {
  await db.transaction(
    'rw',
    [db.ledger_items, db.rounds, db.messages, db.model_swaps, db.final_outputs, db.settings],
    async () => {
      await db.ledger_items.where('project_id').equals(projectId).delete();
      await db.rounds.where('project_id').equals(projectId).delete();
      await db.messages
        .where('[project_id+channel]')
        .equals([projectId, 'agent_discussion'])
        .delete();
      await db.model_swaps.where('project_id').equals(projectId).delete();
      await db.final_outputs.where('project_id').equals(projectId).delete();
      await db.settings.delete(collabRunSettingKey(projectId));
      if (options.clearMemory) {
        await db.settings.delete(projectMemorySettingKey(projectId));
      }
    }
  );
  clearProjectRunSnapshot(projectId);
}

/**
 * Resets ONLY this project's collaboration artifacts:
 * ledger_items, rounds, run record, model_swaps, final_outputs, and agent_discussion transcript messages.
 * Preserves project, agents, models, tags, orchestrator chat, files, requirements,
 * and (unless clearMemory is true) cross-run project memory.
 * Refuses while a loop is active in this tab or the project run lock is held elsewhere.
 */
export async function resetCollaboration(
  projectId: string,
  options: { clearMemory?: boolean } = {}
): Promise<void> {
  if (activeLoops.has(projectId) || startingProjects.has(projectId)) {
    throw new Error('Cannot reset collaboration while a run is active. Stop the run first.');
  }
  if (await isRunLockHeldElsewhere(projectId)) {
    throw new Error('This project is already running in another tab.');
  }

  const locked = await withProjectRunLock(projectId, async () => {
    pauseRequests.delete(projectId);
    stopRequests.delete(projectId);
    await clearCollaborationData(projectId, options);
    notifyProjectStoresChanged(projectId, [
      'run_state',
      'rounds',
      'ledger',
      'messages',
      'swaps',
      'final_outputs',
      'workspace',
    ]);
  });

  if (!locked.acquired) {
    throw new Error('This project is already running in another tab.');
  }
}

export async function startCollaborationRun(
  projectId: string,
  options: {
    depth?: CollabDepth;
    minRounds?: number;
    maxRounds: number;
    tokenBudget?: number;
    focusedPassesEnabled?: boolean;
    minRoundsMode?: MinRoundsMode;
    coverageGateEnabled?: boolean;
    requiredLenses?: FocusedPassLens[];
    autoDetectLenses?: boolean;
    testScenario?: CollabTestScenario;
    discardExisting?: boolean;
    /** Optional specific requirements version ID (current, superseded, or draft) for this run. */
    requirementsId?: string;
    /** Must be true (from an explicit user click) when starting from an unapproved draft version. */
    approveDraftOnStart?: boolean;
    /** Whether to inject the project's cross-run rolling brief as non-binding context (defaults true when memory exists). */
    usePriorMemory?: boolean;
    /** Whether bounded live web research is enabled for this run. */
    researchEnabled?: boolean;
    /** Maximum web searches/page fetches allowed across the entire run (1..25). */
    researchMaxPerRun?: number;
    /** Maximum web searches/page fetches allowed per round. */
    researchMaxPerRound?: number;
    /** Whether only research/fact-check roles or all specialists can issue searches. */
    researchRoleMode?: ResearchRoleMode;
  },
  callbacks: RunnerCallbacks = {}
): Promise<CollabRunRecord> {
  if (startingProjects.has(projectId) || activeLoops.has(projectId)) {
    throw new Error('A collaboration run is already active or starting for this project.');
  }
  startingProjects.add(projectId);
  updateProjectRunSnapshot(
    projectId,
    {
      starting: true,
      active: true,
      completionBanner: null,
      liveStatus: 'Starting review...',
      statusState: 'in_progress',
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
    },
    []
  );

  try {
    const locked = await withProjectRunLock(projectId, async () => {
      const existing = await getRunState(projectId);
      if (
        (existing.status === 'running' || existing.status === 'paused') &&
        !options.discardExisting
      ) {
        throw new Error(
          'A collaboration run is already active or paused. Resume it or choose "Discard and start new run".'
        );
      }

      const testMode = await getCollabTestMode();
      const prereq = await evaluateRunPrerequisites(projectId, testMode, options.requirementsId);
      if (!prereq.canStart || !prereq.approvedReq) {
        throw new Error(prereq.reasons.join(' ') || 'Prerequisites are not met.');
      }
      if (prereq.approvedReq.status === 'draft' && !options.approveDraftOnStart) {
        throw new Error(
          `Requirements version v${prereq.approvedReq.version} is a draft. Please approve it explicitly before starting a review.`
        );
      }

      const scenario = testMode ? options.testScenario ?? 'early_exit' : null;
      if (testMode && isFailoverTestScenario(scenario)) {
        const targetSlot =
          scenario === 'orchestrator_failover'
            ? prereq.orchestrator
            : prereq.readyAgents[0];
        const hasBackup =
          targetSlot?.fallback_mode === 'all_models' ||
          (targetSlot?.fallback_model_ids ?? []).length > 0;
        if (!targetSlot?.model_id || !hasBackup) {
          throw new Error(
            'Failover test scenarios require primary and fallback models (or All models auto mode) on the tested slot. Click "Set up failover test models" first.'
          );
        }
        await resetDummyTestModelsIfPresent();
      }

      const chosenDepth: CollabDepth = isCollabDepth(options.depth)
        ? options.depth
        : testMode
          ? DEFAULT_TEST_DEPTH
          : DEFAULT_DEPTH;
      const limits = clampDepthLimits({
        depth: chosenDepth,
        minRounds: options.minRounds,
        maxRounds: options.maxRounds || DEPTH_PRESETS[chosenDepth].maxRounds,
        tokenBudget: options.tokenBudget,
        focusedPassesEnabled: options.focusedPassesEnabled,
        minRoundsMode: options.minRoundsMode,
        coverageGateEnabled: options.coverageGateEnabled,
        requiredLenses: options.requiredLenses,
      });
      const briefText = [
        prereq.approvedReq.content.project_overview?.project_name,
        prereq.approvedReq.content.project_overview?.objective,
        prereq.approvedReq.content.project_overview?.problem,
        prereq.approvedReq.content.project_overview?.intended_outcome,
        prereq.approvedReq.content.final_output?.deliverable,
        ...(prereq.approvedReq.content.functional_requirements ?? []),
        ...(prereq.approvedReq.content.constraints ?? []),
      ]
        .filter(Boolean)
        .join('\n');
      const resolvedLenses = options.autoDetectLenses
        ? resolveEffectiveRequiredLenses({
            depth: limits.depth,
            baseLenses: limits.requiredLenses,
            briefText,
            explicitOverride: Array.isArray(options.requiredLenses),
            autoDetectClaims: true,
            autoDetectConsistency: limits.depth === 'deep',
          })
        : { lenses: limits.requiredLenses, autoAdded: [] as FocusedPassLens[] };
      const clampedMax = limits.maxRounds;
      const existingMemory = await getProjectMemory(projectId);
      const hasMemoryBrief = Boolean(existingMemory?.brief.trim());
      const usePriorMemory =
        options.usePriorMemory !== undefined ? options.usePriorMemory : hasMemoryBrief;
      const priorMemorySnapshot =
        usePriorMemory && hasMemoryBrief ? existingMemory!.brief.trim() : null;
      const researchCfg = clampResearchConfig({
        enabled: options.researchEnabled,
        maxPerRun: options.researchMaxPerRun,
        maxPerRound: options.researchMaxPerRound ?? DEFAULT_RESEARCH_MAX_PER_ROUND,
        roleMode: options.researchRoleMode,
      });

      pauseRequests.delete(projectId);
      stopRequests.delete(projectId);
      await clearCollaborationData(projectId, { clearMemory: false });
      if (prereq.approvedReq.status !== 'approved') {
        prereq.approvedReq = await activateRequirementsVersion(prereq.approvedReq.id, 'user');
      }

      const now = Date.now();
      updateProjectRunSnapshot(
        projectId,
        {
          starting: true,
          active: true,
          completionBanner: null,
          liveStatus: 'Review started',
          statusState: 'in_progress',
          startedAt: now,
          lastActivityAt: now,
          ticker: [],
        },
        []
      );
      await emitStatusAndTicker(projectId, 'Review started...', 'Review started', 'done', callbacks, {
        key: 'kickoff',
        setLiveStatus: true,
      });

      const initialState: CollabRunRecord = withPersistedTicker({
        ...createIdleRunState(projectId),
        status: ENGINE_RUN_STATUS.RUNNING,
        depth: limits.depth,
        min_rounds: limits.minRounds,
        max_rounds: clampedMax,
        engine_rules_version: ENGINE_RULES_VERSION,
        focused_passes_enabled: limits.focusedPassesEnabled,
        min_rounds_mode: limits.minRoundsMode,
        coverage_gate_enabled: limits.coverageGateEnabled,
        required_lenses: resolvedLenses.lenses,
        token_budget: limits.tokenBudget,
        token_budget_warned: false,
        current_round: 0, // Set only when a round is actually created (L-03)
        skipped_agents: prereq.skippedAgents,
        test_mode: testMode,
        test_scenario: testMode ? options.testScenario ?? 'early_exit' : null,
        approved_requirements_id: prereq.approvedReq.id,
        approved_requirements_version: prereq.approvedReq.version,
        use_prior_memory: usePriorMemory,
        prior_memory_snapshot: priorMemorySnapshot,
        research_enabled: researchCfg.enabled,
        research_max_per_run: researchCfg.maxPerRun,
        research_max_per_round: researchCfg.maxPerRound,
        research_searches_used: 0,
        research_role_mode: researchCfg.roleMode,
        research_sources: [],
        tried_failed_models: {},
        interrupted: false,
        started_at: now,
        updated_at: now,
      });

      const depthLabel = DEPTH_PRESETS[limits.depth].label;
      const budgetNote =
        limits.tokenBudget > 0 ? `, token cap ${limits.tokenBudget.toLocaleString('en-US')}` : '';
      const lensNote =
        resolvedLenses.lenses.length > 0
          ? `, lenses: ${resolvedLenses.lenses.join(', ')}${resolvedLenses.autoAdded.length > 0 ? ` (auto-added: ${resolvedLenses.autoAdded.join(', ')})` : ''}`
          : '';
      const researchNote = researchCfg.enabled
        ? `Web research: enabled (cap ${researchCfg.maxPerRun} searches/run, up to ${researchCfg.maxPerRound}/round; scope: ${researchCfg.roleMode === 'all' ? 'all specialists' : 'research & fact-check roles'}).`
        : null;
      const kickoffLines = [
        `Collaboration run started (${depthLabel}: min ${limits.minRounds}, max ${clampedMax} rounds${budgetNote}${lensNote})${testMode ? ` · Developer Test Mode: ${initialState.test_scenario}` : ''}.`,
        `Approved Requirements: v${prereq.approvedReq.version} — ${prereq.approvedReq.content.project_overview.project_name}`,
        `Active agents (fixed order): ${prereq.readyAgents.map((a) => `${a.position}. ${a.name}`).join(', ')}.`,
        ...(researchNote ? [researchNote] : []),
        ...(prereq.skippedAgents.length > 0
          ? [`Skipped agents: ${prereq.skippedAgents.map((s) => `${s.agent_name} (${s.reason})`).join('; ')}.`]
          : []),
        'Rules: Theory and planning only (no code). Fixed-order turns, shared memory (requirements + ledger + rolling summary + structured outputs only), no raw transcript passed to agents.',
      ];
      const kickoffMsg = buildDiscussionEventMessage(
        projectId,
        null,
        'kickoff',
        kickoffLines.join('\n')
      );

      // Write initial run state and kickoff message atomically (H-07)
      await db.transaction('rw', [db.settings, db.messages], async () => {
        await db.settings.put({
          key: collabRunSettingKey(projectId),
          value: JSON.stringify(initialState),
          updated_at: now,
        });
        await putDiscussionMessageInTx(projectId, kickoffMsg);
      });

      await emitStoreUpdate(
        projectId,
        ['run_state', 'rounds', 'ledger', 'messages', 'swaps', 'final_outputs', 'workspace'],
        callbacks
      );

      return runCollaborationLoop(projectId, callbacks);
    });

    if (!locked.acquired) {
      throw new Error('This project is already running in another tab.');
    }
    return locked.value;
  } catch (err) {
    updateProjectRunSnapshot(
      projectId,
      { starting: false, active: activeLoops.has(projectId), liveStatus: '' },
      ['run_state']
    );
    throw err;
  } finally {
    startingProjects.delete(projectId);
    if (!activeLoops.has(projectId)) {
      updateProjectRunSnapshot(projectId, { starting: false, active: false }, []);
    }
  }
}

export async function resumeCollaborationRun(
  projectId: string,
  callbacks: RunnerCallbacks = {}
): Promise<CollabRunRecord> {
  if (startingProjects.has(projectId) || activeLoops.has(projectId)) {
    throw new Error('A collaboration run is already active or starting for this project.');
  }
  startingProjects.add(projectId);
  updateProjectRunSnapshot(
    projectId,
    {
      starting: true,
      active: true,
      completionBanner: null,
      liveStatus: 'Resuming review...',
      statusState: 'in_progress',
      lastActivityAt: Date.now(),
    },
    []
  );

  try {
    const locked = await withProjectRunLock(projectId, async () => {
      const existing = await getRunState(projectId);
      if (existing.status === 'idle' || existing.status === 'ended') {
        return existing;
      }
      hydrateTickerFromRun(projectId, existing.ticker_events);
      pauseRequests.delete(projectId);
      stopRequests.delete(projectId);

      await emitStatusAndTicker(
        projectId,
        'Resuming review...',
        'Resuming review',
        'in_progress',
        callbacks,
        { key: 'resume-req', setLiveStatus: true }
      );

      const next: CollabRunRecord = withPersistedTicker({
        ...existing,
        status: 'running',
        interrupted: false,
        pause_requested: false,
        paused_error: null,
        pending_thrash_swap: null,
      });
      await saveRunState(next);
      markTickerItemState(projectId, 'resume-req', 'done', 'Review resumed');
      await emitStoreUpdate(projectId, ['run_state', 'workspace'], callbacks);
      return runCollaborationLoop(projectId, callbacks);
    });

    if (!locked.acquired) {
      throw new Error('This project is already running in another tab.');
    }
    return locked.value;
  } catch (err) {
    updateProjectRunSnapshot(
      projectId,
      { starting: false, active: activeLoops.has(projectId), liveStatus: '' },
      ['run_state']
    );
    throw err;
  } finally {
    startingProjects.delete(projectId);
    if (!activeLoops.has(projectId)) {
      updateProjectRunSnapshot(projectId, { starting: false, active: false }, []);
    }
  }
}

/**
 * Extends a review that ended at `cap_reached` by adding extra rounds (up to
 * MAX_EXTENDED_ROUNDS_LIMIT), clearing `unresolved` flags on still-open items,
 * and resuming the loop without discarding prior rounds or ledger history.
 */
export async function extendCollaborationRun(
  projectId: string,
  extraRounds: number,
  callbacks: RunnerCallbacks = {}
): Promise<CollabRunRecord> {
  if (startingProjects.has(projectId) || activeLoops.has(projectId)) {
    throw new Error('A collaboration run is already active or starting for this project.');
  }
  const safeExtra = Math.max(
    1,
    Math.min(10, Math.round(Number.isFinite(extraRounds) ? extraRounds : 2))
  );
  startingProjects.add(projectId);
  updateProjectRunSnapshot(
    projectId,
    {
      starting: true,
      active: true,
      completionBanner: null,
      liveStatus: 'Extending review...',
      statusState: 'in_progress',
      lastActivityAt: Date.now(),
    },
    []
  );

  try {
    const locked = await withProjectRunLock(projectId, async () => {
      const existing = await getRunState(projectId);
      if (existing.status !== 'ended' || existing.end_reason !== 'cap_reached') {
        throw new Error('Only a review that hit its round cap can be extended.');
      }
      const nextMax = Math.min(MAX_EXTENDED_ROUNDS_LIMIT, existing.max_rounds + safeExtra);
      const actualAdded = nextMax - existing.max_rounds;
      if (actualAdded <= 0) {
        throw new Error(
          `This review is already at the maximum limit of ${MAX_EXTENDED_ROUNDS_LIMIT} rounds.`
        );
      }

      hydrateTickerFromRun(projectId, existing.ticker_events);
      pauseRequests.delete(projectId);
      stopRequests.delete(projectId);

      await emitStatusAndTicker(
        projectId,
        `Extending review by +${actualAdded} round${actualAdded === 1 ? '' : 's'}...`,
        `Extending review (+${actualAdded} round${actualAdded === 1 ? '' : 's'})`,
        'in_progress',
        callbacks,
        { key: 'extend-req', setLiveStatus: true }
      );

      const now = Date.now();
      const extendMsg = buildDiscussionEventMessage(
        projectId,
        existing.current_round > 0 ? existing.current_round : null,
        null,
        `Extended review by +${actualAdded} round${actualAdded === 1 ? '' : 's'} (new cap: ${nextMax} rounds).`
      );
      const next: CollabRunRecord = withPersistedTicker({
        ...existing,
        status: ENGINE_RUN_STATUS.RUNNING,
        max_rounds: nextMax,
        initial_max_rounds: existing.initial_max_rounds ?? existing.max_rounds,
        round_extensions: [...(existing.round_extensions ?? []), actualAdded],
        end_reason: null,
        end_explanation: null,
        ended_at: null,
        interrupted: false,
        pause_requested: false,
        paused_error: null,
        pending_thrash_swap: null,
        token_budget_warned: Boolean(existing.token_budget_warned),
        updated_at: now,
      });

      await db.transaction('rw', [db.settings, db.ledger_items, db.messages], async () => {
        const ledger = await db.ledger_items
          .where('project_id')
          .equals(projectId)
          .toArray();
        const cleared = ledger
          .filter(
            (item) =>
              item.unresolved === true &&
              (item.status === 'open' ||
                (item.type === 'proposal' && isOpenProposalStatus(item.status)))
          )
          .map((item) => ({ ...item, unresolved: false }));
        if (cleared.length > 0) {
          await db.ledger_items.bulkPut(cleared);
        }
        await db.settings.put({
          key: collabRunSettingKey(projectId),
          value: JSON.stringify(next),
          updated_at: now,
        });
        await putDiscussionMessageInTx(projectId, extendMsg);
      });

      markTickerItemState(
        projectId,
        'extend-req',
        'done',
        `Extended by +${actualAdded} round${actualAdded === 1 ? '' : 's'} (cap: ${nextMax})`
      );
      await emitStoreUpdate(
        projectId,
        ['run_state', 'ledger', 'messages', 'workspace'],
        callbacks
      );
      return runCollaborationLoop(projectId, callbacks);
    });

    if (!locked.acquired) {
      throw new Error('This project is already running in another tab.');
    }
    return locked.value;
  } catch (err) {
    updateProjectRunSnapshot(
      projectId,
      { starting: false, active: activeLoops.has(projectId), liveStatus: '' },
      ['run_state']
    );
    throw err;
  } finally {
    startingProjects.delete(projectId);
    if (!activeLoops.has(projectId)) {
      updateProjectRunSnapshot(projectId, { starting: false, active: false }, []);
    }
  }
}

/**
 * Allows the user to confirm continuing after the thrash guard paused the run.
 * Applies the stored pending_thrash_swap (if the candidate model is still usable
 * and fits the handoff context) before resetting the guard baseline and resuming (M-06).
 */
export async function confirmThrashContinue(
  projectId: string,
  callbacks: RunnerCallbacks = {}
): Promise<CollabRunRecord> {
  if (startingProjects.has(projectId) || activeLoops.has(projectId)) {
    throw new Error('A collaboration run is already active or starting for this project.');
  }
  if (await isRunLockHeldElsewhere(projectId)) {
    throw new Error('This project is already running in another tab.');
  }

  const existing = await getRunState(projectId);
  if (existing.status === 'paused') {
    let nextSwapCount = existing.swap_count ?? 0;
    const pending = existing.pending_thrash_swap;
    let swapSkippedNote: string | null = null;

    if (pending) {
      const targetModel = await db.models.get(pending.to_model_id);
      const minContext = pending.brief?.estimated_tokens ?? 0;
      const targetWin = targetModel ? resolveContextWindow(targetModel, existing.test_mode) : 0;
      const targetBudget = Math.floor(targetWin * 0.8);
      const canApply =
        targetModel &&
        isModelUsable(targetModel) &&
        (existing.test_mode || defaultHasModelKey(targetModel)) &&
        (minContext === 0 || minContext <= targetBudget);

      if (canApply && targetModel) {
        const swapRes = await changeAgentModel(
          pending.agent_id,
          pending.to_model_id,
          pending.reason,
          {
            detail: pending.detail,
            round: pending.round,
            step: pending.step,
            brief: pending.brief,
            allowedRunStatuses: ['paused'],
            incrementRunSwapCount: true,
            buildDiscussionEvent: (swap) => {
              const briefNote = swap.brief
                ? `Handoff brief: ~${formatInt(swap.brief.estimated_tokens)} / ${formatInt(swap.brief.context_window)} tokens${swap.brief.trimmed_sections.length > 0 ? ` (trimmed: ${swap.brief.trimmed_sections.join(', ')})` : ''}.`
                : '';
              const lines = [
                `Model swap confirmed after thrash guard (${swap.reason.replace(/_/g, ' ')}) on ${swap.agent_name}: ${swap.from_model_name} → ${swap.to_model_name}.`,
                ...(swap.detail ? [`Reason: ${swap.detail}`] : []),
                ...(briefNote ? [briefNote] : []),
              ];
              return buildDiscussionEventMessage(
                projectId,
                pending.round,
                'model_swap',
                lines.join('\n'),
                { model_used: swap.to_model_name }
              );
            },
          }
        );
        if (swapRes) {
          nextSwapCount += 1;
          appendTickerEvent(projectId, `Switched to ${targetModel.display_name}`, 'done', {
            setLiveStatus: false,
            changedStores: ['swaps', 'messages', 'run_state'],
          });
        } else {
          swapSkippedNote = `Pending backup "${pending.to_model_name}" could not be applied.`;
          appendTickerEvent(projectId, `Skipped backup ${pending.to_model_name}`, 'problem', {
            setLiveStatus: false,
          });
        }
      } else {
        swapSkippedNote = !targetModel
          ? `Pending backup "${pending.to_model_name}" no longer exists.`
          : !isModelUsable(targetModel)
            ? `Pending backup "${pending.to_model_name}" is no longer usable (${targetModel.status}).`
            : minContext > targetBudget
              ? `Pending backup "${pending.to_model_name}" context window is too small for this turn.`
              : `Pending backup "${pending.to_model_name}" is missing an API key.`;
        appendTickerEvent(projectId, `Skipped backup ${pending.to_model_name}`, 'problem', {
          setLiveStatus: false,
        });
      }
    }

    const fresh = await getRunState(projectId);
    const nextState: CollabRunRecord = withPersistedTicker({
      ...fresh,
      thrash_confirmed_at_count: Math.max(fresh.swap_count ?? 0, nextSwapCount),
      pending_thrash_swap: null,
      paused_error: null,
    });
    if (swapSkippedNote && pending) {
      const skipMsg = buildDiscussionEventMessage(
        projectId,
        pending.round,
        null,
        `Continued after thrash guard without switching ${pending.agent_name} from ${pending.from_model_name}. ${swapSkippedNote}`
      );
      await db.transaction('rw', [db.settings, db.messages], async () => {
        const now = Date.now();
        await db.settings.put({
          key: collabRunSettingKey(projectId),
          value: JSON.stringify({ ...nextState, updated_at: now }),
          updated_at: now,
        });
        await putDiscussionMessageInTx(projectId, skipMsg);
      });
    } else {
      await saveRunState(nextState);
    }
    await emitStoreUpdate(projectId, ['swaps', 'messages', 'run_state', 'workspace'], callbacks);
  }
  return resumeCollaborationRun(projectId, callbacks);
}

async function runCollaborationLoop(
  projectId: string,
  callbacks: RunnerCallbacks
): Promise<CollabRunRecord> {
  if (activeLoops.has(projectId)) {
    return getRunState(projectId);
  }
  const controller = new AbortController();
  activeLoops.add(projectId);
  activeControllers.set(projectId, controller);
  updateProjectRunSnapshot(
    projectId,
    { active: true, starting: false, lastActivityAt: Date.now() },
    ['run_state']
  );

  const loopPromise = executeCollaborationLoop(projectId, controller.signal, callbacks);
  activeLoopPromises.set(projectId, loopPromise);

  try {
    return await loopPromise;
  } finally {
    activeLoops.delete(projectId);
    if (activeControllers.get(projectId) === controller) {
      activeControllers.delete(projectId);
    }
    if (activeLoopPromises.get(projectId) === loopPromise) {
      activeLoopPromises.delete(projectId);
    }
    updateProjectRunSnapshot(
      projectId,
      { active: false, starting: false, liveStatus: '' },
      ['run_state', 'workspace']
    );
    safeCallStatus(callbacks.onStatus, '');
  }
}

async function executeCollaborationLoop(
  projectId: string,
  signal: AbortSignal,
  callbacks: RunnerCallbacks
): Promise<CollabRunRecord> {
  try {
    return await executeCollaborationLoopInner(projectId, signal, callbacks);
  } catch (err) {
    // Top-level safety net (C-02): never leave run stuck in 'running' on unexpected throw
    const message =
      err instanceof Error && err.message
        ? err.message
        : 'An unexpected error interrupted the collaboration run.';
    closeOpenTickerItems(projectId, 'problem', 'interrupted');
    appendTickerEvent(projectId, 'Paused: unexpected error', 'problem', {
      setLiveStatus: false,
    });
    const fresh = await getRunState(projectId).catch(() => createIdleRunState(projectId));
    if (fresh.status === 'running') {
      const paused: CollabRunRecord = withPersistedTicker({
        ...fresh,
        status: 'paused',
        interrupted: false,
        pause_requested: false,
        current_agent_id: null,
        current_agent_name: null,
        paused_error: {
          agent_id: fresh.current_agent_id ?? 'orchestrator',
          agent_name: fresh.current_agent_name ?? 'Orchestrator',
          kind: fresh.current_agent_id ? 'agent' : 'orchestrator',
          model_id: null,
          model_name: 'Engine',
          error_type: 'other',
          message,
          at: Date.now(),
        },
        updated_at: Date.now(),
      });
      await saveRunStateIfRunning(projectId, paused).catch(() => undefined);
      await emitStoreUpdate(projectId, ['run_state', 'workspace'], callbacks);
      return paused;
    }
    await emitStoreUpdate(projectId, ['run_state', 'workspace'], callbacks);
    return fresh;
  }
}

async function executeCollaborationLoopInner(
  projectId: string,
  signal: AbortSignal,
  callbacks: RunnerCallbacks
): Promise<CollabRunRecord> {
  let researchBreakerErrors = 0;
  while (true) {
    let state = await getRunState(projectId);
    if (signal.aborted || stopRequests.has(projectId) || state.status !== 'running') {
      return state;
    }

    if (pauseRequests.has(projectId) || state.pause_requested) {
      pauseRequests.delete(projectId);
      closeOpenTickerItems(projectId, 'problem', 'interrupted');
      appendTickerEvent(projectId, 'Review paused', 'done', {
        key: 'pause-req',
        setLiveStatus: false,
      });
      state = withPersistedTicker({
        ...state,
        status: 'paused',
        interrupted: false,
        pause_requested: false,
        current_agent_id: null,
        current_agent_name: null,
      });
      const discarded = await saveRunStateIfRunning(projectId, state);
      if (discarded) return discarded;
      await emitStoreUpdate(projectId, ['run_state', 'workspace'], callbacks);
      return state;
    }

      const [tags, agentRulesRaw, orchestratorPromptRaw, agents, models, allRounds, approvedReq] =
        await Promise.all([
          db.tags.toArray(),
          getSetting(SETTING_KEYS.AGENT_RULES),
          getSetting(SETTING_KEYS.ORCHESTRATOR_PROMPT),
          db.agents.where('project_id').equals(projectId).toArray(),
          db.models.toArray(),
          listRounds(projectId),
          state.approved_requirements_id
            ? db.requirements
                .get(state.approved_requirements_id)
                .then((rec) => (rec && rec.project_id === projectId ? rec : undefined))
            : getLatestApprovedRequirements(projectId),
        ]);

      if (!approvedReq) {
        appendTickerEvent(projectId, 'Paused: requirements missing', 'problem', {
          setLiveStatus: false,
        });
        state = withPersistedTicker({
          ...state,
          status: 'paused',
          paused_error: {
            agent_id: 'orchestrator',
            agent_name: 'Orchestrator',
            kind: 'orchestrator',
            model_id: null,
            model_name: 'None',
            error_type: 'bad_request',
            message: 'Approved requirements record could not be found.',
            at: Date.now(),
          },
        });
        const discarded = await saveRunStateIfRunning(projectId, state);
        if (discarded) return discarded;
        await emitStoreUpdate(projectId, ['run_state', 'workspace'], callbacks);
        return state;
      }

      const tagsById = new Map<string, TagRecord>(tags.map((t) => [t.id, t]));
      const modelsById = new Map<string, ModelRecord>(models.map((m) => [m.id, m]));
      const agentsById = new Map<string, AgentRecord>(agents.map((a) => [a.id, a]));
      const orchestrator = agents.find((a) => a.kind === 'orchestrator');
      const orderedSpecialists = agents
        .filter((a) => a.kind === 'agent' && a.primary_tag)
        .sort((a, b) => a.position - b.position);

      const readyAgents = state.test_mode
        ? orderedSpecialists
        : orderedSpecialists.filter(
            (a) =>
              isAgentModelReady(a, models, Date.now(), {
                hasModelKey: defaultHasModelKey,
                runFailedModels: state.tried_failed_models ?? undefined,
              }).ready
          );

      const orchReady =
        Boolean(orchestrator) &&
        (state.test_mode ||
          isAgentModelReady(orchestrator!, models, Date.now(), {
            hasModelKey: defaultHasModelKey,
            runFailedModels: state.tried_failed_models ?? undefined,
          }).ready);

      if (!orchestrator || !orchReady || readyAgents.length < 2) {
        const msg = !orchestrator
          ? 'An orchestrator slot is required to continue.'
          : !orchReady
            ? 'The orchestrator has no usable primary or backup model available.'
            : 'At least 2 agents with primary tags (and usable primary or backup models in live mode) plus an orchestrator are required to continue.';
        appendTickerEvent(projectId, 'Paused: need ready models', 'problem', {
          setLiveStatus: false,
        });
        state = withPersistedTicker({
          ...state,
          status: 'paused',
          paused_error: {
            agent_id: orchestrator?.id ?? 'orchestrator',
            agent_name: orchestrator?.name ?? 'Orchestrator',
            kind: 'orchestrator',
            model_id: orchestrator?.model_id ?? null,
            model_name: 'Unassigned',
            error_type: 'bad_request',
            message: msg,
            at: Date.now(),
          },
        });
        const discarded = await saveRunStateIfRunning(projectId, state);
        if (discarded) return discarded;
        await emitStoreUpdate(projectId, ['run_state', 'workspace'], callbacks);
        return state;
      }

      // Find in-progress round or create the next round
      let round = allRounds.find((r) => r.status === 'in_progress') ?? null;
      if (!round) {
        const nextNum =
          allRounds.reduce((max, r) => Math.max(max, r.number), 0) + 1;
        round = {
          id: `${projectId}:r${nextNum}`,
          project_id: projectId,
          number: nextNum,
          summary: '',
          outcome: null,
          status: ENGINE_ROUND_STATUS.IN_PROGRESS,
          step: 'agent_turns',
          kind: 'normal',
          end_reason: null,
          max_rounds: state.max_rounds,
          skipped_agents: state.skipped_agents,
          next_agent_position: readyAgents[0]?.position ?? 1,
          agent_outputs: [],
          new_objection_severities: [],
          started_at: Date.now(),
          completed_at: null,
        };
        let roundDiscarded: CollabRunRecord | null = null;
        await db.transaction('rw', [db.rounds, db.settings], async () => {
          const freshRaw = await db.settings.get(collabRunSettingKey(projectId));
          const fresh = parseStoredRunState(projectId, freshRaw?.value);
          if (!fresh || fresh.status !== 'running' || stopRequests.has(projectId)) {
            roundDiscarded = fresh ?? createIdleRunState(projectId);
            return;
          }
          appendTickerEvent(projectId, `Round ${nextNum} started`, 'done', {
            key: `round-start-${nextNum}`,
            setLiveStatus: true,
          });
          await db.rounds.put(round!);
          state = withPersistedTicker({ ...state, current_round: nextNum });
          const now = Date.now();
          await db.settings.put({
            key: collabRunSettingKey(projectId),
            value: JSON.stringify({ ...state, updated_at: now }),
            updated_at: now,
          });
        });
        if (roundDiscarded) return roundDiscarded;
        safeCallStatus(callbacks.onStatus, `Round ${nextNum} started`);
        await emitStoreUpdate(projectId, ['rounds', 'run_state'], callbacks);
      }

      const prevRound = allRounds.find((r) => r.number === round!.number - 1) ?? null;
      const prevNormalRound =
        [...allRounds]
          .filter((r) => r.number < round!.number && r.kind !== 'focused')
          .sort((a, b) => b.number - a.number)[0] ?? null;
      const prevSummary = prevRound?.summary?.trim()
        ? prevRound.summary
        : prevNormalRound?.summary ?? '';
      const carriedFocusDirective =
        prevRound?.focus_directive ?? prevNormalRound?.focus_directive ?? null;

      // STEP 1 (agent_turns) & STEP 1b (cross_review): sequential turns in fixed position order
      if (round.step === 'agent_turns' || round.step === 'cross_review') {
        const isCrossReview = round.step === 'cross_review';
        const phaseOutputs = isCrossReview
          ? (round.cross_review_outputs ?? [])
          : round.agent_outputs;
        const completedAgentIds = new Set(phaseOutputs.map((o) => o.agent_id));

        for (let idx = 0; idx < readyAgents.length; idx += 1) {
          const agent = readyAgents[idx];
          if (completedAgentIds.has(agent.id)) continue;

          // Check pause request BEFORE starting next turn
          if (pauseRequests.has(projectId)) {
            pauseRequests.delete(projectId);
            appendTickerEvent(projectId, 'Review paused', 'done', {
              key: 'pause-req',
              setLiveStatus: false,
            });
            state = withPersistedTicker({
              ...state,
              status: 'paused',
              interrupted: false,
              pause_requested: false,
              current_agent_id: null,
              current_agent_name: null,
            });
            const discarded = await saveRunStateIfRunning(projectId, state);
            if (discarded) return discarded;
            await emitStoreUpdate(projectId, ['run_state', 'workspace'], callbacks);
            return state;
          }

          const latestState = await getRunState(projectId);
          if (signal.aborted || stopRequests.has(projectId) || latestState.status !== 'running') {
            return latestState;
          }

          const ledger = await listLedgerItems(projectId);
          const model = agent.model_id ? modelsById.get(agent.model_id) : undefined;
          const contextWindow = resolveContextWindow(model, state.test_mode);

          const turnKey = isCrossReview
            ? `cross-r${round.number}-${agent.id}`
            : `turn-r${round.number}-${agent.id}`;
          await emitStatusAndTicker(
            projectId,
            isCrossReview
              ? `Round ${round.number}/${state.max_rounds} · ${agent.name} cross-reviewing...`
              : `Round ${round.number}/${state.max_rounds} · ${agent.name} thinking...`,
            isCrossReview
              ? `Round ${round.number}: cross-review (${agent.name})`
              : `${agent.name} reviewing...`,
            'in_progress',
            callbacks,
            { key: turnKey, setLiveStatus: true }
          );

          state = withPersistedTicker({
            ...latestState,
            current_round: round.number,
            current_agent_id: agent.id,
            current_agent_name: agent.name,
          });
          const setAgentDiscarded = await saveRunStateIfRunning(projectId, state);
          if (setAgentDiscarded) return setAgentDiscarded;
          await emitStoreUpdate(projectId, ['run_state'], callbacks);

          const ownPreviousOutputs = collectAgentOwnOutputs(allRounds, round, agent.id, isCrossReview);
          const useFailoverStandIn =
            state.test_mode && isFailoverTestScenario(state.test_scenario);
          const runResearchEnabled =
            Boolean(state.research_enabled) && !state.research_disabled_reason;
          const agentCanResearch =
            runResearchEnabled &&
            isAgentResearchAllowed(agent, state.research_role_mode ?? 'tagged', readyAgents);
          let turnResearchBudget = agentCanResearch
            ? getRemainingResearchBudget({
                enabled: runResearchEnabled,
                maxPerRun: state.research_max_per_run,
                maxPerRound: state.research_max_per_round,
                searchesUsedInRun: state.research_searches_used ?? 0,
                searchesUsedInRound: countRoundResearchSearchesUsed(round),
              })
            : 0;
          let turnNoSourcesRetrieved = false;

          let rawText = '';
          let tokensIn = 0;
          let tokensOut = 0;
          let tokensThinking = 0;
          let latencyMs = 0;
          let modelUsedLabel = '';
          let activeAgent = agent;
          let activeModel: ModelRecord | null = model ?? null;
          let activeMessages: ProviderMessage[] = [];
          let activeContextWindow = contextWindow;

          const buildForModel = (
            targetModel: ModelRecord | null,
            handoff: CallAgentModelHandoff | null
          ) => {
            const win = resolveContextWindow(targetModel, state.test_mode && !useFailoverStandIn);
            const built = buildAgentTurnContext({
              agent: activeAgent,
              tagsById,
              agentRules: agentRulesRaw ?? DEFAULT_AGENT_RULES,
              approvedReq,
              ledger,
              latestSummary: prevSummary,
              previousRoundOutputs: prevRound?.agent_outputs ?? [],
              previousRoundCrossReviewOutputs: prevRound?.cross_review_outputs ?? [],
              agentHistoryOutputs: collectAgentAllValidOutputs(
                allRounds,
                round!,
                activeAgent.id,
                isCrossReview
              ),
              currentRoundOutputs: round!.agent_outputs,
              roundNumber: round!.number,
              maxRounds: state.max_rounds,
              contextWindow: win,
              phase: isCrossReview ? 'cross_review' : 'agent_turn',
              focusDirective: carriedFocusDirective,
              priorRunMemory: state.use_prior_memory ? (state.prior_memory_snapshot ?? null) : null,
              researchEnabled: runResearchEnabled,
              agentCanResearch: agentCanResearch && turnResearchBudget > 0,
              researchBudgetRemaining: turnResearchBudget,
              researchSources: state.research_sources ?? [],
              ...(turnNoSourcesRetrieved ? { researchNoSourcesRetrieved: true } : {}),
              handoff: handoff
                ? {
                    previousModelName: handoff.fromModelName,
                    step: 'agent_turn',
                    agentOwnOutputs: ownPreviousOutputs,
                  }
                : null,
            });
            if (!built.ok) {
              return { ok: false as const, error: built.error };
            }
            return {
              ok: true as const,
              messages: built.messages,
              contextWindow: win,
              brief: {
                estimated_tokens: built.trim.estimatedTokens,
                context_window: built.trim.contextWindow,
                trimmed_sections: built.trim.trimmedSections,
              },
            };
          };

          if (state.test_mode && !useFailoverStandIn) {
            const built = buildForModel(model ?? null, null);
            if (!built.ok) {
              markTickerItemState(projectId, turnKey, 'problem', `${agent.name} paused`);
              state = withPersistedTicker({
                ...state,
                status: 'paused',
                paused_error: {
                  agent_id: agent.id,
                  agent_name: agent.name,
                  kind: 'agent',
                  model_id: model?.id ?? null,
                  model_name: model?.display_name ?? 'Unassigned',
                  error_type: 'bad_request',
                  message: built.error,
                  at: Date.now(),
                },
              });
              const discarded = await saveRunStateIfRunning(projectId, state);
              if (discarded) return discarded;
              await emitStoreUpdate(projectId, ['run_state', 'workspace'], callbacks);
              return state;
            }
            activeMessages = built.messages;
            activeContextWindow = built.contextWindow;

            const slept = await sleepAbortable(80, signal);
            if (!slept || stopRequests.has(projectId)) return getRunState(projectId);
            const simulated = generateTestAgentResponse({
              scenario: state.test_scenario ?? 'early_exit',
              roundNumber: round.number,
              agent,
              agentIndex: idx,
              ledger,
              phase: isCrossReview ? 'cross_review' : 'agent_turn',
              researchEnabled: runResearchEnabled,
              canResearch: agentCanResearch && turnResearchBudget > 0,
              hasResearchSources: (state.research_sources?.length ?? 0) > 0,
            });
            rawText = simulated.rawText;
            tokensIn = simulated.tokensIn;
            tokensOut = simulated.tokensOut;
            latencyMs = simulated.latencyMs;
            modelUsedLabel = `Test Stand-In (${state.test_scenario ?? 'early_exit'})`;

            const firstCheck = parseAndValidateAgentTurn(rawText, {
              allowSignOff: isCrossReview,
              allowResearchRequests: turnResearchBudget > 0,
            });
            if (
              turnResearchBudget > 0 &&
              firstCheck.ok &&
              firstCheck.output.research_requests &&
              firstCheck.output.research_requests.length > 0
            ) {
              const hopRes = await executeTurnResearchHop({
                projectId,
                agent,
                round: round!,
                state,
                step: isCrossReview ? 'cross_review' : 'agent_turns',
                requests: firstCheck.output.research_requests,
                remainingBudget: turnResearchBudget,
                priorBreakerErrorCount: researchBreakerErrors,
                testMode: true,
                signal,
                callbacks,
              });
              if (hopRes.discardedState) return hopRes.discardedState;
              researchBreakerErrors += hopRes.breakerErrorsDelta;
              round = hopRes.round;
              state = hopRes.state;
              turnResearchBudget = 0;

              const sleptFollowUp = await sleepAbortable(60, signal);
              if (!sleptFollowUp || stopRequests.has(projectId)) return getRunState(projectId);
              const followUp = generateTestAgentResponse({
                scenario: state.test_scenario ?? 'early_exit',
                roundNumber: round.number,
                agent,
                agentIndex: idx,
                ledger,
                phase: isCrossReview ? 'cross_review' : 'agent_turn',
                researchEnabled: runResearchEnabled,
                canResearch: false,
                hasResearchSources: (state.research_sources?.length ?? 0) > 0,
              });
              rawText = followUp.rawText;
              tokensIn += followUp.tokensIn;
              tokensOut += followUp.tokensOut;
              latencyMs += followUp.latencyMs;
            }
          } else {
            const canSwapGuard = async () => {
              if (signal.aborted || stopRequests.has(projectId)) return false;
              const fresh = await getRunState(projectId);
              return fresh.status === 'running';
            };
            const getSwapState = async () => {
              const fresh = await getRunState(projectId);
              return {
                swapCount: fresh.swap_count ?? 0,
                confirmedAtCount: fresh.thrash_confirmed_at_count ?? 0,
              };
            };
            const invokeModel: CallAgentModelDeps['invokeModel'] =
              useFailoverStandIn && isFailoverTestScenario(state.test_scenario)
                ? makeTestFailoverInvokeModel({
                    scenario: state.test_scenario,
                    roundNumber: round.number,
                    step: 'agent_turn',
                    agent,
                    agentIndex: idx,
                    initialModelId: model?.id ?? null,
                    ledger,
                    roundOutputs: round.agent_outputs,
                    crossReviewOutputs: round.cross_review_outputs,
                    phase: isCrossReview ? 'cross_review' : 'agent_turn',
                    signal,
                  })
                : callModel;

            let tokenBreakdown: ModelTokenBreakdownEntry[] = [];
            let wasTruncated = false;
            let thoughtOnly = false;
            let lastBudgetUsed = 0;
            let lastTokensOut = 0;
            let lastTokensThinking = 0;
            let repairInfo: RepairRetryInfo | null = null;

            const makeCommonCallOpts = (
              targetAgent: AgentRecord,
              targetModel: ModelRecord | null,
              maxTok: number,
              thinkingEffort?: import('@/providers/types').ThinkingEffort,
              disableFailover = false
            ) => ({
              agent: targetAgent,
              initialModel: targetModel,
              round: round!.number,
              step: 'agent_turn' as const,
              temperature: 0.3,
              maxTokens: resolveOutputMaxTokens(maxTok, targetModel),
              ...(thinkingEffort ? { thinkingEffort } : {}),
              ...(disableFailover ? { disableFailover: true } : {}),
              signal,
              onStatus: (msg: string) => {
                updateProjectRunSnapshot(projectId, { liveStatus: msg, lastActivityAt: Date.now() }, []);
                safeCallStatus(callbacks.onStatus, msg);
              },
              onTicker: (label: string, tState: import('@/db/types').CollabTickerState, opts?: { key?: string; setLiveStatus?: boolean }) => {
                appendTickerEvent(projectId, label, tState, opts);
              },
              buildRequest: (m: ModelRecord, handoff: CallAgentModelHandoff | null) => {
                const b = buildForModel(m, handoff);
                if (b.ok) {
                  activeMessages = b.messages;
                  activeContextWindow = b.contextWindow;
                }
                return b;
              },
              getMinimumContextTokens: (handoff: CallAgentModelHandoff) =>
                computeMinimumHandoffTokens({
                  agent: activeAgent,
                  tagsById,
                  agentRules: agentRulesRaw ?? DEFAULT_AGENT_RULES,
                  approvedReq,
                  ledger,
                  latestSummary: prevSummary,
                  previousRoundOutputs: prevRound?.agent_outputs ?? [],
                  previousRoundCrossReviewOutputs: prevRound?.cross_review_outputs ?? [],
                  agentHistoryOutputs: collectAgentAllValidOutputs(
                    allRounds,
                    round!,
                    activeAgent.id,
                    isCrossReview
                  ),
                  currentRoundOutputs: round!.agent_outputs,
                  roundNumber: round!.number,
                  maxRounds: state.max_rounds,
                  phase: isCrossReview ? 'cross_review' : 'agent_turn',
                  focusDirective: carriedFocusDirective,
                  researchEnabled: runResearchEnabled,
                  agentCanResearch: agentCanResearch && turnResearchBudget > 0,
                  researchBudgetRemaining: turnResearchBudget,
                  researchSources: state.research_sources ?? [],
                  handoff: {
                    previousModelName: handoff.fromModelName,
                    step: 'agent_turn',
                    agentOwnOutputs: ownPreviousOutputs,
                  },
                }),
              canSwapGuard: disableFailover ? undefined : canSwapGuard,
              getSwapState: disableFailover ? undefined : getSwapState,
              getRunFailedModels: disableFailover
                ? undefined
                : async () => (await getRunState(projectId)).tried_failed_models ?? {},
              onModelFailedInRun: disableFailover
                ? undefined
                : (mId: string, entry: RunFailedModelEntry) =>
                    recordFailedModelInRun(projectId, mId, entry),
              onSwap: async (event: Parameters<NonNullable<Parameters<typeof callAgentModel>[0]['onSwap']>>[0]) => {
                modelsById.set(event.toModel.id, event.toModel);
                activeAgent = event.swap.agent_id === activeAgent.id
                  ? { ...activeAgent, model_id: event.toModel.id }
                  : activeAgent;
                agentsById.set(activeAgent.id, activeAgent);
                const next = await handleRunModelSwap(projectId, round!.number, 'agent_turn', event, callbacks);
                if (next) state = { ...state, swap_count: next.swap_count, last_swap_notice: next.last_swap_notice };
              },
              deps: {
                invokeModel,
                hasModelKey: defaultHasModelKey,
                commitSwap: makeCommitRunModelSwap(projectId, round!.number, 'agent_turn'),
                sleep: sleepAbortable,
              },
            });

            const runLiveTurnAttempt = async (allowResearchRequestsPass: boolean) => {
              const retryRes = await executeWithTruncationRetries({
                stepKind: 'agent_turn',
                stepLabel: isCrossReview ? `${agent.name} cross-review` : `${agent.name} turn`,
                agent: activeAgent,
                initialModel: activeModel,
                allowRetries: !state.test_mode,
                isAborted: () => Boolean(signal.aborted || stopRequests.has(projectId)),
                onStatus: (msg) => {
                  updateProjectRunSnapshot(projectId, { liveStatus: msg, lastActivityAt: Date.now() }, []);
                  safeCallStatus(callbacks.onStatus, msg);
                },
                onTicker: (label, tState, opts) => {
                  appendTickerEvent(projectId, label, tState, opts);
                },
                tickerKey: `trunc-r${round!.number}-${agent.id}${allowResearchRequestsPass ? '' : '-followup'}`,
                invokeAttempt: async ({ agent: attemptAgent, model: attemptModel, maxTokens, thinkingEffort, disableFailover }) =>
                  callAgentModel(
                    makeCommonCallOpts(attemptAgent, attemptModel, maxTokens, thinkingEffort, disableFailover)
                  ),
              });
              return { retryRes, allowResearchRequestsPass };
            };

            const firstPassOutcome = await runLiveTurnAttempt(turnResearchBudget > 0);
            if (firstPassOutcome.retryRes.kind === 'aborted' || signal.aborted || stopRequests.has(projectId)) {
              return getRunState(projectId);
            }
            if (firstPassOutcome.retryRes.kind === 'error') {
              return pauseRunForWrapperResult(projectId, state, activeAgent, firstPassOutcome.retryRes.failure, callbacks, {
                in: tokensIn + firstPassOutcome.retryRes.tokensIn,
                out: tokensOut + firstPassOutcome.retryRes.tokensOut,
                thinking: tokensThinking + firstPassOutcome.retryRes.tokensThinking,
              });
            }

            const turnRetryRes = firstPassOutcome.retryRes;

            activeAgent = turnRetryRes.agent;
            activeModel = turnRetryRes.model;
            agentsById.set(activeAgent.id, activeAgent);
            rawText = turnRetryRes.rawText;
            tokensIn = turnRetryRes.tokensIn;
            tokensOut = turnRetryRes.tokensOut;
            tokensThinking = turnRetryRes.tokensThinking;
            latencyMs = turnRetryRes.latencyMs;
            modelUsedLabel = turnRetryRes.modelUsedLabel;
            wasTruncated = turnRetryRes.wasTruncated;
            thoughtOnly = turnRetryRes.thoughtOnly;
            lastBudgetUsed = turnRetryRes.budgetUsed;
            lastTokensOut = turnRetryRes.lastTokensOut;
            lastTokensThinking = turnRetryRes.lastTokensThinking;
            tokenBreakdown = turnRetryRes.tokenBreakdown;

            if (signal.aborted || stopRequests.has(projectId)) {
              return getRunState(projectId);
            }

            const firstPassTurn = isCrossReview
              ? round.agent_outputs.find((o) => o.agent_id === agent.id) ?? null
              : null;
            const duplicateCopyError =
              'Cross-review output is identical to your first-pass output for this round. You must independently respond to the other agents\' points from this round (referencing specific ledger IDs or agent names/IDs) and include your "sign_off" verdict ("approve" | "object").';
            const emptyTurnError =
              'Response contained no content (all arrays empty: agreements, objections, proposals, position_changes). State your position on at least one open item or add a suggestion.';

            const ownOpenObjectionIds = isCrossReview
              ? ledger
                  .filter(
                    (item) =>
                      item.type === 'objection' &&
                      item.status === 'open' &&
                      item.author_agent === agent.id
                  )
                  .map((item) => item.id)
              : undefined;

            // Strict validation + ONE controlled repair retry (never run JSON repair on truncated/thought-only replies)
            const validateAndMaybeRepair = async (allowResearchRequestsPass: boolean) => {
              let isDup =
                isCrossReview && isIdenticalCrossReviewCopy(rawText, firstPassTurn);
              let isEmp = false;
              let val = parseAndValidateAgentTurn(rawText, {
                allowSignOff: isCrossReview,
                ownOpenObjectionIds,
                allowResearchRequests: allowResearchRequestsPass,
              });
              if (val.ok && isDup) {
                val = { ok: false, errors: [duplicateCopyError] };
              } else if (
                val.ok &&
                isEmptyAgentTurn(val.output, {
                  allowResearchRequestOnly: allowResearchRequestsPass,
                })
              ) {
                isEmp = true;
                val = { ok: false, errors: [emptyTurnError] };
              }
              if (!val.ok && !state.test_mode && activeModel && !wasTruncated && !thoughtOnly) {
                const originalModelLabel = modelUsedLabel;
                await emitStatusAndTicker(
                  projectId,
                  `Round ${round!.number}/${state.max_rounds} · Repairing ${agent.name} ${isCrossReview ? 'cross-review ' : ''}JSON output...`,
                  `Repairing ${agent.name} ${isCrossReview ? 'cross-review' : 'reply'}`,
                  'waiting',
                  callbacks,
                  {
                    key: isCrossReview
                      ? `repair-cross-r${round!.number}-${agent.id}${allowResearchRequestsPass ? '' : '-followup'}`
                      : `repair-r${round!.number}-${agent.id}${allowResearchRequestsPass ? '' : '-followup'}`,
                    setLiveStatus: true,
                  }
                );
                const repairHeader = [
                  wrapUntrustedData('JSON Schema Validation Errors', `- ${val.errors.join('\n- ')}`),
                  '',
                  isEmp
                    ? isCrossReview
                      ? 'Your previous response was empty. State your position on at least one open item or add a suggestion, include your "sign_off": { "verdict": "approve" | "object", "note": "..." }, and return ONLY valid JSON (no prose, no markdown fences).'
                      : 'Your previous response was empty. State your position on at least one open item or add a suggestion, and return ONLY valid JSON matching the Collaboration Protocol schema (no prose, no markdown fences).'
                    : isCrossReview
                      ? isDup
                        ? 'Your previous cross-review output copied your first-pass output verbatim. Respond directly to the OTHER agents\' points in this round (referencing specific ledger IDs or agent names/IDs), include your "sign_off": { "verdict": "approve" | "object", "note": "..." }, and return ONLY valid JSON (no prose, no markdown fences).'
                        : 'Return ONLY corrected valid JSON matching the Collaboration Protocol and Cross-Review Protocol schema (including optional "sign_off": { "verdict": "approve" | "object", "note": "..." }; no prose, no markdown fences).'
                      : 'Return ONLY corrected valid JSON matching the Collaboration Protocol schema (no prose, no markdown fences).',
                  '',
                ].join('\n');
                const repairBudget =
                  activeModel.provider_type === 'gemini'
                    ? resolveOutputMaxTokens(GEMINI_AGENT_TURN_MAX_TOKENS, activeModel)
                    : getEscalatedOutputMaxTokens(1_800, 1, activeModel);
                const repairRes = await callAgentModel({
                  agent: activeAgent,
                  initialModel: activeModel,
                  round: round!.number,
                  step: 'agent_turn',
                  temperature: 0,
                  maxTokens: repairBudget,
                  thinkingEffort: getThinkingEffortForAttempt(
                    activeModel.provider_type,
                    activeModel.model_id,
                    0
                  ),
                  signal,
                  onStatus: (msg) => {
                    updateProjectRunSnapshot(projectId, { liveStatus: msg, lastActivityAt: Date.now() }, []);
                    safeCallStatus(callbacks.onStatus, msg);
                  },
                  onTicker: (label, tState, opts) => {
                    appendTickerEvent(projectId, label, tState, opts);
                  },
                  buildRequest: (targetModel, handoff) => {
                    const win = resolveContextWindow(targetModel, false);
                    const sys = activeMessages[0]?.content ?? '';
                    const handoffPrefix = handoff
                      ? `Handoff notice: taking over ${activeAgent.name} from ${handoff.fromModelName} to repair round ${round!.number} output.\n\n`
                      : '';
                    const includeTurnContext = isDup || isEmp;
                    const peerContextSuffix =
                      includeTurnContext && activeMessages[1]?.content
                        ? `${activeMessages[1].content}\n\n`
                        : '';
                    const fixedPrefix = `${handoffPrefix}${repairHeader}${peerContextSuffix}`;
                    const maxRawChars = computeRepairRawCharLimit(win, sys, fixedPrefix);
                    const wrappedRaw = wrapUntrustedData('Previous Output', rawText.slice(0, maxRawChars));
                    return {
                      ok: true as const,
                      messages: [
                        activeMessages[0],
                        {
                          role: 'user',
                          content: `${fixedPrefix}${wrappedRaw}`,
                        },
                      ],
                      brief: {
                        estimated_tokens: Math.ceil((sys.length + fixedPrefix.length + wrappedRaw.length) / 4),
                        context_window: win,
                        trimmed_sections: rawText.length > maxRawChars ? ['truncated raw output quote'] : [],
                      },
                    };
                  },
                  getMinimumContextTokens: () =>
                    Math.ceil(
                      ((activeMessages[0]?.content ?? '').length +
                        repairHeader.length +
                        (isDup || isEmp ? (activeMessages[1]?.content ?? '').length : 0) +
                        256) /
                        4
                    ),
                  canSwapGuard: async () => {
                    if (signal.aborted || stopRequests.has(projectId)) return false;
                    const fresh = await getRunState(projectId);
                    return fresh.status === 'running';
                  },
                  getSwapState: async () => {
                    const fresh = await getRunState(projectId);
                    return {
                      swapCount: fresh.swap_count ?? 0,
                      confirmedAtCount: fresh.thrash_confirmed_at_count ?? 0,
                    };
                  },
                  getRunFailedModels: async () => (await getRunState(projectId)).tried_failed_models ?? {},
                  onModelFailedInRun: (mId, entry) => recordFailedModelInRun(projectId, mId, entry),
                  onSwap: async (event) => {
                    modelsById.set(event.toModel.id, event.toModel);
                    activeAgent = { ...activeAgent, model_id: event.toModel.id };
                    agentsById.set(activeAgent.id, activeAgent);
                    const next = await handleRunModelSwap(projectId, round!.number, 'agent_turn', event, callbacks);
                    if (next) state = { ...state, swap_count: next.swap_count, last_swap_notice: next.last_swap_notice };
                  },
                  deps: {
                    hasModelKey: defaultHasModelKey,
                    commitSwap: makeCommitRunModelSwap(projectId, round!.number, 'agent_turn'),
                    sleep: sleepAbortable,
                  },
                });
                if (repairRes.kind === 'aborted' || signal.aborted || stopRequests.has(projectId)) {
                  return { kind: 'aborted' as const, state: await getRunState(projectId) };
                }
                if (repairRes.kind !== 'ok') {
                  return {
                    kind: 'paused' as const,
                    state: await pauseRunForWrapperResult(projectId, state, activeAgent, repairRes, callbacks, {
                      in: tokensIn,
                      out: tokensOut,
                      thinking: tokensThinking,
                    }),
                  };
                }
                const repThinking = repairRes.result.usage.thinkingTokens ?? 0;
                rawText = repairRes.result.text;
                tokensIn += repairRes.result.usage.inputTokens;
                tokensOut += repairRes.result.usage.outputTokens;
                tokensThinking += repThinking;
                lastTokensOut = repairRes.result.usage.outputTokens;
                lastTokensThinking = repThinking;
                lastBudgetUsed = repairBudget;
                latencyMs += repairRes.result.latencyMs;
                modelUsedLabel = repairRes.result.modelDisplayName;
                wasTruncated = Boolean(repairRes.result.truncated);
                repairInfo = {
                  original_model: originalModelLabel,
                  repair_model: repairRes.result.modelDisplayName,
                  reason: wasTruncated ? 'truncated' : 'invalid_json',
                };
                appendTokenBreakdown(
                  tokenBreakdown,
                  repairRes.result.modelDisplayName,
                  repairRes.result.usage.inputTokens,
                  repairRes.result.usage.outputTokens,
                  'repair',
                  repThinking
                );
                activeContextWindow = resolveContextWindow(repairRes.model, false);
                isDup =
                  isCrossReview && isIdenticalCrossReviewCopy(rawText, firstPassTurn);
                val = parseAndValidateAgentTurn(rawText, {
                  allowSignOff: isCrossReview,
                  ownOpenObjectionIds,
                  allowResearchRequests: allowResearchRequestsPass,
                });
                if (val.ok && isDup) {
                  val = { ok: false, errors: [duplicateCopyError] };
                } else if (
                  val.ok &&
                  isEmptyAgentTurn(val.output, {
                    allowResearchRequestOnly: allowResearchRequestsPass,
                  })
                ) {
                  val = { ok: false, errors: [emptyTurnError] };
                }
              }
              return { kind: 'done' as const, validation: val };
            };

            const valOutcome1 = await validateAndMaybeRepair(turnResearchBudget > 0);
            if (valOutcome1.kind !== 'done') return valOutcome1.state;
            let validation = valOutcome1.validation;

            if (
              turnResearchBudget > 0 &&
              validation.ok &&
              validation.output.research_requests &&
              validation.output.research_requests.length > 0
            ) {
              const hopRes = await executeTurnResearchHop({
                projectId,
                agent: activeAgent,
                round: round!,
                state,
                step: isCrossReview ? 'cross_review' : 'agent_turns',
                requests: validation.output.research_requests,
                remainingBudget: turnResearchBudget,
                priorBreakerErrorCount: researchBreakerErrors,
                testMode: Boolean(useFailoverStandIn),
                signal,
                callbacks,
              });
              if (hopRes.discardedState) return hopRes.discardedState;
              if (signal.aborted || stopRequests.has(projectId)) return getRunState(projectId);
              researchBreakerErrors += hopRes.breakerErrorsDelta;
              round = hopRes.round;
              state = hopRes.state;
              turnResearchBudget = 0;

              const shouldSkipFollowUp =
                hopRes.allFailed && !isResearchRequestOnlyTurn(validation.output);
              if (!shouldSkipFollowUp) {
                if (hopRes.allFailed) {
                  turnNoSourcesRetrieved = true;
                }
                const followUpOutcome = await runLiveTurnAttempt(false);
                if (
                  followUpOutcome.retryRes.kind === 'aborted' ||
                  signal.aborted ||
                  stopRequests.has(projectId)
                ) {
                  return getRunState(projectId);
                }
                if (followUpOutcome.retryRes.kind === 'error') {
                  return pauseRunForWrapperResult(
                    projectId,
                    state,
                    activeAgent,
                    followUpOutcome.retryRes.failure,
                    callbacks,
                    {
                      in: tokensIn + followUpOutcome.retryRes.tokensIn,
                      out: tokensOut + followUpOutcome.retryRes.tokensOut,
                      thinking: tokensThinking + followUpOutcome.retryRes.tokensThinking,
                    }
                  );
                }
                const fRes = followUpOutcome.retryRes;
                activeAgent = fRes.agent;
                activeModel = fRes.model;
                agentsById.set(activeAgent.id, activeAgent);
                rawText = fRes.rawText;
                tokensIn += fRes.tokensIn;
                tokensOut += fRes.tokensOut;
                tokensThinking += fRes.tokensThinking;
                latencyMs += fRes.latencyMs;
                modelUsedLabel = fRes.modelUsedLabel;
                wasTruncated = fRes.wasTruncated;
                thoughtOnly = fRes.thoughtOnly;
                lastBudgetUsed = fRes.budgetUsed;
                lastTokensOut = fRes.lastTokensOut;
                lastTokensThinking = fRes.lastTokensThinking;
                tokenBreakdown = [...tokenBreakdown, ...fRes.tokenBreakdown];

                if (signal.aborted || stopRequests.has(projectId)) {
                  return getRunState(projectId);
                }
                const valOutcome2 = await validateAndMaybeRepair(false);
                if (valOutcome2.kind !== 'done') return valOutcome2.state;
                validation = valOutcome2.validation;
              }
            }
            void activeContextWindow;

            const finalValidationError = validation.ok
              ? null
              : wasTruncated
                ? buildTruncationPauseMessage({
                    stepLabel: isCrossReview ? `${agent.name} cross-review` : `${agent.name} turn`,
                    budgetUsed: lastBudgetUsed,
                    tokensOut: lastTokensOut,
                    tokensThinking: lastTokensThinking,
                    thoughtOnly,
                  })
                : validation.errors.join(' ');

            const primaryTagName = agent.primary_tag
              ? tagsById.get(agent.primary_tag)?.name ?? agent.primary_tag
              : null;

            const outputRec: RoundAgentOutputRecord = {
              agent_id: agent.id,
              agent_name: agent.name,
              primary_tag: primaryTagName,
              position: agent.position,
              model_used: modelUsedLabel,
              tokens_in: tokensIn,
              tokens_out: tokensOut,
              ...(tokensThinking > 0 ? { tokens_thinking: tokensThinking } : {}),
              latency_ms: latencyMs,
              status: validation.ok ? 'valid' : 'invalid',
              validation_error: finalValidationError,
              raw_response: rawText,
              output: validation.ok ? validation.output : null,
              created_at: Date.now(),
              ...(repairInfo ? { repair_info: repairInfo } : {}),
              ...(tokenBreakdown.length > 0 ? { token_breakdown: tokenBreakdown } : {}),
            };

            const transcriptMsg: MessageRecord = {
              id: `msg-${crypto.randomUUID()}`,
              project_id: projectId,
              channel: 'agent_discussion',
              author: 'agent',
              author_agent_id: agent.id,
              author_name: agent.name,
              author_primary_tag: primaryTagName,
              turn_phase: isCrossReview ? 'cross_review' : 'initial',
              content: validation.ok
                ? renderAgentTurnTranscript(validation.output)
                : `Invalid structured response — skipped for round ${round.number}${isCrossReview ? ' cross-review' : ''} (blocks early exit).\nError: ${finalValidationError}`,
              raw_response: rawText,
              round: round.number,
              model_used: modelUsedLabel,
              tokens_in: tokensIn,
              tokens_out: tokensOut,
              ...(tokensThinking > 0 ? { tokens_thinking: tokensThinking } : {}),
              latency_ms: latencyMs,
              invalid_turn: !validation.ok,
              created_at: Date.now(),
              attachment_ids: [],
              ...(repairInfo ? { repair_info: repairInfo } : {}),
              ...(tokenBreakdown.length > 0 ? { token_breakdown: tokenBreakdown } : {}),
            };

            // Save turn atomically
            const nextPosition = readyAgents[idx + 1]?.position ?? agent.position + 1;
            round = isCrossReview
              ? {
                  ...round,
                  cross_review_outputs: [...(round.cross_review_outputs ?? []), outputRec],
                  next_agent_position: nextPosition,
                }
              : {
                  ...round,
                  agent_outputs: [...round.agent_outputs, outputRec],
                  next_agent_position: nextPosition,
                };
            const nextRunThinking = (state.tokens_thinking ?? 0) + tokensThinking;
            state = {
              ...state,
              tokens_in: state.tokens_in + tokensIn,
              tokens_out: state.tokens_out + tokensOut,
              ...(nextRunThinking > 0 ? { tokens_thinking: nextRunThinking } : {}),
            };
            markTickerItemState(
              projectId,
              turnKey,
              validation.ok ? 'done' : 'problem',
              isCrossReview
                ? validation.ok
                  ? `Round ${round.number}: cross-review done (${agent.name})`
                  : `Round ${round.number}: cross-review skipped (${agent.name})`
                : validation.ok
                  ? `${agent.name} finished`
                  : `${agent.name} reply skipped`
            );
            state = withPersistedTicker(state);

            let turnDiscarded: CollabRunRecord | null = null;
            await db.transaction('rw', [db.rounds, db.messages, db.settings], async () => {
              const freshRaw = await db.settings.get(collabRunSettingKey(projectId));
              const fresh = parseStoredRunState(projectId, freshRaw?.value);
              if (!fresh || fresh.status !== 'running' || stopRequests.has(projectId)) {
                turnDiscarded = fresh ?? createIdleRunState(projectId);
                return;
              }
              await db.rounds.put(round!);
              await putDiscussionMessageInTx(projectId, transcriptMsg);
              const now = Date.now();
              await db.settings.put({
                key: collabRunSettingKey(projectId),
                value: JSON.stringify({ ...state, updated_at: now }),
                updated_at: now,
              });
            });
            if (turnDiscarded) return turnDiscarded;
            await emitStoreUpdate(projectId, ['rounds', 'messages', 'run_state'], callbacks);
            continue;
          }

          if (signal.aborted || stopRequests.has(projectId)) {
            return getRunState(projectId);
          }

          const firstPassTurn = isCrossReview
            ? round.agent_outputs.find((o) => o.agent_id === agent.id) ?? null
            : null;
          const ownOpenObjectionIds = isCrossReview
            ? ledger
                .filter(
                  (item) =>
                    item.type === 'objection' &&
                    item.status === 'open' &&
                    item.author_agent === agent.id
                )
                .map((item) => item.id)
            : undefined;
          let testValidation = parseAndValidateAgentTurn(rawText, {
            allowSignOff: isCrossReview,
            ownOpenObjectionIds,
            allowResearchRequests: false,
          });
          if (
            testValidation.ok &&
            isCrossReview &&
            isIdenticalCrossReviewCopy(rawText, firstPassTurn)
          ) {
            testValidation = {
              ok: false,
              errors: [
                'Cross-review output is identical to your first-pass output for this round. You must independently respond to the other agents\' points from this round (referencing specific ledger IDs or agent names/IDs) and include your "sign_off" verdict ("approve" | "object").',
              ],
            };
          } else if (
            testValidation.ok &&
            isEmptyAgentTurn(testValidation.output, { allowResearchRequestOnly: false })
          ) {
            testValidation = {
              ok: false,
              errors: [
                'Response contained no content (all arrays empty: agreements, objections, proposals, position_changes). State your position on at least one open item or add a suggestion.',
              ],
            };
          }
          const primaryTagName = agent.primary_tag
            ? tagsById.get(agent.primary_tag)?.name ?? agent.primary_tag
            : null;

          const outputRec: RoundAgentOutputRecord = {
            agent_id: agent.id,
            agent_name: agent.name,
            primary_tag: primaryTagName,
            position: agent.position,
            model_used: modelUsedLabel,
            tokens_in: tokensIn,
            tokens_out: tokensOut,
            latency_ms: latencyMs,
            status: testValidation.ok ? 'valid' : 'invalid',
            validation_error: testValidation.ok ? null : testValidation.errors.join(' '),
            raw_response: rawText,
            output: testValidation.ok ? testValidation.output : null,
            created_at: Date.now(),
          };

          const transcriptMsg: MessageRecord = {
            id: `msg-${crypto.randomUUID()}`,
            project_id: projectId,
            channel: 'agent_discussion',
            author: 'agent',
            author_agent_id: agent.id,
            author_name: agent.name,
            author_primary_tag: primaryTagName,
            turn_phase: isCrossReview ? 'cross_review' : 'initial',
            content: testValidation.ok
              ? renderAgentTurnTranscript(testValidation.output)
              : `Invalid structured response — skipped for round ${round.number}${isCrossReview ? ' cross-review' : ''} (blocks early exit).\nError: ${outputRec.validation_error}`,
            raw_response: rawText,
            round: round.number,
            model_used: modelUsedLabel,
            tokens_in: tokensIn,
            tokens_out: tokensOut,
            latency_ms: latencyMs,
            invalid_turn: !testValidation.ok,
            created_at: Date.now(),
            attachment_ids: [],
          };

          const nextPosition = readyAgents[idx + 1]?.position ?? agent.position + 1;
          round = isCrossReview
            ? {
                ...round,
                cross_review_outputs: [...(round.cross_review_outputs ?? []), outputRec],
                next_agent_position: nextPosition,
              }
            : {
                ...round,
                agent_outputs: [...round.agent_outputs, outputRec],
                next_agent_position: nextPosition,
              };
          state = {
            ...state,
            tokens_in: state.tokens_in + tokensIn,
            tokens_out: state.tokens_out + tokensOut,
          };

          // Atomic turn save (rounds + messages + run state in one rw transaction),
          // re-checking status === 'running' so a stopped run cannot be overwritten.
          markTickerItemState(
            projectId,
            turnKey,
            testValidation.ok ? 'done' : 'problem',
            isCrossReview
              ? testValidation.ok
                ? `Round ${round.number}: cross-review done (${agent.name})`
                : `Round ${round.number}: cross-review skipped (${agent.name})`
              : testValidation.ok
                ? `${agent.name} finished`
                : `${agent.name} reply skipped`
          );
          state = withPersistedTicker(state);

          let turnDiscarded: CollabRunRecord | null = null;
          await db.transaction('rw', [db.rounds, db.messages, db.settings], async () => {
            const freshRaw = await db.settings.get(collabRunSettingKey(projectId));
            const fresh = parseStoredRunState(projectId, freshRaw?.value);
            if (!fresh || fresh.status !== 'running' || stopRequests.has(projectId)) {
              turnDiscarded = fresh ?? createIdleRunState(projectId);
              return;
            }
            await db.rounds.put(round!);
            await putDiscussionMessageInTx(projectId, transcriptMsg);
            const now = Date.now();
            await db.settings.put({
              key: collabRunSettingKey(projectId),
              value: JSON.stringify({ ...state, updated_at: now }),
              updated_at: now,
            });
          });
          if (turnDiscarded) return turnDiscarded;
          await emitStoreUpdate(projectId, ['rounds', 'messages', 'run_state'], callbacks);
        }

        // All turns in this phase saved — advance round step only if still running
        const validNormalCount = round!.agent_outputs.filter((o) => o.status === 'valid').length;
        const canCheckLowChangeSkip =
          !isCrossReview &&
          isCrossReviewEnabled(state.depth) &&
          validNormalCount >= 2 &&
          !state.test_mode &&
          round!.number >= 2;
        const lowChangeSkip = canCheckLowChangeSkip
          ? shouldSkipCrossReviewForLowChangeRound({
              roundNumber: round!.number,
              testMode: Boolean(state.test_mode),
              phase1Outputs: round!.agent_outputs,
              ledger: await listLedgerItems(projectId),
              priorRounds: allRounds.filter((r) => r.number < round!.number),
              maxRounds: state.max_rounds,
              minRounds: resolveRunExitOptions(state).minRounds,
            })
          : { skip: false, reason: null };
        const shouldEnterCrossReview =
          !isCrossReview &&
          isCrossReviewEnabled(state.depth) &&
          validNormalCount >= 2 &&
          !lowChangeSkip.skip;
        const nextStep: RoundRecord['step'] = shouldEnterCrossReview
          ? 'cross_review'
          : 'orchestrator_update';

        if (lowChangeSkip.skip) {
          appendTickerEvent(
            projectId,
            `Round ${round!.number}: skipped cross-review (${lowChangeSkip.reason ?? 'low-change round'})`,
            'done',
            { key: `cross-skip-r${round!.number}` }
          );
          state = withPersistedTicker(state);
        }

        let stepDiscarded: CollabRunRecord | null = null;
        await db.transaction('rw', [db.rounds, db.settings], async () => {
          const freshRaw = await db.settings.get(collabRunSettingKey(projectId));
          const fresh = parseStoredRunState(projectId, freshRaw?.value);
          if (!fresh || fresh.status !== 'running' || stopRequests.has(projectId)) {
            stepDiscarded = fresh ?? createIdleRunState(projectId);
            return;
          }
          round = {
            ...round!,
            step: nextStep,
            ...(shouldEnterCrossReview
              ? { cross_review_outputs: round!.cross_review_outputs ?? [] }
              : {}),
            ...(lowChangeSkip.skip && lowChangeSkip.reason
              ? { cross_review_skipped_reason: lowChangeSkip.reason }
              : {}),
          };
          await db.rounds.put(round);
        });
        if (stepDiscarded) return stepDiscarded;
        if (shouldEnterCrossReview) {
          await emitStoreUpdate(projectId, ['rounds'], callbacks);
          continue;
        }
      }

      // STEP 1c (focused_turns): lean focused-pass round with 1 (coverage) or up to 2 agents
      if (round.step === 'focused_turns') {
        const lens: FocusedPassLens = isFocusedPassLens(round.lens) ? round.lens : 'coverage';
        const lensLabel = formatFocusedPassLensLabel(lens);
        const savedIds = round.focus_agent_ids ?? [];
        let focusAgents = savedIds
          .map((id) => readyAgents.find((a) => a.id === id))
          .filter((a): a is AgentRecord => Boolean(a));
        if (focusAgents.length === 0) {
          const prevFocused = getLastFocusedRound(
            allRounds.filter((r) => r.number < round!.number)
          );
          focusAgents = selectFocusedPassAgents(
            readyAgents,
            lens,
            prevFocused?.focus_agent_ids ?? []
          );
        }
        const completedAgentIds = new Set(round.agent_outputs.map((o) => o.agent_id));

        for (let idx = 0; idx < focusAgents.length; idx += 1) {
          const agent = focusAgents[idx];
          if (completedAgentIds.has(agent.id)) continue;

          if (pauseRequests.has(projectId)) {
            pauseRequests.delete(projectId);
            appendTickerEvent(projectId, 'Review paused', 'done', {
              key: 'pause-req',
              setLiveStatus: false,
            });
            state = withPersistedTicker({
              ...state,
              status: 'paused',
              interrupted: false,
              pause_requested: false,
              current_agent_id: null,
              current_agent_name: null,
            });
            const discarded = await saveRunStateIfRunning(projectId, state);
            if (discarded) return discarded;
            await emitStoreUpdate(projectId, ['run_state', 'workspace'], callbacks);
            return state;
          }

          const latestState = await getRunState(projectId);
          if (signal.aborted || stopRequests.has(projectId) || latestState.status !== 'running') {
            return latestState;
          }

          const ledger = await listLedgerItems(projectId);
          const model = agent.model_id ? modelsById.get(agent.model_id) : undefined;
          const contextWindow = resolveContextWindow(model, state.test_mode);

          const turnKey = `focus-r${round.number}-${agent.id}`;
          const focusDisplayLabel = round.beyond_round_cap
            ? `Focused pass: ${lensLabel} (beyond round cap)`
            : `Focused pass: ${lens}`;
          await emitStatusAndTicker(
            projectId,
            `Round ${round.number}/${state.max_rounds} · ${focusDisplayLabel} (${agent.name})...`,
            `${focusDisplayLabel} (${agent.name})`,
            'in_progress',
            callbacks,
            { key: turnKey, setLiveStatus: true }
          );

          state = withPersistedTicker({
            ...latestState,
            current_round: round.number,
            current_agent_id: agent.id,
            current_agent_name: agent.name,
          });
          const setAgentDiscarded = await saveRunStateIfRunning(projectId, state);
          if (setAgentDiscarded) return setAgentDiscarded;
          await emitStoreUpdate(projectId, ['run_state'], callbacks);

          let rawText = '';
          let tokensIn = 0;
          let tokensOut = 0;
          let tokensThinking = 0;
          let latencyMs = 0;
          let modelUsedLabel = '';
          let activeAgent = agent;
          let activeModel: ModelRecord | null = model ?? null;
          let activeMessages: ProviderMessage[] = [];
          let tokenBreakdown: ModelTokenBreakdownEntry[] = [];
          let repairInfo: RepairRetryInfo | null = null;
          let wasTruncated = false;
          let thoughtOnly = false;
          let lastBudgetUsed = 0;
          let lastTokensOut = 0;
          let lastTokensThinking = 0;

          const runResearchEnabledFocused =
            Boolean(state.research_enabled) && !state.research_disabled_reason;
          const agentCanResearchFocused =
            runResearchEnabledFocused &&
            isAgentResearchAllowed(agent, state.research_role_mode ?? 'tagged', readyAgents);
          let focusedResearchBudget = agentCanResearchFocused
            ? getRemainingResearchBudget({
                enabled: runResearchEnabledFocused,
                maxPerRun: state.research_max_per_run,
                maxPerRound: state.research_max_per_round,
                searchesUsedInRun: state.research_searches_used ?? 0,
                searchesUsedInRound: countRoundResearchSearchesUsed(round),
              })
            : 0;
          let focusedNoSourcesRetrieved = false;

          const buildFocusedForModel = (
            targetModel: ModelRecord | null,
            handoff: CallAgentModelHandoff | null
          ) => {
            const win = resolveContextWindow(targetModel, state.test_mode);
            const built = buildFocusedPassContext({
              agent: activeAgent,
              tagsById,
              agentRules: agentRulesRaw ?? DEFAULT_AGENT_RULES,
              approvedReq,
              ledger,
              latestSummary: prevRound?.summary ?? '',
              lens,
              roundNumber: round!.number,
              maxRounds: state.max_rounds,
              contextWindow: win,
              researchEnabled: runResearchEnabledFocused,
              agentCanResearch: agentCanResearchFocused && focusedResearchBudget > 0,
              researchBudgetRemaining: focusedResearchBudget,
              researchSources: state.research_sources ?? [],
              ...(focusedNoSourcesRetrieved ? { researchNoSourcesRetrieved: true } : {}),
              handoff: handoff
                ? {
                    previousModelName: handoff.fromModelName,
                    step: 'agent_turn',
                    agentOwnOutputs: [],
                  }
                : null,
            });
            if (!built.ok) return { ok: false as const, error: built.error };
            return {
              ok: true as const,
              messages: built.messages,
              contextWindow: win,
              brief: {
                estimated_tokens: built.trim.estimatedTokens,
                context_window: built.trim.contextWindow,
                trimmed_sections: built.trim.trimmedSections,
              },
            };
          };

          if (state.test_mode) {
            const built = buildFocusedForModel(model ?? null, null);
            if (!built.ok) {
              markTickerItemState(projectId, turnKey, 'problem', `${agent.name} paused`);
              state = withPersistedTicker({
                ...state,
                status: 'paused',
                paused_error: {
                  agent_id: agent.id,
                  agent_name: agent.name,
                  kind: 'agent',
                  model_id: model?.id ?? null,
                  model_name: model?.display_name ?? 'Unassigned',
                  error_type: 'bad_request',
                  message: built.error,
                  at: Date.now(),
                },
              });
              const discarded = await saveRunStateIfRunning(projectId, state);
              if (discarded) return discarded;
              await emitStoreUpdate(projectId, ['run_state', 'workspace'], callbacks);
              return state;
            }
            activeMessages = built.messages;
            const slept = await sleepAbortable(40, signal);
            if (!slept || stopRequests.has(projectId)) return getRunState(projectId);
            const simulated = generateTestFocusedPassResponse({
              roundNumber: round.number,
              lens,
              approvedReq,
              ledger,
            });
            rawText = simulated.rawText;
            tokensIn = simulated.tokensIn;
            tokensOut = simulated.tokensOut;
            latencyMs = simulated.latencyMs;
            modelUsedLabel = `Test Stand-In (focused:${lens})`;
          } else {
            const canSwapGuard = async () => {
              if (signal.aborted || stopRequests.has(projectId)) return false;
              const fresh = await getRunState(projectId);
              return fresh.status === 'running';
            };
            const getSwapState = async () => {
              const fresh = await getRunState(projectId);
              return {
                swapCount: fresh.swap_count ?? 0,
                confirmedAtCount: fresh.thrash_confirmed_at_count ?? 0,
              };
            };
            const makeFocusedCallOpts = (
              targetAgent: AgentRecord,
              targetModel: ModelRecord | null,
              maxTok: number,
              thinkingEffort?: import('@/providers/types').ThinkingEffort,
              disableFailover = false
            ) => ({
              agent: targetAgent,
              initialModel: targetModel,
              round: round!.number,
              step: 'agent_turn' as const,
              temperature: 0.3,
              maxTokens: resolveOutputMaxTokens(maxTok, targetModel),
              ...(thinkingEffort ? { thinkingEffort } : {}),
              ...(disableFailover ? { disableFailover: true } : {}),
              signal,
              onStatus: (msg: string) => {
                updateProjectRunSnapshot(projectId, { liveStatus: msg, lastActivityAt: Date.now() }, []);
                safeCallStatus(callbacks.onStatus, msg);
              },
              onTicker: (label: string, tState: import('@/db/types').CollabTickerState, opts?: { key?: string; setLiveStatus?: boolean }) => {
                appendTickerEvent(projectId, label, tState, opts);
              },
              buildRequest: (m: ModelRecord, handoff: CallAgentModelHandoff | null) => {
                const b = buildFocusedForModel(m, handoff);
                if (b.ok) {
                  activeMessages = b.messages;
                }
                return b;
              },
              getMinimumContextTokens: () => 256,
              canSwapGuard: disableFailover ? undefined : canSwapGuard,
              getSwapState: disableFailover ? undefined : getSwapState,
              getRunFailedModels: disableFailover
                ? undefined
                : async () => (await getRunState(projectId)).tried_failed_models ?? {},
              onModelFailedInRun: disableFailover
                ? undefined
                : (mId: string, entry: RunFailedModelEntry) =>
                    recordFailedModelInRun(projectId, mId, entry),
              onSwap: async (event: Parameters<NonNullable<Parameters<typeof callAgentModel>[0]['onSwap']>>[0]) => {
                modelsById.set(event.toModel.id, event.toModel);
                activeAgent = event.swap.agent_id === activeAgent.id
                  ? { ...activeAgent, model_id: event.toModel.id }
                  : activeAgent;
                agentsById.set(activeAgent.id, activeAgent);
                const next = await handleRunModelSwap(projectId, round!.number, 'agent_turn', event, callbacks);
                if (next) state = { ...state, swap_count: next.swap_count, last_swap_notice: next.last_swap_notice };
              },
              deps: {
                invokeModel: callModel,
                hasModelKey: defaultHasModelKey,
                commitSwap: makeCommitRunModelSwap(projectId, round!.number, 'agent_turn'),
                sleep: sleepAbortable,
              },
            });

            const retryRes = await executeWithTruncationRetries({
              stepKind: 'agent_turn',
              stepLabel: `${agent.name} focused pass (${lens})`,
              agent: activeAgent,
              initialModel: activeModel,
              allowRetries: !state.test_mode,
              isAborted: () => Boolean(signal.aborted || stopRequests.has(projectId)),
              onStatus: (msg) => {
                updateProjectRunSnapshot(projectId, { liveStatus: msg, lastActivityAt: Date.now() }, []);
                safeCallStatus(callbacks.onStatus, msg);
              },
              onTicker: (label, tState, opts) => {
                appendTickerEvent(projectId, label, tState, opts);
              },
              tickerKey: `trunc-focus-r${round.number}-${agent.id}`,
              invokeAttempt: async ({ agent: attemptAgent, model: attemptModel, maxTokens, thinkingEffort, disableFailover }) =>
                callAgentModel(
                  makeFocusedCallOpts(attemptAgent, attemptModel, maxTokens, thinkingEffort, disableFailover)
                ),
            });

            if (retryRes.kind === 'aborted' || signal.aborted || stopRequests.has(projectId)) {
              return getRunState(projectId);
            }
            if (retryRes.kind === 'error') {
              return pauseRunForWrapperResult(projectId, state, activeAgent, retryRes.failure, callbacks, {
                in: retryRes.tokensIn,
                out: retryRes.tokensOut,
                thinking: retryRes.tokensThinking,
              });
            }

            activeAgent = retryRes.agent;
            activeModel = retryRes.model;
            agentsById.set(activeAgent.id, activeAgent);
            rawText = retryRes.rawText;
            tokensIn = retryRes.tokensIn;
            tokensOut = retryRes.tokensOut;
            tokensThinking = retryRes.tokensThinking;
            latencyMs = retryRes.latencyMs;
            modelUsedLabel = retryRes.modelUsedLabel;
            wasTruncated = retryRes.wasTruncated;
            thoughtOnly = retryRes.thoughtOnly;
            lastBudgetUsed = retryRes.budgetUsed;
            lastTokensOut = retryRes.lastTokensOut;
            lastTokensThinking = retryRes.lastTokensThinking;
            tokenBreakdown = retryRes.tokenBreakdown;
            void contextWindow;
          }

          if (signal.aborted || stopRequests.has(projectId)) {
            return getRunState(projectId);
          }

          const coverageRequirementParts =
            lens === 'coverage' ? listCoverageParts(approvedReq.content) : undefined;
          const coverageValidLedgerIds =
            lens === 'coverage' ? getValidCoverageLedgerIds(ledger) : undefined;
          const coverageLedgerTextById =
            lens === 'coverage'
              ? new Map(
                  ledger
                    .filter((item) => item.status !== 'withdrawn' && item.status !== 'rejected')
                    .map((item) => [item.id, item.text])
                )
              : undefined;
          const buildFocusedValidationOpts = (allowResearchRequestsPass: boolean) => ({
            allowSignOff: false,
            isFocusedPass: true,
            focusedLens: lens,
            allowResearchRequests: allowResearchRequestsPass,
            ...(coverageRequirementParts !== undefined
              ? { requirementParts: coverageRequirementParts }
              : {}),
            ...(coverageValidLedgerIds !== undefined
              ? { validLedgerIds: coverageValidLedgerIds }
              : {}),
            ...(coverageLedgerTextById !== undefined
              ? { ledgerTextById: coverageLedgerTextById }
              : {}),
          });

          const repairFocusedIfNeeded = async (allowResearchRequestsPass: boolean) => {
            const opts = buildFocusedValidationOpts(allowResearchRequestsPass);
            let val = parseAndValidateAgentTurn(rawText, opts);
            if (!val.ok && !state.test_mode && activeModel && !wasTruncated && !thoughtOnly) {
              const originalModelLabel = modelUsedLabel;
              const repairSchemaNote =
                lens === 'coverage'
                  ? 'Return ONLY corrected valid JSON matching the Focused Pass Coverage schema: compare R1..Rn against the accepted ledger items/plan (NOT a finished deliverable draft — no draft exists yet) and include "coverage_check": [{ "part_id": "R1", "status": "covered" | "partial" | "not_covered", "ledger_ids": string[], "evidence"?: string, "note"?: string }] (optional short "part" label allowed) covering EVERY listed part_id (R1..Rn) exactly once with no omissions, duplicates, or unknown IDs; every "covered" entry must cite valid existing non-withdrawn/non-rejected ledger IDs AND include a verbatim "evidence" quote (max 20 words) from one cited item sharing a key word with the requirement part; "partial"/"not_covered" entries may omit proposals (the engine creates gap proposals automatically) and do not include objections; "no_findings" is derived by the engine from the entries (no "sign_off", no prose, no markdown fences).'
                  : 'Return ONLY corrected valid JSON matching the Focused Pass Protocol schema: either at least one objection or proposal, OR "no_findings": true (no "sign_off", no prose, no markdown fences). Each objection MUST be { "target": "requirements" | "<ledger-id>", "text": "<concise objection>", "severity": "low" | "medium" | "high" | "critical", "evidence": "<concrete evidence>", "fix": "<concrete fix>", "repeats": null } — the "text" field is required (do NOT use "description" or omit "text").';
              const repairHeader = [
                wrapUntrustedData('JSON Schema Validation Errors', `- ${val.errors.join('\n- ')}`),
                '',
                repairSchemaNote,
                '',
              ].join('\n');
              const repairBudget =
                activeModel.provider_type === 'gemini'
                  ? resolveOutputMaxTokens(GEMINI_AGENT_TURN_MAX_TOKENS, activeModel)
                  : getEscalatedOutputMaxTokens(1_800, 1, activeModel);
              const repairRes = await callAgentModel({
                agent: activeAgent,
                initialModel: activeModel,
                round: round!.number,
                step: 'agent_turn',
                temperature: 0,
                maxTokens: repairBudget,
                thinkingEffort: getThinkingEffortForAttempt(
                  activeModel.provider_type,
                  activeModel.model_id,
                  0
                ),
                signal,
                onStatus: (msg) => {
                  updateProjectRunSnapshot(projectId, { liveStatus: msg, lastActivityAt: Date.now() }, []);
                  safeCallStatus(callbacks.onStatus, msg);
                },
                onTicker: (label, tState, optsTicker) => {
                  appendTickerEvent(projectId, label, tState, optsTicker);
                },
                buildRequest: (targetModel) => {
                  const win = resolveContextWindow(targetModel, false);
                  const sys = activeMessages[0]?.content ?? '';
                  const maxRawChars = computeRepairRawCharLimit(win, sys, repairHeader);
                  const wrappedRaw = wrapUntrustedData('Previous Output', rawText.slice(0, maxRawChars));
                  return {
                    ok: true as const,
                    messages: [
                      activeMessages[0],
                      { role: 'user', content: `${repairHeader}${wrappedRaw}` },
                    ],
                    brief: {
                      estimated_tokens: Math.ceil((sys.length + repairHeader.length + wrappedRaw.length) / 4),
                      context_window: win,
                      trimmed_sections: rawText.length > maxRawChars ? ['truncated raw output quote'] : [],
                    },
                  };
                },
                getMinimumContextTokens: () => 256,
                canSwapGuard: async () => {
                  if (signal.aborted || stopRequests.has(projectId)) return false;
                  const fresh = await getRunState(projectId);
                  return fresh.status === 'running';
                },
                getSwapState: async () => {
                  const fresh = await getRunState(projectId);
                  return {
                    swapCount: fresh.swap_count ?? 0,
                    confirmedAtCount: fresh.thrash_confirmed_at_count ?? 0,
                  };
                },
                getRunFailedModels: async () => (await getRunState(projectId)).tried_failed_models ?? {},
                onModelFailedInRun: (mId, entry) => recordFailedModelInRun(projectId, mId, entry),
                onSwap: async (event) => {
                  modelsById.set(event.toModel.id, event.toModel);
                  activeAgent = { ...activeAgent, model_id: event.toModel.id };
                  agentsById.set(activeAgent.id, activeAgent);
                  const next = await handleRunModelSwap(projectId, round!.number, 'agent_turn', event, callbacks);
                  if (next) state = { ...state, swap_count: next.swap_count, last_swap_notice: next.last_swap_notice };
                },
                deps: {
                  hasModelKey: defaultHasModelKey,
                  commitSwap: makeCommitRunModelSwap(projectId, round!.number, 'agent_turn'),
                  sleep: sleepAbortable,
                },
              });
              if (repairRes.kind === 'aborted' || signal.aborted || stopRequests.has(projectId)) {
                return { kind: 'aborted' as const, state: await getRunState(projectId) };
              }
              if (repairRes.kind !== 'ok') {
                return {
                  kind: 'paused' as const,
                  state: await pauseRunForWrapperResult(projectId, state, activeAgent, repairRes, callbacks, {
                    in: tokensIn,
                    out: tokensOut,
                    thinking: tokensThinking,
                  }),
                };
              }
              const repThinking = repairRes.result.usage.thinkingTokens ?? 0;
              rawText = repairRes.result.text;
              tokensIn += repairRes.result.usage.inputTokens;
              tokensOut += repairRes.result.usage.outputTokens;
              tokensThinking += repThinking;
              lastTokensOut = repairRes.result.usage.outputTokens;
              lastTokensThinking = repThinking;
              lastBudgetUsed = repairBudget;
              latencyMs += repairRes.result.latencyMs;
              modelUsedLabel = repairRes.result.modelDisplayName;
              wasTruncated = Boolean(repairRes.result.truncated);
              repairInfo = {
                original_model: originalModelLabel,
                repair_model: repairRes.result.modelDisplayName,
                reason: wasTruncated ? 'truncated' : 'invalid_json',
              };
              appendTokenBreakdown(
                tokenBreakdown,
                repairRes.result.modelDisplayName,
                repairRes.result.usage.inputTokens,
                repairRes.result.usage.outputTokens,
                'repair',
                repThinking
              );
              val = parseAndValidateAgentTurn(rawText, opts);
            }
            return { kind: 'done' as const, validation: val };
          };

          const focusedOutcome1 = await repairFocusedIfNeeded(focusedResearchBudget > 0);
          if (focusedOutcome1.kind !== 'done') return focusedOutcome1.state;
          let validation = focusedOutcome1.validation;

          if (
            !state.test_mode &&
            focusedResearchBudget > 0 &&
            validation.ok &&
            validation.output.research_requests &&
            validation.output.research_requests.length > 0
          ) {
            const hopRes = await executeTurnResearchHop({
              projectId,
              agent: activeAgent,
              round: round!,
              state,
              step: 'focused_turns',
              requests: validation.output.research_requests,
              remainingBudget: focusedResearchBudget,
              priorBreakerErrorCount: researchBreakerErrors,
              testMode: false,
              signal,
              callbacks,
            });
            if (hopRes.discardedState) return hopRes.discardedState;
            if (signal.aborted || stopRequests.has(projectId)) return getRunState(projectId);
            researchBreakerErrors += hopRes.breakerErrorsDelta;
            round = hopRes.round;
            state = hopRes.state;
            focusedResearchBudget = 0;

            const shouldSkipFocusedFollowUp =
              hopRes.allFailed && !isResearchRequestOnlyTurn(validation.output);
            if (!shouldSkipFocusedFollowUp) {
              if (hopRes.allFailed) {
                focusedNoSourcesRetrieved = true;
              }

            const canSwapGuard = async () => {
              if (signal.aborted || stopRequests.has(projectId)) return false;
              const fresh = await getRunState(projectId);
              return fresh.status === 'running';
            };
            const getSwapState = async () => {
              const fresh = await getRunState(projectId);
              return {
                swapCount: fresh.swap_count ?? 0,
                confirmedAtCount: fresh.thrash_confirmed_at_count ?? 0,
              };
            };
            const makeFocusedFollowUpOpts = (
              targetAgent: AgentRecord,
              targetModel: ModelRecord | null,
              maxTok: number,
              thinkingEffort?: import('@/providers/types').ThinkingEffort,
              disableFailover = false
            ) => ({
              agent: targetAgent,
              initialModel: targetModel,
              round: round!.number,
              step: 'agent_turn' as const,
              temperature: 0.3,
              maxTokens: resolveOutputMaxTokens(maxTok, targetModel),
              ...(thinkingEffort ? { thinkingEffort } : {}),
              ...(disableFailover ? { disableFailover: true } : {}),
              signal,
              onStatus: (msg: string) => {
                updateProjectRunSnapshot(projectId, { liveStatus: msg, lastActivityAt: Date.now() }, []);
                safeCallStatus(callbacks.onStatus, msg);
              },
              onTicker: (label: string, tState: import('@/db/types').CollabTickerState, opts?: { key?: string; setLiveStatus?: boolean }) => {
                appendTickerEvent(projectId, label, tState, opts);
              },
              buildRequest: (m: ModelRecord, handoff: CallAgentModelHandoff | null) => {
                const b = buildFocusedForModel(m, handoff);
                if (b.ok) activeMessages = b.messages;
                return b;
              },
              getMinimumContextTokens: () => 256,
              canSwapGuard: disableFailover ? undefined : canSwapGuard,
              getSwapState: disableFailover ? undefined : getSwapState,
              getRunFailedModels: disableFailover
                ? undefined
                : async () => (await getRunState(projectId)).tried_failed_models ?? {},
              onModelFailedInRun: disableFailover
                ? undefined
                : (mId: string, entry: RunFailedModelEntry) =>
                    recordFailedModelInRun(projectId, mId, entry),
              onSwap: async (event: Parameters<NonNullable<Parameters<typeof callAgentModel>[0]['onSwap']>>[0]) => {
                modelsById.set(event.toModel.id, event.toModel);
                activeAgent = event.swap.agent_id === activeAgent.id
                  ? { ...activeAgent, model_id: event.toModel.id }
                  : activeAgent;
                agentsById.set(activeAgent.id, activeAgent);
                const next = await handleRunModelSwap(projectId, round!.number, 'agent_turn', event, callbacks);
                if (next) state = { ...state, swap_count: next.swap_count, last_swap_notice: next.last_swap_notice };
              },
              deps: {
                invokeModel: callModel,
                hasModelKey: defaultHasModelKey,
                commitSwap: makeCommitRunModelSwap(projectId, round!.number, 'agent_turn'),
                sleep: sleepAbortable,
              },
            });

            const followUpRetry = await executeWithTruncationRetries({
              stepKind: 'agent_turn',
              stepLabel: `${agent.name} focused pass (${lens})`,
              agent: activeAgent,
              initialModel: activeModel,
              allowRetries: true,
              isAborted: () => Boolean(signal.aborted || stopRequests.has(projectId)),
              onStatus: (msg) => {
                updateProjectRunSnapshot(projectId, { liveStatus: msg, lastActivityAt: Date.now() }, []);
                safeCallStatus(callbacks.onStatus, msg);
              },
              onTicker: (label, tState, opts) => {
                appendTickerEvent(projectId, label, tState, opts);
              },
              tickerKey: `trunc-focus-r${round.number}-${agent.id}-followup`,
              invokeAttempt: async ({ agent: attemptAgent, model: attemptModel, maxTokens, thinkingEffort, disableFailover }) =>
                callAgentModel(
                  makeFocusedFollowUpOpts(attemptAgent, attemptModel, maxTokens, thinkingEffort, disableFailover)
                ),
            });

            if (followUpRetry.kind === 'aborted' || signal.aborted || stopRequests.has(projectId)) {
              return getRunState(projectId);
            }
            if (followUpRetry.kind === 'error') {
              return pauseRunForWrapperResult(projectId, state, activeAgent, followUpRetry.failure, callbacks, {
                in: tokensIn + followUpRetry.tokensIn,
                out: tokensOut + followUpRetry.tokensOut,
                thinking: tokensThinking + followUpRetry.tokensThinking,
              });
            }

            activeAgent = followUpRetry.agent;
            activeModel = followUpRetry.model;
            agentsById.set(activeAgent.id, activeAgent);
            rawText = followUpRetry.rawText;
            tokensIn += followUpRetry.tokensIn;
            tokensOut += followUpRetry.tokensOut;
            tokensThinking += followUpRetry.tokensThinking;
            latencyMs += followUpRetry.latencyMs;
            modelUsedLabel = followUpRetry.modelUsedLabel;
            wasTruncated = followUpRetry.wasTruncated;
            thoughtOnly = followUpRetry.thoughtOnly;
            lastBudgetUsed = followUpRetry.budgetUsed;
            lastTokensOut = followUpRetry.lastTokensOut;
            lastTokensThinking = followUpRetry.lastTokensThinking;
            tokenBreakdown = [...tokenBreakdown, ...followUpRetry.tokenBreakdown];

            if (signal.aborted || stopRequests.has(projectId)) {
              return getRunState(projectId);
            }
            const focusedOutcome2 = await repairFocusedIfNeeded(false);
            if (focusedOutcome2.kind !== 'done') return focusedOutcome2.state;
            validation = focusedOutcome2.validation;
            }
          }

          const finalValidationError = validation.ok
            ? null
            : wasTruncated
              ? buildTruncationPauseMessage({
                  stepLabel: `${agent.name} focused pass (${lens})`,
                  budgetUsed: lastBudgetUsed,
                  tokensOut: lastTokensOut,
                  tokensThinking: lastTokensThinking,
                  thoughtOnly,
                })
              : validation.errors.join(' ');

          const primaryTagName = agent.primary_tag
            ? tagsById.get(agent.primary_tag)?.name ?? agent.primary_tag
            : null;

          const outputRec: RoundAgentOutputRecord = {
            agent_id: agent.id,
            agent_name: agent.name,
            primary_tag: primaryTagName,
            position: agent.position,
            model_used: modelUsedLabel,
            tokens_in: tokensIn,
            tokens_out: tokensOut,
            ...(tokensThinking > 0 ? { tokens_thinking: tokensThinking } : {}),
            latency_ms: latencyMs,
            status: validation.ok ? 'valid' : 'invalid',
            validation_error: finalValidationError,
            raw_response: rawText,
            output: validation.ok ? validation.output : null,
            created_at: Date.now(),
            ...(repairInfo ? { repair_info: repairInfo } : {}),
            ...(tokenBreakdown.length > 0 ? { token_breakdown: tokenBreakdown } : {}),
          };

          const transcriptMsg: MessageRecord = {
            id: `msg-${crypto.randomUUID()}`,
            project_id: projectId,
            channel: 'agent_discussion',
            author: 'agent',
            author_agent_id: agent.id,
            author_name: agent.name,
            author_primary_tag: primaryTagName,
            turn_phase: 'focused',
            content: validation.ok
              ? renderAgentTurnTranscript(validation.output)
              : `Invalid focused-pass response — skipped for round ${round.number} (${lensLabel}) (blocks early exit).\nError: ${finalValidationError}`,
            raw_response: rawText,
            round: round.number,
            model_used: modelUsedLabel,
            tokens_in: tokensIn,
            tokens_out: tokensOut,
            ...(tokensThinking > 0 ? { tokens_thinking: tokensThinking } : {}),
            latency_ms: latencyMs,
            invalid_turn: !validation.ok,
            created_at: Date.now(),
            attachment_ids: [],
            ...(repairInfo ? { repair_info: repairInfo } : {}),
            ...(tokenBreakdown.length > 0 ? { token_breakdown: tokenBreakdown } : {}),
          };

          const nextPosition = focusAgents[idx + 1]?.position ?? agent.position + 1;
          round = {
            ...round,
            agent_outputs: [...round.agent_outputs, outputRec],
            next_agent_position: nextPosition,
          };
          const nextRunThinking = (state.tokens_thinking ?? 0) + tokensThinking;
          state = {
            ...state,
            tokens_in: state.tokens_in + tokensIn,
            tokens_out: state.tokens_out + tokensOut,
            ...(nextRunThinking > 0 ? { tokens_thinking: nextRunThinking } : {}),
          };
          markTickerItemState(
            projectId,
            turnKey,
            validation.ok ? 'done' : 'problem',
            validation.ok
              ? `Focused pass: ${lens} (${agent.name} done)`
              : `Focused pass: ${lens} (${agent.name} skipped)`
          );
          state = withPersistedTicker(state);

          let turnDiscarded: CollabRunRecord | null = null;
          await db.transaction('rw', [db.rounds, db.messages, db.settings], async () => {
            const freshRaw = await db.settings.get(collabRunSettingKey(projectId));
            const fresh = parseStoredRunState(projectId, freshRaw?.value);
            if (!fresh || fresh.status !== 'running' || stopRequests.has(projectId)) {
              turnDiscarded = fresh ?? createIdleRunState(projectId);
              return;
            }
            await db.rounds.put(round!);
            await putDiscussionMessageInTx(projectId, transcriptMsg);
            const now = Date.now();
            await db.settings.put({
              key: collabRunSettingKey(projectId),
              value: JSON.stringify({ ...state, updated_at: now }),
              updated_at: now,
            });
          });
          if (turnDiscarded) return turnDiscarded;
          await emitStoreUpdate(projectId, ['rounds', 'messages', 'run_state'], callbacks);
        }

        // All focused-pass agents complete: skip orchestrator if everyone returned no_findings
        if (isFocusedPassAllNoFindings(round)) {
          const ledger = await listLedgerItems(projectId);
          const emptySummary = round.beyond_round_cap
            ? `Focused pass: ${lensLabel} (beyond round cap): nothing new`
            : buildEmptyFocusedSummary(lens);
          const emptyProgress = buildEmptyFocusedProgress(ledger);
          const completedRound: RoundRecord = {
            ...round,
            summary: emptySummary,
            status: ENGINE_ROUND_STATUS.COMPLETE,
            step: 'complete',
            new_objection_severities: [],
            progress: emptyProgress,
            completed_at: Date.now(),
          };

          const roundsForExit = [
            ...allRounds.filter((r) => r.number !== completedRound.number),
            completedRound,
          ].sort((a, b) => a.number - b.number);

          const runExitOptions = resolveRunExitOptions(state);
          const effectiveMinRounds = runExitOptions.minRounds ?? 1;
          const focusedPassesEnabled = isRunFocusedPassesEnabled(state);
          const requiredLenses = filterRequiredLensesForRequirements(
            getRunRequiredLenses(state),
            approvedReq
          );
          const nextRequiredLensEmpty = getNextUnsatisfiedRequiredLens(
            roundsForExit,
            requiredLenses
          );
          const minRoundsMode = getRunMinRoundsMode(state);
          const tokenBudget =
            typeof state.token_budget === 'number' && state.token_budget > 0
              ? state.token_budget
              : 0;
          const usedTokens = totalRunTokens(state);
          const budgetExhausted = tokenBudget > 0 && usedTokens >= tokenBudget;

          let nextFocusedRound: RoundRecord | null = null;
          let endDecision: ReturnType<typeof evaluateExit> | null = null;

          const extraLensRoundsUsedEmpty =
            typeof state.extra_lens_rounds_used === 'number'
              ? state.extra_lens_rounds_used
              : roundsForExit.filter((r) => r.beyond_round_cap).length;
          if (budgetExhausted) {
            endDecision = {
              end: true,
              reason: 'budget_reached',
              converged: true,
              deadlockedObjectionIds: [],
              explanation: `Reached token budget (${usedTokens.toLocaleString('en-US')} / ${tokenBudget.toLocaleString('en-US')} tokens).`,
            };
          } else if (
            focusedPassesEnabled &&
            minRoundsMode === 'strict' &&
            completedRound.number < effectiveMinRounds &&
            completedRound.number < state.max_rounds
          ) {
            nextFocusedRound = buildNextFocusedRoundRecord(
              projectId,
              state,
              roundsForExit,
              readyAgents,
              false
            );
          } else if (
            nextRequiredLensEmpty !== null &&
            completedRound.number < state.max_rounds
          ) {
            nextFocusedRound = buildNextFocusedRoundRecord(
              projectId,
              state,
              roundsForExit,
              readyAgents,
              nextRequiredLensEmpty
            );
          } else if (
            nextRequiredLensEmpty !== null &&
            completedRound.number >= state.max_rounds &&
            !hasBlockingOpenItems(ledger) &&
            extraLensRoundsUsedEmpty < MAX_EXTRA_REQUIRED_LENS_ROUNDS &&
            countCompletedLensPassRounds(roundsForExit, nextRequiredLensEmpty) <
              MAX_REQUIRED_LENS_ATTEMPTS
          ) {
            nextFocusedRound = buildNextFocusedRoundRecord(
              projectId,
              state,
              roundsForExit,
              readyAgents,
              nextRequiredLensEmpty,
              { beyondRoundCap: true }
            );
          } else if (
            focusedPassesEnabled &&
            minRoundsMode === 'soft' &&
            completedRound.number < effectiveMinRounds
          ) {
            endDecision = evaluateExit(ledger, roundsForExit, completedRound.number, state.max_rounds, {
              ...runExitOptions,
              minRoundsWaived: true,
              minRoundsWaivedExplanation: `Focused pass (${lens}) found nothing new; ended before the minimum of ${effectiveMinRounds} rounds.`,
            });
          } else {
            endDecision = evaluateExit(
              ledger,
              roundsForExit,
              completedRound.number,
              state.max_rounds,
              runExitOptions
            );
          }

          if (endDecision?.end && endDecision.reason) {
            completedRound.outcome = endDecision.reason;
            completedRound.end_reason = endDecision.reason;
          }

          const coverageLine = getRoundCoverageCheckLine(
            completedRound,
            completedRound.lens === 'coverage'
              ? getListedCoveragePartIds(approvedReq.content, COVERAGE_REQUIREMENT_PART_OPTIONS).length
              : undefined
          );
          const emptySummaryContent = coverageLine
            ? `${emptySummary}\n${coverageLine}`
            : emptySummary;
          const summaryMsg = buildDiscussionEventMessage(
            projectId,
            completedRound.number,
            'round_summary',
            emptySummaryContent
          );

          let nextRoundDiscarded: CollabRunRecord | null = null;
          await db.transaction('rw', [db.rounds, db.messages, db.settings], async () => {
            const freshRaw = await db.settings.get(collabRunSettingKey(projectId));
            const fresh = parseStoredRunState(projectId, freshRaw?.value);
            if (!fresh || fresh.status !== 'running' || stopRequests.has(projectId)) {
              nextRoundDiscarded = fresh ?? createIdleRunState(projectId);
              return;
            }
            await db.rounds.put(completedRound);
            await putDiscussionMessageInTx(projectId, summaryMsg);
            if (nextFocusedRound) {
              const nextLensTicker = nextFocusedRound.beyond_round_cap
                ? `Focused pass: ${formatFocusedPassLensLabel(nextFocusedRound.lens!)} (beyond round cap)`
                : `Focused pass: ${nextFocusedRound.lens}`;
              appendTickerEvent(projectId, nextLensTicker, 'done', {
                key: `round-start-${nextFocusedRound.number}`,
                setLiveStatus: true,
              });
              await db.rounds.put(nextFocusedRound);
              state = withPersistedTicker({
                ...state,
                current_round: nextFocusedRound.number,
                ...(nextFocusedRound.beyond_round_cap
                  ? { extra_lens_rounds_used: extraLensRoundsUsedEmpty + 1 }
                  : {}),
                current_agent_id: null,
                current_agent_name: null,
              });
            } else {
              state = withPersistedTicker({
                ...state,
                current_agent_id: null,
                current_agent_name: null,
              });
            }
            const now = Date.now();
            await db.settings.put({
              key: collabRunSettingKey(projectId),
              value: JSON.stringify({ ...state, updated_at: now }),
              updated_at: now,
            });
          });
          if (nextRoundDiscarded) return nextRoundDiscarded;

          if (endDecision?.end && endDecision.reason) {
            const waivedAtEmptyExit =
              endDecision.reason === 'early_exit'
                ? getWaivedRequiredLenses(roundsForExit, requiredLenses)
                : [];
            const emptyExitExplanation =
              waivedAtEmptyExit.length > 0
                ? `${endDecision.explanation} ${waivedAtEmptyExit.map(formatWaivedLensExitSentence).join(' ')}`
                : endDecision.explanation;
            const ended = await finalizeRun(
              state,
              endDecision.reason,
              emptyExitExplanation,
              endDecision.deadlockedObjectionIds,
              completedRound.number,
              { requireRunning: true }
            );
            await emitStoreUpdate(
              projectId,
              ['ledger', 'rounds', 'messages', 'run_state', 'workspace'],
              callbacks
            );
            return ended;
          }

          await emitStoreUpdate(projectId, ['rounds', 'messages', 'run_state'], callbacks);
          continue;
        }

        // Findings (or invalid turn) produced: advance to orchestrator_update (no cross-review)
        let focusStepDiscarded: CollabRunRecord | null = null;
        await db.transaction('rw', [db.rounds, db.settings], async () => {
          const freshRaw = await db.settings.get(collabRunSettingKey(projectId));
          const fresh = parseStoredRunState(projectId, freshRaw?.value);
          if (!fresh || fresh.status !== 'running' || stopRequests.has(projectId)) {
            focusStepDiscarded = fresh ?? createIdleRunState(projectId);
            return;
          }
          round = { ...round!, step: 'orchestrator_update' };
          await db.rounds.put(round);
        });
        if (focusStepDiscarded) return focusStepDiscarded;
      }

      // Check pause request before orchestrator update
      if (pauseRequests.has(projectId)) {
        pauseRequests.delete(projectId);
        appendTickerEvent(projectId, 'Review paused', 'done', {
          key: 'pause-req',
          setLiveStatus: false,
        });
        state = withPersistedTicker({
          ...state,
          status: 'paused',
          interrupted: false,
          pause_requested: false,
          current_agent_id: null,
          current_agent_name: null,
        });
        const discarded = await saveRunStateIfRunning(projectId, state);
        if (discarded) return discarded;
        await emitStoreUpdate(projectId, ['run_state', 'workspace'], callbacks);
        return state;
      }

      // STEP 2: Orchestrator ledger update & rolling summary
      if (round.step === 'orchestrator_update') {
        const preOrchState = await getRunState(projectId);
        if (signal.aborted || stopRequests.has(projectId) || preOrchState.status !== 'running') {
          return preOrchState;
        }

        const ledger = await listLedgerItems(projectId);
        const orchModel = orchestrator.model_id ? modelsById.get(orchestrator.model_id) : undefined;
        const contextWindow = resolveContextWindow(orchModel, state.test_mode);

        const orchKey = `orch-r${round.number}`;
        await emitStatusAndTicker(
          projectId,
          `Round ${round.number}/${state.max_rounds} · Orchestrator updating ledger...`,
          'Updating ledger & summary...',
          'in_progress',
          callbacks,
          { key: orchKey, setLiveStatus: true }
        );

        state = withPersistedTicker({
          ...preOrchState,
          current_round: round.number,
          current_agent_id: orchestrator.id,
          current_agent_name: orchestrator.name,
        });
        const setOrchDiscarded = await saveRunStateIfRunning(projectId, state);
        if (setOrchDiscarded) return setOrchDiscarded;
        await emitStoreUpdate(projectId, ['run_state'], callbacks);

        const useFailoverStandIn =
          state.test_mode && isFailoverTestScenario(state.test_scenario);

        let rawText = '';
        let tokensIn = 0;
        let tokensOut = 0;
        let tokensThinking = 0;
        let latencyMs = 0;
        let modelUsedLabel = '';
        let activeOrchestrator = orchestrator;
        let activeOrchModel: ModelRecord | null = orchModel ?? null;
        let activeOrchMessages: ProviderMessage[] = [];
        let activeOrchWindow = contextWindow;
        let lastOrchRepairInfo: RepairRetryInfo | null = null;
        let lastOrchTokenBreakdown: ModelTokenBreakdownEntry[] = [];

        const buildForOrchModel = (
          targetModel: ModelRecord | null,
          handoff: CallAgentModelHandoff | null
        ) => {
          const win = resolveContextWindow(targetModel, state.test_mode && !useFailoverStandIn);
          const built = buildOrchestratorUpdateContext({
            orchestrator: activeOrchestrator,
            orchestratorPrompt: orchestratorPromptRaw ?? DEFAULT_ORCHESTRATOR_PROMPT,
            approvedReq,
            ledger,
            previousSummary: prevRound?.summary ?? '',
            round: round!,
            contextWindow: win,
            priorRunMemory: state.use_prior_memory ? (state.prior_memory_snapshot ?? null) : null,
            handoff: handoff
              ? {
                  previousModelName: handoff.fromModelName,
                  step: 'orchestrator_update',
                }
              : null,
          });
          if (!built.ok) {
            return { ok: false as const, error: built.error };
          }
          return {
            ok: true as const,
            messages: built.messages,
            contextWindow: win,
            brief: {
              estimated_tokens: built.trim.estimatedTokens,
              context_window: built.trim.contextWindow,
              trimmed_sections: built.trim.trimmedSections,
            },
          };
        };

        if (state.test_mode && !useFailoverStandIn) {
          const built = buildForOrchModel(orchModel ?? null, null);
          if (!built.ok) {
            markTickerItemState(projectId, orchKey, 'problem', 'Summary update paused');
            state = withPersistedTicker({
              ...state,
              status: 'paused',
              paused_error: {
                agent_id: orchestrator.id,
                agent_name: orchestrator.name,
                kind: 'orchestrator',
                model_id: orchModel?.id ?? null,
                model_name: orchModel?.display_name ?? 'Unassigned',
                error_type: 'bad_request',
                message: built.error,
                at: Date.now(),
              },
            });
            const discarded = await saveRunStateIfRunning(projectId, state);
            if (discarded) return discarded;
            await emitStoreUpdate(projectId, ['run_state', 'workspace'], callbacks);
            return state;
          }
          activeOrchMessages = built.messages;
          activeOrchWindow = built.contextWindow;

          const slept = await sleepAbortable(80, signal);
          if (!slept || stopRequests.has(projectId)) return getRunState(projectId);
          const simulated = generateTestOrchestratorResponse({
            scenario: state.test_scenario ?? 'early_exit',
            roundNumber: round.number,
            ledger,
            roundOutputs: round.agent_outputs,
            crossReviewOutputs: round.cross_review_outputs,
          });
          rawText = simulated.rawText;
          tokensIn = simulated.tokensIn;
          tokensOut = simulated.tokensOut;
          latencyMs = simulated.latencyMs;
          modelUsedLabel = `Test Stand-In (${state.test_scenario ?? 'early_exit'})`;
        } else {
          const invokeModel: CallAgentModelDeps['invokeModel'] =
            useFailoverStandIn && isFailoverTestScenario(state.test_scenario)
              ? makeTestFailoverInvokeModel({
                  scenario: state.test_scenario,
                  roundNumber: round.number,
                  step: 'orchestrator_update',
                  agent: activeOrchestrator,
                  agentIndex: -1,
                  initialModelId: activeOrchModel?.id ?? null,
                  ledger,
                  roundOutputs: round.agent_outputs,
                  crossReviewOutputs: round.cross_review_outputs,
                  signal,
                })
              : callModel;

          let orchTokenBreakdown: ModelTokenBreakdownEntry[] = [];
          let orchWasTruncated = false;
          let orchThoughtOnly = false;
          let orchLastBudgetUsed = 0;
          let orchLastTokensOut = 0;
          let orchLastTokensThinking = 0;
          let orchRepairInfo: RepairRetryInfo | null = null;

          const makeOrchCallOpts = (
            targetAgent: AgentRecord,
            targetModel: ModelRecord | null,
            maxTok: number,
            thinkingEffort?: import('@/providers/types').ThinkingEffort,
            disableFailover = false
          ) => ({
            agent: targetAgent,
            initialModel: targetModel,
            round: round!.number,
            step: 'orchestrator_update' as const,
            temperature: 0.2,
            maxTokens: resolveOutputMaxTokens(maxTok, targetModel),
            ...(thinkingEffort ? { thinkingEffort } : {}),
            ...(disableFailover ? { disableFailover: true } : {}),
            signal,
            onStatus: (msg: string) => {
              updateProjectRunSnapshot(projectId, { liveStatus: msg, lastActivityAt: Date.now() }, []);
              safeCallStatus(callbacks.onStatus, msg);
            },
            onTicker: (label: string, tState: import('@/db/types').CollabTickerState, opts?: { key?: string; setLiveStatus?: boolean }) => {
              appendTickerEvent(projectId, label, tState, opts);
            },
            buildRequest: (m: ModelRecord, handoff: CallAgentModelHandoff | null) => {
              const b = buildForOrchModel(m, handoff);
              if (b.ok) {
                activeOrchMessages = b.messages;
                activeOrchWindow = b.contextWindow;
              }
              return b;
            },
            getMinimumContextTokens: (handoff: CallAgentModelHandoff) =>
              computeMinimumOrchestratorHandoffTokens({
                orchestrator: activeOrchestrator,
                orchestratorPrompt: orchestratorPromptRaw ?? DEFAULT_ORCHESTRATOR_PROMPT,
                approvedReq,
                ledger,
                previousSummary: prevRound?.summary ?? '',
                round: round!,
                handoff: {
                  previousModelName: handoff.fromModelName,
                  step: 'orchestrator_update',
                },
              }),
            canSwapGuard: disableFailover
              ? undefined
              : async () => {
                  if (signal.aborted || stopRequests.has(projectId)) return false;
                  const fresh = await getRunState(projectId);
                  return fresh.status === 'running';
                },
            getSwapState: disableFailover
              ? undefined
              : async () => {
                  const fresh = await getRunState(projectId);
                  return {
                    swapCount: fresh.swap_count ?? 0,
                    confirmedAtCount: fresh.thrash_confirmed_at_count ?? 0,
                  };
                },
            getRunFailedModels: disableFailover
              ? undefined
              : async () => (await getRunState(projectId)).tried_failed_models ?? {},
            onModelFailedInRun: disableFailover
              ? undefined
              : (mId: string, entry: RunFailedModelEntry) =>
                  recordFailedModelInRun(projectId, mId, entry),
            onSwap: async (event: Parameters<NonNullable<Parameters<typeof callAgentModel>[0]['onSwap']>>[0]) => {
              modelsById.set(event.toModel.id, event.toModel);
              activeOrchestrator = { ...activeOrchestrator, model_id: event.toModel.id };
              agentsById.set(activeOrchestrator.id, activeOrchestrator);
              const next = await handleRunModelSwap(projectId, round!.number, 'orchestrator_update', event, callbacks);
              if (next) state = { ...state, swap_count: next.swap_count, last_swap_notice: next.last_swap_notice };
            },
            deps: {
              invokeModel,
              hasModelKey: defaultHasModelKey,
              commitSwap: makeCommitRunModelSwap(projectId, round!.number, 'orchestrator_update'),
              sleep: sleepAbortable,
            },
          });

          const orchRetryRes = await executeWithTruncationRetries({
            stepKind: 'orchestrator_update',
            stepLabel: 'Orchestrator ledger update',
            agent: activeOrchestrator,
            initialModel: activeOrchModel,
            allowRetries: !state.test_mode,
            isAborted: () => Boolean(signal.aborted || stopRequests.has(projectId)),
            onStatus: (msg) => {
              updateProjectRunSnapshot(projectId, { liveStatus: msg, lastActivityAt: Date.now() }, []);
              safeCallStatus(callbacks.onStatus, msg);
            },
            onTicker: (label, tState, opts) => {
              appendTickerEvent(projectId, label, tState, opts);
            },
            tickerKey: `trunc-orch-r${round.number}`,
            invokeAttempt: async ({ agent: attemptAgent, model: attemptModel, maxTokens, thinkingEffort, disableFailover }) =>
              callAgentModel(
                makeOrchCallOpts(attemptAgent, attemptModel, maxTokens, thinkingEffort, disableFailover)
              ),
          });

          if (orchRetryRes.kind === 'aborted' || signal.aborted || stopRequests.has(projectId)) {
            return getRunState(projectId);
          }
          if (orchRetryRes.kind === 'error') {
            return pauseRunForWrapperResult(projectId, state, activeOrchestrator, orchRetryRes.failure, callbacks, {
              in: orchRetryRes.tokensIn,
              out: orchRetryRes.tokensOut,
              thinking: orchRetryRes.tokensThinking,
            });
          }

          activeOrchestrator = orchRetryRes.agent;
          activeOrchModel = orchRetryRes.model;
          agentsById.set(activeOrchestrator.id, activeOrchestrator);
          rawText = orchRetryRes.rawText;
          tokensIn = orchRetryRes.tokensIn;
          tokensOut = orchRetryRes.tokensOut;
          tokensThinking = orchRetryRes.tokensThinking;
          latencyMs = orchRetryRes.latencyMs;
          modelUsedLabel = orchRetryRes.modelUsedLabel;
          orchWasTruncated = orchRetryRes.wasTruncated;
          orchThoughtOnly = orchRetryRes.thoughtOnly;
          orchLastBudgetUsed = orchRetryRes.budgetUsed;
          orchLastTokensOut = orchRetryRes.lastTokensOut;
          orchLastTokensThinking = orchRetryRes.lastTokensThinking;
          orchTokenBreakdown = orchRetryRes.tokenBreakdown;

          if (signal.aborted || stopRequests.has(projectId)) {
            return getRunState(projectId);
          }

          let orchValidation = parseAndValidateOrchestratorUpdate(rawText, ledger);
          if (!orchValidation.ok && !state.test_mode && activeOrchModel && !orchWasTruncated && !orchThoughtOnly) {
            const originalModelLabel = modelUsedLabel;
            await emitStatusAndTicker(
              projectId,
              `Round ${round.number}/${state.max_rounds} · Repairing orchestrator ledger JSON...`,
              'Repairing summary update',
              'waiting',
              callbacks,
              { key: `repair-orch-r${round.number}`, setLiveStatus: true }
            );
            const repairHeader = [
              wrapUntrustedData('Ledger Update Validation Errors', `- ${orchValidation.errors.join('\n- ')}`),
              '',
              'Return ONLY corrected valid JSON matching the Orchestrator Ledger-Update Protocol.',
              '',
            ].join('\n');
            const orchRepairBudget =
              activeOrchModel.provider_type === 'gemini'
                ? resolveOutputMaxTokens(GEMINI_ORCH_UPDATE_MAX_TOKENS, activeOrchModel)
                : getEscalatedOutputMaxTokens(2_200, 1, activeOrchModel);
            const repairRes = await callAgentModel({
              agent: activeOrchestrator,
              initialModel: activeOrchModel,
              round: round.number,
              step: 'orchestrator_update',
              temperature: 0,
              maxTokens: orchRepairBudget,
              thinkingEffort: getThinkingEffortForAttempt(
                activeOrchModel.provider_type,
                activeOrchModel.model_id,
                0
              ),
              signal,
              onStatus: (msg) => {
                updateProjectRunSnapshot(projectId, { liveStatus: msg, lastActivityAt: Date.now() }, []);
                safeCallStatus(callbacks.onStatus, msg);
              },
              onTicker: (label, tState, opts) => {
                appendTickerEvent(projectId, label, tState, opts);
              },
              buildRequest: (targetModel, handoff) => {
                const win = resolveContextWindow(targetModel, false);
                const sys = activeOrchMessages[0]?.content ?? '';
                const maxRawChars = computeRepairRawCharLimit(win, sys, repairHeader);
                const handoffPrefix = handoff
                  ? `Handoff notice: taking over ${activeOrchestrator.name} from ${handoff.fromModelName} to repair round ${round!.number} ledger update.\n\n`
                  : '';
                const wrappedRaw = wrapUntrustedData('Previous Output', rawText.slice(0, maxRawChars));
                return {
                  ok: true as const,
                  messages: [
                    activeOrchMessages[0],
                    {
                      role: 'user',
                      content: `${handoffPrefix}${repairHeader}${wrappedRaw}`,
                    },
                  ],
                  brief: {
                    estimated_tokens: Math.ceil((sys.length + repairHeader.length + wrappedRaw.length) / 4),
                    context_window: win,
                    trimmed_sections: rawText.length > maxRawChars ? ['truncated raw output quote'] : [],
                  },
                };
              },
              getMinimumContextTokens: () =>
                Math.ceil(((activeOrchMessages[0]?.content ?? '').length + repairHeader.length + 256) / 4),
              canSwapGuard: async () => {
                if (signal.aborted || stopRequests.has(projectId)) return false;
                const fresh = await getRunState(projectId);
                return fresh.status === 'running';
              },
              getSwapState: async () => {
                const fresh = await getRunState(projectId);
                return {
                  swapCount: fresh.swap_count ?? 0,
                  confirmedAtCount: fresh.thrash_confirmed_at_count ?? 0,
                };
              },
              getRunFailedModels: async () => (await getRunState(projectId)).tried_failed_models ?? {},
              onModelFailedInRun: (mId, entry) => recordFailedModelInRun(projectId, mId, entry),
              onSwap: async (event) => {
                modelsById.set(event.toModel.id, event.toModel);
                activeOrchestrator = { ...activeOrchestrator, model_id: event.toModel.id };
                agentsById.set(activeOrchestrator.id, activeOrchestrator);
                const next = await handleRunModelSwap(projectId, round!.number, 'orchestrator_update', event, callbacks);
                if (next) state = { ...state, swap_count: next.swap_count, last_swap_notice: next.last_swap_notice };
              },
              deps: {
                hasModelKey: defaultHasModelKey,
                commitSwap: makeCommitRunModelSwap(projectId, round.number, 'orchestrator_update'),
                sleep: sleepAbortable,
              },
            });
            if (repairRes.kind === 'aborted' || signal.aborted || stopRequests.has(projectId)) {
              return getRunState(projectId);
            }
            if (repairRes.kind !== 'ok') {
              return pauseRunForWrapperResult(projectId, state, activeOrchestrator, repairRes, callbacks, {
                in: tokensIn,
                out: tokensOut,
                thinking: tokensThinking,
              });
            }
            const repThinking = repairRes.result.usage.thinkingTokens ?? 0;
            rawText = repairRes.result.text;
            tokensIn += repairRes.result.usage.inputTokens;
            tokensOut += repairRes.result.usage.outputTokens;
            tokensThinking += repThinking;
            orchLastTokensOut = repairRes.result.usage.outputTokens;
            orchLastTokensThinking = repThinking;
            orchLastBudgetUsed = orchRepairBudget;
            latencyMs += repairRes.result.latencyMs;
            modelUsedLabel = repairRes.result.modelDisplayName;
            activeOrchModel = repairRes.model;
            orchWasTruncated = Boolean(repairRes.result.truncated);
            orchRepairInfo = {
              original_model: originalModelLabel,
              repair_model: repairRes.result.modelDisplayName,
              reason: orchWasTruncated ? 'truncated' : 'invalid_json',
            };
            appendTokenBreakdown(
              orchTokenBreakdown,
              repairRes.result.modelDisplayName,
              repairRes.result.usage.inputTokens,
              repairRes.result.usage.outputTokens,
              'repair',
              repThinking
            );
            activeOrchWindow = resolveContextWindow(repairRes.model, false);
            orchValidation = parseAndValidateOrchestratorUpdate(rawText, ledger);
          }
          void activeOrchWindow;

          if (!orchValidation.ok) {
            const failDetail = orchWasTruncated
              ? buildTruncationPauseMessage({
                  stepLabel: 'Orchestrator ledger update',
                  budgetUsed: orchLastBudgetUsed,
                  tokensOut: orchLastTokensOut,
                  tokensThinking: orchLastTokensThinking,
                  thoughtOnly: orchThoughtOnly,
                })
              : `Orchestrator ledger update remained invalid after repair retry: ${orchValidation.errors.join(' ')}`;
            markTickerItemState(projectId, orchKey, 'problem', 'Summary update failed');
            const nextRunThinking = (state.tokens_thinking ?? 0) + tokensThinking;
            state = withPersistedTicker({
              ...state,
              tokens_in: state.tokens_in + tokensIn,
              tokens_out: state.tokens_out + tokensOut,
              ...(nextRunThinking > 0 ? { tokens_thinking: nextRunThinking } : {}),
              status: 'paused',
              paused_error: {
                agent_id: orchestrator.id,
                agent_name: orchestrator.name,
                kind: 'orchestrator',
                model_id: activeOrchModel?.id ?? null,
                model_name: modelUsedLabel || 'Unassigned',
                error_type: orchWasTruncated ? 'truncated' : 'other',
                message: failDetail,
                at: Date.now(),
              },
            });
            const warnMsg = buildDiscussionEventMessage(
              projectId,
              round.number,
              'warning',
              orchWasTruncated
                ? `${failDetail} Run paused.`
                : `Orchestrator ledger update failed validation and the run paused.\n${orchValidation.errors.join(' ')}`,
              {
                raw_response: rawText,
                model_used: modelUsedLabel,
                tokens_in: tokensIn,
                tokens_out: tokensOut,
                ...(tokensThinking > 0 ? { tokens_thinking: tokensThinking } : {}),
                latency_ms: latencyMs,
                ...(orchRepairInfo ? { repair_info: orchRepairInfo } : {}),
                ...(orchTokenBreakdown.length > 0 ? { token_breakdown: orchTokenBreakdown } : {}),
              }
            );

            // Atomically pause run state AND write warning message (H-07)
            let warnDiscarded: CollabRunRecord | null = null;
            await db.transaction('rw', [db.settings, db.messages], async () => {
              const freshRaw = await db.settings.get(collabRunSettingKey(projectId));
              const fresh = parseStoredRunState(projectId, freshRaw?.value);
              if (!fresh || fresh.status !== 'running' || stopRequests.has(projectId)) {
                warnDiscarded = fresh ?? createIdleRunState(projectId);
                return;
              }
              const now = Date.now();
              await db.settings.put({
                key: collabRunSettingKey(projectId),
                value: JSON.stringify({ ...state, updated_at: now }),
                updated_at: now,
              });
              await putDiscussionMessageInTx(projectId, warnMsg);
            });
            if (warnDiscarded) return warnDiscarded;
            await emitStoreUpdate(projectId, ['messages', 'run_state', 'workspace'], callbacks);
            return state;
          }
          // Capture repair info & breakdown into variables outside branch? Not needed if we reuse below!
          lastOrchRepairInfo = orchRepairInfo;
          lastOrchTokenBreakdown = orchTokenBreakdown;
        }

        if (signal.aborted || stopRequests.has(projectId)) {
          return getRunState(projectId);
        }

        const validation = parseAndValidateOrchestratorUpdate(rawText, ledger);
        if (!validation.ok) {
          markTickerItemState(projectId, orchKey, 'problem', 'Summary update failed');
          state = withPersistedTicker({
            ...state,
            tokens_in: state.tokens_in + tokensIn,
            tokens_out: state.tokens_out + tokensOut,
            status: 'paused',
            paused_error: {
              agent_id: orchestrator.id,
              agent_name: orchestrator.name,
              kind: 'orchestrator',
              model_id: activeOrchModel?.id ?? null,
              model_name: modelUsedLabel || 'Unassigned',
              error_type: 'other',
              message: `Orchestrator ledger update remained invalid after repair retry: ${validation.errors.join(' ')}`,
              at: Date.now(),
            },
          });
          const warnMsg = buildDiscussionEventMessage(
            projectId,
            round.number,
            'warning',
            `Orchestrator ledger update failed validation and the run paused.\n${validation.errors.join(' ')}`,
            {
              raw_response: rawText,
              model_used: modelUsedLabel,
              tokens_in: tokensIn,
              tokens_out: tokensOut,
              latency_ms: latencyMs,
              ...(lastOrchRepairInfo ? { repair_info: lastOrchRepairInfo } : {}),
              ...(lastOrchTokenBreakdown.length > 0 ? { token_breakdown: lastOrchTokenBreakdown } : {}),
            }
          );

          // Atomically pause run state AND write warning message (H-07)
          let warnDiscarded: CollabRunRecord | null = null;
          await db.transaction('rw', [db.settings, db.messages], async () => {
            const freshRaw = await db.settings.get(collabRunSettingKey(projectId));
            const fresh = parseStoredRunState(projectId, freshRaw?.value);
            if (!fresh || fresh.status !== 'running' || stopRequests.has(projectId)) {
              warnDiscarded = fresh ?? createIdleRunState(projectId);
              return;
            }
            const now = Date.now();
            await db.settings.put({
              key: collabRunSettingKey(projectId),
              value: JSON.stringify({ ...state, updated_at: now }),
              updated_at: now,
            });
            await putDiscussionMessageInTx(projectId, warnMsg);
          });
          if (warnDiscarded) return warnDiscarded;
          await emitStoreUpdate(projectId, ['run_state', 'messages', 'workspace'], callbacks);
          return state;
        }

        const combinedRoundOutputs = [
          ...round.agent_outputs,
          ...(round.cross_review_outputs ?? []),
        ];
        const applied = applyLedgerOperations(
          projectId,
          round.number,
          ledger,
          validation.operations,
          agentsById,
          combinedRoundOutputs,
          Date.now(),
          allRounds
        );

        const coverage = ensureObjectionCoverage(
          projectId,
          round.number,
          applied.nextLedger,
          validation.operations,
          agentsById,
          combinedRoundOutputs,
          applied
        );

        const proposalCoverage = ensureProposalCoverage(
          projectId,
          round.number,
          coverage.nextLedger,
          agentsById,
          combinedRoundOutputs
        );

        const coverageGaps =
          round.kind === 'focused' && round.lens === 'coverage'
            ? ensureCoverageGapProposals(
                projectId,
                round.number,
                proposalCoverage.nextLedger,
                agentsById,
                combinedRoundOutputs,
                listCoverageParts(approvedReq.content)
              )
            : { nextLedger: proposalCoverage.nextLedger, addedIds: [] as string[], note: null };

        const approvalFlagged = enforceRequirementChangeApprovalFlags(
          round.number,
          coverageGaps.nextLedger,
          combinedRoundOutputs
        );

        const resolvedRoundOutputsForAutoAccept =
          applied.provisionalIdMap && Object.keys(applied.provisionalIdMap).length > 0
            ? combinedRoundOutputs.map((turn) => {
                if (turn.status !== 'valid' || !turn.output) return turn;
                const mapRef = (raw: string | null | undefined): string => {
                  if (!raw) return raw ?? '';
                  const trimmed = raw.trim();
                  return applied.provisionalIdMap?.[trimmed.toUpperCase()] ?? trimmed;
                };
                return {
                  ...turn,
                  output: {
                    ...turn.output,
                    agreements: turn.output.agreements.map((a) => ({
                      ...a,
                      ref: mapRef(a.ref),
                    })),
                    position_changes: turn.output.position_changes.map((pc) => ({
                      ...pc,
                      ref: mapRef(pc.ref),
                    })),
                    objections: turn.output.objections.map((o) => ({
                      ...o,
                      target: o.target ? mapRef(o.target) : o.target,
                    })),
                    proposals: turn.output.proposals.map((p) => ({
                      ...p,
                      revises: p.revises ? mapRef(p.revises) : p.revises,
                    })),
                  },
                };
              })
            : combinedRoundOutputs;

        const autoAccepted = autoAcceptAgreedProposals(
          approvalFlagged.nextLedger,
          round.number,
          allRounds,
          resolvedRoundOutputsForAutoAccept
        );

        const finalLedger = autoAccepted.nextLedger;
        const allAppliedCreates = [
          ...applied.appliedCreates,
          ...coverage.addedIds,
          ...proposalCoverage.addedIds,
          ...coverageGaps.addedIds,
        ];
        const allNewObjections = [
          ...applied.newObjections,
          ...coverage.addedObjections,
        ];
        const combinedCoverageNote = [coverage.note, proposalCoverage.note, coverageGaps.note]
          .filter((n): n is string => Boolean(n))
          .join(' ');
        const roundHistoryEntries = finalLedger.flatMap((item) =>
          (item.history ?? []).filter((h) => h.round === round!.number)
        );
        const roundProgress = computeRoundProgress(
          round.number,
          ledger,
          finalLedger,
          roundHistoryEntries
        );
        const missingCoverageGapSummary =
          coverageGaps.addedIds.length > 0 &&
          coverageGaps.note &&
          !coverageGaps.addedIds.every((id) => validation.rollingSummary.includes(id))
            ? coverageGaps.note
            : null;
        const consistencyNote = [
          checkSummaryLedgerConsistency(validation.rollingSummary, finalLedger),
          checkSummaryCountConsistency(validation.rollingSummary, roundProgress),
          missingCoverageGapSummary,
        ]
          .filter((n): n is string => Boolean(n))
          .join('; ');
        const correctedRollingSummary = appendSummaryCorrection(
          validation.rollingSummary,
          consistencyNote
        );

        const updatedRound: RoundRecord = {
          ...round,
          summary: correctedRollingSummary,
          status: ENGINE_ROUND_STATUS.COMPLETE,
          step: 'complete',
          new_objection_severities: allNewObjections.map((o) => o.severity),
          progress: roundProgress,
          ...(combinedCoverageNote ? { coverage_note: combinedCoverageNote } : {}),
          ...(consistencyNote ? { consistency_note: consistencyNote } : {}),
          ...(validation.nextRoundFocus ? { focus_directive: validation.nextRoundFocus } : {}),
          raw_response: rawText,
          completed_at: Date.now(),
        };

        const roundsForExit = [
          ...allRounds.filter((r) => r.number !== updatedRound.number),
          updatedRound,
        ].sort((a, b) => a.number - b.number);

        const requiredLensesForEval = filterRequiredLensesForRequirements(
          getRunRequiredLenses(state),
          approvedReq
        );
        const requiredLensGateExhausted = Boolean(
          updatedRound.kind === 'focused' &&
            updatedRound.lens &&
            requiredLensesForEval.includes(updatedRound.lens) &&
            isLensGateExhausted(roundsForExit, updatedRound.lens)
        );
        const runExitOptions = resolveRunExitOptions(state);
        const exitEval = evaluateExit(
          finalLedger,
          roundsForExit,
          updatedRound.number,
          state.max_rounds,
          {
            ...runExitOptions,
            ...(requiredLensGateExhausted ? { allowExhaustedCoverageGateInvalid: true } : {}),
          }
        );

        let effectiveEnd = exitEval;

        markTickerItemState(projectId, orchKey, 'done', `Round ${updatedRound.number} wrapped up`);
        const nextOrchRunThinking = (state.tokens_thinking ?? 0) + tokensThinking;
        let nextTokenBudgetWarned = Boolean(state.token_budget_warned);
        const nextRunTokensState = {
          tokens_in: state.tokens_in + tokensIn,
          tokens_out: state.tokens_out + tokensOut,
          ...(nextOrchRunThinking > 0 ? { tokens_thinking: nextOrchRunThinking } : {}),
        };
        const tokenBudget = typeof state.token_budget === 'number' && state.token_budget > 0
          ? state.token_budget
          : 0;
        const usedTokens = totalRunTokens(nextRunTokensState);
        const budgetExhausted = tokenBudget > 0 && usedTokens >= tokenBudget;

        const MAX_STALL_RULINGS_PER_RUN = 2;
        const stallRulingEnabled = isStallRulingEnabled(state.depth);
        const rulingsUsed =
          typeof state.stall_rulings_used === 'number'
            ? state.stall_rulings_used
            : allRounds.filter((r) => r.stall_ruling_applied).length;

        let enterStallRuling = false;
        if (stallRulingEnabled) {
          const stall = detectStall(roundsForExit, finalLedger, updatedRound.number, {
            ...runExitOptions,
            maxRounds: state.max_rounds,
            stallRulingEnabled: true,
          });
          if (stall.stalled) {
            if (
              updatedRound.number < state.max_rounds &&
              !budgetExhausted &&
              rulingsUsed < MAX_STALL_RULINGS_PER_RUN
            ) {
              enterStallRuling = true;
              updatedRound.status = ENGINE_ROUND_STATUS.IN_PROGRESS;
              updatedRound.step = 'stall_ruling';
              updatedRound.completed_at = null;
              effectiveEnd = {
                end: false,
                reason: null,
                converged: false,
                deadlockedObjectionIds: [],
                explanation: `Stall detected (${stall.reason}): running Orchestrator ruling before round ${updatedRound.number + 1}.`,
              };
            } else if (!effectiveEnd.end && rulingsUsed >= MAX_STALL_RULINGS_PER_RUN) {
              effectiveEnd = {
                end: true,
                reason: 'deadlock',
                converged: false,
                deadlockedObjectionIds: stall.itemIds,
                explanation: `Deadlock persisted after ${MAX_STALL_RULINGS_PER_RUN} Orchestrator stall rulings on item(s): ${stall.itemIds.join(', ')}.`,
              };
            }
          } else if (
            effectiveEnd.reason === 'deadlock' &&
            updatedRound.number < state.max_rounds &&
            !budgetExhausted
          ) {
            // Recently ruled items are excluded from stall detection for their cooldown window.
            effectiveEnd = {
              end: false,
              reason: null,
              converged: exitEval.converged,
              deadlockedObjectionIds: [],
              explanation: `Continuing to round ${updatedRound.number + 1} of ${state.max_rounds}: recently ruled item(s) given time to be addressed.`,
            };
          }
        }

        if (!enterStallRuling && !effectiveEnd.end && effectiveEnd.blockedReason) {
          updatedRound.exit_blocked_reason = effectiveEnd.blockedReason;
          const count = effectiveEnd.openItemCount ?? 0;
          const hasSignOffPart = /sign-off/i.test(effectiveEnd.blockedReason);
          const label =
            count > 0 && !hasSignOffPart
              ? `Round ${updatedRound.number}: ${count} item${count === 1 ? '' : 's'} still open, continuing`
              : count > 0 && hasSignOffPart
                ? `Round ${updatedRound.number}: ${count} open, sign-off blocked, continuing`
                : `Round ${updatedRound.number}: ${effectiveEnd.blockedReason}, continuing`;
          appendTickerEvent(projectId, label, 'done', {
            key: `exit-blocked-r${updatedRound.number}`,
            setLiveStatus: false,
          });
        }

        if (!enterStallRuling && !effectiveEnd.end && tokenBudget > 0) {
          if (budgetExhausted) {
            effectiveEnd = {
              end: true,
              reason: 'budget_reached',
              converged: exitEval.converged,
              deadlockedObjectionIds: [],
              explanation: `Reached token budget (${formatInt(usedTokens)} / ${formatInt(tokenBudget)} tokens).`,
            };
          } else if (usedTokens >= tokenBudget * 0.8 && !nextTokenBudgetWarned) {
            nextTokenBudgetWarned = true;
            const pct = Math.min(99, Math.round((usedTokens / tokenBudget) * 100));
            appendTickerEvent(
              projectId,
              `Token budget at ${pct}% (${formatInt(usedTokens)} / ${formatInt(tokenBudget)})`,
              'waiting',
              {
                key: 'token-budget-80',
                setLiveStatus: false,
              }
            );
          }
        }

        let nextFocusedRound: RoundRecord | null = null;
        let failedLensWarning: string | null = null;
        const effectiveMinRounds = runExitOptions.minRounds ?? 1;
        const focusedPassesEnabled = isRunFocusedPassesEnabled(state);
        const requiredLenses = filterRequiredLensesForRequirements(
          getRunRequiredLenses(state),
          approvedReq
        );
        const activeRequiredLens =
          updatedRound.kind === 'focused' &&
          updatedRound.lens &&
          requiredLenses.includes(updatedRound.lens)
            ? updatedRound.lens
            : null;
        const invalidRequiredLensAttempt = Boolean(
          activeRequiredLens && !isValidLensPassRound(updatedRound, activeRequiredLens)
        );
        if (invalidRequiredLensAttempt && activeRequiredLens && requiredLensGateExhausted) {
          failedLensWarning =
            activeRequiredLens === 'coverage'
              ? COVERAGE_CHECK_FAILED_WARNING
              : getLensCheckFailedWarning(activeRequiredLens);
          appendTickerEvent(projectId, failedLensWarning, 'problem', {
            key: `${activeRequiredLens}-check-failed`,
            setLiveStatus: false,
          });
        }
        const extraLensRoundsUsed =
          typeof state.extra_lens_rounds_used === 'number'
            ? state.extra_lens_rounds_used
            : roundsForExit.filter((r) => r.beyond_round_cap).length;
        const canRetryExtraLensRound =
          !hasBlockingOpenItems(finalLedger) &&
          extraLensRoundsUsed < MAX_EXTRA_REQUIRED_LENS_ROUNDS;
        const canRunExtraLensRound = exitEval.converged && canRetryExtraLensRound;
        if (!enterStallRuling && !budgetExhausted) {
          if (
            invalidRequiredLensAttempt &&
            activeRequiredLens &&
            countCompletedLensPassRounds(roundsForExit, activeRequiredLens) <
              MAX_REQUIRED_LENS_ATTEMPTS &&
            (updatedRound.number < state.max_rounds ||
              (updatedRound.beyond_round_cap && canRetryExtraLensRound))
          ) {
            // Invalid required lens pass does not satisfy the gate; retry once (max 2 attempts per lens).
            const isBeyondCapRetry = updatedRound.number >= state.max_rounds;
            nextFocusedRound = buildNextFocusedRoundRecord(
              projectId,
              state,
              roundsForExit,
              readyAgents,
              activeRequiredLens,
              isBeyondCapRetry ? { beyondRoundCap: true } : undefined
            );
            const lensLabel = formatFocusedPassLensLabel(activeRequiredLens);
            effectiveEnd = {
              end: false,
              reason: null,
              converged: exitEval.converged,
              deadlockedObjectionIds: [],
              explanation: `${lensLabel} pass did not produce a valid result; scheduling retry ${activeRequiredLens} pass (round ${nextFocusedRound.number}${isBeyondCapRetry ? ', beyond round cap' : ''}).`,
            };
          } else if (
            !effectiveEnd.end &&
            focusedPassesEnabled &&
            exitEval.converged &&
            updatedRound.number < effectiveMinRounds &&
            updatedRound.number < state.max_rounds
          ) {
            // Rule 2a: converged before minimum rounds -> next round is a lean focused pass
            nextFocusedRound = buildNextFocusedRoundRecord(
              projectId,
              state,
              roundsForExit,
              readyAgents,
              false
            );
          } else if (
            effectiveEnd.end &&
            effectiveEnd.reason === 'early_exit' &&
            requiredLenses.length > 0 &&
            updatedRound.number < state.max_rounds
          ) {
            // Rule 2b: required lens gates -> run each missing required lens in order before early_exit
            const nextRequiredLens = getNextUnsatisfiedRequiredLens(roundsForExit, requiredLenses);
            if (nextRequiredLens !== null) {
              nextFocusedRound = buildNextFocusedRoundRecord(
                projectId,
                state,
                roundsForExit,
                readyAgents,
                nextRequiredLens
              );
              const lensLabel = formatFocusedPassLensLabel(nextRequiredLens);
              effectiveEnd = {
                end: false,
                reason: null,
                converged: true,
                deadlockedObjectionIds: [],
                explanation: `${lensLabel} gate: running a focused ${nextRequiredLens} pass (round ${nextFocusedRound.number}) before early exit.`,
              };
            }
          } else if (
            effectiveEnd.end &&
            (effectiveEnd.reason === 'cap_reached' || effectiveEnd.reason === 'early_exit') &&
            updatedRound.number >= state.max_rounds &&
            requiredLenses.length > 0 &&
            canRunExtraLensRound
          ) {
            // Rule 2c (Batch 6J): run unsatisfied required lenses beyond maxRounds (at most 2 extra rounds)
            // when no blocking items are open and token budget allows.
            const nextRequiredLens = getNextUnsatisfiedRequiredLens(roundsForExit, requiredLenses);
            if (
              nextRequiredLens !== null &&
              countCompletedLensPassRounds(roundsForExit, nextRequiredLens) <
                MAX_REQUIRED_LENS_ATTEMPTS
            ) {
              nextFocusedRound = buildNextFocusedRoundRecord(
                projectId,
                state,
                roundsForExit,
                readyAgents,
                nextRequiredLens,
                { beyondRoundCap: true }
              );
              const lensLabel = formatFocusedPassLensLabel(nextRequiredLens);
              effectiveEnd = {
                end: false,
                reason: null,
                converged: true,
                deadlockedObjectionIds: [],
                explanation: `Focused pass: ${lensLabel} (beyond round cap) scheduled as round ${nextFocusedRound.number}.`,
              };
            }
          }
        }

        if (!enterStallRuling && effectiveEnd.end && effectiveEnd.reason) {
          updatedRound.outcome = effectiveEnd.reason;
          updatedRound.end_reason = effectiveEnd.reason;
        }

        state = withPersistedTicker({
          ...state,
          ...nextRunTokensState,
          ...(nextFocusedRound ? { current_round: nextFocusedRound.number } : {}),
          ...(nextFocusedRound?.beyond_round_cap
            ? { extra_lens_rounds_used: extraLensRoundsUsed + 1 }
            : {}),
          token_budget_warned: nextTokenBudgetWarned,
          current_agent_id: null,
          current_agent_name: null,
        });

        const coverageCheckSummaryLine = getRoundCoverageCheckLine(
          updatedRound,
          updatedRound.lens === 'coverage'
            ? getListedCoveragePartIds(approvedReq.content, COVERAGE_REQUIREMENT_PART_OPTIONS).length
            : undefined
        );
        const summaryHeading =
          updatedRound.kind === 'focused' && updatedRound.lens
            ? updatedRound.beyond_round_cap
              ? `Round ${updatedRound.number} Summary — Focused pass: ${formatFocusedPassLensLabel(updatedRound.lens)} (beyond round cap)`
              : `Round ${updatedRound.number} Summary — Focused pass (${updatedRound.lens})`
            : `Round ${updatedRound.number} Summary`;
        const summaryLines = [
          summaryHeading,
          correctedRollingSummary,
          ...(coverageCheckSummaryLine ? [coverageCheckSummaryLine] : []),
          ...(failedLensWarning ? [`Warning: ${failedLensWarning}.`] : []),
          '',
          `Ledger changes: ${allAppliedCreates.length} created${allAppliedCreates.length > 0 ? ` (${allAppliedCreates.join(', ')})` : ''} · ${applied.appliedUpdates.length + autoAccepted.acceptedProposalIds.length} updated · ${applied.mergedObjections.length} repeated objection(s) merged.`,
          ...(autoAccepted.acceptedProposalIds.length > 0
            ? [`Accepted (all agents agreed): ${autoAccepted.acceptedProposalIds.join(', ')}.`]
            : []),
          ...(autoAccepted.needsUserApprovalIds.length > 0
            ? [`NEEDS YOUR DECISION (changes an approved requirement): ${autoAccepted.needsUserApprovalIds.join(', ')}.`]
            : []),
          ...(combinedCoverageNote ? [combinedCoverageNote] : []),
          ...(applied.rejectedOps.length > 0
            ? [`Rejected operations: ${applied.rejectedOps.join(' ')}`]
            : []),
        ];
        const summaryMsg = buildDiscussionEventMessage(
          projectId,
          updatedRound.number,
          'round_summary',
          summaryLines.join('\n'),
          {
            model_used: modelUsedLabel,
            tokens_in: tokensIn,
            tokens_out: tokensOut,
            ...(tokensThinking > 0 ? { tokens_thinking: tokensThinking } : {}),
            latency_ms: latencyMs,
            raw_response: rawText,
            ...(lastOrchRepairInfo ? { repair_info: lastOrchRepairInfo } : {}),
            ...(lastOrchTokenBreakdown.length > 0 ? { token_breakdown: lastOrchTokenBreakdown } : {}),
          }
        );

        // Atomically save ledger, round, run state AND round_summary event (H-07)
        let orchDiscarded: CollabRunRecord | null = null;
        await db.transaction(
          'rw',
          [db.ledger_items, db.rounds, db.messages, db.settings],
          async () => {
            const freshRaw = await db.settings.get(collabRunSettingKey(projectId));
            const fresh = parseStoredRunState(projectId, freshRaw?.value);
            if (!fresh || fresh.status !== 'running' || stopRequests.has(projectId)) {
              orchDiscarded = fresh ?? createIdleRunState(projectId);
              return;
            }
            if (finalLedger.length > 0) {
              await db.ledger_items.bulkPut(finalLedger);
            }
            await db.rounds.put(updatedRound);
            await putDiscussionMessageInTx(projectId, summaryMsg);
            if (nextFocusedRound) {
              const nextLensTicker = nextFocusedRound.beyond_round_cap
                ? `Focused pass: ${formatFocusedPassLensLabel(nextFocusedRound.lens!)} (beyond round cap)`
                : `Focused pass: ${nextFocusedRound.lens}`;
              appendTickerEvent(projectId, nextLensTicker, 'done', {
                key: `round-start-${nextFocusedRound.number}`,
                setLiveStatus: true,
              });
              await db.rounds.put(nextFocusedRound);
              state = withPersistedTicker(state);
            }
            const now = Date.now();
            await db.settings.put({
              key: collabRunSettingKey(projectId),
              value: JSON.stringify({ ...state, updated_at: now }),
              updated_at: now,
            });
          }
        );
        if (orchDiscarded) return orchDiscarded;

        if (enterStallRuling || nextFocusedRound) {
          await emitStoreUpdate(
            projectId,
            ['ledger', 'rounds', 'messages', 'run_state'],
            callbacks
          );
          continue;
        }

        if (effectiveEnd.end && effectiveEnd.reason) {
          const waivedAtExit =
            effectiveEnd.reason === 'early_exit'
              ? getWaivedRequiredLenses(roundsForExit, requiredLenses)
              : [];
          const exitExplanation =
            waivedAtExit.length > 0
              ? `${effectiveEnd.explanation} ${waivedAtExit.map(formatWaivedLensExitSentence).join(' ')}`
              : effectiveEnd.explanation;
          const ended = await finalizeRun(
            state,
            effectiveEnd.reason,
            exitExplanation,
            effectiveEnd.deadlockedObjectionIds,
            updatedRound.number,
            { requireRunning: true }
          );
          await emitStoreUpdate(
            projectId,
            ['ledger', 'rounds', 'messages', 'run_state', 'workspace'],
            callbacks
          );
          return ended;
        }

        await emitStoreUpdate(
          projectId,
          ['ledger', 'rounds', 'messages', 'run_state'],
          callbacks
        );
      }

      // STEP 3: Orchestrator stall ruling (only entered when step === 'stall_ruling')
      if (round.step === 'stall_ruling') {
        const preRulingState = await getRunState(projectId);
        if (signal.aborted || stopRequests.has(projectId) || preRulingState.status !== 'running') {
          return preRulingState;
        }

        if (pauseRequests.has(projectId)) {
          pauseRequests.delete(projectId);
          appendTickerEvent(projectId, 'Review paused', 'done', {
            key: 'pause-req',
            setLiveStatus: false,
          });
          state = withPersistedTicker({
            ...preRulingState,
            status: 'paused',
            interrupted: false,
            pause_requested: false,
            current_agent_id: null,
            current_agent_name: null,
          });
          const discarded = await saveRunStateIfRunning(projectId, state);
          if (discarded) return discarded;
          await emitStoreUpdate(projectId, ['run_state', 'workspace'], callbacks);
          return state;
        }

        const ledger = await listLedgerItems(projectId);
        const roundsForRuling = [
          ...allRounds.filter((r) => r.number !== round!.number),
          round,
        ].sort((a, b) => a.number - b.number);
        const stall = detectStall(roundsForRuling, ledger, round.number, {
          ...resolveRunExitOptions(preRulingState),
          maxRounds: preRulingState.max_rounds,
          stallRulingEnabled: isStallRulingEnabled(preRulingState.depth),
        });
        const stalledItems = stall.stalled
          ? stall.itemIds
              .map((id) => ledger.find((i) => i.id === id))
              .filter((i): i is LedgerItemRecord => Boolean(i))
          : [];

        if (!stall.stalled || stalledItems.length === 0) {
          const completedRound: RoundRecord = {
            ...round,
            status: ENGINE_ROUND_STATUS.COMPLETE,
            step: 'complete',
            completed_at: round.completed_at ?? Date.now(),
          };
          let clearDiscarded: CollabRunRecord | null = null;
          await db.transaction('rw', [db.rounds, db.settings], async () => {
            const freshRaw = await db.settings.get(collabRunSettingKey(projectId));
            const fresh = parseStoredRunState(projectId, freshRaw?.value);
            if (!fresh || fresh.status !== 'running' || stopRequests.has(projectId)) {
              clearDiscarded = fresh ?? createIdleRunState(projectId);
              return;
            }
            await db.rounds.put(completedRound);
          });
          if (clearDiscarded) return clearDiscarded;
          await emitStoreUpdate(projectId, ['rounds', 'run_state'], callbacks);
          continue;
        }

        const stallReason = stall.reason ?? 'deadlock';
        const orchModel = orchestrator.model_id ? modelsById.get(orchestrator.model_id) : undefined;
        const rulingKey = `stall-ruling-r${round.number}`;

        await emitStatusAndTicker(
          projectId,
          `Round ${round.number}/${state.max_rounds} · Orchestrator is ruling on stalled items`,
          'Orchestrator is ruling on stalled items',
          'in_progress',
          callbacks,
          { key: rulingKey, setLiveStatus: true }
        );

        state = withPersistedTicker({
          ...preRulingState,
          current_round: round.number,
          current_agent_id: orchestrator.id,
          current_agent_name: orchestrator.name,
        });
        const setRulingDiscarded = await saveRunStateIfRunning(projectId, state);
        if (setRulingDiscarded) return setRulingDiscarded;
        await emitStoreUpdate(projectId, ['run_state'], callbacks);

        const useFailoverStandIn =
          state.test_mode && isFailoverTestScenario(state.test_scenario);

        let rawText = '';
        let tokensIn = 0;
        let tokensOut = 0;
        let tokensThinking = 0;
        let latencyMs = 0;
        let modelUsedLabel = '';
        let activeOrchestrator = orchestrator;
        let activeOrchModel: ModelRecord | null = orchModel ?? null;
        let activeRulingMessages: ProviderMessage[] = [];
        let lastRulingRepairInfo: RepairRetryInfo | null = null;
        let lastRulingTokenBreakdown: ModelTokenBreakdownEntry[] = [];

        const buildForRulingModel = (
          targetModel: ModelRecord | null,
          handoff: CallAgentModelHandoff | null
        ) => {
          const win = resolveContextWindow(targetModel, state.test_mode && !useFailoverStandIn);
          const built = buildStallRulingContext({
            orchestrator: activeOrchestrator,
            orchestratorPrompt: orchestratorPromptRaw ?? DEFAULT_ORCHESTRATOR_PROMPT,
            approvedReq,
            ledger,
            stalledItems,
            stallReason,
            rounds: roundsForRuling,
            previousSummary: round!.summary || prevRound?.summary || '',
            roundNumber: round!.number,
            maxRounds: state.max_rounds,
            contextWindow: win,
            handoff: handoff
              ? {
                  previousModelName: handoff.fromModelName,
                  step: 'orchestrator_update',
                }
              : null,
          });
          if (!built.ok) return { ok: false as const, error: built.error };
          return {
            ok: true as const,
            messages: built.messages,
            contextWindow: win,
            brief: {
              estimated_tokens: built.trim.estimatedTokens,
              context_window: built.trim.contextWindow,
              trimmed_sections: built.trim.trimmedSections,
            },
          };
        };

        if (state.test_mode && !useFailoverStandIn) {
          const built = buildForRulingModel(orchModel ?? null, null);
          if (!built.ok) {
            markTickerItemState(projectId, rulingKey, 'problem', 'Stall ruling paused');
            state = withPersistedTicker({
              ...state,
              status: 'paused',
              paused_error: {
                agent_id: orchestrator.id,
                agent_name: orchestrator.name,
                kind: 'orchestrator',
                model_id: orchModel?.id ?? null,
                model_name: orchModel?.display_name ?? 'Unassigned',
                error_type: 'bad_request',
                message: built.error,
                at: Date.now(),
              },
            });
            const discarded = await saveRunStateIfRunning(projectId, state);
            if (discarded) return discarded;
            await emitStoreUpdate(projectId, ['run_state', 'workspace'], callbacks);
            return state;
          }
          activeRulingMessages = built.messages;
          const slept = await sleepAbortable(40, signal);
          if (!slept || stopRequests.has(projectId)) return getRunState(projectId);
          const simulated = generateTestStallRulingResponse({
            roundNumber: round.number,
            stalledItems,
          });
          rawText = simulated.rawText;
          tokensIn = simulated.tokensIn;
          tokensOut = simulated.tokensOut;
          latencyMs = simulated.latencyMs;
          modelUsedLabel = `Test Stand-In (${state.test_scenario ?? 'stall_ruling'})`;
        } else {
          const makeRulingCallOpts = (
            targetAgent: AgentRecord,
            targetModel: ModelRecord | null,
            maxTok: number,
            thinkingEffort?: import('@/providers/types').ThinkingEffort,
            disableFailover = false
          ) => ({
            agent: targetAgent,
            initialModel: targetModel,
            round: round!.number,
            step: 'orchestrator_update' as const,
            temperature: 0.2,
            maxTokens: resolveOutputMaxTokens(maxTok, targetModel),
            ...(thinkingEffort ? { thinkingEffort } : {}),
            ...(disableFailover ? { disableFailover: true } : {}),
            signal,
            onStatus: (msg: string) => {
              updateProjectRunSnapshot(projectId, { liveStatus: msg, lastActivityAt: Date.now() }, []);
              safeCallStatus(callbacks.onStatus, msg);
            },
            onTicker: (label: string, tState: import('@/db/types').CollabTickerState, opts?: { key?: string; setLiveStatus?: boolean }) => {
              appendTickerEvent(projectId, label, tState, opts);
            },
            buildRequest: (m: ModelRecord, handoff: CallAgentModelHandoff | null) => {
              const b = buildForRulingModel(m, handoff);
              if (b.ok) {
                activeRulingMessages = b.messages;
              }
              return b;
            },
            getMinimumContextTokens: (handoff: CallAgentModelHandoff) =>
              computeMinimumStallRulingHandoffTokens({
                orchestrator: activeOrchestrator,
                orchestratorPrompt: orchestratorPromptRaw ?? DEFAULT_ORCHESTRATOR_PROMPT,
                approvedReq,
                ledger,
                stalledItems,
                stallReason,
                rounds: roundsForRuling,
                previousSummary: round!.summary || prevRound?.summary || '',
                roundNumber: round!.number,
                maxRounds: state.max_rounds,
                handoff: {
                  previousModelName: handoff.fromModelName,
                  step: 'orchestrator_update',
                },
              }),
            canSwapGuard: disableFailover
              ? undefined
              : async () => {
                  if (signal.aborted || stopRequests.has(projectId)) return false;
                  const fresh = await getRunState(projectId);
                  return fresh.status === 'running';
                },
            getSwapState: disableFailover
              ? undefined
              : async () => {
                  const fresh = await getRunState(projectId);
                  return {
                    swapCount: fresh.swap_count ?? 0,
                    confirmedAtCount: fresh.thrash_confirmed_at_count ?? 0,
                  };
                },
            getRunFailedModels: disableFailover
              ? undefined
              : async () => (await getRunState(projectId)).tried_failed_models ?? {},
            onModelFailedInRun: disableFailover
              ? undefined
              : (mId: string, entry: RunFailedModelEntry) =>
                  recordFailedModelInRun(projectId, mId, entry),
            onSwap: async (event: Parameters<NonNullable<Parameters<typeof callAgentModel>[0]['onSwap']>>[0]) => {
              modelsById.set(event.toModel.id, event.toModel);
              activeOrchestrator = { ...activeOrchestrator, model_id: event.toModel.id };
              agentsById.set(activeOrchestrator.id, activeOrchestrator);
              const next = await handleRunModelSwap(projectId, round!.number, 'orchestrator_update', event, callbacks);
              if (next) state = { ...state, swap_count: next.swap_count, last_swap_notice: next.last_swap_notice };
            },
            deps: {
              invokeModel: callModel,
              hasModelKey: defaultHasModelKey,
              commitSwap: makeCommitRunModelSwap(projectId, round!.number, 'orchestrator_update'),
              sleep: sleepAbortable,
            },
          });

          const rulingRetryRes = await executeWithTruncationRetries({
            stepKind: 'orchestrator_update',
            stepLabel: 'Orchestrator stall ruling',
            agent: activeOrchestrator,
            initialModel: activeOrchModel,
            allowRetries: !state.test_mode,
            isAborted: () => Boolean(signal.aborted || stopRequests.has(projectId)),
            onStatus: (msg) => {
              updateProjectRunSnapshot(projectId, { liveStatus: msg, lastActivityAt: Date.now() }, []);
              safeCallStatus(callbacks.onStatus, msg);
            },
            onTicker: (label, tState, opts) => {
              appendTickerEvent(projectId, label, tState, opts);
            },
            tickerKey: `trunc-ruling-r${round.number}`,
            invokeAttempt: async ({ agent: attemptAgent, model: attemptModel, maxTokens, thinkingEffort, disableFailover }) =>
              callAgentModel(
                makeRulingCallOpts(attemptAgent, attemptModel, maxTokens, thinkingEffort, disableFailover)
              ),
          });

          if (rulingRetryRes.kind === 'aborted' || signal.aborted || stopRequests.has(projectId)) {
            return getRunState(projectId);
          }
          if (rulingRetryRes.kind === 'error') {
            return pauseRunForWrapperResult(projectId, state, activeOrchestrator, rulingRetryRes.failure, callbacks, {
              in: rulingRetryRes.tokensIn,
              out: rulingRetryRes.tokensOut,
              thinking: rulingRetryRes.tokensThinking,
            });
          }

          activeOrchestrator = rulingRetryRes.agent;
          activeOrchModel = rulingRetryRes.model;
          agentsById.set(activeOrchestrator.id, activeOrchestrator);
          rawText = rulingRetryRes.rawText;
          tokensIn = rulingRetryRes.tokensIn;
          tokensOut = rulingRetryRes.tokensOut;
          tokensThinking = rulingRetryRes.tokensThinking;
          latencyMs = rulingRetryRes.latencyMs;
          modelUsedLabel = rulingRetryRes.modelUsedLabel;
          let rulingWasTruncated = rulingRetryRes.wasTruncated;
          const rulingThoughtOnly = rulingRetryRes.thoughtOnly;
          let rulingLastBudgetUsed = rulingRetryRes.budgetUsed;
          let rulingLastTokensOut = rulingRetryRes.lastTokensOut;
          let rulingLastTokensThinking = rulingRetryRes.lastTokensThinking;
          const rulingTokenBreakdown = rulingRetryRes.tokenBreakdown;
          let rulingRepairInfo: RepairRetryInfo | null = null;

          let rulingValidation = parseAndValidateStallRuling(rawText, stalledItems);
          if (!rulingValidation.ok && !state.test_mode && activeOrchModel && !rulingWasTruncated && !rulingThoughtOnly) {
            const originalModelLabel = modelUsedLabel;
            await emitStatusAndTicker(
              projectId,
              `Round ${round.number}/${state.max_rounds} · Repairing orchestrator stall ruling JSON...`,
              'Repairing stall ruling',
              'waiting',
              callbacks,
              { key: `repair-ruling-r${round.number}`, setLiveStatus: true }
            );
            const repairHeader = [
              wrapUntrustedData('Stall Ruling Validation Errors', `- ${rulingValidation.errors.join('\n- ')}`),
              '',
              'Return ONLY corrected valid JSON matching the Orchestrator Stall-Ruling Protocol.',
              '',
            ].join('\n');
            const rulingRepairBudget =
              activeOrchModel.provider_type === 'gemini'
                ? resolveOutputMaxTokens(GEMINI_ORCH_UPDATE_MAX_TOKENS, activeOrchModel)
                : getEscalatedOutputMaxTokens(2_200, 1, activeOrchModel);
            const repairRes = await callAgentModel({
              agent: activeOrchestrator,
              initialModel: activeOrchModel,
              round: round.number,
              step: 'orchestrator_update',
              temperature: 0,
              maxTokens: rulingRepairBudget,
              thinkingEffort: getThinkingEffortForAttempt(
                activeOrchModel.provider_type,
                activeOrchModel.model_id,
                0
              ),
              signal,
              onStatus: (msg) => {
                updateProjectRunSnapshot(projectId, { liveStatus: msg, lastActivityAt: Date.now() }, []);
                safeCallStatus(callbacks.onStatus, msg);
              },
              onTicker: (label, tState, opts) => {
                appendTickerEvent(projectId, label, tState, opts);
              },
              buildRequest: (targetModel, handoff) => {
                const win = resolveContextWindow(targetModel, false);
                const sys = activeRulingMessages[0]?.content ?? '';
                const maxRawChars = computeRepairRawCharLimit(win, sys, repairHeader);
                const handoffPrefix = handoff
                  ? `Handoff notice: taking over ${activeOrchestrator.name} from ${handoff.fromModelName} to repair round ${round!.number} stall ruling.\n\n`
                  : '';
                const wrappedRaw = wrapUntrustedData('Previous Output', rawText.slice(0, maxRawChars));
                return {
                  ok: true as const,
                  messages: [
                    activeRulingMessages[0],
                    {
                      role: 'user',
                      content: `${handoffPrefix}${repairHeader}${wrappedRaw}`,
                    },
                  ],
                  brief: {
                    estimated_tokens: Math.ceil((sys.length + repairHeader.length + wrappedRaw.length) / 4),
                    context_window: win,
                    trimmed_sections: rawText.length > maxRawChars ? ['truncated raw output quote'] : [],
                  },
                };
              },
              getMinimumContextTokens: () =>
                Math.ceil(((activeRulingMessages[0]?.content ?? '').length + repairHeader.length + 256) / 4),
              canSwapGuard: async () => {
                if (signal.aborted || stopRequests.has(projectId)) return false;
                const fresh = await getRunState(projectId);
                return fresh.status === 'running';
              },
              getSwapState: async () => {
                const fresh = await getRunState(projectId);
                return {
                  swapCount: fresh.swap_count ?? 0,
                  confirmedAtCount: fresh.thrash_confirmed_at_count ?? 0,
                };
              },
              getRunFailedModels: async () => (await getRunState(projectId)).tried_failed_models ?? {},
              onModelFailedInRun: (mId, entry) => recordFailedModelInRun(projectId, mId, entry),
              onSwap: async (event) => {
                modelsById.set(event.toModel.id, event.toModel);
                activeOrchestrator = { ...activeOrchestrator, model_id: event.toModel.id };
                agentsById.set(activeOrchestrator.id, activeOrchestrator);
                const next = await handleRunModelSwap(projectId, round!.number, 'orchestrator_update', event, callbacks);
                if (next) state = { ...state, swap_count: next.swap_count, last_swap_notice: next.last_swap_notice };
              },
              deps: {
                hasModelKey: defaultHasModelKey,
                commitSwap: makeCommitRunModelSwap(projectId, round.number, 'orchestrator_update'),
                sleep: sleepAbortable,
              },
            });
            if (repairRes.kind === 'aborted' || signal.aborted || stopRequests.has(projectId)) {
              return getRunState(projectId);
            }
            if (repairRes.kind !== 'ok') {
              return pauseRunForWrapperResult(projectId, state, activeOrchestrator, repairRes, callbacks, {
                in: tokensIn,
                out: tokensOut,
                thinking: tokensThinking,
              });
            }
            const repThinking = repairRes.result.usage.thinkingTokens ?? 0;
            rawText = repairRes.result.text;
            tokensIn += repairRes.result.usage.inputTokens;
            tokensOut += repairRes.result.usage.outputTokens;
            tokensThinking += repThinking;
            rulingLastTokensOut = repairRes.result.usage.outputTokens;
            rulingLastTokensThinking = repThinking;
            rulingLastBudgetUsed = rulingRepairBudget;
            latencyMs += repairRes.result.latencyMs;
            modelUsedLabel = repairRes.result.modelDisplayName;
            activeOrchModel = repairRes.model;
            rulingWasTruncated = Boolean(repairRes.result.truncated);
            rulingRepairInfo = {
              original_model: originalModelLabel,
              repair_model: repairRes.result.modelDisplayName,
              reason: rulingWasTruncated ? 'truncated' : 'invalid_json',
            };
            appendTokenBreakdown(
              rulingTokenBreakdown,
              repairRes.result.modelDisplayName,
              repairRes.result.usage.inputTokens,
              repairRes.result.usage.outputTokens,
              'repair',
              repThinking
            );
            rulingValidation = parseAndValidateStallRuling(rawText, stalledItems);
          }

          if (!rulingValidation.ok) {
            const failDetail = rulingWasTruncated
              ? buildTruncationPauseMessage({
                  stepLabel: 'Orchestrator stall ruling',
                  budgetUsed: rulingLastBudgetUsed,
                  tokensOut: rulingLastTokensOut,
                  tokensThinking: rulingLastTokensThinking,
                  thoughtOnly: rulingThoughtOnly,
                })
              : `Orchestrator stall ruling remained invalid after repair retry: ${rulingValidation.errors.join(' ')}`;
            markTickerItemState(projectId, rulingKey, 'problem', 'Stall ruling failed');
            const nextRunThinking = (state.tokens_thinking ?? 0) + tokensThinking;
            state = withPersistedTicker({
              ...state,
              tokens_in: state.tokens_in + tokensIn,
              tokens_out: state.tokens_out + tokensOut,
              ...(nextRunThinking > 0 ? { tokens_thinking: nextRunThinking } : {}),
              status: 'paused',
              paused_error: {
                agent_id: orchestrator.id,
                agent_name: orchestrator.name,
                kind: 'orchestrator',
                model_id: activeOrchModel?.id ?? null,
                model_name: modelUsedLabel || 'Unassigned',
                error_type: rulingWasTruncated ? 'truncated' : 'other',
                message: failDetail,
                at: Date.now(),
              },
            });
            const warnMsg = buildDiscussionEventMessage(
              projectId,
              round.number,
              'warning',
              rulingWasTruncated
                ? `${failDetail} Run paused.`
                : `Orchestrator stall ruling failed validation and the run paused.\n${rulingValidation.errors.join(' ')}`,
              {
                raw_response: rawText,
                model_used: modelUsedLabel,
                tokens_in: tokensIn,
                tokens_out: tokensOut,
                ...(tokensThinking > 0 ? { tokens_thinking: tokensThinking } : {}),
                latency_ms: latencyMs,
                ...(rulingRepairInfo ? { repair_info: rulingRepairInfo } : {}),
                ...(rulingTokenBreakdown.length > 0 ? { token_breakdown: rulingTokenBreakdown } : {}),
              }
            );
            let warnDiscarded: CollabRunRecord | null = null;
            await db.transaction('rw', [db.settings, db.messages], async () => {
              const freshRaw = await db.settings.get(collabRunSettingKey(projectId));
              const fresh = parseStoredRunState(projectId, freshRaw?.value);
              if (!fresh || fresh.status !== 'running' || stopRequests.has(projectId)) {
                warnDiscarded = fresh ?? createIdleRunState(projectId);
                return;
              }
              const now = Date.now();
              await db.settings.put({
                key: collabRunSettingKey(projectId),
                value: JSON.stringify({ ...state, updated_at: now }),
                updated_at: now,
              });
              await putDiscussionMessageInTx(projectId, warnMsg);
            });
            if (warnDiscarded) return warnDiscarded;
            await emitStoreUpdate(projectId, ['messages', 'run_state', 'workspace'], callbacks);
            return state;
          }

          lastRulingRepairInfo = rulingRepairInfo;
          lastRulingTokenBreakdown = rulingTokenBreakdown;
        }

        if (signal.aborted || stopRequests.has(projectId)) {
          return getRunState(projectId);
        }

        const validation = parseAndValidateStallRuling(rawText, stalledItems);
        if (!validation.ok) {
          markTickerItemState(projectId, rulingKey, 'problem', 'Stall ruling failed');
          state = withPersistedTicker({
            ...state,
            tokens_in: state.tokens_in + tokensIn,
            tokens_out: state.tokens_out + tokensOut,
            status: 'paused',
            paused_error: {
              agent_id: orchestrator.id,
              agent_name: orchestrator.name,
              kind: 'orchestrator',
              model_id: activeOrchModel?.id ?? null,
              model_name: modelUsedLabel || 'Unassigned',
              error_type: 'other',
              message: `Orchestrator stall ruling failed validation: ${validation.errors.join(' ')}`,
              at: Date.now(),
            },
          });
          const warnMsg = buildDiscussionEventMessage(
            projectId,
            round.number,
            'warning',
            `Orchestrator stall ruling failed validation and the run paused.\n${validation.errors.join(' ')}`,
            {
              raw_response: rawText,
              model_used: modelUsedLabel,
              tokens_in: tokensIn,
              tokens_out: tokensOut,
              latency_ms: latencyMs,
              ...(lastRulingRepairInfo ? { repair_info: lastRulingRepairInfo } : {}),
              ...(lastRulingTokenBreakdown.length > 0 ? { token_breakdown: lastRulingTokenBreakdown } : {}),
            }
          );
          let warnDiscarded: CollabRunRecord | null = null;
          await db.transaction('rw', [db.settings, db.messages], async () => {
            const freshRaw = await db.settings.get(collabRunSettingKey(projectId));
            const fresh = parseStoredRunState(projectId, freshRaw?.value);
            if (!fresh || fresh.status !== 'running' || stopRequests.has(projectId)) {
              warnDiscarded = fresh ?? createIdleRunState(projectId);
              return;
            }
            const now = Date.now();
            await db.settings.put({
              key: collabRunSettingKey(projectId),
              value: JSON.stringify({ ...state, updated_at: now }),
              updated_at: now,
            });
            await putDiscussionMessageInTx(projectId, warnMsg);
          });
          if (warnDiscarded) return warnDiscarded;
          await emitStoreUpdate(projectId, ['messages', 'run_state', 'workspace'], callbacks);
          return state;
        }

        const combinedRoundOutputs = [
          ...round.agent_outputs,
          ...(round.cross_review_outputs ?? []),
        ];
        const ruled = applyStallRulings(
          projectId,
          round.number,
          ledger,
          validation.output.rulings,
          agentsById,
          combinedRoundOutputs,
          Date.now(),
          roundsForRuling
        );

        const prevRulingsUsed =
          typeof state.stall_rulings_used === 'number'
            ? state.stall_rulings_used
            : allRounds.filter((r) => r.stall_ruling_applied).length;
        const nextRulingsUsed = prevRulingsUsed + 1;
        const nextRulingThinking = (state.tokens_thinking ?? 0) + tokensThinking;
        const nextRulingTokensState = {
          tokens_in: state.tokens_in + tokensIn,
          tokens_out: state.tokens_out + tokensOut,
          ...(nextRulingThinking > 0 ? { tokens_thinking: nextRulingThinking } : {}),
        };

        markTickerItemState(
          projectId,
          rulingKey,
          'done',
          `Orchestrator ruled on ${stalledItems.length} stalled item${stalledItems.length === 1 ? '' : 's'}`
        );

        const rulingLines = [
          validation.output.summary,
          '',
          ...validation.output.rulings.map(
            (r) => `- ${r.item_id}: **${r.decision.replace(/_/g, ' ')}** — ${r.note}`
          ),
          ...(ruled.rejectedOps.length > 0
            ? ['', `Rejected rulings: ${ruled.rejectedOps.join(' ')}`]
            : []),
        ];
        const rulingMsg = buildDiscussionEventMessage(
          projectId,
          round.number,
          null,
          rulingLines.join('\n'),
          {
            turn_phase: 'stall_ruling',
            model_used: modelUsedLabel,
            tokens_in: tokensIn,
            tokens_out: tokensOut,
            ...(tokensThinking > 0 ? { tokens_thinking: tokensThinking } : {}),
            latency_ms: latencyMs,
            raw_response: rawText,
            ...(lastRulingRepairInfo ? { repair_info: lastRulingRepairInfo } : {}),
            ...(lastRulingTokenBreakdown.length > 0 ? { token_breakdown: lastRulingTokenBreakdown } : {}),
          }
        );

        const completedRound: RoundRecord = {
          ...round,
          status: ENGINE_ROUND_STATUS.COMPLETE,
          step: 'complete',
          stall_ruling_applied: true,
          completed_at: Date.now(),
        };

        const tokenBudget = typeof state.token_budget === 'number' && state.token_budget > 0
          ? state.token_budget
          : 0;
        const usedTokensAfterRuling = totalRunTokens(nextRulingTokensState);
        const budgetExhaustedAfterRuling =
          tokenBudget > 0 && usedTokensAfterRuling >= tokenBudget;

        if (budgetExhaustedAfterRuling) {
          completedRound.outcome = 'budget_reached';
          completedRound.end_reason = 'budget_reached';
        }

        state = withPersistedTicker({
          ...state,
          ...nextRulingTokensState,
          stall_rulings_used: nextRulingsUsed,
          current_agent_id: null,
          current_agent_name: null,
        });

        let rulingDiscarded: CollabRunRecord | null = null;
        await db.transaction(
          'rw',
          [db.ledger_items, db.rounds, db.messages, db.settings],
          async () => {
            const freshRaw = await db.settings.get(collabRunSettingKey(projectId));
            const fresh = parseStoredRunState(projectId, freshRaw?.value);
            if (!fresh || fresh.status !== 'running' || stopRequests.has(projectId)) {
              rulingDiscarded = fresh ?? createIdleRunState(projectId);
              return;
            }
            if (ruled.nextLedger.length > 0) {
              await db.ledger_items.bulkPut(ruled.nextLedger);
            }
            await db.rounds.put(completedRound);
            await putDiscussionMessageInTx(projectId, rulingMsg);
            const now = Date.now();
            await db.settings.put({
              key: collabRunSettingKey(projectId),
              value: JSON.stringify({ ...state, updated_at: now }),
              updated_at: now,
            });
          }
        );
        if (rulingDiscarded) return rulingDiscarded;

        if (budgetExhaustedAfterRuling) {
          const ended = await finalizeRun(
            state,
            'budget_reached',
            `Reached token budget (${formatInt(usedTokensAfterRuling)} / ${formatInt(tokenBudget)} tokens).`,
            [],
            completedRound.number,
            { requireRunning: true }
          );
          await emitStoreUpdate(
            projectId,
            ['ledger', 'rounds', 'messages', 'run_state', 'workspace'],
            callbacks
          );
          return ended;
        }

        await emitStoreUpdate(
          projectId,
          ['ledger', 'rounds', 'messages', 'run_state'],
          callbacks
        );
      }
    }
  }

