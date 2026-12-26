import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { collabRunSettingKey, db, SETTING_KEYS } from '@/db';
import { exportBackup, importBackup, validateBackupJson } from '@/db/backup';
import type {
  AgentRecord,
  ModelRecord,
  ProjectRecord,
  RequirementRecord,
  RequirementsContent,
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
  applyRequirementsApprovalReplyGuard,
  claimsRequirementsApprovalAction,
  generateRequirementsDraft,
  REQUIREMENTS_APPROVAL_GUARD_PREFIX,
  sendOrchestratorMessage,
} = await import('@/orchestrator/chat');
const {
  approveRequirementsVersion,
  createDraftRequirements,
  createRevisionDraftFromVersion,
  listRequirementsVersions,
  updateDraftRequirements,
} = await import('@/orchestrator/requirements');
const {
  buildApproveDialogDescription,
  getUnconfirmedVersionBannerText,
  validateRequirementsContent,
} = await import('@/orchestrator/requirementsLogic');
const { UnconfirmedVersionBanner } = await import('@/pages/RequirementsPage');

function makeSampleContent(overrides: Partial<RequirementsContent> = {}): RequirementsContent {
  return {
    project_overview: {
      project_name: 'Approval Hardening Project',
      objective: 'Verify user-only approval and draft origin tracking.',
      problem: 'Unchecked approval or model pre-confirmation would undermine review trust.',
      intended_outcome: 'Only explicit user clicks can approve drafts or confirm Final Output.',
    },
    final_output: {
      deliverable: 'Architecture specification',
      structure: 'Overview, tradeoffs, and rollout plan',
      format: 'Markdown (.md)',
      confirmed: false,
    },
    functional_requirements: ['Enforce user actor guard on approval.'],
    non_functional_requirements: [{ category: 'Security', items: ['Reject non-user approvals.'] }],
    constraints: ['No Dexie schema change.'],
    assumptions: ['Single local browser workspace.'],
    open_questions: ['Any extra export formats needed?'],
    important_decisions: [],
    ...overrides,
  };
}

async function seedProjectWithOrchestrator(projectId: string) {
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

  await db.messages.put({
    id: `msg-${projectId}-1`,
    project_id: projectId,
    channel: 'orchestrator',
    author: 'user',
    content: 'Build an architecture specification in Markdown.',
    round: null,
    model_used: null,
    tokens_in: 0,
    tokens_out: 0,
    created_at: 100,
    attachment_ids: [],
    error: null,
  });
}

test('approveRequirementsVersion succeeds only with actor "user" and throws otherwise', async () => {
  const projectId = 'proj-req-actor';
  await seedProjectWithOrchestrator(projectId);
  const draft = await createDraftRequirements(projectId, makeSampleContent());

  const badActors: unknown[] = [undefined, null, '', 'orchestrator', 'agent', 'system', 'USER'];
  for (const badActor of badActors) {
    await assert.rejects(
      () =>
        approveRequirementsVersion(
          draft.id,
          badActor as 'user'
        ),
      /Only the user can approve a requirements version/
    );
    const untouched = await db.requirements.get(draft.id);
    assert.equal(untouched?.status, 'draft');
    assert.equal(untouched?.approved_at, null);
  }

  const approved = await approveRequirementsVersion(draft.id, 'user');
  assert.equal(approved.status, 'approved');
  assert.ok(typeof approved.approved_at === 'number' && approved.approved_at > 0);
});

