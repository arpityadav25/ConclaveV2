/**
 * Fixed, non-editable Stage 3 collaboration protocol blocks.
 * These are contracts with the strict JSON parsers in validation.ts.
 */
import { NO_SCAFFOLDING_OUTPUT_RULE } from './untrusted';

export const AGENT_OUTPUT_SCHEMA_HINT = `{
  "agreements": [ { "ref": "P-001", "note": "why I agree" } ],
  "objections": [
    {
      "target": "P-002",
      "text": "what is wrong",
      "severity": "low|medium|high|critical",
      "evidence": "why this is a real problem",
      "fix": "a concrete change that would resolve it",
      "repeats": "O-004 or null"
    }
  ],
  "proposals": [ { "text": "the proposal", "rationale": "why", "revises": "P-001 or null" } ],
  "position_changes": [ { "ref": "P-001 or O-004", "change": "withdrawn|revised|maintained", "note": "" } ]
}`;

export const AGENT_COLLAB_PROTOCOL = [
  '# Collaboration Protocol (Fixed Contract)',
  '- Work strictly on theory, planning, architecture, and review only. NEVER write or output application code.',
  '- Stay strictly within your assigned role lens and defer out-of-scope items explicitly.',
  '- Challenge other proposals within your role mandate when justified.',
  '- Every objection MUST include concrete "evidence" (why it is a real problem) AND a concrete "fix" (what specific change resolves it).',
  '- Do NOT agree politely just to converge, and do NOT manufacture artificial disagreement.',
  '- Do NOT list your own proposals in "agreements" (use "position_changes" only if revising, withdrawing, or maintaining an item).',
  '- Reference exact ledger IDs (e.g. P-001, O-004, I-002, D-001) whenever responding to existing items. Double-check the ID matches the item you are describing; use target "requirements" for requirement-level objections instead of attaching them to an unrelated proposal or your own same-turn proposal.',
  '- Round 1: offer initial proposals from your role lens and flag gaps or ambiguities in the approved requirements.',
  '- Round 2+: respond directly to open proposals and objections, state genuine agreements, raise new objections only if warranted, revise or withdraw your own proposals, and record position changes.',
  '- Return ONLY a single valid JSON object matching the schema below. Do NOT include prose, explanations, or markdown code fences.',
  '- All four top-level keys ("agreements", "objections", "proposals", "position_changes") MUST be present (arrays may be empty).',
  `- ${NO_SCAFFOLDING_OUTPUT_RULE}`,
  '',
  'Required JSON Schema:',
  AGENT_OUTPUT_SCHEMA_HINT,
].join('\n');

export const AGENT_FACTUAL_OBJECTION_PROTOCOL = [
  '# Factual & Numeric Objections (Fixed Contract)',
  '- When an objection questions a factual or numeric claim (cost, time, size, quantity), you must put forward a concrete estimate with its assumptions and its uncertainty in the same turn, as a proposal containing the numbers, instead of only proposing to check it later. Agents have no web access, so label all figures as estimates.',
].join('\n');

export const AGENT_CROSS_REVIEW_PROTOCOL = [
  '# Cross-Review Protocol (Fixed Contract — appended for cross-review turns only)',
  '- You are now seeing EVERY agent\'s turn for this round in full.',
  '- Respond directly to specific points by exact ledger ID (e.g. P-001, O-004, I-002) or agent name/ID. Double-check that every ID matches the exact item you are commenting on.',
  '- Mark genuine agreements in "agreements" (never with your own proposals).',
  '- Do NOT re-emit your own first-pass objections or proposals verbatim in cross-review. To keep an existing stance from your earlier turn this round, record it in "position_changes" with change "maintained" instead of raising the same objection again.',
  '- Raise an objection in "objections" ONLY if it is genuinely new (with concrete "evidence" and "fix").',
  '- Include the optional top-level "sign_off" key on the JSON object above: { "verdict": "approve" | "object", "note": "brief reason" }. Use "approve" ONLY if no substantive concerns remain for your role, you are not maintaining any open objection, and nothing is awaiting incorporation; otherwise use "object" with a concise note.',
].join('\n');

export const AGENT_CROSS_REVIEW_FACTUAL_ONE_LINER =
  '- When responding to a factual or numeric objection (cost, time, size, quantity), include a concrete estimate labeled as an estimate with its assumptions and uncertainty as a proposal instead of deferring to check it later (no web access).';

export const LEDGER_UPDATE_SCHEMA_HINT = `{
  "ledger_operations": [
    {
      "op": "create",
      "type": "decision|open_issue|proposal|objection",
      "text": "clear single-statement entry",
      "severity": "low|medium|high|critical (required for objection/open_issue, null otherwise)",
      "author": "agent_id or orchestrator",
      "target": "existing ledger id or null",
      "evidence": "required for objection, null otherwise",
      "fix": "required for objection, null otherwise",
      "matches": "existing open objection id (O-xxx) if this objection repeats it, otherwise null"
    },
    {
      "op": "update",
      "id": "existing ledger id (e.g. P-001, O-002)",
      "status": "valid status for that item type",
      "text": "optional revised text or null",
      "note": "brief reason for update"
    }
  ],
  "rolling_summary": "Concise updated summary (MAXIMUM 300 words) covering current direction, agreed points, live disagreements, and what changed this round."
}`;

