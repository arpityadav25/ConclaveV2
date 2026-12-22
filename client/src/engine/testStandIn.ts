import type {
  AgentRecord,
  AgentStructuredOutput,
  CollabTestScenario,
  LedgerItemRecord,
  RoundAgentOutputRecord,
} from '@/db/types';
import type { LedgerOperation } from './ledger';

export const FAILOVER_TEST_PRIMARY_ID = 'test-model-primary-quota';
export const FAILOVER_TEST_FALLBACK1_ID = 'test-model-fallback-1';
export const FAILOVER_TEST_FALLBACK2_ID = 'test-model-fallback-2';

export function isFailoverTestScenario(
  scenario: CollabTestScenario | null | undefined
): scenario is 'failover' | 'all_exhausted' | 'orchestrator_failover' {
  return (
    scenario === 'failover' ||
    scenario === 'all_exhausted' ||
    scenario === 'orchestrator_failover'
  );
}

/**
 * Deterministic scripted stand-in for Developer Test Mode (no API calls, no network,
 * no credential access). Its outputs are raw JSON strings fed through the EXACT same
 * validation, ledger-merging, and exit-evaluation code path as live model calls.
 */
export function generateTestAgentResponse(input: {
  scenario: CollabTestScenario;
  roundNumber: number;
  agent: AgentRecord;
  agentIndex: number;
  ledger: LedgerItemRecord[];
  phase?: 'agent_turn' | 'cross_review';
}): { rawText: string; tokensIn: number; tokensOut: number; latencyMs: number } {
  const { scenario, roundNumber, agentIndex, ledger, phase = 'agent_turn' } = input;
  const openProposals = ledger.filter((i) => i.type === 'proposal' && i.status === 'open');
  const openObjections = ledger.filter((i) => i.type === 'objection' && i.status === 'open');
  const firstPropId = openProposals[0]?.id ?? 'P-001';
  const firstObjId = openObjections[0]?.id ?? null;

  let output: AgentStructuredOutput = {
    agreements: [],
    objections: [],
    proposals: [],
    position_changes: [],
  };

  const behaviorScenario = isFailoverTestScenario(scenario) ? 'early_exit' : scenario;

  if (phase === 'cross_review') {
    if (behaviorScenario === 'open_items') {
      if (roundNumber <= 3 && agentIndex === 1) {
        if (firstObjId) {
          output.position_changes.push({
            ref: firstObjId,
            change: 'maintained',
            note: 'Timeout concern remains open pending specification.',
          });
        }
        output.sign_off = {
          verdict: 'object',
          note: 'Open timeout concern and question still unresolved.',
        };
      } else {
        if (roundNumber >= 4 && agentIndex === 1 && firstObjId) {
          output.position_changes.push({
            ref: firstObjId,
            change: 'withdrawn',
            note: 'Timeout concern addressed; withdrawing objection.',
          });
        }
        output.agreements.push({
          ref: firstPropId,
          note: roundNumber >= 4
            ? 'Open items resolved; ready to conclude.'
            : `Cross-review round ${roundNumber}: noted peer points.`,
        });
        output.sign_off = {
          verdict: 'approve',
          note: roundNumber >= 4 ? 'All open items resolved; approved.' : 'No additional concerns.',
        };
      }
    } else if (behaviorScenario === 'early_exit') {
      if (roundNumber === 1 && agentIndex === 1) {
        output.sign_off = {
          verdict: 'object',
          note: `Recovery objection ${firstObjId ?? 'O-001'} raised in round 1 awaits revision.`,
        };
      } else {
        output.agreements.push({
          ref: firstPropId,
          note: `Cross-review round ${roundNumber}: aligned with peer turns.`,
        });
        output.sign_off = {
          verdict: 'approve',
          note: 'All concerns from my role are addressed.',
        };
      }
    } else if (behaviorScenario === 'deadlock') {
      if (roundNumber >= 2 && agentIndex === 1) {
        if (firstObjId) {
          output.position_changes.push({
            ref: firstObjId,
            change: 'maintained',
            note: 'Maintaining synchronous validation objection until proposal changes.',
          });
        }
        output.sign_off = {
          verdict: 'object',
          note: 'Unresolved synchronous validation risk.',
        };
      } else {
        output.agreements.push({
          ref: firstPropId,
          note: `Cross-review round ${roundNumber}: stance recorded.`,
        });
        output.sign_off = {
          verdict: 'approve',
          note: 'No additional objections from my role.',
        };
      }
    } else {
      // cap scenario
      if (agentIndex === 1) {
        output.sign_off = {
          verdict: 'object',
          note: `Round ${roundNumber} edge case ${firstObjId ?? 'O-001'} still requires resolution.`,
        };
      } else {
        output.agreements.push({
          ref: firstPropId,
          note: `Cross-review round ${roundNumber}: reviewed peer inputs.`,
        });
        output.sign_off = {
          verdict: 'approve',
          note: 'No additional objections from my role.',
        };
      }
    }

    return {
      rawText: JSON.stringify(output, null, 2),
      tokensIn: 160 + roundNumber * 20 + agentIndex * 8,
      tokensOut: 70 + agentIndex * 6,
      latencyMs: 30,
    };
  }

  if (behaviorScenario === 'early_exit') {
    if (roundNumber === 1) {
      if (agentIndex === 0) {
        output.proposals.push({
          text: 'Adopt a modular domain boundary separating ingestion, policy checks, and reporting.',
          rationale: 'Keeps responsibilities testable and easier to evolve across stages.',
          revises: null,
        });
      } else if (agentIndex === 1) {
        output.objections.push({
          target: 'requirements',
          text: 'Error-recovery behavior for interrupted operations is not explicitly specified.',
          severity: 'medium',
          evidence: 'Requirements state persistence is needed without defining mid-operation retry semantics.',
          fix: 'Persist step checkpoints after each state transition and resume idempotently.',
          repeats: null,
        });
      } else {
        output.proposals.push({
          text: 'Document explicit acceptance criteria for each milestone before expanding scope.',
          rationale: 'Reduces ambiguity during cross-functional review.',
          revises: null,
        });
      }
    } else if (roundNumber === 2) {
      if (agentIndex === 0) {
        output.proposals.push({
          text: 'Adopt modular boundaries with checkpointed idempotent recovery after every step.',
          rationale: 'Directly addresses the round 1 recovery objection.',
          revises: firstPropId,
        });
        if (firstPropId) {
          output.position_changes.push({
            ref: firstPropId,
            change: 'revised',
            note: 'Added explicit checkpointed recovery guarantee.',
          });
        }
      } else {
        output.agreements.push({
          ref: firstPropId,
          note: 'Checkpointed recovery resolves the initial gap.',
        });
        if (firstObjId) {
          output.position_changes.push({
            ref: firstObjId,
            change: 'withdrawn',
            note: 'Addressed by the revised proposal.',
          });
        }
        if (agentIndex === 1) {
          output.objections.push({
            target: firstPropId,
            text: 'Add a minor naming note so audit events use consistent verbs.',
            severity: 'low',
            evidence: 'Consistent terminology improves readability for reviewers.',
            fix: 'Standardize event labels to past-tense verbs.',
            repeats: null,
          });
        }
      }
    } else {
      output.agreements.push({
        ref: firstPropId,
        note: 'All substantive concerns are resolved; ready to converge.',
      });
    }
  } else if (behaviorScenario === 'open_items') {
    if (roundNumber === 1) {
      if (agentIndex === 0) {
        output.proposals.push({
          text: 'Adopt a shared validation layer for incoming payloads.',
          rationale: 'Keeps validation rules consistent across workflows.',
          revises: null,
        });
      } else if (agentIndex === 1) {
        output.objections.push({
          target: 'requirements',
          text: 'Timeout handling for stalled operations is not documented.',
          severity: 'medium',
          evidence: 'Requirements do not specify fallback behavior on slow responses.',
          fix: 'Define a clear timeout and retry policy.',
          repeats: null,
        });
      } else {
        output.proposals.push({
          text: 'Capture operational metrics for review diagnostics.',
          rationale: 'Helps spot bottlenecks during testing.',
          revises: null,
        });
      }
    } else if (roundNumber === 2 || roundNumber === 3) {
      // Leave existing concern and open question open with NO new medium+ objections.
      // Quick exits at round 2; Standard/Deep block early exit and continue.
      output.agreements.push({
        ref: firstPropId,
        note: `Round ${roundNumber}: reviewing direction while open items remain pending.`,
      });
    } else {
      // Round 4+: acknowledge resolution so Standard (max 5) can exit early before cap.
      output.agreements.push({
        ref: firstPropId,
        note: 'Open items resolved; ready to wrap up.',
      });
    }
  } else if (behaviorScenario === 'deadlock') {
    if (roundNumber === 1) {
      if (agentIndex === 0) {
        output.proposals.push({
          text: 'Keep all validation synchronous on the main path for simplicity.',
          rationale: 'Minimizes moving parts in the initial release.',
          revises: null,
        });
      } else {
        output.proposals.push({
          text: 'Separate core data model invariants from transport formatting.',
          rationale: 'Prevents UI assumptions from leaking into stored records.',
          revises: null,
        });
      }
    } else if (roundNumber === 2) {
      if (agentIndex === 0) {
        output.position_changes.push({
          ref: firstPropId,
          change: 'maintained',
          note: 'Maintaining synchronous main-path validation without changes.',
        });
      } else if (agentIndex === 1) {
        output.objections.push({
          target: firstPropId,
          text: 'Synchronous validation on large payloads risks blocking responsiveness.',
          severity: 'high',
          evidence: 'Blocking the primary thread stalls user controls during large imports.',
          fix: 'Move heavy validation into bounded incremental chunks with progress feedback.',
          repeats: null,
        });
      } else {
        output.agreements.push({
          ref: firstPropId,
          note: 'Acknowledging trade-off between simplicity and responsiveness.',
        });
      }
    } else {
      // Round 3: Repeat the exact same objection unchanged after agent 0 responds without resolving it -> deadlock!
      if (agentIndex === 0) {
        output.position_changes.push({
          ref: firstObjId ?? firstPropId,
          change: 'maintained',
          note: 'Still keeping synchronous validation unchanged despite the objection.',
        });
      } else if (agentIndex === 1 && firstObjId) {
        output.objections.push({
          target: firstPropId,
          text: 'Synchronous validation on large payloads risks blocking responsiveness.',
          severity: 'high',
          evidence: 'Proposal has not changed; large imports will still stall the interface.',
          fix: 'Move heavy validation into bounded incremental chunks with progress feedback.',
          repeats: firstObjId,
        });
      } else {
        output.agreements.push({
          ref: firstPropId,
          note: 'No change observed since prior round.',
        });
      }
    }
  } else {
    // cap scenario: every round introduces a genuinely new medium-severity objection
    if (agentIndex === 0) {
      output.proposals.push({
        text: `Round ${roundNumber} scope refinement addressing boundary condition #${roundNumber}.`,
        rationale: 'Incrementally tightens specification coverage.',
        revises: null,
      });
    } else if (agentIndex === 1) {
      output.objections.push({
        target: firstPropId,
        text: `Round ${roundNumber} unaddressed edge case #${roundNumber} in failure recovery matrix.`,
        severity: 'medium',
        evidence: `Scenario R${roundNumber} introduces a distinct operational failure path without documented fallback.`,
        fix: `Add an explicit handling rule and test case for edge case #${roundNumber}.`,
        repeats: null,
      });
    } else {
      output.agreements.push({
        ref: firstPropId,
        note: `Reviewing round ${roundNumber} refinements.`,
      });
    }
  }

  return {
    rawText: JSON.stringify(output, null, 2),
    tokensIn: 180 + roundNumber * 25 + agentIndex * 10,
    tokensOut: 95 + agentIndex * 12,
    latencyMs: 35,
  };
}

