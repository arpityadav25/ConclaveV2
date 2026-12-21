import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import Dexie from 'dexie';
import { AgentCouncilDB, collabRunSettingKey, db } from '@/db';
import type {
  AgentRecord,
  CollabRunRecord,
  ModelRecord,
  ProjectRecord,
  RequirementRecord,
  RoundRecord,
} from '@/db/types';
import { isModelUsable, updateModelSettings } from '@/providers';

const SEED_STUB_URL =
  'data:text/javascript,' +
  encodeURIComponent(
    'export const DEFAULT_ORCHESTRATOR_PROMPT = "Test orchestrator prompt";\n' +
      'export const DEFAULT_AGENT_RULES = "Test agent rules";\n' +
      'export const SEED_TAGS = [];\n' +
      'export const SEED_PRESETS = [];\n'
  );

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@seed/index' || specifier.endsWith('/client/seed/index.ts')) {
      return { url: SEED_STUB_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith('/client/seed/index.ts') || url.endsWith('.md?raw')) {
      return {
        format: 'module',
        source: url.endsWith('.md?raw')
          ? 'export default "Test prompt";'
          : 'export const DEFAULT_ORCHESTRATOR_PROMPT = "Test orchestrator prompt";\n' +
            'export const DEFAULT_AGENT_RULES = "Test agent rules";\n' +
            'export const SEED_TAGS = [];\n' +
            'export const SEED_PRESETS = [];\n',
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const {
  callAgentModel,
  formatSkipReasonsMessage,
  hasUsableFallbackModel,
  isAgentModelReady,
  previewNextTurn,
  recoverInterruptedRunIfNeeded,
  resolveOutputMaxTokens,
  selectFailoverCandidate,
} = await import('@/engine');

async function resetDb() {
  await db.delete();
  await db.open();
}

function makeModel(overrides: Partial<ModelRecord> = {}): ModelRecord {
  return {
    id: overrides.id ?? 'm-1',
    display_name: overrides.display_name ?? 'Model One',
    provider_type: overrides.provider_type ?? 'openai_compatible',
    base_url: overrides.base_url ?? 'https://api.example.com/v1',
    model_id: overrides.model_id ?? 'model-1',
    key_last4: overrides.key_last4 ?? '1234',
    has_key: overrides.has_key ?? true,
    context_window: overrides.context_window ?? 32_000,
    max_output_tokens: overrides.max_output_tokens ?? null,
    is_free: overrides.is_free ?? false,
    disabled: overrides.disabled ?? false,
    status: overrides.status ?? 'active',
    cooldown_until: overrides.cooldown_until ?? null,
    last_error: overrides.last_error ?? null,
    total_tokens_in: overrides.total_tokens_in ?? 0,
    total_tokens_out: overrides.total_tokens_out ?? 0,
    created_at: overrides.created_at ?? 1,
    updated_at: overrides.updated_at ?? 1,
  };
}

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: overrides.id ?? 'agent-1',
    project_id: overrides.project_id ?? 'proj-1',
    kind: overrides.kind ?? 'agent',
    name: overrides.name ?? 'Architect',
    primary_tag: overrides.primary_tag ?? 'tag-arch',
    secondary_tags: overrides.secondary_tags ?? [],
    model_id: overrides.model_id ?? 'm-1',
    fallback_model_ids: overrides.fallback_model_ids ?? [],
    fallback_mode: overrides.fallback_mode ?? 'manual',
    position: overrides.position ?? 1,
    created_at: overrides.created_at ?? 1,
    updated_at: overrides.updated_at ?? 1,
  };
}

function makeProject(id = 'proj-1'): ProjectRecord {
  return { id, name: 'Pass C Project', created_at: 1, updated_at: 1 };
}

function makeApprovedReq(projectId = 'proj-1'): RequirementRecord {
  return {
    id: 'req-1',
    project_id: projectId,
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: 'Pass C Project',
        objective: 'Ship reliable reviews',
        problem: 'Unreliable failover and missing a11y',
        intended_outcome: 'Clear, accessible review workflow',
      },
      functional_requirements: ['Support automatic model failover'],
      non_functional_requirements: [{ category: 'Accessibility', items: ['Keyboard navigation'] }],
      constraints: ['Client-side storage'],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
    created_at: 1,
    updated_at: 2,
    approved_at: 2,
  };
}

