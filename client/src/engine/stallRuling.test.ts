import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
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

const {
  applyLedgerOperations,
  applyStallRulings,
  formatLedgerForContext,
  isEscalatedActiveItem,
} = await import('./ledger');
const { parseAndValidateStallRuling } = await import('./validation');
const { detectStall } = await import('./progress');
const { DEPTH_PRESETS } = await import('./depth');
const { evaluateExit, isObjectionDeadlocked } = await import('./exit');
const {
  getAwaitingResponseItems,
  getOwnOpenRaisedItems,
  buildOrchestratorUpdateContext,
} = await import('./context');
const {
  buildUnresolvedLedgerList,
  formatDeterministicUnresolvedList,
} = await import('./finalOutputLogic');
const { buildRunFixture, validateRunFixture } = await import('./runFixture');
const { replayFixture } = await import('./testing/replayHarness');
const { db, collabRunSettingKey } = await import('../db');
const {
  resumeCollaborationRun,
  setCollabTestMode,
  startCollaborationRun,
} = await import('./runner');

import type {
  AgentRecord,
  LedgerItemRecord,
  ModelRecord,
  RequirementRecord,
  RoundAgentOutputRecord,
  RoundRecord,
} from '../db/types';
import type { RunFixture } from './runFixture';

function makeAgent(id: string, name: string, kind: 'orchestrator' | 'agent' = 'agent', pos = 1): AgentRecord {
  return {
    id,
    project_id: 'proj-sr',
    kind,
    name,
    primary_tag: kind === 'orchestrator' ? null : 'system-architect',
    secondary_tags: [],
    model_id: 'model-1',
    position: pos,
    created_at: 1000,
    updated_at: 1000,
  };
}

function makeItem(overrides: Partial<LedgerItemRecord> & { id: string; type: LedgerItemRecord['type'] }): LedgerItemRecord {
  return {
    project_id: 'proj-sr',
    text: `Item ${overrides.id}`,
    author_agent: 'agent-1',
    author_name: 'Architect',
    round: 1,
    severity: overrides.type === 'proposal' || overrides.type === 'decision' ? null : 'medium',
    status: overrides.type === 'decision' ? 'active' : 'open',
    created_at: 1000,
    updated_round: 1,
    history: [],
    ...overrides,
  };
}

function makeTurn(
  agentId: string,
  agentName: string,
  output: NonNullable<RoundAgentOutputRecord['output']>
): RoundAgentOutputRecord {
  return {
    agent_id: agentId,
    agent_name: agentName,
    primary_tag: null,
    position: 1,
    model_used: 'test',
    tokens_in: 10,
    tokens_out: 10,
    latency_ms: 10,
    status: 'valid',
    validation_error: null,
    raw_response: JSON.stringify(output),
    output,
    created_at: 1000,
  };
}

function makeMaintainedObjectionSetup() {
  const agentsById = new Map<string, AgentRecord>([
    ['agent-1', makeAgent('agent-1', 'Architect', 'agent', 1)],
    ['agent-2', makeAgent('agent-2', 'Critic', 'agent', 2)],
    ['orch', makeAgent('orch', 'Orchestrator', 'orchestrator', 0)],
  ]);
  const ledger: LedgerItemRecord[] = [
    makeItem({
      id: 'O-001',
      type: 'objection',
      author_agent: 'agent-1',
      author_name: 'Architect',
      severity: 'high',
      status: 'open',
      text: 'Main-path validation blocks latency budget.',
      evidence: 'Adds 250ms per request.',
      fix: 'Move validation off the critical path.',
    }),
    makeItem({
      id: 'P-REQ',
      type: 'proposal',
      author_agent: 'agent-2',
      author_name: 'Critic',
      severity: null,
      status: 'open',
      text: 'REQUIREMENT CHANGE: Relax latency budget to 2s.',
      requires_user_approval: true,
    }),
  ];
  const roundOutputs: RoundAgentOutputRecord[] = [
    makeTurn('agent-1', 'Architect', {
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [{ ref: 'O-001', change: 'maintained', note: 'Still blocks SLA.' }],
    }),
  ];
  return { agentsById, ledger, roundOutputs };
}

test('4. stall_ruling bypasses maintained stance check only when source is stall_ruling', () => {
  const { agentsById, ledger, roundOutputs } = makeMaintainedObjectionSetup();

  // Normal orchestrator_update MUST still reject resolving a maintained objection
  const normal = applyLedgerOperations(
    'proj-sr',
    3,
    ledger,
    [
      {
        op: 'update',
        id: 'O-001',
        status: 'resolved',
        text: null,
        note: 'Tie-break resolution.',
      },
    ],
    agentsById,
    roundOutputs,
    5000
  );
  assert.equal(normal.nextLedger.find((i) => i.id === 'O-001')?.status, 'open');
  assert.ok(normal.rejectedOps.some((e) => /maintained/i.test(e)));

  // Stall ruling bypasses the maintained stance check, stamps ruled_round, and records prefix
  const ruled = applyLedgerOperations(
    'proj-sr',
    3,
    ledger,
    [
      {
        op: 'update',
        id: 'O-001',
        status: 'resolved',
        text: null,
        note: 'Proceed with async validation worker.',
        source: 'stall_ruling',
      },
    ],
    agentsById,
    roundOutputs,
    5000
  );
  const o1 = ruled.nextLedger.find((i) => i.id === 'O-001')!;
  assert.equal(o1.status, 'resolved');
  assert.equal(o1.ruled_round, 3);
  assert.equal(
    o1.history?.at(-1)?.note,
    'Orchestrator ruling (stall): Proceed with async validation worker.'
  );
});

