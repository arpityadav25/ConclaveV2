import { changeAgentModel, listModelSwaps, listProjectAgents } from '@/agents';
import { collabRunSettingKey, db, getSetting, SETTING_KEYS } from '@/db';
import type {
  AgentRecord,
  CollabRunRecord,
  ExpandedSectionRecord,
  FinalOutputMode,
  FinalOutputPartKey,
  FinalOutputPartStatus,
  FinalOutputRecord,
  FinalOutputResearchSourceItem,
  FinalOutputStatus,
  MessageRecord,
  ModelRecord,
  PartTokenUsage,
  ResearchSourceRecord,
} from '@/db/types';
import { resolveRunRequirements } from '@/orchestrator/requirements';
import { getModelKey, isVaultUnlocked } from '@/vault';
import { DEFAULT_ORCHESTRATOR_PROMPT } from '@seed/index';
import { runClaimsAudit } from './claimsAudit';
import { computeFinalOutputAutoChecks } from './deliverableChecks';
import { formatInt, isClaimsAuditEnabled } from './depth';
import {
  earliestCooldownEnd,
  formatCooldownTimestamp,
  isAgentModelReady,
  type RunFailedModelEntry,
} from './failover';
import {
  FINAL_OUTPUT_PART_KEYS,
  buildFinalOutputSource,
  checkRequirementsConfirmationForDeliverable,
  getFinalOutputMode,
  getFinalOutputPartLabels,
  getMissingFinalOutputParts,
  hasWrittenFinalOutputContent,
  inferFinalOutputMode,
} from './finalOutputLogic';
import {
  TRUNCATION_WARNING_TEXT,
  generateSingleFinalOutputPart,
  sanitizeDeliverableLedgerIds,
  type FinalOutputDeps,
  type GenerateFinalOutputCallbacks,
  type GeneratePartPipelineInput,
  type GeneratePartPipelineResult,
} from './finalOutputPipeline';
import { isProjectOperationLocked, withProjectOperationLock } from './locks';
import {
  getCollabTestMode,
  getRunRequiredLenses,
  getRunState,
  listLedgerItems,
  listRounds,
} from './runner';
import {
  appendTickerEvent,
  closeOpenTickerItems,
  getProjectTicker,
  markTickerItemState,
  notifyProjectStoresChanged,
  recoverOrphanedFinalOutputRecord,
  updateProjectRunSnapshot,
} from './runStore';
import { sanitizeModelOutput } from './untrusted';

async function persistTickerIfNotRunning(projectId: string): Promise<void> {
  try {
    const fresh = await getRunState(projectId);
    if (fresh.status === 'running') return;
    const ticker = getProjectTicker(projectId);
    if (ticker.length === 0) return;
    const now = Date.now();
    await db.settings.put({
      key: collabRunSettingKey(projectId),
      value: JSON.stringify({ ...fresh, ticker_events: ticker, updated_at: now }),
      updated_at: now,
    });
  } catch {
    // Non-fatal: UI snapshot already reflects closed items
  }
}

export {
  TRUNCATION_WARNING_TEXT,
  generateSingleFinalOutputPart,
  sanitizeDeliverableLedgerIds,
  type FinalOutputDeps,
  type GenerateFinalOutputCallbacks,
  type GeneratePartPipelineInput,
  type GeneratePartPipelineResult,
};

function defaultHasModelKey(model: ModelRecord): boolean {
  if (!model.has_key) return false;
  if (!isVaultUnlocked()) return true;
  return Boolean(getModelKey(model.id));
}

function toFinalOutputResearchSources(
  sources?: ReadonlyArray<ResearchSourceRecord> | null,
  maxSources = 15
): FinalOutputResearchSourceItem[] | undefined {
  if (!sources || sources.length === 0) return undefined;
  return sources.slice(-maxSources).map((s) => ({
    id: s.id,
    title: s.title,
    url: s.url,
    domain: s.domain,
    provider: s.provider,
    retrieved_at: s.retrieved_at,
  }));
}

function buildFinalOutputSwapMessage(
  projectId: string,
  roundNumber: number | null,
  swap: {
    agent_name: string;
    from_model_name: string;
    to_model_name: string;
    reason: string;
    detail: string;
    brief?: { estimated_tokens: number; context_window: number; trimmed_sections: string[] };
  }
): MessageRecord {
  const briefNote = swap.brief
    ? `Handoff brief: ~${formatInt(swap.brief.estimated_tokens)} / ${formatInt(swap.brief.context_window)} tokens${swap.brief.trimmed_sections.length > 0 ? ` (trimmed: ${swap.brief.trimmed_sections.join(', ')})` : ''}.`
    : '';
  const lines = [
    `Model swap (${swap.reason.replace(/_/g, ' ')}) on ${swap.agent_name} during final output generation: ${swap.from_model_name} → ${swap.to_model_name}.`,
    ...(swap.detail ? [`Reason: ${swap.detail}`] : []),
    ...(briefNote ? [briefNote] : []),
  ];
  return {
    id: `msg-${crypto.randomUUID()}`,
    project_id: projectId,
    channel: 'agent_discussion',
    author: 'orchestrator',
    author_agent_id: 'orchestrator',
    author_name: 'Orchestrator',
    event_kind: 'model_swap',
    content: lines.join('\n'),
    round: roundNumber,
    model_used: swap.to_model_name,
    tokens_in: 0,
    tokens_out: 0,
    latency_ms: null,
    created_at: Date.now(),
    attachment_ids: [],
    raw_response: null,
    invalid_turn: false,
  };
}

/**
 * Filters persisted per-run failures for manual Final Output runs and retries:
 * - Always keeps models with an active cooldown (cooldown_until > now).
 * - Always keeps non-transient failures (e.g. auth_error, quota_exhausted) with no cooldown.
 * - Drops stale transient failures (network_error / rate_limit with cooldown_until === null)
 *   so an otherwise active model is not permanently locked out on manual retry.
 */
export function filterFinalOutputRunFailedModels(
  runFailedModels: Record<string, RunFailedModelEntry> | null | undefined,
  now = Date.now()
): Record<string, RunFailedModelEntry> {
  if (!runFailedModels) return {};
  const filtered: Record<string, RunFailedModelEntry> = {};
  for (const [id, entry] of Object.entries(runFailedModels)) {
    if (!entry) continue;
    const hasActiveCooldown = entry.cooldown_until !== null && entry.cooldown_until > now;
    const cooldownExpired = entry.cooldown_until !== null && entry.cooldown_until <= now;
    if (cooldownExpired) continue;
    if (
      !hasActiveCooldown &&
      (entry.reason === 'network_error' || entry.reason === 'rate_limit')
    ) {
      continue;
    }
    filtered[id] = entry;
  }
  return filtered;
}

