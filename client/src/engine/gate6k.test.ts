import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';

if (!globalThis.crypto) {
  const { webcrypto } = await import('node:crypto');
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto });
}
if (typeof (globalThis as { window?: unknown }).window === 'undefined') {
  Object.defineProperty(globalThis, 'window', {
    value: {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    },
    configurable: true,
  });
}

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

import type {
  AgentRecord,
  CollabRunRecord,
  FinalOutputRecord,
  LedgerItemRecord,
  ModelRecord,
  ProjectRecord,
  RequirementRecord,
  RoundAgentOutputRecord,
} from '@/db/types';

const { db, SETTING_KEYS } = await import('@/db');
const {
  buildClaimsAuditContext,
  buildClaimsSofteningContext,
  formatClaimsAuditText,
  runClaimsAudit,
  softenFlaggedClaims,
} = await import('./claimsAudit');
const { saveFinalOutputPartEdit } = await import('./finalOutput');
const { generateSingleFinalOutputPart } = await import('./finalOutputPipeline');
const { isPureLengthTargetPart, listCoverageParts } = await import('./focusedPass');
const { applyLedgerOperations, isExplicitWithdrawalNote } = await import('./ledger');
const { AGENT_SOURCE_POLICY } = await import('./prompts');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');

function makeReqRecord(projectId = 'p-6k'): RequirementRecord {
  return {
    id: `req-${projectId}`,
    project_id: projectId,
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: 'Batch 6K Test',
        objective: 'Analyze regional strategy in detail.',
        problem: 'Need accurate summary.',
        intended_outcome: 'A clear 1,500-word report detailing tactics, challenges, and outlook.',
      },
      final_output: {
        deliverable: 'Research report',
        structure: 'Sections with headings.',
        format: 'markdown',
        confirmed: true,
      },
      functional_requirements: [
        'Examine operational tactics.',
        'Target length of approximately 1,500 words.',
      ],
      non_functional_requirements: [],
      constraints: [],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
    created_at: 1,
    updated_at: 2,
    approved_at: 2,
  };
}

function makeFinalOutput(projectId: string, id: string): FinalOutputRecord {
  return {
    id,
    project_id: projectId,
    version: 1,
    status: 'complete',
    part_status: {
      architecture: 'complete',
      unresolved_tradeoffs: 'complete',
      development_prompt: 'complete',
    },
    architecture: '## Overview\n\nThe program launched in 2024 with 42 units deployed.',
    unresolved_tradeoffs: 'None.',
    development_prompt: 'Follow the plan.',
    created_at: 100,
    edited_at: null,
    claims_audit: {
      status: 'complete',
      source: 'model',
      generated_at: 200,
      summary: 'One claim flagged.',
      items: [
        {
          id: 'C-001',
          quote: '42 units deployed',
          kind: 'figure',
          issue: 'unverifiable',
          explanation: 'Specific count.',
          suggested_fix: 'Verify or soften.',
          confidence: 'medium',
        },
      ],
    },
    source: {
      mode: 'document',
      end_reason: 'early_exit',
      rounds: 2,
      ledger_counts: {
        by_type: { decision: 0, objection: 0, open_issue: 0, proposal: 1 },
        by_status: { accepted: 1 },
        total: 1,
      },
      models_used: {},
      unresolved_ids: [],
    },
  };
}

