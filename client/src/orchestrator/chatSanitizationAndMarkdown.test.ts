import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { db, SETTING_KEYS } from '@/db';
import type {
  AgentRecord,
  CollabRunRecord,
  FinalOutputRecord,
  LedgerItemRecord,
  MessageRecord,
  ModelRecord,
  ProjectRecord,
  RequirementRecord,
  RoundRecord,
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
  NO_SCAFFOLDING_OUTPUT_RULE,
  UNTRUSTED_DATA_INSTRUCTION,
  CHAT_MESSAGE_ORCHESTRATOR_LABEL,
  sanitizeModelOutput,
} = await import('@/engine/untrusted');
const { sendOrchestratorMessage, updateRollingSummary } = await import('@/orchestrator/chat');
const { generateSingleFinalOutputPart } = await import('@/engine/finalOutputPipeline');
const {
  parseAndValidateAgentTurn,
  parseAndValidateOrchestratorUpdate,
} = await import('@/engine/validation');
const { validateRequirementsContent } = await import('@/orchestrator/requirementsLogic');
const {
  formatConsolidatedPromptMarkdown,
  formatFullResultMarkdown,
  buildStructuredExportJson,
} = await import('@/engine/finalOutputLogic');
const {
  formatDiscussionPlainText,
  formatFinalPlanSectionPlainText,
  formatLedgerPlainText,
  formatOrchestratorChatPlainText,
  formatRequirementsPlainText,
  formatSummaryPlainText,
} = await import('@/utils/textExportFormatters');
const {
  buildFullVersionExportDocument,
  buildSectionExportDocument,
  generateDocxExport,
  generatePdfExport,
  parseMarkdownToBlocks,
} = await import('@/utils/documentExport');
const { MarkdownContent, getSafeLinkUrl } = await import('@/components/MarkdownContent');
const { RollingSummaryTab } = await import('@/pages/collaboration/RollingSummaryTab');
const { AgentDiscussionTab } = await import('@/pages/collaboration/AgentDiscussionTab');
const { LedgerTab } = await import('@/pages/collaboration/LedgerTab');
const { FinalOutputTab } = await import('@/pages/collaboration/FinalOutputTab');

