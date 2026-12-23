import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  AgentRecord,
  AgentStructuredOutput,
  LedgerItemRecord,
  RequirementRecord,
  RoundAgentOutputRecord,
  RoundRecord,
} from '@/db/types';
import {
  applyLedgerOperations,
  autoAcceptAgreedProposals,
  ensureObjectionCoverage,
  ensureProposalCoverage,
  formatLedgerForContext,
  isOpenProposalStatus,
  markUnresolvedItemsOnRunEnd,
  nextLedgerId,
  type LedgerOperation,
} from './ledger';
import { evaluateExit } from './exit';
import { DEPTH_PRESETS } from './depth';
import {
  buildOrchestratorUpdateContext,
  getAwaitingResponseItems,
} from './context';

function makeAgent(id: string, name: string, position: number, kind: 'agent' | 'orchestrator' = 'agent'): AgentRecord {
  return {
    id,
    project_id: 'proj-lc',
    kind,
    name,
    primary_tag: kind === 'agent' ? 'tag-1' : null,
    secondary_tags: [],
    model_id: 'm1',
    fallback_mode: 'manual',
    fallback_model_ids: [],
    position,
    created_at: 1,
    updated_at: 1,
  };
}

function makeTurn(
  agentId: string,
  agentName: string,
  output: Partial<AgentStructuredOutput>
): RoundAgentOutputRecord {
  return {
    agent_id: agentId,
    agent_name: agentName,
    primary_tag: 'tag-1',
    position: 0,
    model_used: 'm1',
    tokens_in: 10,
    tokens_out: 10,
    latency_ms: 10,
    status: 'valid',
    validation_error: null,
    raw_response: '{}',
    output: {
      agreements: output.agreements ?? [],
      objections: output.objections ?? [],
      proposals: output.proposals ?? [],
      position_changes: output.position_changes ?? [],
      sign_off: output.sign_off ?? null,
    },
    created_at: 100,
  };
}

function makeRound(overrides: Partial<RoundRecord> & { number: number }): RoundRecord {
  return {
    id: `proj-lc:r${overrides.number}`,
    project_id: 'proj-lc',
    number: overrides.number,
    summary: overrides.summary ?? 'Round summary.',
    outcome: overrides.outcome ?? null,
    status: overrides.status ?? 'complete',
    step: 'complete',
    end_reason: overrides.end_reason ?? null,
    max_rounds: overrides.max_rounds ?? 5,
    skipped_agents: overrides.skipped_agents ?? [],
    next_agent_position: overrides.next_agent_position ?? 0,
    agent_outputs: overrides.agent_outputs ?? [],
    cross_review_outputs: overrides.cross_review_outputs ?? [],
    new_objection_severities: overrides.new_objection_severities ?? [],
    started_at: overrides.started_at ?? 1000 * overrides.number,
    completed_at: overrides.completed_at ?? 1000 * overrides.number + 500,
  };
}

function makeProposal(overrides: Partial<LedgerItemRecord> & { id: string }): LedgerItemRecord {
  return {
    id: overrides.id,
    project_id: 'proj-lc',
    type: 'proposal',
    text: overrides.text ?? 'Require verifiable open-source defense metrics with uncertainty margins',
    author_agent: overrides.author_agent ?? 'a1',
    author_name: overrides.author_name ?? 'Researcher',
    round: overrides.round ?? 1,
    severity: null,
    status: overrides.status ?? 'open',
    created_at: overrides.created_at ?? 1000,
    updated_round: overrides.updated_round ?? overrides.round ?? 1,
    target_id: overrides.target_id ?? null,
    requires_user_approval: overrides.requires_user_approval,
    implicit_agreed_by: overrides.implicit_agreed_by,
    history: overrides.history ?? [],
  };
}

