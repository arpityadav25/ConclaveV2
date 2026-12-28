import type {
  ExpandedSectionRecord,
  FinalOutputAutoChecks,
  FinalOutputRecord,
  FocusedPassLens,
  HedgingCheckResult,
  HedgingCheckStatus,
  LedgerItemRecord,
  LengthCheckResult,
  LengthTarget,
  RequirementRecord,
  RequirementTraceItem,
  RequirementsContent,
  RoundRecord,
  SectionBudget,
  SectionLengthResult,
  SpokenLengthEstimate,
  VerifiedClaimAuditItem,
} from '@/db/types';
import { formatInt } from './depth';
import {
  formatFocusedPassLensLabel,
  getMissingRequiredLenses,
  LENGTH_TARGET_PATTERNS,
  listRequirementParts,
  shouldSkipCoveragePass,
} from './focusedPass';
import { scanClaimCandidates } from './claimsScan';
import { isStyleOrFormatPart } from './ledger';
import { extractDomainFromUrl } from './research';

export type LedgerSourceItem = Pick<
  LedgerItemRecord,
  'id' | 'type' | 'status' | 'text' | 'round' | 'created_at' | 'updated_round'
>;

const NUMBER_TOKEN = '(\\d{1,3}(?:,\\d{3})+|\\d+)';

const RANGE_BETWEEN_RE = LENGTH_TARGET_PATTERNS.rangeBetween;
const RANGE_TO_RE = LENGTH_TARGET_PATTERNS.rangeTo;
const MAX_RE = LENGTH_TARGET_PATTERNS.max;
const MIN_RE = LENGTH_TARGET_PATTERNS.min;
const APPROX_KEYWORD_RE = LENGTH_TARGET_PATTERNS.approxKeyword;
const APPROX_TILDE_RE = LENGTH_TARGET_PATTERNS.approxTilde;
const APPROX_HYPHEN_WORD_RE = LENGTH_TARGET_PATTERNS.approxHyphenWord;

const LENGTH_FILLER_TOKENS = new Set([
  'target',
  'length',
  'word',
  'words',
  'approx',
  'approximately',
  'about',
  'around',
  'roughly',
  'between',
  'minimum',
  'maximum',
  'min',
  'max',
  'least',
  'most',
  'more',
  'less',
  'report',
  'document',
]);

const STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'are',
  'but',
  'not',
  'you',
  'all',
  'any',
  'can',
  'had',
  'her',
  'was',
  'one',
  'our',
  'out',
  'day',
  'get',
  'has',
  'him',
  'his',
  'how',
  'man',
  'new',
  'now',
  'old',
  'see',
  'two',
  'way',
  'who',
  'did',
  'its',
  'let',
  'put',
  'say',
  'she',
  'too',
  'use',
  'with',
  'that',
  'this',
  'from',
  'have',
  'they',
  'will',
  'would',
  'there',
  'their',
  'what',
  'about',
  'which',
  'when',
  'make',
  'like',
  'time',
  'just',
  'know',
  'take',
  'into',
  'year',
  'your',
  'good',
  'some',
  'could',
  'them',
  'other',
  'than',
  'then',
  'look',
  'only',
  'come',
  'over',
  'think',
  'also',
  'back',
  'after',
  'used',
  'using',
  'work',
  'first',
  'well',
  'even',
  'want',
  'because',
  'these',
  'give',
  'most',
  'such',
  'been',
  'were',
  'being',
  'both',
  'each',
  'more',
  'much',
  'should',
  'shall',
  'must',
  'may',
  'might',
  'upon',
  'very',
  'where',
  'while',
  'within',
  'without',
  'through',
  'against',
  'between',
  'during',
  'before',
  'under',
  'around',
  'across',
  'toward',
  'towards',
  'per',
  'via',
  'based',
  'base',
  'into',
  'onto',
  'does',
  'done',
  'have',
  'having',
]);

function parsePositiveInt(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/,/g, '');
  const value = Number.parseInt(cleaned, 10);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

function getContent(
  requirements: RequirementsContent | Pick<RequirementRecord, 'content'> | null | undefined
): RequirementsContent | null {
  if (!requirements) return null;
  return 'content' in requirements ? requirements.content : requirements;
}

function parseLengthFromText(rawText: string): { target: LengthTarget; matchText: string } | null {
  const source = rawText.trim().replace(/\s+/g, ' ');
  if (!source) return null;

  const betweenMatch = source.match(RANGE_BETWEEN_RE);
  if (betweenMatch) {
    const a = parsePositiveInt(betweenMatch[1]);
    const b = parsePositiveInt(betweenMatch[2]);
    if (a !== null && b !== null && b >= a) {
      return {
        target: {
          kind: 'range',
          min: Math.round(a * 0.9),
          max: Math.round(b * 1.1),
          source,
        },
        matchText: betweenMatch[0],
      };
    }
  }

  const toMatch = source.match(RANGE_TO_RE);
  if (toMatch) {
    const a = parsePositiveInt(toMatch[1]);
    const b = parsePositiveInt(toMatch[2]);
    if (a !== null && b !== null && b >= a) {
      return {
        target: {
          kind: 'range',
          min: Math.round(a * 0.9),
          max: Math.round(b * 1.1),
          source,
        },
        matchText: toMatch[0],
      };
    }
  }

  const maxMatch = source.match(MAX_RE);
  if (maxMatch) {
    const maxVal = parsePositiveInt(maxMatch[1]);
    if (maxVal !== null) {
      return {
        target: { kind: 'max', max: maxVal, source },
        matchText: maxMatch[0],
      };
    }
  }

  const minMatch = source.match(MIN_RE);
  if (minMatch) {
    const minVal = parsePositiveInt(minMatch[1]);
    if (minVal !== null) {
      return {
        target: { kind: 'min', min: minVal, source },
        matchText: minMatch[0],
      };
    }
  }

  const approxMatch =
    source.match(APPROX_KEYWORD_RE) ??
    source.match(APPROX_TILDE_RE) ??
    source.match(APPROX_HYPHEN_WORD_RE);
  if (approxMatch) {
    const n = parsePositiveInt(approxMatch[1]);
    if (n !== null) {
      return {
        target: {
          kind: 'approx',
          target: n,
          min: Math.round(n * 0.8),
          max: Math.round(n * 1.2),
          source,
        },
        matchText: approxMatch[0],
      };
    }
  }

  return null;
}

const SPOKEN_DELIVERABLE_RE =
  /\b(?:script|voiceover|voice-over|narration|video|podcast|speech|talk)\b/i;
const DURATION_MINUTES_RE = /\b(\d+(?:\.\d+)?)\s*(?:-|\s)?(?:minutes?|mins?\.?)\b/i;
const WPM_RE = /\b(\d{2,3})\s*(?:words?\s+per\s+minute|wpm)\b/i;
const PLAIN_WORDS_RE = new RegExp(`\\b${NUMBER_TOKEN}\\s+words?(?!\\s+per\\s+minute)\\b`, 'i');
const PLUS_MINUS_RE = /(?:±|\+\/-)\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\s*words?)?/i;
const SECTION_BUDGET_RE =
  /([^,;:.()\n]+?)\s*(?::\s*|\(\s*)~?\s*(\d{1,3}(?:,\d{3})+|\d+)\s*words?\s*\)?/gi;

export function getEligibleLengthLedgerItems(
  ledger: readonly LedgerSourceItem[] | null | undefined
): LedgerSourceItem[] {
  if (!ledger || ledger.length === 0) return [];
  return ledger
    .filter(
      (item) =>
        (item.type === 'decision' && item.status === 'active') ||
        (item.type === 'proposal' && item.status === 'accepted')
    )
    .slice()
    .sort((a, b) => {
      const ur = (b.updated_round ?? b.round ?? 0) - (a.updated_round ?? a.round ?? 0);
      if (ur !== 0) return ur;
      const r = (b.round ?? 0) - (a.round ?? 0);
      if (r !== 0) return r;
      const td = (b.type === 'decision' ? 1 : 0) - (a.type === 'decision' ? 1 : 0);
      if (td !== 0) return td;
      const ca = (b.created_at ?? 0) - (a.created_at ?? 0);
      if (ca !== 0) return ca;
      return b.id.localeCompare(a.id);
    });
}

function parseWpmFromLedger(eligible: readonly LedgerSourceItem[]): number {
  for (const item of eligible) {
    const m = WPM_RE.exec(item.text);
    if (m) {
      const val = Number.parseInt(m[1], 10);
      if (Number.isFinite(val) && val >= 60 && val <= 300) return val;
    }
  }
  return 140;
}

export function isSpokenDeliverable(
  requirements: RequirementsContent | Pick<RequirementRecord, 'content'> | null | undefined,
  ledger: readonly LedgerSourceItem[] | null | undefined
): boolean {
  const content = getContent(requirements);
  const texts: string[] = [];
  if (content) {
    if (content.final_output?.deliverable) texts.push(content.final_output.deliverable);
    if (content.final_output?.structure) texts.push(content.final_output.structure);
    if (content.final_output?.format) texts.push(content.final_output.format);
    if (content.project_overview?.objective) texts.push(content.project_overview.objective);
    if (content.project_overview?.intended_outcome) texts.push(content.project_overview.intended_outcome);
    for (const c of content.constraints ?? []) {
      if (typeof c === 'string') texts.push(c);
    }
    for (const r of content.functional_requirements ?? []) {
      if (typeof r === 'string') texts.push(r);
    }
  }
  for (const item of getEligibleLengthLedgerItems(ledger)) {
    texts.push(item.text);
  }
  return texts.some((t) => SPOKEN_DELIVERABLE_RE.test(t));
}

