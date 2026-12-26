import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import type {
  AgentRecord,
  LedgerItemRecord,
  RequirementRecord,
  RoundAgentOutputRecord,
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

const { applyLedgerOperations } = await import('./ledger');
const {
  AGENT_COLLAB_PROTOCOL,
  AGENT_CROSS_REVIEW_PROTOCOL,
  CLAIMS_AUDIT_PROTOCOL,
  FOCUSED_PASS_LENS_INSTRUCTIONS,
} = await import('./prompts');
const { parseAndValidateAgentTurn } = await import('./validation');
const { buildClaimsAuditContext } = await import('./claimsAudit');
const { formatDepthSummary } = await import('./depth');

function makeAgent(id: string, name: string, position: number): AgentRecord {
  return {
    id,
    project_id: 'proj-audit-fixes',
    kind: 'agent',
    name,
    primary_tag: 'analyst',
    secondary_tags: [],
    model_id: 'm1',
    position,
    created_at: 1,
    updated_at: 1,
  };
}

function makeObjection(
  id: string,
  authorId: string,
  text: string,
  round = 2
): LedgerItemRecord {
  return {
    id,
    project_id: 'proj-audit-fixes',
    type: 'objection',
    text,
    author_agent: authorId,
    author_name: authorId,
    round,
    severity: 'medium',
    status: 'open',
    created_at: 10,
    updated_round: round,
    target_id: null,
    evidence: 'Concrete evidence',
    fix: 'Concrete fix',
    raise_count: 1,
    raises_by_agent: { [authorId]: 1 },
    position_changed_by_agent: { [authorId]: false },
    last_raised_round: round,
    position_changed_since_last_raise: false,
    history: [],
  };
}

function makeAgentTurnWithProposal(
  agent: AgentRecord,
  proposalText: string
): RoundAgentOutputRecord {
  return {
    agent_id: agent.id,
    agent_name: agent.name,
    primary_tag: agent.primary_tag,
    position: agent.position,
    model_used: 'm1',
    tokens_in: 50,
    tokens_out: 30,
    latency_ms: 100,
    status: 'valid',
    validation_error: null,
    raw_response: '{}',
    output: {
      agreements: [],
      objections: [],
      proposals: [{ text: proposalText, rationale: 'Agent-authored fix', revises: null }],
      position_changes: [],
    },
    created_at: 100,
  };
}

function makeRequirement(): RequirementRecord {
  return {
    id: 'req-1',
    project_id: 'proj-audit-fixes',
    version: 1,
    status: 'approved',
    created_by: 'orchestrator',
    content: {
      project_overview: {
        project_name: 'Automation Business',
        objective: 'WhatsApp automation research report',
        problem: 'Lack of clarity',
        intended_outcome: 'Clear report',
      },
      final_output: {
        deliverable: 'Business Research Report',
        format: 'plain text (.txt)',
        structure: '500 to 1000 words',
        confirmed: true,
      },
      functional_requirements: ['Market analysis for small shops'],
      non_functional_requirements: [],
      constraints: ['Target city: Narmadapuram, M.P.', 'Budget limit: Maximum 5,000 INR'],
      assumptions: [],
      open_questions: [],
      important_decisions: [],
    },
    created_at: 1,
    updated_at: 1,
    approved_at: 1,
  };
}

test('Fix 1: unbacked Orchestrator-invented proposal cannot be accepted same turn or attributed to an agent', () => {
  const analyst = makeAgent('a-analyst', 'Analyst', 1);
  const agents = new Map([[analyst.id, analyst]]);
  const ledger = [makeObjection('O-006', analyst.id, 'Budget cap needs phasing plan.', 4)];

  const result = applyLedgerOperations(
    'proj-audit-fixes',
    9,
    ledger,
    [
      {
        op: 'create',
        type: 'proposal',
        provisional_id: null,
        text: 'Resolves O-006: Split initial rollout into two low-cost phases.',
        author: analyst.id,
        severity: null,
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
      {
        op: 'update',
        id: 'P-001',
        status: 'accepted',
        text: null,
        note: 'Self-accepted in same turn.',
      },
      {
        op: 'update',
        id: 'O-006',
        status: 'resolved',
        text: null,
        note: 'Resolved by P-001.',
      },
    ],
    agents,
    [],
    900
  );

  const p1 = result.nextLedger.find((item) => item.id === 'P-001');
  const o6 = result.nextLedger.find((item) => item.id === 'O-006');
  assert.ok(p1);
  assert.equal(p1.author_agent, 'orchestrator');
  assert.equal(p1.author_name, 'Orchestrator');
  assert.equal(p1.status, 'open');
  assert.ok(o6);
  assert.equal(o6.status, 'open');
  assert.ok(
    result.rejectedOps.some((msg) => /newly created proposal in the same turn/i.test(msg))
  );
});

test('Fix 1: legitimate agent-backed provisional proposal (NEW-P1) can still be updated same turn', () => {
  const analyst = makeAgent('a-analyst', 'Analyst', 1);
  const agents = new Map([[analyst.id, analyst]]);
  const proposalText = 'Use WhatsApp Business API free tier for the pilot.';
  const turns = [makeAgentTurnWithProposal(analyst, proposalText)];

  const result = applyLedgerOperations(
    'proj-audit-fixes',
    2,
    [],
    [
      {
        op: 'create',
        type: 'proposal',
        provisional_id: 'NEW-P1',
        text: proposalText,
        author: analyst.id,
        severity: null,
        target: null,
        evidence: null,
        fix: null,
        matches: null,
      },
      {
        op: 'update',
        id: 'NEW-P1',
        status: 'accepted',
        text: null,
        note: 'Accepted during cross-review.',
      },
    ],
    agents,
    turns,
    200
  );

  const p1 = result.nextLedger.find((item) => item.id === 'P-001');
  assert.ok(p1);
  assert.equal(p1.author_agent, analyst.id);
  assert.equal(p1.status, 'accepted');
  assert.equal(result.rejectedOps.length, 0);
});

test('Fix 2: protocols clarify maintained vs withdrawn, and approve flags own maintained objection warning', () => {
  assert.match(AGENT_COLLAB_PROTOCOL, /STILL UNRESOLVED and blocks exit/i);
  assert.match(AGENT_COLLAB_PROTOCOL, /if resolved, output "withdrawn"/i);
  assert.match(AGENT_CROSS_REVIEW_PROTOCOL, /STILL UNRESOLVED and blocks exit/i);
  assert.match(
    AGENT_CROSS_REVIEW_PROTOCOL,
    /Never pair "verdict": "approve" with "maintained" on your own open objection/i
  );

  const conflict = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [{ ref: 'O-006', change: 'maintained', note: 'Still concerned' }],
      sign_off: { verdict: 'approve', note: 'Looks fine overall' },
    }),
    { allowSignOff: true, ownOpenObjectionIds: ['O-006'] }
  );
  assert.equal(conflict.ok, true);
  if (conflict.ok) {
    assert.ok(
      (conflict.output.warnings ?? []).some((w) =>
        /conflicts with maintaining own open objection/i.test(w)
      )
    );
  }

  // Maintaining a proposal (not own open objection) with approve emits no conflict warning
  const propOk = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [{ ref: 'P-002', change: 'maintained', note: 'Keeping proposal unchanged' }],
      sign_off: { verdict: 'approve', note: 'Ready to finalize' },
    }),
    { allowSignOff: true, ownOpenObjectionIds: ['O-006'] }
  );
  assert.equal(propOk.ok, true);
  if (propOk.ok) {
    assert.equal(
      (propOk.output.warnings ?? []).some((w) => /conflicts with maintaining own open objection/i.test(w)),
      false
    );
  }

  // Withdrawing own open objection with approve emits no conflict warning
  const withdrawnOk = parseAndValidateAgentTurn(
    JSON.stringify({
      agreements: [],
      objections: [],
      proposals: [],
      position_changes: [{ ref: 'O-006', change: 'withdrawn', note: 'Resolved by P-005.' }],
      sign_off: { verdict: 'approve', note: 'Ready to finalize' },
    }),
    { allowSignOff: true, ownOpenObjectionIds: ['O-006'] }
  );
  assert.equal(withdrawnOk.ok, true);
  if (withdrawnOk.ok) {
    assert.equal(
      (withdrawnOk.output.warnings ?? []).some((w) => /conflicts with maintaining own open objection/i.test(w)),
      false
    );
  }
});

