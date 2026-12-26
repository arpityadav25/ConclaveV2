import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  AgentRecord,
  FinalOutputRecord,
  LedgerItemRecord,
  RequirementsContent,
  RoundAgentOutputRecord,
} from '@/db/types';
import { ENGINE_RULES_VERSION } from './depth';
import {
  AGENT_FOCUSED_PASS_PROTOCOL,
  AGENT_SOURCE_POLICY,
  FINAL_OUTPUT_SOURCE_POLICY,
  FOCUSED_PASS_LENS_INSTRUCTIONS,
} from './prompts';
import {
  STANDARD_COVERAGE_GAP_NOTE,
  parseAndValidateAgentTurn,
} from './validation';
import {
  COVERAGE_GAP_PROPOSAL_PREFIX,
  applyLedgerOperations,
  ensureCoverageGapProposals,
  isSystemCoverageGapProposal,
} from './ledger';
import { scanClaimCandidates } from './claimsScan';
import {
  computeFinalOutputAutoChecks,
  formatAutoChecksLines,
} from './deliverableChecks';

function makeAgent(id: string, name: string): AgentRecord {
  return {
    id,
    project_id: 'proj-rel',
    kind: 'agent',
    name,
    primary_tag: 'critic',
    secondary_tags: [],
    model_id: 'm1',
    position: 1,
    created_at: 1000,
    updated_at: 1000,
  };
}

function makeRoundOutput(
  overrides: Partial<RoundAgentOutputRecord> & Pick<RoundAgentOutputRecord, 'agent_id' | 'agent_name'>
): RoundAgentOutputRecord {
  return {
    primary_tag: 'critic',
    model_used: 'Model 1',
    position: 1,
    status: 'valid',
    output: null,
    validation_error: null,
    raw_response: '{}',
    tokens_in: 100,
    tokens_out: 50,
    latency_ms: 10,
    created_at: 1000,
    ...overrides,
  };
}

// Note: navy-v13-focused-pass-responses.json was not present in the workspace/attachments.
// These fixtures faithfully mirror the described shapes and counts from the navy v13 run:
// R6#1: 2 objections, R6#2: 1 objection, R7#1: 2 objections, R7#2: 2 objections.
const PREMISES_FIXTURES = {
  r6First: {
    agreements: [],
    objections: [
      {
        id: 'PREM-1',
        type: 'premise',
        description: 'Brief assumes unilateral Indian maritime superiority holds in contested chokepoints.',
        severity: 'high',
        evidence: 'Modern anti-access capabilities complicate unilateral sea control assumptions.',
        fix: 'Reframe superiority as conditional sea denial and deterrence.',
      },
      {
        id: 'PREM-2',
        type: 'assumption',
        breaks: 'Open-source analysis cannot validate classified submarine patrol schedules.',
        severity: 'critical',
        evidence: 'Submarine acoustic signatures and tasking are classified.',
        fix: 'Restrict conclusions to unclassified posture and force structure.',
      },
    ],
    proposals: [],
    position_changes: [],
  },
  r6Second: {
    agreements: [],
    objections: [
      {
        id: 'PREM-3',
        impact: 'Overlooks logistics sustainability during prolonged dual-front deployments.',
        severity: 'INVALID_SEV',
        evidence: 'Fleet replenishment capacity limits surge endurance.',
        fix: '',
      },
    ],
    proposals: [],
    position_changes: [],
  },
  r7First: {
    agreements: [],
    objections: [
      {
        id: 'PREM-4',
        title: 'Assumes partner port access remains unconditional in crisis scenarios.',
        evidence: 'Host-nation neutrality policies can restrict military use.',
        fix: 'Add fallback logistics assumptions.',
      },
      {
        id: 'PREM-5',
        evidence: 'Comparison treats carrier counts as equivalent combat power. Qualitative sortie rates differ sharply.',
        severity: 'low',
        fix: 'Compare operational roles instead of raw hull counts.',
      },
    ],
    proposals: [],
    position_changes: [],
  },
  r7Second: {
    agreements: [],
    objections: [
      {
        claim: 'Brief treats Quad cooperation as a formal mutual defense commitment.',
        severity: 'high',
        evidence: 'Quad members maintain non-binding consultation frameworks.',
        fix: 'Label Quad support as diplomatic and maritime domain awareness.',
      },
      {
        observation: 'Report scope exceeds unclassified verification capacity.',
        severity: 'medium',
        evidence: '',
        fix: 'Add a single caveats section stating verification limits.',
      },
    ],
    proposals: [],
    position_changes: [],
  },
};