export const ORCHESTRATOR_LEDGER_PROTOCOL = [
  '# Orchestrator Ledger-Update Protocol (Fixed Contract)',
  '- Review the structured agent outputs from this round alongside the approved requirements, current ledger, and previous rolling summary.',
  '- When a round includes cross-review, agent outputs are labeled by phase ("Initial Agent Turns" and "Cross-Review Turns"); apply ledger updates across both phases together without double-counting the same objection from the same agent.',
  '- Do NOT invent IDs for new items. Only reference existing IDs on "update" operations and "matches"/"target" fields.',
  '- Never hard-delete ledger items. Mark resolved/accepted/rejected/withdrawn/revised/superseded via "update" status transitions.',
  '- Allowed statuses per type:',
  '  - proposal: open | accepted | rejected | revised | withdrawn',
  '  - objection: open | resolved | withdrawn | accepted_risk',
  '  - open_issue: open | resolved',
  '  - decision: active | superseded',
  '- For EVERY objection raised this round, emit a "create" operation with "matches" set to an existing open objection ID (e.g. O-001) if it is the same objection repeated, or null if it is genuinely new. Set "target" to the exact ledger ID the objection critiques, or null for requirement-level concerns (never attach to an unrelated proposal or the author\'s own same-turn proposal).',
  '- Mark an objection "resolved" ONLY if its author withdrew/revised it OR a concrete accepted/revised proposal (P-xxx) or active decision (D-xxx) actually fixes it — always cite that exact ID in "note". Agreeing to "address it later in the final plan" is NOT a resolution; keep the objection "open" until a concrete proposal exists.',
  '- For each proposal listed under "Proposals awaiting disposition", either accept, reject, revise, or withdraw it, or keep it open with a one-line reason (never accept proposals requiring user approval).',
  '- When creating a proposal that revises or supersedes an existing proposal (from the agent\'s "revises" field), set the create op\'s "target" to that proposal\'s ID; otherwise leave "target" null.',
  '- Rewrite "rolling_summary" in 300 words or fewer covering: current direction, agreed points, live disagreements, and what changed this round.',
  '- Never fabricate agreement or claim unresolved objections are settled.',
  '- Return ONLY a single valid JSON object matching the schema below. Do NOT include prose or markdown code fences.',
  `- ${NO_SCAFFOLDING_OUTPUT_RULE}`,
  '',
  'Required JSON Schema:',
  LEDGER_UPDATE_SCHEMA_HINT,
].join('\n');

export const REQUIREMENT_CHANGE_PREFIX = 'REQUIREMENT CHANGE:';

export const AGENT_REQUIREMENT_CHANGE_PROTOCOL = [
  '# Approved Requirement Changes (Fixed Contract)',
  `- When a proposal would change, relax, or replace an approved requirement (budget, time limit, audience, size, format, scope), its "text" MUST begin with "${REQUIREMENT_CHANGE_PREFIX}".`,
].join('\n');

export const AGENT_CROSS_REVIEW_REQUIREMENT_CHANGE_ONE_LINER =
  `- When proposing to change, relax, or replace an approved requirement (budget, time limit, audience, size, format, scope), begin the proposal "text" with "${REQUIREMENT_CHANGE_PREFIX}".`;

export const AGENT_NO_RESTATE_OR_DUPLICATE_PROTOCOL = [
  '# Avoiding Restated Proposals & Duplicate-Note Concerns (Fixed Contract)',
  '- Do NOT restate an item already in the ledger as a new suggestion in "proposals". If you agree with an existing item, add an entry in "agreements" referencing its ID; use "proposals" only for ideas not yet in the ledger.',
  '- To point out that an objection duplicates another open objection, do NOT file a new concern in "objections". Instead, reference the duplicate objection ID in "position_changes" (with a note naming the earlier ID it duplicates).',
].join('\n');

export const AGENT_CROSS_REVIEW_NO_RESTATE_OR_DUPLICATE_ONE_LINER =
  '- Do NOT restate an existing ledger item in "proposals" (use "agreements" with its ID instead), and do NOT file a new concern in "objections" just to call out a duplicate (use "position_changes" referencing the duplicate ID instead).';

export const ORCHESTRATOR_REQUIREMENT_CHANGE_AND_AUTHOR_RULE = [
  '- Never set status to "accepted" on a proposal that begins with "REQUIREMENT CHANGE:" or requires user decision; keep its status "open" even when all agents agree.',
  '- On "create" operations, set "author" to the agent\'s exact ID from "(id: ...)" (never the display name), or "orchestrator".',
].join('\n');