async function seedTestProject(projectId: string) {
  await db.open();
  await db.settings.put({
    key: SETTING_KEYS.COLLAB_TEST_MODE,
    value: 'false',
    updated_at: 1,
  });
  await loadKeyStore();
  await setAccessToken('test-access-token');

  const model: ModelRecord = {
    id: 'm-gemini',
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
    name: 'Sanitization Project',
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

  await db.project_files.put({
    id: `file-${projectId}`,
    project_id: projectId,
    filename: 'brief.txt',
    mime_type: 'text/plain',
    size: 40,
    scope: 'project',
    extraction_status: 'ready',
    extraction_error: null,
    extracted_text: 'External uploaded brief content.',
    truncated: false,
    file_data: null,
    created_at: 1,
    updated_at: 1,
  });

  return { model, project, orch };
}

test('Orchestrator chat sends clean role-based history, keeps files wrapped, and sanitizes replies before saving', async () => {
  const projectId = `proj-chat-clean-${Date.now()}`;
  await seedTestProject(projectId);

  // Seed prior clean history + one legacy contaminated message
  await db.messages.bulkPut([
    {
      id: `${projectId}-u1`,
      project_id: projectId,
      channel: 'orchestrator',
      author: 'user',
      content: 'First user question',
      round: null,
      model_used: null,
      tokens_in: 0,
      tokens_out: 0,
      created_at: 100,
      attachment_ids: [],
    },
    {
      id: `${projectId}-a1`,
      project_id: projectId,
      channel: 'orchestrator',
      author: 'orchestrator',
      content: `# ${CHAT_MESSAGE_ORCHESTRATOR_LABEL}\n${UNTRUSTED_DATA_INSTRUCTION}\n<untrusted_data id="olddeadbeef">\nFirst clean answer.\n</untrusted_data id="olddeadbeef">`,
      round: null,
      model_used: 'gemini-3.5-flash-lite',
      tokens_in: 10,
      tokens_out: 10,
      created_at: 200,
      attachment_ids: [],
    },
  ]);

  interface CapturedGeminiPayload {
    systemInstruction?: { parts?: Array<{ text?: string }> };
    contents?: Array<{ role?: string; parts?: Array<{ text?: string }> }>;
  }
  const capturedPayloads: CapturedGeminiPayload[] = [];

  const origWindow = (globalThis as { window?: unknown }).window;
  const originalFetch = globalThis.fetch;
  (globalThis as { window?: unknown }).window = globalThis;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const outer = JSON.parse(String(init?.body ?? '{}')) as { body?: CapturedGeminiPayload } & CapturedGeminiPayload;
    capturedPayloads.push(outer.body ?? outer);
    const leakedModelReply = [
      `# ${CHAT_MESSAGE_ORCHESTRATOR_LABEL}`,
      UNTRUSTED_DATA_INSTRUCTION,
      '<untrusted_data id="440263f4585c4046">',
      'Here is the **cleaned** plan:',
      '',
      '- Item one',
      '- Item two',
      '</untrusted_data id="440263f4585c4046">',
    ].join('\n');
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: leakedModelReply }] } }],
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 25 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const res = await sendOrchestratorMessage(projectId, 'What did we agree?');
    assert.equal(res.error, null);
    assert.ok(res.assistantMessage);

    // Saved assistant message is stripped of scaffolding before saving to Dexie
    assert.equal(
      res.assistantMessage.content,
      'Here is the **cleaned** plan:\n\n- Item one\n- Item two'
    );
    assert.equal(res.assistantMessage.content.includes(CHAT_MESSAGE_ORCHESTRATOR_LABEL), false);
    assert.equal(res.assistantMessage.content.includes('<untrusted_data'), false);

    // Provider request system instruction contains the anti-scaffolding rule
    assert.equal(capturedPayloads.length, 1);
    const capturedBody = capturedPayloads[0];
    const sysText = capturedBody.systemInstruction?.parts?.[0]?.text ?? '';
    assert.ok(sysText.includes(NO_SCAFFOLDING_OUTPUT_RULE));

    const contents = capturedBody.contents ?? [];
    // contents[0]: user context record block (Run status + uploaded file still wrapped!)
    assert.equal(contents[0]?.role, 'user');
    const contextText = contents[0]?.parts?.[0]?.text ?? '';
    assert.match(contextText, /<untrusted_data id="[0-9a-f]+">/);
    assert.ok(contextText.includes('External uploaded brief content.'));

    // Subsequent turns are clean role-based messages (user -> model -> user) without headers/tags
    const historyTurns = contents.slice(1);
    assert.equal(historyTurns[0]?.role, 'user');
    assert.equal(historyTurns[0]?.parts?.[0]?.text, 'First user question');
    assert.equal(historyTurns[1]?.role, 'model');
    assert.equal(historyTurns[1]?.parts?.[0]?.text, 'First clean answer.');
    assert.equal(historyTurns[2]?.role, 'user');
    assert.equal(historyTurns[2]?.parts?.[0]?.text, 'What did we agree?');
    for (const turn of historyTurns) {
      const t = turn.parts?.[0]?.text ?? '';
      assert.equal(t.includes('<untrusted_data'), false);
      assert.equal(t.includes(CHAT_MESSAGE_ORCHESTRATOR_LABEL), false);
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (origWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = origWindow;
    }
  }
});