function makeRunState(projectId = 'proj-1', overrides: Partial<CollabRunRecord> = {}): CollabRunRecord {
  return {
    project_id: projectId,
    status: 'idle',
    max_rounds: 5,
    current_round: 1,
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
    approved_requirements_id: 'req-1',
    approved_requirements_version: 1,
    paused_error: null,
    pause_requested: false,
    interrupted: false,
    started_at: 1,
    ended_at: null,
    updated_at: 1,
    ...overrides,
  };
}

test('Dexie v6 -> v7 migration preserves existing models and defaults is_free, disabled, max_output_tokens', async () => {
  await db.delete();
  const legacyDb = new Dexie('AgentCouncilDB');
  legacyDb.version(6).stores({
    projects: 'id, name, updated_at',
    models: 'id, provider_type, status, display_name',
    agents: 'id, project_id, kind, model_id, position',
    tags: 'id, category, name',
    settings: 'key',
    vault_entries: 'id',
    messages: 'id, project_id, channel, created_at, [project_id+channel], [project_id+channel+created_at]',
    requirements: 'id, project_id, version, status, [project_id+version]',
    project_files: 'id, project_id, scope, created_at',
    project_summaries: 'project_id',
    ledger_items: 'id, project_id, type, status, round, [project_id+type], [project_id+status], [project_id+round]',
    rounds: 'id, project_id, number, [project_id+number]',
    model_swaps: 'id, project_id, at, [project_id+agent_id], [project_id+at]',
    final_outputs: 'id, project_id, [project_id+version]',
    team_presets: 'id, name',
  });
  await legacyDb.open();
  await legacyDb.table('models').put({
    id: 'legacy-1',
    display_name: 'Legacy Model',
    provider_type: 'openai_compatible',
    base_url: 'https://api.example.com/v1',
    model_id: 'gpt-legacy',
    key_last4: '9999',
    has_key: true,
    context_window: 64_000,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 1234,
    total_tokens_out: 567,
    created_at: 10,
    updated_at: 20,
  });
  legacyDb.close();

  const upgradedDb = new AgentCouncilDB();
  await upgradedDb.open();
  const migrated = await upgradedDb.models.get('legacy-1');
  assert.ok(migrated);
  assert.equal(migrated.display_name, 'Legacy Model');
  assert.equal(migrated.context_window, 64_000);
  assert.equal(migrated.total_tokens_in, 1234);
  assert.equal(migrated.total_tokens_out, 567);
  assert.equal(migrated.is_free, false);
  assert.equal(migrated.disabled, false);
  assert.equal(migrated.max_output_tokens, null);
  upgradedDb.close();
  await db.open();
});

