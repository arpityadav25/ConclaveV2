import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { deleteProject } from '@/agents';
import { collabRunSettingKey, db, reqDraftPermissionSettingKey, SETTING_KEYS } from '@/db';
import {
  exportBackup,
  extractProjectIdFromSettingKey,
  importBackup,
  mergeSettingsForImportPure,
  validateBackupJson,
} from '@/db/backup';
import type {
  AgentRecord,
  MessageRecord,
  ModelRecord,
  ProjectRecord,
  RequirementsContent,
} from '@/db/types';
import { formatOrchestratorChatPlainText } from '@/utils/textExportFormatters';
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
  acceptDraftProposal,
  dismissDraftProposal,
  generateRequirementsDraft,
  sendOrchestratorMessage,
  updateRollingSummary,
} = await import('@/orchestrator/chat');
const { getDraftPermission, setDraftPermission } = await import('@/orchestrator/draftPermission');
const { detectAndStripReadyToDraftMarker, stripReadyToDraftMarker } = await import(
  '@/orchestrator/draftProposal'
);
const { listRequirementsVersions } = await import('@/orchestrator/requirements');

function makeDraftJson(overrides: Partial<RequirementsContent> = {}): string {
  const payload = {
    project_overview: {
      project_name: 'Interview Project',
      objective: 'Build a reliable specification workflow.',
      problem: 'Ad-hoc chat misses key sections.',
      intended_outcome: 'Complete, user-approved requirements.',
    },
    final_output: {
      deliverable: 'Specification document',
      structure: 'Overview, requirements, constraints, decisions',
      format: 'Markdown (.md)',
      confirmed: true,
    },
    functional_requirements: ['Support guided interview turns.'],
    non_functional_requirements: [{ category: 'Security', items: ['User-only approval.'] }],
    constraints: ['Local IndexedDB only.'],
    assumptions: ['Single owner.'],
    open_questions: [],
    important_decisions: ['Use READY_TO_DRAFT marker.'],
    ...overrides,
  };
  return JSON.stringify(payload);
}

function makeGeminiResponse(text: string): Response {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text }] } }],
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 60 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

async function withMockedFetch<T>(
  handler: (url: string, init?: RequestInit) => Promise<Response>,
  fn: () => Promise<T>
): Promise<T> {
  const origWindow = (globalThis as { window?: unknown }).window;
  const origFetch = globalThis.fetch;
  (globalThis as { window?: unknown }).window = globalThis;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = origFetch;
    if (origWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = origWindow;
    }
  }
}

async function seedProject(projectId: string) {
  await db.open();
  await db.settings.put({
    key: SETTING_KEYS.COLLAB_TEST_MODE,
    value: 'false',
    updated_at: 1,
  });
  await loadKeyStore();
  await setAccessToken('test-access-token');

  const model: ModelRecord = {
    id: `m-${projectId}`,
    display_name: 'gemini-3.5-flash-lite',
    provider_type: 'gemini',
    base_url: 'https://generativelanguage.googleapis.com/v1beta',
    model_id: 'gemini-3.5-flash-lite',
    key_last4: 'key',
    has_key: true,
    context_window: 32_000,
    max_output_tokens: 4_096,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 1,
    updated_at: 1,
  };
  await db.models.put(model);
  await setModelKey(model.id, 'test-provider-key');

  const project: ProjectRecord = {
    id: projectId,
    name: `Project ${projectId}`,
    created_at: 1,
    updated_at: 1,
  };
  await db.projects.put(project);

  const orch: AgentRecord = {
    id: `orch-${projectId}`,
    project_id: projectId,
    kind: 'orchestrator',
    position: 0,
    name: 'Orchestrator',
    primary_tag: null,
    secondary_tags: [],
    model_id: model.id,
    created_at: 1,
    updated_at: 1,
  };
  await db.agents.put(orch);
}

test('detectAndStripReadyToDraftMarker matches only standalone lines', () => {
  const inline = detectAndStripReadyToDraftMarker('Mentioning READY_TO_DRAFT mid-sentence is fine.');
  assert.equal(inline.hasMarker, false);
  assert.equal(inline.cleanText, 'Mentioning READY_TO_DRAFT mid-sentence is fine.');

  const standalone = detectAndStripReadyToDraftMarker('Understood everything.\n\n  READY_TO_DRAFT  \r\n');
  assert.equal(standalone.hasMarker, true);
  assert.equal(standalone.cleanText, 'Understood everything.');
  assert.equal(stripReadyToDraftMarker('Summary line.\nREADY_TO_DRAFT'), 'Summary line.');
});

