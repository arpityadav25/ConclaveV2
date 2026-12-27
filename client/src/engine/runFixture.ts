import type {
  AgentFallbackMode,
  AgentRecord,
  CollabDepth,
  CollabRunRecord,
  LedgerItemRecord,
  MessageRecord,
  MinRoundsMode,
  ModelRecord,
  RequirementRecord,
  RequirementsContent,
  ResearchRequestItem,
  ResearchRoleMode,
  ResearchSourceRecord,
  RoundRecord,
  RunEndReason,
} from '@/db/types';
import {
  DEFAULT_DEPTH,
  DEPTH_PRESETS,
  clampDepthLimits,
  isCollabDepth,
} from './depth';
import { clampResearchConfig } from './research';

export const RUN_FIXTURE_VERSION = 1 as const;

export type RunFixtureStep =
  | 'agent_turns'
  | 'cross_review'
  | 'focused_turns'
  | 'orchestrator_update'
  | 'stall_ruling';

export interface RunFixtureModelSlot {
  slot: string;
  display_name: string;
  context_window: number;
}

export interface RunFixtureAgent {
  id: string;
  kind: 'orchestrator' | 'agent';
  name: string;
  position: number;
  primary_tag: string | null;
  secondary_tags: string[];
  model_slot: string;
  fallback_model_slots: string[];
  fallback_mode?: AgentFallbackMode;
}

export interface RunFixtureConfig {
  depth: CollabDepth;
  min_rounds: number;
  max_rounds: number;
  token_budget: number;
  block_on_open_items: boolean;
  require_cross_review_sign_off: boolean;
  engine_rules_version?: number;
  focused_passes_enabled?: boolean;
  min_rounds_mode?: MinRoundsMode;
  coverage_gate_enabled?: boolean;
}

export interface RunFixtureRecordedCall {
  round: number;
  step: RunFixtureStep;
  agent_id: string;
  agent_name: string;
  model_slot: string;
  raw_response: string;
  tokens_in?: number;
  tokens_out?: number;
  tokens_thinking?: number;
  latency_ms?: number;
}

export interface RunFixtureExpected {
  status: CollabRunRecord['status'];
  end_reason: RunEndReason | null;
  rounds_completed: number;
  ledger_statuses: Record<string, string>;
}

export interface RunFixtureResearchConfig {
  enabled: boolean;
  max_per_run: number;
  max_per_round: number;
  role_mode: ResearchRoleMode;
}

export interface RunFixtureResearchHop {
  round: number;
  step: RunFixtureStep;
  agent_id: string;
  request: ResearchRequestItem;
  result: {
    ok: boolean;
    provider: string;
    sources: Array<Omit<ResearchSourceRecord, 'id'>>;
    error?: string;
  };
}

export interface RunFixtureResearchBlock {
  config: RunFixtureResearchConfig;
  hops: RunFixtureResearchHop[];
}

export interface RunFixture {
  fixture_version: typeof RUN_FIXTURE_VERSION;
  name: string;
  exported_at: string;
  reconstructed?: boolean;
  incomplete?: boolean;
  incomplete_note?: string;
  requirements: {
    version: number;
    content: RequirementsContent;
  };
  config: RunFixtureConfig;
  model_slots: RunFixtureModelSlot[];
  agents: RunFixtureAgent[];
  calls: RunFixtureRecordedCall[];
  research?: RunFixtureResearchBlock;
  expected?: RunFixtureExpected;
}

export interface BuildRunFixtureInput {
  projectName: string;
  runState: CollabRunRecord;
  requirements: Pick<RequirementRecord, 'version' | 'content'>;
  agents: AgentRecord[];
  rounds: RoundRecord[];
  messages?: MessageRecord[];
  models?: ModelRecord[];
  ledger?: LedgerItemRecord[];
  exportedAt?: string;
}

const VALID_STEPS = new Set<RunFixtureStep>([
  'agent_turns',
  'cross_review',
  'focused_turns',
  'orchestrator_update',
  'stall_ruling',
]);
const VALID_DEPTHS = new Set<CollabDepth>(['quick', 'standard', 'deep']);
const VALID_AGENT_KINDS = new Set<'orchestrator' | 'agent'>(['orchestrator', 'agent']);
const DEFAULT_CONTEXT_WINDOW = 32_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function deepCloneRequirements(content: RequirementsContent): RequirementsContent {
  return JSON.parse(JSON.stringify(content)) as RequirementsContent;
}