test('approving a new draft supersedes the previous approved version and rejects non-drafts', async () => {
  const projectId = 'proj-req-supersede';
  await seedProjectWithOrchestrator(projectId);

  const v1 = await createDraftRequirements(
    projectId,
    makeSampleContent({ constraints: ['Original v1 constraint'] })
  );
  const approvedV1 = await approveRequirementsVersion(v1.id, 'user');
  assert.equal(approvedV1.status, 'approved');

  // Cannot re-approve an already approved version
  await assert.rejects(
    () => approveRequirementsVersion(v1.id, 'user'),
    /Only draft versions can be approved/
  );

  const v2 = await createDraftRequirements(
    projectId,
    makeSampleContent({ constraints: ['Updated v2 constraint'] })
  );
  const approvedV2 = await approveRequirementsVersion(v2.id, 'user');
  assert.equal(approvedV2.status, 'approved');

  const storedV1 = await db.requirements.get(v1.id);
  assert.equal(storedV1?.status, 'superseded');
  assert.deepEqual(storedV1?.content.constraints, ['Original v1 constraint']);

  // Cannot approve a superseded version either
  await assert.rejects(
    () => approveRequirementsVersion(v1.id, 'user'),
    /Only draft versions can be approved/
  );
});

test('approval is blocked while collaboration run is running or paused', async () => {
  const projectId = 'proj-req-lock';
  await seedProjectWithOrchestrator(projectId);
  const draft = await createDraftRequirements(projectId, makeSampleContent());

  for (const runStatus of ['running', 'paused'] as const) {
    await db.settings.put({
      key: collabRunSettingKey(projectId),
      value: JSON.stringify({ project_id: projectId, status: runStatus }),
      updated_at: Date.now(),
    });

    await assert.rejects(
      () => approveRequirementsVersion(draft.id, 'user'),
      new RegExp(`Requirements are locked.*${runStatus}`)
    );
    const stillDraft = await db.requirements.get(draft.id);
    assert.equal(stillDraft?.status, 'draft');
  }

  // Unlocked once ended
  await db.settings.put({
    key: collabRunSettingKey(projectId),
    value: JSON.stringify({ project_id: projectId, status: 'ended' }),
    updated_at: Date.now(),
  });
  const approved = await approveRequirementsVersion(draft.id, 'user');
  assert.equal(approved.status, 'approved');
});

test('validateRequirementsContent forces final_output.confirmed to false when allowConfirmedFinalOutput is false', () => {
  const payload = {
    ...makeSampleContent(),
    final_output: {
      deliverable: 'Script',
      structure: '3 acts',
      format: 'PDF (.pdf)',
      confirmed: true,
    },
  };

  const modelValidated = validateRequirementsContent(payload, {
    allowConfirmedFinalOutput: false,
  });
  assert.equal(modelValidated.ok, true);
  if (modelValidated.ok) {
    assert.equal(modelValidated.content.final_output?.confirmed, false);
  }

  // Default remains true for manual edits
  const manualValidated = validateRequirementsContent(payload);
  assert.equal(manualValidated.ok, true);
  if (manualValidated.ok) {
    assert.equal(manualValidated.content.final_output?.confirmed, true);
  }
});

test('generateRequirementsDraft cannot approve or pre-confirm Final Output, sets created_by orchestrator, and manual edits keep working', async () => {
  const projectId = 'proj-req-model-draft';
  await seedProjectWithOrchestrator(projectId);

  const origWindow = (globalThis as { window?: unknown }).window;
  const originalFetch = globalThis.fetch;
  (globalThis as { window?: unknown }).window = globalThis;
  globalThis.fetch = (async () => {
    const modelJson = JSON.stringify({
      ...makeSampleContent(),
      status: 'approved',
      approved_at: 123456,
      created_by: 'user',
      final_output: {
        deliverable: 'Architecture specification',
        structure: 'Overview and rollout',
        format: 'Markdown (.md)',
        confirmed: true,
      },
    });
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: modelJson }] } }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 120 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const genRes = await generateRequirementsDraft(projectId);
    assert.equal(genRes.error, null);
    assert.ok(genRes.draft, 'Expected generated draft');
    assert.equal(genRes.draft!.status, 'draft');
    assert.equal(genRes.draft!.approved_at, null);
    assert.equal(genRes.draft!.created_by, 'orchestrator');
    assert.equal(genRes.draft!.content.final_output?.confirmed, false);

    // Manual edit via updateDraftRequirements preserves confirmed: true
    const confirmedContent = makeSampleContent({
      final_output: {
        deliverable: 'Architecture specification',
        structure: 'Overview and rollout',
        format: 'Markdown (.md)',
        confirmed: true,
      },
    });
    const edited = await updateDraftRequirements(genRes.draft!.id, confirmedContent);
    assert.equal(edited.content.final_output?.confirmed, true);
    assert.equal(edited.created_by, 'orchestrator');

    // Approve and clone via createRevisionDraftFromVersion -> created_by is 'user'
    const approved = await approveRequirementsVersion(edited.id, 'user');
    assert.equal(approved.status, 'approved');
    assert.equal(approved.content.final_output?.confirmed, true);

    const cloned = await createRevisionDraftFromVersion(approved.id);
    assert.equal(cloned.status, 'draft');
    assert.equal(cloned.created_by, 'user');
    assert.equal(cloned.content.final_output?.confirmed, true);

    // Manual draft default created_by is 'user'
    const manual = await createDraftRequirements(projectId, makeSampleContent());
    assert.equal(manual.created_by, 'user');

    const all = await listRequirementsVersions(projectId);
    assert.equal(all.length, 3);
  } finally {
    globalThis.fetch = originalFetch;
    if (origWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = origWindow;
    }
  }
});

