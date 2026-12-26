import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AgentRecord,
  LedgerItemRecord,
  MessageRecord,
  RequirementRecord,
  RoundAgentOutputRecord,
  RoundProgress,
  RoundRecord,
} from '@/db/types';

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

const { ENGINE_RULES_VERSION } = await import('./depth');
const { buildOrchestratorUpdateContext } = await import('./context');
const { evaluateExit } = await import('./exit');
const { listRequirementParts } = await import('./focusedPass');
const { applyLedgerOperations, checkSummaryCountConsistency } = await import('./ledger');
const {
  AGENT_COLLAB_PROTOCOL,
  AGENT_CROSS_REVIEW_PROTOCOL,
  FOCUSED_PASS_LENS_INSTRUCTIONS,
  ORCHESTRATOR_LEDGER_PROTOCOL,
} = await import('./prompts');
const { parseAndValidateAgentTurn } = await import('./validation');
const { AgentDiscussionTab } = await import('@/pages/collaboration/AgentDiscussionTab');
const { formatDiscussionPlainText } = await import('@/utils/textExportFormatters');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WAR_TACTICS_FIXTURE_PATH = path.resolve(
  __dirname,
  '../../../public/assets/aistudio/War-tactics_run-fixture_2026-12-22_9a054241.json'
);

function makeAgent(id: string, name: string, position = 1, kind: 'agent' | 'orchestrator' = 'agent'): AgentRecord {
  return {
    id,
    project_id: 'proj-b7',
    kind,
    name,
    primary_tag: null,
    secondary_tags: [],
    model_id: 'model-b7',
    position,
    created_at: 1,
    updated_at: 1,
  };
}

function makeRequirement(): RequirementRecord {
  return {
    id: 'req-b7',
    project_id: 'proj-b7',
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: 'Batch 7 Test',
        objective: 'Validate coverage evidence and stance warnings.',
        problem: 'Unverified coverage and mislabeled stances.',
        intended_outcome: 'Accurate review ledger.',
      },
      functional_requirements: ['Support offline export'],
      non_functional_requirements: [],
      constraints: ['Target length of 1,500 words'],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
    created_at: 1,
    updated_at: 1,
    approved_at: 1,
  };
}

function makeObjection(
  id: string,
  authorAgent: string,
  text: string,
  overrides: Partial<LedgerItemRecord> = {}
): LedgerItemRecord {
  return {
    id,
    project_id: 'proj-b7',
    type: 'objection',
    text,
    author_agent: authorAgent,
    author_name: authorAgent,
    round: 3,
    severity: 'medium',
    status: 'open',
    evidence: 'Concrete evidence.',
    fix: `Apply concrete fix for ${id} covering modular checkpoints and audit logging.`,
    target_id: null,
    created_at: 1,
    updated_round: 3,
    history: [],
    ...overrides,
  };
}

function makeProposal(
  id: string,
  authorAgent: string,
  text: string,
  overrides: Partial<LedgerItemRecord> = {}
): LedgerItemRecord {
  return {
    id,
    project_id: 'proj-b7',
    type: 'proposal',
    text,
    author_agent: authorAgent,
    author_name: authorAgent,
    round: 1,
    severity: null,
    status: 'open',
    created_at: 1,
    updated_round: 1,
    history: [],
    ...overrides,
  };
}

function makeRound(number: number, overrides: Partial<RoundRecord> = {}): RoundRecord {
  return {
    id: `proj-b7:r${number}`,
    project_id: 'proj-b7',
    number,
    summary: '',
    outcome: null,
    status: 'in_progress',
    step: 'orchestrator_update',
    end_reason: null,
    max_rounds: 6,
    skipped_agents: [],
    next_agent_position: 0,
    agent_outputs: [],
    cross_review_outputs: [],
    started_at: 1,
    completed_at: null,
    ...overrides,
  };
}

function makeTurn(
  agentId: string,
  output: NonNullable<RoundAgentOutputRecord['output']>
): RoundAgentOutputRecord {
  return {
    agent_id: agentId,
    agent_name: agentId,
    primary_tag: null,
    position: 1,
    model_used: 'Model B7',
    tokens_in: 10,
    tokens_out: 10,
    latency_ms: 1,
    status: 'valid',
    validation_error: null,
    raw_response: '{}',
    output,
    created_at: 1,
  };
}

