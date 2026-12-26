import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { db } from '@/db';
import type {
  AgentRecord,
  CollabRunRecord,
  FinalOutputRecord,
  LedgerItemRecord,
  ModelRecord,
  ModelSwapRecord,
  RequirementRecord,
  RoundRecord,
  RunEndReason,
  SettingRecord,
  TagRecord,
} from '@/db/types';
import { buildModelSwapRecord } from '@/agents';
import {
  generateTestTeamSuggestionResponse,
  validateTeamSuggestionJson,
} from '@/agents/suggestionsLogic';
import {
  inspectBackupSections,
  mergeSettingsForImportPure,
  pruneOrphanedProjectRecords,
  validateBackupJson,
} from '@/db/backup';
import { shouldAllowWakeupRetry } from '@/providers/errors';
import {
  applyPresetToSlotsPure,
  formatPresetExportJson,
  parsePresetImportJson,
  validatePresetObject,
} from '@/presets/schema';
import { callAgentModel } from './callAgentModel';
import { selectFailoverCandidate } from './failover';
import {
  buildExportFilename,
  buildFinalOutputPartContext,
  buildFinalOutputSource,
  buildStructuredExportJson,
  buildUnresolvedLedgerList,
  findMissingUnresolvedIds,
  formatConsolidatedPromptMarkdown,
  formatFullResultMarkdown,
  generateTestFinalOutputPart,
  hasApplicationCodeFence,
  hasPlaceholderText,
  sanitizeFilenamePart,
} from './finalOutputLogic';
import { generateSingleFinalOutputPart } from './finalOutputPipeline';

function makeModel(overrides: Partial<ModelRecord> = {}): ModelRecord {
  return {
    id: overrides.id ?? 'model-1',
    display_name: overrides.display_name ?? 'Primary Model',
    provider_type: 'openai_compatible',
    base_url: 'https://api.openai.com/v1',
    model_id: 'gpt-4o-mini',
    key_last4: '1234',
    has_key: true,
    context_window: overrides.context_window ?? 16_000,
    status: overrides.status ?? 'active',
    cooldown_until: overrides.cooldown_until ?? null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 1000,
    updated_at: 1000,
  };
}

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: overrides.id ?? 'agent-1',
    project_id: overrides.project_id ?? 'proj-1',
    kind: overrides.kind ?? 'agent',
    name: overrides.name ?? 'Agent 1',
    primary_tag: overrides.primary_tag ?? 'system-architect',
    secondary_tags: overrides.secondary_tags ?? [],
    model_id: overrides.model_id ?? 'model-1',
    fallback_model_ids: overrides.fallback_model_ids ?? [],
    position: overrides.position ?? 1,
    created_at: 1000,
    updated_at: 1000,
  };
}

function makeReq(): RequirementRecord {
  return {
    id: 'req-1',
    project_id: 'proj-1',
    version: 1,
    status: 'approved',
    created_at: 1000,
    updated_at: 1000,
    approved_at: 2000,
    content: {
      project_overview: {
        project_name: 'Order Planner',
        objective: 'Plan a local-first order review workspace.',
        problem: 'Manual reviews drop objections.',
        intended_outcome: 'One consolidated build prompt.',
      },
      functional_requirements: ['Track ledger items', 'Generate consolidated prompt'],
      non_functional_requirements: [{ category: 'Safety', items: ['Render text safely'] }],
      constraints: ['No server storage'],
      assumptions: ['Single user browser'],
      open_questions: [],
      important_decisions: ['Use local IndexedDB'],
    },
  };
}