test('backup export/import roundtrip preserves created_by and legacy records without created_by', async () => {
  const projectId = 'proj-req-backup';
  await seedProjectWithOrchestrator(projectId);

  const orchDraft = await createDraftRequirements(projectId, makeSampleContent(), 'orchestrator');
  const userDraft = await createDraftRequirements(projectId, makeSampleContent(), 'user');
  const legacyReq: RequirementRecord = {
    id: `req-legacy-${projectId}`,
    project_id: projectId,
    version: 3,
    status: 'draft',
    content: makeSampleContent(),
    created_at: 300,
    updated_at: 300,
    approved_at: null,
  };
  await db.requirements.put(legacyReq);

  const exported = await exportBackup(false);
  const validated = validateBackupJson(exported.json);
  assert.equal(validated.ok, true);
  if (!validated.ok) return;

  await db.requirements.clear();
  await importBackup(validated.payload);

  const reloadedOrch = await db.requirements.get(orchDraft.id);
  const reloadedUser = await db.requirements.get(userDraft.id);
  const reloadedLegacy = await db.requirements.get(legacyReq.id);

  assert.equal(reloadedOrch?.created_by, 'orchestrator');
  assert.equal(reloadedUser?.created_by, 'user');
  assert.equal(reloadedLegacy?.created_by, undefined);
});