// Test 1: Part 1 coverage evidence rules
test('1. coverage_check evidence requires verbatim substring and discriminating token (skipped for trivial parts)', () => {
  const parts = [
    'Target length of approximately 1,500 words.',
    'Support offline encrypted backup export.',
    'Provide quarterly executive briefing summary.',
  ];
  const ledgerTextById = new Map<string, string>([
    ['P-001', 'Propose keeping the report near 1,500 words using **structured** sections, offline backup export, and quarterly briefing summary.'],
    ['P-002', 'Adopt modular caching for faster search queries.'],
  ]);
  const opts = {
    allowSignOff: false,
    isFocusedPass: true,
    focusedLens: 'coverage' as const,
    requirementParts: parts,
    validLedgerIds: ['P-001', 'P-002'],
    ledgerTextById,
  };
  const r3Ok = { part_id: 'R3', status: 'covered', ledger_ids: ['P-001'], evidence: 'quarterly briefing summary' };

  // Missing evidence with no_findings: true -> valid in v16 (R1 downgraded to partial, no_findings derived false with warning)
  const missingEv = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: [
        { part_id: 'R1', status: 'covered', ledger_ids: ['P-001'] },
        { part_id: 'R2', status: 'covered', ledger_ids: ['P-001'], evidence: 'offline backup export' },
        r3Ok,
      ],
      no_findings: true,
    }),
    opts
  );
  assert.equal(missingEv.ok, true);
  if (missingEv.ok) {
    assert.equal(missingEv.output.no_findings, false);
    assert.equal(missingEv.output.coverage_check?.find((e) => e.part_id === 'R1')?.status, 'partial');
    assert.ok((missingEv.output.warnings ?? []).some((w) => w.includes('no_findings corrected from entries')));
  }

  // Missing evidence without no_findings -> valid, R1 downgraded to partial with standard note
  const missingEvDowngraded = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: [
        { part_id: 'R1', status: 'covered', ledger_ids: ['P-001'] },
        { part_id: 'R2', status: 'covered', ledger_ids: ['P-001'], evidence: 'offline backup export' },
        r3Ok,
      ],
    }),
    opts
  );
  assert.equal(missingEvDowngraded.ok, true);
  if (missingEvDowngraded.ok) {
    assert.equal(missingEvDowngraded.output.coverage_check?.[0].status, 'partial');
    assert.equal(missingEvDowngraded.output.coverage_check?.[0].note, 'No relevant accepted plan item found');
  }

  // Non-substring evidence without no_findings -> valid, R1 downgraded to partial
  const notSubstring = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: [
        { part_id: 'R1', status: 'covered', ledger_ids: ['P-001'], evidence: 'word count is completely wrong' },
        { part_id: 'R2', status: 'covered', ledger_ids: ['P-001'], evidence: 'offline backup export' },
        r3Ok,
      ],
    }),
    opts
  );
  assert.equal(notSubstring.ok, true);
  if (notSubstring.ok) {
    assert.equal(notSubstring.output.coverage_check?.[0].status, 'partial');
    assert.equal(notSubstring.output.coverage_check?.[0].note, 'No relevant accepted plan item found');
  }

  // Valid substring but NO discriminating token -> downgraded to partial (valid without no_findings)
  const noDisc = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: [
        { part_id: 'R1', status: 'covered', ledger_ids: ['P-002'], evidence: 'modular caching for faster search' },
        { part_id: 'R2', status: 'covered', ledger_ids: ['P-001'], evidence: 'offline backup export' },
        r3Ok,
      ],
    }),
    opts
  );
  assert.equal(noDisc.ok, true);
  if (noDisc.ok) {
    assert.equal(noDisc.output.coverage_check?.[0].status, 'partial');
    assert.equal(noDisc.output.coverage_check?.[0].note, 'No relevant accepted plan item found');
  }

  // Valid quote with shared token (including markdown/whitespace normalization) -> passes
  const valid = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: [
        { part_id: 'R1', status: 'covered', ledger_ids: ['P-001'], evidence: '1,500 words using structured sections' },
        { part_id: 'R2', status: 'covered', ledger_ids: ['P-001'], evidence: 'offline backup export' },
        r3Ok,
      ],
      no_findings: true,
    }),
    opts
  );
  assert.equal(valid.ok, true);

  // Trivial part (no discriminating tokens because both parts share identical content words) needs only substring
  const trivialParts = ['Alpha beta.', 'Alpha beta.'];
  const trivialRes = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: [
        { part_id: 'R1', status: 'covered', ledger_ids: ['P-002'], evidence: 'Adopt modular caching' },
        { part_id: 'R2', status: 'covered', ledger_ids: ['P-002'], evidence: 'faster search queries' },
      ],
      no_findings: true,
    }),
    {
      ...opts,
      requirementParts: trivialParts,
    }
  );
  assert.equal(trivialRes.ok, true);
});