test('getDraftPermission defaults to ask and persists off/ask/allowed per project', async () => {
  const projectA = 'proj-perm-a';
  const projectB = 'proj-perm-b';
  await seedProject(projectA);
  await seedProject(projectB);

  assert.equal(await getDraftPermission(projectA), 'ask');
  await setDraftPermission(projectA, 'allowed');
  assert.equal(await getDraftPermission(projectA), 'allowed');
  assert.equal(await getDraftPermission(projectB), 'ask');

  await setDraftPermission(projectA, 'off');
  assert.equal(await getDraftPermission(projectA), 'off');
});

test('off mode ignores READY_TO_DRAFT marker, strips it from stored reply, and creates no draft', async () => {
  const projectId = 'proj-mode-off';
  await seedProject(projectId);
  await setDraftPermission(projectId, 'off');

  let calls = 0;
  await withMockedFetch(
    async () => {
      calls += 1;
      return makeGeminiResponse('Thanks for the answers.\nREADY_TO_DRAFT');
    },
    async () => {
      const res = await sendOrchestratorMessage(projectId, 'Here is my project\nREADY_TO_DRAFT', []);
      assert.equal(res.error, null);
      assert.ok(res.assistantMessage);
      assert.equal(res.assistantMessage!.content, 'Thanks for the answers.');
      assert.equal(res.assistantMessage!.draft_proposal, null);
      assert.match(res.userMessage.content, /^READY_TO_DRAFT$/m);
      assert.equal(calls, 1);
    }
  );

  const drafts = await listRequirementsVersions(projectId);
  assert.equal(drafts.length, 0);
});

test('ask mode sets pending proposal, persists dismissal, and guards single draft on double-click / reload', async () => {
  const projectId = 'proj-mode-ask';
  await seedProject(projectId);
  // Default is 'ask'

  let draftCalls = 0;
  await withMockedFetch(
    async (_url, init) => {
      const bodyStr = String(init?.body ?? '');
      if (bodyStr.includes('Required JSON schema:') || bodyStr.includes('Required schema:')) {
        draftCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return makeGeminiResponse(makeDraftJson());
      }
      return makeGeminiResponse('Great, I have enough details.\nREADY_TO_DRAFT');
    },
    async () => {
      // User explicitly asks to proceed so this test exercises ask-mode proposal/dismissal past the interview gate
      const turn = await sendOrchestratorMessage(projectId, 'Let us build this — go ahead and draft it', []);
      assert.equal(turn.error, null);
      assert.ok(turn.assistantMessage);
      const msgId = turn.assistantMessage!.id;
      assert.equal(turn.assistantMessage!.content, 'Great, I have enough details.');
      assert.equal(turn.assistantMessage!.draft_proposal, 'pending');
      assert.equal((await listRequirementsVersions(projectId)).length, 0);

      // Concurrent double-click creates exactly one draft
      const [r1, r2] = await Promise.all([
        acceptDraftProposal(projectId, msgId),
        acceptDraftProposal(projectId, msgId),
      ]);
      const draftsCreated = [r1, r2].filter((r) => r.draft !== null);
      assert.equal(draftsCreated.length, 1);
      assert.equal(draftCalls, 1);

      const savedDraft = draftsCreated[0].draft!;
      assert.equal(savedDraft.status, 'draft');
      assert.equal(savedDraft.created_by, 'orchestrator');
      assert.equal(savedDraft.content.final_output?.confirmed, false);

      const reloadedMsg = await db.messages.get(msgId);
      assert.equal(reloadedMsg?.draft_proposal, 'created');
      assert.equal(reloadedMsg?.draft_proposal_version, savedDraft.version);
      assert.equal(reloadedMsg?.draft_proposal_draft_id, savedDraft.id);

      // Re-calling after reload/completion does not create a second draft
      const r3 = await acceptDraftProposal(projectId, msgId);
      assert.equal(r3.draft, null);
      assert.equal(r3.error, null);
      assert.equal((await listRequirementsVersions(projectId)).length, 1);

      // Second proposal dismissed persists across reload and ignores accept
      const turn2 = await sendOrchestratorMessage(projectId, 'Update scope please', []);
      const msg2Id = turn2.assistantMessage!.id;
      assert.equal(turn2.assistantMessage!.draft_proposal, 'pending');
      await dismissDraftProposal(projectId, msg2Id);
      const dismissedMsg = await db.messages.get(msg2Id);
      assert.equal(dismissedMsg?.draft_proposal, 'dismissed');
      const r4 = await acceptDraftProposal(projectId, msg2Id);
      assert.equal(r4.draft, null);
      assert.equal((await listRequirementsVersions(projectId)).length, 1);
    }
  );
});