test('RequirementsPage disables Start new draft when locked, passes actor "user", and shows draft origin badges', () => {
  const reqPageSrc = fs.readFileSync(
    path.resolve('client/src/pages/RequirementsPage.tsx'),
    'utf8'
  );
  assert.match(reqPageSrc, /approveRequirementsVersion\(selected\.id,\s*'user'\)/);
  assert.match(reqPageSrc, /Written by Orchestrator/);
  assert.match(reqPageSrc, /Written by you/);
  assert.match(
    reqPageSrc,
    /disabled=\{requirementsLocked\}[\s\S]*?title=\{requirementsLocked \? LOCKED_ACTION_TITLE : undefined\}[\s\S]*?Start new draft/
  );
  assert.match(
    reqPageSrc,
    /disabled=\{requirementsLocked\}[\s\S]*?title=\{requirementsLocked \? LOCKED_ACTION_TITLE : undefined\}[\s\S]*?Generate draft/
  );
  assert.match(
    reqPageSrc,
    /disabled=\{requirementsLocked\}[\s\S]*?title=\{requirementsLocked \? LOCKED_ACTION_TITLE : undefined\}[\s\S]*?Edit draft/
  );
  assert.match(
    reqPageSrc,
    /disabled=\{requirementsLocked\}[\s\S]*?title=\{requirementsLocked \? LOCKED_ACTION_TITLE : undefined\}[\s\S]*?Approve version/
  );

  // Guard the stage5 invariant explicitly as well (includes activateRequirementsVersion)
  const reqSrc = fs.readFileSync(
    path.resolve('client/src/orchestrator/requirements.ts'),
    'utf8'
  );
  assert.equal((reqSrc.match(/await assertRequirementsNotLocked\(/g) ?? []).length, 4);
});

test('chat reply guard detects false approval/lock claims, skips normal guidance, and preserves model text in DB and return value', async () => {
  const approvedV1: RequirementRecord = {
    id: 'req-v1',
    project_id: 'p-guard',
    version: 1,
    status: 'approved',
    content: makeSampleContent(),
    created_at: 100,
    updated_at: 100,
    approved_at: 100,
  };
  const draftV2: RequirementRecord = {
    id: 'req-v2',
    project_id: 'p-guard',
    version: 2,
    status: 'draft',
    content: makeSampleContent(),
    created_at: 200,
    updated_at: 200,
    approved_at: null,
  };

  // Matching false claims
  const shouldTrigger = [
    'I have recorded your approval to lock in the requirements.',
    'I have recorded your approval',
    "I've locked in your requirements, so nothing was lost",
    "I've locked in the requirements for you.",
    'Requirements are now locked.',
    'It is now locked.',
    'They are now approved.',
    'Approval has been recorded.',
    'It has been approved.',
    'It has been locked.',
    'I finalized your requirements.',
    'I registered your approval.',
    'I logged your confirmation.',
    "I've set your requirements.",
    'I saved your confirmation and approved v1.',
    'Your requirements have been updated.',
  ];
  for (const phrase of shouldTrigger) {
    assert.equal(claimsRequirementsApprovalAction(phrase), true, `Expected trigger for: ${phrase}`);
  }

  // Normal informational / negated / non-claiming sentences MUST NOT trigger
  const shouldNotTrigger = [
    'Approval is done in the Requirements tab.',
    'approval is done in the Requirements tab',
    'Requirements are approved only by you in the Requirements tab.',
    'I cannot approve requirements',
    'I cannot approve or lock in your requirements.',
    "I haven't finalized your requirements yet.",
    "I didn't lock in the requirements.",
    'I am unable to approve the draft.',
    'Requirements have not been approved.',
    'You can click Edit draft and Approve version in the Requirements tab.',
    'Nothing was saved yet — use Save draft when ready.',
    'Final Output is set to Markdown.',
    'I have recorded those preferences as unconfirmed assumptions.',
    'If you approve the draft, your requirements are updated for the team.',
  ];
  for (const phrase of shouldNotTrigger) {
    assert.equal(claimsRequirementsApprovalAction(phrase), false, `Did not expect trigger for: ${phrase}`);
  }

  // Appends exact note + state-specific steps without deleting model text
  const guardedApprovedOnly = applyRequirementsApprovalReplyGuard(
    'I have recorded your approval to lock in the requirements.',
    { approvedReq: approvedV1, draftReq: undefined }
  );
  assert.ok(guardedApprovedOnly.startsWith('I have recorded your approval to lock in the requirements.'));
  assert.ok(guardedApprovedOnly.includes(REQUIREMENTS_APPROVAL_GUARD_PREFIX));
  assert.ok(
    guardedApprovedOnly.includes(
      'Start new draft, Edit draft, confirm Final Output and move or confirm assumptions, Save draft, Approve version.'
    )
  );

  const guardedWithDraft = applyRequirementsApprovalReplyGuard("I've locked in.", {
    approvedReq: approvedV1,
    draftReq: draftV2,
  });
  assert.ok(guardedWithDraft.startsWith("I've locked in."));
  assert.ok(guardedWithDraft.includes(REQUIREMENTS_APPROVAL_GUARD_PREFIX));
  assert.ok(guardedWithDraft.includes('Edit draft if needed, then Approve version.'));

  // Integration check via sendOrchestratorMessage (stored in db.messages + returned)
  const projectId = 'proj-reply-guard';
  await seedProjectWithOrchestrator(projectId);
  const v1 = await createDraftRequirements(projectId, makeSampleContent());
  await approveRequirementsVersion(v1.id, 'user');

  const origWindow = (globalThis as { window?: unknown }).window;
  const originalFetch = globalThis.fetch;
  let replyToReturn = 'I have recorded your approval to lock in the requirements.';
  (globalThis as { window?: unknown }).window = globalThis;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: replyToReturn }] } }],
        usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 25 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )) as typeof fetch;

  try {
    const turn1 = await sendOrchestratorMessage(projectId, 'lock in');
    assert.equal(turn1.error, null);
    assert.ok(turn1.assistantMessage);
    assert.ok(
      turn1.assistantMessage!.content.includes(
        'I have recorded your approval to lock in the requirements.'
      )
    );
    assert.ok(turn1.assistantMessage!.content.includes(REQUIREMENTS_APPROVAL_GUARD_PREFIX));
    assert.ok(
      turn1.assistantMessage!.content.includes(
        'Start new draft, Edit draft, confirm Final Output and move or confirm assumptions, Save draft, Approve version.'
      )
    );
    const stored1 = await db.messages.get(turn1.assistantMessage!.id);
    assert.equal(stored1?.content, turn1.assistantMessage!.content);

    // Normal guidance reply does not trigger the guard
    replyToReturn = 'Approval is done in the Requirements tab.';
    const turn2 = await sendOrchestratorMessage(projectId, 'how do I approve?');
    assert.equal(turn2.error, null);
    assert.equal(turn2.assistantMessage?.content, 'Approval is done in the Requirements tab.');
  } finally {
    globalThis.fetch = originalFetch;
    if (origWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = origWindow;
    }
  }
});