function makeObjection(overrides: Partial<LedgerItemRecord> & { id: string }): LedgerItemRecord {
  return {
    id: overrides.id,
    project_id: 'proj-lc',
    type: 'objection',
    text: overrides.text ?? 'Verification limits on sensitive naval exercises are missing',
    author_agent: overrides.author_agent ?? 'a2',
    author_name: overrides.author_name ?? 'Fact-checker',
    round: overrides.round ?? 1,
    severity: overrides.severity ?? 'medium',
    status: overrides.status ?? 'open',
    created_at: overrides.created_at ?? 1000,
    updated_round: overrides.updated_round ?? overrides.round ?? 1,
    target_id: overrides.target_id ?? 'P-001',
    evidence: overrides.evidence ?? 'TROPEX tactical parameters are classified and only summarized publicly',
    fix: overrides.fix ?? 'Restrict claims to official Ministry of Defence summaries',
    raise_count: overrides.raise_count ?? 1,
    raises_by_agent: overrides.raises_by_agent ?? { [overrides.author_agent ?? 'a2']: overrides.raise_count ?? 1 },
    position_changed_by_agent: overrides.position_changed_by_agent ?? { [overrides.author_agent ?? 'a2']: false },
    last_raised_round: overrides.last_raised_round ?? overrides.round ?? 1,
    position_changed_since_last_raise: overrides.position_changed_since_last_raise ?? false,
    history: overrides.history ?? [],
  };
}

const agentsMap = new Map<string, AgentRecord>([
  ['a1', makeAgent('a1', 'Researcher', 0)],
  ['a2', makeAgent('a2', 'Fact-checker', 1)],
  ['a3', makeAgent('a3', 'Skeptic', 2)],
]);

test('1 & 2. duplicate proposals suppressed against accepted, rejected, and withdrawn proposals without changing status', () => {
  // Model the War Tactics P-002 / P-004 case (accepted)
  const acceptedP2 = makeProposal({
    id: 'P-002',
    status: 'accepted',
    text: 'Require quantitative Indian Navy fleet size claims cited from IISS Military Balance reports with uncertainty margins',
    author_agent: 'a2',
    author_name: 'Fact-checker',
    round: 1,
  });
  const opsAccepted: LedgerOperation[] = [
    {
      op: 'create',
      type: 'proposal',
      text: 'Require quantitative Indian Navy fleet size claims cited from IISS Military Balance with uncertainty margins',
      severity: null,
      author: 'a1',
      target: null,
      evidence: null,
      fix: null,
      matches: null,
    },
  ];
  const resAccepted = applyLedgerOperations('proj-lc', 2, [acceptedP2], opsAccepted, agentsMap, [], 2000);
  assert.equal(resAccepted.nextLedger.length, 1);
  assert.equal(resAccepted.appliedCreates.length, 0);
  assert.equal(resAccepted.nextLedger[0].status, 'accepted');
  const noteAccepted = resAccepted.nextLedger[0].history?.at(-1);
  assert.equal(noteAccepted?.action, 'merged_raise');
  assert.match(noteAccepted?.note ?? '', /Re-proposed by Researcher in round 2 \(duplicate suppressed\)/);

  // Also test ensureProposalCoverage adds merged_raise note and does not mutate status
  const covRes = ensureProposalCoverage(
    'proj-lc',
    2,
    [acceptedP2],
    agentsMap,
    [
      makeTurn('a1', 'Researcher', {
        proposals: [
          {
            text: 'Require quantitative Indian Navy fleet size claims cited from IISS Military Balance with uncertainty margins',
            rationale: 'Same idea',
            revises: null,
          },
        ],
      }),
      makeTurn('a3', 'Skeptic', {
        proposals: [
          {
            text: 'Require quantitative Indian Navy fleet size claims cited from IISS Military Balance with uncertainty margins',
            rationale: 'Endorsed',
            revises: null,
          },
        ],
      }),
    ],
    2500
  );
  assert.equal(covRes.addedIds.length, 0);
  assert.equal(covRes.nextLedger[0].status, 'accepted');
  assert.equal(covRes.nextLedger[0].history?.at(-1)?.action, 'merged_raise');
  assert.match(covRes.nextLedger[0].history?.at(-1)?.note ?? '', /duplicate suppressed/);

  // Rejected and withdrawn proposals
  for (const status of ['rejected', 'withdrawn'] as const) {
    const existing = makeProposal({
      id: 'P-010',
      status,
      text: 'Publish weekly spreadsheet summaries of maritime chokepoint patrol counts',
    });
    const res = applyLedgerOperations(
      'proj-lc',
      3,
      [existing],
      [
        {
          op: 'create',
          type: 'proposal',
          text: 'Publish weekly spreadsheet summaries of maritime chokepoint patrol counts',
          severity: null,
          author: 'a3',
          target: null,
          evidence: null,
          fix: null,
          matches: null,
        },
      ],
      agentsMap,
      [],
      3000
    );
    assert.equal(res.nextLedger.length, 1);
    assert.equal(res.nextLedger[0].status, status);
    assert.equal(res.nextLedger[0].history?.at(-1)?.action, 'merged_raise');
    assert.match(res.nextLedger[0].history?.at(-1)?.note ?? '', /Re-proposed by Skeptic in round 3 \(duplicate suppressed\)/);
  }
});