function makeLedger(): LedgerItemRecord[] {
  return [
    {
      id: 'D-001',
      project_id: 'proj-1',
      type: 'decision',
      text: 'Use deterministic ledger IDs generated in code.',
      author_agent: 'orchestrator',
      author_name: 'Orchestrator',
      round: 1,
      severity: null,
      status: 'active',
      created_at: 1000,
      updated_round: 1,
    },
    {
      id: 'O-001',
      project_id: 'proj-1',
      type: 'objection',
      text: 'Backup size may exceed browser export comfort without limits.',
      author_agent: 'agent-2',
      author_name: 'Critic',
      round: 1,
      severity: 'high',
      status: 'open',
      unresolved: true,
      evidence: 'Large attachments multiply JSON size.',
      fix: 'Enforce 5 MB per-file and 25 MB total limits.',
      target_id: 'D-001',
      raise_count: 2,
      created_at: 1000,
      updated_round: 2,
    },
    {
      id: 'I-001',
      project_id: 'proj-1',
      type: 'open_issue',
      text: 'Confirm export filename length limit on older OSes.',
      author_agent: 'agent-1',
      author_name: 'Architect',
      round: 2,
      severity: 'medium',
      status: 'open',
      unresolved: true,
      created_at: 1500,
      updated_round: 2,
    },
    {
      id: 'P-001',
      project_id: 'proj-1',
      type: 'proposal',
      text: 'Add optional archive compression in a later stage.',
      author_agent: 'agent-1',
      author_name: 'Architect',
      round: 2,
      severity: null,
      status: 'open',
      unresolved: true,
      created_at: 1600,
      updated_round: 2,
    },
  ];
}

function makeRunState(endReason: RunEndReason = 'early_exit'): CollabRunRecord {
  return {
    project_id: 'proj-1',
    status: 'ended',
    max_rounds: 5,
    current_round: 2,
    current_agent_id: null,
    current_agent_name: null,
    end_reason: endReason,
    end_explanation: `Run ended due to ${endReason}.`,
    deadlocked_objection_ids: endReason === 'deadlock' ? ['O-001'] : [],
    skipped_agents: [],
    tokens_in: 400,
    tokens_out: 300,
    test_mode: true,
    test_scenario: 'early_exit',
    approved_requirements_id: 'req-1',
    approved_requirements_version: 1,
    paused_error: null,
    pause_requested: false,
    started_at: 1000,
    ended_at: 5000,
    updated_at: 5000,
  };
}

function makeRounds(): RoundRecord[] {
  return [
    {
      id: 'proj-1:r1',
      project_id: 'proj-1',
      number: 1,
      summary: 'Team agreed on deterministic ledger IDs (D-001) and flagged backup size (O-001).',
      outcome: null,
      status: 'complete',
      step: 'complete',
      end_reason: null,
      max_rounds: 5,
      skipped_agents: [],
      next_agent_position: 2,
      agent_outputs: [],
      started_at: 1000,
      completed_at: 2500,
    },
    {
      id: 'proj-1:r2',
      project_id: 'proj-1',
      number: 2,
      summary: 'Open issue I-001 and proposal P-001 added before run ended.',
      outcome: 'early_exit',
      status: 'complete',
      step: 'complete',
      end_reason: 'early_exit',
      max_rounds: 5,
      skipped_agents: [],
      next_agent_position: 2,
      agent_outputs: [],
      started_at: 2600,
      completed_at: 5000,
    },
  ];
}

// --- Part 0 carry-over tests ---

test('0.1 retry cap: callAgentModel performs at most 3 calls (initial + 2 retries) per model and wakeup retry allows at most 1 extra', async () => {
  await db.delete();
  await db.open();
  const model = makeModel({ id: 'm-rate' });
  await db.models.put(model);
  const agent = makeAgent({ model_id: 'm-rate', fallback_model_ids: [] });
  let callCount = 0;

  const res = await callAgentModel({
    agent,
    initialModel: model,
    round: 1,
    step: 'agent_turn',
    getMinimumContextTokens: () => 50,
    buildRequest: () => ({ ok: true, messages: [{ role: 'user', content: 'hi' }] }),
    deps: {
      loadModels: async () => [model],
      sleep: async () => true,
      invokeModel: async () => {
        callCount += 1;
        return {
          text: '',
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          modelId: model.id,
          modelDisplayName: model.display_name,
          latencyMs: 1,
          error: { type: 'rate_limit', message: '429 Too Many Requests' },
        };
      },
    },
  });

  assert.equal(res.kind, 'failed');
  assert.equal(callCount, 3, '1 initial + 2 retries = 3 callModel invocations');
  assert.equal((await db.models.get('m-rate'))?.status, 'exhausted');
  // Plus Render wakeup retry is capped at 1 per 10-minute window => max 4 HTTP attempts total
  const now = 1_000_000;
  assert.equal(
    shouldAllowWakeupRetry({ lastForwardSuccessAt: null, lastWakeupRetryAt: null, now }),
    true
  );
  assert.equal(
    shouldAllowWakeupRetry({ lastForwardSuccessAt: now, lastWakeupRetryAt: null, now: now + 60_000 }),
    false
  );
  assert.equal(
    shouldAllowWakeupRetry({ lastForwardSuccessAt: null, lastWakeupRetryAt: now, now: now + 60_000 }),
    false
  );
});