test('5. stall_ruling requires non-empty note and still blocks accepting requires_user_approval proposals', () => {
  const { agentsById, ledger, roundOutputs } = makeMaintainedObjectionSetup();

  // Empty note rejected by applyLedgerOperations
  const emptyNote = applyLedgerOperations(
    'proj-sr',
    3,
    ledger,
    [
      {
        op: 'update',
        id: 'O-001',
        status: 'resolved',
        text: null,
        note: '   ',
        source: 'stall_ruling',
      },
    ],
    agentsById,
    roundOutputs,
    5000
  );
  assert.equal(emptyNote.nextLedger.find((i) => i.id === 'O-001')?.status, 'open');
  assert.ok(emptyNote.rejectedOps.some((e) => /non-empty note/i.test(e)));

  // Accepting a requires_user_approval proposal MUST still be rejected
  const acceptReq = applyStallRulings(
    'proj-sr',
    3,
    ledger,
    [
      {
        item_id: 'P-REQ',
        decision: 'accept',
        note: 'Attempting to override user approval gate.',
      },
    ],
    agentsById,
    roundOutputs,
    5000
  );
  assert.equal(acceptReq.nextLedger.find((i) => i.id === 'P-REQ')?.status, 'open');
  assert.ok(acceptReq.rejectedOps.some((e) => /user approval/i.test(e)));
});

test('6 & 10. escalate sets escalated=true and keeps item open with history note; escalated stays excluded from detectStall while ruled_round cools down non-escalated items', () => {
  const { agentsById, ledger, roundOutputs } = makeMaintainedObjectionSetup();
  const obj = {
    ...ledger[0],
    raise_count: 2,
    raises_by_agent: { 'agent-1': 2 },
    position_changed_by_agent: { 'agent-1': false },
    position_changed_since_last_raise: false,
  };
  const escalated = applyStallRulings(
    'proj-sr',
    3,
    [obj],
    [{ item_id: 'O-001', decision: 'escalate', note: 'User must choose sync vs async.' }],
    agentsById,
    roundOutputs,
    6000
  );
  const escItem = escalated.nextLedger[0];
  assert.equal(escItem.status, 'open');
  assert.equal(escItem.escalated, true);
  assert.equal(escItem.ruled_round, 3);
  assert.equal(escItem.history?.at(-1)?.note, 'Escalated to user: User must choose sync vs async.');

  const r2: RoundRecord = {
    id: 'proj-sr:r2',
    project_id: 'proj-sr',
    number: 2,
    summary: '',
    outcome: null,
    status: 'complete',
    step: 'complete',
    end_reason: null,
    max_rounds: 8,
    skipped_agents: [],
    next_agent_position: 0,
    agent_outputs: [
      makeTurn('agent-2', 'Critic', {
        agreements: [],
        objections: [],
        proposals: [{ text: 'Revise', rationale: 'Address', revises: 'O-001' }],
        position_changes: [],
      }),
    ],
    started_at: 1000,
    completed_at: 2000,
  };
  const r3 = { ...r2, id: 'proj-sr:r3', number: 3, agent_outputs: [] };
  const r4 = { ...r2, id: 'proj-sr:r4', number: 4, agent_outputs: [] };
  const r5 = { ...r2, id: 'proj-sr:r5', number: 5, agent_outputs: [] };

  // Escalated item stays excluded even after ruled_round cooldown expires (round 5)
  assert.equal(detectStall([r2, r3], [escItem], 3, DEPTH_PRESETS.standard).stalled, false);
  assert.equal(detectStall([r2, r3, r4], [escItem], 4, DEPTH_PRESETS.standard).stalled, false);
  assert.equal(detectStall([r2, r3, r4, r5], [escItem], 5, DEPTH_PRESETS.standard).stalled, false);
  assert.equal(isObjectionDeadlocked(escItem, [r2, r3, r4, r5]), false);

  // Non-escalated item with ruled_round = 3 still respects cooldown and re-triggers at round 5
  const nonEscalatedRuled = { ...obj, ruled_round: 3, escalated: false };
  assert.equal(detectStall([r2, r3], [nonEscalatedRuled], 3, DEPTH_PRESETS.standard).stalled, false);
  assert.equal(detectStall([r2, r3, r4], [nonEscalatedRuled], 4, DEPTH_PRESETS.standard).stalled, false);
  const r5Stall = detectStall([r2, r3, r4, r5], [nonEscalatedRuled], 5, DEPTH_PRESETS.standard);
  assert.equal(r5Stall.stalled, true);
  assert.equal(r5Stall.reason, 'deadlock');
});

