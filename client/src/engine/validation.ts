import type {
  AgentAgreementOutput,
  AgentObjectionOutput,
  AgentPositionChangeOutput,
  AgentProposalOutput,
  AgentSignOffOutput,
  AgentStructuredOutput,
  LedgerItemRecord,
  LedgerItemType,
  LedgerSeverity,
} from '@/db/types';
import { extractJsonBlock } from '@/orchestrator/requirementsLogic';
import { isValidStatusForType, type LedgerOperation } from './ledger';
import { sanitizeModelOutput } from './untrusted';

const VALID_SEVERITIES = new Set<LedgerSeverity>(['low', 'medium', 'high', 'critical']);
const VALID_POS_CHANGES = new Set(['withdrawn', 'revised', 'maintained']);
const VALID_SIGN_OFF_VERDICTS = new Set<AgentSignOffOutput['verdict']>(['approve', 'object']);
const VALID_LEDGER_TYPES = new Set<LedgerItemType>([
  'decision',
  'open_issue',
  'proposal',
  'objection',
]);

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export function clampRollingSummary(text: string, maxWords = 300): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return text.trim();
  return `${words.slice(0, maxWords).join(' ')}...`;
}

/**
 * Strictly parses and validates an agent's structured JSON turn output.
 * Requires all 4 keys (agreements, objections, proposals, position_changes).
 * Every objection MUST include non-empty evidence and fix.
 * Accepts optional "sign_off" ONLY when options.allowSignOff is true; defaults to null elsewhere.
 */
