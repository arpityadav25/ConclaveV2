import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { collabRunSettingKey, db } from '@/db';
import type {
  AgentRecord,
  CollabRunRecord,
  LedgerItemRecord,
  RequirementRecord,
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

const { applyUserDecision, getDecisionsNeeded } = await import('./userDecisions');
const { withProjectOperationLock } = await import('./locks');
const { ENGINE_RULES_VERSION } = await import('./depth');
const { buildFinalOutputPartContext, buildUnresolvedLedgerList } = await import(
  './finalOutputLogic'
);
const { formatLedgerPlainText } = await import('@/utils/textExportFormatters');
const { LedgerTab } = await import('@/pages/collaboration/LedgerTab');
const { ApprovedRequirementChangeNotice } = await import(
  '@/pages/collaboration/DecisionsNeededPanel'
);

async function resetDbForProject(
  projectId: string,
  status: CollabRunRecord['status'] | null,
  items: LedgerItemRecord[]
) {
  await db.ledger_items.where('project_id').equals(projectId).delete();
  await db.settings.delete(collabRunSettingKey(projectId));
  if (status) {
    const run: CollabRunRecord = {
      project_id: projectId,
      status,
      depth: 'standard',
      min_rounds: 2,
      max_rounds: 6,
      token_budget: 200_000,
      current_round: 3,
      current_agent_id: null,
      current_agent_name: null,
      end_reason: status === 'ended' ? 'early_exit' : null,
      end_explanation: null,
      deadlocked_objection_ids: [],
      skipped_agents: [],
      tokens_in: 1000,
      tokens_out: 500,
      tokens_thinking: 0,
      test_mode: false,
      test_scenario: null,
      approved_requirements_id: 'r1',
      approved_requirements_version: 1,
      paused_error: null,
      pause_requested: false,
      engine_rules_version: 10,
      started_at: 1000,
      ended_at: status === 'ended' ? 2000 : null,
      updated_at: 2000,
    };
    await db.settings.put({
      key: collabRunSettingKey(projectId),
      value: JSON.stringify(run),
      updated_at: 2000,
    });
  }
  if (items.length > 0) {
    await db.ledger_items.bulkPut(items);
  }
}

function makeItem(
  projectId: string,
  overrides: Partial<LedgerItemRecord> & Pick<LedgerItemRecord, 'id' | 'type' | 'text'>
): LedgerItemRecord {
  return {
    project_id: projectId,
    author_agent: 'agent-1',
    author_name: 'Architect',
    round: 1,
    updated_round: 2,
    severity: overrides.type === 'objection' || overrides.type === 'open_issue' ? 'high' : null,
    status: overrides.type === 'decision' ? 'active' : 'open',
    created_at: 1000,
    history: [{ round: 1, action: 'created', status: 'open', note: 'Created', at: 1000 }],
    ...overrides,
  };
}

test('1. getDecisionsNeeded filters eligible items and attaches dependent objections & escalation note', () => {
  const projectId = 'p-ud-1';
  const ledger: LedgerItemRecord[] = [
    makeItem(projectId, {
      id: 'P-001',
      type: 'proposal',
      text: 'REQUIREMENT CHANGE: Increase target word count to 2,000 words.',
      requires_user_approval: true,
      unresolved: true,
    }),
    makeItem(projectId, {
      id: 'P-002',
      type: 'proposal',
      text: 'Revised escalated proposal',
      status: 'revised',
      escalated: true,
      history: [
        { round: 2, action: 'updated', status: 'revised', note: 'Escalated to user: First note', at: 2000 },
        { round: 3, action: 'updated', status: 'revised', note: 'Escalated to user: Pick option A or B.', at: 3000 },
      ],
    }),
    makeItem(projectId, {
      id: 'P-003',
      type: 'proposal',
      text: 'Normal open proposal',
      status: 'open',
    }),
    makeItem(projectId, {
      id: 'P-004',
      type: 'proposal',
      text: 'REQUIREMENT CHANGE: Already approved earlier.',
      status: 'accepted',
      requires_user_approval: true,
    }),
    makeItem(projectId, {
      id: 'O-001',
      type: 'objection',
      text: 'Closed pending P-001',
      status: 'resolved',
      resolution_pending_decision: ['P-001'],
    }),
    makeItem(projectId, {
      id: 'O-002',
      type: 'objection',
      text: 'Escalated objection',
      status: 'open',
      escalated: true,
      history: [
        { round: 3, action: 'updated', status: 'open', note: 'Escalated to user: Needs risk call.', at: 3000 },
      ],
    }),
    makeItem(projectId, {
      id: 'O-003',
      type: 'objection',
      text: 'Non-escalated open objection',
      status: 'open',
    }),
    makeItem(projectId, {
      id: 'I-001',
      type: 'open_issue',
      text: 'Escalated open issue',
      status: 'open',
      escalated: true,
      history: [
        { round: 4, action: 'updated', status: 'open', note: 'Escalated to user: Confirm deadline.', at: 4000 },
      ],
    }),
    makeItem(projectId, {
      id: 'D-001',
      type: 'decision',
      text: 'Active decision',
      status: 'active',
    }),
  ];

  const entries = getDecisionsNeeded(ledger);
  assert.deepEqual(
    entries.map((e) => e.item.id),
    ['P-001', 'P-002', 'O-002', 'I-001']
  );

  assert.equal(entries[0].kind, 'requirement_change');
  assert.equal(entries[0].isRequirementChange, true);
  assert.deepEqual(entries[0].dependentObjections, ['O-001']);
  assert.equal(entries[0].escalationNote, null);

  assert.equal(entries[1].kind, 'proposal');
  assert.equal(entries[1].isRequirementChange, false);
  assert.equal(entries[1].escalationNote, 'Pick option A or B.');

  assert.equal(entries[2].kind, 'escalated_objection');
  assert.equal(entries[2].escalationNote, 'Needs risk call.');

  assert.equal(entries[3].kind, 'escalated_open_issue');
  assert.equal(entries[3].escalationNote, 'Confirm deadline.');
});

test('2. applyUserDecision rejects non-ended runs and active final-output locks', async () => {
  const projectId = 'p-ud-2';
  const item = makeItem(projectId, {
    id: 'P-001',
    type: 'proposal',
    text: 'REQUIREMENT CHANGE: Allow offline sync.',
    requires_user_approval: true,
  });

  for (const status of [null, 'idle', 'running', 'paused'] as const) {
    await resetDbForProject(projectId, status, [item]);
    await assert.rejects(
      () => applyUserDecision(projectId, 'P-001', 'approved'),
      /after the review has finished/i
    );
  }

  await resetDbForProject(projectId, 'ended', [item]);
  await withProjectOperationLock(`final-output:${projectId}`, 'Final output generation', async () => {
    await assert.rejects(
      () => applyUserDecision(projectId, 'P-001', 'approved'),
      /final output generation is in progress/i
    );
  });

  const stillOpen = await db.ledger_items.get([projectId, 'P-001']);
  assert.equal(stillOpen?.status, 'open');
  assert.equal(stillOpen?.user_decision, undefined);
});

test('3. applyUserDecision approves and rejects proposals while keeping requires_user_approval', async () => {
  const projectId = 'p-ud-3';
  await resetDbForProject(projectId, 'ended', [
    makeItem(projectId, {
      id: 'P-001',
      type: 'proposal',
      text: 'REQUIREMENT CHANGE: Raise cap to 50.',
      requires_user_approval: true,
      unresolved: true,
      escalated: true,
    }),
    makeItem(projectId, {
      id: 'P-002',
      type: 'proposal',
      text: 'Escalated fallback proposal',
      status: 'revised',
      escalated: true,
      unresolved: true,
    }),
  ]);

  const approved = await applyUserDecision(projectId, 'P-001', 'approved', 'Looks reasonable');
  assert.equal(approved.item.status, 'accepted');
  assert.equal(approved.item.requires_user_approval, true);
  assert.equal(approved.item.unresolved, undefined);
  assert.equal(approved.item.escalated, undefined);
  assert.equal(approved.item.user_decision?.decision, 'approved');
  assert.equal(approved.item.user_decision?.note, 'Looks reasonable');
  assert.equal(
    approved.item.history?.at(-1)?.note,
    'Decided by you: approved Looks reasonable'
  );

  const rejected = await applyUserDecision(projectId, 'P-002', 'rejected');
  assert.equal(rejected.item.status, 'rejected');
  assert.equal(rejected.item.unresolved, undefined);
  assert.equal(rejected.item.escalated, undefined);
  assert.equal(rejected.item.user_decision?.decision, 'rejected');
  assert.equal(rejected.item.user_decision?.note, undefined);
  assert.equal(rejected.item.history?.at(-1)?.note, 'Decided by you: rejected');
});

test('4. applyUserDecision enforces required note and allowed actions for escalated objections and open issues', async () => {
  const projectId = 'p-ud-4';
  await resetDbForProject(projectId, 'ended', [
    makeItem(projectId, {
      id: 'O-001',
      type: 'objection',
      text: 'Potential latency spike',
      escalated: true,
      unresolved: true,
    }),
    makeItem(projectId, {
      id: 'O-002',
      type: 'objection',
      text: 'Missing retry policy',
      escalated: true,
      unresolved: true,
    }),
    makeItem(projectId, {
      id: 'I-001',
      type: 'open_issue',
      text: 'Which region hosts primary DB?',
      escalated: true,
      unresolved: true,
    }),
  ]);

  await assert.rejects(
    () => applyUserDecision(projectId, 'O-001', 'resolved', '   '),
    /note is required/i
  );
  await assert.rejects(
    () => applyUserDecision(projectId, 'O-001', 'accepted_risk'),
    /note is required/i
  );
  await assert.rejects(
    () => applyUserDecision(projectId, 'I-001', 'accepted_risk', 'Accepting it'),
    /only be marked resolved/i
  );
  await assert.rejects(
    () => applyUserDecision(projectId, 'I-001', 'resolved', ''),
    /note is required/i
  );

  const objResolved = await applyUserDecision(projectId, 'O-001', 'resolved', 'Benchmarked OK');
  assert.equal(objResolved.item.status, 'resolved');
  assert.equal(objResolved.item.escalated, undefined);
  assert.equal(objResolved.item.unresolved, undefined);
  assert.equal(objResolved.item.user_decision?.decision, 'resolved');

  const objAcceptedRisk = await applyUserDecision(
    projectId,
    'O-002',
    'accepted_risk',
    'Low traffic at launch'
  );
  assert.equal(objAcceptedRisk.item.status, 'accepted_risk');
  assert.equal(objAcceptedRisk.item.user_decision?.decision, 'accepted_risk');

  const issueResolved = await applyUserDecision(projectId, 'I-001', 'resolved', 'Use us-central1');
  assert.equal(issueResolved.item.status, 'resolved');
  assert.equal(issueResolved.item.user_decision?.note, 'Use us-central1');
});

test('5. concurrent double-decision on the same item allows exactly one winner with no lost update', async () => {
  const projectId = 'p-ud-5';
  await resetDbForProject(projectId, 'ended', [
    makeItem(projectId, {
      id: 'P-001',
      type: 'proposal',
      text: 'REQUIREMENT CHANGE: Enable export.',
      requires_user_approval: true,
    }),
  ]);

  const outcomes = await Promise.allSettled([
    applyUserDecision(projectId, 'P-001', 'approved', 'First choice'),
    applyUserDecision(projectId, 'P-001', 'rejected', 'Second choice'),
  ]);

  const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
  const rejected = outcomes.filter((o) => o.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);

  const stored = await db.ledger_items.get([projectId, 'P-001']);
  assert.ok(stored);
  assert.equal(
    stored.history?.filter((h) => h.note.startsWith('Decided by you:')).length,
    1
  );
});

test('6. requirement-change approval clears and rejection reopens dependent objections atomically', async () => {
  const projectId = 'p-ud-6';
  await resetDbForProject(projectId, 'ended', [
    makeItem(projectId, {
      id: 'P-001',
      type: 'proposal',
      text: 'REQUIREMENT CHANGE: Raise budget ceiling.',
      requires_user_approval: true,
      unresolved: true,
    }),
    makeItem(projectId, {
      id: 'P-002',
      type: 'proposal',
      text: 'REQUIREMENT CHANGE: Extend timeline by 2 weeks.',
      requires_user_approval: true,
      unresolved: true,
    }),
    makeItem(projectId, {
      id: 'O-001',
      type: 'objection',
      text: 'Budget too tight',
      status: 'resolved',
      resolution_pending_decision: ['P-001'],
    }),
    makeItem(projectId, {
      id: 'O-002',
      type: 'objection',
      text: 'Schedule & budget conflict',
      status: 'resolved',
      resolution_pending_decision: ['P-001', 'P-002'],
    }),
  ]);

  const approveRes = await applyUserDecision(projectId, 'P-001', 'approved');
  assert.deepEqual(approveRes.affectedObjectionIds.sort(), ['O-001', 'O-002']);

  const o1AfterApprove = await db.ledger_items.get([projectId, 'O-001']);
  assert.equal(o1AfterApprove?.status, 'resolved');
  assert.equal(o1AfterApprove?.resolution_pending_decision, undefined);
  assert.equal(o1AfterApprove?.history?.at(-1)?.note, 'Pending decision P-001 approved');

  const o2AfterApprove = await db.ledger_items.get([projectId, 'O-002']);
  assert.equal(o2AfterApprove?.status, 'resolved');
  assert.deepEqual(o2AfterApprove?.resolution_pending_decision, ['P-002']);
  assert.equal(o2AfterApprove?.history?.at(-1)?.note, 'Pending decision P-001 approved');

  const rejectRes = await applyUserDecision(projectId, 'P-002', 'rejected', 'Hard deadline');
  assert.deepEqual(rejectRes.affectedObjectionIds, ['O-002']);

  const o2AfterReject = await db.ledger_items.get([projectId, 'O-002']);
  assert.equal(o2AfterReject?.status, 'open');
  assert.equal(o2AfterReject?.unresolved, true);
  assert.equal(o2AfterReject?.resolution_pending_decision, undefined);
  assert.equal(
    o2AfterReject?.history?.at(-1)?.note,
    'Reopened: P-002 was rejected by you'
  );
});

test('7. ineligible ledger items are rejected without mutation', async () => {
  const projectId = 'p-ud-7';
  await resetDbForProject(projectId, 'ended', [
    makeItem(projectId, {
      id: 'P-010',
      type: 'proposal',
      text: 'Regular proposal',
      status: 'open',
    }),
    makeItem(projectId, {
      id: 'P-011',
      type: 'proposal',
      text: 'REQUIREMENT CHANGE: Already done',
      status: 'accepted',
      requires_user_approval: true,
    }),
    makeItem(projectId, {
      id: 'O-010',
      type: 'objection',
      text: 'Non-escalated concern',
      status: 'open',
    }),
    makeItem(projectId, {
      id: 'D-010',
      type: 'decision',
      text: 'Locked decision',
      status: 'active',
    }),
  ]);

  await assert.rejects(() => applyUserDecision(projectId, 'P-010', 'approved'), /not eligible/i);
  await assert.rejects(() => applyUserDecision(projectId, 'P-011', 'rejected'), /not eligible/i);
  await assert.rejects(
    () => applyUserDecision(projectId, 'O-010', 'resolved', 'done'),
    /not eligible/i
  );
  await assert.rejects(
    () => applyUserDecision(projectId, 'D-010', 'resolved', 'done'),
    /not eligible/i
  );
  await assert.rejects(
    () => applyUserDecision(projectId, 'P-999', 'approved'),
    /not found/i
  );
});

test('8. LedgerTab SSR renders Decisions needed panel, disabled state, Decided by you badge, and approval notice', () => {
  const pendingProp = makeItem('p-ssr', {
    id: 'P-001',
    type: 'proposal',
    text: 'REQUIREMENT CHANGE: Increase target length to 2,000 words.',
    requires_user_approval: true,
  });
  const dependentObj = makeItem('p-ssr', {
    id: 'O-001',
    type: 'objection',
    text: 'Length conflicts with brief.',
    status: 'resolved',
    resolution_pending_decision: ['P-001'],
  });
  const decidedProp = makeItem('p-ssr', {
    id: 'P-002',
    type: 'proposal',
    text: 'REQUIREMENT CHANGE: Drop appendix.',
    status: 'accepted',
    requires_user_approval: true,
    user_decision: {
      decision: 'approved',
      note: 'Keep it concise',
      decided_at: 5000,
    },
  });

  const baseProps = {
    projectName: 'Demo',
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
    ledgerStatuses: ['open', 'resolved', 'accepted'],
    roundNumbers: [1, 2],
    ledgerAuthors: ['Architect'],
    onSelectLedgerId: () => {},
    relatedLedgerItems: [],
  };

  const pendingHtml = renderToStaticMarkup(
    React.createElement(LedgerTab, {
      ...baseProps,
      allLedger: [pendingProp, dependentObj, decidedProp],
      filteredLedger: [pendingProp, dependentObj, decidedProp],
      selectedLedgerId: 'P-002',
      selectedLedgerItem: decidedProp,
      runStatus: 'paused',
    })
  );

  assert.ok(pendingHtml.includes('Decisions needed (1)'));
  assert.ok(pendingHtml.includes('Requirement change: needs your approval'));
  assert.ok(pendingHtml.includes('Objections closed on the basis of this change:'));
  assert.ok(pendingHtml.includes('O-001'));
  assert.ok(pendingHtml.includes('Decisions can be made after the review has finished'));
  assert.ok(pendingHtml.includes('Decided by you'));
  assert.ok(pendingHtml.includes('Keep it concise'));

  const clearHtml = renderToStaticMarkup(
    React.createElement(LedgerTab, {
      ...baseProps,
      allLedger: [decidedProp],
      filteredLedger: [decidedProp],
      selectedLedgerId: null,
      selectedLedgerItem: null,
      runStatus: 'ended',
    })
  );
  assert.equal(clearHtml.includes('Decisions needed ('), false);

  const noticeHtml = renderToStaticMarkup(
    React.createElement(ApprovedRequirementChangeNotice, {
      notice: {
        itemId: 'P-001',
        text: 'REQUIREMENT CHANGE: Increase target length to 2,000 words.',
      },
      onDismiss: () => {},
    })
  );
  assert.ok(noticeHtml.includes('This does not edit your Requirements.'));
  assert.ok(noticeHtml.includes('Create new version'));
  assert.ok(noticeHtml.includes('Copy change text'));
});

test('9. formatLedgerPlainText prints Decided by you and suppresses NEEDS YOUR DECISION for decided items', () => {
  const undecided = makeItem('p-exp', {
    id: 'P-001',
    type: 'proposal',
    text: 'REQUIREMENT CHANGE: Raise cap to 20.',
    requires_user_approval: true,
  });
  const decidedWithNote = makeItem('p-exp', {
    id: 'P-002',
    type: 'proposal',
    text: 'REQUIREMENT CHANGE: Raise cap to 30.',
    status: 'accepted',
    requires_user_approval: true,
    user_decision: {
      decision: 'approved',
      note: 'Approved for v2',
      decided_at: 5000,
    },
  });
  const decidedNoNote = makeItem('p-exp', {
    id: 'P-003',
    type: 'proposal',
    text: 'REQUIREMENT CHANGE: Remove step 4.',
    status: 'rejected',
    requires_user_approval: true,
    user_decision: {
      decision: 'rejected',
      decided_at: 5000,
    },
  });

  const txt = formatLedgerPlainText('Demo', [undecided, decidedWithNote, decidedNoNote], '2026-12-22');
  const p1 = txt.slice(txt.indexOf('P-001 |'), txt.indexOf('P-002 |'));
  const p2 = txt.slice(txt.indexOf('P-002 |'), txt.indexOf('P-003 |'));
  const p3 = txt.slice(txt.indexOf('P-003 |'));

  assert.ok(p1.includes('NEEDS YOUR DECISION'));
  assert.equal(p2.includes('NEEDS YOUR DECISION'), false);
  assert.ok(p2.includes('Decided by you: approved - Approved for v2'));
  assert.equal(p3.includes('NEEDS YOUR DECISION'), false);
  assert.ok(p3.includes('Decided by you: rejected'));
  assert.equal(p3.includes('Decided by you: rejected -'), false);
});

test('10. Final Output context treats approved req-change as accepted and excludes decided proposals from unresolved/caveats; ENGINE_RULES_VERSION stays 10', async () => {
  assert.equal(ENGINE_RULES_VERSION, 10);

  const projectId = 'p-ud-10';
  await resetDbForProject(projectId, 'ended', [
    makeItem(projectId, {
      id: 'P-001',
      type: 'proposal',
      text: 'REQUIREMENT CHANGE: Target 2,000 words for deep-dive guide.',
      requires_user_approval: true,
      unresolved: true,
    }),
    makeItem(projectId, {
      id: 'P-002',
      type: 'proposal',
      text: 'REQUIREMENT CHANGE: Switch from markdown to PDF only.',
      requires_user_approval: true,
      unresolved: true,
    }),
    makeItem(projectId, {
      id: 'O-001',
      type: 'objection',
      text: 'Target length ambiguity.',
      status: 'resolved',
      resolution_pending_decision: ['P-001'],
    }),
    makeItem(projectId, {
      id: 'O-002',
      type: 'objection',
      text: 'PDF-only drops web readers.',
      status: 'resolved',
      resolution_pending_decision: ['P-002'],
    }),
  ]);

  await applyUserDecision(projectId, 'P-001', 'approved', 'Good target');
  await applyUserDecision(projectId, 'P-002', 'rejected', 'Keep markdown');

  const updatedLedger = await db.ledger_items.where('project_id').equals(projectId).toArray();
  const unresolved = buildUnresolvedLedgerList(updatedLedger);

  assert.equal(unresolved.some((i) => i.id === 'P-001'), false);
  assert.equal(unresolved.some((i) => i.id === 'P-002'), false);
  assert.equal(unresolved.some((i) => i.id === 'O-001'), false);
  assert.equal(unresolved.some((i) => i.id === 'O-002'), true);

  const orch: AgentRecord = {
    id: 'orch',
    project_id: projectId,
    kind: 'orchestrator',
    name: 'Orchestrator',
    primary_tag: null,
    secondary_tags: [],
    model_id: 'm1',
    position: 0,
    created_at: 1,
    updated_at: 1,
  };
  const req: RequirementRecord = {
    id: 'r1',
    project_id: projectId,
    version: 1,
    status: 'approved',
    created_by: 'user',
    content: {
      project_overview: {
        project_name: 'Guide',
        objective: 'Write a deep-dive guide',
        problem: 'Need clear structure',
        intended_outcome: 'Complete guide',
      },
      functional_requirements: [],
      non_functional_requirements: [],
      constraints: ['Target 1,500 words'],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
    created_at: 1,
    updated_at: 2,
    approved_at: 2,
  };
  const runRec = await db.settings.get(collabRunSettingKey(projectId));
  const runState = JSON.parse(runRec!.value) as CollabRunRecord;
  const rounds: RoundRecord[] = [];

  const ctxResult = buildFinalOutputPartContext({
    part: 'architecture',
    orchestrator: orch,
    orchestratorPrompt: 'You are the orchestrator.',
    projectName: 'Guide',
    approvedReq: req,
    ledger: updatedLedger,
    rounds,
    runState,
    contextWindow: 32_000,
  });

  assert.equal(ctxResult.ok, true);
  if (!ctxResult.ok) return;
  const promptText = ctxResult.messages.map((m) => m.content).join('\n');

  assert.ok(promptText.includes('P-001'));
  assert.ok(promptText.includes('Target 2,000 words for deep-dive guide.'));
  assert.equal(promptText.includes('Proposed change not applied, needs your approval'), false);
});
