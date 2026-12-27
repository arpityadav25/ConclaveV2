import type {
  AgentRecord,
  CollabRunRecord,
  FocusedPassLens,
  LedgerItemRecord,
  MessageRecord,
  ModelRecord,
  ProjectRecord,
  RequirementRecord,
  RoundRecord,
  RunEndReason,
} from '../../db/types';
import {
  validateRunFixture,
  type RunFixture,
  type RunFixtureRecordedCall,
  type RunFixtureResearchHop,
  type RunFixtureStep,
} from '../runFixture';
import type { ResearchRequestItem } from '../../db/types';

function researchRequestKey(req: ResearchRequestItem): string {
  if (req.action === 'fetch_page') {
    return `fetch_page:${(req.url ?? '').trim().toLowerCase()}`;
  }
  return `search_web:${(req.query ?? '').trim().toLowerCase()}`;
}

export function matchRecordedResearchHop(
  hops: ReadonlyArray<RunFixtureResearchHop>,
  params: {
    round: number;
    step: string;
    agent_id: string;
    request: ResearchRequestItem;
  }
): RunFixtureResearchHop | null {
  const targetKey = researchRequestKey(params.request);
  for (const hop of hops) {
    if (
      hop.round === params.round &&
      hop.step === params.step &&
      hop.agent_id === params.agent_id &&
      researchRequestKey(hop.request) === targetKey
    ) {
      return hop;
    }
  }
  return null;
}

export interface ReplayMismatch {
  callIndex: number;
  expected: { round: number; step: RunFixtureStep; agent_id: string } | null;
  actual: { round: number; step: RunFixtureStep; agent_id: string };
  message: string;
}

export interface ReplayExhaustedAt {
  round: number;
  step: RunFixtureStep;
  agent_id: string;
  agent_name: string;
}

export interface ReplayOptions {
  projectId?: string;
  /** Optional explicit override for minRounds passed to startCollaborationRun. */
  minRoundsOverride?: number;
  /** Optional explicit override for maxRounds passed to startCollaborationRun. */
  maxRoundsOverride?: number;
  /** Optional explicit override for requiredLenses passed to startCollaborationRun. */
  requiredLensesOverride?: FocusedPassLens[];
}

export interface ReplayResult {
  runState: CollabRunRecord;
  rounds: RoundRecord[];
  ledger: LedgerItemRecord[];
  messages: MessageRecord[];
  agents: AgentRecord[];
  models: ModelRecord[];
  requirements: RequirementRecord;
  endReason: RunEndReason | null;
  exhausted: boolean;
  at?: ReplayExhaustedAt;
  mismatches: ReplayMismatch[];
  callCount: number;
}

interface ParsedOutgoingCall {
  round: number;
  step: RunFixtureStep;
  agent_id: string;
  agent_name: string;
}

let replaySeq = 0;

function ensureNodeGlobals(): void {
  if (typeof (globalThis as { window?: unknown }).window === 'undefined') {
    Object.defineProperty(globalThis, 'window', {
      value: {
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
      },
      configurable: true,
    });
  }
}

function makeOpenAiJsonResponse(
  content: string,
  promptTokens: number,
  completionTokens: number
): Response {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-replay',
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function makeExhaustedResponse(message: string): Response {
  return new Response(
    JSON.stringify({
      error: {
        message,
        type: 'invalid_request_error',
      },
    }),
    { status: 400, headers: { 'Content-Type': 'application/json' } }
  );
}

function parseOutgoingCall(
  system: string,
  user: string,
  orchestrator: { id: string; name: string }
): ParsedOutgoingCall | null {
  if (system.includes('# Orchestrator Stall-Ruling Protocol')) {
    const m = /Stall Ruling — Round (\d+) of \d+\./.exec(user);
    return {
      round: m ? Number(m[1]) : 0,
      step: 'stall_ruling',
      agent_id: orchestrator.id,
      agent_name: orchestrator.name,
    };
  }

  if (system.includes('# Orchestrator Ledger-Update Protocol')) {
    const m = /End of Round (\d+) of \d+\./.exec(user);
    return {
      round: m ? Number(m[1]) : 0,
      step: 'orchestrator_update',
      agent_id: orchestrator.id,
      agent_name: orchestrator.name,
    };
  }

  const crMatch =
    /Round (\d+) of \d+ — Cross-Review Phase\. Your agent ID is "([^"]+)" \((.+?)\)\. Follow/.exec(
      user
    );
  if (crMatch) {
    return {
      round: Number(crMatch[1]),
      step: 'cross_review',
      agent_id: crMatch[2],
      agent_name: crMatch[3],
    };
  }

  if (system.includes('# Focused Pass Protocol')) {
    const focusedMatch =
      /Focused Pass \([^)]+\) — Round (\d+) of \d+\. Your agent ID is "([^"]+)" \((.+?)\)\./.exec(
        user
      );
    if (focusedMatch) {
      return {
        round: Number(focusedMatch[1]),
        step: 'focused_turns',
        agent_id: focusedMatch[2],
        agent_name: focusedMatch[3],
      };
    }
  }

  const fpMatch =
    /Round (\d+) of \d+\. Your agent ID is "([^"]+)" \((.+?)\)\. Follow/.exec(user);
  if (fpMatch) {
    return {
      round: Number(fpMatch[1]),
      step: 'agent_turns',
      agent_id: fpMatch[2],
      agent_name: fpMatch[3],
    };
  }

  return null;
}