// Test 2: Real War tactics fixture round 3 coverage response derives no_findings: false after downgrade (v16 Part 1)
test('2. Real War tactics round 3 coverage response derives no_findings false with warning after downgrade', () => {
  const fixture = JSON.parse(fs.readFileSync(WAR_TACTICS_FIXTURE_PATH, 'utf8'));
  const parts = listRequirementParts(fixture.requirements.content);
  const r1Orch = JSON.parse(
    fixture.calls.find((c: { round: number; step: string }) => c.round === 1 && c.step === 'orchestrator_update').raw_response
  );
  const ledgerTextById = new Map<string, string>();
  r1Orch.ledger_operations.forEach((op: { text: string }, idx: number) => {
    ledgerTextById.set(`P-00${idx + 1}`, op.text);
  });
  const r3Call = fixture.calls.find(
    (c: { round: number; step: string }) => c.round === 3 && c.step === 'focused_turns'
  );
  const res = parseAndValidateAgentTurn(r3Call.raw_response, {
    allowSignOff: false,
    isFocusedPass: true,
    focusedLens: 'coverage',
    requirementParts: parts,
    validLedgerIds: Array.from(ledgerTextById.keys()),
    ledgerTextById,
  });
  // Unknown part IDs (R7, R8 vs valid R1..R6) must stay invalid under Batch 6J Part 1.
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.ok(res.errors.some((e) => e.includes('unknown part_id "R7"')));
  }

  // With valid R1..R6 part IDs, no_findings: true plus downgraded entry stays valid with derived false.
  const parsedRaw = JSON.parse(r3Call.raw_response) as {
    coverage_check: Array<{ part_id: string }>;
  };
  const trimmedRes = parseAndValidateAgentTurn(
    JSON.stringify({
      ...parsedRaw,
      coverage_check: parsedRaw.coverage_check.filter((e) =>
        parts.some((_, idx) => e.part_id === `R${idx + 1}`)
      ),
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: parts,
      validLedgerIds: Array.from(ledgerTextById.keys()),
      ledgerTextById,
    }
  );
  assert.equal(trimmedRes.ok, true);
  if (trimmedRes.ok) {
    assert.equal(trimmedRes.output.no_findings, false);
    assert.ok(
      (trimmedRes.output.warnings ?? []).some((w) => w.includes('no_findings corrected from entries'))
    );
  }
});

// Test 3: War tactics R7 marked covered with quote from P-001 downgrades to partial cleanly
test('3. War tactics R7 covered with P-001 quote downgrades to partial', () => {
  const fixture = JSON.parse(fs.readFileSync(WAR_TACTICS_FIXTURE_PATH, 'utf8'));
  const parts = listRequirementParts(fixture.requirements.content);
  const r1Orch = JSON.parse(
    fixture.calls.find((c: { round: number; step: string }) => c.round === 1 && c.step === 'orchestrator_update').raw_response
  );
  const ledgerTextById = new Map<string, string>();
  r1Orch.ledger_operations.forEach((op: { text: string }, idx: number) => {
    ledgerTextById.set(`P-00${idx + 1}`, op.text);
  });
  const targetIdx = parts.findIndex((p: string) => /Target length/i.test(p));
  assert.ok(targetIdx >= 0);
  const res = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [{ text: 'Add missing items.', rationale: 'Gaps found.', revises: null }],
      position_changes: [],
      coverage_check: parts.map((_p: string, idx: number) =>
        idx === targetIdx
          ? {
              part_id: `R${idx + 1}`,
              status: 'covered',
              ledger_ids: ['P-001'],
              evidence: 'carrier battle group deployments',
            }
          : { part_id: `R${idx + 1}`, status: 'partial', ledger_ids: ['P-001'] }
      ),
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: parts,
      validLedgerIds: Array.from(ledgerTextById.keys()),
      ledgerTextById,
    }
  );
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.output.coverage_check?.[targetIdx].status, 'partial');
    assert.equal(res.output.coverage_check?.[targetIdx].note, 'No relevant accepted plan item found');
  }
});