function createFinalOutputSwapHooks(
  projectId: string,
  roundNumber: number | null,
  callbacks: GenerateFinalOutputCallbacks,
  onOrchestratorUpdated: (agent: AgentRecord, model: ModelRecord) => void,
  deps: FinalOutputDeps
) {
  const commitSwap =
    deps.callAgentModelDeps?.commitSwap ??
    ((agentId, newModelId, reason, details) =>
      changeAgentModel(agentId, newModelId, reason, {
        ...details,
        allowedRunStatuses: ['ended'],
        incrementRunSwapCount: true,
        canCommit: () => !callbacks.signal?.aborted,
        buildDiscussionEvent: (swap) => buildFinalOutputSwapMessage(projectId, roundNumber, swap),
      }));

  const canSwapGuard =
    callbacks.canSwapGuard ??
    (async () => {
      if (callbacks.signal?.aborted) return false;
      const fresh = await getRunState(projectId);
      return fresh.status === 'ended';
    });

  // Do not let swaps from the earlier finished review silently block Final Output failover
  // via the thrash guard (Final Output has no thrash-confirmation UI, and triedModelIds
  // already bounds failover to at most one attempt per available model).
  const getSwapState = callbacks.getSwapState;

  const getRunFailedModels =
    callbacks.getRunFailedModels ??
    (async () => {
      const fresh = await getRunState(projectId);
      return filterFinalOutputRunFailedModels(fresh.tried_failed_models);
    });

  const onModelFailedInRun =
    callbacks.onModelFailedInRun ??
    (async (modelId: string, entry: RunFailedModelEntry) => {
      await db.transaction('rw', [db.settings], async () => {
        const fresh = await getRunState(projectId);
        if (fresh.status !== 'ended') return;
        const now = Date.now();
        const next: CollabRunRecord = {
          ...fresh,
          tried_failed_models: {
            ...(fresh.tried_failed_models ?? {}),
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
    });

  const onTicker: NonNullable<GenerateFinalOutputCallbacks['onTicker']> = (
    label,
    state,
    opts
  ) => {
    appendTickerEvent(projectId, label, state, opts);
    callbacks.onTicker?.(label, state, opts);
  };

  const onSwap: NonNullable<GenerateFinalOutputCallbacks['onSwap']> = async (event) => {
    onOrchestratorUpdated(
      {
        id: event.swap.agent_id,
      } as AgentRecord,
      event.toModel
    );
    notifyProjectStoresChanged(projectId, ['swaps', 'messages', 'run_state', 'workspace']);
    await callbacks.onSwap?.(event);
  };

  const effectiveCallbacks: GenerateFinalOutputCallbacks = {
    ...callbacks,
    canSwapGuard,
    getSwapState,
    getRunFailedModels,
    onModelFailedInRun,
    onTicker,
    onSwap,
  };

  const effectiveDeps: FinalOutputDeps = {
    ...deps,
    callAgentModelDeps: {
      hasModelKey: defaultHasModelKey,
      ...(deps.callAgentModelDeps ?? {}),
      commitSwap,
    },
  };

  return { effectiveCallbacks, effectiveDeps };
}

export function deriveOverallStatus(
  partStatus: Record<FinalOutputPartKey, FinalOutputPartStatus>,
  options: { finished?: boolean } = {}
): FinalOutputStatus {
  const vals = Object.values(partStatus);
  const completed = vals.filter((v) => v === 'complete').length;
  const partials = vals.filter((v) => v === 'partial').length;
  const failed = vals.filter((v) => v === 'failed').length;
  if (completed === vals.length) return 'complete';
  if (failed > 0 || options.finished) {
    return completed > 0 || partials > 0 ? 'partial' : 'failed';
  }
  return 'generating';
}

function deriveStoppedStatus(
  record: Pick<FinalOutputRecord, FinalOutputPartKey | 'part_status'>
): FinalOutputStatus {
  const vals = Object.values(record.part_status);
  if (vals.every((v) => v === 'complete')) return 'complete';
  return hasWrittenFinalOutputContent(record) ? 'partial' : 'failed';
}

function isDiscardErrorMessage(msg: string): boolean {
  return msg.endsWith('Result discarded.');
}

async function maybeAutoRunClaimsAudit(
  projectId: string,
  record: FinalOutputRecord,
  depth: CollabRunRecord['depth'],
  callbacks: GenerateFinalOutputCallbacks,
  deps: FinalOutputDeps
): Promise<FinalOutputRecord> {
  if (record.status !== 'complete' || !isClaimsAuditEnabled(depth)) {
    return record;
  }
  try {
    const audit = await runClaimsAudit(
      projectId,
      record.id,
      {
        onStatus: callbacks.onStatus,
        onTicker: callbacks.onTicker,
        onSwap: callbacks.onSwap,
        signal: callbacks.signal,
      },
      {
        callAgentModelDeps: deps.callAgentModelDeps,
        now: deps.now,
      },
      { skipLock: true }
    );
    const updated: FinalOutputRecord = { ...record, claims_audit: audit };
    await callbacks.onUpdate?.(updated);
    return updated;
  } catch {
    return record;
  }
}

export async function listFinalOutputs(projectId: string): Promise<FinalOutputRecord[]> {
  const rows = await db.final_outputs.where('project_id').equals(projectId).toArray();
  return rows.sort((a, b) => b.version - a.version);
}

/**
 * Recovers orphaned Final Output records stuck in 'generating' when no local
 * lock or cross-tab Web Lock is held (H-08).
 */
export async function recoverOrphanedFinalOutputs(
  projectId: string
): Promise<FinalOutputRecord[]> {
  const lockKey = `final-output:${projectId}`;
  if (isProjectOperationLocked(lockKey)) return [];

  const doRecover = async (): Promise<FinalOutputRecord[]> => {
    const existing = await db.final_outputs.where('project_id').equals(projectId).toArray();
    const orphaned = existing.filter((r) => r.status === 'generating');
    if (orphaned.length === 0) return [];

    const now = Date.now();
    const updated: FinalOutputRecord[] = [];
    for (const rec of orphaned) {
      const recovered = recoverOrphanedFinalOutputRecord(rec, now);
      if (recovered) updated.push(recovered);
    }
    if (updated.length > 0) {
      await db.final_outputs.bulkPut(updated);
      closeOpenTickerItems(projectId, 'problem', 'interrupted', now);
      appendTickerEvent(projectId, 'Incomplete plan recovered', 'problem', {
        setLiveStatus: false,
        changedStores: ['final_outputs'],
      });
      await persistTickerIfNotRunning(projectId);
    }
    return updated;
  };

  if (typeof navigator !== 'undefined' && navigator.locks?.request) {
    return navigator.locks.request(
      `conclave-op:${lockKey}`,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) return [];
        return doRecover();
      }
    );
  }
  return doRecover();
}

export async function saveFinalOutputPartEdit(
  finalOutputId: string,
  part: FinalOutputPartKey,
  text: string
): Promise<FinalOutputRecord> {
  const trimmed = sanitizeModelOutput(text);
  if (!trimmed) {
    throw new Error('Section content cannot be empty.');
  }
  const initial = await db.final_outputs.get(finalOutputId);
  if (!initial) {
    throw new Error('Final output version not found.');
  }
  const projectId = initial.project_id;
  return withProjectOperationLock(
    `final-output:${projectId}`,
    'Saving manual edit',
    async () => {
      let updated!: FinalOutputRecord;
      await db.transaction('rw', [db.final_outputs], async () => {
        const existing = await db.final_outputs.get(finalOutputId);
        if (!existing) {
          throw new Error('Final output version not found.');
        }
        const staleAudit = existing.claims_audit
          ? {
              ...existing.claims_audit,
              stale: true,
              stale_reason: 'Deliverable edited manually after this audit ran.',
            }
          : undefined;
        const next: FinalOutputRecord = {
          ...existing,
          [part]: trimmed,
          edited_at: Date.now(),
          part_status: {
            ...existing.part_status,
            [part]: 'complete',
          },
          ...(staleAudit ? { claims_audit: staleAudit } : {}),
        };
        next.status = deriveOverallStatus(next.part_status, { finished: true });
        await db.final_outputs.put(next);
        updated = next;
      });
      notifyProjectStoresChanged(projectId, ['final_outputs']);
      return updated;
    }
  );
}

async function loadGenerationContext(projectId: string) {
  const [project, runState, ledger, rounds, agents, orchPrompt, testMode, swaps] =
    await Promise.all([
      db.projects.get(projectId),
      getRunState(projectId),
      listLedgerItems(projectId),
      listRounds(projectId),
      listProjectAgents(projectId),
      getSetting(SETTING_KEYS.ORCHESTRATOR_PROMPT),
      getCollabTestMode(),
      listModelSwaps(projectId),
    ]);
  const approvedReq = await resolveRunRequirements(projectId, runState);

  if (!project) throw new Error('Project not found.');
  if (runState.status === 'running' || runState.status === 'paused') {
    throw new Error(
      `Final output cannot be generated while the collaboration run is ${runState.status}. Stop or finish the run first.`
    );
  }
  if (runState.status !== 'ended') {
    throw new Error('Complete or stop a collaboration run before generating final output.');
  }
  if (ledger.length === 0) {
    throw new Error('The ledger is empty. Run at least one collaboration round with ledger items first.');
  }

  const orchestrator = agents.find((a) => a.kind === 'orchestrator');
  if (!orchestrator) throw new Error('Orchestrator slot not found for this project.');

  const allModels = await db.models.toArray();
  const orchestratorModel =
    (orchestrator.model_id ? allModels.find((m) => m.id === orchestrator.model_id) : null) ?? null;

  if (!testMode) {
    const now = Date.now();
    const effectiveRunFailedModels = filterFinalOutputRunFailedModels(
      runState.tried_failed_models,
      now
    );
    const readiness = isAgentModelReady(orchestrator, allModels, now, {
      hasModelKey: defaultHasModelKey,
      runFailedModels: effectiveRunFailedModels,
    });
    if (!readiness.ready) {
      const candidatePool =
        orchestrator.fallback_mode === 'all_models'
          ? allModels
          : allModels.filter(
              (m) =>
                m.id === orchestrator.model_id ||
                (orchestrator.fallback_model_ids ?? []).includes(m.id)
            );
      const cooldownEntries: Array<{ cooldown_until: number | null }> = [];
      for (const m of candidatePool) {
        if (m.status === 'exhausted' && m.cooldown_until !== null && m.cooldown_until > now) {
          cooldownEntries.push({ cooldown_until: m.cooldown_until });
        }
        const rf = effectiveRunFailedModels[m.id];
        if (rf && rf.cooldown_until !== null && rf.cooldown_until > now) {
          cooldownEntries.push({ cooldown_until: rf.cooldown_until });
        }
      }
      const earliest = earliestCooldownEnd(cooldownEntries);
      if (orchestrator.fallback_mode === 'all_models' && allModels.length > 0) {
        throw new Error(
          earliest !== null
            ? `All models unavailable, earliest retry at ${formatCooldownTimestamp(earliest)}.`
            : `All models unavailable. ${readiness.reason}.`
        );
      }
      throw new Error(
        orchestrator.model_id
          ? earliest !== null
            ? `All models unavailable, earliest retry at ${formatCooldownTimestamp(earliest)}. (${readiness.reason})`
            : `The Orchestrator model is unavailable (${readiness.reason}) and no usable fallback model is configured. Reassign a model on the Agents page.`
          : 'Assign a model to the Orchestrator on the Agents page before generating final output.'
      );
    }
  }

  return {
    project,
    runState,
    ledger,
    rounds,
    approvedReq: approvedReq ?? null,
    orchestrator,
    orchestratorModel,
    orchestratorPrompt: orchPrompt ?? DEFAULT_ORCHESTRATOR_PROMPT,
    testMode,
    swaps,
  };
}

/**
 * Pure/injectable version allocator used by tests and by Dexie transactions.
 * Guarantees two sequential calls inside a lock or rw transaction never share a version.
 */
export function computeNextFinalOutputVersion(existing: Array<{ version: number }>): number {
  return existing.reduce((max, r) => Math.max(max, r.version), 0) + 1;
}

async function allocatePlaceholderRecord(
  projectId: string,
  build: (version: number) => FinalOutputRecord
): Promise<FinalOutputRecord> {
  let created!: FinalOutputRecord;
  await db.transaction('rw', [db.final_outputs], async () => {
    const existing = await db.final_outputs.where('project_id').equals(projectId).toArray();
    const version = computeNextFinalOutputVersion(existing);
    created = build(version);
    await db.final_outputs.put(created);
  });
  return created;
}

async function verifyCanPersistFinalOutput(
  projectId: string,
  recordId: string
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const [project, runState, placeholder] = await Promise.all([
    db.projects.get(projectId),
    getRunState(projectId),
    db.final_outputs.get(recordId),
  ]);
  if (!project) {
    return { ok: false, reason: 'Project was deleted while generating final output. Result discarded.' };
  }
  if (runState.status !== 'ended') {
    return {
      ok: false,
      reason: `Collaboration run state changed to "${runState.status}" while generating final output. Result discarded.`,
    };
  }
  if (!placeholder) {
    return {
      ok: false,
      reason: 'Final output record was removed (e.g. run reset) while generating. Result discarded.',
    };
  }
  return { ok: true };
}

/**
 * Generates all 3 final output parts in order, persisting after each part so
 * a failure, truncation, or cancellation keeps earlier completed parts cleanly as 'partial'.
 */
export async function generateFinalOutput(
  projectId: string,
  callbacks: GenerateFinalOutputCallbacks = {},
  deps: FinalOutputDeps = {},
  options: { mode?: FinalOutputMode } = {}
): Promise<FinalOutputRecord> {
  return withProjectOperationLock(
    `final-output:${projectId}`,
    'Final output generation',
    async () => {
      const ctx = await loadGenerationContext(projectId);
      const mode: FinalOutputMode =
        options.mode ?? inferFinalOutputMode(ctx.approvedReq?.content, ctx.project.name);
      const partLabels = getFinalOutputPartLabels(mode);
      const reqCheck = checkRequirementsConfirmationForDeliverable(ctx.approvedReq);
      const sourceMeta = {
        mode,
        unconfirmed_requirements: reqCheck.unconfirmed,
        requirements_version: ctx.approvedReq?.version ?? null,
      };
      const saveRecord = deps.saveRecord ?? (async (rec: FinalOutputRecord) => {
        await db.final_outputs.put(rec);
      });
      const nowFn = deps.now ?? (() => Date.now());
      const idFn = deps.newId ?? (() => `out-${crypto.randomUUID()}`);

      const modelsUsed: Partial<Record<FinalOutputPartKey, string>> = {};
      const partErrors: Partial<Record<FinalOutputPartKey, string>> = {};
      const partWarnings: Partial<Record<FinalOutputPartKey, string[]>> = {};
      const fallbackIdsByPart: Partial<Record<FinalOutputPartKey, string[]>> = {};
      const sanitizedIdsByPart: Partial<Record<FinalOutputPartKey, string[]>> = {};
      const remainingIdsByPart: Partial<Record<FinalOutputPartKey, string[]>> = {};
      const tokenUsageByPart: Partial<Record<FinalOutputPartKey, PartTokenUsage>> = {};
      const expandedSectionsByPart: Partial<Record<FinalOutputPartKey, ExpandedSectionRecord[]>> = {};
      const persistedSources = toFinalOutputResearchSources(ctx.runState.research_sources, 15);
      const buildMeta = () => ({
        ...sourceMeta,
        sanitized_ids: { ...sanitizedIdsByPart },
        remaining_ids: { ...remainingIdsByPart },
        token_usage: { ...tokenUsageByPart },
        ...(Object.keys(expandedSectionsByPart).length > 0
          ? { expanded_sections: { ...expandedSectionsByPart } }
          : {}),
        ...(persistedSources ? { research_sources: persistedSources } : {}),
      });

      let activeOrchestrator = ctx.orchestrator;
      let activeOrchestratorModel = ctx.orchestratorModel;
      const { effectiveCallbacks, effectiveDeps } = createFinalOutputSwapHooks(
        projectId,
        ctx.runState.current_round || null,
        callbacks,
        (_agentStub, toModel) => {
          activeOrchestrator = { ...activeOrchestrator, model_id: toModel.id };
          activeOrchestratorModel = toModel;
        },
        deps
      );

      const recordId = idFn();
      const overallTickerKey = `final-output-${recordId}`;
      updateProjectRunSnapshot(
        projectId,
        {
          finalOutputActive: true,
          lastActivityAt: Date.now(),
          liveStatus: 'Synthesizing final plan',
          statusState: 'in_progress',
        },
        []
      );
      appendTickerEvent(projectId, 'Synthesizing final plan', 'in_progress', {
        key: overallTickerKey,
        setLiveStatus: true,
      });

      let activeRecord: FinalOutputRecord | null = null;
      let currentPart: FinalOutputPartKey | null = null;
      let finalTickerClosed = false;
      let runCancelled = false;

      try {
        const record = await allocatePlaceholderRecord(projectId, (version) => ({
          id: recordId,
          project_id: projectId,
          version,
          mode,
          architecture: '',
          unresolved_tradeoffs: '',
          development_prompt: '',
          created_at: nowFn(),
          edited_at: null,
          source: buildFinalOutputSource(
            ctx.runState,
            ctx.ledger,
            modelsUsed,
            [],
            partErrors,
            partWarnings,
            fallbackIdsByPart,
            buildMeta()
          ),
          status: 'generating',
          part_status: {
            architecture: 'pending',
            unresolved_tradeoffs: 'pending',
            development_prompt: 'pending',
          },
        }));
        activeRecord = record;

        await callbacks.onUpdate?.(record);

        let wasCancelled = false;
        for (let idx = 0; idx < FINAL_OUTPUT_PART_KEYS.length; idx += 1) {
          const part = FINAL_OUTPUT_PART_KEYS[idx];
          const isLastPart = idx === FINAL_OUTPUT_PART_KEYS.length - 1;
          currentPart = part;
          const partLabel = partLabels[part];
          const partKey = `final-part-${record.id}-${part}`;
          if (callbacks.signal?.aborted) {
            wasCancelled = true;
            runCancelled = true;
            record.part_status[part] = record[part].trim() ? 'partial' : 'failed';
            partErrors[part] = 'Generation was cancelled before finishing.';
            appendTickerEvent(projectId, `${partLabel} cancelled`, 'problem', {
              key: partKey,
              setLiveStatus: false,
            });
            record.source = buildFinalOutputSource(
              ctx.runState,
              ctx.ledger,
              { ...modelsUsed },
              [],
              { ...partErrors },
              { ...partWarnings },
              { ...fallbackIdsByPart },
              buildMeta()
            );
            record.status = deriveStoppedStatus(record);
            await saveRecord({ ...record, part_status: { ...record.part_status } });
            await callbacks.onUpdate?.({ ...record, part_status: { ...record.part_status } });
            break;
          }

          appendTickerEvent(projectId, `Writing ${partLabel}...`, 'in_progress', {
            key: partKey,
            setLiveStatus: true,
          });

          const res = await generateSingleFinalOutputPart({
            projectName: ctx.project.name,
            orchestrator: activeOrchestrator,
            orchestratorModel: activeOrchestratorModel,
            orchestratorPrompt: ctx.orchestratorPrompt,
            approvedReq: ctx.approvedReq,
            ledger: ctx.ledger,
            rounds: ctx.rounds,
            runState: ctx.runState,
            testMode: ctx.testMode,
            part,
            mode,
            architectureDraft: record.architecture,
            unresolvedDraft: record.unresolved_tradeoffs,
            callbacks: effectiveCallbacks,
            deps: effectiveDeps,
          });

          if (res.agent) activeOrchestrator = res.agent;
          if (res.model) activeOrchestratorModel = res.model;

          const check = await verifyCanPersistFinalOutput(projectId, record.id);
          if (!check.ok) {
            markTickerItemState(projectId, partKey, 'problem', `${partLabel} discarded`);
            throw new Error(check.reason);
          }

          if (res.tokensIn !== undefined || res.tokensOut !== undefined) {
            tokenUsageByPart[part] = {
              tokens_in: res.tokensIn ?? 0,
              tokens_out: res.tokensOut ?? 0,
              ...(res.tokensThinking && res.tokensThinking > 0
                ? { tokens_thinking: res.tokensThinking }
                : {}),
            };
          }

          if (res.ok) {
            record[part] = res.text;
            record.part_status[part] = res.truncated ? 'partial' : 'complete';
            modelsUsed[part] = res.modelUsed;
            if (res.fallbackIds.length > 0) {
              fallbackIdsByPart[part] = res.fallbackIds;
            } else {
              delete fallbackIdsByPart[part];
            }
            if (res.warnings.length > 0) {
              partWarnings[part] = res.warnings;
            } else {
              delete partWarnings[part];
            }
            if (res.sanitizedIds && res.sanitizedIds.length > 0) {
              sanitizedIdsByPart[part] = res.sanitizedIds;
            } else {
              delete sanitizedIdsByPart[part];
            }
            if (res.remainingIds && res.remainingIds.length > 0) {
              remainingIdsByPart[part] = res.remainingIds;
            } else {
              delete remainingIdsByPart[part];
            }
            if (res.expandedSections && res.expandedSections.length > 0) {
              expandedSectionsByPart[part] = res.expandedSections;
            } else {
              delete expandedSectionsByPart[part];
            }
            delete partErrors[part];
            markTickerItemState(
              projectId,
              partKey,
              res.truncated ? 'problem' : 'done',
              res.truncated ? `${partLabel} hit token limit` : `${partLabel} ready`
            );
          } else if (res.cancelled || callbacks.signal?.aborted) {
            wasCancelled = true;
            runCancelled = true;
            record.part_status[part] = record[part].trim() ? 'partial' : 'failed';
            partErrors[part] = 'Generation was cancelled before finishing.';
            if (res.modelUsed) modelsUsed[part] = res.modelUsed;
            markTickerItemState(projectId, partKey, 'problem', `${partLabel} cancelled`);
          } else {
            record.part_status[part] = 'failed';
            partErrors[part] = res.error;
            if (res.modelUsed) modelsUsed[part] = res.modelUsed;
            markTickerItemState(projectId, partKey, 'problem', `${partLabel} failed`);
          }

          record.source = buildFinalOutputSource(
            ctx.runState,
            ctx.ledger,
            { ...modelsUsed },
            [],
            { ...partErrors },
            { ...partWarnings },
            { ...fallbackIdsByPart },
            buildMeta()
          );
          record.status = wasCancelled
            ? deriveStoppedStatus(record)
            : deriveOverallStatus(record.part_status, { finished: !res.ok || isLastPart });
          if (record.status === 'complete') {
            record.auto_checks = computeFinalOutputAutoChecks(record, ctx.approvedReq, nowFn(), {
              ledger: ctx.ledger,
              rounds: ctx.rounds,
              requiredLenses: getRunRequiredLenses(ctx.runState),
              researchSources: ctx.runState.research_sources,
              researchEnabled: Boolean(ctx.runState.research_enabled),
            });
          }

          await saveRecord({ ...record, part_status: { ...record.part_status } });
          await callbacks.onUpdate?.({ ...record, part_status: { ...record.part_status } });

          if (!res.ok) {
            break;
          }
        }

        markTickerItemState(
          projectId,
          overallTickerKey,
          record.status === 'complete' ? 'done' : 'problem',
          wasCancelled
            ? 'Final plan cancelled'
            : record.status === 'complete'
              ? 'Final plan ready'
              : record.status === 'partial'
                ? 'Final plan partially saved'
                : 'Final plan failed'
        );
        finalTickerClosed = true;
        if (record.status === 'complete') {
          return maybeAutoRunClaimsAudit(
            projectId,
            record,
            ctx.runState.depth,
            effectiveCallbacks,
            effectiveDeps
          );
        }
        return record;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unexpected error during final plan generation.';
        const discarded = isDiscardErrorMessage(message);
        if (activeRecord && activeRecord.status === 'generating' && !discarded) {
          const targetPart: FinalOutputPartKey = currentPart ?? 'architecture';
          if (activeRecord.part_status[targetPart] === 'pending') {
            activeRecord.part_status[targetPart] = 'failed';
          }
          partErrors[targetPart] = partErrors[targetPart] ?? message;
          activeRecord.source = buildFinalOutputSource(
            ctx.runState,
            ctx.ledger,
            { ...modelsUsed },
            [],
            { ...partErrors },
            { ...partWarnings },
            { ...fallbackIdsByPart },
            buildMeta()
          );
          activeRecord.status = deriveStoppedStatus(activeRecord);
          const check = await verifyCanPersistFinalOutput(projectId, activeRecord.id).catch(() => ({ ok: false as const, reason: '' }));
          if (check.ok) {
            const snapshot = { ...activeRecord, part_status: { ...activeRecord.part_status } };
            await saveRecord(snapshot).catch(() => {});
            await callbacks.onUpdate?.(snapshot);
          }
        }
        markTickerItemState(
          projectId,
          overallTickerKey,
          'problem',
          discarded ? 'Final plan discarded' : runCancelled ? 'Final plan cancelled' : 'Final plan failed'
        );
        finalTickerClosed = true;
        throw err;
      } finally {
        if (!finalTickerClosed) {
          markTickerItemState(
            projectId,
            overallTickerKey,
            'problem',
            runCancelled ? 'Final plan cancelled' : 'Final plan interrupted'
          );
        }
        closeOpenTickerItems(projectId, 'problem', runCancelled ? 'cancelled' : 'interrupted');
        updateProjectRunSnapshot(
          projectId,
          { finalOutputActive: false, liveStatus: '' },
          ['final_outputs', 'run_state']
        );
        await persistTickerIfNotRunning(projectId);
      }
    }
  );
}

/**
 * Regenerates a single part into a BRAND-NEW version, keeping the previous
 * version and the other two parts unchanged. Recomputes deterministic_fallback_ids
 * cleanly so resolved fallback warnings are cleared (M-08).
 */
export async function regenerateFinalOutputPart(
  projectId: string,
  sourceRecordId: string,
  part: FinalOutputPartKey,
  callbacks: GenerateFinalOutputCallbacks = {},
  deps: FinalOutputDeps = {}
): Promise<FinalOutputRecord> {
  return withProjectOperationLock(
    `final-output:${projectId}`,
    'Final output generation',
    async () => {
      const ctx = await loadGenerationContext(projectId);
      const sourceRecord = await db.final_outputs.get(sourceRecordId);
      if (!sourceRecord || sourceRecord.project_id !== projectId) {
        throw new Error('Source final output version not found.');
      }

      const saveRecord = deps.saveRecord ?? (async (rec: FinalOutputRecord) => {
        await db.final_outputs.put(rec);
      });
      const nowFn = deps.now ?? (() => Date.now());
      const idFn = deps.newId ?? (() => `out-${crypto.randomUUID()}`);

      const modelsUsed: Partial<Record<FinalOutputPartKey, string>> = {
        ...sourceRecord.source.models_used,
      };
      const partErrors: Partial<Record<FinalOutputPartKey, string>> = {
        ...(sourceRecord.source.part_errors ?? {}),
      };
      const partWarnings: Partial<Record<FinalOutputPartKey, string[]>> = {
        ...(sourceRecord.source.warnings ?? {}),
      };
      const hasFallbackByPart = Boolean(sourceRecord.source.deterministic_fallback_ids_by_part);
      const fallbackIdsByPart: Partial<Record<FinalOutputPartKey, string[]>> = hasFallbackByPart
        ? { ...(sourceRecord.source.deterministic_fallback_ids_by_part ?? {}) }
        : {};
      // For legacy records lacking the per-part map, seed from flat list on the regenerated part only
      // so regenerating clears stale IDs once verified.
      const legacyFlatFallbackIds = hasFallbackByPart
        ? []
        : [...(sourceRecord.source.deterministic_fallback_ids ?? [])];

      let activeOrchestrator = ctx.orchestrator;
      let activeOrchestratorModel = ctx.orchestratorModel;
      const { effectiveCallbacks, effectiveDeps } = createFinalOutputSwapHooks(
        projectId,
        ctx.runState.current_round || null,
        callbacks,
        (_agentStub, toModel) => {
          activeOrchestrator = { ...activeOrchestrator, model_id: toModel.id };
          activeOrchestratorModel = toModel;
        },
        deps
      );

      const mode: FinalOutputMode = getFinalOutputMode(sourceRecord);
      const partLabels = getFinalOutputPartLabels(mode);
      const reqCheck = checkRequirementsConfirmationForDeliverable(ctx.approvedReq);
      const sourceMeta = {
        mode,
        unconfirmed_requirements: reqCheck.unconfirmed,
        requirements_version: ctx.approvedReq?.version ?? null,
      };
      const sanitizedIdsByPart: Partial<Record<FinalOutputPartKey, string[]>> = {
        ...(sourceRecord.source.sanitized_ids ?? {}),
      };
      const remainingIdsByPart: Partial<Record<FinalOutputPartKey, string[]>> = {
        ...(sourceRecord.source.remaining_ids ?? {}),
      };
      const tokenUsageByPart: Partial<Record<FinalOutputPartKey, PartTokenUsage>> = {
        ...(sourceRecord.source.token_usage ?? {}),
      };
      const expandedSectionsByPart: Partial<Record<FinalOutputPartKey, ExpandedSectionRecord[]>> = {
        ...(sourceRecord.source.expanded_sections ?? {}),
      };
      const persistedSources =
        sourceRecord.source.research_sources ??
        toFinalOutputResearchSources(ctx.runState.research_sources, 15);
      const buildMeta = () => ({
        ...sourceMeta,
        sanitized_ids: { ...sanitizedIdsByPart },
        remaining_ids: { ...remainingIdsByPart },
        token_usage: { ...tokenUsageByPart },
        ...(Object.keys(expandedSectionsByPart).length > 0
          ? { expanded_sections: { ...expandedSectionsByPart } }
          : {}),
        ...(persistedSources ? { research_sources: persistedSources } : {}),
      });
      const partLabel = partLabels[part];
      updateProjectRunSnapshot(
        projectId,
        {
          finalOutputActive: true,
          lastActivityAt: Date.now(),
          liveStatus: `Rewriting ${partLabel}...`,
          statusState: 'in_progress',
        },
        []
      );

      let placeholderRef: FinalOutputRecord | null = null;
      let regenPartKey: string | null = null;
      let regenCancelled = false;
      try {
        const placeholder = await allocatePlaceholderRecord(projectId, (version) => ({
          id: idFn(),
          project_id: projectId,
          version,
          mode,
          architecture: sourceRecord.architecture,
          unresolved_tradeoffs: sourceRecord.unresolved_tradeoffs,
          development_prompt: sourceRecord.development_prompt,
          created_at: nowFn(),
          edited_at: null,
          source: buildFinalOutputSource(
            ctx.runState,
            ctx.ledger,
            modelsUsed,
            legacyFlatFallbackIds,
            partErrors,
            partWarnings,
            hasFallbackByPart ? fallbackIdsByPart : undefined,
            buildMeta()
          ),
          status: 'generating',
          part_status: {
            ...sourceRecord.part_status,
            [part]: 'pending',
          },
        }));
        placeholderRef = placeholder;

        await callbacks.onUpdate?.(placeholder);

        const partKey = `final-regen-${placeholder.id}-${part}`;
        regenPartKey = partKey;
        appendTickerEvent(projectId, `Rewriting ${partLabel}...`, 'in_progress', {
          key: partKey,
          setLiveStatus: true,
        });

        const res = await generateSingleFinalOutputPart({
          projectName: ctx.project.name,
          orchestrator: activeOrchestrator,
          orchestratorModel: activeOrchestratorModel,
          orchestratorPrompt: ctx.orchestratorPrompt,
          approvedReq: ctx.approvedReq,
          ledger: ctx.ledger,
          rounds: ctx.rounds,
          runState: ctx.runState,
          testMode: ctx.testMode,
          part,
          mode,
          architectureDraft: sourceRecord.architecture,
          unresolvedDraft: sourceRecord.unresolved_tradeoffs,
          callbacks: effectiveCallbacks,
          deps: effectiveDeps,
        });

        const check = await verifyCanPersistFinalOutput(projectId, placeholder.id);
        if (!check.ok) {
          markTickerItemState(projectId, partKey, 'problem', `${partLabel} discarded`);
          throw new Error(check.reason);
        }

        const nextPartStatus: Record<FinalOutputPartKey, FinalOutputPartStatus> = {
          ...sourceRecord.part_status,
        };

        let nextArchitecture = sourceRecord.architecture;
        let nextUnresolved = sourceRecord.unresolved_tradeoffs;
        let nextPrompt = sourceRecord.development_prompt;
        let wasCancelled = false;

        if (res.tokensIn !== undefined || res.tokensOut !== undefined) {
          tokenUsageByPart[part] = {
            tokens_in: res.tokensIn ?? 0,
            tokens_out: res.tokensOut ?? 0,
            ...(res.tokensThinking && res.tokensThinking > 0
              ? { tokens_thinking: res.tokensThinking }
              : {}),
          };
        }

        if (res.ok) {
          if (part === 'architecture') nextArchitecture = res.text;
          else if (part === 'unresolved_tradeoffs') {
            nextUnresolved = res.text;
          } else nextPrompt = res.text;

          if (res.fallbackIds.length > 0) {
            fallbackIdsByPart[part] = res.fallbackIds;
          } else {
            delete fallbackIdsByPart[part];
          }
          if (res.warnings.length > 0) {
            partWarnings[part] = res.warnings;
          } else {
            delete partWarnings[part];
          }
          if (res.sanitizedIds && res.sanitizedIds.length > 0) {
            sanitizedIdsByPart[part] = res.sanitizedIds;
          } else {
            delete sanitizedIdsByPart[part];
          }
          if (res.remainingIds && res.remainingIds.length > 0) {
            remainingIdsByPart[part] = res.remainingIds;
          } else {
            delete remainingIdsByPart[part];
          }
          if (res.expandedSections && res.expandedSections.length > 0) {
            expandedSectionsByPart[part] = res.expandedSections;
          } else {
            delete expandedSectionsByPart[part];
          }
          nextPartStatus[part] = res.truncated ? 'partial' : 'complete';
          modelsUsed[part] = res.modelUsed;
          delete partErrors[part];
          markTickerItemState(
            projectId,
            partKey,
            res.truncated ? 'problem' : 'done',
            res.truncated ? `${partLabel} hit token limit` : `${partLabel} updated`
          );
        } else if (res.cancelled || callbacks.signal?.aborted) {
          wasCancelled = true;
          regenCancelled = true;
          nextPartStatus[part] = sourceRecord[part].trim() ? 'partial' : 'failed';
          partErrors[part] = 'Generation was cancelled before finishing.';
          if (res.modelUsed) modelsUsed[part] = res.modelUsed;
          markTickerItemState(projectId, partKey, 'problem', `${partLabel} cancelled`);
        } else {
          nextPartStatus[part] = 'failed';
          partErrors[part] = res.error;
          if (res.modelUsed) modelsUsed[part] = res.modelUsed;
          markTickerItemState(projectId, partKey, 'problem', `${partLabel} failed`);
        }

        // Always pass the recomputed per-part map on successful regeneration so
        // resolved deterministic fallback IDs are cleared (M-08).
        const nextFallbackMap = res.ok || hasFallbackByPart ? fallbackIdsByPart : undefined;
        const nextRecord: FinalOutputRecord = {
          ...placeholder,
          architecture: nextArchitecture,
          unresolved_tradeoffs: nextUnresolved,
          development_prompt: nextPrompt,
          source: buildFinalOutputSource(
            ctx.runState,
            ctx.ledger,
            modelsUsed,
            nextFallbackMap ? [] : legacyFlatFallbackIds,
            partErrors,
            partWarnings,
            nextFallbackMap,
            buildMeta()
          ),
          status: 'failed',
          part_status: nextPartStatus,
        };
        nextRecord.status = wasCancelled
          ? deriveStoppedStatus(nextRecord)
          : deriveOverallStatus(nextPartStatus, { finished: true });
        if (nextRecord.status === 'complete') {
          nextRecord.auto_checks = computeFinalOutputAutoChecks(
            nextRecord,
            ctx.approvedReq,
            nowFn(),
            {
              ledger: ctx.ledger,
              rounds: ctx.rounds,
              requiredLenses: getRunRequiredLenses(ctx.runState),
              researchSources: ctx.runState.research_sources,
              researchEnabled: Boolean(ctx.runState.research_enabled),
            }
          );
        }

        await saveRecord(nextRecord);
        await callbacks.onUpdate?.(nextRecord);
        if (nextRecord.status === 'complete') {
          return maybeAutoRunClaimsAudit(
            projectId,
            nextRecord,
            ctx.runState.depth,
            effectiveCallbacks,
            effectiveDeps
          );
        }
        return nextRecord;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unexpected error while rewriting section.';
        if (placeholderRef && placeholderRef.status === 'generating' && !isDiscardErrorMessage(message)) {
          const nextPartStatus = { ...placeholderRef.part_status, [part]: 'failed' as const };
          partErrors[part] = partErrors[part] ?? message;
          const failedRecord: FinalOutputRecord = {
            ...placeholderRef,
            part_status: nextPartStatus,
            source: buildFinalOutputSource(
              ctx.runState,
              ctx.ledger,
              modelsUsed,
              hasFallbackByPart ? [] : legacyFlatFallbackIds,
              partErrors,
              partWarnings,
              hasFallbackByPart ? fallbackIdsByPart : undefined,
              buildMeta()
            ),
            status: deriveStoppedStatus({ ...placeholderRef, part_status: nextPartStatus }),
          };
          const check = await verifyCanPersistFinalOutput(projectId, placeholderRef.id).catch(() => ({ ok: false as const, reason: '' }));
          if (check.ok) {
            await saveRecord(failedRecord).catch(() => {});
            await callbacks.onUpdate?.(failedRecord);
          }
          if (regenPartKey) {
            markTickerItemState(projectId, regenPartKey, 'problem', `${partLabel} failed`);
          }
        }
        throw err;
      } finally {
        closeOpenTickerItems(projectId, 'problem', regenCancelled ? 'cancelled' : 'interrupted');
        updateProjectRunSnapshot(
          projectId,
          { finalOutputActive: false, liveStatus: '' },
          ['final_outputs', 'run_state']
        );
        await persistTickerIfNotRunning(projectId);
      }
    }
  );
}

/**
 * Regenerates only sections that are 'failed' or 'pending' from an existing
 * final output version, creating a new version while keeping finished sections
 * untouched. Reuses the same lock, swap handling, budget, and ticker.
 */
export async function retryMissingFinalOutputParts(
  projectId: string,
  sourceRecordId: string,
  callbacks: GenerateFinalOutputCallbacks = {},
  deps: FinalOutputDeps = {}
): Promise<FinalOutputRecord> {
  return withProjectOperationLock(
    `final-output:${projectId}`,
    'Final output generation',
    async () => {
      const ctx = await loadGenerationContext(projectId);
      const sourceRecord = await db.final_outputs.get(sourceRecordId);
      if (!sourceRecord || sourceRecord.project_id !== projectId) {
        throw new Error('Source final output version not found.');
      }

      const partsToRetry = getMissingFinalOutputParts(sourceRecord);
      if (partsToRetry.length === 0) {
        return sourceRecord;
      }

      const saveRecord = deps.saveRecord ?? (async (rec: FinalOutputRecord) => {
        await db.final_outputs.put(rec);
      });
      const nowFn = deps.now ?? (() => Date.now());
      const idFn = deps.newId ?? (() => `out-${crypto.randomUUID()}`);

      const modelsUsed: Partial<Record<FinalOutputPartKey, string>> = {
        ...sourceRecord.source.models_used,
      };
      const partErrors: Partial<Record<FinalOutputPartKey, string>> = {
        ...(sourceRecord.source.part_errors ?? {}),
      };
      const partWarnings: Partial<Record<FinalOutputPartKey, string[]>> = {
        ...(sourceRecord.source.warnings ?? {}),
      };
      const hasFallbackByPart = Boolean(sourceRecord.source.deterministic_fallback_ids_by_part);
      const fallbackIdsByPart: Partial<Record<FinalOutputPartKey, string[]>> = hasFallbackByPart
        ? { ...(sourceRecord.source.deterministic_fallback_ids_by_part ?? {}) }
        : {};
      const legacyFlatFallbackIds = hasFallbackByPart
        ? []
        : [...(sourceRecord.source.deterministic_fallback_ids ?? [])];

      let activeOrchestrator = ctx.orchestrator;
      let activeOrchestratorModel = ctx.orchestratorModel;
      const { effectiveCallbacks, effectiveDeps } = createFinalOutputSwapHooks(
        projectId,
        ctx.runState.current_round || null,
        callbacks,
        (_agentStub, toModel) => {
          activeOrchestrator = { ...activeOrchestrator, model_id: toModel.id };
          activeOrchestratorModel = toModel;
        },
        deps
      );

      const mode: FinalOutputMode = getFinalOutputMode(sourceRecord);
      const partLabels = getFinalOutputPartLabels(mode);
      const reqCheck = checkRequirementsConfirmationForDeliverable(ctx.approvedReq);
      const sourceMeta = {
        mode,
        unconfirmed_requirements: reqCheck.unconfirmed,
        requirements_version: ctx.approvedReq?.version ?? null,
      };
      const sanitizedIdsByPart: Partial<Record<FinalOutputPartKey, string[]>> = {
        ...(sourceRecord.source.sanitized_ids ?? {}),
      };
      const remainingIdsByPart: Partial<Record<FinalOutputPartKey, string[]>> = {
        ...(sourceRecord.source.remaining_ids ?? {}),
      };
      const tokenUsageByPart: Partial<Record<FinalOutputPartKey, PartTokenUsage>> = {
        ...(sourceRecord.source.token_usage ?? {}),
      };
      const expandedSectionsByPart: Partial<Record<FinalOutputPartKey, ExpandedSectionRecord[]>> = {
        ...(sourceRecord.source.expanded_sections ?? {}),
      };
      const persistedSources =
        sourceRecord.source.research_sources ??
        toFinalOutputResearchSources(ctx.runState.research_sources, 15);
      const buildMeta = () => ({
        ...sourceMeta,
        sanitized_ids: { ...sanitizedIdsByPart },
        remaining_ids: { ...remainingIdsByPart },
        token_usage: { ...tokenUsageByPart },
        ...(Object.keys(expandedSectionsByPart).length > 0
          ? { expanded_sections: { ...expandedSectionsByPart } }
          : {}),
        ...(persistedSources ? { research_sources: persistedSources } : {}),
      });
      const overallTickerKey = `final-retry-overall-${idFn()}`;
      updateProjectRunSnapshot(
        projectId,
        {
          finalOutputActive: true,
          lastActivityAt: Date.now(),
          liveStatus: 'Retrying missing sections',
          statusState: 'in_progress',
        },
        []
      );
      appendTickerEvent(projectId, 'Retrying missing sections', 'in_progress', {
        key: overallTickerKey,
        setLiveStatus: true,
      });

      let activeRecord: FinalOutputRecord | null = null;
      let currentPart: FinalOutputPartKey | null = null;
      let retryOverallClosed = false;
      let retryCancelled = false;

      try {
        const record = await allocatePlaceholderRecord(projectId, (version) => ({
          id: idFn(),
          project_id: projectId,
          version,
          mode,
          architecture: sourceRecord.architecture,
          unresolved_tradeoffs: sourceRecord.unresolved_tradeoffs,
          development_prompt: sourceRecord.development_prompt,
          created_at: nowFn(),
          edited_at: null,
          source: buildFinalOutputSource(
            ctx.runState,
            ctx.ledger,
            { ...modelsUsed },
            legacyFlatFallbackIds,
            { ...partErrors },
            { ...partWarnings },
            hasFallbackByPart ? { ...fallbackIdsByPart } : undefined,
            buildMeta()
          ),
          status: 'generating',
          part_status: {
            ...sourceRecord.part_status,
          },
        }));
        activeRecord = record;

        await callbacks.onUpdate?.({ ...record, part_status: { ...record.part_status } });

        let wasCancelled = false;
        for (let idx = 0; idx < partsToRetry.length; idx += 1) {
          const part = partsToRetry[idx];
          const isLastPart = idx === partsToRetry.length - 1;
          currentPart = part;
          const partLabel = partLabels[part];
          const partKey = `final-retry-${record.id}-${part}`;

          if (callbacks.signal?.aborted) {
            wasCancelled = true;
            retryCancelled = true;
            record.part_status[part] = record[part].trim() ? 'partial' : 'failed';
            partErrors[part] = 'Generation was cancelled before finishing.';
            appendTickerEvent(projectId, `${partLabel} cancelled`, 'problem', {
              key: partKey,
              setLiveStatus: false,
            });
            record.source = buildFinalOutputSource(
              ctx.runState,
              ctx.ledger,
              { ...modelsUsed },
              hasFallbackByPart ? [] : legacyFlatFallbackIds,
              { ...partErrors },
              { ...partWarnings },
              hasFallbackByPart ? { ...fallbackIdsByPart } : undefined,
              buildMeta()
            );
            record.status = deriveStoppedStatus(record);
            await saveRecord({ ...record, part_status: { ...record.part_status } });
            await callbacks.onUpdate?.({ ...record, part_status: { ...record.part_status } });
            break;
          }

          appendTickerEvent(projectId, `Retrying ${partLabel}...`, 'in_progress', {
            key: partKey,
            setLiveStatus: true,
          });

          const res = await generateSingleFinalOutputPart({
            projectName: ctx.project.name,
            orchestrator: activeOrchestrator,
            orchestratorModel: activeOrchestratorModel,
            orchestratorPrompt: ctx.orchestratorPrompt,
            approvedReq: ctx.approvedReq,
            ledger: ctx.ledger,
            rounds: ctx.rounds,
            runState: ctx.runState,
            testMode: ctx.testMode,
            part,
            mode,
            architectureDraft: record.architecture,
            unresolvedDraft: record.unresolved_tradeoffs,
            callbacks: effectiveCallbacks,
            deps: effectiveDeps,
          });

          if (res.agent) activeOrchestrator = res.agent;
          if (res.model) activeOrchestratorModel = res.model;

          const check = await verifyCanPersistFinalOutput(projectId, record.id);
          if (!check.ok) {
            markTickerItemState(projectId, partKey, 'problem', `${partLabel} discarded`);
            throw new Error(check.reason);
          }

          if (res.tokensIn !== undefined || res.tokensOut !== undefined) {
            tokenUsageByPart[part] = {
              tokens_in: res.tokensIn ?? 0,
              tokens_out: res.tokensOut ?? 0,
              ...(res.tokensThinking && res.tokensThinking > 0
                ? { tokens_thinking: res.tokensThinking }
                : {}),
            };
          }

          if (res.ok) {
            record[part] = res.text;
            record.part_status[part] = res.truncated ? 'partial' : 'complete';
            modelsUsed[part] = res.modelUsed;
            if (res.fallbackIds.length > 0) {
              fallbackIdsByPart[part] = res.fallbackIds;
            } else {
              delete fallbackIdsByPart[part];
            }
            if (res.warnings.length > 0) {
              partWarnings[part] = res.warnings;
            } else {
              delete partWarnings[part];
            }
            if (res.sanitizedIds && res.sanitizedIds.length > 0) {
              sanitizedIdsByPart[part] = res.sanitizedIds;
            } else {
              delete sanitizedIdsByPart[part];
            }
            if (res.remainingIds && res.remainingIds.length > 0) {
              remainingIdsByPart[part] = res.remainingIds;
            } else {
              delete remainingIdsByPart[part];
            }
            if (res.expandedSections && res.expandedSections.length > 0) {
              expandedSectionsByPart[part] = res.expandedSections;
            } else {
              delete expandedSectionsByPart[part];
            }
            delete partErrors[part];
            markTickerItemState(
              projectId,
              partKey,
              res.truncated ? 'problem' : 'done',
              res.truncated ? `${partLabel} hit token limit` : `${partLabel} ready`
            );
          } else if (res.cancelled || callbacks.signal?.aborted) {
            wasCancelled = true;
            retryCancelled = true;
            record.part_status[part] = record[part].trim() ? 'partial' : 'failed';
            partErrors[part] = 'Generation was cancelled before finishing.';
            if (res.modelUsed) modelsUsed[part] = res.modelUsed;
            markTickerItemState(projectId, partKey, 'problem', `${partLabel} cancelled`);
          } else {
            record.part_status[part] = 'failed';
            partErrors[part] = res.error;
            if (res.modelUsed) modelsUsed[part] = res.modelUsed;
            markTickerItemState(projectId, partKey, 'problem', `${partLabel} failed`);
          }

          const nextFallbackMap = res.ok || hasFallbackByPart ? fallbackIdsByPart : undefined;
          record.source = buildFinalOutputSource(
            ctx.runState,
            ctx.ledger,
            { ...modelsUsed },
            nextFallbackMap ? [] : legacyFlatFallbackIds,
            { ...partErrors },
            { ...partWarnings },
            nextFallbackMap,
            buildMeta()
          );
          record.status = wasCancelled
            ? deriveStoppedStatus(record)
            : deriveOverallStatus(record.part_status, { finished: !res.ok || isLastPart });
          if (record.status === 'complete') {
            record.auto_checks = computeFinalOutputAutoChecks(record, ctx.approvedReq, nowFn(), {
              ledger: ctx.ledger,
              rounds: ctx.rounds,
              requiredLenses: getRunRequiredLenses(ctx.runState),
              researchSources: ctx.runState.research_sources,
              researchEnabled: Boolean(ctx.runState.research_enabled),
            });
          }

          await saveRecord({ ...record, part_status: { ...record.part_status } });
          await callbacks.onUpdate?.({ ...record, part_status: { ...record.part_status } });

          if (!res.ok) {
            break;
          }
        }

        markTickerItemState(
          projectId,
          overallTickerKey,
          record.status === 'complete' ? 'done' : 'problem',
          wasCancelled
            ? 'Final plan cancelled'
            : record.status === 'complete'
              ? 'Final plan ready'
              : record.status === 'partial'
                ? 'Final plan partially saved'
                : 'Final plan failed'
        );
        retryOverallClosed = true;
        if (record.status === 'complete') {
          return maybeAutoRunClaimsAudit(
            projectId,
            record,
            ctx.runState.depth,
            effectiveCallbacks,
            effectiveDeps
          );
        }
        return record;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unexpected error while retrying missing sections.';
        const discarded = isDiscardErrorMessage(message);
        if (activeRecord && activeRecord.status === 'generating' && !discarded) {
          const targetPart: FinalOutputPartKey = currentPart ?? partsToRetry[0];
          if (activeRecord.part_status[targetPart] === 'pending') {
            activeRecord.part_status[targetPart] = 'failed';
          }
          partErrors[targetPart] = partErrors[targetPart] ?? message;
          activeRecord.source = buildFinalOutputSource(
            ctx.runState,
            ctx.ledger,
            { ...modelsUsed },
            hasFallbackByPart ? [] : legacyFlatFallbackIds,
            { ...partErrors },
            { ...partWarnings },
            hasFallbackByPart ? { ...fallbackIdsByPart } : undefined,
            buildMeta()
          );
          activeRecord.status = deriveStoppedStatus(activeRecord);
          const check = await verifyCanPersistFinalOutput(projectId, activeRecord.id).catch(() => ({ ok: false as const, reason: '' }));
          if (check.ok) {
            const snapshot = { ...activeRecord, part_status: { ...activeRecord.part_status } };
            await saveRecord(snapshot).catch(() => {});
            await callbacks.onUpdate?.(snapshot);
          }
        }
        markTickerItemState(
          projectId,
          overallTickerKey,
          'problem',
          discarded ? 'Final plan discarded' : retryCancelled ? 'Final plan cancelled' : 'Final plan failed'
        );
        retryOverallClosed = true;
        throw err;
      } finally {
        if (!retryOverallClosed) {
          markTickerItemState(
            projectId,
            overallTickerKey,
            'problem',
            retryCancelled ? 'Final plan cancelled' : 'Final plan interrupted'
          );
        }
        closeOpenTickerItems(projectId, 'problem', retryCancelled ? 'cancelled' : 'interrupted');
        updateProjectRunSnapshot(
          projectId,
          { finalOutputActive: false, liveStatus: '' },
          ['final_outputs', 'run_state']
        );
        await persistTickerIfNotRunning(projectId);
      }
    }
  );
}