test('9. parseAndValidateStallRuling strictly rejects malformed or mismatched rulings', () => {
  const items: LedgerItemRecord[] = [
    makeItem({ id: 'O-001', type: 'objection', severity: 'high' }),
    makeItem({ id: 'P-001', type: 'proposal', severity: null }),
  ];

  // Valid
  const ok = parseAndValidateStallRuling(
    JSON.stringify({
      rulings: [
        { item_id: 'O-001', decision: 'accept_risk', note: 'Proceed with monitoring.' },
        { item_id: 'P-001', decision: 'reject', note: 'Conflicts with latency SLA.' },
      ],
      summary: 'Both stalled items received tie-break rulings.',
    }),
    items
  );
  assert.equal(ok.ok, true);

  // Wrong decision for type (accept on objection)
  assert.equal(
    parseAndValidateStallRuling(
      JSON.stringify({
        rulings: [
          { item_id: 'O-001', decision: 'accept', note: 'Bad decision.' },
          { item_id: 'P-001', decision: 'reject', note: 'Ok.' },
        ],
        summary: 'Summary.',
      }),
      items
    ).ok,
    false
  );

  // Missing item
  assert.equal(
    parseAndValidateStallRuling(
      JSON.stringify({
        rulings: [{ item_id: 'O-001', decision: 'escalate', note: 'Escalate.' }],
        summary: 'Summary.',
      }),
      items
    ).ok,
    false
  );

  // Extra unknown item
  assert.equal(
    parseAndValidateStallRuling(
      JSON.stringify({
        rulings: [
          { item_id: 'O-001', decision: 'escalate', note: 'Escalate.' },
          { item_id: 'P-001', decision: 'escalate', note: 'Escalate.' },
          { item_id: 'O-999', decision: 'escalate', note: 'Unknown.' },
        ],
        summary: 'Summary.',
      }),
      items
    ).ok,
    false
  );

  // Duplicate item
  assert.equal(
    parseAndValidateStallRuling(
      JSON.stringify({
        rulings: [
          { item_id: 'O-001', decision: 'escalate', note: 'First.' },
          { item_id: 'O-001', decision: 'resolve', note: 'Dup.' },
          { item_id: 'P-001', decision: 'escalate', note: 'Ok.' },
        ],
        summary: 'Summary.',
      }),
      items
    ).ok,
    false
  );

  // Empty note
  assert.equal(
    parseAndValidateStallRuling(
      JSON.stringify({
        rulings: [
          { item_id: 'O-001', decision: 'escalate', note: '   ' },
          { item_id: 'P-001', decision: 'reject', note: 'Ok.' },
        ],
        summary: 'Summary.',
      }),
      items
    ).ok,
    false
  );

  // Empty summary
  assert.equal(
    parseAndValidateStallRuling(
      JSON.stringify({
        rulings: [
          { item_id: 'O-001', decision: 'escalate', note: 'Ok.' },
          { item_id: 'P-001', decision: 'reject', note: 'Ok.' },
        ],
        summary: '  ',
      }),
      items
    ).ok,
    false
  );

  // Invalid JSON
  assert.equal(parseAndValidateStallRuling('not json', items).ok, false);
});