test('allowed mode auto-creates exactly one draft with created_by orchestrator and unconfirmed Final Output', async () => {
  const projectId = 'proj-mode-allowed';
  await seedProject(projectId);
  await setDraftPermission(projectId, 'allowed');

  let draftCalls = 0;
  await withMockedFetch(
    async (_url, init) => {
      const bodyStr = String(init?.body ?? '');
      if (bodyStr.includes('Required JSON schema:') || bodyStr.includes('Required schema:')) {
        draftCalls += 1;
        return makeGeminiResponse(makeDraftJson());
      }
      return makeGeminiResponse('I captured all requirements.\nREADY_TO_DRAFT');
    },
    async () => {
      // User explicitly asks to proceed so this test exercises allowed-mode auto-drafting past the interview gate
      const turn = await sendOrchestratorMessage(projectId, 'Everything is answered, go ahead.', []);
      assert.equal(turn.error, null);
      assert.ok(turn.assistantMessage);
      assert.equal(turn.assistantMessage!.content, 'I captured all requirements.');
      assert.equal(turn.assistantMessage!.draft_proposal, 'created');
      assert.equal(turn.assistantMessage!.draft_proposal_version, 1);
      assert.equal(draftCalls, 1);

      // Re-invoking accept does not create a duplicate
      await acceptDraftProposal(projectId, turn.assistantMessage!.id);
      assert.equal(draftCalls, 1);
    }
  );

  const drafts = await listRequirementsVersions(projectId);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].status, 'draft');
  assert.equal(drafts[0].created_by, 'orchestrator');
  assert.equal(drafts[0].content.final_output?.confirmed, false);

  // No extra assistant chat message inserted
  const msgs = await db.messages.where('project_id').equals(projectId).toArray();
  assert.equal(msgs.length, 2);
});

test('locked run blocks draft creation in allowed and ask modes while preserving saved assistant reply', async () => {
  const projectId = 'proj-mode-locked';
  await seedProject(projectId);
  await setDraftPermission(projectId, 'allowed');

  await db.settings.put({
    key: collabRunSettingKey(projectId),
    value: JSON.stringify({ project_id: projectId, status: 'running' }),
    updated_at: Date.now(),
  });

  await withMockedFetch(
    async () => makeGeminiResponse('Ready to draft now.\nREADY_TO_DRAFT'),
    async () => {
      const turn = await sendOrchestratorMessage(projectId, 'Go ahead', []);
      assert.equal(turn.error, null);
      assert.ok(turn.assistantMessage);
      assert.equal(turn.assistantMessage!.content, 'Ready to draft now.');
      assert.equal(turn.assistantMessage!.draft_proposal, 'blocked_locked');
      assert.equal(
        turn.assistantMessage!.draft_proposal_error,
        'Draft not created because a review is running'
      );
    }
  );
  assert.equal((await listRequirementsVersions(projectId)).length, 0);

  // Paused run also blocks manual acceptDraftProposal
  await setDraftPermission(projectId, 'ask');
  await db.settings.put({
    key: collabRunSettingKey(projectId),
    value: JSON.stringify({ project_id: projectId, status: 'paused' }),
    updated_at: Date.now(),
  });
  await withMockedFetch(
    async () => makeGeminiResponse('Paused reply.\nREADY_TO_DRAFT'),
    async () => {
      const turn = await sendOrchestratorMessage(projectId, 'Still paused?', []);
      const res = await acceptDraftProposal(projectId, turn.assistantMessage!.id);
      assert.equal(res.draft, null);
      assert.equal(res.error, 'Draft not created because a review is running');
      const reloaded = await db.messages.get(turn.assistantMessage!.id);
      assert.equal(reloaded?.draft_proposal, 'blocked_locked');
    }
  );
});