test('Fix 3: claims focused pass and claims audit exempt approved requirements and rolling summary narration', () => {
  assert.match(
    FOCUSED_PASS_LENS_INSTRUCTIONS.claims,
    /Do NOT flag values, budgets, cities, dates, or targets copied directly from the user's approved requirements\/constraints/i
  );
  assert.match(
    FOCUSED_PASS_LENS_INSTRUCTIONS.claims,
    /do NOT audit the Orchestrator's rolling summary or round-completion narration/i
  );
  assert.match(
    CLAIMS_AUDIT_PROTOCOL,
    /Do not flag values, budgets, cities, dates, or targets copied directly from the Approved Requirements\/constraints/i
  );

  const built = buildClaimsAuditContext({
    approvedReq: makeRequirement(),
    deliverableText: 'Target region is Narmadapuram, M.P. with a maximum budget of 5,000 INR.',
    contextWindow: 16_000,
  });
  assert.equal(built.ok, true);
  if (built.ok) {
    assert.match(
      built.messages[1].content,
      /Do not flag values, budgets, places, dates, or targets copied directly from Approved Requirements/i
    );
  }
});

test('Fix 4: formatDepthSummary always uses en-US comma grouping for token caps', () => {
  const original = Number.prototype.toLocaleString;
  try {
    Number.prototype.toLocaleString = function (
      locales?: Intl.LocalesArgument,
      options?: Intl.NumberFormatOptions
    ) {
      return original.call(this, locales ?? 'en-IN', options);
    };
    const summary = formatDepthSummary({
      depth: 'deep',
      minRounds: 4,
      maxRounds: 8,
      tokenBudget: 500_000,
    });
    assert.equal(summary, 'Deep: at least 4 rounds, up to 8, up to 500,000 tokens');
  } finally {
    Number.prototype.toLocaleString = original;
  }
});
