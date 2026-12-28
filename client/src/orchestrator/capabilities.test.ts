import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { collabRunSettingKey, db, SETTING_KEYS } from '@/db';
import type {
  AgentRecord,
  MessageRecord,
  ModelRecord,
  ProjectRecord,
  RequirementRecord,
} from '@/db/types';
import { loadKeyStore, setAccessToken, setModelKey } from '@/vault';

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
  DEPTH_PRESET_ORDER,
  DEPTH_PRESETS,
  FOCUSED_PASS_LENS_ORDER,
  PROJECT_MEMORY_WORD_LIMIT,
  REQUIREMENT_CHANGE_PREFIX,
  isClaimsAuditEnabled,
  isCrossReviewEnabled,
  isStallRulingEnabled,
  saveProjectMemory,
} = await import('@/engine');

const {
  MAX_WORKSPACE_CAPABILITIES_TOKENS,
  WORKSPACE_CAPABILITIES_HEADER,
  WORKSPACE_STATE_LABEL,
  buildOrchestratorContext,
  buildWorkspaceCapabilitiesText,
  buildWorkspaceStateSnapshot,
  estimateTokens,
  formatWorkspaceStateBlock,
  generateRequirementsDraft,
  getWorkspaceCapabilityEntries,
  sendOrchestratorMessage,
} = await import('@/orchestrator');

function makeMessage(id: string, author: 'user' | 'orchestrator', content: string, ts: number): MessageRecord {
  return {
    id,
    project_id: 'p-cap',
    channel: 'orchestrator',
    author,
    content,
    round: null,
    model_used: author === 'orchestrator' ? 'Test Model' : null,
    tokens_in: 0,
    tokens_out: 0,
    created_at: ts,
    attachment_ids: [],
  };
}