function makeThreeAgentDeadlockFixture(options: {
  depth: 'quick' | 'standard';
  minRounds: number;
  maxRounds: number;
  tokenBudget?: number;
  rulingDecisions?: Array<'escalate' | 'resolve'>;
  acceptProposalInRound?: number;
  approveSignOffFromRound?: number;
}): RunFixture {
  const repeatedObj = {
    target: 'P-001',
    text: 'Synchronous validation blocks the main request path.',
    severity: 'medium' as const,
    evidence: 'P99 exceeds 500ms budget.',
    fix: 'Use an async validation queue.',
    repeats: 'O-001',
  };
  const firstObj = { ...repeatedObj, repeats: null };
  const calls: RunFixture['calls'] = [];
  const rulingDecisions = options.rulingDecisions ?? ['escalate', 'escalate'];
  let rulingIdx = 0;

  for (let round = 1; round <= options.maxRounds; round += 1) {
    if (round === 1) {
      calls.push(
        {
          round,
          step: 'agent_turns',
          agent_id: 'agent-1',
          agent_name: 'Architect',
          model_slot: 'model_1',
          raw_response: JSON.stringify({
            agreements: [],
            objections: [],
            proposals: [{ text: 'Validate synchronously on the main path.', rationale: 'Simpler flow.', revises: null }],
            position_changes: [],
          }),
        },
        {
          round,
          step: 'agent_turns',
          agent_id: 'agent-2',
          agent_name: 'Critic',
          model_slot: 'model_1',
          raw_response: JSON.stringify({
            agreements: [],
            objections: [firstObj],
            proposals: [],
            position_changes: [],
          }),
        },
        {
          round,
          step: 'agent_turns',
          agent_id: 'agent-3',
          agent_name: 'Reviewer',
          model_slot: 'model_1',
          raw_response: JSON.stringify({
            agreements: [{ ref: 'P-001', note: 'Simple starting point.' }],
            objections: [],
            proposals: [],
            position_changes: [],
          }),
        }
      );
      if (options.depth === 'standard') {
        for (const [id, name] of [
          ['agent-1', 'Architect'],
          ['agent-2', 'Critic'],
          ['agent-3', 'Reviewer'],
        ] as const) {
          calls.push({
            round,
            step: 'cross_review',
            agent_id: id,
            agent_name: name,
            model_slot: 'model_1',
            raw_response: JSON.stringify({
              agreements: id === 'agent-1' ? [{ ref: 'O-001', note: 'Noted concern.' }] : [],
              objections: [],
              proposals: [],
              position_changes: id === 'agent-2' ? [{ ref: 'O-001', change: 'maintained', note: 'Still risky.' }] : [],
              sign_off: { verdict: 'object', note: 'Validation latency on O-001 unresolved.' },
            }),
          });
        }
      }
      calls.push({
        round,
        step: 'orchestrator_update',
        agent_id: 'orch-1',
        agent_name: 'Orchestrator',
        model_slot: 'model_1',
        raw_response: JSON.stringify({
          ledger_operations: [
            { op: 'create', type: 'proposal', text: 'Validate synchronously on the main path.', severity: null, author: 'agent-1', target: null, evidence: null, fix: null, matches: null },
            { op: 'create', type: 'objection', text: firstObj.text, severity: 'medium', author: 'agent-2', target: 'P-001', evidence: firstObj.evidence, fix: firstObj.fix, matches: null },
          ],
          rolling_summary: 'Round 1 established P-001 and raised O-001.',
        }),
      });
      continue;
    }

    calls.push(
      {
        round,
        step: 'agent_turns',
        agent_id: 'agent-1',
        agent_name: 'Architect',
        model_slot: 'model_1',
        raw_response: JSON.stringify({
          agreements: [{ ref: 'O-001', note: 'Acknowledged latency concern.' }],
          objections: [],
          proposals: [],
          position_changes: [{ ref: 'P-001', change: 'maintained', note: 'Prefer sync.' }],
        }),
      },
      {
        round,
        step: 'agent_turns',
        agent_id: 'agent-2',
        agent_name: 'Critic',
        model_slot: 'model_1',
        raw_response: JSON.stringify({
          agreements: [],
          objections: [repeatedObj],
          proposals: [],
          position_changes: [{ ref: 'O-001', change: 'maintained', note: 'Unchanged.' }],
        }),
      },
      {
        round,
        step: 'agent_turns',
        agent_id: 'agent-3',
        agent_name: 'Reviewer',
        model_slot: 'model_1',
        raw_response: JSON.stringify({
          agreements: [{ ref: 'O-001', note: 'Still a valid risk.' }],
          objections: [],
          proposals: [],
          position_changes: [],
        }),
      }
    );

    if (options.depth === 'standard') {
      for (const [id, name] of [
        ['agent-1', 'Architect'],
        ['agent-2', 'Critic'],
        ['agent-3', 'Reviewer'],
      ] as const) {
        calls.push({
          round,
          step: 'cross_review',
          agent_id: id,
          agent_name: name,
          model_slot: 'model_1',
          raw_response: JSON.stringify({
            agreements: id === 'agent-3' ? [{ ref: 'P-001', note: 'Still awaiting queue.' }] : [],
            objections: [],
            proposals: [],
            position_changes:
              id === 'agent-2' &&
              !(options.approveSignOffFromRound && round >= options.approveSignOffFromRound)
                ? [{ ref: 'O-001', change: 'maintained', note: 'Still open.' }]
                : [],
            sign_off:
              options.approveSignOffFromRound && round >= options.approveSignOffFromRound
                ? { verdict: 'approve', note: 'Proceeding with escalated item deferred to user.' }
                : { verdict: 'object', note: 'Still deadlocked on O-001.' },
          }),
        });
      }
    }

    const orchOps: Array<Record<string, unknown>> = [
      { op: 'create', type: 'objection', text: repeatedObj.text, severity: 'medium', author: 'agent-2', target: 'P-001', evidence: repeatedObj.evidence, fix: repeatedObj.fix, matches: 'O-001' },
    ];
    if (options.acceptProposalInRound === round) {
      orchOps.push({
        op: 'update',
        id: 'P-001',
        status: 'accepted',
        text: null,
        note: `Accepted P-001 in round ${round}.`,
      });
    }
    calls.push({
      round,
      step: 'orchestrator_update',
      agent_id: 'orch-1',
      agent_name: 'Orchestrator',
      model_slot: 'model_1',
      raw_response: JSON.stringify({
        ledger_operations: orchOps,
        rolling_summary: `Round ${round}: O-001 repeated unchanged.`,
      }),
    });

    if (
      options.depth === 'standard' &&
      round >= options.minRounds &&
      round < options.maxRounds &&
      (round === options.minRounds || round === options.minRounds + 1) &&
      rulingIdx < rulingDecisions.length
    ) {
      const dec = rulingDecisions[rulingIdx];
      const targetId = round === options.minRounds ? 'O-001' : 'P-001';
      rulingIdx += 1;
      calls.push({
        round,
        step: 'stall_ruling',
        agent_id: 'orch-1',
        agent_name: 'Orchestrator',
        model_slot: 'model_1',
        raw_response: JSON.stringify({
          rulings: [
            {
              item_id: targetId,
              decision: dec,
              note:
                dec === 'escalate'
                  ? `Escalated ${targetId} in round ${round}.`
                  : `Resolved ${targetId} in round ${round}.`,
            },
          ],
          summary: `Orchestrator ruled on ${targetId} (${dec}) in round ${round}.`,
        }),
      });
    }
  }

  return {
    fixture_version: 1,
    name: `Stall Ruling ${options.depth}`,
    exported_at: '2026-12-21T00:00:00.000Z',
    requirements: {
      version: 1,
      content: {
        project_overview: {
          project_name: 'Stall Ruling Fixture',
          objective: 'Test stall ruling behavior via replay harness.',
          problem: 'Need deterministic coverage for stall rulings.',
          intended_outcome: 'Rulings fire only in Standard/Deep when eligible.',
        },
        functional_requirements: ['Keep P99 latency under 500ms.'],
        non_functional_requirements: [],
        constraints: ['Theory only.'],
        assumptions: [],
        open_questions: [],
        important_decisions: [],
      },
    },
    config: {
      depth: options.depth,
      min_rounds: options.minRounds,
      max_rounds: options.maxRounds,
      token_budget: options.tokenBudget ?? 0,
      block_on_open_items: options.depth === 'standard',
      require_cross_review_sign_off: options.depth === 'standard',
    },
    model_slots: [{ slot: 'model_1', display_name: 'Model 1', context_window: 32000 }],
    agents: [
      { id: 'orch-1', kind: 'orchestrator', name: 'Orchestrator', position: 0, primary_tag: null, secondary_tags: [], model_slot: 'model_1', fallback_model_slots: [] },
      { id: 'agent-1', kind: 'agent', name: 'Architect', position: 1, primary_tag: 'system-architect', secondary_tags: [], model_slot: 'model_1', fallback_model_slots: [] },
      { id: 'agent-2', kind: 'agent', name: 'Critic', position: 2, primary_tag: 'critic', secondary_tags: [], model_slot: 'model_1', fallback_model_slots: [] },
      { id: 'agent-3', kind: 'agent', name: 'Reviewer', position: 3, primary_tag: 'qa-test-planner', secondary_tags: [], model_slot: 'model_1', fallback_model_slots: [] },
    ],
    calls,
  };
}