function callsMatch(a: RunFixtureRecordedCall, b: ParsedOutgoingCall): boolean {
  return a.round === b.round && a.step === b.step && a.agent_id === b.agent_id;
}

function makeModelRecord(
  id: string,
  slot: { slot: string; display_name: string; context_window: number }
): ModelRecord {
  return {
    id,
    display_name: slot.display_name,
    provider_type: 'openai_compatible',
    base_url: 'http://127.0.0.1:0/v1',
    model_id: slot.slot,
    key_last4: '0000',
    has_key: true,
    context_window: slot.context_window,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 1,
    updated_at: 1,
  };
}

/**
 * Replays a RunFixture through the REAL headless collaboration runner
 * (`startCollaborationRun` with `test_mode: false`, `callAgentModel`,
 * `parseAndValidateAgentTurn`, `parseAndValidateOrchestratorUpdate`, ledger passes,
 * and `evaluateExit`) using fake-indexeddb and `globalThis.fetch` interception.
 * Zero network calls, zero `test_mode` stand-ins.
 */
export async function replayFixture(
  fixtureInput: RunFixture | unknown,
  options: ReplayOptions = {}
): Promise<ReplayResult> {
  ensureNodeGlobals();

  const validation = validateRunFixture(fixtureInput);
  if (!validation.ok) {
    throw new Error(`Invalid run fixture:\n- ${validation.errors.join('\n- ')}`);
  }
  const fixture = validation.fixture;

  const { db, SETTING_KEYS, collabRunSettingKey } = await import('../../db');
  const { listDiscussionMessages, listLedgerItems, listRounds, startCollaborationRun } =
    await import('../runner');
  const { resetAllRunSnapshotsForTests } = await import('../runStore');
  const { setResearchRequestExecutorForTests } = await import('../research');
  const { loadKeyStore, setModelKey } = await import('../../vault');

  replaySeq += 1;
  const slug = fixture.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const projectId = options.projectId ?? `replay-${slug || 'run'}-${replaySeq}`;

  resetAllRunSnapshotsForTests();

  // Clean any prior data for this projectId so repeated replays are isolated.
  await db.transaction(
    'rw',
    [
      db.projects,
      db.requirements,
      db.agents,
      db.rounds,
      db.ledger_items,
      db.messages,
      db.model_swaps,
      db.final_outputs,
      db.settings,
    ],
    async () => {
      await db.projects.delete(projectId);
      await db.requirements.where('project_id').equals(projectId).delete();
      await db.agents.where('project_id').equals(projectId).delete();
      await db.rounds.where('project_id').equals(projectId).delete();
      await db.ledger_items.where('project_id').equals(projectId).delete();
      await db.messages.where('project_id').equals(projectId).delete();
      await db.model_swaps.where('project_id').equals(projectId).delete();
      await db.final_outputs.where('project_id').equals(projectId).delete();
      await db.settings.delete(collabRunSettingKey(projectId));
    }
  );

  const now = Date.now();
  const project: ProjectRecord = {
    id: projectId,
    name: fixture.name,
    created_at: now,
    updated_at: now,
  };
  const requirements: RequirementRecord = {
    id: `req-${projectId}-v${fixture.requirements.version}`,
    project_id: projectId,
    version: fixture.requirements.version,
    status: 'approved',
    content: JSON.parse(JSON.stringify(fixture.requirements.content)),
    created_at: now,
    updated_at: now,
    approved_at: now,
  };

  await loadKeyStore();
  const modelIdBySlot = new Map<string, string>();
  const seededModels: ModelRecord[] = [];
  for (const slot of fixture.model_slots) {
    const modelId = `${projectId}:${slot.slot}`;
    modelIdBySlot.set(slot.slot, modelId);
    const rec = makeModelRecord(modelId, slot);
    seededModels.push(rec);
    await db.models.put(rec);
    await setModelKey(modelId, 'replay-dummy-key');
  }

  const seededAgents: AgentRecord[] = fixture.agents.map((a) => ({
    id: a.id,
    project_id: projectId,
    kind: a.kind,
    name: a.name,
    primary_tag: a.primary_tag,
    secondary_tags: [...a.secondary_tags],
    model_id: modelIdBySlot.get(a.model_slot) ?? seededModels[0].id,
    fallback_model_ids: a.fallback_model_slots
      .map((s) => modelIdBySlot.get(s))
      .filter((id): id is string => Boolean(id)),
    ...(a.fallback_mode ? { fallback_mode: a.fallback_mode } : {}),
    position: a.position,
    created_at: now,
    updated_at: now,
  }));

  const orchAgent = seededAgents.find((a) => a.kind === 'orchestrator');
  if (!orchAgent) {
    throw new Error('Fixture must include exactly one orchestrator agent.');
  }

  await db.projects.put(project);
  await db.requirements.put(requirements);
  await db.agents.bulkPut(seededAgents);
  await db.settings.put({
    key: SETTING_KEYS.COLLAB_TEST_MODE,
    value: 'false',
    updated_at: now,
  });

  // Track which fixture calls have been consumed.
  const consumed = new Array<boolean>(fixture.calls.length).fill(false);
  const mismatches: ReplayMismatch[] = [];
  let exhausted = false;
  let exhaustedAt: ReplayExhaustedAt | undefined;
  let callCount = 0;
  let lastParsedCall: ParsedOutgoingCall | null = null;

  const getNextUnconsumedIndex = (): number => {
    for (let i = 0; i < consumed.length; i += 1) {
      if (!consumed[i]) return i;
    }
    return -1;
  };

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
    if (urlStr.includes('/api/research')) {
      return new Response(JSON.stringify({ ok: false, error: 'not recorded' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    callCount += 1;

    let system = '';
    let user = '';
    try {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role: string; content: string }>;
      };
      system = body.messages?.[0]?.content ?? '';
      user = body.messages?.[1]?.content ?? '';
    } catch {
      system = '';
      user = '';
    }

    let parsed = parseOutgoingCall(system, user, {
      id: orchAgent.id,
      name: orchAgent.name,
    });
    if (!parsed && lastParsedCall && user.includes('JSON Schema Validation Errors')) {
      parsed = lastParsedCall;
    }

    if (!parsed) {
      const nextIdx = getNextUnconsumedIndex();
      const expected = nextIdx >= 0 ? fixture.calls[nextIdx] : null;
      mismatches.push({
        callIndex: callCount - 1,
        expected: expected
          ? { round: expected.round, step: expected.step, agent_id: expected.agent_id }
          : null,
        actual: { round: 0, step: 'agent_turns', agent_id: 'unknown' },
        message: 'Could not identify (round, step, agent_id) from outgoing prompt.',
      });
      if (!exhausted) {
        exhausted = true;
        exhaustedAt = {
          round: 0,
          step: 'agent_turns',
          agent_id: 'unknown',
          agent_name: 'Unknown',
        };
      }
      return makeExhaustedResponse('__REPLAY_EXHAUSTED__: unrecognized outgoing prompt');
    }

    lastParsedCall = parsed;
    const nextIdx = getNextUnconsumedIndex();
    const expectedCall = nextIdx >= 0 ? fixture.calls[nextIdx] : null;

    if (expectedCall && callsMatch(expectedCall, parsed)) {
      consumed[nextIdx] = true;
      return makeOpenAiJsonResponse(
        expectedCall.raw_response,
        expectedCall.tokens_in ?? 100,
        expectedCall.tokens_out ?? 50
      );
    }

    // Look for an out-of-order unconsumed call matching (round, step, agent_id).
    const matchIdx = fixture.calls.findIndex(
      (c, idx) => !consumed[idx] && callsMatch(c, parsed)
    );

    if (matchIdx >= 0) {
      const matched = fixture.calls[matchIdx];
      consumed[matchIdx] = true;
      mismatches.push({
        callIndex: callCount - 1,
        expected: expectedCall
          ? {
              round: expectedCall.round,
              step: expectedCall.step,
              agent_id: expectedCall.agent_id,
            }
          : null,
        actual: { round: parsed.round, step: parsed.step, agent_id: parsed.agent_id },
        message: `Out-of-order call: expected R${expectedCall?.round ?? '?'} ${expectedCall?.step ?? '?'} ${expectedCall?.agent_id ?? 'none'}, got R${parsed.round} ${parsed.step} ${parsed.agent_id}.`,
      });
      return makeOpenAiJsonResponse(
        matched.raw_response,
        matched.tokens_in ?? 100,
        matched.tokens_out ?? 50
      );
    }

    // No unconsumed call matches at all.
    if (expectedCall) {
      mismatches.push({
        callIndex: callCount - 1,
        expected: {
          round: expectedCall.round,
          step: expectedCall.step,
          agent_id: expectedCall.agent_id,
        },
        actual: { round: parsed.round, step: parsed.step, agent_id: parsed.agent_id },
        message: `Unexpected call: expected R${expectedCall.round} ${expectedCall.step} ${expectedCall.agent_id}, got R${parsed.round} ${parsed.step} ${parsed.agent_id} with no matching recording.`,
      });
    }

    if (!exhausted) {
      exhausted = true;
      exhaustedAt = {
        round: parsed.round,
        step: parsed.step,
        agent_id: parsed.agent_id,
        agent_name: parsed.agent_name,
      };
    }

    return makeExhaustedResponse(
      `Replay fixture exhausted at round ${parsed.round} (${parsed.step}, ${parsed.agent_name}).`
    );
  }) as typeof globalThis.fetch;

  const recordedHops = fixture.research?.hops ?? [];
  setResearchRequestExecutorForTests(async (request, execOpts) => {
    const matched = matchRecordedResearchHop(recordedHops, {
      round: typeof execOpts.roundNumber === 'number' ? execOpts.roundNumber : 1,
      step: execOpts.step ?? 'agent_turns',
      agent_id: execOpts.agentId ?? 'unknown',
      request,
    });
    if (!matched) {
      return { ok: false, provider: 'replay', sources: [], error: 'not recorded' };
    }
    return {
      ok: matched.result.ok,
      provider: matched.result.provider || 'replay',
      sources: matched.result.sources.map((s) => ({ ...s })),
      ...(matched.result.error ? { error: matched.result.error } : {}),
    };
  });

  let runState: CollabRunRecord;
  try {
    runState = await startCollaborationRun(projectId, {
      depth: fixture.config.depth,
      minRounds: options.minRoundsOverride ?? fixture.config.min_rounds,
      maxRounds: options.maxRoundsOverride ?? fixture.config.max_rounds,
      tokenBudget: fixture.config.token_budget,
      focusedPassesEnabled: fixture.config.focused_passes_enabled ?? false,
      minRoundsMode: fixture.config.min_rounds_mode,
      coverageGateEnabled: fixture.config.coverage_gate_enabled ?? false,
      ...(fixture.research?.config
        ? {
            researchEnabled: fixture.research.config.enabled,
            researchMaxPerRun: fixture.research.config.max_per_run,
            researchMaxPerRound: fixture.research.config.max_per_round,
            researchRoleMode: fixture.research.config.role_mode,
          }
        : {}),
      ...(options.requiredLensesOverride ? { requiredLenses: options.requiredLensesOverride } : {}),
    });
  } finally {
    setResearchRequestExecutorForTests(null);
    globalThis.fetch = origFetch;
  }

  const [rounds, ledger, messages] = await Promise.all([
    listRounds(projectId),
    listLedgerItems(projectId),
    listDiscussionMessages(projectId),
  ]);

  return {
    runState,
    rounds,
    ledger,
    messages,
    agents: seededAgents,
    models: seededModels,
    requirements,
    endReason: runState.end_reason ?? null,
    exhausted,
    ...(exhaustedAt ? { at: exhaustedAt } : {}),
    mismatches,
    callCount,
  };
}