test('1. Premises responses normalize alternate keys, keep exact counts and severities, and emit one warning per turn', () => {
  const opts = {
    allowSignOff: false,
    isFocusedPass: true,
    focusedLens: 'premises' as const,
  };

  const cases = [
    { name: 'r6First', raw: PREMISES_FIXTURES.r6First, count: 2, severities: ['high', 'critical'] },
    { name: 'r6Second', raw: PREMISES_FIXTURES.r6Second, count: 1, severities: ['medium'] },
    { name: 'r7First', raw: PREMISES_FIXTURES.r7First, count: 2, severities: ['medium', 'low'] },
    { name: 'r7Second', raw: PREMISES_FIXTURES.r7Second, count: 2, severities: ['high', 'medium'] },
  ];

  for (const c of cases) {
    const res = parseAndValidateAgentTurn(JSON.stringify(c.raw), opts);
    assert.equal(res.ok, true, `${c.name} should validate: ${res.ok ? '' : res.errors.join('; ')}`);
    if (!res.ok) continue;
    assert.equal(res.output.objections.length, c.count, `${c.name} count`);
    assert.deepEqual(
      res.output.objections.map((o) => o.severity),
      c.severities,
      `${c.name} severities`
    );
    for (const o of res.output.objections) {
      assert.ok(o.text.trim().length > 0, `${c.name} derived text non-empty`);
      assert.ok(o.evidence.trim().length > 0, `${c.name} evidence non-empty`);
      assert.ok(o.fix.trim().length > 0, `${c.name} fix non-empty`);
    }
    const fillWarnings = (res.output.warnings ?? []).filter((w) =>
      /Filled missing fields from alternate keys in \d+ item\(s\)/.test(w)
    );
    assert.equal(fillWarnings.length, 1, `${c.name} should emit exactly one normalization warning`);
    assert.equal(fillWarnings[0], `Filled missing fields from alternate keys in ${c.count} item(s)`);
  }

  // Proposal defaults rationale and normalizes alternate text key on focused pass
  const propRes = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [{ summary: 'Add explicit assumption-testing section.' }],
      position_changes: [],
    }),
    opts
  );
  assert.equal(propRes.ok, true);
  if (propRes.ok) {
    assert.equal(propRes.output.proposals.length, 1);
    assert.equal(propRes.output.proposals[0].rationale, 'Raised in a focused pass.');
    assert.ok(
      propRes.output.warnings?.includes('Filled missing fields from alternate keys in 1 item(s)')
    );
  }
});

test('2. Coverage response replaces meta notes, keeps valid R6 covered, and creates exactly one consolidated proposal', () => {
  const parts = [
    'Overview of Indian Ocean rivalry',
    'Chokepoint control strategy',
    'Submarine modernization tradeoffs',
    'Logistics and sustainment posture',
    'Regional partner diplomacy',
    'Maritime domain awareness satellites and patrols',
    'Deliverable length target of 2500 words',
    'Actionable recommendations roadmap',
  ];
  const ledgerTextById = {
    'P-001': 'Include maritime domain awareness satellites and patrols across key sea lanes.',
    'P-002': 'Outline broad strategic context.',
  };

  const res = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: [
        { part_id: 'R1', status: 'partial', ledger_ids: ['P-002'], note: 'Evidence does not match R1 keywords.' },
        { part_id: 'R2', status: 'partial', ledger_ids: ['P-002'], note: 'Evidence does not match R2 keywords.' },
        { part_id: 'R3', status: 'partial', ledger_ids: ['P-002'], note: 'Not a substring of cited item.' },
        { part_id: 'R4', status: 'partial', ledger_ids: ['P-002'], note: 'Evidence does not match R4 keywords.' },
        { part_id: 'R5', status: 'partial', ledger_ids: ['P-002'], note: 'Must be cited accurately.' },
        { part_id: 'R6', status: 'covered', ledger_ids: ['P-001'], evidence: 'maritime domain awareness satellites and patrols' },
        { part_id: 'R7', status: 'partial', ledger_ids: [], note: 'Missing explicit word count target.' },
        { part_id: 'R8', status: 'not_covered', ledger_ids: [], note: 'No roadmap item yet.' },
      ],
    }),
    {
      allowSignOff: false,
      isFocusedPass: true,
      focusedLens: 'coverage',
      requirementParts: parts,
      validLedgerIds: ['P-001', 'P-002'],
      ledgerTextById,
    }
  );
  assert.equal(res.ok, true);
  if (!res.ok) return;

  const byId = new Map(res.output.coverage_check!.map((e) => [e.part_id, e]));
  for (const pid of ['R1', 'R2', 'R3', 'R4', 'R5']) {
    assert.equal(byId.get(pid)?.status, 'partial');
    assert.equal(byId.get(pid)?.note, STANDARD_COVERAGE_GAP_NOTE);
  }
  assert.equal(byId.get('R6')?.status, 'covered');
  assert.equal(byId.get('R7')?.status, 'partial');
  assert.equal(byId.get('R8')?.status, 'not_covered');

  const covAgent = makeAgent('agent-cov', 'Coverage');
  const gapRes = ensureCoverageGapProposals(
    'proj-rel',
    4,
    [],
    new Map([[covAgent.id, covAgent]]),
    [makeRoundOutput({ agent_id: covAgent.id, agent_name: covAgent.name, output: res.output })],
    parts,
    5000
  );
  assert.equal(gapRes.addedIds.length, 1);
  const consolidated = gapRes.nextLedger[0];
  assert.ok(consolidated.text.startsWith(COVERAGE_GAP_PROPOSAL_PREFIX));
  for (const pid of ['R1', 'R2', 'R3', 'R4', 'R5', 'R7', 'R8']) {
    assert.ok(consolidated.text.includes(`${pid} (`), `Expected ${pid} in consolidated proposal`);
  }
  assert.equal(consolidated.text.includes('R6 ('), false);
});