// 1. Manual edit locks/transaction + marks claims_audit stale + blocks softening + warns on export
test('1. saveFinalOutputPartEdit marks existing claims_audit stale, warns on export, and blocks softening until re-audited', async () => {
  const projectId = 'p-6k-stale';
  const foId = 'fo-6k-stale-v1';
  const project: ProjectRecord = {
    id: projectId,
    name: '6K Stale Test',
    created_at: 1,
    updated_at: 1,
  };
  await db.projects.put(project);
  await db.requirements.put(makeReqRecord(projectId));
  await db.final_outputs.put(makeFinalOutput(projectId, foId));

  const edited = await saveFinalOutputPartEdit(
    foId,
    'architecture',
    '## Overview\n\nManually edited text replacing the earlier claim.'
  );
  assert.equal(edited.claims_audit?.stale, true);
  assert.match(edited.claims_audit?.stale_reason ?? '', /edited manually/i);

  const exported = formatClaimsAuditText(edited.claims_audit!, edited.version);
  assert.match(exported, /WARNING: Stale audit/i);

  await assert.rejects(
    () => softenFlaggedClaims(projectId, foId, {}, {}, { skipLock: true }),
    /outdated because the deliverable was edited/i
  );

  // Re-running claims audit (via test mode) clears the stale flag
  await db.settings.put({ key: SETTING_KEYS.COLLAB_TEST_MODE, value: 'true', updated_at: 1 });
  const freshAudit = await runClaimsAudit(projectId, foId);
  assert.equal(freshAudit.stale, undefined);
  const reloaded = await db.final_outputs.get(foId);
  assert.equal(reloaded?.claims_audit?.stale, undefined);
  await db.settings.put({ key: SETTING_KEYS.COLLAB_TEST_MODE, value: 'false', updated_at: 2 });
});

// 2. AGENT_SOURCE_POLICY removed from audit and softening system prompts
test('2. buildClaimsAuditContext and buildClaimsSofteningContext exclude AGENT_SOURCE_POLICY', () => {
  const req = makeReqRecord();
  const auditCtx = buildClaimsAuditContext({
    approvedReq: req,
    deliverableText: 'The fleet deployed 12 vessels in 2023.',
    contextWindow: 32_000,
  });
  assert.equal(auditCtx.ok, true);
  if (auditCtx.ok) {
    assert.equal(auditCtx.messages[0].content.includes(AGENT_SOURCE_POLICY), false);
    assert.equal(auditCtx.messages[0].content.includes('# Source Policy'), false);
  }

  const softenCtx = buildClaimsSofteningContext({
    deliverableText: 'The fleet deployed 12 vessels in 2023.',
    flaggedItems: [
      {
        id: 'C-001',
        quote: '12 vessels in 2023',
        kind: 'figure',
        issue: 'unverifiable',
        explanation: 'Unverified.',
        suggested_fix: 'Soften.',
        confidence: 'medium',
      },
    ],
    contextWindow: 32_000,
  });
  assert.equal(softenCtx.ok, true);
  if (softenCtx.ok) {
    assert.equal(softenCtx.messages[0].content.includes(AGENT_SOURCE_POLICY), false);
    assert.equal(softenCtx.messages[0].content.includes('# Source Policy'), false);
  }
});