test('Rolling summary, requirements validation, agent/ledger validation, and final output pipeline strip leaked scaffolding before save', async () => {
  const projectId = `proj-pipeline-clean-${Date.now()}`;
  const { orch, model } = await seedTestProject(projectId);

  // Add enough messages for updateRollingSummary
  const msgs: MessageRecord[] = Array.from({ length: 8 }, (_, idx) => ({
    id: `${projectId}-m-${idx}`,
    project_id: projectId,
    channel: 'orchestrator',
    author: idx % 2 === 0 ? 'user' : 'orchestrator',
    content: `Turn ${idx}`,
    round: null,
    model_used: idx % 2 === 0 ? null : model.display_name,
    tokens_in: 0,
    tokens_out: 0,
    created_at: 100 + idx,
    attachment_ids: [],
  }));
  await db.messages.bulkPut(msgs);

  const origWindow = (globalThis as { window?: unknown }).window;
  const originalFetch = globalThis.fetch;
  (globalThis as { window?: unknown }).window = globalThis;
  globalThis.fetch = (async () => {
    const leakedSummary = `# ${CHAT_MESSAGE_ORCHESTRATOR_LABEL}\n${UNTRUSTED_DATA_INSTRUCTION}\n<untrusted_data id="9999">\nClean rolling summary.\n</untrusted_data id="9999">`;
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: leakedSummary }] } }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 15 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const sumRes = await updateRollingSummary(projectId, { keepRecentCount: 2 });
    assert.equal(sumRes.error, null);
    assert.equal(sumRes.summary?.summary, 'Clean rolling summary.');
  } finally {
    globalThis.fetch = originalFetch;
    if (origWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = origWindow;
    }
  }

  // Validation: requirements, agent turn, ledger update
  const reqVal = validateRequirementsContent({
    project_overview: {
      project_name: `<untrusted_data id="1">Clean Name</untrusted_data id="1">`,
      objective: `# ${CHAT_MESSAGE_ORCHESTRATOR_LABEL}\n${UNTRUSTED_DATA_INSTRUCTION}\nBuild X`,
      problem: 'Problem Y',
      intended_outcome: 'Outcome Z',
    },
    final_output: {
      deliverable: `<untrusted_data id="2">Script</untrusted_data id="2">`,
      structure: 'Three acts',
      format: 'Word',
      confirmed: true,
    },
    functional_requirements: ['<untrusted_data id="3">Feature 1</untrusted_data id="3">'],
  });
  assert.equal(reqVal.ok, true);
  if (reqVal.ok) {
    assert.equal(reqVal.content.project_overview.project_name, 'Clean Name');
    assert.equal(reqVal.content.project_overview.objective, 'Build X');
    assert.equal(reqVal.content.final_output?.deliverable, 'Script');
    assert.deepEqual(reqVal.content.functional_requirements, ['Feature 1']);
  }

  const agentTurn = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [{ ref: 'P-001', note: '<untrusted_data id="a1">Agree note</untrusted_data id="a1">' }],
      objections: [
        {
          target: 'P-001',
          text: `# ${CHAT_MESSAGE_ORCHESTRATOR_LABEL}\n<untrusted_data id="o1">Risk</untrusted_data id="o1">`,
          severity: 'medium',
          evidence: 'Evidence body',
          fix: 'Fix body',
          repeats: null,
        },
      ],
      proposals: [{ text: 'Proposal text', rationale: '<untrusted_data id="p1">Rationale</untrusted_data id="p1">', revises: null }],
      position_changes: [],
    })
  );
  assert.equal(agentTurn.ok, true);
  if (agentTurn.ok) {
    assert.equal(agentTurn.output.agreements[0].note, 'Agree note');
    assert.equal(agentTurn.output.objections[0].text, 'Risk');
    assert.equal(agentTurn.output.proposals[0].rationale, 'Rationale');
  }

  const ledgerUpdate = parseAndValidateOrchestratorUpdate(
    JSON.stringify({
      ledger_operations: [
        {
          op: 'create',
          type: 'decision',
          text: `<untrusted_data id="d1">Decided scope</untrusted_data id="d1">`,
          severity: null,
          author: 'orchestrator',
          target: null,
          evidence: null,
          fix: null,
          matches: null,
        },
      ],
      rolling_summary: `# ${CHAT_MESSAGE_ORCHESTRATOR_LABEL}\n${UNTRUSTED_DATA_INSTRUCTION}\n<untrusted_data id="r1">\nRound wrapped.\n</untrusted_data id="r1">`,
    }),
    []
  );
  assert.equal(ledgerUpdate.ok, true);
  if (ledgerUpdate.ok) {
    assert.equal(ledgerUpdate.rollingSummary, 'Round wrapped.');
    assert.equal(ledgerUpdate.operations[0].op, 'create');
    if (ledgerUpdate.operations[0].op === 'create') {
      assert.equal(ledgerUpdate.operations[0].text, 'Decided scope');
    }
  }

  // Final output pipeline sanitizes before returning
  const runState: CollabRunRecord = {
    project_id: projectId,
    status: 'ended',
    max_rounds: 3,
    current_round: 1,
    current_agent_id: null,
    current_agent_name: null,
    end_reason: 'early_exit',
    end_explanation: 'Done',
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
    started_at: 1,
    ended_at: 2,
    updated_at: 2,
  };
  const partRes = await generateSingleFinalOutputPart({
    projectName: 'Sanitization Project',
    orchestrator: orch,
    orchestratorModel: model,
    orchestratorPrompt: 'Prompt',
    approvedReq: null,
    ledger: [],
    rounds: [],
    runState,
    testMode: false,
    part: 'architecture',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [model],
        invokeModel: async () => ({
          text: `# ${CHAT_MESSAGE_ORCHESTRATOR_LABEL}\n${UNTRUSTED_DATA_INSTRUCTION}\n<untrusted_data id="fo1">\n# Final Architecture\n- Step 1\n</untrusted_data id="fo1">`,
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          modelId: model.id,
          modelDisplayName: model.display_name,
          latencyMs: 5,
          error: null,
        }),
      },
    },
  });
  assert.equal(partRes.ok, true);
  if (partRes.ok) {
    assert.equal(partRes.text, '# Final Architecture\n- Step 1');
  }
});