function parseSectionBudgetsFromText(rawText: string): SectionBudget[] {
  const text = rawText.trim().replace(/\s+/g, ' ');
  if (!text) return [];
  const results: SectionBudget[] = [];
  const seen = new Set<string>();
  SECTION_BUDGET_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SECTION_BUDGET_RE.exec(text)) !== null) {
    let label = match[1].trim();
    const colonIdx = label.lastIndexOf(':');
    if (colonIdx >= 0) {
      label = label.slice(colonIdx + 1).trim();
    }
    label = label.replace(/^(?:and|or)\s+/i, '').replace(/[\s\-–—]+$/, '').trim();
    const words = parsePositiveInt(match[2]);
    if (!label || label.length < 2 || !/[a-zA-Z]/.test(label)) continue;
    if (words === null || words < 20 || words > 50_000) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ label, words });
  }
  return results;
}

const TIME_RANGE_SECTION_RE =
  /([^,;:.()\n]+?)\s*\(\s*([^()\n]*?)(\d{1,2}:\d{2}(?::\d{2})?)\s*[-–—]\s*(\d{1,2}:\d{2}(?::\d{2})?)\s*\)/g;

function parseClockSeconds(raw: string): number | null {
  const parts = raw.trim().split(':').map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  }
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  return null;
}

function parseTimeRangeSectionBudgets(
  eligible: readonly LedgerSourceItem[]
): SectionBudget[] {
  const totalTarget = parseLengthTarget(null, eligible);
  const totalWords =
    totalTarget?.target ??
    (totalTarget?.min !== undefined && totalTarget?.max !== undefined
      ? Math.round((totalTarget.min + totalTarget.max) / 2)
      : (totalTarget?.min ?? totalTarget?.max ?? null));
  let wpm = 140;
  for (const item of eligible) {
    const m = WPM_RE.exec(item.text);
    if (m) {
      const parsedWpm = Number.parseInt(m[1], 10);
      if (Number.isFinite(parsedWpm) && parsedWpm >= 60 && parsedWpm <= 300) {
        wpm = parsedWpm;
        break;
      }
    }
  }

  for (const item of eligible) {
    const text = item.text.trim().replace(/\s+/g, ' ');
    if (!text) continue;
    const rawSections: Array<{ label: string; seconds: number }> = [];
    const seen = new Set<string>();
    TIME_RANGE_SECTION_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = TIME_RANGE_SECTION_RE.exec(text)) !== null) {
      let head = match[1].trim();
      const colonIdx = head.lastIndexOf(':');
      if (colonIdx >= 0) head = head.slice(colonIdx + 1).trim();
      head = head.replace(/^(?:and|or)\s+/i, '').replace(/[\s\-–—]+$/, '').trim();
      const sub = match[2].replace(/[,;:\s\-–—]+$/, '').trim();
      const startSec = parseClockSeconds(match[3]);
      const endSec = parseClockSeconds(match[4]);
      if (startSec === null || endSec === null || endSec <= startSec) continue;
      const label = sub && /[a-zA-Z]/.test(sub) ? `${head}: ${sub}` : head;
      if (!label || label.length < 2 || !/[a-zA-Z]/.test(label)) continue;
      const key = label.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      rawSections.push({ label, seconds: endSec - startSec });
    }
    if (rawSections.length < 2) continue;
    const totalSeconds = rawSections.reduce((sum, s) => sum + s.seconds, 0);
    if (totalSeconds <= 0) continue;
    const effectiveTotalWords =
      totalWords && totalWords >= 100
        ? totalWords
        : Math.round((totalSeconds / 60) * wpm);
    if (effectiveTotalWords < 100) continue;
    return rawSections.map((s) => ({
      label: s.label,
      words: Math.max(20, Math.round((s.seconds / totalSeconds) * effectiveTotalWords)),
      derived: 'time_range' as const,
    }));
  }
  return [];
}

/**
 * Returns the midpoint (or single target/bound) from a length check result.
 */
export function getLengthTargetMidpoint(
  length: Pick<LengthCheckResult, 'target' | 'min' | 'max'> | null | undefined
): number | null {
  if (!length) return null;
  if (typeof length.target === 'number' && Number.isFinite(length.target) && length.target > 0) {
    return length.target;
  }
  if (
    typeof length.min === 'number' &&
    Number.isFinite(length.min) &&
    typeof length.max === 'number' &&
    Number.isFinite(length.max)
  ) {
    return Math.round((length.min + length.max) / 2);
  }
  if (typeof length.min === 'number' && Number.isFinite(length.min) && length.min > 0) {
    return length.min;
  }
  if (typeof length.max === 'number' && Number.isFinite(length.max) && length.max > 0) {
    return length.max;
  }
  return null;
}

/**
 * Derives equal-split section budgets when no explicit or time-range budgets exist,
 * a total target word count is known, and at least 3 headed body sections are detected.
 */
export function deriveEqualSplitSectionBudgets(
  bodyText: string,
  totalTargetWords: number | null | undefined
): SectionBudget[] {
  if (
    typeof totalTargetWords !== 'number' ||
    !Number.isFinite(totalTargetWords) ||
    totalTargetWords < 100
  ) {
    return [];
  }
  const headed = splitDeliverableSections(bodyText).filter((s) => {
    if (s.heading.trim().length === 0 || s.words < 15) return false;
    const bodyOnlyLines = s.text
      .split('\n')
      .slice(1)
      .filter((l) => !HORIZONTAL_RULE_RE.test(l) && l.trim().length > 0);
    return bodyOnlyLines.length > 0 && countPlainWords(bodyOnlyLines.join(' ')) > 0;
  });
  if (headed.length < 3) return [];
  const perSection = Math.max(20, Math.round(totalTargetWords / headed.length));
  return headed.map((sec) => ({
    label: sec.heading,
    words: perSection,
    derived: 'equal_split' as const,
  }));
}

/**
 * Extracts section word budgets (e.g. "Introduction & Hook (~200 words)") from active
 * decisions and accepted proposals (latest first). Falls back to proportional word
 * budgets derived from time-range sections (e.g. "Act I (Intro, 0:00-2:00)") when no
 * explicit word budgets are present.
 */
export function parseSectionBudgets(
  ledger: readonly LedgerSourceItem[] | null | undefined
): SectionBudget[] {
  const eligible = getEligibleLengthLedgerItems(ledger);
  for (const item of eligible) {
    const parsed = parseSectionBudgetsFromText(item.text);
    if (parsed.length > 0) return parsed;
  }
  return parseTimeRangeSectionBudgets(eligible);
}

function parseLengthFromLedgerItem(item: LedgerSourceItem): LengthTarget | null {
  const source = item.text.trim().replace(/\s+/g, ' ');
  if (!source) return null;
  // Skip items that are purely multi-section budget distributions.
  if (parseSectionBudgetsFromText(source).length >= 2) return null;

  const pmMatch = PLUS_MINUS_RE.exec(source);
  const plainMatch = PLAIN_WORDS_RE.exec(source);
  const structured = parseLengthFromText(source);
  if (structured) {
    if (pmMatch) {
      const margin = parsePositiveInt(pmMatch[1]);
      if (margin !== null) {
        if (
          structured.target.kind === 'range' &&
          structured.target.min !== undefined &&
          structured.target.max !== undefined
        ) {
          const rawRangeMatch =
            structured.matchText.match(RANGE_BETWEEN_RE) ??
            structured.matchText.match(RANGE_TO_RE);
          const rawLow = rawRangeMatch ? parsePositiveInt(rawRangeMatch[1]) : null;
          const rawHigh = rawRangeMatch ? parsePositiveInt(rawRangeMatch[2]) : null;
          if (rawLow !== null && rawHigh !== null && rawHigh >= rawLow && margin < rawHigh) {
            return {
              ...structured.target,
              target: Math.round((rawLow + rawHigh) / 2),
              min: Math.max(1, rawLow - margin),
              max: rawHigh + margin,
              source_label: `ledger ${item.id}`,
            };
          }
          if (margin < structured.target.max) {
            const midpoint = Math.round((structured.target.min + structured.target.max) / 2);
            return {
              ...structured.target,
              target: midpoint,
              min: Math.max(1, structured.target.min - margin),
              max: structured.target.max + margin,
              source_label: `ledger ${item.id}`,
            };
          }
        }
        if (structured.target.target !== undefined && margin < structured.target.target) {
          return {
            ...structured.target,
            min: Math.max(1, structured.target.target - margin),
            max: structured.target.target + margin,
            source_label: `ledger ${item.id}`,
          };
        }
      }
    }
    return {
      ...structured.target,
      source_label: `ledger ${item.id}`,
    };
  }

  if (plainMatch && pmMatch) {
    const target = parsePositiveInt(plainMatch[1]);
    const margin = parsePositiveInt(pmMatch[1]);
    if (target !== null && margin !== null && margin < target) {
      return {
        kind: 'approx',
        target,
        min: Math.max(1, target - margin),
        max: target + margin,
        source,
        source_label: `ledger ${item.id}`,
      };
    }
  }

  if (plainMatch) {
    const n = parsePositiveInt(plainMatch[1]);
    if (n !== null && n >= 50) {
      return {
        kind: 'approx',
        target: n,
        min: Math.round(n * 0.8),
        max: Math.round(n * 1.2),
        source,
        source_label: `ledger ${item.id}`,
      };
    }
  }
  return null;
}

