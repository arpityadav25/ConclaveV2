import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { db, interviewGateFiredKey, setSetting, SETTING_KEYS } from '@/db';
import type { AgentRecord, ModelRecord, ProjectRecord, RequirementsContent } from '@/db/types';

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

const { generateRequirementsDraft, sendOrchestratorMessage } = await import('@/orchestrator/chat');
const { buildOrchestratorContext } = await import('@/orchestrator/context');
const { setDraftPermission } = await import('@/orchestrator/draftPermission');
const { listRequirementsVersions } = await import('@/orchestrator/requirements');
const {
  BOILERPLATE_OVERLAP_THRESHOLD,
  INTERVIEW_TOPICS,
  MAX_COVERAGE_BLOCK_CHARS,
  checkDraftThinness,
  computeRequirementsCoverage,
  computeTokenOverlap,
  filterBoilerplateAssumptions,
  formatRequirementsCoverageForContext,
  getUncoveredInterviewTopics,
  userAskedToProceed,
} = await import('@/orchestrator/requirementsLogic');
const {
  DraftThinnessBanner,
  applyAssumptionAction,
  buildThinnessFollowUpPrompt,
} = await import('@/pages/RequirementsPage');
const { loadKeyStore, setAccessToken, setModelKey } = await import('@/vault');

function makeBaseContent(overrides: Partial<RequirementsContent> = {}): RequirementsContent {
  return {
    project_overview: {
      project_name: 'Deep Interview Spec',
      objective: 'Create a clear plan.',
      problem: 'Thin briefs miss important decisions.',
      intended_outcome: 'A grounded, user-confirmed specification.',
    },
    final_output: {
      deliverable: 'Project specification',
      structure: '1,000-1,200 words in 4 sections',
      format: 'Plain text (.txt)',
      confirmed: false,
    },
    functional_requirements: ['Req 1', 'Req 2', 'Req 3'],
    non_functional_requirements: [{ category: 'Style', items: ['Direct, analytical tone'] }],
    constraints: ['No external dependencies'],
    assumptions: [],
    open_questions: [],
    important_decisions: [],
    ...overrides,
  };
}