test('Model flags: updateModelSettings persists flags, disabled blocks usage everywhere, and free-first ordering works', async () => {
  await resetDb();
  const saved = makeModel({ id: 'm-upd', display_name: 'Editable' });
  await db.models.put(saved);
  const updated = await updateModelSettings('m-upd', {
    is_free: true,
    disabled: true,
    max_output_tokens: 2048,
  });
  assert.equal(updated.is_free, true);
  assert.equal(updated.disabled, true);
  assert.equal(updated.max_output_tokens, 2048);
  assert.equal(resolveOutputMaxTokens(4096, updated), 2048);
  assert.equal(resolveOutputMaxTokens(4096, makeModel({ max_output_tokens: null })), 4096);

  const now = 10_000;
  const primary = makeModel({ id: 'p', display_name: 'Primary', status: 'error' });
  const paidActive = makeModel({ id: 'paid-active', display_name: 'Alpha Paid Active', is_free: false, status: 'active' });
  const freeDisabled = makeModel({ id: 'free-dis', display_name: 'AA Free Disabled', is_free: true, disabled: true, status: 'active' });
  const freeExpired = makeModel({
    id: 'free-exp',
    display_name: 'Free Expired',
    is_free: true,
    status: 'exhausted',
    cooldown_until: now - 1000,
  });
  const freeActive = makeModel({ id: 'free-active', display_name: 'Free Active', is_free: true, status: 'active' });
  const paidExpired = makeModel({
    id: 'paid-exp',
    display_name: 'Paid Expired',
    is_free: false,
    status: 'exhausted',
    cooldown_until: now - 1000,
  });
  const all = [primary, paidActive, freeDisabled, freeExpired, freeActive, paidExpired];
  const agent = makeAgent({ model_id: 'p', fallback_mode: 'all_models' });

  // Disabled model is unusable everywhere
  assert.equal(isModelUsable(freeDisabled, now), false);
  assert.equal(isAgentModelReady(makeAgent({ model_id: 'free-dis' }), [freeDisabled], now).ready, false);
  assert.match(isAgentModelReady(makeAgent({ model_id: 'free-dis' }), [freeDisabled], now).reason, /disabled/i);
  assert.equal(hasUsableFallbackModel(makeAgent({ model_id: 'p', fallback_mode: 'all_models' }), [primary, freeDisabled], now), false);

  // Order: freeActive -> freeExpired -> paidActive -> paidExpired (skipping freeDisabled)
  const first = selectFailoverCandidate(agent, all, now, ['p'], 100);
  assert.equal(first.candidate?.id, 'free-active');
  assert.ok(first.skipped.some((s) => s.model_id === 'free-dis' && s.reason === 'disabled'));

  const second = selectFailoverCandidate(agent, all, now, ['p', 'free-active'], 100);
  assert.equal(second.candidate?.id, 'free-exp');

  const third = selectFailoverCandidate(agent, all, now, ['p', 'free-active', 'free-exp'], 100);
  assert.equal(third.candidate?.id, 'paid-active');

  const fourth = selectFailoverCandidate(agent, all, now, ['p', 'free-active', 'free-exp', 'paid-active'], 100);
  assert.equal(fourth.candidate?.id, 'paid-exp');

  const none = selectFailoverCandidate(agent, all, now, ['p', 'free-active', 'free-exp', 'paid-active', 'paid-exp'], 100);
  assert.equal(none.candidate, null);
  const msg = formatSkipReasonsMessage('Architect', 'All failed', none.skipped, now + 60_000, true);
  assert.match(msg, /^All models unavailable/);
  assert.match(msg, /Earliest cooldown ends at/);

  // callAgentModel skips disabled primary pre-flight and records swap to freeActive
  let swappedTo: string | null = null;
  const callRes = await callAgentModel({
    agent: makeAgent({ model_id: 'free-dis', fallback_mode: 'all_models' }),
    initialModel: freeDisabled,
    round: 1,
    step: 'agent_turn',
    getMinimumContextTokens: () => 50,
    buildRequest: () => ({ ok: true, messages: [{ role: 'user', content: 'hi' }] }),
    deps: {
      loadModels: async () => all,
      now: () => now,
      sleep: async () => true,
      invokeModel: async (id) => ({
        text: 'ok',
        modelId: id,
        modelDisplayName: id,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        latencyMs: 1,
        error: null,
      }),
      commitSwap: async (_agentId, newModelId, reason) => {
        swappedTo = newModelId;
        return {
          agent: makeAgent({ model_id: newModelId, fallback_mode: 'all_models' }),
          swap: {
            id: 'sw-dis',
            project_id: 'proj-1',
            agent_id: 'agent-1',
            agent_name: 'Architect',
            from_model_id: 'free-dis',
            from_model_name: freeDisabled.display_name,
            to_model_id: newModelId ?? '',
            to_model_name: freeActive.display_name,
            reason,
            detail: 'disabled',
            round: 1,
            step: 'agent_turn',
            at: now,
          },
        };
      },
    },
  });
  assert.equal(callRes.kind, 'ok');
  assert.equal(swappedTo, 'free-active');
});