test('3. Covered entry with failing evidence downgrades cleanly; duplicate or unknown part_id stays invalid', () => {
  const parts = ['Analyze chokepoints', 'Assess logistics'];
  const baseOpts = {
    allowSignOff: false,
    isFocusedPass: true,
    focusedLens: 'coverage' as const,
    requirementParts: parts,
    validLedgerIds: ['P-001'],
    ledgerTextById: { 'P-001': 'Discuss broad maritime posture and fleet size.' },
  };

  const downgraded = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: [
        { part_id: 'R1', status: 'covered', ledger_ids: ['P-001'], evidence: 'nonexistent quote' },
        { part_id: 'R2', status: 'covered', ledger_ids: ['P-001'] },
      ],
    }),
    baseOpts
  );
  assert.equal(downgraded.ok, true);
  if (downgraded.ok) {
    assert.equal(downgraded.output.coverage_check?.[0].status, 'partial');
    assert.equal(downgraded.output.coverage_check?.[0].note, STANDARD_COVERAGE_GAP_NOTE);
    assert.equal(downgraded.output.coverage_check?.[1].status, 'partial');
    assert.equal(downgraded.output.coverage_check?.[1].note, STANDARD_COVERAGE_GAP_NOTE);
  }

  // Structural errors remain invalid
  const dupPart = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: [
        { part_id: 'R1', status: 'partial', ledger_ids: [] },
        { part_id: 'R1', status: 'partial', ledger_ids: [] },
      ],
    }),
    baseOpts
  );
  assert.equal(dupPart.ok, false);

  const unknownPart = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      coverage_check: [
        { part_id: 'R1', status: 'partial', ledger_ids: [] },
        { part_id: 'R99', status: 'partial', ledger_ids: [] },
      ],
    }),
    baseOpts
  );
  assert.equal(unknownPart.ok, false);
});

test('4. Consolidated gap proposal is system-authored, resists specialist withdrawal, and suppresses repeat coverage passes', () => {
  const parts = ['First gap requirement', 'Second gap requirement', 'Third gap requirement'];
  const covAgent = makeAgent('agent-cov', 'Coverage Analyst');
  const agentsById = new Map([[covAgent.id, covAgent]]);
  const covOutput: RoundAgentOutputRecord = makeRoundOutput({
    agent_id: covAgent.id,
    agent_name: covAgent.name,
    output: {
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [],
      sign_off: null,
      coverage_check: [
        { part_id: 'R1', status: 'partial', ledger_ids: [] },
        { part_id: 'R2', status: 'not_covered', ledger_ids: [] },
      ],
    },
  });

  const first = ensureCoverageGapProposals('proj-rel', 4, [], agentsById, [covOutput], parts, 1000);
  assert.equal(first.addedIds.length, 1);
  const gapItem = first.nextLedger[0];
  assert.equal(gapItem.author_agent, 'orchestrator');
  assert.equal(gapItem.author_name, 'Orchestrator');
  assert.equal(isSystemCoverageGapProposal(gapItem), true);

  // Specialist attempts to withdraw the consolidated gap proposal -> ignored
  const applied = applyLedgerOperations(
    'proj-rel',
    5,
    first.nextLedger,
    [
      {
        op: 'update',
        id: gapItem.id,
        status: 'withdrawn',
        text: null,
        note: 'Agent asked to withdraw',
      },
    ],
    agentsById,
    [
      makeRoundOutput({
        agent_id: covAgent.id,
        agent_name: covAgent.name,
        output: {
          agreements: [],
          objections: [],
          proposals: [],
          position_changes: [{ ref: gapItem.id, change: 'withdrawn', note: 'Administrative' }],
          sign_off: null,
        },
      }),
    ],
    2000
  );
  assert.equal(applied.nextLedger[0].status, 'open');
  assert.ok(applied.rejectedOps.some((msg) => /not withdrawn by its author/i.test(msg)));

  // Second coverage pass with same gaps creates nothing
  const second = ensureCoverageGapProposals(
    'proj-rel',
    5,
    first.nextLedger,
    agentsById,
    [covOutput],
    parts,
    3000
  );
  assert.equal(second.addedIds.length, 0);
});