test('0.2 failover scenario: runner.ts triggers quota failover specifically in round 2 (preserving round 1)', () => {
  const runnerSrc = fs.readFileSync(path.resolve('client/src/engine/runner.ts'), 'utf8');
  assert.match(
    runnerSrc,
    /options\.scenario === 'failover'[\s\S]*?options\.roundNumber === 2[\s\S]*?options\.agentIndex === 0[\s\S]*?modelId === options\.initialModelId/
  );
});

test('0.3 fallback skipped with "context window too small" and swap record snapshot survives model deletion', () => {
  const primary = makeModel({ id: 'm1', display_name: 'Primary', context_window: 16_000 });
  const tooSmall = makeModel({ id: 'm2', display_name: 'Tiny', context_window: 1_000 });
  const largeEnough = makeModel({ id: 'm3', display_name: 'Large', context_window: 16_000 });
  const agent = makeAgent({ model_id: 'm1', fallback_model_ids: ['m2', 'm3'] });

  const sel = selectFailoverCandidate(
    agent,
    [primary, tooSmall, largeEnough],
    Date.now(),
    ['m1'],
    2_000
  );
  assert.equal(sel.candidate?.id, 'm3');
  assert.equal(sel.skipped.length, 1);
  assert.equal(sel.skipped[0].model_id, 'm2');
  assert.equal(sel.skipped[0].reason, 'context window too small');

  const swap = buildModelSwapRecord(
    agent,
    primary,
    largeEnough,
    largeEnough.id,
    'quota_exhausted',
    { detail: 'Quota hit', round: 2, step: 'agent_turn', at: 5000 },
    'swap-1'
  );
  assert.equal(swap.from_model_name, 'Primary');
  assert.equal(swap.to_model_name, 'Large');
  assert.equal(swap.agent_name, agent.name);
});

test('0.4 backup mergeSettingsForImportPure preserves collab_run_* when importing v1/v2 without Stage 3 data', () => {
  const existing: SettingRecord[] = [
    { key: 'theme', value: 'dark', updated_at: 1 },
    { key: 'collab_run_proj-1', value: '{"status":"ended"}', updated_at: 2 },
  ];
  const incoming: SettingRecord[] = [
    { key: 'theme', value: 'light', updated_at: 3 },
  ];

  const v1Merged = mergeSettingsForImportPure(existing, incoming, false);
  assert.ok(v1Merged.some((s) => s.key === 'collab_run_proj-1'));
  assert.equal(v1Merged.find((s) => s.key === 'theme')?.value, 'light');

  const v5Merged = mergeSettingsForImportPure(existing, incoming, true);
  assert.ok(!v5Merged.some((s) => s.key === 'collab_run_proj-1'));

  // validateBackupJson accepts v1-v5 and rejects malformed Stage 5 fields
  const basePayload = {
    schema: 'agent-council-backup',
    version: 5,
    exported_at: new Date().toISOString(),
    includes_vault: false,
    data: {
      projects: [],
      agents: [],
      tags: [],
      settings: [],
      final_outputs: [],
      team_presets: [],
    },
  };
  assert.equal(validateBackupJson(JSON.stringify(basePayload)).ok, true);
  assert.equal(
    validateBackupJson(JSON.stringify({ ...basePayload, version: 1 })).ok,
    true
  );
  assert.equal(
    validateBackupJson(
      JSON.stringify({
        ...basePayload,
        data: { ...basePayload.data, final_outputs: 'bad' },
      })
    ).ok,
    false
  );
  assert.equal(
    validateBackupJson(
      JSON.stringify({
        ...basePayload,
        data: { ...basePayload.data, team_presets: {} },
      })
    ).ok,
    false
  );
});