/**
 * Parses a word-count target in priority order (first match wins):
 * a) requirements fields (final_output.structure, constraints[], project_overview.intended_outcome)
 * b) active decisions & accepted proposals in ledger (latest first)
 * c) spoken deliverable duration ("N-minute" * wpm, default 140)
 */
export function parseLengthTarget(
  requirements: RequirementsContent | Pick<RequirementRecord, 'content'> | null | undefined,
  ledger?: readonly LedgerSourceItem[] | null
): LengthTarget | null {
  const content = getContent(requirements);

  // (a) Requirements fields
  if (content) {
    const candidates: string[] = [];
    if (typeof content.final_output?.structure === 'string') {
      candidates.push(content.final_output.structure);
    }
    for (const constraint of content.constraints ?? []) {
      if (typeof constraint === 'string') {
        candidates.push(constraint);
      }
    }
    if (typeof content.project_overview?.intended_outcome === 'string') {
      candidates.push(content.project_overview.intended_outcome);
    }
    for (const text of candidates) {
      const parsed = parseLengthFromText(text);
      if (parsed) return parsed.target;
    }
  }

  // (b) Accepted proposals and active decisions, latest first
  const eligible = getEligibleLengthLedgerItems(ledger);
  for (const item of eligible) {
    const parsed = parseLengthFromLedgerItem(item);
    if (parsed) return parsed;
  }

  // (c) Spoken deliverable duration fallback
  if (isSpokenDeliverable(requirements, ledger)) {
    const durationCandidates: string[] = [];
    if (content) {
      if (typeof content.project_overview?.objective === 'string') {
        durationCandidates.push(content.project_overview.objective);
      }
      if (typeof content.project_overview?.intended_outcome === 'string') {
        durationCandidates.push(content.project_overview.intended_outcome);
      }
      if (typeof content.final_output?.deliverable === 'string') {
        durationCandidates.push(content.final_output.deliverable);
      }
      if (typeof content.final_output?.structure === 'string') {
        durationCandidates.push(content.final_output.structure);
      }
      for (const constraint of content.constraints ?? []) {
        if (typeof constraint === 'string') durationCandidates.push(constraint);
      }
    }
    for (const item of eligible) {
      durationCandidates.push(item.text);
    }
    for (const text of durationCandidates) {
      const dm = DURATION_MINUTES_RE.exec(text);
      if (dm) {
        const minutes = Number.parseFloat(dm[1]);
        if (Number.isFinite(minutes) && minutes > 0 && minutes <= 240) {
          const wpm = parseWpmFromLedger(eligible);
          const target = Math.round(minutes * wpm);
          const minLabel = Number.isInteger(minutes) ? String(minutes) : String(minutes);
          return {
            kind: 'approx',
            target,
            min: Math.round(target * 0.8),
            max: Math.round(target * 1.2),
            source: text.trim().replace(/\s+/g, ' '),
            source_label: `${minLabel} minutes at ${wpm} wpm`,
            wpm,
            minutes,
          };
        }
      }
    }
  }

  return null;
}

/**
 * Estimates spoken duration for spoken deliverables (script, voiceover, narration, video,
 * podcast, speech, talk) using ledger WPM if specified, else 140 wpm.
 */
export function estimateSpokenLength(
  bodyWords: number,
  requirements: RequirementsContent | Pick<RequirementRecord, 'content'> | null | undefined,
  ledger?: readonly LedgerSourceItem[] | null
): SpokenLengthEstimate | null {
  if (bodyWords <= 0 || !isSpokenDeliverable(requirements, ledger)) return null;
  const wpm = parseWpmFromLedger(getEligibleLengthLedgerItems(ledger));
  const minutes = Math.round((bodyWords / wpm) * 10) / 10;
  return { words: bodyWords, wpm, minutes };
}

function getStatedRangeBounds(source: string | undefined): [number, number] | null {
  if (!source) return null;
  const m = source.match(RANGE_BETWEEN_RE) ?? source.match(RANGE_TO_RE);
  if (!m) return null;
  const a = parsePositiveInt(m[1]);
  const b = parsePositiveInt(m[2]);
  if (a === null || b === null || b < a) return null;
  return [a, b];
}


function describeTargetPhrase(target: {
  kind?: LengthTarget['kind'];
  target?: number;
  min?: number;
  max?: number;
  source?: string;
}): string {
  if (target.kind === 'approx' && target.target !== undefined) {
    const range =
      target.min !== undefined && target.max !== undefined
        ? ` (${formatInt(target.min)} to ${formatInt(target.max)})`
        : '';
    return `about ${formatInt(target.target)}${range}`;
  }
  if (target.kind === 'range' && target.min !== undefined && target.max !== undefined) {
    const stated = getStatedRangeBounds(target.source);
    if (stated) {
      return `${formatInt(stated[0])} to ${formatInt(stated[1])} (accept ${formatInt(target.min)} to ${formatInt(target.max)})`;
    }
    return `${formatInt(target.min)} to ${formatInt(target.max)}`;
  }
  if (target.kind === 'max' && target.max !== undefined) {
    return `no more than ${formatInt(target.max)}`;
  }
  if (target.kind === 'min' && target.min !== undefined) {
    return `at least ${formatInt(target.min)}`;
  }
  if (target.target !== undefined && target.min !== undefined && target.max !== undefined) {
    return `about ${formatInt(target.target)} (${formatInt(target.min)} to ${formatInt(target.max)})`;
  }
  if (target.min !== undefined && target.max !== undefined) {
    return `${formatInt(target.min)} to ${formatInt(target.max)}`;
  }
  if (target.max !== undefined) {
    return `no more than ${formatInt(target.max)}`;
  }
  if (target.min !== undefined) {
    return `at least ${formatInt(target.min)}`;
  }
  return 'specified target';
}

/**
 * Formats the single writer-prompt instruction line for the deliverable length target.
 */
export function formatLengthTargetPromptLine(target: LengthTarget): string {
  if (target.kind === 'approx' && target.target !== undefined && target.min !== undefined && target.max !== undefined) {
    return `Length: write about ${formatInt(target.target)} words (accept ${formatInt(target.min)} to ${formatInt(target.max)}). Distribute the words across the required sections.`;
  }
  if (target.kind === 'range' && target.min !== undefined && target.max !== undefined) {
    const stated = getStatedRangeBounds(target.source);
    const label = stated ? `${formatInt(stated[0])} to ${formatInt(stated[1])} words` : `${formatInt(target.min)} to ${formatInt(target.max)} words`;
    return `Length: write ${label} (accept ${formatInt(target.min)} to ${formatInt(target.max)}). Distribute the words across the required sections.`;
  }
  if (target.kind === 'max' && target.max !== undefined) {
    return `Length: write no more than ${formatInt(target.max)} words. Distribute the words across the required sections.`;
  }
  if (target.kind === 'min' && target.min !== undefined) {
    return `Length: write at least ${formatInt(target.min)} words. Distribute the words across the required sections.`;
  }
  return '';
}

/**
 * Formats the single writer-prompt instruction line for section word budgets.
 */
export function formatSectionBudgetsPromptLine(budgets: readonly SectionBudget[]): string {
  if (budgets.length === 0) return '';
  const list = budgets.map((b) => `${b.label} ~${formatInt(b.words)} words`).join('; ');
  return `Write each section at about these lengths: ${list}.`;
}

/**
 * Formats the retry instruction line when a draft falls outside the accepted length range.
 */
export function formatLengthRetryInstruction(
  check: LengthCheckResult,
  sections?: readonly SectionLengthResult[]
): string {
  const targetDesc = describeTargetPhrase({
    kind: inferKindFromCheck(check),
    target: check.target,
    min: check.min,
    max: check.max,
    source: check.source,
  });
  const shortSections = (sections ?? []).filter((s) => s.status === 'short');
  const sectionSuffix =
    shortSections.length > 0
      ? ` Short sections: ${shortSections.map((s) => `${s.label} (${formatInt(s.actual)} of ~${formatInt(s.budget)} words)`).join('; ')}.`
      : '';
  return `The previous draft was ${formatInt(check.actual)} words; the target is ${targetDesc}. Rewrite to fit, keeping all required sections.${sectionSuffix}`;
}

function inferKindFromCheck(check: LengthCheckResult): LengthTarget['kind'] | undefined {
  if (check.target !== undefined) return 'approx';
  if (check.min !== undefined && check.max !== undefined) return 'range';
  if (check.max !== undefined) return 'max';
  if (check.min !== undefined) return 'min';
  return undefined;
}