// Test 4: Part 2 buildOrchestratorUpdateContext "Objections ready for a resolution proposal"
test('4. Objections ready for a resolution proposal respects focused pass, non-author agree, linked proposal, escalation, closed, and cap of 3', () => {
  const orch = makeAgent('orch', 'Orchestrator', 0, 'orchestrator');
  const req = makeRequirement();

  const buildCtx = (ledger: LedgerItemRecord[], round: RoundRecord) => {
    const built = buildOrchestratorUpdateContext({
      orchestrator: orch,
      orchestratorPrompt: 'Orch prompt',
      approvedReq: req,
      ledger,
      previousSummary: 'Summary.',
      round,
      contextWindow: 128_000,
    });
    if (!built.ok) throw new Error('Context build failed');
    return built.messages[1].content;
  };

  // Focused pass objection with fix and no linked proposal appears
  const oFocused = makeObjection('O-001', 'a1', 'Missing word count framing.', { round: 3 });
  const focusedCtx = buildCtx([oFocused], makeRound(3, { kind: 'focused', lens: 'premises' }));
  assert.match(focusedCtx, /Objections ready for a resolution proposal/);
  assert.match(focusedCtx, /O-001/);

  // Normal round: non-author agree triggers inclusion; author-only agree does NOT
  const oAgreed = makeObjection('O-002', 'a1', 'Missing logistics comparison.', { round: 2 });
  const selfAgreeCtx = buildCtx(
    [oAgreed],
    makeRound(3, {
      agent_outputs: [makeTurn('a1', { agreements: [{ ref: 'O-002', note: 'Self agree.' }], objections: [], proposals: [], position_changes: [] })],
    })
  );
  assert.doesNotMatch(selfAgreeCtx, /Objections ready for a resolution proposal/);

  const nonAuthorAgreeCtx = buildCtx(
    [oAgreed],
    makeRound(3, {
      agent_outputs: [makeTurn('a2', { agreements: [{ ref: 'O-002', note: 'Agree.' }], objections: [], proposals: [], position_changes: [] })],
    })
  );
  assert.match(nonAuthorAgreeCtx, /Objections ready for a resolution proposal/);
  assert.match(nonAuthorAgreeCtx, /O-002/);

  // Excluded when linked proposal mentions id, duplicates fix, escalated, or closed
  const mentionedProp = makeProposal('P-001', 'a2', 'Resolves O-001: clarify target length framing.');
  const dupFixObj = makeObjection('O-003', 'a1', 'Needs audit log fix.', {
    round: 3,
    fix: 'Add comprehensive structured audit logging checkpoints across every workflow stage for verification.',
  });
  const dupFixProp = makeProposal(
    'P-002',
    'a2',
    'Add comprehensive structured audit logging checkpoints across every workflow stage for verification.'
  );
  const escalatedObj = makeObjection('O-004', 'a1', 'Escalated objection.', { round: 3, escalated: true });
  const closedObj = makeObjection('O-005', 'a1', 'Closed objection.', { round: 3, status: 'resolved' });
  const excludedCtx = buildCtx(
    [oFocused, mentionedProp, dupFixObj, dupFixProp, escalatedObj, closedObj],
    makeRound(3, { kind: 'focused', lens: 'premises' })
  );
  assert.doesNotMatch(excludedCtx, /Objections ready for a resolution proposal/);

  // Capped at 3
  const fiveFocused = ['O-011', 'O-012', 'O-013', 'O-014', 'O-015'].map((id, i) =>
    makeObjection(id, 'a1', `Distinct issue number ${i + 1}`, {
      round: 3,
      fix: `Distinct fix token${i + 1}alpha token${i + 1}beta.`,
      severity: i === 4 ? 'critical' : 'medium',
    })
  );
  const cappedCtx = buildCtx(fiveFocused, makeRound(3, { kind: 'focused', lens: 'premises' }));
  const blockMatch = cappedCtx.match(/Objections ready for a resolution proposal[\s\S]*?(?=\n\n<<<|$)/);
  assert.ok(blockMatch);
  const listedIds = blockMatch![0].match(/^- O-\d+/gm) ?? [];
  assert.equal(listedIds.length, 3);
  assert.ok(listedIds.includes('- O-015'));
});