test('F-039: inspectBackupSections reports replaced/kept accurately and orphan pruning preserves surviving projects only', () => {
  const v2Backup = {
    schema: 'agent-council-backup' as const,
    version: 2 as const,
    exported_at: new Date().toISOString(),
    includes_vault: false,
    data: {
      projects: [{ id: 'proj-keep', name: 'Keep', created_at: 1, updated_at: 1 }],
      agents: [],
      tags: [],
      settings: [{ key: 'theme', value: 'dark', updated_at: 2 }],
      messages: [],
      requirements: [],
      project_files: [],
      project_summaries: [],
    },
  };

  const inspection = inspectBackupSections(v2Backup);
  assert.equal(inspection.hasStage2, true);
  assert.equal(inspection.hasStage3, false);
  assert.equal(inspection.hasStage4, false);
  assert.equal(inspection.hasFinalOutputs, false);
  assert.equal(inspection.hasTeamPresets, false);
  assert.equal(inspection.hasTagSuggestions, false);
  assert.equal(inspection.pruneOrphans, true);
  assert.ok(inspection.replaced.includes('chats, requirements, summaries, files'));
  assert.ok(inspection.kept.includes('ledger items, rounds, collab_run_* state'));
  assert.ok(inspection.kept.includes('final outputs'));
  assert.ok(inspection.kept.includes('tag suggestions'));

  const validIds = new Set(['proj-keep']);
  const existingSettings: SettingRecord[] = [
    { key: 'collab_run_proj-keep', value: '{"status":"ended"}', updated_at: 1 },
    { key: 'collab_run_proj-old', value: '{"status":"ended"}', updated_at: 1 },
    { key: 'tag_suggestions_proj-keep', value: '[]', updated_at: 1 },
    { key: 'tag_suggestions_proj-old', value: '[]', updated_at: 1 },
  ];
  const merged = mergeSettingsForImportPure(
    existingSettings,
    v2Backup.data.settings,
    inspection.hasStage3,
    validIds,
    inspection.hasTagSuggestions
  );
  assert.ok(merged.some((s) => s.key === 'collab_run_proj-keep'));
  assert.ok(!merged.some((s) => s.key === 'collab_run_proj-old'));
  assert.ok(merged.some((s) => s.key === 'tag_suggestions_proj-keep'));
  assert.ok(!merged.some((s) => s.key === 'tag_suggestions_proj-old'));

  const pruned = pruneOrphanedProjectRecords(
    [
      { id: 'rec-1', project_id: 'proj-keep' },
      { id: 'rec-2', project_id: 'proj-old' },
      { id: 'rec-3', project_id: 'proj-gone' },
    ],
    validIds
  );
  assert.deepEqual(pruned.kept.map((r) => r.id), ['rec-1']);
  assert.deepEqual(pruned.prunedIds, ['rec-2', 'rec-3']);
});

// --- Stage 5 Final Output tests ---

test('findMissingUnresolvedIds enforces exact ID boundary matching', () => {
  const missing = findMissingUnresolvedIds('Covered O-0010 and I-001 only.', ['O-001', 'I-001', 'P-001']);
  assert.deepEqual(missing, ['O-001', 'P-001']);
});