test('3. create op with target pointing to existing proposal is not suppressed; same text with target null is suppressed', () => {
  const existing = makeProposal({
    id: 'P-001',
    status: 'accepted',
    text: 'Incorporate IPOI, TROPEX, and IFC-IOR open-source defense research frameworks',
  });
  const dupText = 'Incorporate IPOI, TROPEX, and IFC-IOR open-source defense research frameworks';

  const suppressed = applyLedgerOperations(
    'proj-lc',
    2,
    [existing],
    [
      {
        op: 'create',
        type: 'proposal',
        text: dupText,
        severity: null,
        author: 'a1',
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
    ],
    agentsMap,
    [],
    2000
  );
  assert.equal(suppressed.nextLedger.length, 1);
  assert.equal(suppressed.appliedCreates.length, 0);

  const allowed = applyLedgerOperations(
    'proj-lc',
    2,
    [existing],
    [
      {
        op: 'create',
        type: 'proposal',
        text: dupText,
        severity: null,
        author: 'a1',
        target: 'P-001',
        evidence: null,
        fix: null,
        matches: null,
      },
    ],
    agentsMap,
    [],
    2000
  );
  assert.equal(allowed.nextLedger.length, 2);
  assert.deepEqual(allowed.appliedCreates, ['P-002']);
});

test('4 & 5. revised and prior-round open proposals block early_exit under Standard/Deep but not Quick', () => {
  assert.equal(isOpenProposalStatus('open'), true);
  assert.equal(isOpenProposalStatus('revised'), true);
  assert.equal(isOpenProposalStatus('accepted'), false);

  const revisedProp = makeProposal({ id: 'P-001', status: 'revised', round: 1, updated_round: 2 });
  const priorOpenProp = makeProposal({ id: 'P-002', status: 'open', round: 1, updated_round: 1 });

  const quickRound = makeRound({ number: DEPTH_PRESETS.quick.minRounds });
  const quickRes = evaluateExit([revisedProp, priorOpenProp], [quickRound], quickRound.number, DEPTH_PRESETS.quick.maxRounds, {
    minRounds: DEPTH_PRESETS.quick.minRounds,
    blockOnOpenItems: DEPTH_PRESETS.quick.blockOnOpenItems,
    requireCrossReviewSignOff: false,
  });
  assert.equal(quickRes.end, true);
  assert.equal(quickRes.reason, 'early_exit');

  for (const preset of [DEPTH_PRESETS.standard, DEPTH_PRESETS.deep]) {
    const r = makeRound({
      number: preset.minRounds,
      cross_review_outputs: [
        makeTurn('a1', 'Researcher', { sign_off: { verdict: 'approve', note: 'OK' } }),
        makeTurn('a2', 'Fact-checker', { sign_off: { verdict: 'approve', note: 'OK' } }),
      ],
    });
    const revRes = evaluateExit([revisedProp], [r], r.number, preset.maxRounds, {
      minRounds: preset.minRounds,
      blockOnOpenItems: preset.blockOnOpenItems,
      requireCrossReviewSignOff: true,
    });
    assert.equal(revRes.end, false);
    assert.match(revRes.blockedReason ?? '', /1 open proposal awaiting disposition/);

    const oldRes = evaluateExit([priorOpenProp], [r], r.number, preset.maxRounds, {
      minRounds: preset.minRounds,
      blockOnOpenItems: preset.blockOnOpenItems,
      requireCrossReviewSignOff: true,
    });
    assert.equal(oldRes.end, false);
    assert.match(oldRes.blockedReason ?? '', /1 open proposal awaiting disposition/);
  }
});

test('6. revised proposal auto-accepts only with post-revision agreements from all non-authors', () => {
  const revised = makeProposal({
    id: 'P-001',
    status: 'revised',
    author_agent: 'a1',
    round: 1,
    updated_round: 2,
    implicit_agreed_by: ['a1', 'a2'],
  });
  const r1 = makeRound({
    number: 1,
    agent_outputs: [
      makeTurn('a1', 'Researcher', {}),
      makeTurn('a2', 'Fact-checker', { agreements: [{ ref: 'P-001', note: 'Agreed pre-revision' }] }),
    ],
  });
  // Pre-revision agreement in R1 does NOT satisfy updated_round = 2
  const preRes = autoAcceptAgreedProposals([revised], 2, [r1], [], 2000);
  assert.equal(preRes.acceptedProposalIds.length, 0);
  assert.equal(preRes.nextLedger[0].status, 'revised');

  // Post-revision agreement in R2 DOES satisfy updated_round = 2
  const r2Turns = [
    makeTurn('a1', 'Researcher', {}),
    makeTurn('a2', 'Fact-checker', { agreements: [{ ref: 'P-001', note: 'Agreed post-revision' }] }),
  ];
  const postRes = autoAcceptAgreedProposals([revised], 2, [r1], r2Turns, 2500);
  assert.deepEqual(postRes.acceptedProposalIds, ['P-001']);
  assert.equal(postRes.nextLedger[0].status, 'accepted');
});

test('7. markUnresolvedItemsOnRunEnd stamps unresolved: true on both open and revised proposals', () => {
  const items: LedgerItemRecord[] = [
    makeProposal({ id: 'P-001', status: 'open' }),
    makeProposal({ id: 'P-002', status: 'revised' }),
    makeProposal({ id: 'P-003', status: 'accepted' }),
  ];
  const res = markUnresolvedItemsOnRunEnd(items, 3, 3000);
  assert.deepEqual(res.unresolvedIds, ['P-001', 'P-002']);
  assert.equal(res.nextLedger[0].unresolved, true);
  assert.equal(res.nextLedger[1].unresolved, true);
  assert.equal(res.nextLedger[2].unresolved, undefined);
});

test('8. matches on a resolved objection without new evidence stays closed; with new evidence reopens', () => {
  const resolved = makeObjection({
    id: 'O-001',
    status: 'resolved',
    raise_count: 1,
    raises_by_agent: { a2: 1 },
    evidence: 'TROPEX tactical parameters are classified and only summarized publicly',
  });

  // Same evidence -> stays resolved, raise_count unchanged
  const noNewEv = applyLedgerOperations(
    'proj-lc',
    2,
    [resolved],
    [
      {
        op: 'create',
        type: 'objection',
        text: 'Still concerned about TROPEX',
        severity: 'medium',
        author: 'a2',
        target: 'P-001',
        evidence: 'TROPEX tactical parameters are classified and only summarized publicly',
        fix: 'Restrict scope',
        matches: 'O-001',
      },
    ],
    agentsMap,
    [],
    2000
  );
  assert.equal(noNewEv.nextLedger[0].status, 'resolved');
  assert.equal(noNewEv.nextLedger[0].raise_count, 1);
  assert.deepEqual(noNewEv.nextLedger[0].raises_by_agent, { a2: 1 });
  assert.match(noNewEv.nextLedger[0].history?.at(-1)?.note ?? '', /Re-raise without new evidence ignored, round 2/);

  // Distinct new evidence (similarity < 0.6) -> reopens and increments raise_count
  const withNewEv = applyLedgerOperations(
    'proj-lc',
    2,
    [resolved],
    [
      {
        op: 'create',
        type: 'objection',
        text: 'New discrepancy found in fleet tonnage budget',
        severity: 'high',
        author: 'a2',
        target: 'P-001',
        evidence: 'Audit of IISS 2026 appendix shows three destroyer inductions slipped past fiscal year',
        fix: 'Update timeline estimates with source note',
        matches: 'O-001',
      },
    ],
    agentsMap,
    [],
    2500
  );
  assert.equal(withNewEv.nextLedger[0].status, 'open');
  assert.equal(withNewEv.nextLedger[0].raise_count, 2);
  assert.deepEqual(withNewEv.nextLedger[0].raises_by_agent, { a2: 2 });
});

test('9. maintained objection blocks Orchestrator resolved (same-round cross-review and cross-round silent author), allowed after withdrawal', () => {
  const prop = makeProposal({ id: 'P-001', status: 'revised', updated_round: 2 });
  const obj = makeObjection({ id: 'O-001', author_agent: 'a2', author_name: 'Fact-checker', target_id: 'P-001', status: 'open' });
  const resolveOp: LedgerOperation[] = [
    { op: 'update', id: 'O-001', status: 'resolved', text: null, note: 'Fixed by P-001' },
  ];

  // Same-round War Tactics O-001 case: author marks maintained in cross_review_outputs
  const sameRoundOutputs = [
    makeTurn('a1', 'Researcher', { position_changes: [{ ref: 'P-001', change: 'revised', note: 'Bounded' }] }),
    makeTurn('a2', 'Fact-checker', { position_changes: [{ ref: 'O-001', change: 'maintained', note: 'Still open' }] }),
  ];
  const blockedSame = applyLedgerOperations('proj-lc', 2, [prop, obj], resolveOp, agentsMap, sameRoundOutputs, 2000);
  assert.equal(blockedSame.nextLedger.find((i) => i.id === 'O-001')?.status, 'open');
  assert.ok(blockedSame.rejectedOps.some((r) => r.includes('maintained')));
  assert.match(blockedSame.nextLedger.find((i) => i.id === 'O-001')?.history?.at(-1)?.note ?? '', /maintained/);

  // Cross-round case: author maintained in R1 and is silent in R2 while target P-001 is unchanged
  const propUnchanged = makeProposal({ id: 'P-001', status: 'revised', updated_round: 1 });
  const r1 = makeRound({
    number: 1,
    agent_outputs: [
      makeTurn('a2', 'Fact-checker', { position_changes: [{ ref: 'O-001', change: 'maintained', note: 'Still open' }] }),
    ],
  });
  const blockedCross = applyLedgerOperations('proj-lc', 2, [propUnchanged, obj], resolveOp, agentsMap, [], 2000, [r1]);
  assert.equal(blockedCross.nextLedger.find((i) => i.id === 'O-001')?.status, 'open');
  assert.ok(blockedCross.rejectedOps.some((r) => r.includes('maintained')));

  // Allowed once author withdraws in R2
  const withdrawOutputs = [
    makeTurn('a2', 'Fact-checker', { position_changes: [{ ref: 'O-001', change: 'withdrawn', note: 'Resolved now' }] }),
  ];
  const allowed = applyLedgerOperations('proj-lc', 2, [prop, obj], resolveOp, agentsMap, withdrawOutputs, 2500, [r1]);
  assert.equal(allowed.nextLedger.find((i) => i.id === 'O-001')?.status, 'resolved');
});

test('10. Tier (d) ambiguity: two same-severity null-target candidates are not paired', () => {
  const ops: LedgerOperation[] = [
    {
      op: 'create',
      type: 'objection',
      text: 'Ambiguous orchestrator summary objection A',
      severity: 'medium',
      author: 'a2',
      target: null,
      evidence: 'Evidence A',
      fix: 'Fix A',
      matches: null,
    },
    {
      op: 'create',
      type: 'objection',
      text: 'Ambiguous orchestrator summary objection B',
      severity: 'medium',
      author: 'a2',
      target: null,
      evidence: 'Evidence B',
      fix: 'Fix B',
      matches: null,
    },
  ];
  const turns = [
    makeTurn('a2', 'Fact-checker', {
      objections: [
        {
          target: 'P-001',
          text: 'Reworded agent objection one',
          severity: 'medium',
          evidence: 'Ev 1',
          fix: 'Fix 1',
          repeats: null,
        },
      ],
    }),
  ];
  const applied = applyLedgerOperations('proj-lc', 1, [], ops, agentsMap, turns, 1000);
  const cov = ensureObjectionCoverage('proj-lc', 1, applied.nextLedger, ops, agentsMap, turns, applied, 1000);
  assert.equal(cov.addedIds.length, 1, 'Ambiguous Tier (d) candidates must not be paired');
});

test('11. four-digit IDs (O-1000, P-1000) are recognized across nextLedgerId and resolution reference parsing', () => {
  const p999 = makeProposal({ id: 'P-999', status: 'accepted' });
  const o999 = makeObjection({ id: 'O-999', status: 'open', target_id: null });
  assert.equal(nextLedgerId([p999], 'proposal'), 'P-1000');
  assert.equal(nextLedgerId([o999], 'objection'), 'O-1000');

  const p1000 = makeProposal({ id: 'P-1000', status: 'accepted' });
  const o1000 = makeObjection({ id: 'O-1000', status: 'open', target_id: null });
  const resolved = applyLedgerOperations(
    'proj-lc',
    2,
    [p1000, o1000],
    [{ op: 'update', id: 'O-1000', status: 'resolved', text: null, note: 'Addressed by P-1000' }],
    agentsMap,
    [],
    2000
  );
  assert.equal(resolved.nextLedger.find((i) => i.id === 'O-1000')?.status, 'resolved');
});

test('12. revised proposals appear in getAwaitingResponseItems, formatLedgerForContext open section, and orchestrator disposition section', () => {
  const revised = makeProposal({
    id: 'P-001',
    status: 'revised',
    author_agent: 'a1',
    author_name: 'Researcher',
    round: 1,
    updated_round: 2,
    text: 'Revised framework scope proposal',
  });
  const awaiting = getAwaitingResponseItems('a2', [revised], [], [], []);
  assert.deepEqual(awaiting.map((i) => i.id), ['P-001']);

  const formatted = formatLedgerForContext([revised]);
  assert.match(formatted, /Open & Active Items[\s\S]*P-001 \(proposal, revised\)/);
  assert.doesNotMatch(formatted, /Resolved \/ Closed \/ Superseded Items[\s\S]*P-001/);

  const req: RequirementRecord = {
    id: 'req-1',
    project_id: 'proj-lc',
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: 'Test',
        objective: 'Goal',
        problem: 'Problem',
        intended_outcome: 'Success',
      },
      final_output: {
        deliverable: 'Report',
        format: 'txt',
        structure: 'Structured report',
        confirmed: true,
      },
      functional_requirements: [],
      non_functional_requirements: [],
      constraints: [],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
    created_by: 'orchestrator',
    created_at: 1,
    updated_at: 1,
    approved_at: 1,
  };

  const orchCtx = buildOrchestratorUpdateContext({
    orchestrator: makeAgent('orch', 'Orchestrator', -1, 'orchestrator'),
    orchestratorPrompt: 'You are the orchestrator.',
    approvedReq: req,
    ledger: [revised],
    previousSummary: 'Summary.',
    round: makeRound({ number: 3 }),
    contextWindow: 32_000,
  });
  assert.equal(orchCtx.ok, true);
  if (orchCtx.ok) {
    assert.match(orchCtx.messages[0].content, /Proposals awaiting disposition/);
    assert.match(orchCtx.messages[1].content, /Proposals awaiting disposition/);
    assert.match(orchCtx.messages[1].content, /P-001 \(revised, by Researcher, open 2 rounds\)/);
  }
});