test('drafting failure keeps saved assistant reply intact, marks failed, and succeeds on Retry', async () => {
  const projectId = 'proj-mode-retry';
  await seedProject(projectId);
  await setDraftPermission(projectId, 'allowed');

  let shouldFailDraft = true;
  await withMockedFetch(
    async (_url, init) => {
      const bodyStr = String(init?.body ?? '');
      if (bodyStr.includes('Required JSON schema:') || bodyStr.includes('Required schema:')) {
        if (shouldFailDraft) {
          return makeGeminiResponse('not valid json at all');
        }
        return makeGeminiResponse(makeDraftJson());
      }
      return makeGeminiResponse('Saved chat answer.\nREADY_TO_DRAFT');
    },
    async () => {
      // User explicitly asks to proceed so this test exercises retry behavior past the interview gate
      const turn = await sendOrchestratorMessage(projectId, 'Summarize requirements and go ahead', []);
      assert.equal(turn.error, null);
      assert.ok(turn.assistantMessage);
      assert.equal(turn.assistantMessage!.content, 'Saved chat answer.');
      assert.equal(turn.assistantMessage!.draft_proposal, 'failed');
      assert.ok(turn.assistantMessage!.draft_proposal_error);
      assert.equal((await listRequirementsVersions(projectId)).length, 0);

      // Retry succeeds
      shouldFailDraft = false;
      const retried = await acceptDraftProposal(projectId, turn.assistantMessage!.id);
      assert.equal(retried.error, null);
      assert.ok(retried.draft);
      assert.equal(retried.draft!.created_by, 'orchestrator');
      assert.equal(retried.draft!.content.final_output?.confirmed, false);
      const reloaded = await db.messages.get(turn.assistantMessage!.id);
      assert.equal(reloaded?.draft_proposal, 'created');
      assert.equal(reloaded?.draft_proposal_version, 1);
    }
  );
});

test('READY_TO_DRAFT is stripped from .txt exports and rolling summary transcripts for assistant messages only', async () => {
  const projectId = 'proj-strip-surfaces';
  await seedProject(projectId);

  const msgs: MessageRecord[] = Array.from({ length: 8 }, (_, idx) => ({
    id: `sm-${idx}`,
    project_id: projectId,
    channel: 'orchestrator',
    author: idx % 2 === 0 ? 'user' : 'orchestrator',
    content:
      idx % 2 === 0
        ? `User turn ${idx}\nREADY_TO_DRAFT`
        : `Assistant turn ${idx}\nREADY_TO_DRAFT`,
    round: null,
    model_used: idx % 2 === 0 ? null : 'Test Model',
    tokens_in: 0,
    tokens_out: 0,
    created_at: (idx + 1) * 1000,
    attachment_ids: [],
    error: null,
  }));
  await db.messages.bulkPut(msgs);

  // .txt export strips marker on assistant messages only
  const exportedTxt = formatOrchestratorChatPlainText(
    'Demo',
    msgs.slice(0, 2),
    new Map(),
    'Orchestrator',
    new Date(10_000)
  );
  assert.match(exportedTxt, /User turn 0\nREADY_TO_DRAFT/);
  assert.match(exportedTxt, /Assistant turn 1/);
  assert.equal(/Assistant turn 1\nREADY_TO_DRAFT/.test(exportedTxt), false);

  // Rolling summary prompt omits marker from assistant messages
  let capturedSummaryPrompt = '';
  await withMockedFetch(
    async (_url, init) => {
      capturedSummaryPrompt = String(init?.body ?? '');
      return makeGeminiResponse('Concise rolling summary.');
    },
    async () => {
      const res = await updateRollingSummary(projectId, { keepRecentCount: 2 });
      assert.equal(res.error, null);
      assert.ok(res.summary);
    }
  );
  assert.equal(capturedSummaryPrompt.includes('Assistant turn 1\\nREADY_TO_DRAFT'), false);
  assert.match(capturedSummaryPrompt, /Assistant turn 1/);
  assert.match(capturedSummaryPrompt, /User turn 0\\nREADY_TO_DRAFT/);
});