test('generateSingleFinalOutputPart retries once when unresolved IDs are missing and falls back deterministically if still omitted', async () => {
  const orchestrator = makeAgent({ id: 'orch-1', kind: 'orchestrator', name: 'Orchestrator', primary_tag: null });
  const model = makeModel({ id: 'm-orch', context_window: 32_000 });
  const ledger = makeLedger();
  const rounds = makeRounds();
  const req = makeReq();
  const runState = makeRunState('deadlock');

  // Case 1: retry succeeds
  let attempts1 = 0;
  const retryOk = await generateSingleFinalOutputPart({
    projectName: 'Order Planner',
    orchestrator,
    orchestratorModel: model,
    orchestratorPrompt: 'You are the orchestrator.',
    approvedReq: req,
    ledger,
    rounds,
    runState,
    testMode: false,
    part: 'unresolved_tradeoffs',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [model],
        invokeModel: async () => {
          attempts1 += 1;
          const text =
            attempts1 === 1
              ? 'Only mentioned O-001 here.'
              : 'Now includes O-001, I-001, and P-001 in full.';
          return {
            text,
            usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
            modelId: model.id,
            modelDisplayName: model.display_name,
            latencyMs: 1,
            error: null,
          };
        },
      },
    },
  });
  assert.equal(retryOk.ok, true);
  assert.equal(attempts1, 2);
  if (retryOk.ok) {
    assert.deepEqual(retryOk.fallbackIds, []);
  }

  // Case 2: still missing after retry -> deterministic fallback appended
  let attempts2 = 0;
  const fallbackRes = await generateSingleFinalOutputPart({
    projectName: 'Order Planner',
    orchestrator,
    orchestratorModel: model,
    orchestratorPrompt: 'You are the orchestrator.',
    approvedReq: req,
    ledger,
    rounds,
    runState,
    testMode: false,
    part: 'unresolved_tradeoffs',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [model],
        invokeModel: async () => {
          attempts2 += 1;
          return {
            text: 'Only mentioned O-001.',
            usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
            modelId: model.id,
            modelDisplayName: model.display_name,
            latencyMs: 1,
            error: null,
          };
        },
      },
    },
  });
  assert.equal(fallbackRes.ok, true);
  assert.equal(attempts2, 2);
  if (fallbackRes.ok) {
    assert.deepEqual(fallbackRes.fallbackIds.sort(), ['I-001', 'P-001']);
    assert.match(fallbackRes.text, /I-001/);
    assert.match(fallbackRes.text, /P-001/);
    assert.match(fallbackRes.text, /Missing Unresolved Items \(Added Deterministically\)/);
  }
});

test('generateSingleFinalOutputPart retries once on empty output and fails cleanly if still empty', async () => {
  const orchestrator = makeAgent({ id: 'orch-1', kind: 'orchestrator', name: 'Orchestrator', primary_tag: null });
  const model = makeModel({ id: 'm-orch', context_window: 32_000 });
  let attempts = 0;
  const res = await generateSingleFinalOutputPart({
    projectName: 'Order Planner',
    orchestrator,
    orchestratorModel: model,
    orchestratorPrompt: 'Orch',
    approvedReq: makeReq(),
    ledger: makeLedger(),
    rounds: makeRounds(),
    runState: makeRunState('cap_reached'),
    testMode: false,
    part: 'architecture',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [model],
        invokeModel: async () => {
          attempts += 1;
          return {
            text: '   ',
            usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 },
            modelId: model.id,
            modelDisplayName: model.display_name,
            latencyMs: 1,
            error: null,
          };
        },
      },
    },
  });
  assert.equal(res.ok, false);
  assert.equal(attempts, 2);
});

