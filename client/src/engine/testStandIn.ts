import type {
  AgentRecord,
  AgentStructuredOutput,
  CollabTestScenario,
  LedgerItemRecord,
  ResearchSourceRecord,
  RoundAgentOutputRecord,
} from '@/db/types';
import type { LedgerOperation } from './ledger';
import { scanClaimCandidates } from './claimsScan';
import { computeDiscriminatingTokensByPart, tokenizeContentWords } from './deliverableChecks';
import { listCoverageRequirementParts } from './focusedPass';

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
  researchEnabled?: boolean;
  canResearch?: boolean;
  hasResearchSources?: boolean;
}): { rawText: string; tokensIn: number; tokensOut: number; latencyMs: number } {
  const { scenario, roundNumber, agentIndex, ledger, phase = 'agent_turn' } = input;
  const openProposals = ledger.filter((i) => i.type === 'proposal' && i.status === 'open');
  const openObjections = ledger.filter(
    (i) => i.type === 'objection' && i.status === 'open' && !i.escalated
  );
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

  if (
    !isFailoverTestScenario(scenario) &&
    input.researchEnabled &&
    input.canResearch &&
    !input.hasResearchSources &&
    roundNumber === 1 &&
    agentIndex === 0 &&
    phase === 'agent_turn'
  ) {
    output.research_requests = [
      {
        action: 'search_web',
        query: 'checkpoint idempotent recovery reliability benchmarks',
        reason: 'Verify baseline reliability practices before finalizing Round 1 proposal.',
      },
    ];
    return {
      rawText: JSON.stringify(output, null, 2),
      tokensIn: 170,
      tokensOut: 65,
      latencyMs: 25,
    };
  }

  if (behaviorScenario === 'early_exit') {
    if (roundNumber === 1) {
      if (agentIndex === 0) {
        output.proposals.push({
          text: input.hasResearchSources
            ? 'Adopt a modular domain boundary separating ingestion, policy checks, and reporting (grounded in [S-001]).'
            : 'Adopt a modular domain boundary separating ingestion, policy checks, and reporting.',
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
      // Round 3+: Repeat the exact same open non-escalated objection unchanged -> deadlock!
      // If a stall ruling escalated the prior objection, raise a fresh one so deadlock can persist.
      if (agentIndex === 0) {
        if (firstObjId) {
          output.agreements.push({
            ref: firstObjId,
            note: 'Acknowledged objection; still keeping synchronous validation unchanged.',
          });
        }
        output.position_changes.push({
          ref: firstObjId ?? firstPropId,
          change: 'maintained',
          note: 'Still keeping synchronous validation unchanged despite the objection.',
        });
      } else if (agentIndex === 1) {
        if (firstObjId) {
          const activeObj = openObjections[0];
          output.objections.push({
            target: activeObj?.target_id ?? firstPropId,
            text:
              activeObj?.text ??
              'Synchronous validation on large payloads risks blocking responsiveness.',
            severity: activeObj?.severity ?? 'high',
            evidence: 'Proposal has not changed; large imports will still stall the interface.',
            fix: 'Move heavy validation into bounded incremental chunks with progress feedback.',
            repeats: firstObjId,
          });
        } else {
          output.objections.push({
            target: firstPropId,
            text: `Unresolved follow-up #${roundNumber}: synchronous validation still stalls batch imports without bounded chunks.`,
            severity: 'high',
            evidence: `Prior objection was escalated in round ${roundNumber - 1} while ${firstPropId} stayed unchanged.`,
            fix: 'Chunk batch import validation off the main path with cancellation support.',
            repeats: null,
          });
        }
      } else {
        output.agreements.push({
          ref: firstObjId ?? firstPropId,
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

/**
 * Deterministic test-mode stand-in for Orchestrator stall rulings.
 * Escalates every listed stalled item with a concise one-line note.
 */
export function generateTestStallRulingResponse(input: {
  roundNumber: number;
  stalledItems: LedgerItemRecord[];
}): { rawText: string; tokensIn: number; tokensOut: number; latencyMs: number } {
  const { roundNumber, stalledItems } = input;
  const rulings = stalledItems.map((item) => ({
    item_id: item.id,
    decision: 'escalate' as const,
    note: `Test stand-in escalated ${item.id} (${item.type}) for user review in round ${roundNumber}.`,
  }));
  const summary =
    stalledItems.length > 0
      ? `Test mode stall ruling (Round ${roundNumber}): Escalated ${stalledItems.map((i) => i.id).join(', ')} to the user.`
      : `Test mode stall ruling (Round ${roundNumber}): No stalled items to escalate.`;

  return {
    rawText: JSON.stringify({ rulings, summary }, null, 2),
    tokensIn: 160 + stalledItems.length * 40,
    tokensOut: 80 + stalledItems.length * 25,
    latencyMs: 25,
  };
}

/**
 * Deterministic test-mode stand-in for focused-pass agent turns.
 * Returns `no_findings: true` by default; when `emitFinding` is true, returns
 * one scripted proposal (coverage lens) or objection (other lenses).
 */
export function generateTestFocusedPassResponse(input: {
  roundNumber: number;
  lens: import('@/db/types').FocusedPassLens;
  emitFinding?: boolean;
  approvedReq?: import('@/db/types').RequirementsContent | Pick<import('@/db/types').RequirementRecord, 'content'>;
  ledger?: LedgerItemRecord[];
}): { rawText: string; tokensIn: number; tokensOut: number; latencyMs: number } {
  const { roundNumber, lens, emitFinding = false, approvedReq, ledger = [] } = input;
  let payload: Record<string, unknown>;

  if (lens === 'coverage') {
    const parts = (approvedReq
      ? listRequirementPartsForStandIn(approvedReq)
      : ['Core objective', 'Functional requirements', 'Constraints']
    ).slice(0, 15);
    const validItems = ledger.filter(
      (item) => item.status !== 'withdrawn' && item.status !== 'rejected'
    );
    const hasLedgerBacking = validItems.length > 0;
    const discByPart = computeDiscriminatingTokensByPart(parts);
    const extractEvidenceSnippet = (text: string, disc: Set<string>): string => {
      const words = text.trim().split(/\s+/).filter(Boolean);
      if (words.length <= 18) return words.join(' ');
      if (disc.size > 0) {
        const hitIdx = words.findIndex((w) => {
          for (const tok of tokenizeContentWords(w)) {
            if (disc.has(tok)) return true;
          }
          return false;
        });
        if (hitIdx >= 0) {
          const start = Math.max(0, Math.min(words.length - 18, hitIdx - 6));
          return words.slice(start, start + 18).join(' ');
        }
      }
      return words.slice(0, 18).join(' ');
    };

    let anyGap = false;
    const coverage_check = parts.map((part, idx) => {
      const part_id = `R${idx + 1}`;
      const forceGap = (emitFinding && idx === 0) || !hasLedgerBacking;
      if (forceGap) {
        anyGap = true;
        return {
          part_id,
          part,
          status: hasLedgerBacking ? 'partial' : 'not_covered',
          ledger_ids: hasLedgerBacking ? [validItems[0].id] : [],
        };
      }
      const partDisc = discByPart[idx];
      const matchedItem =
        partDisc.size === 0
          ? validItems[idx % validItems.length]
          : validItems.find((item) => {
              for (const tok of tokenizeContentWords(item.text)) {
                if (partDisc.has(tok)) return true;
              }
              return false;
            });
      if (!matchedItem) {
        anyGap = true;
        return {
          part_id,
          part,
          status: 'partial',
          ledger_ids: [validItems[0].id],
        };
      }
      return {
        part_id,
        part,
        status: 'covered',
        ledger_ids: [matchedItem.id],
        evidence: extractEvidenceSnippet(matchedItem.text, partDisc),
      };
    });

    payload = anyGap
      ? {
          agreements: [],
          objections: [],
          proposals: [
            {
              text: `Examine unaddressed failure-recovery requirements for round ${roundNumber}.`,
              rationale: 'Coverage pass detected an unexamined deliverable area.',
              revises: null,
            },
          ],
          position_changes: [],
          coverage_check,
        }
      : {
          agreements: [],
          objections: [],
          proposals: [],
          position_changes: [],
          coverage_check,
          no_findings: true,
          no_findings_note: `All ${coverage_check.length} checked requirement parts are covered in round ${roundNumber}.`,
        };
  } else {
    payload = emitFinding
      ? {
          agreements: [],
          objections: [
            {
              target: 'requirements',
              text: `Focused (${lens}) finding in round ${roundNumber}: unverified assumption requires review.`,
              severity: 'medium',
              evidence: `Flagged during round ${roundNumber} ${lens} pass.`,
              fix: `Clarify or label the assumption explicitly before finalizing.`,
              repeats: null,
            },
          ],
          proposals: [],
          position_changes: [],
        }
      : {
          agreements: [],
          objections: [],
          proposals: [],
          position_changes: [],
          no_findings: true,
          no_findings_note: `No new ${lens} issues found in round ${roundNumber}.`,
        };
  }

  return {
    rawText: JSON.stringify(payload, null, 2),
    tokensIn: 90,
    tokensOut: emitFinding ? 95 : lens === 'coverage' ? 75 : 35,
    latencyMs: 20,
  };
}

function listRequirementPartsForStandIn(
  requirements:
    | import('@/db/types').RequirementsContent
    | Pick<import('@/db/types').RequirementRecord, 'content'>
): string[] {
  return listCoverageRequirementParts(requirements);
}

/**
 * Deterministic stand-in for the post-deliverable claims audit in Developer Test Mode.
 * Returns 1-2 items whose quotes are verbatim substrings from scanner candidates.
 */
export function generateTestClaimsAuditResponse(input: {
  deliverableText: string;
  verifiedSources?: readonly ResearchSourceRecord[];
  researchUsed?: boolean;
}): { rawText: string; tokensIn: number; tokensOut: number; latencyMs: number } {
  const candidates = scanClaimCandidates(input.deliverableText, { max: 4 });
  const truncateWords = (text: string, maxWords: number) => {
    const words = text.trim().split(/\s+/).filter(Boolean);
    return words.length <= maxWords ? text.trim() : words.slice(0, maxWords).join(' ');
  };

  const sources = input.verifiedSources ?? [];
  const shouldEmitVerified = Boolean(input.researchUsed && sources.length > 0 && candidates.length > 0);
  const verified_claims = shouldEmitVerified
    ? [
        {
          quote: truncateWords(candidates[0].sentence, 25),
          explanation: `Practice stand-in verified this statement against retrieved source [${sources[0].id}].`,
          source_title: sources[0].title,
          source_url: sources[0].url,
        },
      ]
    : [];

  const remainingCandidates = shouldEmitVerified ? candidates.slice(1, 3) : candidates.slice(0, 2);
  const items = remainingCandidates.map((c, idx) => ({
    quote: truncateWords(c.sentence, 25),
    kind: c.kind,
    issue: idx === 0 ? 'unverifiable' : 'overstated',
    explanation: `Test stand-in flagged this ${c.kind.replace(/_/g, ' ')} statement for user verification.`,
    suggested_fix: 'Verify against a primary source, soften, or label as approximate.',
    confidence: idx === 0 ? 'medium' : 'low',
    ...(input.researchUsed ? { verification: 'unsourced' as const, source_url: null } : {}),
  }));

  const payload = {
    items,
    ...(verified_claims.length > 0 ? { verified_claims } : {}),
    summary: shouldEmitVerified
      ? `Test stand-in verified ${verified_claims.length} statement against web sources and flagged ${items.length} statement${items.length === 1 ? '' : 's'} to double-check.`
      : items.length > 0
        ? `Test stand-in flagged ${items.length} statement${items.length === 1 ? '' : 's'} to verify.`
        : 'Test stand-in found no numeric or attributed statements to flag.',
  };

  return {
    rawText: JSON.stringify(payload, null, 2),
    tokensIn: 140 + verified_claims.length * 20,
    tokensOut: items.length > 0 || verified_claims.length > 0 ? 120 : 40,
    latencyMs: 15,
  };
}

/**
 * Deterministic stand-in for the optional claims-softening revision pass in Test Mode.
 */
export function generateTestClaimsSofteningResponse(input: {
  items: ReadonlyArray<{ quote: string }>;
}): { rawText: string; tokensIn: number; tokensOut: number; latencyMs: number } {
  const replacements = input.items.slice(0, 5).map((item) => {
    const softened = item.quote
      .replace(/\b(proves|proved|definitely|certainly|guarantees|always|never)\b/gi, (m) => {
        const lower = m.toLowerCase();
        if (lower === 'proves' || lower === 'proved') return 'suggests';
        if (lower === 'guarantees') return 'supports';
        if (lower === 'always') return 'often';
        if (lower === 'never') return 'rarely';
        return 'generally';
      });
    const finalText =
      softened !== item.quote ? softened : `${item.quote.replace(/\.+$/, '')} (approximate).`;
    return { quote: item.quote, replacement: finalText };
  });

  return {
    rawText: JSON.stringify(
      {
        replacements,
        summary: `Test stand-in softened ${replacements.length} flagged statement${replacements.length === 1 ? '' : 's'}.`,
      },
      null,
      2
    ),
    tokensIn: 120,
    tokensOut: replacements.length > 0 ? 90 : 30,
    latencyMs: 12,
  };
}