const HORIZONTAL_RULE_RE = /^\s*(?:[-*_]{3,}|={3,})\s*$/;
const UNCONFIRMED_NOTICE_START_RE =
  /^\s*(?:#{1,6}\s+|>\s*|\*{1,2})?Unconfirmed requirements notice\b/i;
const CAVEATS_HEADING_RE =
  /^\s*(?:#{1,6}\s+|>\s*|\*{1,2})?Caveats(?:\s*\([^)]*\))?(?:\s*[:—–-])?(?:\*{1,2})?\s*$/i;
const CAVEATS_INLINE_LABEL_RE =
  /^\s*(?:>\s*)?(?:\*{1,2})?Caveats(?:\s*\([^)]*\))?:\*{0,2}\s/i;

/**
 * Extracts the deliverable BODY text for deterministic word counting and requirement
 * traceability, excluding any exported .txt header banner, leading "Unconfirmed
 * requirements notice" block, and trailing "Caveats" section. Headings are kept.
 */
export function extractDeliverableBody(rawText: string): string {
  if (!rawText) return '';
  let lines = rawText.replace(/\r\n/g, '\n').split('\n');

  // If input is an exported plain-text file (e.g. header with Exported:/Status:/Written with:
  // followed by a dashed divider), strip everything through that first divider.
  const firstDividerIdx = lines.findIndex((line, idx) => idx < 15 && HORIZONTAL_RULE_RE.test(line));
  if (firstDividerIdx > 0) {
    const headerSlice = lines.slice(0, firstDividerIdx).join('\n');
    if (/\b(?:Exported|Status|Written with)\s*:/i.test(headerSlice)) {
      lines = lines.slice(firstDividerIdx + 1);
    }
  }

  // Trim leading blank lines.
  let start = 0;
  while (start < lines.length && !lines[start].trim()) {
    start += 1;
  }

  // Strip leading "Unconfirmed requirements notice" block (paragraph up to blank line or divider).
  if (start < lines.length && UNCONFIRMED_NOTICE_START_RE.test(lines[start])) {
    start += 1;
    while (start < lines.length && lines[start].trim() && !HORIZONTAL_RULE_RE.test(lines[start])) {
      start += 1;
    }
    while (
      start < lines.length &&
      (!lines[start].trim() || HORIZONTAL_RULE_RE.test(lines[start]))
    ) {
      start += 1;
    }
  }

  // Strip trailing "Caveats" section (heading or "Caveats:" label near end of document).
  let end = lines.length;
  for (let i = lines.length - 1; i >= start; i -= 1) {
    const line = lines[i];
    if (CAVEATS_HEADING_RE.test(line) || CAVEATS_INLINE_LABEL_RE.test(line)) {
      // Only treat as trailing section when it sits after at least some body content.
      if (i > start) {
        let cut = i;
        while (
          cut > start &&
          (!lines[cut - 1].trim() || HORIZONTAL_RULE_RE.test(lines[cut - 1]))
        ) {
          cut -= 1;
        }
        end = cut;
        break;
      }
    }
  }

  return lines.slice(start, end).join('\n').trim();
}

/**
 * Counts words in the deliverable BODY only (headings count; decorative markdown rules,
 * leading unconfirmed-requirements notice, and trailing Caveats section do not).
 */
export function countDeliverableWords(text: string): number {
  const body = extractDeliverableBody(text);
  if (!body) return 0;

  const cleanedLines = body
    .split('\n')
    .filter((line) => !HORIZONTAL_RULE_RE.test(line));

  const tokens = cleanedLines.join(' ').split(/\s+/);
  let count = 0;
  for (const token of tokens) {
    if (/[a-zA-Z0-9]/.test(token)) {
      count += 1;
    }
  }
  return count;
}

const SECTION_HEADING_NUMBERED_RE = /^SECTION\s+\d+\s*:/i;
const SECTION_HEADING_MD_RE = /^#{1,6}\s+\S/;

function isAllCapsHeadingLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 4 || HORIZONTAL_RULE_RE.test(trimmed)) return false;
  const letters = trimmed.match(/[A-Za-z]/g) ?? [];
  if (letters.length < 4) return false;
  if (/[a-z]/.test(trimmed)) return false;
  return /^[A-Z0-9][A-Z0-9\s&'’".,:;!?/()—–-]+$/.test(trimmed);
}

function isSectionHeadingLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || HORIZONTAL_RULE_RE.test(trimmed)) return false;
  return (
    SECTION_HEADING_NUMBERED_RE.test(trimmed) ||
    SECTION_HEADING_MD_RE.test(trimmed) ||
    isAllCapsHeadingLine(trimmed)
  );
}

/**
 * Splits deliverable BODY text into sections on "SECTION n:", markdown headings, or all-caps title lines.
 */
