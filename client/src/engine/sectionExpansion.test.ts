import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type {
  AgentRecord,
  CollabRunRecord,
  LedgerItemRecord,
  ModelRecord,
  RequirementRecord,
  RequirementsContent,
  RoundRecord,
} from '@/db/types';
import type { CallModelResult } from '@/providers/types';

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
        source: url.endsWith('.md?raw') ? 'export default "Test prompt";' : '',
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const {
  findShortDeliverableSections,
  inferShortSectionsForDeficit,
  replaceDeliverableSections,
  checkLength,
} = await import('./deliverableChecks');
const { MAX_SECTION_EXPANSION_PASSES, generateSingleFinalOutputPart } = await import(
  './finalOutputPipeline'
);

function words(n: number, token = 'detail'): string {
  return Array.from({ length: n }, (_, i) => `${token}${i + 1}`).join(' ');
}

function makeModel(): ModelRecord {
  return {
    id: 'm1',
    display_name: 'Mock Model',
    provider_type: 'openai_compatible',
    base_url: 'https://example.test/v1',
    model_id: 'mock-v1',
    key_last4: '1234',
    has_key: true,
    context_window: 32_000,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 100,
    updated_at: 100,
  };
}

function makeOrchestrator(): AgentRecord {
  return {
    id: 'orch-1',
    project_id: 'p-exp',
    kind: 'orchestrator',
    name: 'Orchestrator',
    primary_tag: 'synthesizer',
    secondary_tags: [],
    model_id: 'm1',
    fallback_model_ids: [],
    position: 0,
    created_at: 100,
    updated_at: 100,
  };
}

function makeRunState(): CollabRunRecord {
  return {
    project_id: 'p-exp',
    status: 'ended',
    depth: 'standard',
    max_rounds: 5,
    current_round: 3,
    current_agent_id: null,
    current_agent_name: null,
    end_reason: 'early_exit',
    end_explanation: 'Done',
    deadlocked_objection_ids: [],
    skipped_agents: [],
    tokens_in: 100,
    tokens_out: 50,
    test_mode: false,
    test_scenario: null,
    approved_requirements_id: 'req-1',
    approved_requirements_version: 1,
    paused_error: null,
    pause_requested: false,
    swap_count: 0,
    started_at: 100,
    ended_at: 200,
    updated_at: 200,
  };
}

function makeReq(constraints: string[]): RequirementRecord {
  const content: RequirementsContent = {
    project_overview: {
      project_name: 'Expansion Test',
      objective: 'Write a structured multi-section brief.',
      problem: 'Short sections leave gaps.',
      intended_outcome: 'Hit target length cleanly.',
    },
    final_output: {
      deliverable: 'Structured brief',
      structure: 'Three sections',
      format: 'md',
      confirmed: true,
    },
    functional_requirements: ['Cover intro, analysis, and conclusion.'],
    non_functional_requirements: [],
    constraints,
    assumptions: [],
    open_questions: [],
    important_decisions: [],
  };
  return {
    id: 'req-1',
    project_id: 'p-exp',
    version: 1,
    status: 'approved',
    content,
    created_at: 100,
    updated_at: 100,
    approved_at: 100,
  };
}

function makeRound(): RoundRecord {
  return {
    id: 'p-exp:r1',
    project_id: 'p-exp',
    number: 1,
    summary: 'Agreed on section budgets.',
    outcome: 'early_exit',
    status: 'complete',
    step: 'complete',
    end_reason: 'early_exit',
    max_rounds: 5,
    skipped_agents: [],
    next_agent_position: 0,
    agent_outputs: [],
    started_at: 100,
    completed_at: 150,
  };
}

function makeCallResult(text: string): CallModelResult {
  return {
    text,
    usage: { inputTokens: 80, outputTokens: 60, totalTokens: 140 },
    modelId: 'mock-v1',
    modelDisplayName: 'Mock Model',
    latencyMs: 10,
    error: null,
  };
}

test('replaceDeliverableSections updates only targeted sections and preserves untouched prose, dividers, and Caveats verbatim', () => {
  const draft = [
    '# Title',
    '',
    '## Introduction',
    'Intro stays verbatim.',
    '',
    '---',
    '',
    '## Analysis',
    'Too short.',
    '',
    '---',
    '',
    '## Conclusion',
    'Conclusion stays verbatim.',
    '',
    'Caveats: Keep this footer.',
  ].join('\n');

  const updated = replaceDeliverableSections(draft, [
    { heading: 'Analysis', newText: '## Analysis\nMuch deeper expanded analysis body text.' },
  ]);

  assert.ok(updated.includes('Intro stays verbatim.'));
  assert.ok(updated.includes('Much deeper expanded analysis body text.'));
  assert.ok(!updated.includes('Too short.'));
  assert.ok(updated.includes('Conclusion stays verbatim.'));
  assert.ok(updated.includes('Caveats: Keep this footer.'));
});

test('findShortDeliverableSections and inferShortSectionsForDeficit identify only under-budget or shortest sections', () => {
  const body = [
    '## Introduction',
    words(95, 'intro'),
    '',
    '## Historical Background',
    words(40, 'history'),
    '',
    '## Societal Pressures',
    words(45, 'society'),
  ].join('\n');

  const budgets = [
    { label: 'Introduction', words: 100 },
    { label: 'Historical Background', words: 120 },
    { label: 'Societal Pressures', words: 120 },
  ];
  const short = findShortDeliverableSections(budgets, body);
  assert.equal(short.length, 2);
  assert.equal(short[0].heading, 'Historical Background');
  assert.equal(short[1].heading, 'Societal Pressures');

  const inferred = inferShortSectionsForDeficit(body, 320);
  assert.equal(inferred.length, 2);
  assert.deepEqual(
    inferred.map((s) => s.heading),
    ['Historical Background', 'Societal Pressures']
  );
});