test('MarkdownContent renders safe rich formatting and blocks script, raw HTML, and dangerous links', () => {
  const md = [
    `# ${CHAT_MESSAGE_ORCHESTRATOR_LABEL}`,
    UNTRUSTED_DATA_INSTRUCTION,
    '<untrusted_data id="legacy999">',
    '## Summary Heading',
    '',
    'This has **bold text**, __also bold__, *italic text*, _also italic_, `inline_code`, and snake_case_identifier.',
    '',
    '- First bullet',
    '- Second bullet',
    '',
    '1. First step',
    '2. Second step',
    '',
    '```ts',
    'const x = 1;',
    '```',
    '',
    '[Safe Docs](https://example.com/docs)',
    '[Bad JS](javascript:alert(1))',
    '[Bad Data](data:text/html,<script>alert(1)</script>)',
    '<script>alert(1)</script>',
    '<img src="x" onerror="alert(1)">',
    '</untrusted_data id="legacy999">',
  ].join('\n');

  const html = renderToStaticMarkup(React.createElement(MarkdownContent, { text: md }));

  // Scaffolding stripped from legacy content
  assert.equal(html.includes(CHAT_MESSAGE_ORCHESTRATOR_LABEL), false);
  assert.equal(html.includes(UNTRUSTED_DATA_INSTRUCTION), false);
  assert.equal(html.includes('untrusted_data'), false);

  // Formatting rendered as real HTML tags
  assert.ok(html.includes('<h2'));
  assert.ok(html.includes('<strong'));
  assert.ok(html.includes('<em'));
  assert.ok(html.includes('<code'));
  assert.ok(html.includes('<pre'));
  assert.ok(html.includes('<ul'));
  assert.ok(html.includes('<ol'));
  assert.ok(html.includes('href="https://example.com/docs"'));
  assert.ok(html.includes('rel="noopener noreferrer"'));
  // Snake case identifiers stay intact and un-italicized
  assert.ok(html.includes('snake_case_identifier'));

  // Raw HTML, <script>, and unsafe protocols are neutralized/escaped
  assert.equal(html.includes('<script'), false);
  assert.equal(html.includes('<img'), false);
  assert.equal(html.includes('href="javascript:'), false);
  assert.equal(html.includes('href="data:'), false);
  assert.ok(html.includes('Bad JS'));

  // URL validator checks
  assert.equal(getSafeLinkUrl('https://example.com/a'), 'https://example.com/a');
  assert.equal(getSafeLinkUrl('mailto:team@example.com'), 'mailto:team@example.com');
  assert.equal(getSafeLinkUrl('javascript:alert(1)'), null);
  assert.equal(getSafeLinkUrl('java\nscript:alert(1)'), null);
  assert.equal(getSafeLinkUrl('data:text/html,hi'), null);
});