function makeGeminiResponse(text: string): Response {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: { parts: [{ text }] },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 15 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

async function withMockedFetch<T>(
  handler: (url: string, init?: RequestInit) => Promise<Response>,
  fn: () => Promise<T>
): Promise<T> {
  const origFetch = globalThis.fetch;
  const origWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { origin: 'http://localhost:5173' },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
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

async function seedProject(projectId: string): Promise<void> {
  await db.open();
  await db.settings.put({
    key: SETTING_KEYS.COLLAB_TEST_MODE,
    value: 'false',
    updated_at: 1,
  });
  await loadKeyStore();
  await setAccessToken('test-access-token');

  const modelId = `model-${projectId}`;
  const model: ModelRecord = {
    id: modelId,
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
  await setModelKey(modelId, 'fake-test-key');

  const project: ProjectRecord = {
    id: projectId,
    name: `Project ${projectId}`,
    created_at: 1,
    updated_at: 1,
  };
  await db.projects.put(project);

  const orchestrator: AgentRecord = {
    id: `orch-${projectId}`,
    project_id: projectId,
    kind: 'orchestrator',
    position: 0,
    name: 'Lead Orchestrator',
    primary_tag: null,
    secondary_tags: [],
    model_id: modelId,
    created_at: 1,
    updated_at: 1,
  };
  await db.agents.put(orchestrator);
}

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

test('Part 1: seed files contain interview depth section and tightened agent guideline lines with no duplicates', () => {
  const orchMd = readRepoFile('client/seed/config/orchestrator.md');
  const agentRulesMd = readRepoFile('client/seed/config/agent_rules.md');
  const settingsPage = readRepoFile('client/src/pages/SettingsPage.tsx');

  // orchestrator.md has Interview depth section once
  assert.equal((orchMd.match(/^Interview depth:/gm) ?? []).length, 1);
  for (const snippet of [
    'who the output is for',
    'in scope and out of scope',
    'size of the deliverable',
    'tone or style',
    'included and any to avoid',
    'assumptions to test',
    'sources are handled',
    '"done"',
    'up to three per message',
    'two concrete options',
    'Never record an assumption the user did not state',
  ]) {
    assert.ok(orchMd.toLowerCase().includes(snippet.toLowerCase()), `missing in orchestrator.md: ${snippet}`);
  }

  // agent_rules.md has the 3 requested lines once each
  const line1 =
    '- When you agree with an item, say so by id in one line; do not restate it. If you have nothing new, say so briefly.';
  const line2 =
    '- Raise a concern only if it would change the outcome, and give exactly one concrete fix.';
  const line3 =
    "- Challenge assumptions in the brief once, early. Do not repeat a concern that has been resolved; if an answer did not resolve it, say 'maintained' once and state what is still missing.";

  for (const expectedLine of [line1, line2, line3]) {
    const count = agentRulesMd.split('\n').filter((l) => l.trim() === expectedLine).length;
    assert.equal(count, 1, `expected exactly one copy of: ${expectedLine}`);
  }

  // SettingsPage Reset default uses the seed constants
  assert.match(settingsPage, /setSetting\(SETTING_KEYS\.ORCHESTRATOR_PROMPT,\s*DEFAULT_ORCHESTRATOR_PROMPT\)/);
  assert.match(settingsPage, /setSetting\(SETTING_KEYS\.AGENT_RULES,\s*DEFAULT_AGENT_RULES\)/);
});

test('Part 2: INTERVIEW_TOPICS detection, coverage line ordering, and 600-char cap', () => {
  assert.deepEqual(
    INTERVIEW_TOPICS.map((t) => t.id),
    ['audience', 'scope', 'size', 'tone', 'include_avoid', 'premises', 'sources', 'done']
  );

  // Empty messages/draft -> all 8 uncovered
  assert.equal(getUncoveredInterviewTopics([], null).length, 8);

  // Unstated assumptions and open_questions must NOT count as covered
  const onlyAssumptions = makeBaseContent({
    project_overview: { project_name: 'X', objective: '', problem: '', intended_outcome: '' },
    final_output: { deliverable: '', structure: '', format: '', confirmed: false },
    functional_requirements: [],
    non_functional_requirements: [],
    constraints: [],
    assumptions: ['Audience is executives, 10 minutes, formal tone, scope is MVP'],
    open_questions: ['What sources should we cite?'],
    important_decisions: [],
  });
  assert.equal(getUncoveredInterviewTopics([], onlyAssumptions).length, 8);

  // Specific user messages cover each topic
  const coveredMessages = [
    'Target audience is senior backend engineers.',
    'In scope: caching layer. Out of scope: UI redesign.',
    'Aim for 1,500 words.',
    'Use a direct, technical tone.',
    'Avoid jargon and skip marketing copy.',
    'Constraint: must stay under $500/month budget.',
    'Cite official docs and attached PDF dataset.',
    'Definition of done: passes acceptance criteria.',
  ];
  assert.equal(getUncoveredInterviewTopics(coveredMessages, null).length, 0);

  // parseLengthTarget alone covers size
  const withLengthOnly = makeBaseContent({
    project_overview: { project_name: 'X', objective: '', problem: '', intended_outcome: '' },
    final_output: { deliverable: 'Script', structure: '10-minute video', format: 'txt', confirmed: false },
    functional_requirements: [],
    non_functional_requirements: [],
    constraints: [],
    assumptions: [],
    open_questions: [],
    important_decisions: [],
  });
  assert.equal(
    getUncoveredInterviewTopics([], withLengthOnly).some((t) => t.id === 'size'),
    false
  );

  // Coverage block puts uncovered topics FIRST and stays <= 600 chars
  const cov = computeRequirementsCoverage(makeBaseContent());
  const uncovered = ['audience', 'scope', 'size', 'tone', 'include_avoid', 'premises', 'sources', 'done'];
  const formatted = formatRequirementsCoverageForContext(cov, MAX_COVERAGE_BLOCK_CHARS, uncovered);
  assert.ok(formatted.startsWith('Interview topics not yet covered: audience, scope, size, tone, include_avoid, premises, sources, done'));
  assert.ok(formatted.length <= MAX_COVERAGE_BLOCK_CHARS);

  // Even under a tiny maxChars limit, stays bounded
  const tiny = formatRequirementsCoverageForContext(cov, 120, uncovered);
  assert.ok(tiny.length <= 120);

  // buildOrchestratorContext places uncovered line inside REQUIREMENTS COVERAGE
  const ctx = buildOrchestratorContext({
    orchestratorName: 'Lead',
    orchestratorPrompt: 'Sys.',
    projectName: 'Demo',
    agents: [],
    tagsById: new Map(),
    files: [],
    messages: [
      {
        id: 'u-1',
        project_id: 'p1',
        channel: 'orchestrator',
        author: 'user',
        content: 'Help me plan a talk.',
        round: null,
        model_used: null,
        tokens_in: 0,
        tokens_out: 0,
        created_at: 1,
        attachment_ids: [],
        error: null,
      },
    ],
    latestUserQuery: 'Help me plan a talk.',
    contextWindow: 16_000,
  });
  assert.match(ctx.messages[1].content, /REQUIREMENTS COVERAGE[\s\S]*Interview topics not yet covered:/);
});

test('Part 2: READY_TO_DRAFT gate fires once per project when >= 3 topics uncovered, respects proceed and <3 uncovered, and leaves off/manual unaffected', async () => {
  // 1. Gate fires once in ask mode, appends up to 3 prioritized questions, persists flag, second turn proposes normally
  const pAsk = 'proj-gate-ask';
  await seedProject(pAsk);
  await setDraftPermission(pAsk, 'ask');

  await withMockedFetch(
    async () => makeGeminiResponse('Looks good so far.\nREADY_TO_DRAFT'),
    async () => {
      const t1 = await sendOrchestratorMessage(pAsk, 'Help me plan something.', []);
      assert.equal(t1.error, null);
      assert.ok(t1.assistantMessage);
      assert.equal(t1.assistantMessage!.draft_proposal, null);
      assert.doesNotMatch(t1.assistantMessage!.content, /^READY_TO_DRAFT$/m);
      assert.match(t1.assistantMessage!.content, /Before I draft, I'd like to confirm:/);
      assert.match(t1.assistantMessage!.content, /length, duration, or size/i);
      assert.match(t1.assistantMessage!.content, /in scope and out of scope/i);
      assert.match(t1.assistantMessage!.content, /target audience/i);
      const savedFlag = await db.settings.get(interviewGateFiredKey(pAsk));
      assert.equal(savedFlag?.value, '1');

      // Second turn: gate already fired, so READY_TO_DRAFT creates pending proposal
      const t2 = await sendOrchestratorMessage(pAsk, 'Thanks, ready now.', []);
      assert.equal(t2.assistantMessage?.draft_proposal, 'pending');
      assert.doesNotMatch(t2.assistantMessage!.content, /Before I draft, I'd like to confirm:/);
      assert.doesNotMatch(t2.assistantMessage!.content, /^READY_TO_DRAFT$/m);
    }
  );

  // 2. Does NOT fire when user asked to proceed
  assert.equal(userAskedToProceed(['Just draft it now']), true);
  assert.equal(userAskedToProceed(['Let us go ahead']), true);
  assert.equal(userAskedToProceed(['Can we talk about features?']), false);

  const pProceed = 'proj-gate-proceed';
  await seedProject(pProceed);
  await setDraftPermission(pProceed, 'ask');
  await withMockedFetch(
    async () => makeGeminiResponse('Drafting now.\nREADY_TO_DRAFT'),
    async () => {
      const t = await sendOrchestratorMessage(pProceed, 'Just draft it please.', []);
      assert.equal(t.assistantMessage?.draft_proposal, 'pending');
      assert.doesNotMatch(t.assistantMessage!.content, /Before I draft/);
    }
  );

  // 3. Does NOT fire when < 3 topics uncovered
  const pCovered = 'proj-gate-covered';
  await seedProject(pCovered);
  await setDraftPermission(pCovered, 'ask');
  await withMockedFetch(
    async () => makeGeminiResponse('All covered.\nREADY_TO_DRAFT'),
    async () => {
      const t = await sendOrchestratorMessage(
        pCovered,
        'Audience is developers. In scope: API only. Length is 800 words. Tone is technical. Avoid fluff. Cite official docs.',
        []
      );
      assert.equal(t.assistantMessage?.draft_proposal, 'pending');
      assert.doesNotMatch(t.assistantMessage!.content, /Before I draft/);
    }
  );

  // 4. Off mode never proposes and still strips READY_TO_DRAFT (gate does not trigger)
  const pOff = 'proj-gate-off';
  await seedProject(pOff);
  await setDraftPermission(pOff, 'off');
  await withMockedFetch(
    async () => makeGeminiResponse('Sure.\nREADY_TO_DRAFT'),
    async () => {
      const t = await sendOrchestratorMessage(pOff, 'Plan a project.', []);
      assert.equal(t.assistantMessage?.draft_proposal, null);
      assert.equal(t.assistantMessage?.content, 'Sure.');
      assert.equal((await db.settings.get(interviewGateFiredKey(pOff))) ?? null, null);
    }
  );

  // 5. Manual generateRequirementsDraft works regardless of gate not having fired
  const pManual = 'proj-gate-manual';
  await seedProject(pManual);
  await db.messages.put({
    id: 'm-man-1',
    project_id: pManual,
    channel: 'orchestrator',
    author: 'user',
    content: 'Write a quick outline.',
    round: null,
    model_used: null,
    tokens_in: 0,
    tokens_out: 0,
    created_at: Date.now(),
    attachment_ids: [],
    error: null,
  });
  await withMockedFetch(
    async () => makeGeminiResponse(JSON.stringify(makeBaseContent())),
    async () => {
      const res = await generateRequirementsDraft(pManual);
      assert.equal(res.error, null);
      assert.ok(res.draft);
    }
  );
  assert.equal((await listRequirementsVersions(pManual)).length, 1);
});

test('Part 3: boilerplate assumptions filter moves unstated defaults to open_questions and keeps grounded ones', async () => {
  const unstated = 'No strict external deadlines or specific proprietary source requirements';
  const grounded = 'User requested no strict external deadlines for the launch';
  const content = makeBaseContent({
    assumptions: [unstated, 'Custom domain will be configured manually'],
    open_questions: [],
  });

  // Unstated -> moved to open_questions
  const filtered = filterBoilerplateAssumptions(content, ['Build a dashboard for weekly metrics.']);
  assert.deepEqual(filtered.removed, [unstated]);
  assert.deepEqual(filtered.content.assumptions, ['Custom domain will be configured manually']);
  assert.ok(
    filtered.content.open_questions.includes(
      `Default assumption removed: ${unstated}. Please confirm or state it.`
    )
  );

  // Grounded in user messages -> kept
  const kept = filterBoilerplateAssumptions(
    makeBaseContent({ assumptions: [grounded] }),
    ['We have no strict external deadlines for this project.']
  );
  assert.deepEqual(kept.removed, []);
  assert.deepEqual(kept.content.assumptions, [grounded]);

  // End-to-end: generateRequirementsDraft prompt forbids default/boilerplate assumptions and applies filter
  const pId = 'proj-part3-filter';
  await seedProject(pId);
  await setSetting(interviewGateFiredKey(pId), '1');
  await db.messages.put({
    id: 'm-p3-1',
    project_id: pId,
    channel: 'orchestrator',
    author: 'user',
    content: 'Create an onboarding checklist for new hires.',
    round: null,
    model_used: null,
    tokens_in: 0,
    tokens_out: 0,
    created_at: Date.now(),
    attachment_ids: [],
    error: null,
  });

  let capturedPrompt = '';
  await withMockedFetch(
    async (_url, init) => {
      capturedPrompt = String(init?.body ?? '');
      return makeGeminiResponse(
        JSON.stringify(makeBaseContent({ assumptions: [unstated] }))
      );
    },
    async () => {
      const res = await generateRequirementsDraft(pId);
      assert.equal(res.error, null);
      assert.ok(res.draft);
      assert.deepEqual(res.draft!.content.assumptions, []);
      assert.ok(
        res.draft!.content.open_questions.includes(
          `Default assumption removed: ${unstated}. Please confirm or state it.`
        )
      );
    }
  );
  assert.match(capturedPrompt, /default\/boilerplate assumptions/i);
  assert.match(capturedPrompt, /you decide/i);
});

test('Part 4: checkDraftThinness, DraftThinnessBanner, assumption actions, overlap badge, and approved read-only contract', () => {
  // Full document draft -> no flags
  assert.deepEqual(checkDraftThinness(makeBaseContent(), 'document'), []);

  // Thin document draft -> all 5 flags
  const thin = makeBaseContent({
    functional_requirements: ['Only one'],
    final_output: { deliverable: 'Report', structure: 'Intro and summary', format: 'PDF', confirmed: false },
    non_functional_requirements: [],
    constraints: [],
    assumptions: ['A1', 'A2', 'A3'],
    important_decisions: [],
    project_overview: {
      project_name: 'Thin',
      objective: 'Help users.',
      problem: 'Needs work.',
      intended_outcome: 'Good result.',
    },
  });
  const docFlags = checkDraftThinness(thin, 'document');
  assert.deepEqual(
    docFlags.map((f) => f.id),
    ['functional_requirements', 'length_target', 'tone_style', 'assumptions', 'premises_constraints']
  );

  // software_build skips length_target
  const swFlags = checkDraftThinness(thin, 'software_build');
  assert.equal(
    swFlags.some((f) => f.id === 'length_target'),
    false
  );

  // DraftThinnessBanner renders non-blocking message and button when flags exist, empty otherwise
  assert.equal(
    renderToStaticMarkup(
      React.createElement(DraftThinnessBanner, {
        flags: [],
        busy: false,
        onAskOrchestrator: () => {},
      })
    ),
    ''
  );
  const bannerHtml = renderToStaticMarkup(
    React.createElement(DraftThinnessBanner, {
      flags: docFlags.slice(0, 2),
      busy: false,
      onAskOrchestrator: () => {},
    })
  );
  assert.match(bannerHtml, /This draft looks thin:/);
  assert.match(bannerHtml, /fewer than 3 functional requirements/);
  assert.match(bannerHtml, /no length or size target/);
  assert.match(bannerHtml, /Ask the Orchestrator to cover these/);

  const prompt = buildThinnessFollowUpPrompt(docFlags.slice(0, 2));
  assert.match(prompt, /fewer than 3 functional requirements/);
  assert.match(prompt, /no length or size target/);

  // Assumption actions
  const withAssumptions = makeBaseContent({
    assumptions: ['Keep it under 10 minutes', 'Include a summary table', 'No live demos'],
  });
  const afterConfirm = applyAssumptionAction(withAssumptions, 0, 'confirm');
  assert.deepEqual(afterConfirm.assumptions, ['Include a summary table', 'No live demos']);
  assert.ok(
    afterConfirm.important_decisions.includes('Confirmed by you: Keep it under 10 minutes')
  );
  const afterMove = applyAssumptionAction(afterConfirm, 0, 'move_to_questions');
  assert.deepEqual(afterMove.assumptions, ['No live demos']);
  assert.ok(afterMove.open_questions.includes('Include a summary table'));
  const afterDelete = applyAssumptionAction(afterMove, 0, 'delete');
  assert.deepEqual(afterDelete.assumptions, []);

  // Overlap badge threshold
  assert.ok(
    computeTokenOverlap(
      'Assume French localization for enterprise customers',
      'We are building a CLI tool in English for solo developers'
    ) < BOILERPLATE_OVERLAP_THRESHOLD
  );
  assert.ok(
    computeTokenOverlap(
      'Include French localization for enterprise customers',
      'Target enterprise customers who need French localization'
    ) >= BOILERPLATE_OVERLAP_THRESHOLD
  );

  // RequirementsPage contract: thinness banner & assumption controls gated on selected.status === 'draft'
  const pageSrc = readRepoFile('client/src/pages/RequirementsPage.tsx');
  assert.match(pageSrc, /selected\.status === 'draft' && \(\s*<DraftThinnessBanner/);
  assert.match(pageSrc, /selected\.status === 'draft' \? \(/);
  assert.match(pageSrc, /not found in your messages/);
  assert.match(pageSrc, /Move to open questions/);
  assert.match(pageSrc, /value=\{editAssumptions\}/);
});