test('generateTestFinalOutputPart produces clean planning-only output across all 5 end reasons', () => {
  const ledger = makeLedger();
  const req = makeReq();
  const rounds = makeRounds();
  const unresolvedIds = buildUnresolvedLedgerList(ledger).map((u) => u.id);
  const reasons: RunEndReason[] = [
    'early_exit',
    'deadlock',
    'cap_reached',
    'budget_reached',
    'stopped_by_user',
  ];

  for (const reason of reasons) {
    for (const part of ['architecture', 'unresolved_tradeoffs', 'development_prompt'] as const) {
      const text = generateTestFinalOutputPart({
        part,
        endReason: reason,
        projectName: 'Order Planner',
        approvedReq: req,
        ledger,
        rounds,
        maxRounds: 5,
      });
      assert.ok(text.length > 100, `Expected substantial text for ${reason}/${part}`);
      assert.equal(hasApplicationCodeFence(text), false, `No code fences allowed in ${reason}/${part}`);
      assert.equal(hasPlaceholderText(text), false, `No placeholders allowed in ${reason}/${part}`);
      if (part === 'unresolved_tradeoffs') {
        assert.deepEqual(findMissingUnresolvedIds(text, unresolvedIds), []);
      }
      if (part === 'development_prompt') {
        assert.match(text, /## Open decisions/);
        assert.deepEqual(findMissingUnresolvedIds(text, unresolvedIds), []);
      }
    }
  }
});

test('buildFinalOutputPartContext frames untrusted data and preserves active decisions & unresolved items', () => {
  const ctx = buildFinalOutputPartContext({
    part: 'development_prompt',
    orchestrator: makeAgent({ id: 'orch-1', kind: 'orchestrator', primary_tag: null }),
    orchestratorPrompt: 'Be rigorous.',
    projectName: 'Order Planner',
    approvedReq: makeReq(),
    ledger: makeLedger(),
    rounds: makeRounds(),
    runState: makeRunState('early_exit'),
    contextWindow: 16_000,
  });
  assert.equal(ctx.ok, true);
  if (ctx.ok) {
    const userMsg = ctx.messages[1].content;
    assert.match(userMsg, /<untrusted_data id="[0-9a-f]+">/);
    assert.match(userMsg, /D-001/);
    assert.match(userMsg, /O-001/);
    assert.match(userMsg, /I-001/);
    assert.match(userMsg, /P-001/);
  }
});

test('export formatters generate safe filenames, full markdown, prompt markdown, and valid structured JSON', () => {
  assert.equal(sanitizeFilenamePart('My Cool App!! / v2'), 'my-cool-app-v2');
  assert.equal(buildExportFilename('Order Planner', 3, 'prompt_md'), 'order-planner-consolidated-prompt-v3.md');
  assert.equal(buildExportFilename('Order Planner', 3, 'full_md'), 'order-planner-final-output-v3.md');
  assert.equal(buildExportFilename('Order Planner', 3, 'structured_json'), 'order-planner-results-v3.json');

  const ledger = makeLedger();
  const runState = makeRunState('early_exit');
  const rec: FinalOutputRecord = {
    id: 'out-1',
    project_id: 'proj-1',
    version: 2,
    architecture: 'Plan content.',
    unresolved_tradeoffs: 'Trade-offs content with O-001, I-001, P-001.',
    development_prompt: 'Prompt content.',
    created_at: 10_000,
    edited_at: 12_000,
    source: buildFinalOutputSource(runState, ledger, { architecture: 'Test stand-in' }),
    status: 'complete',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'complete',
    },
  };

  const fullMd = formatFullResultMarkdown('Order Planner', rec);
  assert.match(fullMd, /Part 1: Architecture \/ Plan/);
  assert.match(fullMd, /Part 3: Consolidated Prompt/);
  assert.equal(formatConsolidatedPromptMarkdown(rec), 'Prompt content.\n');

  const swaps: ModelSwapRecord[] = [
    {
      id: 'swap-1',
      project_id: 'proj-1',
      agent_id: 'agent-1',
      agent_name: 'Architect',
      from_model_id: 'm1',
      from_model_name: 'Primary',
      to_model_id: 'm2',
      to_model_name: 'Fallback',
      reason: 'quota_exhausted',
      detail: 'Quota exceeded',
      round: 2,
      step: 'agent_turn',
      at: 9_000,
    },
  ];
  const jsonStr = buildStructuredExportJson(
    'Order Planner',
    rec,
    buildUnresolvedLedgerList(ledger),
    makeRounds(),
    swaps,
    '2026-12-19T12:00:00.000Z'
  );
  const parsed = JSON.parse(jsonStr);
  assert.equal(parsed.schema, 'agent-council-results');
  assert.equal(parsed.final_output.version, 2);
  assert.equal(parsed.unresolved_ledger_items.length, 3);
  assert.equal(parsed.round_summaries.length, 2);
  assert.equal(parsed.model_swaps.length, 1);
});

// --- Stage 5 Team Presets tests ---

test('all 10 built-in preset JSON files validate against schema and reference existing starter tag IDs', () => {
  const tagsDir = path.resolve('client/seed/tags');
  const tagIds = new Set(
    fs.readdirSync(tagsDir).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''))
  );
  const presetsDir = path.resolve('client/seed/presets');
  const presetFiles = fs.readdirSync(presetsDir).filter((f) => f.endsWith('.json'));
  assert.equal(presetFiles.length, 10);

  for (const file of presetFiles) {
    const raw = JSON.parse(fs.readFileSync(path.join(presetsDir, file), 'utf8'));
    const validated = validatePresetObject(raw);
    assert.equal(validated.ok, true, `Preset ${file} should validate`);
    if (validated.ok) {
      for (const a of validated.preset.agents) {
        if (a.primary_tag) {
          assert.ok(tagIds.has(a.primary_tag), `${file}: missing primary tag ${a.primary_tag}`);
        }
        for (const s of a.secondary_tags) {
          assert.ok(tagIds.has(s), `${file}: missing secondary tag ${s}`);
        }
      }
    }
  }
});