test('6 & 11 (follow-up Test 7). 3-agent Standard replay fixture escalates O-001 and exits early_exit in round 4 (fewer than round 5 deadlock)', async () => {
  const fixture = makeThreeAgentDeadlockFixture({
    depth: 'standard',
    minRounds: 3,
    maxRounds: 8,
    rulingDecisions: ['escalate'],
    acceptProposalInRound: 2,
    approveSignOffFromRound: 4,
  });
  const validated = validateRunFixture(fixture);
  assert.equal(validated.ok, true);

  const replayed = await replayFixture(fixture);
  assert.equal(replayed.mismatches.length, 0);
  const rulingMsgs = replayed.messages.filter((m) => m.turn_phase === 'stall_ruling');
  assert.equal(rulingMsgs.length, 1);
  assert.equal(rulingMsgs[0].round, 3);
  assert.match(rulingMsgs[0].content, /O-001/);
  assert.equal(replayed.runState.stall_rulings_used, 1);
  assert.equal(replayed.runState.end_reason, 'early_exit');
  assert.equal(replayed.rounds.length, 4, 'escalating ruling should end in round 4 instead of round 5 deadlock');
  assert.match(replayed.runState.end_explanation ?? '', /1 item\(s\) awaiting your decision/i);

  const o1 = replayed.ledger.find((i) => i.id === 'O-001')!;
  assert.equal(o1.status, 'open');
  assert.equal(o1.escalated, true);
  assert.equal(o1.unresolved, true);
  assert.ok(o1.history?.some((h) => h.note.startsWith('Escalated to user:')));

  // Round-trip buildRunFixture preserves stall_ruling calls at fixture_version 1
  const exported = buildRunFixture({
    projectName: 'Roundtrip',
    runState: replayed.runState,
    requirements: { version: 1, content: fixture.requirements.content },
    agents: fixture.agents.map((a) => ({
      id: a.id,
      project_id: replayed.runState.project_id,
      kind: a.kind,
      name: a.name,
      primary_tag: a.primary_tag,
      secondary_tags: a.secondary_tags,
      model_id: 'm1',
      position: a.position,
      created_at: 1000,
      updated_at: 1000,
    })),
    rounds: replayed.rounds,
    messages: replayed.messages,
    ledger: replayed.ledger,
  });
  assert.equal(exported.fixture_version, 1);
  assert.equal(exported.calls.filter((c) => c.step === 'stall_ruling').length, 1);
  assert.equal(validateRunFixture(exported).ok, true);
});

test('7. Quick depth never triggers a stall ruling and ends directly on deadlock', async () => {
  const fixture = makeThreeAgentDeadlockFixture({
    depth: 'quick',
    minRounds: 2,
    maxRounds: 5,
  });
  const replayed = await replayFixture(fixture);
  assert.equal(replayed.messages.filter((m) => m.turn_phase === 'stall_ruling').length, 0);
  assert.equal(replayed.runState.end_reason, 'deadlock');
  assert.equal(replayed.rounds.length, 2);
});

test('8. maxRounds reached and exhausted token budget skip stall ruling', async () => {
  // At maxRounds = 3 (minRounds = 3), deadlock at round 3 skips ruling
  const atMaxFixture = makeThreeAgentDeadlockFixture({
    depth: 'standard',
    minRounds: 3,
    maxRounds: 3,
  });
  const atMaxRes = await replayFixture(atMaxFixture);
  assert.equal(atMaxRes.messages.filter((m) => m.turn_phase === 'stall_ruling').length, 0);
  assert.equal(atMaxRes.runState.end_reason, 'deadlock');

  // Tight token budget exhausted at end of round 3 skips ruling
  const tightBudgetFixture = makeThreeAgentDeadlockFixture({
    depth: 'standard',
    minRounds: 3,
    maxRounds: 6,
    tokenBudget: 2500,
  });
  const tightRes = await replayFixture(tightBudgetFixture);
  assert.equal(tightRes.messages.filter((m) => m.turn_phase === 'stall_ruling').length, 0);
  assert.equal(tightRes.runState.end_reason, 'deadlock');
});