export function generateTestOrchestratorResponse(input: {
  scenario: CollabTestScenario;
  roundNumber: number;
  ledger: LedgerItemRecord[];
  roundOutputs: RoundAgentOutputRecord[];
  crossReviewOutputs?: RoundAgentOutputRecord[];
}): { rawText: string; tokensIn: number; tokensOut: number; latencyMs: number } {
  const { scenario, roundNumber, ledger, roundOutputs, crossReviewOutputs = [] } = input;
  const ops: LedgerOperation[] = [];
  const allTurnOutputs = [...roundOutputs, ...crossReviewOutputs];

  // Process proposals and updates from both initial and cross-review phases
  for (const turn of allTurnOutputs) {
    if (turn.status !== 'valid' || !turn.output) continue;

    for (const pc of turn.output.position_changes) {
      const existing = ledger.find((i) => i.id === pc.ref);
      if (!existing) continue;
      if (pc.change === 'revised' && existing.type === 'proposal') {
        ops.push({
          op: 'update',
          id: existing.id,
          status: 'revised',
          text: null,
          note: pc.note || `Revised by ${turn.agent_name}`,
        });
      } else if (pc.change === 'withdrawn' && (existing.type === 'proposal' || existing.type === 'objection')) {
        ops.push({
          op: 'update',
          id: existing.id,
          status: 'withdrawn',
          text: null,
          note: pc.note || `Withdrawn by ${turn.agent_name}`,
        });
      }
    }

    for (const prop of turn.output.proposals) {
      ops.push({
        op: 'create',
        type: 'proposal',
        text: prop.text,
        severity: null,
        author: turn.agent_id,
        target: prop.revises,
        evidence: null,
        fix: null,
        matches: null,
      });
    }

    for (const obj of turn.output.objections) {
      const existingMatch = obj.repeats
        ? ledger.find((i) => i.id === obj.repeats && i.type === 'objection')
        : undefined;
      ops.push({
        op: 'create',
        type: 'objection',
        text: obj.text,
        severity: obj.severity,
        author: turn.agent_id,
        target: obj.target,
        evidence: obj.evidence,
        fix: obj.fix,
        matches: existingMatch ? existingMatch.id : null,
      });
    }
  }

  const behaviorScenario = isFailoverTestScenario(scenario) ? 'early_exit' : scenario;

  // On early_exit round 2, close round 1 open objection; on round 3+, close remaining open objections (e.g. round 2 low wording note) so Standard converges
  const resolvedRefProp = ledger.find(
    (i) => i.type === 'proposal' && (i.status === 'accepted' || i.status === 'revised')
  );
  if (behaviorScenario === 'early_exit' && roundNumber === 2) {
    const firstOpenObj = ledger.find((i) => i.type === 'objection' && i.status === 'open');
    if (firstOpenObj) {
      const refProp = resolvedRefProp ?? ledger.find((i) => i.type === 'proposal');
      ops.push({
        op: 'update',
        id: firstOpenObj.id,
        status: 'resolved',
        text: null,
        note: refProp
          ? `Resolved by revised checkpoint proposal ${refProp.id} in round 2.`
          : 'Resolved by revised checkpoint proposal in round 2.',
      });
    }
  } else if (behaviorScenario === 'early_exit' && roundNumber >= 3) {
    const fallbackRefProp = resolvedRefProp ?? ledger.find((i) => i.type === 'proposal');
    if (fallbackRefProp && fallbackRefProp.status === 'open') {
      ops.push({
        op: 'update',
        id: fallbackRefProp.id,
        status: 'accepted',
        text: null,
        note: `Accepted in round ${roundNumber} to close open items.`,
      });
    }
    for (const item of ledger) {
      if ((item.type === 'objection' || item.type === 'open_issue') && item.status === 'open') {
        ops.push({
          op: 'update',
          id: item.id,
          status: 'resolved',
          text: null,
          note: fallbackRefProp
            ? `Resolved via ${fallbackRefProp.id} in round ${roundNumber}.`
            : `Resolved in round ${roundNumber}.`,
        });
      }
    }
  }

  // On open_items: create an open question in round 1, leave both open in rounds 2–3,
  // and resolve all open objections and open questions in round 4+.
  if (behaviorScenario === 'open_items') {
    if (roundNumber === 1) {
      ops.push({
        op: 'create',
        type: 'open_issue',
        text: 'What default timeout threshold should apply to stalled operations?',
        severity: 'medium',
        author: 'orchestrator',
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      });
    } else if (roundNumber >= 4) {
      const fallbackRefProp = resolvedRefProp ?? ledger.find((i) => i.type === 'proposal');
      for (const item of ledger) {
        if (item.type === 'proposal' && (item.status === 'open' || item.status === 'revised')) {
          ops.push({
            op: 'update',
            id: item.id,
            status: 'accepted',
            text: null,
            note: `Accepted in round ${roundNumber} to address open items.`,
          });
        }
      }
      for (const item of ledger) {
        if ((item.type === 'objection' || item.type === 'open_issue') && item.status === 'open') {
          ops.push({
            op: 'update',
            id: item.id,
            status: 'resolved',
            text: null,
            note: fallbackRefProp
              ? `Resolved via ${fallbackRefProp.id} during round ${roundNumber}.`
              : `Resolved during round ${roundNumber}.`,
          });
        }
      }
    }
  }

  const label = isFailoverTestScenario(scenario) ? scenario.replace(/_/g, ' ') : behaviorScenario;
  const summary =
    behaviorScenario === 'early_exit'
      ? `Test mode (${label}) — Round ${roundNumber}: Agents reviewed the approved specification. ${roundNumber === 1 ? 'Initial proposals and one medium objection were logged.' : roundNumber === 2 ? 'The core objection was resolved by revision, leaving only a low-severity wording note.' : 'No substantive objections remained; team converged.'}`
      : behaviorScenario === 'open_items'
        ? `Test mode (open items) — Round ${roundNumber}: ${roundNumber === 1 ? 'Logged initial proposal, one medium concern, and one open question.' : roundNumber <= 3 ? 'No new objections raised, but existing concern and open question remain open.' : 'Resolved all open concerns and open questions; team converged.'}`
        : behaviorScenario === 'deadlock'
          ? `Test mode (deadlock) — Round ${roundNumber}: ${roundNumber === 1 ? 'Agents proposed initial design options.' : roundNumber === 2 ? 'A high-severity objection was raised against synchronous main-path validation while the proposal stayed unchanged.' : 'The exact same high-severity objection repeated unchanged without any revision to the targeted proposal.'}`
          : `Test mode (cap) — Round ${roundNumber}: Agents logged refined proposals alongside a new medium-severity objection covering edge case #${roundNumber}.`;

  return {
    rawText: JSON.stringify(
      {
        ledger_operations: ops,
        rolling_summary: summary,
      },
      null,
      2
    ),
    tokensIn: 240 + roundNumber * 30,
    tokensOut: 140,
    latencyMs: 30,
  };
}