test('Requirements banner and Approve dialog warn only when Final Output or assumptions are unconfirmed', () => {
  const unconfirmedContent = makeSampleContent({
    final_output: {
      deliverable: 'Spec',
      structure: 'Outline',
      format: 'Markdown',
      confirmed: false,
    },
    assumptions: ['Assumption 1', 'Assumption 2'],
  });
  const confirmedContent = makeSampleContent({
    final_output: {
      deliverable: 'Spec',
      structure: 'Outline',
      format: 'Markdown',
      confirmed: true,
    },
    assumptions: [],
  });

  // Banner on approved/superseded version with unconfirmed Final Output and 2 assumptions
  assert.equal(
    getUnconfirmedVersionBannerText({ status: 'approved', content: unconfirmedContent }),
    'Final Output and 2 assumption(s) are still unconfirmed. Start new draft to confirm them.'
  );
  assert.equal(
    getUnconfirmedVersionBannerText({ status: 'superseded', content: unconfirmedContent }),
    'Final Output and 2 assumption(s) are still unconfirmed. Start new draft to confirm them.'
  );
  // Single-category unconfirmed
  assert.equal(
    getUnconfirmedVersionBannerText({
      status: 'approved',
      content: { ...confirmedContent, assumptions: ['Only assumption'] },
    }),
    '1 assumption(s) are still unconfirmed. Start new draft to confirm them.'
  );
  assert.equal(
    getUnconfirmedVersionBannerText({
      status: 'approved',
      content: { ...unconfirmedContent, assumptions: [] },
    }),
    'Final Output is still unconfirmed. Start new draft to confirm it.'
  );
  // Hidden when confirmed or when selected version is a draft
  assert.equal(getUnconfirmedVersionBannerText({ status: 'approved', content: confirmedContent }), null);
  assert.equal(getUnconfirmedVersionBannerText({ status: 'draft', content: unconfirmedContent }), null);

  // Approve dialog description includes unconfirmed items + notice only when unconfirmed
  const warnDesc = buildApproveDialogDescription(
    { version: 2, content: unconfirmedContent },
    { version: 1 }
  );
  assert.ok(warnDesc.includes('Final Output and 2 assumption(s)'));
  assert.ok(warnDesc.includes('unconfirmed-requirements notice'));

  const cleanDesc = buildApproveDialogDescription(
    { version: 2, content: confirmedContent },
    { version: 1 }
  );
  assert.equal(cleanDesc.includes('unconfirmed-requirements notice'), false);
  assert.equal(cleanDesc.includes('Unconfirmed in this draft'), false);

  // ConfirmDialog renders the warning line and keeps Approve version action available
  const dialogHtml = renderToStaticMarkup(
    React.createElement(ConfirmDialog, {
      open: true,
      title: 'Approve requirements v2?',
      description: warnDesc,
      confirmLabel: 'Approve version',
      onConfirm: () => {},
      onCancel: () => {},
    })
  );
  assert.ok(dialogHtml.includes('Unconfirmed in this draft: Final Output and 2 assumption(s).'));
  assert.ok(dialogHtml.includes('unconfirmed-requirements notice'));
  assert.ok(dialogHtml.includes('Approve version'));

  // When a draft already exists, banner points to that draft and selects it without cloning
  assert.equal(
    getUnconfirmedVersionBannerText(
      { status: 'approved', content: unconfirmedContent },
      { version: 2 }
    ),
    'Final Output and 2 assumption(s) are still unconfirmed. A draft (v2) is waiting. Open it to confirm them.'
  );
  assert.equal(
    getUnconfirmedVersionBannerText(
      { status: 'approved', content: { ...unconfirmedContent, assumptions: [] } },
      { version: 3 }
    ),
    'Final Output is still unconfirmed. A draft (v3) is waiting. Open it to confirm them.'
  );

  let selectedDraftId: string | null = null;
  let createRevisionCalls = 0;
  const withDraftElement = UnconfirmedVersionBanner({
    selected: { status: 'approved', content: unconfirmedContent },
    draftVersion: { id: 'req-draft-v2', version: 2 },
    creatingRevision: false,
    requirementsLocked: false,
    onSelectDraft: (draftId) => {
      selectedDraftId = draftId;
    },
    onCreateRevision: () => {
      createRevisionCalls += 1;
    },
  });
  assert.ok(withDraftElement);
  const withDraftHtml = renderToStaticMarkup(withDraftElement);
  assert.ok(withDraftHtml.includes('A draft (v2) is waiting. Open it to confirm them.'));
  assert.ok(withDraftHtml.includes('Open draft v2'));
  assert.equal(withDraftHtml.includes('Start new draft'), false);

  // Trigger the rendered button's onClick directly and verify no clone is requested
  const findButton = (node: unknown): { props: { onClick?: () => void } } | null => {
    if (!node || typeof node !== 'object') return null;
    const el = node as { type?: unknown; props?: { children?: unknown; onClick?: () => void } };
    if (el.type === 'button' && el.props) return el as { props: { onClick?: () => void } };
    const children = el.props?.children;
    if (Array.isArray(children)) {
      for (const child of children) {
        const hit = findButton(child);
        if (hit) return hit;
      }
    } else if (children) {
      return findButton(children);
    }
    return null;
  };
  const openDraftBtn = findButton(withDraftElement);
  assert.ok(openDraftBtn?.props.onClick);
  openDraftBtn!.props.onClick!();
  assert.equal(selectedDraftId, 'req-draft-v2');
  assert.equal(createRevisionCalls, 0);

  // RequirementsPage wires banner component, existing-draft handling, and dialog description helper
  const reqPageSrc = fs.readFileSync(
    path.resolve('client/src/pages/RequirementsPage.tsx'),
    'utf8'
  );
  assert.ok(reqPageSrc.includes('getUnconfirmedVersionBannerText(selected, draftVersion)'));
  assert.ok(reqPageSrc.includes('<UnconfirmedVersionBanner'));
  assert.ok(reqPageSrc.includes('buildApproveDialogDescription(selected, approvedVersion)'));
});