/**
 * Builds a portable, secret-free RunFixture (v1) from persisted run records.
 * Strips API keys, base URLs, provider types, project IDs, and real model IDs,
 * replacing models with deterministic placeholder slots ("model_1", "model_2", ...).
 */
export function buildRunFixture(input: BuildRunFixtureInput): RunFixture {
  const depth: CollabDepth = isCollabDepth(input.runState.depth)
    ? input.runState.depth
    : DEFAULT_DEPTH;
  const limits = clampDepthLimits({
    depth,
    minRounds:
      typeof input.runState.min_rounds === 'number'
        ? input.runState.min_rounds
        : DEPTH_PRESETS[depth].minRounds,
    maxRounds: input.runState.max_rounds,
    tokenBudget:
      typeof input.runState.token_budget === 'number'
        ? input.runState.token_budget
        : DEPTH_PRESETS[depth].tokenBudget,
  });

  const modelsById = new Map<string, ModelRecord>();
  for (const m of input.models ?? []) {
    modelsById.set(m.id, m);
  }

  const slotByRealModelId = new Map<string, string>();
  const modelSlots: RunFixtureModelSlot[] = [];

  const ensureSlot = (realModelId: string | null | undefined): string => {
    const key = realModelId && realModelId.trim() ? realModelId.trim() : '__default__';
    const existing = slotByRealModelId.get(key);
    if (existing) return existing;

    const index = modelSlots.length + 1;
    const slot = `model_${index}`;
    slotByRealModelId.set(key, slot);

    const modelRecord = realModelId ? modelsById.get(realModelId) : undefined;
    const rawWindow = modelRecord?.context_window;
    const contextWindow =
      typeof rawWindow === 'number' && Number.isFinite(rawWindow) && rawWindow > 0
        ? Math.floor(rawWindow)
        : DEFAULT_CONTEXT_WINDOW;

    modelSlots.push({
      slot,
      display_name: `Model ${index}`,
      context_window: contextWindow,
    });
    return slot;
  };

  const sortedAgents = [...input.agents].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'orchestrator' ? -1 : 1;
    if (a.position !== b.position) return a.position - b.position;
    return a.id.localeCompare(b.id);
  });

  const fixtureAgents: RunFixtureAgent[] = sortedAgents.map((a) => {
    const modelSlot = ensureSlot(a.model_id);
    const fallbackSlots = (a.fallback_model_ids ?? [])
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      .map((id) => ensureSlot(id))
      .filter((slot) => slot !== modelSlot);

    return {
      id: a.id,
      kind: a.kind,
      name: a.name,
      position: a.position,
      primary_tag: a.primary_tag ?? null,
      secondary_tags: Array.isArray(a.secondary_tags) ? [...a.secondary_tags] : [],
      model_slot: modelSlot,
      fallback_model_slots: Array.from(new Set(fallbackSlots)),
      ...(a.fallback_mode ? { fallback_mode: a.fallback_mode } : {}),
    };
  });

  if (modelSlots.length === 0) {
    ensureSlot(null);
  }

  const agentSlotById = new Map<string, string>();
  const orchestratorAgent = fixtureAgents.find((a) => a.kind === 'orchestrator') ?? null;
  for (const a of fixtureAgents) {
    agentSlotById.set(a.id, a.model_slot);
  }

  // Fallback map of round -> orchestrator raw_response from round_summary messages.
  const summaryMsgByRound = new Map<number, MessageRecord>();
  const rulingMsgByRound = new Map<number, MessageRecord>();
  for (const msg of input.messages ?? []) {
    if (
      msg.event_kind === 'round_summary' &&
      typeof msg.round === 'number' &&
      typeof msg.raw_response === 'string' &&
      msg.raw_response.trim().length > 0
    ) {
      const existing = summaryMsgByRound.get(msg.round);
      if (!existing || msg.created_at >= existing.created_at) {
        summaryMsgByRound.set(msg.round, msg);
      }
    }
    if (
      msg.turn_phase === 'stall_ruling' &&
      typeof msg.round === 'number' &&
      typeof msg.raw_response === 'string' &&
      msg.raw_response.trim().length > 0
    ) {
      const existing = rulingMsgByRound.get(msg.round);
      if (!existing || msg.created_at >= existing.created_at) {
        rulingMsgByRound.set(msg.round, msg);
      }
    }
  }

  const calls: RunFixtureRecordedCall[] = [];
  const missingNotes: string[] = [];

  const sortedRounds = [...input.rounds].sort((a, b) => a.number - b.number);
  for (const round of sortedRounds) {
    const isFocusedRound = round.kind === 'focused';
    const firstPassStep: RunFixtureStep = isFocusedRound ? 'focused_turns' : 'agent_turns';
    const firstPass = [...(round.agent_outputs ?? [])].sort((a, b) => a.position - b.position);
    for (const out of firstPass) {
      const raw = typeof out.raw_response === 'string' ? out.raw_response : '';
      if (!raw.trim()) {
        missingNotes.push(`R${round.number} ${firstPassStep} ${out.agent_name} (${out.agent_id})`);
        continue;
      }
      calls.push({
        round: round.number,
        step: firstPassStep,
        agent_id: out.agent_id,
        agent_name: out.agent_name,
        model_slot: agentSlotById.get(out.agent_id) ?? modelSlots[0].slot,
        raw_response: raw,
        tokens_in: out.tokens_in,
        tokens_out: out.tokens_out,
        ...(typeof out.tokens_thinking === 'number' && out.tokens_thinking > 0
          ? { tokens_thinking: out.tokens_thinking }
          : {}),
        latency_ms: out.latency_ms,
      });
    }

    const crossReview = [...(round.cross_review_outputs ?? [])].sort(
      (a, b) => a.position - b.position
    );
    for (const out of crossReview) {
      const raw = typeof out.raw_response === 'string' ? out.raw_response : '';
      if (!raw.trim()) {
        missingNotes.push(`R${round.number} cross_review ${out.agent_name} (${out.agent_id})`);
        continue;
      }
      calls.push({
        round: round.number,
        step: 'cross_review',
        agent_id: out.agent_id,
        agent_name: out.agent_name,
        model_slot: agentSlotById.get(out.agent_id) ?? modelSlots[0].slot,
        raw_response: raw,
        tokens_in: out.tokens_in,
        tokens_out: out.tokens_out,
        ...(typeof out.tokens_thinking === 'number' && out.tokens_thinking > 0
          ? { tokens_thinking: out.tokens_thinking }
          : {}),
        latency_ms: out.latency_ms,
      });
    }

    const summaryMsg = summaryMsgByRound.get(round.number);
    const orchRaw =
      typeof round.raw_response === 'string' && round.raw_response.trim().length > 0
        ? round.raw_response
        : summaryMsg?.raw_response ?? '';

    if (orchRaw.trim().length > 0) {
      calls.push({
        round: round.number,
        step: 'orchestrator_update',
        agent_id: orchestratorAgent?.id ?? 'orchestrator',
        agent_name: orchestratorAgent?.name ?? 'Orchestrator',
        model_slot: orchestratorAgent?.model_slot ?? modelSlots[0].slot,
        raw_response: orchRaw,
        ...(typeof summaryMsg?.tokens_in === 'number' ? { tokens_in: summaryMsg.tokens_in } : {}),
        ...(typeof summaryMsg?.tokens_out === 'number'
          ? { tokens_out: summaryMsg.tokens_out }
          : {}),
        ...(typeof summaryMsg?.tokens_thinking === 'number' && summaryMsg.tokens_thinking > 0
          ? { tokens_thinking: summaryMsg.tokens_thinking }
          : {}),
        ...(typeof summaryMsg?.latency_ms === 'number'
          ? { latency_ms: summaryMsg.latency_ms }
          : {}),
      });
    } else if (!isFocusedRound) {
      missingNotes.push(`R${round.number} orchestrator_update`);
    }

    const rulingMsg = rulingMsgByRound.get(round.number);
    if (rulingMsg?.raw_response?.trim()) {
      calls.push({
        round: round.number,
        step: 'stall_ruling',
        agent_id: orchestratorAgent?.id ?? 'orchestrator',
        agent_name: orchestratorAgent?.name ?? 'Orchestrator',
        model_slot: orchestratorAgent?.model_slot ?? modelSlots[0].slot,
        raw_response: rulingMsg.raw_response,
        ...(typeof rulingMsg.tokens_in === 'number' ? { tokens_in: rulingMsg.tokens_in } : {}),
        ...(typeof rulingMsg.tokens_out === 'number' ? { tokens_out: rulingMsg.tokens_out } : {}),
        ...(typeof rulingMsg.tokens_thinking === 'number' && rulingMsg.tokens_thinking > 0
          ? { tokens_thinking: rulingMsg.tokens_thinking }
          : {}),
        ...(typeof rulingMsg.latency_ms === 'number'
          ? { latency_ms: rulingMsg.latency_ms }
          : {}),
      });
    }
  }

  const ledgerStatuses: Record<string, string> = {};
  if (input.ledger) {
    const sortedLedger = [...input.ledger].sort((a, b) => a.id.localeCompare(b.id));
    for (const item of sortedLedger) {
      ledgerStatuses[item.id] = item.status;
    }
  }

  const allRunSources: ResearchSourceRecord[] =
    input.runState.research_sources && input.runState.research_sources.length > 0
      ? input.runState.research_sources
      : sortedRounds.flatMap((r) => r.research_sources ?? []);

  const hasResearchData = Boolean(input.runState.research_enabled) || allRunSources.length > 0;
  let researchBlock: RunFixtureResearchBlock | undefined;
  if (hasResearchData) {
    const rCfg = clampResearchConfig({
      enabled: Boolean(input.runState.research_enabled),
      maxPerRun: input.runState.research_max_per_run,
      maxPerRound: input.runState.research_max_per_round,
      roleMode: input.runState.research_role_mode,
    });
    const roundByNumber = new Map<number, RoundRecord>(
      sortedRounds.map((r) => [r.number, r])
    );
    const matchesOutputResearchRequest = (
      out: RoundRecord['agent_outputs'][number],
      reqKey: string
    ): boolean => {
      const checkReqList = (list: ResearchRequestItem[] | undefined): boolean => {
        if (!Array.isArray(list)) return false;
        return list.some((item) => {
          const k =
            item.action === 'fetch_page'
              ? `fetch_page:${(item.url ?? '').trim().toLowerCase()}`
              : `search_web:${(item.query ?? '').trim().toLowerCase()}`;
          return k === reqKey;
        });
      };
      if (checkReqList(out.output?.research_requests)) return true;
      if (typeof out.raw_response === 'string' && out.raw_response.includes('research_requests')) {
        try {
          const parsed = JSON.parse(out.raw_response) as { research_requests?: ResearchRequestItem[] };
          return checkReqList(parsed.research_requests);
        } catch {
          return false;
        }
      }
      return false;
    };
    const hopMap = new Map<string, RunFixtureResearchHop>();
    for (const src of allRunSources) {
      const roundNum = typeof src.round === 'number' && src.round >= 1 ? src.round : 1;
      const roundRec = roundByNumber.get(roundNum);
      const agentId = src.requested_by_agent_id?.trim() || orchestratorAgent?.id || 'unknown';
      const reqItem: ResearchRequestItem =
        src.action === 'fetch_page'
          ? { action: 'fetch_page', url: src.url }
          : { action: 'search_web', query: src.query ?? src.title ?? '' };
      const reqKey =
        reqItem.action === 'fetch_page'
          ? `fetch_page:${(reqItem.url ?? '').trim().toLowerCase()}`
          : `search_web:${(reqItem.query ?? '').trim().toLowerCase()}`;
      const requestedInCrossReview = Boolean(
        roundRec?.cross_review_outputs?.some(
          (out) => out.agent_id === agentId && matchesOutputResearchRequest(out, reqKey)
        )
      );
      const requestedInFirstPass = Boolean(
        roundRec?.agent_outputs?.some(
          (out) => out.agent_id === agentId && matchesOutputResearchRequest(out, reqKey)
        )
      );
      const step: RunFixtureStep =
        roundRec?.kind === 'focused'
          ? 'focused_turns'
          : requestedInCrossReview && !requestedInFirstPass
            ? 'cross_review'
            : 'agent_turns';
      const hopKey = `${roundNum}|${step}|${agentId}|${reqKey}`;
      const { id: _ignoredId, ...sourceWithoutId } = src;
      const existing = hopMap.get(hopKey);
      if (existing) {
        existing.result.sources.push(sourceWithoutId);
      } else {
        hopMap.set(hopKey, {
          round: roundNum,
          step,
          agent_id: agentId,
          request: reqItem,
          result: {
            ok: true,
            provider: src.provider,
            sources: [sourceWithoutId],
          },
        });
      }
    }
    researchBlock = {
      config: {
        enabled: rCfg.enabled,
        max_per_run: rCfg.maxPerRun,
        max_per_round: rCfg.maxPerRound,
        role_mode: rCfg.roleMode,
      },
      hops: Array.from(hopMap.values()),
    };
  }

  const fixture: RunFixture = {
    fixture_version: RUN_FIXTURE_VERSION,
    name: input.projectName.trim() || 'Untitled Run',
    exported_at: input.exportedAt ?? new Date().toISOString(),
    ...(missingNotes.length > 0
      ? {
          incomplete: true,
          incomplete_note: `Missing raw model response(s) for: ${missingNotes.join(', ')}.`,
        }
      : {}),
    requirements: {
      version: input.requirements.version,
      content: deepCloneRequirements(input.requirements.content),
    },
    config: {
      depth: limits.depth,
      min_rounds: limits.minRounds,
      max_rounds: limits.maxRounds,
      token_budget: limits.tokenBudget,
      block_on_open_items: limits.blockOnOpenItems,
      require_cross_review_sign_off: limits.depth !== 'quick',
      ...(typeof input.runState.engine_rules_version === 'number'
        ? { engine_rules_version: input.runState.engine_rules_version }
        : {}),
      ...(typeof input.runState.focused_passes_enabled === 'boolean'
        ? { focused_passes_enabled: input.runState.focused_passes_enabled }
        : {}),
      ...(input.runState.min_rounds_mode === 'soft' || input.runState.min_rounds_mode === 'strict'
        ? { min_rounds_mode: input.runState.min_rounds_mode }
        : {}),
      ...(typeof input.runState.coverage_gate_enabled === 'boolean'
        ? { coverage_gate_enabled: input.runState.coverage_gate_enabled }
        : {}),
    },
    model_slots: modelSlots,
    agents: fixtureAgents,
    calls,
    ...(researchBlock ? { research: researchBlock } : {}),
    expected: {
      status: input.runState.status,
      end_reason: input.runState.end_reason ?? null,
      rounds_completed: sortedRounds.filter((r) => r.status === 'complete').length,
      ledger_statuses: ledgerStatuses,
    },
  };

  return fixture;
}