test('parsePresetImportJson and applyPresetToSlotsPure enforce limits, warnings, and model preservation', () => {
  const invalid = parsePresetImportJson('bad.json', '{not-json');
  assert.equal(invalid.presets.length, 0);
  assert.ok(invalid.errors.length > 0);

  const validExport = formatPresetExportJson({
    id: 'custom-team',
    name: 'Custom Team',
    description: 'Test',
    builtin: false,
    agents: [
      { name: 'Lead', primary_tag: 'system-architect', secondary_tags: ['critic', 'missing-tag'] },
    ],
    created_at: 1,
    updated_at: 1,
  });
  const parsed = parsePresetImportJson('team.json', validExport);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.presets.length, 1);

  const existing: AgentRecord[] = [
    makeAgent({ id: 'orch-1', kind: 'orchestrator', primary_tag: null, model_id: 'm-orch', position: 0 }),
    makeAgent({ id: 'a1', position: 1, name: 'Old 1', model_id: 'm-keep-1', fallback_model_ids: ['m-fb-1'] }),
    makeAgent({ id: 'a2', position: 2, name: 'Old 2', model_id: 'm-keep-2', fallback_model_ids: [] }),
  ];

  const validTagIds = new Set(['system-architect', 'critic', 'editor']);
  const plan = applyPresetToSlotsPure(
    existing,
    [
      { name: 'New Lead', primary_tag: 'system-architect', secondary_tags: ['critic', 'missing-tag'] },
      { name: 'Ghost', primary_tag: 'nonexistent-tag', secondary_tags: [] },
      { name: 'Extra 3', primary_tag: 'editor', secondary_tags: [] },
      { name: 'Extra 4', primary_tag: 'critic', secondary_tags: [] },
      { name: 'Extra 5', primary_tag: 'critic', secondary_tags: [] },
      { name: 'Extra 6', primary_tag: 'critic', secondary_tags: [] },
      { name: 'Should Drop 7', primary_tag: 'critic', secondary_tags: [] },
    ],
    validTagIds,
    9999
  );

  // Max 6 slots applied total (2 updated + 4 created)
  assert.equal(plan.toUpdate.length, 2);
  assert.equal(plan.toCreate.length, 4);
  assert.equal(plan.toRemove.length, 0);
  // Models & fallbacks untouched
  assert.equal(plan.toUpdate[0].model_id, 'm-keep-1');
  assert.deepEqual(plan.toUpdate[0].fallback_model_ids, ['m-fb-1']);
  assert.equal(plan.toUpdate[1].model_id, 'm-keep-2');
  // Missing tag IDs skipped with warnings
  assert.equal(plan.toUpdate[0].secondary_tags.length, 1);
  assert.equal(plan.toUpdate[1].primary_tag, null);
  assert.equal(plan.missingTagWarnings.length, 2);
  assert.ok(plan.overwriteSummary.length >= 6);
});

// --- Stage 5 Orchestrator Team Suggestions tests ---