function makeReq(projectId: string): RequirementRecord {
  return {
    id: 'req-cap-1',
    project_id: projectId,
    version: 1,
    status: 'approved',
    created_at: 1_000,
    updated_at: 1_000,
    approved_at: 1_000,
    content: {
      project_overview: {
        project_name: 'Cap Project',
        objective: 'Test capability injection.',
        problem: 'Missing feature awareness.',
        intended_outcome: 'Accurate advice.',
      },
      final_output: {
        deliverable: 'Spec',
        structure: 'Outline',
        format: 'Markdown',
        confirmed: true,
      },
      functional_requirements: ['Track workspace capabilities.'],
      non_functional_requirements: [],
      constraints: [],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
  };
}

test('buildWorkspaceCapabilitiesText stays under token ceiling and tracks real engine exports', () => {
  const text = buildWorkspaceCapabilitiesText();
  const entries = getWorkspaceCapabilityEntries();
  assert.ok(entries.length >= 4);
  assert.ok(text.startsWith(WORKSPACE_CAPABILITIES_HEADER));

  const tokens = estimateTokens(text);
  assert.ok(
    tokens <= MAX_WORKSPACE_CAPABILITIES_TOKENS,
    `Expected capabilities block <= ${MAX_WORKSPACE_CAPABILITIES_TOKENS} tokens, got ${tokens}`
  );

  // Guard against drift from live engine constants
  for (const lens of FOCUSED_PASS_LENS_ORDER) {
    assert.ok(text.includes(lens), `Expected focused pass lens "${lens}" in capabilities text`);
  }
  assert.ok(text.includes(REQUIREMENT_CHANGE_PREFIX));
  assert.ok(text.includes(`${PROJECT_MEMORY_WORD_LIMIT}w`));

  for (const depth of DEPTH_PRESET_ORDER) {
    const preset = DEPTH_PRESETS[depth];
    assert.ok(text.includes(preset.label), `Expected depth preset "${preset.label}" in capabilities text`);
    const expectedAllOn =
      isCrossReviewEnabled(depth) &&
      isStallRulingEnabled(depth) &&
      preset.focusedPassesEnabled &&
      isClaimsAuditEnabled(depth);
    if (expectedAllOn) {
      assert.match(text, new RegExp(`${preset.label}[^;]*enable`));
    } else {
      assert.match(text, new RegExp(`${preset.label}[^;]*skip`));
    }
  }

  // Never hardcode mutable user-library counts inside the static manifest
  assert.equal(/\b10\s+presets?\b/i.test(text), false);
  assert.equal(/\b35\s+tags?\b/i.test(text), false);
});

test('formatWorkspaceStateBlock reflects depth gating, research config, existence-only memory, and audit status', () => {
  const quickText = formatWorkspaceStateBlock({
    runDepth: 'quick',
    focusedPassesEnabled: false,
    researchEnabledForRun: false,
    researchProvider: 'tavily',
    eligibleResearchAgents: 1,
    totalSpecialists: 3,
    projectMemoryExists: true,
    projectMemoryWords: 42,
    claimsAuditPresent: true,
    claimsAuditWebVerified: true,
    collabTestMode: true,
  });
  assert.match(quickText, /Run depth: Quick/);
  assert.match(quickText, /cross_review\+sign_off: off/);
  assert.match(quickText, /stall_ruling: off/);
  assert.match(quickText, /focused_pass: off/);
  assert.match(quickText, /auto claims_audit: off/);
  assert.match(quickText, /Web research: off for run \| preferred provider: tavily \| eligible specialists: 1\/3/);
  assert.match(quickText, /present \(42 words\)/);
  assert.match(quickText, /text not loaded in chat/);
  assert.match(quickText, /Claims audit on latest deliverable: present \(web-checked\)/);
  assert.match(quickText, /Practice\/test mode: on/);

  const idleText = formatWorkspaceStateBlock({
    runDepth: null,
    focusedPassesEnabled: null,
    researchEnabledForRun: null,
    researchProvider: 'auto',
    eligibleResearchAgents: 0,
    totalSpecialists: 2,
    projectMemoryExists: false,
    projectMemoryWords: 0,
    claimsAuditPresent: false,
    claimsAuditWebVerified: false,
    collabTestMode: false,
  });
  assert.match(idleText, /Run depth: not started \(default Standard\)/);
  assert.match(idleText, /cross_review\+sign_off: on/);
  assert.match(idleText, /Web research: not started \(optional per run\)/);
  assert.match(idleText, /Project memory.*: none/);
  assert.match(idleText, /Claims audit on latest deliverable: none/);
  assert.match(idleText, /Practice\/test mode: off/);

  // Unreadable run state must never claim "not started" or "none"
  const unreadableSnap = buildWorkspaceStateSnapshot({
    runStatus: { kind: 'unreadable', reason: "I couldn't read the run status" },
    agents: [],
    memoryRec: null,
    researchProvider: 'auto',
    testMode: false,
  });
  const unreadableText = formatWorkspaceStateBlock(unreadableSnap);
  assert.match(unreadableText, /Run depth: unknown \(run status unreadable\)/);
  assert.match(unreadableText, /Web research: unknown \(run status unreadable\)/);
  assert.match(unreadableText, /Claims audit on latest deliverable: unknown \(run status unreadable\)/);
  assert.equal(unreadableText.includes('not started'), false);

  // Legacy ended run without depth or research_enabled reports legacy gates off and research off (not "not started")
  const legacySnap = buildWorkspaceStateSnapshot({
    runStatus: {
      kind: 'ok',
      displayStatus: 'finished',
      runState: {
        project_id: 'p-legacy',
        status: 'ended',
        max_rounds: 5,
        current_round: 2,
        current_agent_id: null,
        current_agent_name: null,
        end_reason: 'early_exit',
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
        started_at: 1_000,
        ended_at: 2_000,
        updated_at: 2_000,
      },
      rounds: [],
      ledgerItems: [],
      latestFinalOutput: {
        id: 'fo-1',
        project_id: 'p-legacy',
        version: 1,
        mode: 'software_build',
        architecture: 'A',
        unresolved_tradeoffs: '',
        development_prompt: '',
        created_at: 2_000,
        edited_at: 3_000,
        source: {
          mode: 'software_build',
          end_reason: 'early_exit',
          rounds: 2,
          ledger_counts: { by_type: { decision: 0, open_issue: 0, proposal: 0, objection: 0 }, by_status: {}, total: 0 },
          models_used: {},
          unresolved_ids: [],
        },
        status: 'complete',
        part_status: { architecture: 'complete', unresolved_tradeoffs: 'complete', development_prompt: 'complete' },
        claims_audit: {
          status: 'fallback',
          source: 'scan_only',
          generated_at: 2_500,
          items: [],
          summary: 'Scan only.',
          stale: true,
        },
      },
    },
    agents: [],
    memoryRec: null,
    researchProvider: 'auto',
    testMode: false,
  });
  const legacyText = formatWorkspaceStateBlock(legacySnap);
  assert.match(legacyText, /Run depth: legacy \(unspecified\)/);
  assert.match(legacyText, /cross_review\+sign_off: off/);
  assert.match(legacyText, /auto claims_audit: off/);
  assert.match(legacyText, /Web research: off for run/);
  assert.match(legacyText, /Claims audit on latest deliverable: present \(fallback scan, stale\)/);
});

test('buildOrchestratorContext omits capabilities by default and keeps system strictly static when enabled', () => {
  const defaultBuilt = buildOrchestratorContext({
    orchestratorName: 'Lead',
    orchestratorPrompt: 'Base prompt.',
    projectName: 'Cap Project',
    agents: [],
    tagsById: new Map(),
    files: [],
    messages: [makeMessage('m1', 'user', 'Hi', 1_000)],
    latestUserQuery: 'Hi',
    contextWindow: 16_000,
  });
  assert.equal(defaultBuilt.stats.capabilitiesIncluded, false);
  assert.equal(defaultBuilt.stats.workspaceStateIncluded, false);
  assert.equal(defaultBuilt.messages[0].content.includes(WORKSPACE_CAPABILITIES_HEADER), false);
  assert.equal(defaultBuilt.messages.map((m) => m.content).join('\n').includes(WORKSPACE_STATE_LABEL), false);

  const enabledBuilt = buildOrchestratorContext({
    orchestratorName: 'Lead',
    orchestratorPrompt: 'Base prompt.',
    projectName: 'Cap Project',
    agents: [],
    tagsById: new Map(),
    files: [],
    messages: [makeMessage('m1', 'user', 'What features exist?', 1_000)],
    latestUserQuery: 'What features exist?',
    contextWindow: 16_000,
    includeCapabilities: true,
    workspaceState: {
      runDepth: 'standard',
      focusedPassesEnabled: true,
      researchEnabledForRun: true,
      researchProvider: 'brave',
      eligibleResearchAgents: 2,
      totalSpecialists: 3,
      projectMemoryExists: true,
      projectMemoryWords: 17,
      claimsAuditPresent: true,
      claimsAuditWebVerified: false,
      collabTestMode: false,
    },
  });
  assert.equal(enabledBuilt.stats.capabilitiesIncluded, true);
  assert.equal(enabledBuilt.stats.workspaceStateIncluded, true);

  const sysMsg = enabledBuilt.messages[0].content;
  const userCtx = enabledBuilt.messages[1].content;
  assert.ok(sysMsg.includes(WORKSPACE_CAPABILITIES_HEADER));
  // Dynamic per-project state must stay strictly out of the system message
  assert.equal(sysMsg.includes('Run depth: Standard'), false);
  assert.equal(sysMsg.includes('17 words'), false);
  assert.equal(sysMsg.includes('brave'), false);
  assert.equal(sysMsg.includes('memory-only'), false);

  assert.ok(userCtx.includes(WORKSPACE_STATE_LABEL));
  assert.ok(userCtx.includes('Run depth: Standard'));
  assert.ok(userCtx.includes('preferred provider: brave'));
  assert.ok(userCtx.includes('present (17 words)'));
  assert.ok(userCtx.includes('present (memory-only)'));
});

test('sendOrchestratorMessage injects capabilities locally with no research HTTP call; generateRequirementsDraft omits them', async () => {
  await db.delete();
  await db.open();
  await loadKeyStore();
  await setAccessToken('test-proxy-token');
  await setModelKey('m-cap', 'test-api-key');

  const projectId = 'proj-cap-e2e';
  const project: ProjectRecord = {
    id: projectId,
    name: 'Cap E2E Project',
    created_at: 1_000,
    updated_at: 1_000,
  };
  const model: ModelRecord = {
    id: 'm-cap',
    display_name: 'Cap Model',
    provider_type: 'openai_compatible',
    base_url: 'https://api.example.com/v1',
    model_id: 'gpt-cap',
    key_last4: '1234',
    has_key: true,
    context_window: 32_000,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 1_000,
    updated_at: 1_000,
  };
  const orch: AgentRecord = {
    id: 'orch-cap',
    project_id: projectId,
    kind: 'orchestrator',
    name: 'Lead',
    primary_tag: null,
    secondary_tags: [],
    model_id: 'm-cap',
    position: 0,
    created_at: 1_000,
    updated_at: 1_000,
  };
  const researcher: AgentRecord = {
    id: 'ag-res',
    project_id: projectId,
    kind: 'agent',
    name: 'Researcher',
    primary_tag: 'researcher',
    secondary_tags: [],
    model_id: 'm-cap',
    position: 1,
    created_at: 1_000,
    updated_at: 1_000,
  };

  await db.projects.put(project);
  await db.models.put(model);
  await db.agents.bulkPut([orch, researcher]);
  await db.requirements.put(makeReq(projectId));
  await db.settings.put({
    key: SETTING_KEYS.RESEARCH_PROVIDER,
    value: 'serper',
    updated_at: 1_000,
  });
  await db.settings.put({
    key: collabRunSettingKey(projectId),
    value: JSON.stringify({
      project_id: projectId,
      status: 'ended',
      depth: 'deep',
      max_rounds: 8,
      current_round: 4,
      research_enabled: true,
      research_role_mode: 'tagged',
    }),
    updated_at: 2_000,
  });
  await saveProjectMemory(projectId, 'SECRET_MEMORY_BRIEF_TEXT_NOT_FOR_CHAT', 'user');

  const requestedUrls: string[] = [];
  const capturedPayloads: Array<Array<{ role: string; content: string }>> = [];
  const origWindow = (globalThis as { window?: unknown }).window;
  const origFetch = globalThis.fetch;
  (globalThis as { window?: unknown }).window = globalThis;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = String(url);
    requestedUrls.push(urlStr);
    const outer = init?.body ? JSON.parse(String(init.body)) : {};
    const inner = (outer.body ?? outer) as { messages?: Array<{ role: string; content: string }> };
    capturedPayloads.push(inner.messages ?? []);
    const isDraft = (inner.messages ?? []).some((m) =>
      m.content.includes('Generate a structured project requirements DRAFT')
    );
    const content = isDraft
      ? JSON.stringify({
          project_overview: {
            project_name: 'Cap E2E Project',
            objective: 'Verify capabilities.',
            problem: 'Drift.',
            intended_outcome: 'Aligned advice.',
          },
          final_output: {
            deliverable: 'Spec',
            structure: 'Sections',
            format: 'Markdown',
            confirmed: false,
          },
          functional_requirements: ['Verify caps.'],
          non_functional_requirements: [],
          constraints: [],
          assumptions: [],
          open_questions: [],
          important_decisions: [],
        })
      : 'Got it.';
    return new Response(
      JSON.stringify({
        choices: [{ message: { content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const chatRes = await sendOrchestratorMessage(projectId, 'What should we improve next?');
    assert.equal(chatRes.error, null);
    assert.equal(chatRes.contextStats?.capabilitiesIncluded, true);
    assert.equal(chatRes.contextStats?.workspaceStateIncluded, true);
    // Must never hit /api/research/status during chat turn
    assert.equal(
      requestedUrls.some((u) => u.includes('/api/research/status')),
      false
    );

    const chatMsgs = capturedPayloads[0];
    assert.ok(chatMsgs[0].content.includes(WORKSPACE_CAPABILITIES_HEADER));
    assert.equal(chatMsgs[0].content.includes('serper'), false);
    assert.ok(chatMsgs[1].content.includes(WORKSPACE_STATE_LABEL));
    assert.ok(chatMsgs[1].content.includes('Run depth: Deep'));
    assert.ok(chatMsgs[1].content.includes('preferred provider: serper'));
    assert.ok(chatMsgs[1].content.includes('eligible specialists: 1/1'));
    assert.ok(chatMsgs[1].content.includes('present (1 word)'));
    // Existence-only: memory body text must NOT leak into chat
    assert.equal(
      chatMsgs.some((m) => m.content.includes('SECRET_MEMORY_BRIEF_TEXT_NOT_FOR_CHAT')),
      false
    );

    // generateRequirementsDraft must omit capabilities & WORKSPACE STATE
    const draftRes = await generateRequirementsDraft(projectId);
    assert.equal(draftRes.error, null);
    assert.equal(draftRes.contextStats?.capabilitiesIncluded, false);
    assert.equal(draftRes.contextStats?.workspaceStateIncluded, false);
    const draftMsgs = capturedPayloads[1];
    assert.equal(draftMsgs[0].content.includes(WORKSPACE_CAPABILITIES_HEADER), false);
    assert.equal(draftMsgs[1].content.includes(WORKSPACE_STATE_LABEL), false);
  } finally {
    globalThis.fetch = origFetch;
    if (origWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = origWindow;
    }
  }
});