test('Render-time safety net cleans contaminated UI views and all export formats (.txt, .md, .json, .docx, .pdf)', async () => {
  const contaminated = (body: string) =>
    `# ${CHAT_MESSAGE_ORCHESTRATOR_LABEL}\n${UNTRUSTED_DATA_INSTRUCTION}\n<untrusted_data id="old123">\n${body}\n</untrusted_data id="old123">`;

  const msg: MessageRecord = {
    id: 'msg-1',
    project_id: 'p1',
    channel: 'agent_discussion',
    author: 'agent',
    author_name: 'Critic',
    author_primary_tag: 'Risk',
    content: contaminated('**Clean discussion** body'),
    round: 1,
    model_used: 'm1',
    tokens_in: 10,
    tokens_out: 10,
    created_at: 1000,
    attachment_ids: [],
  };
  const chatMsg: MessageRecord = {
    ...msg,
    channel: 'orchestrator',
    author: 'orchestrator',
    content: contaminated('**Bold answer** here'),
  };
  const round: RoundRecord = {
    id: 'p1:r1',
    project_id: 'p1',
    number: 1,
    summary: contaminated('Round 1 **summary** outcome.'),
    outcome: 'early_exit',
    status: 'complete',
    step: 'complete',
    end_reason: 'early_exit',
    max_rounds: 3,
    skipped_agents: [],
    next_agent_position: 1,
    agent_outputs: [],
    started_at: 100,
    completed_at: 200,
  };
  const ledgerItem: LedgerItemRecord = {
    id: 'D-001',
    project_id: 'p1',
    type: 'decision',
    text: contaminated('Decision **confirmed**.'),
    author_agent: 'orch',
    author_name: 'Orchestrator',
    round: 1,
    severity: null,
    status: 'active',
    created_at: 150,
    updated_round: 1,
  };
  const finalOut: FinalOutputRecord = {
    id: 'fo-1',
    project_id: 'p1',
    version: 1,
    mode: 'document',
    architecture: contaminated('# Deliverable Title\n\nThis has **bold** text.'),
    unresolved_tradeoffs: contaminated('- Open point'),
    development_prompt: contaminated('- Creator note'),
    created_at: 300,
    edited_at: null,
    status: 'complete',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'complete',
    },
    source: {
      mode: 'document',
      end_reason: 'early_exit',
      rounds: 1,
      ledger_counts: { by_type: { decision: 1, objection: 0, open_issue: 0, proposal: 0 }, by_status: { active: 1 }, total: 1 },
      models_used: { architecture: 'm1' },
      unresolved_ids: [],
    },
  };
  const reqRecord: RequirementRecord = {
    id: 'req-1',
    project_id: 'p1',
    version: 1,
    status: 'approved',
    created_at: 100,
    updated_at: 100,
    approved_at: 100,
    content: {
      project_overview: {
        project_name: contaminated('Clean Demo'),
        objective: 'Goal',
        problem: 'Problem',
        intended_outcome: 'Outcome',
      },
      functional_requirements: [contaminated('**Core** requirement')],
      non_functional_requirements: [],
      constraints: [],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
  };

  // UI tabs strip leaked scaffolding at render time without Dexie migration
  const summaryHtml = renderToStaticMarkup(
    React.createElement(RollingSummaryTab, {
      projectName: 'Demo',
      latestSummaryRound: round,
      rounds: [round],
    })
  );
  const discussionHtml = renderToStaticMarkup(
    React.createElement(AgentDiscussionTab, {
      projectName: 'Demo',
      allMessages: [msg],
      loading: false,
      discRoundFilter: 'all',
      onRoundFilterChange: () => {},
      discAgentFilter: 'all',
      onAgentFilterChange: () => {},
      roundNumbers: [1],
      discussionAuthors: ['Critic'],
      groupedMessages: [{ key: 'r1', label: 'Round 1', items: [msg] }],
      roundOutputLookup: new Map(),
      expandedRawIds: new Set<string>(),
      onToggleRaw: () => {},
    })
  );
  const ledgerHtml = renderToStaticMarkup(
    React.createElement(LedgerTab, {
      projectName: 'Demo',
      allLedger: [ledgerItem],
      ledgerTypeFilter: 'all',
      onTypeFilterChange: () => {},
      ledgerStatusFilter: 'all',
      onStatusFilterChange: () => {},
      ledgerSeverityFilter: 'all',
      onSeverityFilterChange: () => {},
      ledgerRoundFilter: 'all',
      onRoundFilterChange: () => {},
      ledgerAuthorFilter: 'all',
      onAuthorFilterChange: () => {},
      ledgerStatuses: ['active'],
      roundNumbers: [1],
      ledgerAuthors: ['Orchestrator'],
      filteredLedger: [ledgerItem],
      selectedLedgerId: 'D-001',
      onSelectLedgerId: () => {},
      selectedLedgerItem: ledgerItem,
      relatedLedgerItems: [],
    })
  );
  const finalHtml = renderToStaticMarkup(
    React.createElement(FinalOutputTab, {
      projectId: 'p1',
      projectName: 'Demo',
      runState: null,
      ledger: [ledgerItem],
      rounds: [round],
      modelSwaps: [],
      outputs: [finalOut],
      approvedReq: reqRecord,
      collabTestMode: false,
      hasOrchestratorModel: true,
      onRefresh: async () => {},
    })
  );

  for (const html of [summaryHtml, discussionHtml, ledgerHtml, finalHtml]) {
    assert.equal(html.includes(CHAT_MESSAGE_ORCHESTRATOR_LABEL), false);
    assert.equal(html.includes(UNTRUSTED_DATA_INSTRUCTION), false);
    assert.equal(html.includes('untrusted_data'), false);
    assert.ok(html.includes('<strong'));
  }

  // Plain text exports strip scaffolding AND markdown cleanly
  const chatTxt = formatOrchestratorChatPlainText('Demo', [chatMsg], new Map());
  const discTxt = formatDiscussionPlainText('Demo', [{ key: 'r1', label: 'Round 1', items: [msg] }], new Map());
  const ledgerTxt = formatLedgerPlainText('Demo', [ledgerItem]);
  const summaryTxt = formatSummaryPlainText('Demo', [round]);
  const reqTxt = formatRequirementsPlainText('Demo', reqRecord);
  const planTxt = formatFinalPlanSectionPlainText('Demo', finalOut, 'architecture');

  for (const txt of [chatTxt, discTxt, ledgerTxt, summaryTxt, reqTxt, planTxt]) {
    assert.equal(txt.includes(CHAT_MESSAGE_ORCHESTRATOR_LABEL), false);
    assert.equal(txt.includes(UNTRUSTED_DATA_INSTRUCTION), false);
    assert.equal(txt.includes('untrusted_data'), false);
    assert.equal(txt.includes('**'), false);
  }
  assert.ok(chatTxt.includes('Bold answer here'));
  assert.ok(reqTxt.includes('Core requirement'));
  assert.ok(planTxt.includes('This has bold text.'));

  // Markdown & JSON exports contain zero scaffolding
  const fullMd = formatFullResultMarkdown('Demo', finalOut);
  const promptMd = formatConsolidatedPromptMarkdown(finalOut);
  const jsonExport = buildStructuredExportJson('Demo', finalOut, [], [round], []);
  for (const exp of [fullMd, promptMd, jsonExport]) {
    assert.equal(exp.includes(CHAT_MESSAGE_ORCHESTRATOR_LABEL), false);
    assert.equal(exp.includes(UNTRUSTED_DATA_INSTRUCTION), false);
    assert.equal(exp.includes('untrusted_data'), false);
  }

  // .docx and .pdf export payloads strip scaffolding
  const sectionDoc = buildSectionExportDocument('Demo', finalOut, 'architecture', '2026-06-01');
  const fullDoc = buildFullVersionExportDocument('Demo', finalOut, '2026-06-01');
  assert.ok(sectionDoc && fullDoc);
  assert.equal(sectionDoc.sections[0].bodyMarkdown.includes('untrusted_data'), false);
  assert.equal(fullDoc.sections[0].bodyMarkdown.includes('untrusted_data'), false);

  const parsedBlocks = parseMarkdownToBlocks(finalOut.architecture);
  assert.equal(parsedBlocks[0].kind, 'heading');
  assert.equal(parsedBlocks[0].kind === 'heading' ? parsedBlocks[0].text : '', 'Deliverable Title');

  const docxRes = await generateDocxExport(fullDoc);
  const pdfRes = await generatePdfExport(fullDoc);
  assert.ok(docxRes.bytes.byteLength > 1000);
  assert.ok(pdfRes.bytes.byteLength > 1000);
});