export function parseAndValidateAgentTurn(
  rawText: string,
  options: { allowSignOff?: boolean } = {}
): { ok: true; output: AgentStructuredOutput } | { ok: false; errors: string[] } {
  const jsonBlock = extractJsonBlock(rawText);
  if (!jsonBlock) {
    return { ok: false, errors: ['Response did not contain a valid JSON object.'] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonBlock);
  } catch (err) {
    return {
      ok: false,
      errors: [`Invalid JSON syntax: ${err instanceof Error ? err.message : 'parse error'}.`],
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, errors: ['Output must be a JSON object.'] };
  }

  const obj = parsed as Record<string, unknown>;
  const errors: string[] = [];

  for (const key of ['agreements', 'objections', 'proposals', 'position_changes']) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      errors.push(`Missing required top-level key "${key}".`);
    } else if (!Array.isArray(obj[key])) {
      errors.push(`"${key}" must be an array.`);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const agreements: AgentAgreementOutput[] = [];
  for (let i = 0; i < (obj.agreements as unknown[]).length; i += 1) {
    const raw = (obj.agreements as unknown[])[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`agreements[${i}] must be an object.`);
      continue;
    }
    const a = raw as Record<string, unknown>;
    if (typeof a.ref !== 'string' || !a.ref.trim()) {
      errors.push(`agreements[${i}].ref must be a non-empty string.`);
      continue;
    }
    agreements.push({
      ref: a.ref.trim(),
      note: typeof a.note === 'string' ? sanitizeModelOutput(a.note) : '',
    });
  }

  const objections: AgentObjectionOutput[] = [];
  for (let i = 0; i < (obj.objections as unknown[]).length; i += 1) {
    const raw = (obj.objections as unknown[])[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`objections[${i}] must be an object.`);
      continue;
    }
    const o = raw as Record<string, unknown>;
    const text = typeof o.text === 'string' ? sanitizeModelOutput(o.text) : '';
    const evidence = typeof o.evidence === 'string' ? sanitizeModelOutput(o.evidence) : '';
    const fix = typeof o.fix === 'string' ? sanitizeModelOutput(o.fix) : '';
    const severity = typeof o.severity === 'string' ? o.severity.trim().toLowerCase() : '';
    const target = typeof o.target === 'string' ? o.target.trim() : '';
    const repeats =
      typeof o.repeats === 'string' && o.repeats.trim().length > 0 && o.repeats.trim() !== 'null'
        ? o.repeats.trim()
        : null;

    if (!text) errors.push(`objections[${i}].text must be a non-empty string.`);
    if (!evidence) errors.push(`objections[${i}] is invalid: missing non-empty "evidence".`);
    if (!fix) errors.push(`objections[${i}] is invalid: missing non-empty "fix".`);
    if (!VALID_SEVERITIES.has(severity as LedgerSeverity)) {
      errors.push(
        `objections[${i}].severity must be one of low, medium, high, critical (got "${severity}").`
      );
    }

    if (text && evidence && fix && VALID_SEVERITIES.has(severity as LedgerSeverity)) {
      objections.push({
        target: target || 'requirements',
        text,
        severity: severity as LedgerSeverity,
        evidence,
        fix,
        repeats,
      });
    }
  }

  const proposals: AgentProposalOutput[] = [];
  for (let i = 0; i < (obj.proposals as unknown[]).length; i += 1) {
    const raw = (obj.proposals as unknown[])[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`proposals[${i}] must be an object.`);
      continue;
    }
    const p = raw as Record<string, unknown>;
    const text = typeof p.text === 'string' ? sanitizeModelOutput(p.text) : '';
    if (!text) {
      errors.push(`proposals[${i}].text must be a non-empty string.`);
      continue;
    }
    const revises =
      typeof p.revises === 'string' && p.revises.trim().length > 0 && p.revises.trim() !== 'null'
        ? p.revises.trim()
        : null;
    proposals.push({
      text,
      rationale: typeof p.rationale === 'string' ? sanitizeModelOutput(p.rationale) : '',
      revises,
    });
  }

  const position_changes: AgentPositionChangeOutput[] = [];
  for (let i = 0; i < (obj.position_changes as unknown[]).length; i += 1) {
    const raw = (obj.position_changes as unknown[])[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`position_changes[${i}] must be an object.`);
      continue;
    }
    const pc = raw as Record<string, unknown>;
    const ref = typeof pc.ref === 'string' ? pc.ref.trim() : '';
    const change = typeof pc.change === 'string' ? pc.change.trim().toLowerCase() : '';
    if (!ref) errors.push(`position_changes[${i}].ref must be a non-empty string.`);
    if (!VALID_POS_CHANGES.has(change)) {
      errors.push(
        `position_changes[${i}].change must be withdrawn, revised, or maintained (got "${change}").`
      );
    }
    if (ref && VALID_POS_CHANGES.has(change)) {
      position_changes.push({
        ref,
        change: change as AgentPositionChangeOutput['change'],
        note: typeof pc.note === 'string' ? sanitizeModelOutput(pc.note) : '',
      });
    }
  }

  let sign_off: AgentSignOffOutput | null = null;
  if (
    options.allowSignOff &&
    Object.prototype.hasOwnProperty.call(obj, 'sign_off') &&
    obj.sign_off !== undefined &&
    obj.sign_off !== null
  ) {
    if (typeof obj.sign_off !== 'object' || Array.isArray(obj.sign_off)) {
      errors.push('"sign_off" must be an object with "verdict" ("approve" | "object") and optional "note".');
    } else {
      const so = obj.sign_off as Record<string, unknown>;
      const verdict = typeof so.verdict === 'string' ? so.verdict.trim().toLowerCase() : '';
      if (!VALID_SIGN_OFF_VERDICTS.has(verdict as AgentSignOffOutput['verdict'])) {
        errors.push(`sign_off.verdict must be "approve" or "object" (got "${verdict}").`);
      }
      let note = '';
      if (so.note !== undefined && so.note !== null) {
        if (typeof so.note !== 'string') {
          errors.push('sign_off.note must be a string.');
        } else {
          note = sanitizeModelOutput(so.note);
        }
      }
      if (
        VALID_SIGN_OFF_VERDICTS.has(verdict as AgentSignOffOutput['verdict']) &&
        (so.note === undefined || so.note === null || typeof so.note === 'string')
      ) {
        sign_off = {
          verdict: verdict as AgentSignOffOutput['verdict'],
          note,
        };
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    output: { agreements, objections, proposals, position_changes, sign_off },
  };
}

/**
 * Strictly parses and validates the orchestrator's end-of-round JSON update.
 */
export function parseAndValidateOrchestratorUpdate(
  rawText: string,
  existingLedger: LedgerItemRecord[]
):
  | { ok: true; operations: LedgerOperation[]; rollingSummary: string; summaryTrimmed: boolean }
  | { ok: false; errors: string[] } {
  const jsonBlock = extractJsonBlock(rawText);
  if (!jsonBlock) {
    return { ok: false, errors: ['Orchestrator response did not contain a JSON object.'] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonBlock);
  } catch (err) {
    return {
      ok: false,
      errors: [`Invalid JSON syntax: ${err instanceof Error ? err.message : 'parse error'}.`],
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, errors: ['Orchestrator output must be a JSON object.'] };
  }

  const obj = parsed as Record<string, unknown>;
  const errors: string[] = [];

  if (!Array.isArray(obj.ledger_operations)) {
    errors.push('"ledger_operations" must be an array.');
  }
  if (typeof obj.rolling_summary !== 'string' || !obj.rolling_summary.trim()) {
    errors.push('"rolling_summary" must be a non-empty string.');
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const existingById = new Map(existingLedger.map((i) => [i.id, i]));
  const operations: LedgerOperation[] = [];

  for (let i = 0; i < (obj.ledger_operations as unknown[]).length; i += 1) {
    const raw = (obj.ledger_operations as unknown[])[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`ledger_operations[${i}] must be an object.`);
      continue;
    }
    const opObj = raw as Record<string, unknown>;
    const opKind = typeof opObj.op === 'string' ? opObj.op.trim().toLowerCase() : '';

    if (opKind === 'create') {
      const type = typeof opObj.type === 'string' ? opObj.type.trim().toLowerCase() : '';
      const text = typeof opObj.text === 'string' ? sanitizeModelOutput(opObj.text) : '';
      if (!VALID_LEDGER_TYPES.has(type as LedgerItemType)) {
        errors.push(`ledger_operations[${i}].type "${type}" is invalid.`);
        continue;
      }
      if (!text) {
        errors.push(`ledger_operations[${i}].text must be non-empty.`);
        continue;
      }

      const rawSev =
        typeof opObj.severity === 'string' ? opObj.severity.trim().toLowerCase() : '';
      let severity: LedgerSeverity | null = null;
      if (type === 'objection' || type === 'open_issue') {
        if (!VALID_SEVERITIES.has(rawSev as LedgerSeverity)) {
          errors.push(
            `ledger_operations[${i}].severity must be one of low, medium, high, critical for "${type}" (got "${rawSev}").`
          );
          continue;
        }
        severity = rawSev as LedgerSeverity;
      }

      const evidenceClean =
        typeof opObj.evidence === 'string' ? sanitizeModelOutput(opObj.evidence) : '';
      const fixClean =
        typeof opObj.fix === 'string' ? sanitizeModelOutput(opObj.fix) : '';

      operations.push({
        op: 'create',
        type: type as LedgerItemType,
        text,
        severity,
        author:
          typeof opObj.author === 'string' && opObj.author.trim()
            ? opObj.author.trim()
            : 'orchestrator',
        target:
          typeof opObj.target === 'string' && opObj.target.trim() && opObj.target.trim() !== 'null'
            ? opObj.target.trim()
            : null,
        evidence: evidenceClean || null,
        fix: fixClean || null,
        matches:
          typeof opObj.matches === 'string' &&
          opObj.matches.trim() &&
          opObj.matches.trim() !== 'null'
            ? opObj.matches.trim()
            : null,
      });
    } else if (opKind === 'update') {
      const id = typeof opObj.id === 'string' ? opObj.id.trim() : '';
      if (!id) {
        errors.push(`ledger_operations[${i}].id is required for update operations.`);
        continue;
      }
      const existing = existingById.get(id);
      const rawStatus =
        typeof opObj.status === 'string' && opObj.status.trim() && opObj.status.trim() !== 'null'
          ? opObj.status.trim().toLowerCase()
          : null;
      if (existing && rawStatus && !isValidStatusForType(existing.type, rawStatus)) {
        errors.push(
          `ledger_operations[${i}].status "${rawStatus}" is invalid for "${id}" (${existing.type}).`
        );
        continue;
      }

      const updateTextClean =
        typeof opObj.text === 'string' && opObj.text.trim() !== 'null'
          ? sanitizeModelOutput(opObj.text)
          : '';

      operations.push({
        op: 'update',
        id,
        status: rawStatus as LedgerOperation extends { op: 'update'; status: infer S } ? S : never,
        text: updateTextClean || null,
        note: typeof opObj.note === 'string' ? sanitizeModelOutput(opObj.note) : null,
      });
    } else {
      errors.push(`ledger_operations[${i}].op must be "create" or "update".`);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const rawSummary = sanitizeModelOutput(obj.rolling_summary as string);
  if (!rawSummary) {
    return { ok: false, errors: ['"rolling_summary" must be a non-empty string.'] };
  }
  const wordCount = countWords(rawSummary);
  const summaryTrimmed = wordCount > 300;
  return {
    ok: true,
    operations,
    rollingSummary: summaryTrimmed ? clampRollingSummary(rawSummary, 300) : rawSummary,
    summaryTrimmed,
  };
}

/**
 * Formats an agent's validated structured output for the human-readable
 * `agent_discussion` transcript log.
 */
export function renderAgentTurnTranscript(output: AgentStructuredOutput): string {
  const parts: string[] = [];

  if (output.agreements.length > 0) {
    parts.push(
      'Agreements:',
      ...output.agreements.map((a) => `- [${a.ref}] ${a.note || 'Agreed'}`)
    );
  }
  if (output.objections.length > 0) {
    if (parts.length > 0) parts.push('');
    parts.push('Objections:');
    for (const o of output.objections) {
      parts.push(
        `- [${o.severity.toUpperCase()}] on ${o.target}: ${o.text}\n  Evidence: ${o.evidence}\n  Fix: ${o.fix}${o.repeats ? `\n  Repeats: ${o.repeats}` : ''}`
      );
    }
  }
  if (output.proposals.length > 0) {
    if (parts.length > 0) parts.push('');
    parts.push('Proposals:');
    for (const p of output.proposals) {
      parts.push(
        `- ${p.text}${p.revises ? ` (revises ${p.revises})` : ''}${p.rationale ? `\n  Rationale: ${p.rationale}` : ''}`
      );
    }
  }
  if (output.position_changes.length > 0) {
    if (parts.length > 0) parts.push('');
    parts.push(
      'Position Changes:',
      ...output.position_changes.map(
        (pc) => `- [${pc.ref}] ${pc.change}${pc.note ? `: ${pc.note}` : ''}`
      )
    );
  }

  if (output.sign_off) {
    if (parts.length > 0) parts.push('');
    const label = output.sign_off.verdict === 'approve' ? 'Approve' : 'Object';
    parts.push(
      `Sign-off: ${label}${output.sign_off.note ? ` — ${output.sign_off.note}` : ''}`
    );
  }

  return parts.length > 0 ? parts.join('\n') : 'No agreements, objections, proposals, or position changes recorded.';
}

/**
 * Detects whether a cross-review raw response is an identical copy of the same
 * agent's valid first-pass output in the same round (ignoring outer whitespace).
 */
export function isIdenticalCrossReviewCopy(
  rawText: string,
  firstPass: { status: 'valid' | 'invalid'; raw_response?: string | null } | null | undefined
): boolean {
  if (!firstPass || firstPass.status !== 'valid') return false;
  const candidate = rawText.trim();
  const original = (firstPass.raw_response ?? '').trim();
  if (!candidate || !original) return false;
  return candidate === original;
}

/**
 * Detects whether a parsed agent turn contains no content at all
 * (every array empty: agreements, objections, proposals, position_changes —
 * and no sign_off verdict on cross-review turns).
 */
export function isEmptyAgentTurn(output: AgentStructuredOutput): boolean {
  return (
    output.agreements.length === 0 &&
    output.objections.length === 0 &&
    output.proposals.length === 0 &&
    output.position_changes.length === 0 &&
    !output.sign_off
  );
}