test('12. pausing at step stall_ruling resumes directly into ruling without re-running orchestrator_update', async () => {
  const projectId = `proj-resume-sr-${crypto.randomUUID()}`;
  const reqId = `req-${projectId}`;
  const modelId = `model-${projectId}`;

  const model: ModelRecord = {
    id: modelId,
    display_name: 'Stand-In',
    provider_type: 'openai_compatible',
    base_url: 'http://127.0.0.1:0/v1',
    model_id: 'stand-in',
    key_last4: '',
    has_key: false,
    context_window: 32000,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 1000,
    updated_at: 1000,
  };
  const req: RequirementRecord = {
    id: reqId,
    project_id: projectId,
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: 'Resume Test',
        objective: 'Verify pause/resume at stall_ruling.',
        problem: 'Need crash recovery at stall_ruling.',
        intended_outcome: 'Ruling executes once.',
      },
      functional_requirements: ['Deliver architecture plan.'],
      non_functional_requirements: [],
      constraints: ['Theory only.'],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
    created_at: 1000,
    updated_at: 1000,
    approved_at: 1000,
  };

  await db.models.put(model);
  await db.requirements.put(req);
  await db.agents.bulkPut([
    { ...makeAgent('orch-r', 'Orchestrator', 'orchestrator', 0), project_id: projectId, model_id: modelId },
    { ...makeAgent('a1-r', 'Architect', 'agent', 1), project_id: projectId, model_id: modelId },
    { ...makeAgent('a2-r', 'Critic', 'agent', 2), project_id: projectId, model_id: modelId },
  ]);
  await db.ledger_items.put(
    makeItem({
      id: 'O-001',
      project_id: projectId,
      type: 'objection',
      author_agent: 'a2-r',
      author_name: 'Critic',
      severity: 'high',
      status: 'open',
      raise_count: 2,
      raises_by_agent: { 'a2-r': 2 },
      position_changed_by_agent: { 'a2-r': false },
      position_changed_since_last_raise: false,
    })
  );

  // Rounds 1-2 complete, Round 3 paused AT step 'stall_ruling' (after orchestrator_update already saved summary)
  const r2: RoundRecord = {
    id: `${projectId}:r2`,
    project_id: projectId,
    number: 2,
    summary: 'R2 summary',
    outcome: null,
    status: 'complete',
    step: 'complete',
    end_reason: null,
    max_rounds: 4,
    skipped_agents: [],
    next_agent_position: 0,
    agent_outputs: [
      makeTurn('a1-r', 'Architect', {
        agreements: [{ ref: 'O-001', note: 'Responding.' }],
        objections: [],
        proposals: [],
        position_changes: [],
      }),
    ],
    started_at: 1000,
    completed_at: 2000,
  };
  const r3: RoundRecord = {
    ...r2,
    id: `${projectId}:r3`,
    number: 3,
    status: 'in_progress',
    step: 'stall_ruling',
    agent_outputs: [],
    completed_at: null,
  };
  await db.rounds.bulkPut([r2, r3]);
  await db.messages.put({
    id: `msg-r3-sum-${projectId}`,
    project_id: projectId,
    channel: 'agent_discussion',
    author: 'orchestrator',
    author_agent_id: 'orch-r',
    author_name: 'Orchestrator',
    event_kind: 'round_summary',
    content: 'Existing R3 summary',
    round: 3,
    model_used: 'Stand-In',
    tokens_in: 10,
    tokens_out: 10,
    created_at: 3000,
    attachment_ids: [],
  });
  await db.settings.put({
    key: collabRunSettingKey(projectId),
    value: JSON.stringify({
      project_id: projectId,
      status: 'paused',
      depth: 'standard',
      min_rounds: 3,
      max_rounds: 4,
      engine_rules_version: 3,
      token_budget: 0,
      current_round: 3,
      current_agent_id: null,
      current_agent_name: null,
      end_reason: null,
      end_explanation: null,
      deadlocked_objection_ids: [],
      skipped_agents: [],
      tokens_in: 10,
      tokens_out: 10,
      stall_rulings_used: 0,
      test_mode: true,
      test_scenario: 'deadlock',
      approved_requirements_id: reqId,
      approved_requirements_version: 1,
      paused_error: null,
      pause_requested: false,
      started_at: 1000,
      ended_at: null,
      updated_at: 3000,
    }),
    updated_at: 3000,
  });

  const ended = await resumeCollaborationRun(projectId, {});
  assert.equal(ended.status, 'ended');
  assert.equal(ended.stall_rulings_used, 1);

  const allMsgs = await db.messages.where('project_id').equals(projectId).toArray();
  const r3Summaries = allMsgs.filter((m) => m.round === 3 && m.event_kind === 'round_summary');
  const r3Rulings = allMsgs.filter((m) => m.round === 3 && m.turn_phase === 'stall_ruling');
  assert.equal(r3Summaries.length, 1, 'orchestrator_update must NOT re-run on resume from stall_ruling');
  assert.equal(r3Rulings.length, 1, 'stall_ruling must run once on resume');

  const o1 = await db.ledger_items.get([projectId, 'O-001']);
  assert.equal(o1?.ruled_round, 3);
  assert.equal(o1?.escalated, true);
  assert.ok(o1?.history?.some((h) => h.note.startsWith('Escalated to user:')));
});

test('Escalated follow-up 1, 2 & 4. escalated only blocker allows early_exit with count and non-conflicted approve; non-escalated item still blocks', () => {
  const { agentsById, roundOutputs } = makeMaintainedObjectionSetup();
  const baseObj = makeItem({
    id: 'O-001',
    type: 'objection',
    author_agent: 'agent-1',
    author_name: 'Architect',
    severity: 'high',
    status: 'open',
    round: 1,
    text: 'Sync validation blocks budget.',
    history: [{ round: 1, action: 'created', status: 'open', note: 'Raised.', at: 1000 }],
  });
  const ruled = applyStallRulings(
    'proj-sr',
    3,
    [baseObj],
    [{ item_id: 'O-001', decision: 'escalate', note: 'User must decide SLA tradeoff.' }],
    agentsById,
    roundOutputs,
    5000
  );
  const escObj = ruled.nextLedger[0];
  assert.equal(escObj.escalated, true);

  const approveTurn = {
    ...makeTurn('agent-1', 'Architect', {
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [{ ref: 'O-001', change: 'maintained', note: 'Deferred to user.' }],
      sign_off: { verdict: 'approve', note: 'Approved with O-001 escalated.' },
    }),
  };
  const round4: RoundRecord = {
    id: 'proj-sr:r4',
    project_id: 'proj-sr',
    number: 4,
    summary: '',
    outcome: null,
    status: 'complete',
    step: 'complete',
    end_reason: null,
    max_rounds: 6,
    skipped_agents: [],
    next_agent_position: 0,
    agent_outputs: [makeTurn('agent-2', 'Critic', { agreements: [], objections: [], proposals: [], position_changes: [] })],
    cross_review_outputs: [approveTurn],
    new_objection_severities: [],
    started_at: 1000,
    completed_at: 2000,
  };

  // Tests 1 & 2: Only blocker is escalated O-001; author signing approve is NOT conflicted
  const exitOk = evaluateExit([escObj], [round4], 4, 6, {
    minRounds: 3,
    blockOnOpenItems: true,
    requireCrossReviewSignOff: true,
  });
  assert.equal(exitOk.end, true);
  assert.equal(exitOk.reason, 'early_exit');
  assert.match(exitOk.explanation, /Ended with 1 item\(s\) awaiting your decision/);

  // Test 4: A different non-escalated blocking objection, issue, or proposal still blocks exit
  const otherObj = makeItem({
    id: 'O-002',
    type: 'objection',
    author_agent: 'agent-2',
    author_name: 'Critic',
    severity: 'medium',
    status: 'open',
    round: 2,
  });
  const blockedByObj = evaluateExit([escObj, otherObj], [round4], 4, 6, {
    minRounds: 3,
    blockOnOpenItems: true,
    requireCrossReviewSignOff: true,
  });
  assert.equal(blockedByObj.end, false);
  assert.match(blockedByObj.blockedReason ?? '', /1 concern still open/);

  const otherIssue = makeItem({
    id: 'I-001',
    type: 'open_issue',
    severity: 'medium',
    status: 'open',
    round: 2,
  });
  const blockedByIssue = evaluateExit([escObj, otherIssue], [round4], 4, 6, {
    minRounds: 3,
    blockOnOpenItems: true,
    requireCrossReviewSignOff: true,
  });
  assert.equal(blockedByIssue.end, false);
  assert.match(blockedByIssue.blockedReason ?? '', /1 open question still open/);

  const otherProp = makeItem({
    id: 'P-001',
    type: 'proposal',
    severity: null,
    status: 'revised',
    round: 2,
  });
  const blockedByProp = evaluateExit([escObj, otherProp], [round4], 4, 6, {
    minRounds: 3,
    blockOnOpenItems: true,
    requireCrossReviewSignOff: true,
  });
  assert.equal(blockedByProp.end, false);
  assert.match(blockedByProp.blockedReason ?? '', /1 open proposal awaiting disposition/);
});