// Test 5: Part 2 protocol sentence & normal Resolves O-00X proposal lifecycle
test('5. ORCHESTRATOR_LEDGER_PROTOCOL includes Resolves sentence and proposals follow normal lifecycle', () => {
  assert.match(
    ORCHESTRATOR_LEDGER_PROTOCOL,
    /For each objection listed under "Objections ready for a resolution proposal", create a proposal that applies its suggested fix and begin its text with 'Resolves <objection id>:'; if the fix changes an approved requirement, put the prefix FIRST \('REQUIREMENT CHANGE: Resolves <objection id>: \.\.\.'\)\./
  );
  assert.match(FOCUSED_PASS_LENS_INSTRUCTIONS.coverage, /verbatim quote \(max 20 words\)/);

  const agents = new Map<string, AgentRecord>([
    ['a1', makeAgent('a1', 'Agent 1', 1)],
    ['a2', makeAgent('a2', 'Agent 2', 2)],
  ]);
  const initialLedger: LedgerItemRecord[] = [
    makeObjection('O-001', 'a1', 'Need explicit methodology framing.', { round: 2 }),
  ];

  // Create normal Resolves proposal and REQUIREMENT CHANGE proposal
  const step1 = applyLedgerOperations(
    'proj-b7',
    3,
    initialLedger,
    [
      {
        op: 'create',
        type: 'proposal',
        text: 'Resolves O-001: Frame report findings as open-source analytical perspectives.',
        severity: null,
        author: 'orchestrator',
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
      {
        op: 'create',
        type: 'proposal',
        text: 'REQUIREMENT CHANGE: Resolves O-002: Expand target length to 1,500-1,800 words.',
        severity: null,
        author: 'orchestrator',
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
    ],
    agents,
    [],
    100
  );
  assert.deepEqual(step1.appliedCreates, ['P-001', 'P-002']);
  const p2 = step1.nextLedger.find((i) => i.id === 'P-002')!;
  assert.equal(p2.requires_user_approval, true);

  // Duplicate suppression still applies
  const step2 = applyLedgerOperations(
    'proj-b7',
    4,
    step1.nextLedger,
    [
      {
        op: 'create',
        type: 'proposal',
        text: 'Resolves O-001: Frame report findings as open-source analytical perspectives.',
        severity: null,
        author: 'a2',
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
    ],
    agents,
    [],
    200
  );
  assert.equal(step2.appliedCreates.length, 0);
  const p1AfterDup = step2.nextLedger.find((i) => i.id === 'P-001')!;
  assert.ok((p1AfterDup.history ?? []).some((h) => /duplicate suppressed/i.test(h.note)));
});

// Test 6: Part 3 stance clarity wording, non-destructive warnings, Discussion tab SSR, and .txt export
test('6. Stance wording present, warnings emitted non-destructively without changing ledger/exit, and rendered in UI + export', () => {
  assert.match(AGENT_COLLAB_PROTOCOL, /maintained = you keep YOUR OWN open objection or proposal unchanged/i);
  assert.match(AGENT_COLLAB_PROTOCOL, /never maintained or revised/i);
  assert.match(AGENT_CROSS_REVIEW_PROTOCOL, /never "maintained" or "revised"/i);

  // (a) revised or maintained with withdrawal language
  const warnA1 = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [{ ref: 'O-001', change: 'revised', note: 'Withdrawing as resolved by P-001.' }],
    })
  );
  assert.equal(warnA1.ok, true);
  if (warnA1.ok) {
    assert.deepEqual(warnA1.output.warnings, [
      "Possible mislabel: note describes a withdrawal but the stance is 'revised'",
    ]);
  }

  const warnA2 = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [{ ref: 'O-001', change: 'maintained', note: 'I retract this concern.' }],
    })
  );
  assert.equal(warnA2.ok, true);
  if (warnA2.ok) {
    assert.deepEqual(warnA2.output.warnings, [
      "Possible mislabel: note describes a withdrawal but the stance is 'maintained'",
    ]);
  }

  // (b) maintained with agreement language
  const warnB = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [{ ref: 'P-001', change: 'maintained', note: 'Maintaining agreement with P-001.' }],
    })
  );
  assert.equal(warnB.ok, true);
  if (warnB.ok) {
    assert.deepEqual(warnB.output.warnings, [
      "Possible mislabel: note expresses agreement; use agreements for other agents' items",
    ]);
  }

  // No warning for clean notes
  const clean = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [{ ref: 'O-001', change: 'maintained', note: 'Still open pending concrete fix.' }],
    })
  );
  assert.equal(clean.ok, true);
  if (clean.ok) {
    assert.equal(clean.output.warnings, undefined);
  }

  // Ledger and exit results identical with and without warnings
  const agents = new Map<string, AgentRecord>([['a1', makeAgent('a1', 'Agent 1', 1)]]);
  const ledger = [makeObjection('O-001', 'a1', 'Open objection.', { round: 1 })];
  const withWarnTurn = makeTurn('a1', warnB.ok ? warnB.output : { agreements: [], objections: [], proposals: [], position_changes: [] });
  const withoutWarnTurn = makeTurn('a1', {
    agreements: [],
    objections: [],
    proposals: [],
    position_changes: [{ ref: 'P-001', change: 'maintained', note: 'Still keeping P-001.' }],
  });
  const resWith = applyLedgerOperations('proj-b7', 2, ledger, [], agents, [withWarnTurn], 100);
  const resWithout = applyLedgerOperations('proj-b7', 2, ledger, [], agents, [withoutWarnTurn], 100);
  assert.deepEqual(resWith.nextLedger, resWithout.nextLedger);
  assert.deepEqual(
    evaluateExit(resWith.nextLedger, [makeRound(2, { agent_outputs: [withWarnTurn] })], 2, 5),
    evaluateExit(resWithout.nextLedger, [makeRound(2, { agent_outputs: [withoutWarnTurn] })], 2, 5)
  );

  // Renders in Discussion tab SSR and .txt export
  const msg: MessageRecord = {
    id: 'msg-w1',
    project_id: 'proj-b7',
    channel: 'agent_discussion',
    author: 'agent',
    author_agent_id: 'a1',
    author_name: 'Agent 1',
    content: 'Changed views:',
    raw_response: JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [{ ref: 'P-001', change: 'maintained', note: 'Maintaining agreement with P-001.' }],
    }),
    round: 2,
    model_used: 'Model B7',
    tokens_in: 10,
    tokens_out: 10,
    created_at: 1,
    attachment_ids: [],
  };
  const roundOutputLookup = new Map<string, RoundAgentOutputRecord>([
    ['2:a1', withWarnTurn],
  ]);
  const groups = [{ key: 'r2', label: 'Round 2', items: [msg] }];
  const html = renderToStaticMarkup(
    React.createElement(AgentDiscussionTab, {
      projectName: 'Batch 7 Test',
      loading: false,
      discRoundFilter: 'all',
      onRoundFilterChange: () => {},
      discAgentFilter: 'all',
      onAgentFilterChange: () => {},
      roundNumbers: [2],
      discussionAuthors: ['Agent 1'],
      allMessages: [msg],
      groupedMessages: groups,
      roundOutputLookup,
      rounds: [makeRound(2)],
      ledger,
      expandedRawIds: new Set<string>(),
      onToggleRaw: () => {},
    })
  );
  assert.ok(html.includes('Possible mislabel: note expresses agreement'));

  const txt = formatDiscussionPlainText('Batch 7 Test', groups, roundOutputLookup, '2026-12-22', {
    rounds: [makeRound(2)],
    ledger,
  });
  assert.ok(txt.includes("Warnings: Possible mislabel: note expresses agreement; use agreements for other agents' items"));
});