export function splitDeliverableSections(
  bodyText: string
): Array<{ heading: string; text: string; words: number }> {
  if (!bodyText.trim()) return [];
  const lines = bodyText.replace(/\r\n/g, '\n').split('\n');
  const sections: Array<{ heading: string; lines: string[] }> = [];
  let current: { heading: string; lines: string[] } | null = null;

  for (const line of lines) {
    if (isSectionHeadingLine(line)) {
      if (current) sections.push(current);
      current = { heading: line.trim().replace(/^#{1,6}\s+/, ''), lines: [line] };
    } else if (current) {
      current.lines.push(line);
    } else if (line.trim() && !HORIZONTAL_RULE_RE.test(line)) {
      current = { heading: '', lines: [line] };
    }
  }
  if (current) sections.push(current);

  return sections.map((sec) => {
    const cleaned = sec.lines.filter((l) => !HORIZONTAL_RULE_RE.test(l)).join(' ');
    return {
      heading: sec.heading,
      text: sec.lines.join('\n').trim(),
      words: countPlainWords(cleaned),
    };
  });
}

/**
 * Matches section word budgets to parsed deliverable sections using >= 0.5 content-word
 * overlap with each section heading. Marks a section 'short' when under 70% of budget.
 */
export function checkSectionBudgets(
  budgets: readonly SectionBudget[],
  bodyText: string
): SectionLengthResult[] {
  if (budgets.length === 0) return [];
  const sections = splitDeliverableSections(bodyText);
  const headingTokenSets = sections.map((sec) => tokenizeContentWords(sec.heading));
  const candidates: Array<{
    budgetIndex: number;
    sectionIndex: number;
    recall: number;
    precision: number;
  }> = [];

  for (let bIdx = 0; bIdx < budgets.length; bIdx += 1) {
    const labelTokens = Array.from(tokenizeContentWords(budgets[bIdx].label));
    if (labelTokens.length === 0) continue;
    for (let sIdx = 0; sIdx < sections.length; sIdx += 1) {
      const sec = sections[sIdx];
      if (!sec.heading) continue;
      const headingTokens = headingTokenSets[sIdx];
      if (headingTokens.size === 0) continue;
      let hits = 0;
      for (const tok of labelTokens) {
        if (headingTokens.has(tok)) hits += 1;
      }
      const recall = hits / labelTokens.length;
      if (recall >= 0.5) {
        const precision = hits / headingTokens.size;
        candidates.push({ budgetIndex: bIdx, sectionIndex: sIdx, recall, precision });
      }
    }
  }

  // Assign highest-recall, highest-precision matches first so exact headings win
  // and no deliverable section is double-counted across two budgets.
  candidates.sort((a, b) => {
    if (b.recall !== a.recall) return b.recall - a.recall;
    if (b.precision !== a.precision) return b.precision - a.precision;
    if (a.budgetIndex !== b.budgetIndex) return a.budgetIndex - b.budgetIndex;
    return a.sectionIndex - b.sectionIndex;
  });

  const assignedByBudget = new Map<number, number>();
  const usedSections = new Set<number>();
  for (const cand of candidates) {
    if (assignedByBudget.has(cand.budgetIndex) || usedSections.has(cand.sectionIndex)) continue;
    assignedByBudget.set(cand.budgetIndex, cand.sectionIndex);
    usedSections.add(cand.sectionIndex);
  }

  return budgets.map((b, bIdx) => {
    const matchedIdx = assignedByBudget.get(bIdx);
    const bestWords = matchedIdx !== undefined ? sections[matchedIdx].words : 0;
    const status: SectionLengthResult['status'] = bestWords < b.words * 0.7 ? 'short' : 'ok';
    return {
      label: b.label,
      budget: b.words,
      actual: bestWords,
      status,
      ...(b.derived ? { derived: b.derived } : {}),
    };
  });
}

export interface MatchedShortSection {
  label: string;
  heading: string;
  sectionIndex: number;
  budget: number;
  actual: number;
  text: string;
}

function matchBudgetToSection(
  budget: SectionBudget,
  sections: ReadonlyArray<{ heading: string; text: string; words: number }>
): { sectionIndex: number; heading: string; actual: number; text: string } | null {
  const labelTokens = Array.from(tokenizeContentWords(budget.label));
  if (labelTokens.length === 0) return null;
  let bestScore = 0;
  let bestIdx = -1;
  for (let i = 0; i < sections.length; i += 1) {
    const sec = sections[i];
    if (!sec.heading) continue;
    const headingTokens = tokenizeContentWords(sec.heading);
    let hits = 0;
    for (const tok of labelTokens) {
      if (headingTokens.has(tok)) hits += 1;
    }
    const overlap = hits / labelTokens.length;
    if (overlap >= 0.5 && overlap > bestScore) {
      bestScore = overlap;
      bestIdx = i;
    }
  }
  if (bestIdx < 0) return null;
  const matched = sections[bestIdx];
  return {
    sectionIndex: bestIdx,
    heading: matched.heading,
    actual: matched.words,
    text: matched.text,
  };
}

export interface MatchedBudgetSummary {
  total: number;
  matchedCount: number;
  matched: MatchedShortSection[];
  short: MatchedShortSection[];
  sections: Array<{ heading: string; text: string; words: number }>;
}

/**
 * Matches all section budgets to detected deliverable sections and returns
 * matched count alongside the subset under 70% of budget (sorted by largest deficit).
 */
export function matchSectionBudgets(
  budgets: readonly SectionBudget[],
  bodyText: string
): MatchedBudgetSummary {
  const sections = bodyText.trim() ? splitDeliverableSections(bodyText) : [];
  if (budgets.length === 0 || sections.length === 0) {
    return { total: budgets.length, matchedCount: 0, matched: [], short: [], sections };
  }
  const matched: MatchedShortSection[] = [];
  const short: MatchedShortSection[] = [];
  const seenIndices = new Set<number>();
  for (const b of budgets) {
    const match = matchBudgetToSection(b, sections);
    if (!match || seenIndices.has(match.sectionIndex)) continue;
    seenIndices.add(match.sectionIndex);
    const entry: MatchedShortSection = {
      label: b.label,
      heading: match.heading,
      sectionIndex: match.sectionIndex,
      budget: b.words,
      actual: match.actual,
      text: match.text,
    };
    matched.push(entry);
    if (match.actual < b.words * 0.7) {
      short.push(entry);
    }
  }
  short.sort((a, b) => (b.budget - b.actual) - (a.budget - a.actual));
  return {
    total: budgets.length,
    matchedCount: matched.length,
    matched,
    short,
    sections,
  };
}

/**
 * Returns matched deliverable sections whose word count is below 70% of their budget,
 * sorted by largest word deficit first.
 */
export function findShortDeliverableSections(
  budgets: readonly SectionBudget[],
  bodyText: string
): MatchedShortSection[] {
  return matchSectionBudgets(budgets, bodyText).short;
}

/**
 * Replaces ONLY the body span of the section matching `heading`, preserving the
 * heading line, any immediate underline rule, trailing blanks/dividers, and every
 * byte outside the section body span verbatim.
 */
export function replaceSectionBodySpan(
  fullText: string,
  heading: string,
  newBody: string
): string {
  const targetKey = stripHeadingDecoration(heading);
  const cleanedBody = newBody.trim();
  if (!targetKey || !cleanedBody || !fullText) return fullText;

  // Walk lines preserving exact byte offsets and original line endings (\r\n vs \n).
  const lines: Array<{ text: string; start: number; end: number; eol: string }> = [];
  let pos = 0;
  while (pos <= fullText.length) {
    const lfIdx = fullText.indexOf('\n', pos);
    if (lfIdx === -1) {
      lines.push({ text: fullText.slice(pos), start: pos, end: fullText.length, eol: '' });
      break;
    }
    const isCrLf = lfIdx > pos && fullText[lfIdx - 1] === '\r';
    const textEnd = isCrLf ? lfIdx - 1 : lfIdx;
    lines.push({
      text: fullText.slice(pos, textEnd),
      start: pos,
      end: lfIdx + 1,
      eol: isCrLf ? '\r\n' : '\n',
    });
    pos = lfIdx + 1;
    if (pos === fullText.length) break;
  }

  let headingIdx = -1;
  let nextBoundaryIdx = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i].text;
    const isCaveats =
      CAVEATS_HEADING_RE.test(lineText) || CAVEATS_INLINE_LABEL_RE.test(lineText);
    if (headingIdx === -1) {
      if (!isCaveats && isSectionHeadingLine(lineText) && stripHeadingDecoration(lineText) === targetKey) {
        headingIdx = i;
      }
    } else if (isCaveats || isSectionHeadingLine(lineText)) {
      nextBoundaryIdx = i;
      break;
    }
  }
  if (headingIdx === -1) return fullText;

  // Body starts after heading line + any immediate underline rule + leading blank lines.
  let bodyStartIdx = headingIdx + 1;
  if (bodyStartIdx < nextBoundaryIdx && HORIZONTAL_RULE_RE.test(lines[bodyStartIdx].text)) {
    bodyStartIdx += 1;
  }
  while (bodyStartIdx < nextBoundaryIdx && !lines[bodyStartIdx].text.trim()) {
    bodyStartIdx += 1;
  }

  // Body ends before trailing blank lines / dividers prior to the next section or Caveats.
  let bodyEndIdx = nextBoundaryIdx;
  while (
    bodyEndIdx > bodyStartIdx &&
    (!lines[bodyEndIdx - 1].text.trim() || HORIZONTAL_RULE_RE.test(lines[bodyEndIdx - 1].text))
  ) {
    bodyEndIdx -= 1;
  }

  const eol = lines[headingIdx].eol || '\n';
  const normalizedBody = cleanedBody.replace(/\r\n/g, '\n').replace(/\n/g, eol);

  if (bodyStartIdx === bodyEndIdx) {
    const insertAt = bodyStartIdx < lines.length ? lines[bodyStartIdx].start : fullText.length;
    const prefix = fullText.slice(0, insertAt);
    const suffix = fullText.slice(insertAt);
    const sep = prefix.endsWith(eol) ? '' : eol;
    return `${prefix}${sep}${normalizedBody}${suffix ? `${eol}${suffix}` : ''}`;
  }

  const bodyStartOffset = lines[bodyStartIdx].start;
  const lastBodyLine = lines[bodyEndIdx - 1];
  const bodyEndOffset = lastBodyLine.end - lastBodyLine.eol.length;

  return `${fullText.slice(0, bodyStartOffset)}${normalizedBody}${fullText.slice(bodyEndOffset)}`;
}

/**
 * When a short deliverable has no matching section headings/budgets but consists of
 * >= 3 substantial prose paragraphs (>= 50 words each), returns proportional expansion
 * targets (heading: '', label: 'Paragraph N') sorted by largest deficit.
 */
export function findShortDeliverableParagraphs(
  bodyText: string,
  targetTotalWords: number
): MatchedShortSection[] {
  if (!bodyText.trim() || targetTotalWords < 100) return [];
  const rawParagraphs = bodyText.replace(/\r\n/g, '\n').split(/\n[ \t]*\n+/);
  const eligible: Array<{ index: number; text: string; words: number }> = [];
  for (let i = 0; i < rawParagraphs.length; i += 1) {
    const text = rawParagraphs[i].trim();
    if (!text) continue;
    if (
      HORIZONTAL_RULE_RE.test(text) ||
      CAVEATS_HEADING_RE.test(text) ||
      CAVEATS_INLINE_LABEL_RE.test(text) ||
      text.startsWith('```') ||
      text.startsWith('|') ||
      isSectionHeadingLine(text.split('\n')[0] ?? '')
    ) {
      continue;
    }
    const words = countPlainWords(text);
    if (words >= 50) {
      eligible.push({ index: eligible.length + 1, text, words });
    }
  }
  if (eligible.length < 3) return [];
  const currentTotal = eligible.reduce((sum, p) => sum + p.words, 0);
  if (currentTotal >= targetTotalWords * 0.95) return [];

  return eligible
    .map((p) => ({
      label: `Paragraph ${p.index}`,
      heading: '',
      sectionIndex: p.index - 1,
      budget: Math.max(p.words + 20, Math.round((p.words / currentTotal) * targetTotalWords)),
      actual: p.words,
      text: p.text,
    }))
    .filter((p) => p.budget > p.actual)
    .sort((a, b) => (b.budget - b.actual) - (a.budget - a.actual));
}

/**
 * Replaces an exact prose paragraph span inside fullText while preserving surrounding
 * blank lines, line endings, and everything outside that paragraph byte-for-byte.
 */
export function replaceParagraphSpan(
  fullText: string,
  originalParagraph: string,
  newParagraph: string
): string {
  const cleanedNew = newParagraph.trim();
  const target = originalParagraph.trim();
  if (!cleanedNew || !target) return fullText;
  const usesCrLf = fullText.includes('\r\n');
  const normFull = fullText.replace(/\r\n/g, '\n');
  const normTarget = target.replace(/\r\n/g, '\n');
  const start = normFull.indexOf(normTarget);
  if (start === -1) return fullText;
  const replaced =
    normFull.slice(0, start) +
    cleanedNew.replace(/\r\n/g, '\n') +
    normFull.slice(start + normTarget.length);
  return usesCrLf ? replaced.replace(/\n/g, '\r\n') : replaced;
}

/**
 * When a short deliverable has no explicit ledger section budgets but has >= 2 headed
 * body sections, selects the shortest substantive sections proportionally to close the deficit.
 */