test('generateSingleFinalOutputPart expands only short budgeted sections, sanitizes ledger IDs, and keeps ok sections verbatim', async () => {
  const req = makeReq(['approximately 300 words']);
  const ledger: LedgerItemRecord[] = [
    {
      id: 'D-001',
      project_id: 'p-exp',
      type: 'decision',
      text: 'Section budgets: Introduction (~100 words), Historical Background (~100 words), Conclusion (~100 words).',
      author_agent: 'orch-1',
      author_name: 'Orchestrator',
      round: 1,
      severity: null,
      status: 'active',
      created_at: 100,
      updated_round: 1,
    },
  ];

  const shortDraft = [
    '## Introduction',
    `UNIQUE_INTRO_KEEP ${words(95, 'intro')}`,
    '',
    '## Historical Background',
    words(30, 'hist'),
    '',
    '## Conclusion',
    `UNIQUE_CONCLUSION_KEEP ${words(90, 'conc')}`,
  ].join('\n');

  const seenPrompts: string[] = [];
  let callNum = 0;
  const result = await generateSingleFinalOutputPart({
    projectName: 'Expansion Test',
    orchestrator: makeOrchestrator(),
    orchestratorModel: makeModel(),
    orchestratorPrompt: 'System',
    approvedReq: req,
    ledger,
    rounds: [makeRound()],
    runState: makeRunState(),
    testMode: false,
    part: 'architecture',
    mode: 'document',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async (_modelId, messages) => {
          callNum += 1;
          seenPrompts.push(messages.map((m) => m.content).join('\n'));
          if (callNum <= 2) {
            return makeCallResult(shortDraft);
          }
          // Call 3: targeted expansion pass for Historical Background only
          return makeCallResult(`## Historical Background\n${words(95, 'expanded')} (P-001).`);
        },
      },
    },
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(callNum, 3);
  assert.match(seenPrompts[2], /Historical Background/);
  assert.ok(!seenPrompts[2].includes('UNIQUE_INTRO_KEEP'));
  assert.ok(!seenPrompts[2].includes('UNIQUE_CONCLUSION_KEEP'));
  assert.ok(result.text.includes('UNIQUE_INTRO_KEEP'));
  assert.ok(result.text.includes('UNIQUE_CONCLUSION_KEEP'));
  assert.ok(result.text.includes('expanded95'));
  assert.deepEqual(result.sanitizedIds, ['P-001']);
  assert.equal(result.warnings.length, 0);
  assert.equal(checkLength(req, result.text, ledger).status, 'ok');
});

test('generateSingleFinalOutputPart caps section expansion passes and respects early stop + cancellation', async () => {
  const req = makeReq(['approximately 400 words']);
  const ledger: LedgerItemRecord[] = [
    {
      id: 'D-001',
      project_id: 'p-exp',
      type: 'decision',
      text: 'Section budgets: Section One (~200 words), Section Two (~200 words).',
      author_agent: 'orch-1',
      author_name: 'Orchestrator',
      round: 1,
      severity: null,
      status: 'active',
      created_at: 100,
      updated_round: 1,
    },
  ];
  const shortDraft = `## Section One\n${words(40, 'one')}\n\n## Section Two\n${words(40, 'two')}`;

  // Always grows slightly, still short -> capped at 2 normal attempts + MAX_SECTION_EXPANSION_PASSES
  let callNum = 0;
  const capped = await generateSingleFinalOutputPart({
    projectName: 'Expansion Cap',
    orchestrator: makeOrchestrator(),
    orchestratorModel: makeModel(),
    orchestratorPrompt: 'System',
    approvedReq: req,
    ledger,
    rounds: [makeRound()],
    runState: makeRunState(),
    testMode: false,
    part: 'architecture',
    mode: 'document',
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async () => {
          callNum += 1;
          if (callNum <= 2) return makeCallResult(shortDraft);
          const extra = callNum === 3 ? 60 : 80;
          return makeCallResult(`## Section One\n${words(extra, 'grow')}\n\n## Section Two\n${words(extra, 'growb')}`);
        },
      },
    },
  });
  assert.equal(capped.ok, true);
  assert.equal(callNum, 2 + MAX_SECTION_EXPANSION_PASSES);
  if (capped.ok) {
    assert.ok(capped.warnings.some((w) => w.includes('remained short')));
  }

  // Cancellation before expansion pass returns cancelled: true
  const controller = new AbortController();
  let cancelCalls = 0;
  const cancelled = await generateSingleFinalOutputPart({
    projectName: 'Expansion Cancel',
    orchestrator: makeOrchestrator(),
    orchestratorModel: makeModel(),
    orchestratorPrompt: 'System',
    approvedReq: req,
    ledger,
    rounds: [makeRound()],
    runState: makeRunState(),
    testMode: false,
    part: 'architecture',
    mode: 'document',
    callbacks: { signal: controller.signal },
    deps: {
      callAgentModelDeps: {
        loadModels: async () => [makeModel()],
        hasModelKey: () => true,
        invokeModel: async () => {
          cancelCalls += 1;
          if (cancelCalls === 2) controller.abort();
          return makeCallResult(shortDraft);
        },
      },
    },
  });
  assert.equal(cancelled.ok, false);
  if (!cancelled.ok) assert.equal(cancelled.cancelled, true);
});