test('previewNextTurn handles ended runs, orchestrator_update step, and agent_turn step (L-02)', async () => {
  await resetDb();
  const project = makeProject();
  const m1 = makeModel({ id: 'm-1', display_name: 'Primary' });
  const orch = makeAgent({ id: 'orch-1', kind: 'orchestrator', name: 'Coordinator', primary_tag: null, model_id: 'm-1' });
  const spec = makeAgent({ id: 'spec-1', kind: 'agent', name: 'Security', primary_tag: 'tag-arch', model_id: 'm-1' });
  await db.projects.put(project);
  await db.models.put(m1);
  await db.agents.bulkPut([orch, spec]);
  await db.requirements.put(makeApprovedReq(project.id));
  await db.tags.put({
    id: 'tag-arch',
    name: 'Architect',
    category: 'Engineering',
    mission: 'Design systems',
    focus_areas: ['Scale'],
    challenges: ['Latency'],
    out_of_scope: [],
    output_format: 'JSON',
    is_seeded: false,
    updated_at: 1,
  });

  // Ended run
  await db.settings.put({
    key: collabRunSettingKey(project.id),
    value: JSON.stringify(makeRunState(project.id, { status: 'ended', end_reason: 'cap_reached' })),
    updated_at: 2,
  });
  const endedPreview = await previewNextTurn(project.id);
  assert.equal(endedPreview.ok, false);
  assert.match(endedPreview.error ?? '', /already ended/i);

  // orchestrator_update step
  await db.settings.put({
    key: collabRunSettingKey(project.id),
    value: JSON.stringify(makeRunState(project.id, { status: 'paused' })),
    updated_at: 3,
  });
  const orchRound: RoundRecord = {
    id: `${project.id}:r1`,
    project_id: project.id,
    number: 1,
    summary: '',
    outcome: null,
    status: 'in_progress',
    step: 'orchestrator_update',
    end_reason: null,
    max_rounds: 5,
    skipped_agents: [],
    next_agent_position: 1,
    agent_outputs: [],
    started_at: 1,
    completed_at: null,
  };
  await db.rounds.put(orchRound);
  const orchPreview = await previewNextTurn(project.id);
  assert.equal(orchPreview.ok, true);
  assert.equal(orchPreview.step, 'orchestrator_update');
  assert.match(orchPreview.agentName ?? '', /Coordinator/);

  // agent_turn step without own open items -> omits Items You Raised
  await db.rounds.update(orchRound.id, { step: 'agent_turns' });
  const agentPreview = await previewNextTurn(project.id);
  assert.equal(agentPreview.ok, true);
  assert.equal(agentPreview.step, 'agent_turn');
  assert.equal(agentPreview.agentName, 'Security');
  assert.equal(agentPreview.userPrompt?.includes('Items You Raised'), false);

  // With own open objection -> previewNextTurn includes Items You Raised and instruction
  await db.ledger_items.put({
    id: 'O-003',
    project_id: project.id,
    type: 'objection',
    text: 'Missing backup verification step',
    author_agent: spec.id,
    author_name: spec.name,
    round: 1,
    severity: 'high',
    status: 'open',
    created_at: 10,
    updated_round: 1,
  });
  const agentPreviewWithOwn = await previewNextTurn(project.id);
  assert.equal(agentPreviewWithOwn.ok, true);
  assert.ok(agentPreviewWithOwn.userPrompt?.includes('Items You Raised'));
  assert.ok(agentPreviewWithOwn.userPrompt?.includes('O-003: Missing backup verification step'));
  assert.ok(
    agentPreviewWithOwn.userPrompt?.includes(
      "Refer to items only by the exact IDs shown; never use another item's ID for your own item."
    )
  );
});

test('recoverInterruptedRunIfNeeded refuses to take over a run held in another tab via Web Locks', async () => {
  await resetDb();
  const project = makeProject('proj-locked');
  await db.projects.put(project);
  await db.settings.put({
    key: collabRunSettingKey(project.id),
    value: JSON.stringify(makeRunState(project.id, { status: 'running' })),
    updated_at: 10,
  });

  const origNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      locks: {
        query: async () => ({
          held: [{ name: `conclave_collab_run_${project.id}` }],
          pending: [],
        }),
        request: async (
          _name: string,
          opts: { ifAvailable?: boolean },
          cb: (lock: unknown) => Promise<unknown>
        ) => {
          assert.equal(opts.ifAvailable, true);
          return cb(null);
        },
      },
    },
  });

  try {
    const res = await recoverInterruptedRunIfNeeded(project.id);
    assert.equal(res.recovered, false);
    assert.equal(res.heldElsewhere, true);
    assert.equal(res.state.status, 'running');
  } finally {
    if (origNavigator) {
      Object.defineProperty(globalThis, 'navigator', origNavigator);
    } else {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
  }
});