test('deleteProject removes req_draft_permission key and backup import prunes orphaned permission keys', async () => {
  const projectId = 'proj-cleanup';
  await seedProject(projectId);
  await setDraftPermission(projectId, 'allowed');
  const key = reqDraftPermissionSettingKey(projectId);
  assert.equal(extractProjectIdFromSettingKey(key), projectId);
  assert.equal((await db.settings.get(key))?.value, 'allowed');

  const merged = mergeSettingsForImportPure(
    [],
    [
      { key: reqDraftPermissionSettingKey('alive'), value: 'allowed', updated_at: 1 },
      { key: reqDraftPermissionSettingKey('orphan'), value: 'off', updated_at: 1 },
    ],
    true,
    new Set(['alive'])
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].key, reqDraftPermissionSettingKey('alive'));

  const exported = await exportBackup(false);
  const validated = validateBackupJson(exported.json);
  assert.equal(validated.ok, true);
  if (validated.ok) {
    validated.payload.data.settings.push({
      key: reqDraftPermissionSettingKey('ghost-project'),
      value: 'allowed',
      updated_at: 1,
    });
    const result = await importBackup(validated.payload);
    assert.ok(result.prunedOrphansCount >= 1);
    assert.equal(await db.settings.get(reqDraftPermissionSettingKey('ghost-project')), undefined);
  }

  await deleteProject(projectId);
  assert.equal(await db.settings.get(key), undefined);
});

test('UI contract and approval invariants hold for Pass B', () => {
  const chatPageSrc = fs.readFileSync(
    path.resolve('client/src/pages/OrchestratorChatPage.tsx'),
    'utf8'
  );
  const chatSrc = fs.readFileSync(path.resolve('client/src/orchestrator/chat.ts'), 'utf8');
  const reqSrc = fs.readFileSync(path.resolve('client/src/orchestrator/requirements.ts'), 'utf8');

  // 3-option control and descriptions rendered from DRAFT_PERMISSION_OPTIONS
  assert.match(chatPageSrc, /role="radiogroup"/);
  assert.match(chatPageSrc, /DRAFT_PERMISSION_OPTIONS/);
  assert.match(chatPageSrc, /opt\.description/);

  // Proposal card actions & defensive stripping
  assert.match(chatPageSrc, /stripReadyToDraftMarker\(msg\.content\)/);
  assert.match(chatPageSrc, /Create draft/);
  assert.match(chatPageSrc, /Not now/);
  assert.match(chatPageSrc, /Draft v/);
  assert.match(chatPageSrc, /Open Requirements/);
  assert.match(chatPageSrc, /Retry/);
  assert.match(chatPageSrc, /Draft not created because a review is running/);
  assert.match(chatPageSrc, /executeGenerateDraftFlow/);

  // Nothing in Pass B calls approveRequirementsVersion
  assert.equal(chatSrc.includes('approveRequirementsVersion'), false);
  assert.equal(chatPageSrc.includes('approveRequirementsVersion'), false);

  // stage5 invariant preserved (includes activateRequirementsVersion)
  assert.equal((reqSrc.match(/await assertRequirementsNotLocked\(/g) ?? []).length, 4);
});

test('manual generateRequirementsDraft behaves identically in off, ask, and allowed modes', async () => {
  const reqPageSrc = fs.readFileSync(
    path.resolve('client/src/pages/RequirementsPage.tsx'),
    'utf8'
  );
  assert.equal(reqPageSrc.includes('draftPermission'), false);
  assert.equal(reqPageSrc.includes('req_draft_permission'), false);

  for (const mode of ['off', 'ask', 'allowed'] as const) {
    const projectId = `proj-manual-gen-${mode}`;
    await seedProject(projectId);
    await setDraftPermission(projectId, mode);
    await db.messages.put({
      id: `msg-manual-${mode}`,
      project_id: projectId,
      channel: 'orchestrator',
      author: 'user',
      content: `Define requirements in ${mode} mode.`,
      round: null,
      model_used: null,
      tokens_in: 0,
      tokens_out: 0,
      created_at: 100,
      attachment_ids: [],
      error: null,
    });

    await withMockedFetch(
      async () => makeGeminiResponse(makeDraftJson()),
      async () => {
        const res = await generateRequirementsDraft(projectId);
        assert.equal(res.error, null);
        assert.ok(res.draft, `Expected draft in mode=${mode}`);
        assert.equal(res.draft!.status, 'draft');
        assert.equal(res.draft!.created_by, 'orchestrator');
        assert.equal(res.draft!.content.final_output?.confirmed, false);
        assert.equal(res.draft!.approved_at, null);
      }
    );

    const saved = await listRequirementsVersions(projectId);
    assert.equal(saved.length, 1);
  }
});