test('Escalated follow-up 3 & 5. context lists exclude escalated items, ledger labels them, duplicate merge keeps escalated, and detectStall ignores them', () => {
  const { agentsById } = makeMaintainedObjectionSetup();
  const escObj = makeItem({
    id: 'O-001',
    type: 'objection',
    author_agent: 'agent-1',
    author_name: 'Architect',
    severity: 'high',
    status: 'open',
    round: 1,
    escalated: true,
    raise_count: 2,
    raises_by_agent: { 'agent-1': 2 },
    position_changed_by_agent: { 'agent-1': false },
    position_changed_since_last_raise: false,
    text: 'Escalated latency objection.',
  });
  const escProp = makeItem({
    id: 'P-001',
    type: 'proposal',
    author_agent: 'agent-2',
    author_name: 'Critic',
    severity: null,
    status: 'open',
    round: 1,
    escalated: true,
    text: 'Escalated queue proposal.',
  });
  const openProp = makeItem({
    id: 'P-002',
    type: 'proposal',
    author_agent: 'agent-2',
    author_name: 'Critic',
    severity: null,
    status: 'open',
    round: 1,
    text: 'Regular open proposal.',
  });
  const ledger = [escObj, escProp, openProp];

  // Own open raised items exclude escalated items
  assert.deepEqual(getOwnOpenRaisedItems('agent-1', ledger).map((i) => i.id), []);
  assert.deepEqual(getOwnOpenRaisedItems('agent-2', ledger).map((i) => i.id), ['P-002']);

  // Awaiting response items exclude escalated items
  assert.deepEqual(getAwaitingResponseItems('agent-1', ledger, []).map((i) => i.id), ['P-002']);
  assert.deepEqual(getAwaitingResponseItems('agent-2', ledger, []).map((i) => i.id), []);

  // formatLedgerForContext keeps escalated items in Open group with exact label
  const formatted = formatLedgerForContext(ledger);
  assert.match(formatted, /Open & Active Items/);
  assert.match(formatted, /O-001 .*\[ESCALATED: awaiting user decision\]/);
  assert.match(formatted, /P-001 .*\[ESCALATED: awaiting user decision\]/);

  // Orchestrator update context excludes escalated proposal from Proposals awaiting disposition
  const req: RequirementRecord = {
    id: 'req-ctx',
    project_id: 'proj-sr',
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: 'Test',
        objective: 'Test objective',
        problem: 'Test problem',
        intended_outcome: 'Test outcome',
      },
      functional_requirements: ['Req 1'],
      non_functional_requirements: [],
      constraints: [],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
    created_at: 1000,
    updated_at: 1000,
    approved_at: 1000,
  };
  const round2: RoundRecord = {
    id: 'proj-sr:r2',
    project_id: 'proj-sr',
    number: 2,
    summary: '',
    outcome: null,
    status: 'in_progress',
    step: 'orchestrator_update',
    end_reason: null,
    max_rounds: 5,
    skipped_agents: [],
    next_agent_position: 0,
    agent_outputs: [],
    started_at: 1000,
    completed_at: null,
  };
  const orchCtx = buildOrchestratorUpdateContext({
    orchestrator: agentsById.get('orch')!,
    orchestratorPrompt: 'Orchestrator prompt',
    approvedReq: req,
    ledger,
    previousSummary: '',
    round: round2,
    contextWindow: 32000,
  });
  assert.equal(orchCtx.ok, true);
  const orchUserPrompt = orchCtx.messages.find((m) => m.role === 'user')?.content ?? '';
  const dispositionMatch = orchUserPrompt.match(
    /Proposals awaiting disposition[\s\S]*?(?=\n\n|$)/
  );
  assert.ok(dispositionMatch, 'expected Proposals awaiting disposition block');
  assert.ok(!dispositionMatch[0].includes('P-001'), 'escalated P-001 must not appear in disposition block');
  assert.ok(dispositionMatch[0].includes('P-002'), 'non-escalated P-002 must remain in disposition block');

  // Duplicate objection merging into an escalated objection does not un-escalate it
  const merged = applyLedgerOperations(
    'proj-sr',
    3,
    [escObj],
    [
      {
        op: 'create',
        type: 'objection',
        text: 'Duplicate latency objection.',
        severity: 'high',
        author: 'agent-2',
        target: 'P-001',
        evidence: 'Same issue.',
        fix: 'Use queue.',
        matches: 'O-001',
      },
    ],
    agentsById,
    [],
    7000
  );
  const mergedO1 = merged.nextLedger.find((i) => i.id === 'O-001')!;
  assert.equal(mergedO1.escalated, true);
  assert.equal(mergedO1.raise_count, 3);

  // detectStall and isObjectionDeadlocked ignore escalated items
  const r2Complete: RoundRecord = {
    ...round2,
    status: 'complete',
    step: 'complete',
    progress: {
      new_objections_by_severity: { low: 0, medium: 0, high: 0, critical: 0, null: 0 },
      new_proposals: 0,
      new_issues: 0,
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
      open_after: { objections: 1, proposals: 1, issues: 0 },
      progress_score: 0,
    },
    agent_outputs: [
      makeTurn('agent-2', 'Critic', {
        agreements: [{ ref: 'O-001', note: 'Response.' }],
        objections: [],
        proposals: [],
        position_changes: [],
      }),
    ],
  };
  const r3Complete: RoundRecord = { ...r2Complete, id: 'proj-sr:r3', number: 3, agent_outputs: [] };
  assert.equal(isObjectionDeadlocked(mergedO1, [r2Complete, r3Complete]), false);
  assert.equal(
    detectStall([r2Complete, r3Complete], [mergedO1, escProp], 3, DEPTH_PRESETS.standard).stalled,
    false
  );

  // Once closed, isEscalatedActiveItem returns false
  assert.equal(isEscalatedActiveItem({ ...escObj, status: 'resolved' }), false);
  assert.equal(isEscalatedActiveItem({ ...escProp, status: 'accepted' }), false);
});