test('validateTeamSuggestionJson enforces tag existence, count bounds, secondary limit, and duplicate rules', () => {
  const validIds = new Set(['system-architect', 'critic', 'editor', 'researcher']);

  // Valid
  const okRes = validateTeamSuggestionJson(
    JSON.stringify({
      agents: [
        { name: 'Architect', primary_tag: 'system-architect', secondary_tags: ['editor'], why: 'Owns design.' },
        { name: 'Critic', primary_tag: 'critic', secondary_tags: ['researcher'], why: 'Finds risks.' },
      ],
      notes: 'Good balance.',
    }),
    validIds
  );
  assert.equal(okRes.ok, true);

  // Unknown tag
  assert.equal(
    validateTeamSuggestionJson(
      JSON.stringify({
        agents: [
          { name: 'A', primary_tag: 'made-up-tag', secondary_tags: [], why: 'Because.' },
          { name: 'B', primary_tag: 'critic', secondary_tags: [], why: 'Because.' },
        ],
        notes: '',
      }),
      validIds
    ).ok,
    false
  );

  // Too few agents (<2)
  assert.equal(
    validateTeamSuggestionJson(
      JSON.stringify({
        agents: [{ name: 'Solo', primary_tag: 'critic', secondary_tags: [], why: 'Solo.' }],
        notes: '',
      }),
      validIds
    ).ok,
    false
  );

  // Duplicate primary without justification rejected
  assert.equal(
    validateTeamSuggestionJson(
      JSON.stringify({
        agents: [
          { name: 'C1', primary_tag: 'critic', secondary_tags: [], why: 'Checks plan.' },
          { name: 'C2', primary_tag: 'critic', secondary_tags: [], why: 'Checks plan.' },
        ],
        notes: '',
      }),
      validIds
    ).ok,
    false
  );

  // Duplicate primary WITH explicit justification accepted
  assert.equal(
    validateTeamSuggestionJson(
      JSON.stringify({
        agents: [
          { name: 'C1', primary_tag: 'critic', secondary_tags: [], why: 'Focuses on technical risks.' },
          { name: 'C2', primary_tag: 'critic', secondary_tags: [], why: 'Independent second perspective on business risks.' },
        ],
        notes: '',
      }),
      validIds
    ).ok,
    true
  );

  // >2 secondary tags rejected
  assert.equal(
    validateTeamSuggestionJson(
      JSON.stringify({
        agents: [
          { name: 'A1', primary_tag: 'system-architect', secondary_tags: ['critic', 'editor', 'researcher'], why: 'All roles.' },
          { name: 'A2', primary_tag: 'critic', secondary_tags: [], why: 'Reviews.' },
        ],
        notes: '',
      }),
      validIds
    ).ok,
    false
  );

  // Duplicate agent name rejected
  assert.equal(
    validateTeamSuggestionJson(
      JSON.stringify({
        agents: [
          { name: 'Reviewer', primary_tag: 'critic', secondary_tags: [], why: 'Reviews.' },
          { name: 'reviewer', primary_tag: 'editor', secondary_tags: [], why: 'Edits.' },
        ],
        notes: '',
      }),
      validIds
    ).ok,
    false
  );
});

test('generateTestTeamSuggestionResponse passes strict validation using real starter tag IDs', () => {
  const tagsDir = path.resolve('client/seed/tags');
  const tags: TagRecord[] = fs
    .readdirSync(tagsDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({
      ...JSON.parse(fs.readFileSync(path.join(tagsDir, f), 'utf8')),
      is_seeded: true,
      updated_at: 1,
    }));
  const validIds = new Set(tags.map((t) => t.id));

  for (const name of ['Order Planner', 'Video Script Studio', 'Market Research Report']) {
    const req = makeReq();
    req.content.project_overview.project_name = name;
    const raw = generateTestTeamSuggestionResponse(req, tags);
    const validated = validateTeamSuggestionJson(raw, validIds);
    assert.equal(validated.ok, true, `Expected valid test suggestions for "${name}"`);
  }
});

test('code-level checks: deleteProject cascades final_outputs & tag_suggestions and requirements lock checks collab run inside transaction', () => {
  const agentsSrc = fs.readFileSync(path.resolve('client/src/agents/index.ts'), 'utf8');
  assert.match(agentsSrc, /db\.final_outputs\.where\('project_id'\)\.equals\(projectId\)\.delete\(\)/);
  assert.match(agentsSrc, /db\.settings\.delete\(tagSuggestionsSettingKey\(projectId\)\)/);

  const reqSrc = fs.readFileSync(path.resolve('client/src/orchestrator/requirements.ts'), 'utf8');
  assert.equal(
    (reqSrc.match(/await assertRequirementsNotLocked\(/g) ?? []).length,
    4,
    'createDraftRequirements, updateDraftRequirements, approveRequirementsVersion, and activateRequirementsVersion must all enforce run lock'
  );
});
