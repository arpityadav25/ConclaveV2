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
  '- Do NOT list your own proposals in "agreements". For "position_changes": maintained = you keep YOUR OWN open objection or proposal unchanged (for objections: STILL UNRESOLVED and blocks exit; if resolved, output "withdrawn"). revised = changed YOUR OWN item. withdrawn = retracted YOUR OWN item. Agree with others via agreements, never maintained or revised.',
  '- Reference exact ledger IDs (e.g. P-001, O-004, I-002, D-001) whenever responding to existing items. Double-check the ID matches the item you are describing; use target "requirements" for requirement-level objections instead of attaching them to an unrelated proposal or your own same-turn proposal.',
  '- Round 1: offer initial proposals from your role lens and flag gaps or ambiguities in the approved requirements.',
  '- Round 2+: answer open items, agree genuinely, raise new objections only if warranted, revise/withdraw your own items, record position changes. No process actions (e.g. "begin drafting").',
  '- Return ONLY a single valid JSON object matching the schema below. Do NOT include prose, explanations, or markdown code fences.',
  '- All four top-level keys ("agreements", "objections", "proposals", "position_changes") MUST be present (arrays may be empty; optional "no_new_points" on Round 2+ normal turns).',
  `- ${NO_SCAFFOLDING_OUTPUT_RULE}`,
  '',
  'Required JSON Schema:',
  AGENT_OUTPUT_SCHEMA_HINT,
].join('\n');

export const AGENT_FACTUAL_OBJECTION_PROTOCOL = [
  '# Factual & Numeric Objections',
  '- When questioning a factual or numeric claim (cost, time, size, quantity), include a rough concrete estimate (range or order of magnitude) with assumptions, labeled as an illustrative estimate, as a proposal in the same turn. With no web access, never invent cited stats or numeric uncertainty margins.',
].join('\n');

export const AGENT_CROSS_REVIEW_PROTOCOL = [
  '# Cross-Review Protocol (Fixed Contract — appended for cross-review turns only)',
  '- You are now seeing EVERY agent\'s turn for this round in full.',
  '- Respond directly to specific points by exact ledger ID (e.g. P-001, O-004, I-002) or agent name/ID. Double-check that every ID matches the exact item you are commenting on.',
  '- Mark genuine agreements in "agreements" (never with your own proposals).',
  '- Do NOT re-emit your own first-pass objections or proposals verbatim in cross-review. To keep YOUR OWN existing objection or proposal unchanged from earlier this round, record it in "position_changes" with change "maintained"; to agree with someone else\'s item use "agreements", never "maintained" or "revised". For objections, "maintained" means the objection is STILL UNRESOLVED and blocks exit — if resolved, output "withdrawn".',
  '- Raise an objection in "objections" ONLY if it is genuinely new (with concrete "evidence" and "fix").',
  '- Include the optional top-level "sign_off" key on the JSON object above: { "verdict": "approve" | "object", "note": "brief reason" }. Use "approve" ONLY if no substantive concerns remain for your role, you are not maintaining any open objection, and nothing is awaiting incorporation; otherwise use "object" with a concise note. Never pair "verdict": "approve" with "maintained" on your own open objection.',
].join('\n');

export const AGENT_CROSS_REVIEW_FACTUAL_ONE_LINER =
  '- When responding to a factual or numeric objection (cost, time, size, quantity), include a rough concrete estimate (order of magnitude or qualitative range) labeled as an illustrative estimate with stated assumptions — never invent cited stats or numeric uncertainty margins (no web access).';