// Test 7: Part 4 checkSummaryCountConsistency
test('7. checkSummaryCountConsistency flags count mismatches and stays quiet on matches or no count phrases', () => {
  const progress: RoundProgress = {
    new_objections_by_severity: { low: 0, medium: 1, high: 2, critical: 0, null: 0 },
    new_proposals: 2,
    new_issues: 1,
    reraises: 0,
    duplicates_suppressed: 0,
    closed: {
      objections_resolved: 0,
      objections_withdrawn: 0,
      objections_accepted_risk: 0,
      proposals_accepted: 0,
      proposals_rejected: 0,
      proposals_withdrawn: 0,
    },
    revised_count: 0,
    open_after: { objections: 3, proposals: 2, issues: 1 },
    progress_score: 3,
  };

  assert.equal(
    checkSummaryCountConsistency('Four new open objections were added to the ledger.', progress),
    'Summary says four new objections; ledger shows three.'
  );
  assert.equal(
    checkSummaryCountConsistency('Added 4 new objections.', progress),
    'Summary says 4 new objections; ledger shows 3.'
  );
  assert.equal(
    checkSummaryCountConsistency('Three new open objections, 2 new proposals, and one new issue were added.', progress),
    null
  );
  assert.equal(
    checkSummaryCountConsistency('Agents reviewed the direction and reached alignment.', progress),
    null
  );
});

// Test 9: ENGINE_RULES_VERSION is 16
test('9. ENGINE_RULES_VERSION is 16', () => {
  assert.equal(ENGINE_RULES_VERSION, 16);
});