export function inferShortSectionsForDeficit(
  bodyText: string,
  targetTotalWords: number
): MatchedShortSection[] {
  const headed = splitDeliverableSections(bodyText).filter(
    (s) => s.heading.trim().length > 0 && s.words >= 15
  );
  if (headed.length < 2) return [];
  const currentTotal = headed.reduce((sum, s) => sum + s.words, 0);
  const deficit = targetTotalWords - currentTotal;
  if (deficit <= 0) return [];
  const avg = currentTotal / headed.length;
  const candidates = headed
    .map((sec, idx) => ({ sec, idx }))
    .filter(({ sec }) => sec.words <= avg * 1.15)
    .sort((a, b) => a.sec.words - b.sec.words)
    .slice(0, Math.min(2, headed.length));
  if (candidates.length === 0) return [];
  const share = Math.ceil(deficit / candidates.length);
  return candidates.map(({ sec, idx }) => ({
    label: sec.heading,
    heading: sec.heading,
    sectionIndex: idx,
    budget: sec.words + share,
    actual: sec.words,
    text: sec.text,
  }));
}

function stripHeadingDecoration(line: string): string {
  return line.trim().replace(/^#{1,6}\s+/, '').trim().toLowerCase();
}

/**
 * Replaces only the specified headed sections inside a deliverable while preserving
 * all other sections, preamble, dividers, and trailing Caveats verbatim.
 */
export function replaceDeliverableSections(
  fullText: string,
  replacements: ReadonlyArray<{ heading: string; newText: string }>
): string {
  if (replacements.length === 0 || !fullText.trim()) return fullText;
  const byKey = new Map<string, string>();
  for (const r of replacements) {
    const key = stripHeadingDecoration(r.heading);
    const cleaned = r.newText.trim();
    if (key && cleaned) byKey.set(key, cleaned);
  }
  if (byKey.size === 0) return fullText;

  const lines = fullText.replace(/\r\n/g, '\n').split('\n');
  const headingStarts: Array<{ lineIdx: number; key: string; isCaveats: boolean }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (CAVEATS_HEADING_RE.test(line) || CAVEATS_INLINE_LABEL_RE.test(line)) {
      headingStarts.push({ lineIdx: i, key: '__caveats__', isCaveats: true });
    } else if (isSectionHeadingLine(line)) {
      headingStarts.push({ lineIdx: i, key: stripHeadingDecoration(line), isCaveats: false });
    }
  }

  const outLines: string[] = [];
  let cursor = 0;
  for (let h = 0; h < headingStarts.length; h += 1) {
    const entry = headingStarts[h];
    if (entry.isCaveats) break;
    const replacement = byKey.get(entry.key);
    if (!replacement) continue;

    // Emit untouched content prior to this section heading.
    outLines.push(...lines.slice(cursor, entry.lineIdx));

    // Find end of this section: next heading start (backing up over trailing blanks/dividers).
    let sectionEnd = h + 1 < headingStarts.length ? headingStarts[h + 1].lineIdx : lines.length;
    let contentEnd = sectionEnd;
    while (
      contentEnd > entry.lineIdx + 1 &&
      (!lines[contentEnd - 1].trim() || HORIZONTAL_RULE_RE.test(lines[contentEnd - 1]))
    ) {
      contentEnd -= 1;
    }

    // Preserve any existing underline rule immediately below the heading if replacement omitted it.
    const originalHasRule =
      entry.lineIdx + 1 < lines.length && HORIZONTAL_RULE_RE.test(lines[entry.lineIdx + 1]);
    const replacementLines = replacement.split('\n');
    const replacementStartsWithHeading =
      replacementLines.length > 0 &&
      stripHeadingDecoration(replacementLines[0]) === entry.key;

    if (replacementStartsWithHeading) {
      outLines.push(...replacementLines);
    } else {
      outLines.push(lines[entry.lineIdx]);
      if (originalHasRule) outLines.push(lines[entry.lineIdx + 1]);
      outLines.push('');
      outLines.push(...replacementLines);
    }

    // Re-attach preserved trailing blanks/dividers before the next heading.
    outLines.push(...lines.slice(contentEnd, sectionEnd));
    cursor = sectionEnd;
  }

  outLines.push(...lines.slice(cursor));
  return outLines.join('\n').trim();
}

/**
 * Evaluates deliverable BODY word count against the parsed length target.
 */
export function checkLength(
  requirements: RequirementsContent | Pick<RequirementRecord, 'content'> | null | undefined,
  text: string,
  ledger?: readonly LedgerSourceItem[] | null
): LengthCheckResult {
  const actual = countDeliverableWords(text);
  const target = parseLengthTarget(requirements, ledger);
  if (!target) {
    return { status: 'unparsed', actual };
  }

  let status: LengthCheckResult['status'] = 'ok';
  if (target.min !== undefined && actual < target.min) {
    status = 'short';
  } else if (target.max !== undefined && actual > target.max) {
    status = 'long';
  }

  return {
    status,
    actual,
    ...(target.target !== undefined ? { target: target.target } : {}),
    ...(target.min !== undefined ? { min: target.min } : {}),
    ...(target.max !== undefined ? { max: target.max } : {}),
    source: target.source,
    ...(target.source_label ? { source_label: target.source_label } : {}),
    ...(target.wpm !== undefined ? { wpm: target.wpm } : {}),
    ...(target.minutes !== undefined ? { minutes: target.minutes } : {}),
  };
}

function stripSimplePlural(token: string): string {
  if (token.length > 4 && token.endsWith('ies')) {
    return `${token.slice(0, -3)}y`;
  }
  if (
    token.length > 4 &&
    (token.endsWith('sses') ||
      token.endsWith('shes') ||
      token.endsWith('ches') ||
      token.endsWith('xes') ||
      token.endsWith('zes'))
  ) {
    return token.slice(0, -2);
  }
  if (
    token.length > 3 &&
    token.endsWith('s') &&
    !token.endsWith('ss') &&
    !token.endsWith('us') &&
    !token.endsWith('is')
  ) {
    return token.slice(0, -1);
  }
  return token;
}

export function tokenizeContentWords(text: string): Set<string> {
  const result = new Set<string>();
  const rawTokens = text.toLowerCase().split(/[^a-z0-9]+/);
  for (const raw of rawTokens) {
    if (raw.length <= 2) continue;
    if (/^\d+$/.test(raw)) continue;
    if (STOPWORDS.has(raw)) continue;
    const stemmed = stripSimplePlural(raw);
    if (stemmed.length <= 2) continue;
    if (STOPWORDS.has(stemmed)) continue;
    result.add(stemmed);
  }
  return result;
}

/**
 * Computes discriminating content tokens per requirement part:
 * removes stopwords, applies simple plural stripping, and drops any token
 * appearing in at least half (>= 50%) of all requirement parts (when >= 2 parts exist).
 */
export function computeDiscriminatingTokensByPart(parts: readonly string[]): Set<string>[] {
  const partTokens = parts.map((p) => tokenizeContentWords(p));
  const docFreq = new Map<string, number>();
  for (const tokens of partTokens) {
    for (const token of tokens) {
      docFreq.set(token, (docFreq.get(token) ?? 0) + 1);
    }
  }
  const useFreqFilter = parts.length >= 2;
  const halfThreshold = parts.length / 2;
  return partTokens.map((tokens) => {
    const disc = new Set<string>();
    for (const tok of tokens) {
      if (!useFreqFilter || (docFreq.get(tok) ?? 0) < halfThreshold) {
        disc.add(tok);
      }
    }
    return disc;
  });
}

function shortenLabel(text: string, maxChars = 60): string {
  const single = text.trim().replace(/\s+/g, ' ');
  if (single.length <= maxChars) return single;
  return `${single.slice(0, maxChars - 1).trimEnd()}…`;
}

function isPureLengthPart(
  part: string,
  parsedTarget: LengthTarget | null
): boolean {
  const parsed = parseLengthFromText(part);
  if (!parsed) return false;
  if (parsedTarget && part === parsedTarget.source) return true;
  const remainder = part.replace(parsed.matchText, ' ');
  const remainingTokens = Array.from(tokenizeContentWords(remainder)).filter(
    (t) => !LENGTH_FILLER_TOKENS.has(t)
  );
  return remainingTokens.length === 0;
}

/**
 * Deterministic, word-level requirement traceability check against deliverable BODY text.
 * Uses listRequirementParts(), strips stopwords and simple plurals, ignores tokens
 * appearing in >= 50% of requirement parts, and marks parts as:
 * - 'length' when carrying the length target (reported by checkLength instead)
 * - 'style' when <= 12 words describing tone, style, format, voice, narration, neutral or objective without a substantive topic clause
 * - 'trivial' when no discriminating tokens remain
 * - 'found' when >= 40% (min 1) of discriminating tokens occur in the body
 * - 'not_found' otherwise
 */