test('Pass C source contracts: ARIA tab semantics, ConfirmDialog focus handling, Max rounds draft, unsaved-edit prompt, and Pass B truncation/repair wiring', () => {
  const collabSrc = fs.readFileSync(path.resolve('client/src/pages/CollaborationPage.tsx'), 'utf8');
  const finalOutSrc = fs.readFileSync(path.resolve('client/src/pages/collaboration/FinalOutputTab.tsx'), 'utf8');
  const ledgerSrc = fs.readFileSync(path.resolve('client/src/pages/collaboration/LedgerTab.tsx'), 'utf8');
  const discSrc = fs.readFileSync(path.resolve('client/src/pages/collaboration/AgentDiscussionTab.tsx'), 'utf8');
  const confirmSrc = fs.readFileSync(path.resolve('client/src/components/ConfirmDialog.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.resolve('client/src/App.tsx'), 'utf8');
  const runnerSrc = fs.readFileSync(path.resolve('client/src/engine/runner.ts'), 'utf8');

  // M-12: Main & Final Output ARIA tab semantics + arrow keys
  for (const src of [collabSrc, finalOutSrc]) {
    assert.match(src, /role="tablist"/);
    assert.match(src, /role="tab"/);
    assert.match(src, /aria-selected=\{active\}/);
    assert.match(src, /role="tabpanel"/);
    assert.match(src, /e\.key === 'ArrowRight'/);
    assert.match(src, /e\.key === 'ArrowLeft'/);
  }

  // M-12: Ledger removes invalid aria-selected on tr, uses aria-pressed button + arrow nav
  assert.doesNotMatch(ledgerSrc, /aria-selected=/);
  assert.match(ledgerSrc, /aria-pressed=\{active\}/);
  assert.match(ledgerSrc, /e\.key === 'ArrowDown'/);
  assert.match(ledgerSrc, /scrollIntoView/);

  // M-12: ConfirmDialog delegates to Modal with autofocus on Cancel
  assert.match(confirmSrc, /<Modal/);
  assert.match(confirmSrc, /data-modal-autofocus/);

  // L-01: Invalid output badge renamed
  assert.doesNotMatch(discSrc, /Needs retry/);
  assert.match(discSrc, /Invalid output \(skipped\)/);
  assert.match(discSrc, /aria-expanded=\{isGroupOpen\}/);

  // L-02: Max rounds draft string clamped on blur/submit
  assert.match(collabSrc, /maxRoundsDraft/);
  assert.match(collabSrc, /onBlur=\{\(\) => commitMaxRoundsDraft\(\)\}/);

  // L-04: Paused swap dropdown warns and removes blank No model chosen option
  assert.doesNotMatch(collabSrc, /No model chosen/);
  assert.match(collabSrc, /Resume needs an assigned model\./);

  // L-05: Unsaved-edit prompt guards both version and section changes
  assert.match(finalOutSrc, /Discard unsaved edits\?/);
  assert.match(finalOutSrc, /requestVersionChange/);
  assert.match(finalOutSrc, /requestPartChange/);

  // L-06: App clears runtime pause/stop sets on project delete
  assert.match(appSrc, /cleanupProjectRunRuntime\(projectId\)/);

  // JSON truncation retry helper, Gemini headroom budgets & repair metadata recording in runner.ts
  assert.match(runnerSrc, /executeWithTruncationRetries/);
  assert.match(runnerSrc, /GEMINI_AGENT_TURN_MAX_TOKENS/);
  assert.match(runnerSrc, /GEMINI_ORCH_UPDATE_MAX_TOKENS/);
  assert.match(runnerSrc, /buildTruncationPauseMessage/);
  assert.match(runnerSrc, /repair_info/);
  assert.match(runnerSrc, /token_breakdown/);
});