test('13. verbatim War Tactics P-002/P-004 duplicate is suppressed via overlap rule while negative cases pass through', () => {
  const p002Text =
    'Require all quantitative claims regarding Indian Navy fleet size, aircraft carrier deployment timelines, and patrol vessel counts to be explicitly cited from verifiable public domain sources (such as the International Institute for Strategic Studies Military Balance or official Indian Ministry of Defence annual reports) and labeled as open-source estimates with an uncertainty margin of +/- 1 hull/vessel due to constant commissioning and decommissioning cycles.';
  const p004Text =
    'Require all quantitative claims regarding Indian Navy fleet size, aircraft carrier deployment timelines, and comparative force ratios to be explicitly cited using credible open-source defense databases (e.g., IISS Military Balance) or official Ministry of Defence reports, including explicit uncertainty margins where data is generalized or estimated.';

  const p002 = makeProposal({
    id: 'P-002',
    status: 'accepted',
    text: p002Text,
    author_agent: 'a2',
    author_name: 'Fact-checker',
    round: 1,
  });

  // Positive: verbatim P-004 suppressed and note records jaccard and overlap
  const dupRes = applyLedgerOperations(
    'proj-lc',
    2,
    [p002],
    [
      {
        op: 'create',
        type: 'proposal',
        text: p004Text,
        severity: null,
        author: 'a1',
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
    ],
    agentsMap,
    [],
    2000
  );
  assert.equal(dupRes.nextLedger.length, 1);
  assert.equal(dupRes.appliedCreates.length, 0);
  assert.equal(dupRes.nextLedger[0].status, 'accepted');
  const note = dupRes.nextLedger[0].history?.at(-1)?.note ?? '';
  assert.match(note, /duplicate suppressed/);
  assert.match(note, /jaccard 0\.39, overlap 0\.62/);

  // Negative (i): short SSBN proposal vs long P-002
  const neg1Res = applyLedgerOperations(
    'proj-lc',
    2,
    [p002],
    [
      {
        op: 'create',
        type: 'proposal',
        text: 'Add a section on submarine deterrence and SSBN patrols',
        severity: null,
        author: 'a3',
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
    ],
    agentsMap,
    [],
    2100
  );
  assert.equal(neg1Res.nextLedger.length, 2);
  assert.deepEqual(neg1Res.appliedCreates, ['P-003']);

  // Negative (ii): different topics sharing generic words ("require", "all", "claims")
  const genericBase = makeProposal({
    id: 'P-020',
    status: 'accepted',
    text: 'Require all cost claims regarding logistics warehouse leases and regional staffing schedules to be reviewed monthly by operations leadership before budget approval.',
    author_agent: 'a1',
    author_name: 'Researcher',
    round: 1,
  });
  const neg2Res = applyLedgerOperations(
    'proj-lc',
    2,
    [genericBase],
    [
      {
        op: 'create',
        type: 'proposal',
        text: 'Require all quality claims regarding bakery fermentation timers and oven calibration checklists to be logged daily by shift supervisors before packaging.',
        severity: null,
        author: 'a2',
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
    ],
    agentsMap,
    [],
    2200
  );
  assert.equal(neg2Res.nextLedger.length, 2);
  assert.deepEqual(neg2Res.appliedCreates, ['P-021']);

  // Negative (iii): fewer than 12 content tokens with high overlap vs P-002
  const neg3Res = applyLedgerOperations(
    'proj-lc',
    2,
    [p002],
    [
      {
        op: 'create',
        type: 'proposal',
        text: 'Cite Indian Navy fleet size and carrier deployment timelines from official reports',
        severity: null,
        author: 'a3',
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
    ],
    agentsMap,
    [],
    2300
  );
  assert.equal(neg3Res.nextLedger.length, 2);
  assert.deepEqual(neg3Res.appliedCreates, ['P-003']);
});