// 3. Context-window check for expansion calls skips oversized expansion cleanly instead of throwing
test('3. section expansion buildRequest enforces context window budget and fails gracefully when tiny', async () => {
  const orch: AgentRecord = {
    id: 'orch-6k',
    project_id: 'p-6k',
    name: 'Orchestrator',
    kind: 'orchestrator',
    primary_tag: null,
    secondary_tags: [],
    model_id: 'm-tiny',
    fallback_model_ids: [],
    position: 0,
    created_at: 1,
    updated_at: 1,
  };
  const tinyModel: ModelRecord = {
    id: 'm-tiny',
    display_name: 'Tiny Model',
    provider_type: 'openai_compatible',
    base_url: 'http://127.0.0.1:0/v1',
    model_id: 'tiny',
    key_last4: '0000',
    has_key: true,
    context_window: 4_000,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 1,
    updated_at: 1,
  };
  const runState: CollabRunRecord = {
    project_id: 'p-6k',
    status: 'ended',
    current_round: 2,
    current_agent_id: null,
    current_agent_name: null,
    max_rounds: 3,
    min_rounds: 2,
    depth: 'standard',
    end_reason: 'early_exit',
    end_explanation: 'Done.',
    deadlocked_objection_ids: [],
    skipped_agents: [],
    started_at: 1,
    ended_at: 2,
    paused_error: null,
    pause_requested: false,
    test_mode: false,
    test_scenario: null,
    approved_requirements_id: 'req-p-6k',
    approved_requirements_version: 1,
    tokens_in: 0,
    tokens_out: 0,
    token_budget: 100_000,
    updated_at: 2,
  };
  const ledger: LedgerItemRecord[] = [
    {
      id: 'P-001',
      project_id: 'p-6k',
      type: 'proposal',
      status: 'accepted',
      text: 'Section budgets: Section A (~5000 words), Section B (~5000 words), Section C (~5000 words).',
      author_agent: 'a1',
      author_name: 'Writer',
      severity: null,
      round: 1,
      updated_round: 1,
      history: [],
      created_at: 1,
    },
  ];
  await db.models.put(tinyModel);
  const shortDraft = [
    '## Section A',
    'Long draft sentence about regional strategy and operational plans. '.repeat(260),
    '## Section B',
    'Long draft sentence about regional strategy and operational plans. '.repeat(260),
    '## Section C',
    'Long draft sentence about regional strategy and operational plans. '.repeat(260),
  ].join('\n\n');

  let callCount = 0;
  const seenPrompts: string[] = [];
  const res = await generateSingleFinalOutputPart(
    {
      projectName: 'Tiny Expansion Test',
      orchestrator: orch,
      orchestratorModel: tinyModel,
      ledger,
      rounds: [],
      approvedReq: makeReqRecord(),
      runState,
      orchestratorPrompt: 'Orchestrator',
      testMode: false,
      mode: 'document',
      part: 'architecture',
      deps: {
        callAgentModelDeps: {
          invokeModel: async (_modelId, messages) => {
            callCount += 1;
            seenPrompts.push(messages.map((m) => m.content).join('\n'));
            return {
              text: shortDraft,
              usage: { inputTokens: 100, outputTokens: 60, totalTokens: 160 },
              error: null,
              modelId: tinyModel.id,
              modelDisplayName: tinyModel.display_name,
              latencyMs: 5,
            };
          },
        },
      },
    }
  );
  // All 3 oversized expansion calls were blocked by the 4k context window before reaching invokeModel
  assert.equal(res.ok, true);
  assert.equal(
    seenPrompts.filter((p) => /Expand ONLY|Return ONLY the expanded body/i.test(p)).length,
    0
  );
  assert.ok(callCount <= 2, `Expected no expansion LLM calls, got ${callCount}`);
});

// 4. NEW-P3 normalization, matches remap, and reordered target_id resolution
test('4. applyLedgerOperations normalizes NEW-P03/[NEW-P3], maps op.matches, and resolves reordered NEW-P3 objection targets', () => {
  const a1: AgentRecord = {
    id: 'a1',
    project_id: 'p-6k',
    name: 'Writer',
    kind: 'agent',
    primary_tag: 'researcher',
    secondary_tags: [],
    model_id: 'm1',
    fallback_model_ids: [],
    position: 1,
    created_at: 1,
    updated_at: 1,
  };
  const a2: AgentRecord = { ...a1, id: 'a2', name: 'Critic', position: 2 };
  const turn: RoundAgentOutputRecord = {
    agent_id: 'a1',
    agent_name: 'Writer',
    primary_tag: 'researcher',
    position: 1,
    model_used: 'm1',
    status: 'valid',
    raw_response: '{}',
    output: {
      agreements: [],
      objections: [],
      proposals: [
        { text: 'First unique proposal on scoping.', rationale: 'r1', revises: null },
        { text: 'Second unique proposal on timeline.', rationale: 'r2', revises: null },
        { text: 'Third unique proposal on verification.', rationale: 'r3', revises: null },
      ],
      position_changes: [],
    },
    validation_error: null,
    tokens_in: 10,
    tokens_out: 10,
    latency_ms: 5,
    created_at: 1,
  };

  const applied = applyLedgerOperations(
    'p-6k',
    1,
    [],
    [
      // Objection appears BEFORE NEW-P3 create op
      {
        op: 'create',
        type: 'objection',
        text: 'Verification scope needs stricter acceptance criteria.',
        severity: 'medium',
        author: 'a2',
        target: '[NEW-P03]',
        evidence: 'Too vague.',
        fix: 'Add checklist.',
        matches: null,
      },
      {
        op: 'create',
        type: 'proposal',
        text: 'Third unique proposal on verification.',
        author: 'a1',
        severity: null,
        target: null,
        evidence: null,
        fix: null,
        matches: null,
        provisional_id: 'NEW-P03',
      },
    ],
    new Map([
      ['a1', a1],
      ['a2', a2],
    ]),
    [turn]
  );

  assert.equal(applied.provisionalIdMap?.['NEW-P3'], 'P-001');
  const createdObj = applied.nextLedger.find((i) => i.type === 'objection');
  assert.equal(createdObj?.target_id, 'P-001');
});