test('MarkdownContent and documentExport preserve balanced-paren URLs and heading hashes like C#', () => {
  const md = [
    '### C#',
    '## Closing Hashes ##',
    'See [Newton](https://en.wikipedia.org/wiki/Newton%27s_laws_(physics)) for details.',
  ].join('\n');

  const html = renderToStaticMarkup(React.createElement(MarkdownContent, { text: md }));
  assert.ok(html.includes('>C#</h3>'), `Expected C# heading to stay intact, got: ${html}`);
  assert.ok(
    html.includes('>Closing Hashes</h2>'),
    `Expected whitespace-separated closing hashes to be stripped, got: ${html}`
  );
  assert.ok(
    html.includes('href="https://en.wikipedia.org/wiki/Newton%27s_laws_(physics)"'),
    `Expected balanced-paren URL to stay intact, got: ${html}`
  );

  const blocks = parseMarkdownToBlocks('See [Newton](https://en.wikipedia.org/wiki/Newton%27s_laws_(physics)) for details.');
  assert.equal(blocks[0]?.kind, 'paragraph');
  if (blocks[0]?.kind === 'paragraph') {
    assert.equal(
      blocks[0].text,
      'See Newton (https://en.wikipedia.org/wiki/Newton%27s_laws_(physics)) for details.'
    );
  }
});