export function traceRequirementParts(
  requirements: RequirementsContent | Pick<RequirementRecord, 'content'> | null | undefined,
  text: string
): RequirementTraceItem[] {
  const content = getContent(requirements);
  if (!content) return [];

  const parts = listRequirementParts(content);
  if (parts.length === 0) return [];

  const parsedTarget = parseLengthTarget(content);
  const discriminatingByPart = computeDiscriminatingTokensByPart(parts);
  const bodyTokens = tokenizeContentWords(extractDeliverableBody(text));

  return parts.map((part, idx) => {
    const partId = `R${idx + 1}`;
    const label = shortenLabel(part, 60);

    if (isPureLengthPart(part, parsedTarget)) {
      return {
        part_id: partId,
        label,
        status: 'length' as const,
        matched_tokens: [],
      };
    }

    if (isStyleOrFormatPart(part)) {
      return {
        part_id: partId,
        label,
        status: 'style' as const,
        matched_tokens: [],
      };
    }

    const discriminating = Array.from(discriminatingByPart[idx]);

    if (discriminating.length === 0) {
      return {
        part_id: partId,
        label,
        status: 'trivial' as const,
        matched_tokens: [],
      };
    }

    const matched = discriminating.filter((tok) => bodyTokens.has(tok));
    const required = Math.max(1, Math.ceil(discriminating.length * 0.4));
    return {
      part_id: partId,
      label,
      status: matched.length >= required ? ('found' as const) : ('not_found' as const),
      matched_tokens: matched,
    };
  });
}

const HEDGING_PHRASE_RE =
  /\b(?:uncertainty\s+margins?|open-source|public\s+domain|approximately|approximate|inherent|unverified|estimates|think-tank\s+speculation)\b/gi;

function countPlainWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  let count = 0;
  for (const token of cleaned.split(/\s+/)) {
    if (/[a-zA-Z0-9]/.test(token)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Counts hedging phrases per 1,000 words in the deliverable body (deterministic, informational).
 * Status is 'ok' under 10 per 1,000 words, 'high' at 10 or more.
 */
export function checkHedging(bodyText: string): HedgingCheckResult {
  const text = bodyText ?? '';
  const wordCount = countPlainWords(text);
  let count = 0;
  for (const _match of text.matchAll(HEDGING_PHRASE_RE)) {
    count += 1;
  }
  const rawPer1000 = wordCount > 0 ? (count / wordCount) * 1000 : 0;
  const per_1000_words = Math.round(rawPer1000);
  const status: HedgingCheckStatus = rawPer1000 >= 10 ? 'high' : 'ok';
  return { count, per_1000_words, status };
}

/**
 * Formats the hedging check line shown in the UI and plain-text claims audit export.
 */
export function formatHedgingCheckLine(hedging: HedgingCheckResult): string {
  return `${formatInt(hedging.per_1000_words)} per 1,000 words: ${hedging.status}`;
}

export interface AttributionSourceHint {
  id?: string | null;
  title?: string | null;
  url?: string | null;
  domain?: string | null;
  provider?: string | null;
  action?: string | null;
}

const DATA_REQUIREMENT_PART_RE =
  /\b(?:data|figures|statistics|numbers|rates|trends|annual|year-by-year|quantify|quantitative|compile\s+data|measure)\b/i;

const FALLBACK_SEARCH_PROVIDERS = new Set(['wikipedia', 'duckduckgo']);

export function isFallbackSearchProvider(provider: string | null | undefined): boolean {
  if (!provider) return false;
  return FALLBACK_SEARCH_PROVIDERS.has(provider.trim().toLowerCase());
}

/**
 * Returns true when a requirement part asks for quantitative/data-heavy evidence.
 */
export function isDataRequirementPart(text: string): boolean {
  if (!text || !text.trim()) return false;
  return DATA_REQUIREMENT_PART_RE.test(text);
}

function shortenDataPartLabel(label: string, maxLen = 60): string {
  const compact = label.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 3).trimEnd()}...`;
}

export function formatSearchBackendLine(
  backend: NonNullable<FinalOutputAutoChecks['search_backend']>
): string {
  return backend.limited ? `${backend.provider} (limited)` : backend.provider;
}

export function formatDataRequirementWarningLine(
  warning: NonNullable<FinalOutputAutoChecks['data_requirement_warnings']>[number]
): string {
  const suffix = warning.no_pages_fetched ? ' (no pages were fetched)' : '';
  return `Data requirement may be unmet: ${warning.label}: only ${warning.figure_count} figure(s) in the text${suffix}`;
}

const TITLE_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'about', 'into', 'over',
  'under', 'are', 'was', 'were', 'has', 'have', 'had', 'not', 'but', 'all', 'can',
  'will', 'its', 'our', 'your', 'their', 'new', 'how', 'why', 'what', 'when',
]);

const SOURCE_MARKER_RE = /\[\s*S-\d+\s*\]/i;

const GENERIC_SINGLE_TITLE_TOKENS = new Set([
  'report', 'study', 'guide', 'pricing', 'overview', 'home', 'index', 'docs',
  'documentation', 'news', 'blog', 'paper', 'article', 'page', 'wiki',
  'wikipedia', 'summary', 'faq', 'about', 'help', 'support',
]);

function escapeRegexForDomain(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tokenizeTitleForOverlap(title: string): string[] {
  return title
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 3 && !TITLE_STOPWORDS.has(tok));
}

export function isAttributionExemptBySources(
  sentence: string,
  sources: readonly AttributionSourceHint[]
): boolean {
  if (!sources || sources.length === 0) return false;
  if (SOURCE_MARKER_RE.test(sentence)) return true;

  const lowerSentence = sentence.toLowerCase();
  const sentenceTokens = new Set(tokenizeTitleForOverlap(sentence));

  for (const src of sources) {
    const rawUrl = (src.url ?? '').trim().toLowerCase().replace(/\/+$/, '');
    if (rawUrl && lowerSentence.includes(rawUrl)) return true;

    const rawDomain = (src.domain ?? (src.url ? extractDomainFromUrl(src.url) : ''))
      .trim()
      .toLowerCase()
      .replace(/^www\./, '');
    if (rawDomain && rawDomain.includes('.')) {
      const domainRe = new RegExp(`(?<![a-z0-9.-])${escapeRegexForDomain(rawDomain)}(?![a-z0-9.-])`, 'i');
      if (domainRe.test(sentence)) return true;
    }

    const title = (src.title ?? '').trim();
    if (title) {
      const titleTokens = Array.from(new Set(tokenizeTitleForOverlap(title)));
      if (
        titleTokens.length === 1 &&
        GENERIC_SINGLE_TITLE_TOKENS.has(titleTokens[0])
      ) {
        continue;
      }
      if (titleTokens.length > 0) {
        let matched = 0;
        for (const tok of titleTokens) {
          if (sentenceTokens.has(tok)) matched += 1;
        }
        if (matched / titleTokens.length >= 0.5) return true;
      }
    }
  }
  return false;
}

export interface ComputeAutoChecksOptions {
  ledger?: readonly LedgerSourceItem[] | null;
  rounds?: RoundRecord[] | null;
  requiredLenses?: readonly FocusedPassLens[] | null;
  expandedSections?: readonly ExpandedSectionRecord[] | null;
  researchSources?: readonly AttributionSourceHint[] | null;
  verifiedClaims?: readonly VerifiedClaimAuditItem[] | null;
  researchEnabled?: boolean;
}

/**
 * Computes deterministic automatic checks for a FinalOutputRecord without any model call.
 */
export function computeFinalOutputAutoChecks(
  record: Pick<FinalOutputRecord, 'architecture' | 'source'>,
  approvedReq: RequirementsContent | Pick<RequirementRecord, 'content'> | null | undefined,
  now: number = Date.now(),
  options: ComputeAutoChecksOptions = {}
): FinalOutputAutoChecks {
  const deliverableText = record.architecture ?? '';
  const bodyText = extractDeliverableBody(deliverableText);
  const length = checkLength(approvedReq, deliverableText, options.ledger);
  const removed = record.source.sanitized_ids?.architecture?.length ?? 0;
  const remaining = record.source.remaining_ids?.architecture?.length ?? 0;
  const parts = traceRequirementParts(approvedReq, deliverableText);
  const hedging = checkHedging(bodyText);
  const explicitOrTimeBudgets = parseSectionBudgets(options.ledger);
  const sectionBudgets =
    explicitOrTimeBudgets.length > 0
      ? explicitOrTimeBudgets
      : deriveEqualSplitSectionBudgets(bodyText, getLengthTargetMidpoint(length));
  const sections =
    sectionBudgets.length > 0 ? checkSectionBudgets(sectionBudgets, bodyText) : undefined;
  const spoken = estimateSpokenLength(length.actual, approvedReq, options.ledger) ?? undefined;

  const attributionSources: AttributionSourceHint[] = [
    ...(options.researchSources ?? record.source.research_sources ?? []),
    ...(options.verifiedClaims ?? []).map((v) => ({
      title: v.source_title,
      url: v.source_url,
      domain: extractDomainFromUrl(v.source_url),
    })),
  ];
  const sourcesPresent = attributionSources.length > 0;
  const attributionCandidates = scanClaimCandidates(bodyText, { max: 200 }).filter(
    (c) => c.kind === 'attribution'
  );
  const unmatchedAttributions = sourcesPresent
    ? attributionCandidates.filter(
        (c) => !isAttributionExemptBySources(c.sentence, attributionSources)
      )
    : attributionCandidates;
  const source_attributions_total = attributionCandidates.length;
  const source_attributions_exempt = source_attributions_total - unmatchedAttributions.length;
  const source_attributions = unmatchedAttributions.length;
  const source_attribution_examples =
    unmatchedAttributions.length > 0
      ? unmatchedAttributions.slice(0, 5).map((c) => {
          const compact = c.sentence.replace(/\s+/g, ' ').trim();
          return compact.length > 160 ? `${compact.slice(0, 157)}...` : compact;
        })
      : undefined;

  const skipCoverage = approvedReq ? shouldSkipCoveragePass(approvedReq) : false;
  const effectiveRequiredLenses =
    options.requiredLenses && options.requiredLenses.length > 0
      ? skipCoverage
        ? options.requiredLenses.filter((lens) => lens !== 'coverage')
        : options.requiredLenses
      : [];
  const waived_lenses =
    options.rounds && effectiveRequiredLenses.length > 0
      ? getMissingRequiredLenses(options.rounds, effectiveRequiredLenses)
      : undefined;
  const expanded_sections =
    options.expandedSections && options.expandedSections.length > 0
      ? [...options.expandedSections]
      : record.source.expanded_sections?.architecture &&
          record.source.expanded_sections.architecture.length > 0
        ? [...record.source.expanded_sections.architecture]
        : undefined;

  const rawRunSources = (options.researchSources ?? record.source.research_sources ?? []) as readonly AttributionSourceHint[];
  const providerList = Array.from(
    new Set(
      rawRunSources
        .map((s) => (typeof s.provider === 'string' ? s.provider.trim().toLowerCase() : ''))
        .filter((p) => p.length > 0 && p !== 'none' && p !== 'error' && p !== 'fetch')
    )
  );
  const search_backend =
    providerList.length > 0 && providerList.every((p) => isFallbackSearchProvider(p))
      ? { provider: providerList[0], limited: true }
      : undefined;

  const rawReqParts = approvedReq ? listRequirementParts(approvedReq) : [];
  const dataReqParts = rawReqParts
    .map((text, idx) => ({ id: `R${idx + 1}`, text }))
    .filter((p) => isDataRequirementPart(p.text));
  let data_requirement_warnings: FinalOutputAutoChecks['data_requirement_warnings'];
  if (dataReqParts.length > 0) {
    const figureCandidates = scanClaimCandidates(bodyText, { max: 200 }).filter(
      (c) => c.kind === 'figure' || c.kind === 'year' || c.kind === 'percentage'
    );
    const figureCount = figureCandidates.length;
    if (figureCount < 3) {
      const researchWasOn = Boolean(options.researchEnabled);
      const anyPageFetched = rawRunSources.some((s) => s.action === 'fetch_page');
      const noPagesFetched = researchWasOn && !anyPageFetched;
      data_requirement_warnings = dataReqParts.map((p) => ({
        part_id: p.id,
        label: shortenDataPartLabel(p.text),
        figure_count: figureCount,
        ...(noPagesFetched ? { no_pages_fetched: true } : {}),
      }));
    }
  }

  return {
    generated_at: now,
    length,
    ids: { removed, remaining },
    parts,
    hedging,
    source_attributions,
    ...(sourcesPresent
      ? {
          source_attributions_total,
          source_attributions_exempt,
          source_attributions_sources_present: true,
        }
      : {}),
    ...(source_attribution_examples ? { source_attribution_examples } : {}),
    ...(search_backend ? { search_backend } : {}),
    ...(data_requirement_warnings && data_requirement_warnings.length > 0
      ? { data_requirement_warnings }
      : {}),
    ...(waived_lenses && waived_lenses.length > 0 ? { waived_lenses } : {}),
    ...(sections && sections.length > 0 ? { sections } : {}),
    ...(spoken ? { spoken } : {}),
    ...(expanded_sections ? { expanded_sections } : {}),
  };
}

export function formatSourceAttributionsLine(
  autoChecks: Pick<
    FinalOutputAutoChecks,
    'source_attributions' | 'source_attributions_total' | 'source_attributions_sources_present'
  >
): string {
  const count = autoChecks.source_attributions ?? 0;
  if (!autoChecks.source_attributions_sources_present) {
    return `${count} statement(s) credit named sources; verify you supplied them`;
  }
  const total = autoChecks.source_attributions_total ?? count;
  if (count === 0 && total > 0) {
    return `all ${total} credit sources retrieved in this run`;
  }
  return `${count} statement(s) credit sources not found in this run's retrieved sources; verify them`;
}