// 5. Tighter withdrawal reader
test('5. isExplicitWithdrawalNote rejects conditionals, hypotheticals, quotes, questions, and active-voice refs to other IDs', () => {
  // Valid explicit withdrawals stay accepted
  assert.equal(isExplicitWithdrawalNote('Withdrawing this objection.', 'O-001'), true);
  assert.equal(isExplicitWithdrawalNote('I withdraw O-001 as P-002 addresses it.', 'O-001'), true);
  assert.equal(isExplicitWithdrawalNote('Timeout concern addressed; retracting objection.', 'O-001'), true);

  // Non-withdrawals rejected
  assert.equal(isExplicitWithdrawalNote('I will withdraw if you revise P-001.', 'O-001'), false);
  assert.equal(isExplicitWithdrawalNote('Would withdraw once evidence is added.', 'O-001'), false);
  assert.equal(isExplicitWithdrawalNote('Should we withdraw this objection?', 'O-001'), false);
  assert.equal(isExplicitWithdrawalNote('Cannot withdraw without testing.', 'O-001'), false);
  assert.equal(isExplicitWithdrawalNote('No need to withdraw this yet.', 'O-001'), false);
  assert.equal(isExplicitWithdrawalNote('He used the word "withdrawn" earlier.', 'O-001'), false);
  assert.equal(isExplicitWithdrawalNote('Asking the author to withdraw O-001.', 'O-001'), false);
  assert.equal(isExplicitWithdrawalNote('Withdrawing O-002 instead.', 'O-001'), false);
  assert.equal(isExplicitWithdrawalNote('I refuse to withdraw this.', 'O-001'), false);
});

// 6. Navy length-part fix
test('6. isPureLengthTargetPart keeps substantive Navy intended outcome while excluding pure length target', () => {
  assert.equal(isPureLengthTargetPart('Target length of approximately 1,500 words.'), true);
  assert.equal(isPureLengthTargetPart('1,300 to 1,500 words'), true);
  assert.equal(
    isPureLengthTargetPart(
      "A clear, well-structured 1,500-word research report detailing the Indian Navy's modern tactics, strategic challenges, and comparative outlook."
    ),
    false
  );

  const navyPath = path.join(ROOT, 'client/src/engine/testing/fixtures/navy-run-old-engine.json');
  const navy = JSON.parse(fs.readFileSync(navyPath, 'utf8'));
  const covParts = listCoverageParts(navy.requirements.content);
  assert.ok(
    covParts.some((p) => /strategic challenges, and comparative outlook/i.test(p)),
    `Expected Navy intended outcome in coverage parts, got: ${JSON.stringify(covParts)}`
  );
  assert.ok(
    !covParts.some((p) => /^Target length of approximately 1,500 words\.?$/i.test(p)),
    'Pure length target should stay excluded from coverage parts'
  );
});