test('Escalated follow-up 6. final output unresolved register labels escalated items Needs your decision with latest escalation note', () => {
  const escItem = makeItem({
    id: 'O-001',
    type: 'objection',
    severity: 'high',
    status: 'open',
    escalated: true,
    unresolved: true,
    text: 'Choose sync vs async validation.',
    history: [
      { round: 2, action: 'created', status: 'open', note: 'Initial raise.', at: 1000 },
      { round: 3, action: 'updated', status: 'open', note: 'Escalated to user: First escalation note.', at: 2000 },
      { round: 4, action: 'updated', status: 'open', note: 'Escalated to user: Final user decision required.', at: 3000 },
    ],
  });
  const normalItem = makeItem({
    id: 'O-002',
    type: 'objection',
    severity: 'medium',
    status: 'open',
    unresolved: true,
    text: 'Non-escalated open item.',
  });
  const list = buildUnresolvedLedgerList([escItem, normalItem]);
  const escSummary = list.find((i) => i.id === 'O-001')!;
  const normalSummary = list.find((i) => i.id === 'O-002')!;
  assert.equal(escSummary.escalated, true);
  assert.equal(escSummary.escalation_note, 'Final user decision required.');
  assert.equal(normalSummary.escalated, undefined);

  const formatted = formatDeterministicUnresolvedList(list);
  assert.match(formatted, /\*\*O-001\*\*.*Needs your decision/);
  assert.match(formatted, /Escalation note: Final user decision required\./);
  assert.doesNotMatch(formatted, /\*\*O-002\*\*.*Needs your decision/);
});

test('Escalated follow-up 8. test-mode deadlock scenario in Standard depth still ends in deadlock', async () => {
  const projectId = `proj-tm-dl-${crypto.randomUUID()}`;
  const reqId = `req-${projectId}`;
  const modelId = `model-${projectId}`;

  await db.models.put({
    id: modelId,
    display_name: 'Stand-In',
    provider_type: 'openai_compatible',
    base_url: 'http://127.0.0.1:0/v1',
    model_id: 'stand-in',
    key_last4: '',
    has_key: false,
    context_window: 32000,
    status: 'active',
    cooldown_until: null,
    last_error: null,
    total_tokens_in: 0,
    total_tokens_out: 0,
    created_at: 1000,
    updated_at: 1000,
  });
  await db.requirements.put({
    id: reqId,
    project_id: projectId,
    version: 1,
    status: 'approved',
    content: {
      project_overview: {
        project_name: 'Test Mode Deadlock',
        objective: 'Ensure deadlock scenario still reaches deadlock in Standard depth.',
        problem: 'Escalation must not prevent deadlock test scenario from terminating as deadlock.',
        intended_outcome: 'Run ends with end_reason deadlock.',
      },
      functional_requirements: ['Deliver architecture plan.'],
      non_functional_requirements: [],
      constraints: ['Theory only.'],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
    created_at: 1000,
    updated_at: 1000,
    approved_at: 1000,
  });
  await db.agents.bulkPut([
    { ...makeAgent('orch-dl', 'Orchestrator', 'orchestrator', 0), project_id: projectId, model_id: modelId },
    { ...makeAgent('a1-dl', 'Architect', 'agent', 1), project_id: projectId, model_id: modelId },
    { ...makeAgent('a2-dl', 'Critic', 'agent', 2), project_id: projectId, model_id: modelId },
    { ...makeAgent('a3-dl', 'Reviewer', 'agent', 3), project_id: projectId, model_id: modelId },
  ]);

  await setCollabTestMode(true);
  try {
    const ended = await startCollaborationRun(projectId, {
      depth: 'standard',
      minRounds: 3,
      maxRounds: 5,
      testScenario: 'deadlock',
    });
    assert.equal(ended.status, 'ended');
    assert.equal(ended.end_reason, 'deadlock');
    assert.equal(ended.stall_rulings_used, 1);
  } finally {
    await setCollabTestMode(false);
  }
});