/**
 * Validates an unknown value (or JSON string) as a RunFixture v1 document.
 * Returns clear, human-readable error strings when invalid.
 */
export function validateRunFixture(
  input: unknown
): { ok: true; fixture: RunFixture } | { ok: false; errors: string[] } {
  let value = input;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch (err) {
      return {
        ok: false,
        errors: [
          `Invalid JSON: ${err instanceof Error ? err.message : 'could not parse fixture string'}.`,
        ],
      };
    }
  }

  if (!isRecord(value)) {
    return { ok: false, errors: ['Fixture must be a JSON object.'] };
  }

  const errors: string[] = [];

  if (value.fixture_version !== RUN_FIXTURE_VERSION) {
    errors.push(
      `Unsupported or missing fixture_version (expected ${RUN_FIXTURE_VERSION}, got ${JSON.stringify(value.fixture_version)}).`
    );
  }

  if (typeof value.name !== 'string' || !value.name.trim()) {
    errors.push('"name" must be a non-empty string.');
  }

  if (typeof value.exported_at !== 'string' || !value.exported_at.trim()) {
    errors.push('"exported_at" must be a non-empty ISO timestamp string.');
  }

  if (!isRecord(value.requirements)) {
    errors.push('"requirements" must be an object with "version" and "content".');
  } else {
    if (
      typeof value.requirements.version !== 'number' ||
      !Number.isInteger(value.requirements.version) ||
      value.requirements.version < 1
    ) {
      errors.push('"requirements.version" must be a positive integer.');
    }
    if (!isRecord(value.requirements.content)) {
      errors.push('"requirements.content" must be an object.');
    } else if (!isRecord(value.requirements.content.project_overview)) {
      errors.push('"requirements.content.project_overview" must be an object.');
    }
  }

  if (!isRecord(value.config)) {
    errors.push('"config" must be an object.');
  } else {
    if (typeof value.config.depth !== 'string' || !VALID_DEPTHS.has(value.config.depth as CollabDepth)) {
      errors.push('"config.depth" must be one of "quick", "standard", or "deep".');
    }
    if (
      typeof value.config.min_rounds !== 'number' ||
      !Number.isInteger(value.config.min_rounds) ||
      value.config.min_rounds < 1
    ) {
      errors.push('"config.min_rounds" must be a positive integer.');
    }
    if (
      typeof value.config.max_rounds !== 'number' ||
      !Number.isInteger(value.config.max_rounds) ||
      value.config.max_rounds < 1
    ) {
      errors.push('"config.max_rounds" must be a positive integer.');
    }
    if (
      typeof value.config.token_budget !== 'number' ||
      !Number.isFinite(value.config.token_budget) ||
      value.config.token_budget < 0
    ) {
      errors.push('"config.token_budget" must be a non-negative number.');
    }
    if (typeof value.config.block_on_open_items !== 'boolean') {
      errors.push('"config.block_on_open_items" must be a boolean.');
    }
    if (typeof value.config.require_cross_review_sign_off !== 'boolean') {
      errors.push('"config.require_cross_review_sign_off" must be a boolean.');
    }
    if (
      value.config.focused_passes_enabled !== undefined &&
      typeof value.config.focused_passes_enabled !== 'boolean'
    ) {
      errors.push('"config.focused_passes_enabled" must be a boolean when provided.');
    }
    if (
      value.config.min_rounds_mode !== undefined &&
      value.config.min_rounds_mode !== 'soft' &&
      value.config.min_rounds_mode !== 'strict'
    ) {
      errors.push('"config.min_rounds_mode" must be "soft" or "strict" when provided.');
    }
    if (
      value.config.coverage_gate_enabled !== undefined &&
      typeof value.config.coverage_gate_enabled !== 'boolean'
    ) {
      errors.push('"config.coverage_gate_enabled" must be a boolean when provided.');
    }
  }

  const slotIds = new Set<string>();
  if (!Array.isArray(value.model_slots) || value.model_slots.length === 0) {
    errors.push('"model_slots" must be a non-empty array.');
  } else {
    value.model_slots.forEach((rawSlot, idx) => {
      if (!isRecord(rawSlot)) {
        errors.push(`model_slots[${idx}] must be an object.`);
        return;
      }
      if (typeof rawSlot.slot !== 'string' || !rawSlot.slot.trim()) {
        errors.push(`model_slots[${idx}].slot must be a non-empty string.`);
      } else if (slotIds.has(rawSlot.slot)) {
        errors.push(`model_slots[${idx}].slot "${rawSlot.slot}" is duplicated.`);
      } else {
        slotIds.add(rawSlot.slot);
      }
      if (typeof rawSlot.display_name !== 'string' || !rawSlot.display_name.trim()) {
        errors.push(`model_slots[${idx}].display_name must be a non-empty string.`);
      }
      if (
        typeof rawSlot.context_window !== 'number' ||
        !Number.isFinite(rawSlot.context_window) ||
        rawSlot.context_window <= 0
      ) {
        errors.push(`model_slots[${idx}].context_window must be a positive number.`);
      }
    });
  }

  if (!Array.isArray(value.agents) || value.agents.length === 0) {
    errors.push('"agents" must be a non-empty array.');
  } else {
    let orchCount = 0;
    let agentCount = 0;
    value.agents.forEach((rawAgent, idx) => {
      if (!isRecord(rawAgent)) {
        errors.push(`agents[${idx}] must be an object.`);
        return;
      }
      if (typeof rawAgent.id !== 'string' || !rawAgent.id.trim()) {
        errors.push(`agents[${idx}].id must be a non-empty string.`);
      }
      if (
        typeof rawAgent.kind !== 'string' ||
        !VALID_AGENT_KINDS.has(rawAgent.kind as 'orchestrator' | 'agent')
      ) {
        errors.push(`agents[${idx}].kind must be "orchestrator" or "agent".`);
      } else if (rawAgent.kind === 'orchestrator') {
        orchCount += 1;
      } else {
        agentCount += 1;
      }
      if (typeof rawAgent.name !== 'string' || !rawAgent.name.trim()) {
        errors.push(`agents[${idx}].name must be a non-empty string.`);
      }
      if (typeof rawAgent.position !== 'number' || !Number.isInteger(rawAgent.position)) {
        errors.push(`agents[${idx}].position must be an integer.`);
      }
      if (typeof rawAgent.model_slot !== 'string' || !slotIds.has(rawAgent.model_slot)) {
        errors.push(`agents[${idx}].model_slot must reference a declared slot in model_slots.`);
      }
      if (!Array.isArray(rawAgent.fallback_model_slots)) {
        errors.push(`agents[${idx}].fallback_model_slots must be an array.`);
      }
    });
    if (orchCount !== 1) {
      errors.push(`"agents" must contain exactly one orchestrator (found ${orchCount}).`);
    }
    if (agentCount < 1) {
      errors.push('"agents" must contain at least one reviewing agent.');
    }
  }

  if (!Array.isArray(value.calls)) {
    errors.push('"calls" must be an array.');
  } else {
    value.calls.forEach((rawCall, idx) => {
      if (!isRecord(rawCall)) {
        errors.push(`calls[${idx}] must be an object.`);
        return;
      }
      if (
        typeof rawCall.round !== 'number' ||
        !Number.isInteger(rawCall.round) ||
        rawCall.round < 1
      ) {
        errors.push(`calls[${idx}].round must be a positive integer.`);
      }
      if (
        typeof rawCall.step !== 'string' ||
        !VALID_STEPS.has(rawCall.step as RunFixtureStep)
      ) {
        errors.push(
          `calls[${idx}].step must be one of "agent_turns", "cross_review", "focused_turns", "orchestrator_update", or "stall_ruling".`
        );
      }
      if (typeof rawCall.agent_id !== 'string' || !rawCall.agent_id.trim()) {
        errors.push(`calls[${idx}].agent_id must be a non-empty string.`);
      }
      if (typeof rawCall.agent_name !== 'string' || !rawCall.agent_name.trim()) {
        errors.push(`calls[${idx}].agent_name must be a non-empty string.`);
      }
      if (typeof rawCall.model_slot !== 'string' || !rawCall.model_slot.trim()) {
        errors.push(`calls[${idx}].model_slot must be a non-empty string.`);
      }
      if (typeof rawCall.raw_response !== 'string') {
        errors.push(`calls[${idx}].raw_response must be a string.`);
      }
    });
  }

  if (value.research !== undefined) {
    if (!isRecord(value.research)) {
      errors.push('"research" must be an object when provided.');
    } else {
      if (!isRecord(value.research.config)) {
        errors.push('"research.config" must be an object.');
      } else {
        if (typeof value.research.config.enabled !== 'boolean') {
          errors.push('"research.config.enabled" must be a boolean.');
        }
        if (
          typeof value.research.config.max_per_run !== 'number' ||
          !Number.isFinite(value.research.config.max_per_run) ||
          value.research.config.max_per_run < 0
        ) {
          errors.push('"research.config.max_per_run" must be a non-negative number.');
        }
        if (
          typeof value.research.config.max_per_round !== 'number' ||
          !Number.isFinite(value.research.config.max_per_round) ||
          value.research.config.max_per_round < 0
        ) {
          errors.push('"research.config.max_per_round" must be a non-negative number.');
        }
        if (
          value.research.config.role_mode !== 'tagged' &&
          value.research.config.role_mode !== 'all'
        ) {
          errors.push('"research.config.role_mode" must be "tagged" or "all".');
        }
      }
      if (!Array.isArray(value.research.hops)) {
        errors.push('"research.hops" must be an array.');
      } else {
        value.research.hops.forEach((hop, idx) => {
          if (!isRecord(hop)) {
            errors.push(`research.hops[${idx}] must be an object.`);
            return;
          }
          if (typeof hop.round !== 'number' || !Number.isInteger(hop.round) || hop.round < 1) {
            errors.push(`research.hops[${idx}].round must be a positive integer.`);
          }
          if (typeof hop.step !== 'string' || !VALID_STEPS.has(hop.step as RunFixtureStep)) {
            errors.push(`research.hops[${idx}].step is invalid.`);
          }
          if (typeof hop.agent_id !== 'string' || !hop.agent_id.trim()) {
            errors.push(`research.hops[${idx}].agent_id must be a non-empty string.`);
          }
          if (!isRecord(hop.request) || (hop.request.action !== 'search_web' && hop.request.action !== 'fetch_page')) {
            errors.push(`research.hops[${idx}].request must specify action "search_web" or "fetch_page".`);
          }
          if (!isRecord(hop.result) || typeof hop.result.ok !== 'boolean' || !Array.isArray(hop.result.sources)) {
            errors.push(`research.hops[${idx}].result must have boolean ok and sources array.`);
          }
        });
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, fixture: value as unknown as RunFixture };
}