export const LEDGER_UPDATE_SCHEMA_HINT = `{
  "ledger_operations": [
    {
      "op": "create",
      "type": "decision|open_issue|proposal|objection",
      "provisional_id": "NEW-P1 or NEW-O1 from Provisional IDs list, or null",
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
  "rolling_summary": "Concise updated summary (MAXIMUM 300 words) covering current direction, agreed points, live disagreements, and what changed this round.",
  "next_round_focus": "Optional 1-2 short sentences (max 280 chars) naming open IDs or questions to prioritize next round, or null."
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
  '- When creating a ledger item from a Phase 1 item listed under "Provisional IDs for Phase 1 Items This Round", copy its exact "provisional_id" (e.g. "NEW-P1", "NEW-O1"); otherwise set "provisional_id" to null.',
  '- Mark an objection "resolved" ONLY if its author withdrew/revised it OR a concrete accepted/revised proposal (P-xxx) or active decision (D-xxx) actually fixes it — always cite that exact ID in "note". Agreeing to "address it later in the final plan" is NOT a resolution; keep the objection "open" until a concrete proposal exists.',
  '- For each proposal listed under "Proposals awaiting disposition", either accept, reject, revise, or withdraw it, or keep it open with a one-line reason (never accept proposals requiring user approval).',
  '- For each objection listed under "Objections ready for a resolution proposal", create a proposal that applies its suggested fix and begin its text with \'Resolves <objection id>:\'; if the fix changes an approved requirement, put the prefix FIRST (\'REQUIREMENT CHANGE: Resolves <objection id>: ...\'). The proposal then follows normal agreement rules.',
  '- When creating a proposal that revises or supersedes an existing proposal (from the agent\'s "revises" field), set the create op\'s "target" to that proposal\'s ID; otherwise leave "target" null.',
  '- Rewrite "rolling_summary" in 300 words or fewer covering: current direction, agreed points, live disagreements, and what changed this round.',
  '- Optional "next_round_focus": 1-2 short sentences (max 280 chars) naming the open IDs or questions the team should prioritize next round, or null.',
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
  `- Use "${REQUIREMENT_CHANGE_PREFIX}" ONLY to alter, relax, or replace an approved requirement (budget, time, audience, size, format, scope, tone) — not for supporting guidelines.`,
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

export const STALL_RULING_SCHEMA_HINT = `{
  "rulings": [
    {
      "item_id": "O-001",
      "decision": "resolve|accept_risk|accept|reject|escalate",
      "note": "required concrete rationale for this ruling"
    }
  ],
  "summary": "Brief one-paragraph summary of the rulings and next direction."
}`;

export const ORCHESTRATOR_STALL_RULING_PROTOCOL = [
  '# Orchestrator Stall-Ruling Protocol (Fixed Contract)',
  '- A stall was detected. Issue a bounded tie-break ruling on EVERY stalled item listed below and no others.',
  '- Allowed decisions per item type:',
  '  - objection: "resolve" | "accept_risk" | "escalate"',
  '  - proposal: "accept" | "reject" | "escalate"',
  '  - open_issue: "resolve" | "escalate"',
  '- Every ruling MUST include a non-empty "note":',
  '  - "resolve": state the concrete resolution.',
  '  - "accept_risk": state the risk accepted and why the team can proceed.',
  '  - "accept" / "reject": state the tie-break rationale.',
  '  - "escalate": state the exact choice or tradeoff the user must decide.',
  '- Never use "accept" on a proposal that requires user approval or begins with "REQUIREMENT CHANGE:". Use "escalate" or "reject" instead.',
  '- Include a non-empty "summary" explaining the ruling outcome.',
  '- Return ONLY a single valid JSON object matching the schema below. Do NOT include prose or markdown code fences.',
  `- ${NO_SCAFFOLDING_OUTPUT_RULE}`,
  '',
  'Required JSON Schema:',
  STALL_RULING_SCHEMA_HINT,
].join('\n');

export const AGENT_SOURCE_POLICY = [
  '# Source Policy',
  'You cannot browse or open documents; memory can be wrong. Be specific: name the concrete platforms, programmes, agreements, institutions and places where reasonably sure. Labeled illustrative planning estimates (with assumptions) are allowed; cited figures, uncertainty margins, quotes, report titles, and attributions to named sources as if consulted are not. Note uncertainty once in that item; propose one caveat rather than per-sentence disclaimers. Do not propose rules needing sources you cannot access. Do not propose basing the work on named institutions or publications as sources; propose topics and structure instead. Flag wrong claims with your correction and confidence.',
].join('\n');

export const FINAL_OUTPUT_SOURCE_POLICY = [
  'Source policy:',
  "Write concrete, specific content: name well-known platforms, programmes, agreements, institutions and places where you are reasonably confident. State uncertainty ONCE, in the Caveats section. Do not add uncertainty phrases such as 'inherent uncertainty margins', 'open-source estimates' or 'public domain estimates' to individual paragraphs, and if accepted ledger items ask for per-item or per-sentence disclaimers, apply them once, globally. Never state numeric uncertainty margins and never write 'according to <named source>' unless the requirements or an accepted item say the user supplied that source. Do not say the report 'utilizes', 'draws on', 'is based on' or 'relies on' named institutions or documents unless the user supplied them; you may name well-known institutions as places a reader could look.",
].join('\n');

export const CLAIMS_AUDIT_SCHEMA_HINT = `{
  "items": [
    {
      "quote": "short verbatim quote from deliverable (max 25 words)",
      "kind": "figure|year|percentage|margin|attribution|acronym_expansion|repeated_qualifier|strategic_claim|other",
      "issue": "likely_wrong|unverifiable|invented_precision|inconsistent|overstated",
      "explanation": "at most two concise sentences",
      "suggested_fix": "soften, label approximate, remove, or ask the user for a source",
      "confidence": "low|medium|high"
    }
  ],
  "summary": "One concise sentence summarizing what needs verification."
}`;

export const CLAIMS_AUDIT_PROTOCOL = [
  '# Claims Audit Protocol (Fixed Contract)',
  'You review a finished deliverable that was written without any ability to browse or verify facts. Identify the specific statements most likely to be wrong, unverifiable, overstated, internally inconsistent, or to carry invented precision. Use the scanner candidates as anchors but you may add others. For each item: copy a short verbatim quote (max 25 words), classify it, explain in at most two sentences, and suggest a fix (soften, label approximate, remove, or ask the user for a source). Do not assert a correction you are not confident about: say "check this" with low confidence instead. Do not rewrite the document. Maximum 15 items, most important first. Prioritize figures, named sources, acronym expansions, uncertainty margins, dates, and strong comparative or causal claims. If there are no concerns, return an empty list with a one-sentence summary.',
  'Do not report ledger ids, word count or missing requirement parts; automatic checks cover those. Each suggested_fix must be one full sentence.',
  'Do not flag general disclaimers, caveats, or standard terminology (for example well-known regions, institutions or expanded acronyms). Do not flag values, budgets, cities, dates, or targets copied directly from the Approved Requirements/constraints — only audit ungrounded claims added beyond what the user supplied. Prefer concrete factual claims: named platforms, agreements, dates, counts and comparisons.',
  '- Return ONLY a single valid JSON object matching the schema below. Do NOT include prose or markdown code fences.',
  `- ${NO_SCAFFOLDING_OUTPUT_RULE}`,
  '',
  'Required JSON Schema:',
  CLAIMS_AUDIT_SCHEMA_HINT,
].join('\n');

export const CLAIMS_SOFTENING_SCHEMA_HINT = `{
  "replacements": [
    {
      "quote": "exact verbatim quote copied from the flagged claim list",
      "replacement": "lightly softened version preserving meaning, tone, and approximate length"
    }
  ],
  "summary": "1 sentence summarizing what was softened"
}`;

export const CLAIMS_SOFTENING_PROTOCOL = [
  '# Claims Softening Protocol (Fixed Contract)',
  'You are making a single light cleanup pass over ONLY the flagged statements listed from a finished deliverable.',
  'Rules:',
  '- Return ONLY targeted replacements for the flagged quotes; do NOT rewrite the document or touch unflagged sections.',
  '- Copy each "quote" EXACTLY as provided in the flagged list.',
  '- Soften overstated, unverified, or overly precise wording cleanly (e.g. "exact 47% drop" -> "significant drop", "proves" -> "suggests", "widely documented" -> "reported in open discussions").',
  '- NEVER invent sources, citations, URLs, study names, dates, or new numbers.',
  '- Keep the original voice and style — avoid repetitive, clunky hedging (do NOT stack "may possibly potentially appear to").',
  '- Keep each replacement close in length to the original quote.',
  '- If a flagged quote cannot be softened without inventing facts or removing required meaning, omit it from "replacements".',
  '- Return ONLY a single valid JSON object matching the schema below. Do NOT include prose or markdown code fences.',
  `- ${NO_SCAFFOLDING_OUTPUT_RULE}`,
  '',
  'Required JSON Schema:',
  CLAIMS_SOFTENING_SCHEMA_HINT,
].join('\n');

export const FOCUSED_PASS_LENS_INSTRUCTIONS: Record<
  import('@/db/types').FocusedPassLens,
  string
> = {
  coverage:
    'Lens: coverage. Compare R1..Rn against the accepted ledger items/plan (NOT a finished deliverable draft — no draft exists yet). Include "coverage_check": [{ "part_id": "R1", "status": "covered" | "partial" | "not_covered", "ledger_ids": string[], "evidence"?: string, "note"?: string }]. EVERY listed part_id must appear once. Each "covered" entry requires valid non-withdrawn/non-rejected ledger_ids AND "evidence": a verbatim quote (max 20 words) from one cited item\'s text that mentions a key word of that part. For "partial" or "not_covered" entries you may include a short "note" (max 200 chars) explaining what plan item is missing (do NOT say it requires verification against draft text); pure style/format/tone requirements may be noted as such rather than left unverified; the engine creates gap proposals automatically if you omit them (valid proposals you write are kept). Do not send objections on a coverage pass (any objections will be dropped). Set "no_findings": true ONLY when every entry is "covered" with valid evidence.',
  premises:
    'Lens: premises. Challenge the premises and assumptions in the requirements and in accepted items, and provide a short pre-mortem (how could this plan fail?). Report each finding as an OBJECTION with concrete evidence and a fix.',
  claims:
    'Lens: claims. List specific claims in accepted items that are likely wrong, unverifiable without sources, or carry invented precision (numbers, dates, named sources, acronym expansions, unexplained margins). Do NOT flag values, budgets, cities, dates, or targets copied directly from the user\'s approved requirements/constraints, and do NOT audit the Orchestrator\'s rolling summary or round-completion narration. You cannot look anything up: state that clearly and ask for unverifiable claims to be labeled unverified rather than asserting new facts. Report each finding as an OBJECTION with evidence and a fix.',
  consistency:
    'Lens: consistency. Find contradictions between accepted items, active decisions, and the approved requirements. Report each contradiction as an OBJECTION with concrete evidence and a fix.',
};

export const AGENT_FOCUSED_PASS_PROTOCOL = [
  '# Focused Pass Protocol',
  'You are executing a short, targeted focused pass using ONE lens.',
  '- Report NEW findings only under the assigned lens.',
  '- Do NOT restate accepted items or prior discussion.',
  '- Do NOT agree with items and do NOT include a "sign_off" field.',
  '- Be brief and concrete.',
  '- "no_findings": true is a valid and encouraged answer when there is nothing new under this lens (for coverage, only when every listed part_id is included and "covered" with valid ledger IDs and verbatim evidence).',
  '- Return ONLY a single valid JSON object. Use exactly these field names:',
  '{"agreements":[],"objections":[{"text":"...","severity":"low|medium|high|critical","evidence":"...","fix":"..."}],"proposals":[{"text":"...","rationale":"..."}],"position_changes":[],"no_findings":false}',
  '- On coverage passes ONLY, also add "coverage_check":[{"part_id":"R1","status":"covered|partial|not_covered","ledger_ids":["P-001"],"evidence":"...","note":"..."}] (every listed R1..Rn once). Omit "coverage_check" on other lenses. Do NOT include "sign_off" or prose/markdown fences.',
  `- ${NO_SCAFFOLDING_OUTPUT_RULE}`,
].join('\n');


