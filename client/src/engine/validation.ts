import type {
  AgentAgreementOutput,
  AgentObjectionOutput,
  AgentPositionChangeOutput,
  AgentProposalOutput,
  AgentSignOffOutput,
  AgentStructuredOutput,
  CoverageCheckEntry,
  CoverageCheckStatus,
  FocusedPassLens,
  LedgerItemRecord,
  LedgerItemType,
  LedgerSeverity,
  ResearchRequestItem,
  StallRulingDecision,
  StallRulingEntry,
  StallRulingOutput,
} from '@/db/types';
import { extractJsonBlock } from '@/orchestrator/requirementsLogic';
import { computeDiscriminatingTokensByPart, tokenizeContentWords } from './deliverableChecks';
import { formatCoverageCheckLine, MAX_COVERAGE_LISTED_PARTS } from './focusedPass';
import {
  computeSuggestionSimilarity,
  isExplicitWithdrawalNote,
  isValidStatusForType,
  type LedgerOperation,
} from './ledger';
import { MAX_RESEARCH_REQUESTS_PER_TURN, sanitizeResearchUrl } from './research';
import { sanitizeModelOutput } from './untrusted';

const SIGN_OFF_OBJECT_MIN_NON_WS = 12;
const CROSS_REVIEW_NEAR_COPY_JACCARD = 0.8;
const LEDGER_ID_PATTERN = /[DIPO]-\d{3,}/;

const VALID_SEVERITIES = new Set<LedgerSeverity>(['low', 'medium', 'high', 'critical']);
const VALID_POS_CHANGES = new Set(['withdrawn', 'revised', 'maintained']);
const VALID_SIGN_OFF_VERDICTS = new Set<AgentSignOffOutput['verdict']>(['approve', 'object']);
const VALID_LEDGER_TYPES = new Set<LedgerItemType>([
  'decision',
  'open_issue',
  'proposal',
  'objection',
]);

const WITHDRAWAL_NOTE_RE =
  /\bwithdraw(?:n|ing|s)?\b|\bretract(?:ed|ing|s)?\b|\bno longer\b|\bdrop(?:ped|ping|s)?\b/i;
const AGREEMENT_NOTE_RE = /\bagree/i;
const MAX_COVERAGE_EVIDENCE_WORDS = 20;

export const STANDARD_COVERAGE_GAP_NOTE = 'No relevant accepted plan item found';
const AGENT_META_COVERAGE_NOTE_RE =
  /evidence does not|keyword|\bkey\s+words?\b|does not match|must be|invalid|not a substring/i;
const FOCUSED_TEXT_ALIAS_KEYS = [
  'description',
  'title',
  'summary',
  'claim',
  'concern',
  'issue',
  'finding',
  'breaks',
  'impact',
  'observation',
] as const;
const DEFAULT_FOCUSED_FIX = 'Review and address this concern.';
const DEFAULT_FOCUSED_RATIONALE = 'Raised in a focused pass.';
const MAX_DERIVED_EVIDENCE_TEXT_CHARS = 240;

function firstSentenceOf(raw: string, maxChars = MAX_DERIVED_EVIDENCE_TEXT_CHARS): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const match = cleaned.match(/^(.+?[.!?])(?:\s|$)/);
  const sentence = match ? match[1].trim() : cleaned;
  if (sentence.length <= maxChars) return sentence;
  return `${sentence.slice(0, maxChars - 3).replace(/\s+\S*$/, '').trimEnd()}...`;
}

function firstNonEmptyAliasString(obj: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string') {
      const cleaned = sanitizeModelOutput(val);
      if (cleaned) return cleaned;
    }
  }
  return '';
}

function normalizeCoverageNote(rawNote: string): string {
  const cleaned = rawNote ? rawNote.slice(0, 200) : '';
  if (!cleaned) return '';
  if (AGENT_META_COVERAGE_NOTE_RE.test(cleaned)) {
    return STANDARD_COVERAGE_GAP_NOTE;
  }
  return cleaned;
}

function normalizeForCoverageMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[*_`#>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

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
  options: {
    allowSignOff?: boolean;
    ownOpenObjectionIds?: readonly string[] | ReadonlySet<string>;
    isFocusedPass?: boolean;
    focusedLens?: FocusedPassLens;
    requirementParts?: readonly string[];
    expectedPartIds?: readonly string[];
    validLedgerIds?: readonly string[] | ReadonlySet<string>;
    ledgerTextById?: Readonly<Record<string, string>> | ReadonlyMap<string, string>;
    allowResearchRequests?: boolean;
  } = {}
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

  const warnings: string[] = [];
  let droppedEmptyObjections = 0;
  let droppedCoverageObjections = 0;
  let filledFocusedFieldCount = 0;
  const objections: AgentObjectionOutput[] = [];
  for (let i = 0; i < (obj.objections as unknown[]).length; i += 1) {
    const raw = (obj.objections as unknown[])[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      if (options.isFocusedPass && options.focusedLens === 'coverage') {
        droppedCoverageObjections += 1;
        continue;
      }
      errors.push(`objections[${i}] must be an object.`);
      continue;
    }
    const o = raw as Record<string, unknown>;
    let text = typeof o.text === 'string' ? sanitizeModelOutput(o.text) : '';
    let evidence = typeof o.evidence === 'string' ? sanitizeModelOutput(o.evidence) : '';
    let fix = typeof o.fix === 'string' ? sanitizeModelOutput(o.fix) : '';
    let severity = typeof o.severity === 'string' ? o.severity.trim().toLowerCase() : '';
    if (options.isFocusedPass) {
      if (options.focusedLens === 'coverage') {
        if (!text) {
          droppedEmptyObjections += 1;
        } else {
          droppedCoverageObjections += 1;
        }
        continue;
      }
      let filledThisItem = false;
      if (!text) {
        const aliasText = firstNonEmptyAliasString(o, FOCUSED_TEXT_ALIAS_KEYS);
        if (aliasText) {
          text = aliasText;
          filledThisItem = true;
        } else if (evidence) {
          const derived = firstSentenceOf(evidence);
          if (derived) {
            text = derived;
            filledThisItem = true;
          }
        }
      }
      if (!text) {
        droppedEmptyObjections += 1;
        continue;
      }
      if (!evidence) {
        evidence = text;
        filledThisItem = true;
      }
      if (!fix) {
        fix = DEFAULT_FOCUSED_FIX;
        filledThisItem = true;
      }
      if (!VALID_SEVERITIES.has(severity as LedgerSeverity)) {
        severity = 'medium';
        filledThisItem = true;
      }
      if (filledThisItem) {
        filledFocusedFieldCount += 1;
      }
    }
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
  if (droppedEmptyObjections > 0) {
    warnings.push(`Dropped ${droppedEmptyObjections} empty objection(s)`);
  }
  if (droppedCoverageObjections > 0) {
    warnings.push(`Dropped ${droppedCoverageObjections} objection(s) on coverage turn`);
  }

  let droppedEmptyProposals = 0;
  const proposals: AgentProposalOutput[] = [];
  for (let i = 0; i < (obj.proposals as unknown[]).length; i += 1) {
    const raw = (obj.proposals as unknown[])[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`proposals[${i}] must be an object.`);
      continue;
    }
    const p = raw as Record<string, unknown>;
    let text = typeof p.text === 'string' ? sanitizeModelOutput(p.text) : '';
    let rationale = typeof p.rationale === 'string' ? sanitizeModelOutput(p.rationale) : '';
    if (options.isFocusedPass) {
      let filledThisItem = false;
      if (!text) {
        const aliasText = firstNonEmptyAliasString(p, FOCUSED_TEXT_ALIAS_KEYS);
        if (aliasText) {
          text = aliasText;
          filledThisItem = true;
        } else {
          const evText = typeof p.evidence === 'string' ? sanitizeModelOutput(p.evidence) : '';
          const derived = evText ? firstSentenceOf(evText) : '';
          if (derived) {
            text = derived;
            filledThisItem = true;
          }
        }
      }
      if (!text) {
        droppedEmptyProposals += 1;
        continue;
      }
      if (!rationale) {
        rationale = DEFAULT_FOCUSED_RATIONALE;
        filledThisItem = true;
      }
      if (filledThisItem) {
        filledFocusedFieldCount += 1;
      }
    } else if (!text) {
      errors.push(`proposals[${i}].text must be a non-empty string.`);
      continue;
    }
    const revises =
      typeof p.revises === 'string' && p.revises.trim().length > 0 && p.revises.trim() !== 'null'
        ? p.revises.trim()
        : null;
    proposals.push({
      text,
      rationale,
      revises,
    });
  }
  if (filledFocusedFieldCount > 0) {
    warnings.push(`Filled missing fields from alternate keys in ${filledFocusedFieldCount} item(s)`);
  }
  if (droppedEmptyProposals > 0) {
    warnings.push(`Dropped ${droppedEmptyProposals} empty proposal(s)`);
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
      const note = typeof pc.note === 'string' ? sanitizeModelOutput(pc.note) : '';
      const typedChange = change as AgentPositionChangeOutput['change'];
      const describesWithdrawal =
        WITHDRAWAL_NOTE_RE.test(note) &&
        (!/\bwithdraw(?:n|ing|s)?\b|\bretract(?:ed|ing|s)?\b/i.test(note) ||
          isExplicitWithdrawalNote(note, ref));
      if ((typedChange === 'revised' || typedChange === 'maintained') && describesWithdrawal) {
        warnings.push(
          `Possible mislabel: note describes a withdrawal but the stance is '${typedChange}'`
        );
      } else if (typedChange === 'maintained' && AGREEMENT_NOTE_RE.test(note)) {
        warnings.push(
          "Possible mislabel: note expresses agreement; use agreements for other agents' items"
        );
      }
      position_changes.push({
        ref,
        change: typedChange,
        note,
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
        if (verdict === 'object') {
          const nonWsLen = note.replace(/\s+/g, '').length;
          const hasExplanation = nonWsLen >= SIGN_OFF_OBJECT_MIN_NON_WS;
          const hasBackingRef =
            objections.length > 0 ||
            position_changes.some((pc) => pc.change === 'maintained') ||
            LEDGER_ID_PATTERN.test(note);
          if (!hasExplanation || !hasBackingRef) {
            errors.push(
              'sign_off with verdict "object" requires a "note" with at least 12 non-whitespace characters AND at least one of: a new objection in this turn, a "maintained" entry in position_changes, or a ledger ID (e.g., O-004) in the note.'
            );
          }
        } else if (verdict === 'approve' && options.ownOpenObjectionIds) {
          const ownSet = new Set<string>();
          for (const id of options.ownOpenObjectionIds) {
            const norm = id.trim().toUpperCase();
            if (norm) ownSet.add(norm);
          }
          if (ownSet.size > 0) {
            const conflictingRefs = [
              ...new Set(
                position_changes
                  .filter(
                    (pc) =>
                      pc.change === 'maintained' &&
                      ownSet.has(pc.ref.trim().toUpperCase())
                  )
                  .map((pc) => pc.ref.trim().toUpperCase())
              ),
            ];
            if (conflictingRefs.length > 0) {
              warnings.push(
                `sign_off "approve" conflicts with maintaining own open objection(s): ${conflictingRefs.join(', ')}. Output "withdrawn" if resolved, or "object" if still blocking exit.`
              );
            }
          }
        }
        sign_off = {
          verdict: verdict as AgentSignOffOutput['verdict'],
          note,
        };
      }
    }
  }

  let no_new_points: boolean | undefined;
  let no_findings: boolean | undefined;
  let no_findings_note: string | null = null;
  let coverage_check: CoverageCheckEntry[] | undefined;
  if (!options.isFocusedPass) {
    if (
      Object.prototype.hasOwnProperty.call(obj, 'no_new_points') &&
      obj.no_new_points !== undefined
    ) {
      if (typeof obj.no_new_points !== 'boolean') {
        errors.push('"no_new_points" must be a boolean when provided.');
      } else {
        no_new_points = obj.no_new_points;
      }
    }
  }
  if (options.isFocusedPass) {
    if (
      Object.prototype.hasOwnProperty.call(obj, 'sign_off') &&
      obj.sign_off !== undefined &&
      obj.sign_off !== null
    ) {
      errors.push('"sign_off" is not allowed on focused pass turns.');
    }
    if (Object.prototype.hasOwnProperty.call(obj, 'no_findings') && obj.no_findings !== undefined) {
      if (typeof obj.no_findings !== 'boolean') {
        errors.push('"no_findings" must be a boolean when provided.');
      } else {
        no_findings = obj.no_findings;
      }
    }
    const rawNote =
      typeof obj.no_findings_note === 'string'
        ? obj.no_findings_note
        : typeof obj.note === 'string'
          ? obj.note
          : '';
    if (rawNote) {
      no_findings_note = sanitizeModelOutput(rawNote);
    }

    if (options.focusedLens === 'coverage') {
      const validStatuses = new Set<CoverageCheckStatus>(['covered', 'partial', 'not_covered']);
      const validIdSet: ReadonlySet<string> | null = options.validLedgerIds
        ? options.validLedgerIds instanceof Set
          ? options.validLedgerIds
          : new Set(options.validLedgerIds)
        : null;
      const expectedPartIds: string[] | null =
        options.expectedPartIds !== undefined
          ? options.expectedPartIds.map((id) => id.trim().toUpperCase()).filter(Boolean)
          : options.requirementParts !== undefined
            ? Array.from(
                { length: Math.min(options.requirementParts.length, MAX_COVERAGE_LISTED_PARTS) },
                (_v, idx) => `R${idx + 1}`
              )
            : null;
      const expectedIdSet = expectedPartIds !== null ? new Set(expectedPartIds) : null;

      const lookupLedgerText = (id: string): string | undefined => {
        if (!options.ledgerTextById) return undefined;
        if (options.ledgerTextById instanceof Map) {
          return options.ledgerTextById.get(id);
        }
        return (options.ledgerTextById as Readonly<Record<string, string>>)[id];
      };
      const listedParts =
        options.requirementParts !== undefined
          ? options.requirementParts.slice(0, MAX_COVERAGE_LISTED_PARTS)
          : null;
      const discriminatingByPart =
        listedParts !== null ? computeDiscriminatingTokensByPart(listedParts) : null;

      if (!Object.prototype.hasOwnProperty.call(obj, 'coverage_check') || !Array.isArray(obj.coverage_check)) {
        errors.push(
          'Coverage-lens turn must include a "coverage_check" array of { "part_id": "R1", "status": "covered" | "partial" | "not_covered", "ledger_ids": string[], "evidence"?: string } entries covering every listed part_id exactly once.'
        );
      } else {
        const parsedEntries: CoverageCheckEntry[] = [];
        const seenPartIds = new Set<string>();
        let allEntriesCoveredWithValidIds = true;
        let downgradedCount = 0;

        for (let i = 0; i < obj.coverage_check.length; i += 1) {
          const rawEntry = obj.coverage_check[i];
          if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
            errors.push(`coverage_check[${i}] must be an object with "part_id", "status", and "ledger_ids".`);
            allEntriesCoveredWithValidIds = false;
            continue;
          }
          const e = rawEntry as Record<string, unknown>;
          const partId = typeof e.part_id === 'string' ? e.part_id.trim().toUpperCase() : '';
          const partLabel = typeof e.part === 'string' ? sanitizeModelOutput(e.part).trim() : '';
          const status = typeof e.status === 'string' ? e.status.trim().toLowerCase() : '';
          let evidence = typeof e.evidence === 'string' ? sanitizeModelOutput(e.evidence).trim() : '';
          const rawEntryNote = typeof e.note === 'string' ? sanitizeModelOutput(e.note).trim() : '';
          let entryNote = normalizeCoverageNote(rawEntryNote);
          if (!partId || !/^R\d+$/.test(partId)) {
            errors.push(`coverage_check[${i}].part_id must be a valid numbered ID like "R1" (got "${typeof e.part_id === 'string' ? e.part_id : ''}").`);
            allEntriesCoveredWithValidIds = false;
            continue;
          }
          if (expectedIdSet !== null && !expectedIdSet.has(partId)) {
            errors.push(
              `coverage_check[${i}] references unknown part_id "${partId}". Valid IDs: ${expectedPartIds!.join(', ') || '(none)'}.`
            );
            allEntriesCoveredWithValidIds = false;
            continue;
          }
          if (seenPartIds.has(partId)) {
            errors.push(
              `coverage_check[${i}] duplicates part_id "${partId}". Every listed part_id must appear exactly once.`
            );
            allEntriesCoveredWithValidIds = false;
            continue;
          }
          seenPartIds.add(partId);

          if (!validStatuses.has(status as CoverageCheckStatus)) {
            errors.push(
              `coverage_check[${i}].status must be "covered", "partial", or "not_covered" (got "${status}").`
            );
            allEntriesCoveredWithValidIds = false;
            continue;
          }

          if (!Array.isArray(e.ledger_ids)) {
            errors.push(`coverage_check[${i}].ledger_ids must be an array of ledger ID strings.`);
            allEntriesCoveredWithValidIds = false;
            continue;
          }
          const ledgerIds = e.ledger_ids
            .filter((id): id is string => typeof id === 'string')
            .map((id) => id.trim())
            .filter(Boolean);

          let effectiveStatus = status as CoverageCheckStatus;
          if (effectiveStatus === 'covered') {
            const unknownIds = validIdSet ? ledgerIds.filter((id) => !validIdSet.has(id)) : [];
            const validCited = validIdSet ? ledgerIds.filter((id) => validIdSet.has(id)) : ledgerIds;
            if (ledgerIds.length === 0 || validCited.length === 0) {
              errors.push(
                `coverage_check[${i}] ("${partId}") is marked "covered" but must cite at least one existing non-withdrawn/non-rejected ledger ID in "ledger_ids".`
              );
              allEntriesCoveredWithValidIds = false;
            } else if (unknownIds.length > 0) {
              errors.push(
                `coverage_check[${i}] ("${partId}") cites unknown or withdrawn/rejected ledger ID(s): ${unknownIds.join(', ')}. Cite only existing active/open/resolved/accepted ledger IDs.`
              );
              allEntriesCoveredWithValidIds = false;
            } else {
              let evidenceFailed = false;
              if (!evidence) {
                evidenceFailed = true;
              } else if (countWords(evidence) > MAX_COVERAGE_EVIDENCE_WORDS) {
                evidenceFailed = true;
              } else {
                const normalizedEvidence = normalizeForCoverageMatch(evidence);
                if (!normalizedEvidence) {
                  evidenceFailed = true;
                } else {
                  if (options.ledgerTextById) {
                    const matchesCitedItem = validCited.some((id) => {
                      const itemText = lookupLedgerText(id);
                      if (typeof itemText !== 'string' || !itemText.trim()) return false;
                      return normalizeForCoverageMatch(itemText).includes(normalizedEvidence);
                    });
                    if (!matchesCitedItem) {
                      evidenceFailed = true;
                    }
                  }
                  if (!evidenceFailed && discriminatingByPart !== null) {
                    const partIndex = Number.parseInt(partId.slice(1), 10) - 1;
                    const partDisc = discriminatingByPart[partIndex];
                    if (partDisc && partDisc.size > 0) {
                      const evTokens = tokenizeContentWords(evidence);
                      let sharesDiscToken = false;
                      for (const tok of evTokens) {
                        if (partDisc.has(tok)) {
                          sharesDiscToken = true;
                          break;
                        }
                      }
                      if (!sharesDiscToken) {
                        evidenceFailed = true;
                      }
                    }
                  }
                }
              }
              if (evidenceFailed) {
                effectiveStatus = 'partial';
                evidence = '';
                entryNote = STANDARD_COVERAGE_GAP_NOTE;
                downgradedCount += 1;
                allEntriesCoveredWithValidIds = false;
              }
            }
          } else {
            allEntriesCoveredWithValidIds = false;
          }

          parsedEntries.push({
            part_id: partId,
            ...(partLabel ? { part: partLabel } : {}),
            status: effectiveStatus,
            ledger_ids: ledgerIds,
            ...(evidence ? { evidence } : {}),
            ...(entryNote ? { note: entryNote } : {}),
          });
        }

        if (downgradedCount > 0) {
          warnings.push(
            `Downgraded ${downgradedCount} covered entry/entries to partial (${STANDARD_COVERAGE_GAP_NOTE})`
          );
        }

        if (expectedPartIds !== null) {
          const missingIds = expectedPartIds.filter((id) => !seenPartIds.has(id));
          if (missingIds.length > 0) {
            errors.push(
              `coverage_check is missing required part_id(s): ${missingIds.join(', ')}. Every listed part_id must appear exactly once.`
            );
            allEntriesCoveredWithValidIds = false;
          }
        } else if (seenPartIds.size === 0) {
          errors.push('coverage_check must contain at least one part_id entry.');
          allEntriesCoveredWithValidIds = false;
        }

        if (errors.length === 0) {
          coverage_check = parsedEntries;
          const derivedNoFindings = allEntriesCoveredWithValidIds;
          if (typeof no_findings === 'boolean' && no_findings !== derivedNoFindings) {
            warnings.push('no_findings corrected from entries');
          }
          no_findings = derivedNoFindings;
        }
      }
    }

    if (
      options.focusedLens !== 'coverage' &&
      Object.prototype.hasOwnProperty.call(obj, 'coverage_check') &&
      obj.coverage_check !== undefined
    ) {
      warnings.push(
        `Ignored "coverage_check" because it is only used on coverage passes (current lens: ${options.focusedLens}).`
      );
    }
  }

  const research_requests: ResearchRequestItem[] = [];
  if (
    options.allowResearchRequests !== false &&
    Object.prototype.hasOwnProperty.call(obj, 'research_requests') &&
    Array.isArray(obj.research_requests)
  ) {
    for (const rawReq of obj.research_requests as unknown[]) {
      if (research_requests.length >= MAX_RESEARCH_REQUESTS_PER_TURN) break;
      if (!rawReq || typeof rawReq !== 'object' || Array.isArray(rawReq)) continue;
      const r = rawReq as Record<string, unknown>;
      const action =
        r.action === 'fetch_page' ? 'fetch_page' : r.action === 'search_web' ? 'search_web' : null;
      if (!action) continue;
      const reason =
        typeof r.reason === 'string' ? sanitizeModelOutput(r.reason).trim().slice(0, 240) : undefined;
      if (action === 'search_web') {
        const query = typeof r.query === 'string' ? sanitizeModelOutput(r.query).trim().slice(0, 400) : '';
        if (!query) continue;
        research_requests.push({ action: 'search_web', query, ...(reason ? { reason } : {}) });
      } else {
        const url = sanitizeResearchUrl(r.url);
        if (!url) continue;
        research_requests.push({ action: 'fetch_page', url, ...(reason ? { reason } : {}) });
      }
    }
  }

  if (options.isFocusedPass) {
    const coverageSatisfied =
      options.focusedLens === 'coverage' && coverage_check !== undefined;
    const researchRequestOnly = research_requests.length > 0 && options.allowResearchRequests === true;
    if (
      errors.length === 0 &&
      !coverageSatisfied &&
      objections.length === 0 &&
      proposals.length === 0 &&
      no_findings !== true &&
      !researchRequestOnly
    ) {
      const dropHint = warnings.length > 0 ? ` (${warnings.join('; ')})` : '';
      errors.push(
        `Focused pass turn must include at least one objection or proposal, or set "no_findings": true.${dropHint}`
      );
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  if (no_new_points === true && (objections.length > 0 || proposals.length > 0)) {
    no_new_points = false;
    warnings.push('Ignored "no_new_points": true because new objections or proposals were included.');
  }

  return {
    ok: true,
    output: {
      agreements,
      objections,
      proposals,
      position_changes,
      sign_off,
      ...(no_new_points !== undefined ? { no_new_points } : {}),
      ...(no_findings !== undefined ? { no_findings } : {}),
      ...(no_findings_note ? { no_findings_note } : {}),
      ...(coverage_check !== undefined ? { coverage_check } : {}),
      ...(research_requests.length > 0 ? { research_requests } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    },
  };
}

/**
 * Strictly parses and validates the orchestrator's end-of-round JSON update.
 */
export function parseAndValidateOrchestratorUpdate(
  rawText: string,
  existingLedger: LedgerItemRecord[]
):
  | {
      ok: true;
      operations: LedgerOperation[];
      rollingSummary: string;
      summaryTrimmed: boolean;
      nextRoundFocus: string | null;
    }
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

      const provisionalRaw =
        typeof opObj.provisional_id === 'string' &&
        opObj.provisional_id.trim() &&
        opObj.provisional_id.trim() !== 'null'
          ? opObj.provisional_id.trim().toUpperCase()
          : null;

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
        ...(provisionalRaw ? { provisional_id: provisionalRaw } : {}),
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
  let nextRoundFocus: string | null = null;
  if (typeof obj.next_round_focus === 'string') {
    const cleanedFocus = sanitizeModelOutput(obj.next_round_focus).replace(/\s+/g, ' ').trim();
    if (cleanedFocus) {
      nextRoundFocus =
        cleanedFocus.length > 280 ? `${cleanedFocus.slice(0, 277).trimEnd()}...` : cleanedFocus;
    }
  }
  return {
    ok: true,
    operations,
    rollingSummary: summaryTrimmed ? clampRollingSummary(rawSummary, 300) : rawSummary,
    summaryTrimmed,
    nextRoundFocus,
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

  if (output.coverage_check && output.coverage_check.length > 0) {
    if (parts.length > 0) parts.push('');
    parts.push(formatCoverageCheckLine(output.coverage_check));
  }

  if (output.no_findings && (parts.length === 0 || (parts.length === 1 && output.coverage_check?.length))) {
    const noteLine = output.no_findings_note
      ? `No new findings — ${output.no_findings_note}`
      : 'No new findings.';
    return parts.length > 0 ? `${parts[0]}\n${noteLine}` : noteLine;
  }

  if (output.no_new_points) {
    return parts.length > 0
      ? `${parts.join('\n')}\nNo new points.`
      : 'Aligned with current ledger — no new points.';
  }

  return parts.length > 0 ? parts.join('\n') : 'No agreements, objections, proposals, or position changes recorded.';
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.trim().replace(/\s+/g, ' ');
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalizeJsonValue(record[key]);
    }
    return sorted;
  }
  return value;
}

function tryParseJsonBlock(rawText: string): { ok: true; value: unknown } | { ok: false } {
  const block = extractJsonBlock(rawText);
  if (!block) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(block) };
  } catch {
    return { ok: false };
  }
}

/**
 * Detects whether a cross-review raw response is an identical or near-copy of
 * the same agent's valid first-pass output in the same round:
 * (a) Canonical JSON match (sorted keys, trimmed and whitespace-collapsed strings),
 *     falling back to trimmed raw text if either side cannot be parsed as JSON.
 * (b) Near-copy rule: ALL objections and proposals in the cross-review turn are
 *     near-duplicates (Jaccard >= 0.8) of the agent's Phase 1 items AND the turn
 *     has no agreements, no position_changes, and no references to other items
 *     not already targeted/revised in Phase 1.
 */
export function isIdenticalCrossReviewCopy(
  rawText: string,
  firstPass:
    | {
        status: 'valid' | 'invalid';
        raw_response?: string | null;
        output?: AgentStructuredOutput | null;
      }
    | null
    | undefined
): boolean {
  if (!firstPass || firstPass.status !== 'valid') return false;
  const candidate = rawText.trim();
  const original = (firstPass.raw_response ?? '').trim();
  if (!candidate || !original) return false;

  const parsedCandidate = tryParseJsonBlock(candidate);
  const parsedOriginal = tryParseJsonBlock(original);

  if (parsedCandidate.ok && parsedOriginal.ok) {
    if (
      JSON.stringify(canonicalizeJsonValue(parsedCandidate.value)) ===
      JSON.stringify(canonicalizeJsonValue(parsedOriginal.value))
    ) {
      return true;
    }
  } else if (candidate === original) {
    return true;
  }

  // (b) Near-copy rule on structured outputs
  const candParsedTurn = parseAndValidateAgentTurn(candidate, { allowSignOff: true });
  if (!candParsedTurn.ok) return false;
  const candOut = candParsedTurn.output;

  const origOut =
    firstPass.output ??
    (() => {
      const p = parseAndValidateAgentTurn(original, { allowSignOff: false });
      return p.ok ? p.output : null;
    })();
  if (!origOut) return false;

  // Empty arrays are handled by isEmptyAgentTurn, not copy detection
  if (candOut.objections.length === 0 && candOut.proposals.length === 0) return false;
  if (candOut.agreements.length > 0 || candOut.position_changes.length > 0) return false;

  const ownPhase1Refs = new Set<string>();
  for (const o of origOut.objections) {
    if (o.target?.trim()) ownPhase1Refs.add(o.target.trim());
  }
  for (const p of origOut.proposals) {
    if (p.revises?.trim()) ownPhase1Refs.add(p.revises.trim());
  }

  const referencesOtherItem =
    candOut.objections.some((o) => {
      const target = o.target?.trim() ?? '';
      return LEDGER_ID_PATTERN.test(target) && !ownPhase1Refs.has(target);
    }) ||
    candOut.proposals.some((p) => {
      const revises = p.revises?.trim() ?? '';
      return LEDGER_ID_PATTERN.test(revises) && !ownPhase1Refs.has(revises);
    });
  if (referencesOtherItem) return false;

  if (candOut.objections.length > 0 && origOut.objections.length === 0) return false;
  if (candOut.proposals.length > 0 && origOut.proposals.length === 0) return false;

  const allObjectionsNearDup = candOut.objections.every((obj) =>
    origOut.objections.some(
      (fpObj) =>
        computeSuggestionSimilarity(obj.text, fpObj.text) >= CROSS_REVIEW_NEAR_COPY_JACCARD
    )
  );
  const allProposalsNearDup = candOut.proposals.every((prop) =>
    origOut.proposals.some(
      (fpProp) =>
        computeSuggestionSimilarity(prop.text, fpProp.text) >= CROSS_REVIEW_NEAR_COPY_JACCARD
    )
  );

  return allObjectionsNearDup && allProposalsNearDup;
}

/**
 * Detects whether a parsed agent turn contains no content at all
 * (every array empty: agreements, objections, proposals, position_changes —
 * and no sign_off verdict on cross-review turns).
 */
export function isEmptyAgentTurn(
  output: AgentStructuredOutput,
  options: { allowResearchRequestOnly?: boolean } = {}
): boolean {
  if (
    options.allowResearchRequestOnly &&
    Array.isArray(output.research_requests) &&
    output.research_requests.length > 0
  ) {
    return false;
  }
  return (
    output.agreements.length === 0 &&
    output.objections.length === 0 &&
    output.proposals.length === 0 &&
    output.position_changes.length === 0 &&
    !output.sign_off
  );
}

const VALID_STALL_RULING_DECISIONS = new Set<StallRulingDecision>([
  'resolve',
  'accept_risk',
  'accept',
  'reject',
  'escalate',
]);

function allowedStallRulingDecisionsForType(type: LedgerItemType): readonly StallRulingDecision[] {
  switch (type) {
    case 'objection':
      return ['resolve', 'accept_risk', 'escalate'];
    case 'proposal':
      return ['accept', 'reject', 'escalate'];
    case 'open_issue':
      return ['resolve', 'escalate'];
    default:
      return ['escalate'];
  }
}

export type StallRulingValidationResult =
  | { ok: true; output: StallRulingOutput }
  | { ok: false; errors: string[] };

/**
 * Strictly validates an Orchestrator stall-ruling JSON payload:
 * - Valid JSON with `rulings` array and non-empty `summary`.
 * - Every listed stalled item has exactly one ruling (no missing, duplicate, or unknown IDs).
 * - Decision is valid for that item's type.
 * - Non-empty `note` is required for every decision.
 */
export function parseAndValidateStallRuling(
  rawText: string,
  stalledItems: LedgerItemRecord[]
): StallRulingValidationResult {
  const jsonText = extractJsonBlock(rawText);
  if (!jsonText) {
    return { ok: false, errors: ['Response did not contain a valid JSON object.'] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    return {
      ok: false,
      errors: [`Invalid JSON: ${err instanceof Error ? err.message : 'parse error'}.`],
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, errors: ['Response must be a JSON object.'] };
  }
  const obj = parsed as Record<string, unknown>;
  const errors: string[] = [];

  if (!Array.isArray(obj.rulings)) {
    errors.push('"rulings" must be an array.');
  }
  const rawSummary = typeof obj.summary === 'string' ? sanitizeModelOutput(obj.summary) : '';
  if (!rawSummary) {
    errors.push('"summary" must be a non-empty string.');
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const stalledById = new Map<string, LedgerItemRecord>();
  for (const item of stalledItems) {
    stalledById.set(item.id, item);
  }

  const seenIds = new Set<string>();
  const rulings: StallRulingEntry[] = [];
  const rawRulings = obj.rulings as unknown[];

  for (let i = 0; i < rawRulings.length; i += 1) {
    const entry = rawRulings[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`rulings[${i}] must be an object.`);
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const itemId = typeof rec.item_id === 'string' ? rec.item_id.trim() : '';
    if (!itemId) {
      errors.push(`rulings[${i}].item_id is required.`);
      continue;
    }
    const item = stalledById.get(itemId);
    if (!item) {
      errors.push(`rulings[${i}].item_id "${itemId}" is not in the stalled items list.`);
      continue;
    }
    if (seenIds.has(itemId)) {
      errors.push(`rulings[${i}] duplicates ruling for "${itemId}".`);
      continue;
    }
    seenIds.add(itemId);

    const decisionRaw =
      typeof rec.decision === 'string' ? rec.decision.trim().toLowerCase() : '';
    if (!VALID_STALL_RULING_DECISIONS.has(decisionRaw as StallRulingDecision)) {
      errors.push(
        `rulings[${i}].decision "${decisionRaw}" is invalid (expected resolve, accept_risk, accept, reject, or escalate).`
      );
      continue;
    }
    const decision = decisionRaw as StallRulingDecision;
    const allowed = allowedStallRulingDecisionsForType(item.type);
    if (!allowed.includes(decision)) {
      errors.push(
        `rulings[${i}].decision "${decision}" is not allowed for ${item.type} "${itemId}" (allowed: ${allowed.join(', ')}).`
      );
      continue;
    }

    const note = typeof rec.note === 'string' ? sanitizeModelOutput(rec.note) : '';
    if (!note) {
      errors.push(`rulings[${i}].note must be a non-empty string for "${itemId}".`);
      continue;
    }

    rulings.push({ item_id: itemId, decision, note });
  }

  for (const item of stalledItems) {
    if (!seenIds.has(item.id)) {
      errors.push(`Missing ruling for stalled item "${item.id}".`);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    output: {
      rulings,
      summary: rawSummary,
    },
  };
}