/**
 * Formats the length check line shown in the UI and plain-text claims audit export.
 */
export function formatLengthCheckLine(length: LengthCheckResult): string {
  if (length.status === 'unparsed') {
    return 'Length target not found in requirements';
  }
  const targetDesc = describeTargetPhrase({
    kind: inferKindFromCheck(length),
    target: length.target,
    min: length.min,
    max: length.max,
    source: length.source,
  });
  const compactTarget = targetDesc.replace(/^about\s+/, '');
  const sourceSuffix = length.source_label ? ` from ${length.source_label}` : '';
  return `${formatInt(length.actual)} words vs target ${compactTarget}${sourceSuffix}: ${length.status}`;
}

export function formatSpokenLengthLine(spoken: SpokenLengthEstimate): string {
  return `${spoken.minutes.toFixed(1)} minutes at ${formatInt(spoken.wpm)} wpm`;
}

/**
 * Summarizes requirement part traceability counts, missing labels, and style/format items.
 */
export function summarizeRequirementTrace(parts: RequirementTraceItem[]): {
  found: number;
  checked: number;
  notFound: RequirementTraceItem[];
  styleItems: RequirementTraceItem[];
} {
  const checkedItems = parts.filter((p) => p.status === 'found' || p.status === 'not_found');
  const found = checkedItems.filter((p) => p.status === 'found').length;
  const notFound = checkedItems.filter((p) => p.status === 'not_found');
  const styleItems = parts.filter((p) => p.status === 'style');
  return { found, checked: checkedItems.length, notFound, styleItems };
}

export const AUTO_CHECKS_NOTE = 'Automatic word-level checks, no model involved.';
export const AUTO_CHECKS_PARAPHRASE_NOTE =
  'Requirement part check is word-level and can miss paraphrases.';

export function formatExpandedSectionsLine(
  expanded: readonly ExpandedSectionRecord[]
): string {
  return expanded
    .map(
      (s) =>
        `${s.label} ${formatInt(s.before_words)} to ${formatInt(s.after_words)} words`
    )
    .join(', ');
}

/**
 * Formats the Automatic checks block as plain text lines for copy and .txt export.
 */
export function formatAutoChecksLines(autoChecks: FinalOutputAutoChecks): string[] {
  const trace = summarizeRequirementTrace(autoChecks.parts);
  const lines: string[] = [
    'Automatic checks',
    AUTO_CHECKS_NOTE,
    ...(autoChecks.waived_lenses ?? []).map(
      (lens) => `${formatFocusedPassLensLabel(lens)} check: not completed`
    ),
    `Length: ${formatLengthCheckLine(autoChecks.length)}`,
    ...(autoChecks.expanded_sections && autoChecks.expanded_sections.length > 0
      ? [`Expanded sections: ${formatExpandedSectionsLine(autoChecks.expanded_sections)}`]
      : []),
    ...(autoChecks.spoken
      ? [`Estimated spoken length: ${formatSpokenLengthLine(autoChecks.spoken)}`]
      : []),
    ...(autoChecks.sections && autoChecks.sections.length > 0
      ? [
          'Sections:',
          ...autoChecks.sections.map((s) => {
            const derivedTag =
              s.derived === 'equal_split'
                ? ' (derived: equal split)'
                : s.derived === 'time_range'
                  ? ' (derived)'
                  : '';
            return `  - ${s.label}: ${formatInt(s.actual)} vs ~${formatInt(s.budget)} words${derivedTag}: ${s.status}`;
          }),
        ]
      : []),
    ...(autoChecks.hedging
      ? [`Hedging phrases: ${formatHedgingCheckLine(autoChecks.hedging)}`]
      : []),
    ...(typeof autoChecks.source_attributions === 'number'
      ? [
          `Source attributions: ${formatSourceAttributionsLine(autoChecks)}`,
          ...(autoChecks.source_attribution_examples ?? []).map(
            (excerpt) => `  - Verify: "${excerpt}"`
          ),
        ]
      : []),
    ...(autoChecks.search_backend
      ? [`Search backend: ${formatSearchBackendLine(autoChecks.search_backend)}`]
      : []),
    ...(autoChecks.data_requirement_warnings && autoChecks.data_requirement_warnings.length > 0
      ? autoChecks.data_requirement_warnings.map((w) => formatDataRequirementWarningLine(w))
      : []),
    `Ledger ids: ${autoChecks.ids.removed} removed, ${autoChecks.ids.remaining} remaining in text`,
    `Requirement parts: ${trace.found} of ${trace.checked} parts found in the text`,
  ];
  if (trace.notFound.length > 0) {
    for (const item of trace.notFound) {
      lines.push(`  - Not found (${item.part_id}): ${item.label}`);
    }
  }
  if (trace.styleItems.length > 0) {
    for (const item of trace.styleItems) {
      lines.push(`  - ${item.part_id}: ${item.label} — not word-checked (style or format)`);
    }
  }
  lines.push(AUTO_CHECKS_PARAPHRASE_NOTE);
  return lines;
}