test('5. Focused pass protocol includes exact JSON skeleton for every lens', () => {
  assert.ok(AGENT_FOCUSED_PASS_PROTOCOL.includes('Use exactly these field names'));
  assert.ok(AGENT_FOCUSED_PASS_PROTOCOL.includes('"objections":[{'));
  assert.ok(AGENT_FOCUSED_PASS_PROTOCOL.includes('"proposals":[{'));
  assert.ok(AGENT_FOCUSED_PASS_PROTOCOL.includes('"no_findings":false'));
  assert.ok(AGENT_FOCUSED_PASS_PROTOCOL.includes('"coverage_check":[{'));
  for (const lens of ['coverage', 'premises', 'claims', 'consistency'] as const) {
    assert.ok(FOCUSED_PASS_LENS_INSTRUCTIONS[lens].length > 0);
  }
});

test('6. claimsScan, source policies, and Automatic checks handle institution attribution accurately', () => {
  const s1 =
    'Utilizing open-source defense analyses from reputable institutions such as the Observer Research Foundation (ORF) and the Manohar Parrikar Institute for Defence Studies and Analyses (MP-IDSA).';
  const s2 = 'The report is based on official doctrine documents from the Indian Navy.';
  const s3 = 'Using the P-8I aircraft, the navy patrols the strait.';

  assert.ok(scanClaimCandidates(s1).some((c) => c.kind === 'attribution'));
  assert.ok(scanClaimCandidates(s2).some((c) => c.kind === 'attribution'));
  assert.equal(scanClaimCandidates(s3).some((c) => c.kind === 'attribution'), false);

  assert.ok(FINAL_OUTPUT_SOURCE_POLICY.includes("Do not say the report 'utilizes', 'draws on', 'is based on' or 'relies on' named institutions or documents unless the user supplied them"));
  assert.ok(AGENT_SOURCE_POLICY.includes('Do not propose basing the work on named institutions or publications as sources; propose topics and structure instead.'));

  const req: RequirementsContent = {
    project_overview: {
      project_name: 'Maritime brief',
      objective: 'Assess posture',
      problem: 'Unverified attribution claims',
      intended_outcome: 'Grounded report',
    },
    final_output: {
      deliverable: 'Report',
      structure: '2500 words',
      format: 'markdown',
    },
    functional_requirements: [],
    non_functional_requirements: [],
    constraints: [],
    assumptions: [],
    open_questions: [],
    important_decisions: [],
  };
  const record: Pick<FinalOutputRecord, 'architecture' | 'source'> = {
    architecture: `# Brief\n\n${s1}\n\n${s2}\n\n${s3}`,
    source: {
      mode: 'document',
      end_reason: 'early_exit',
      rounds: 3,
      ledger_counts: {
        by_type: { decision: 0, objection: 0, open_issue: 0, proposal: 0 },
        by_status: {},
        total: 0,
      },
      models_used: {},
      unresolved_ids: [],
    },
  };
  const autoChecks = computeFinalOutputAutoChecks(record, req, 1000);
  assert.equal(autoChecks.source_attributions, 2);
  const lines = formatAutoChecksLines(autoChecks);
  assert.ok(
    lines.includes(
      'Source attributions: 2 statement(s) credit named sources; verify you supplied them'
    )
  );
});

test('7. ENGINE_RULES_VERSION is 16', () => {
  assert.equal(ENGINE_RULES_VERSION, 16);
});
