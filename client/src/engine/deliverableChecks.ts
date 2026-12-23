import type {
  FinalOutputAutoChecks,
  FinalOutputRecord,
  LengthCheckResult,
  LengthTarget,
  RequirementRecord,
  RequirementTraceItem,
  RequirementsContent,
} from '@/db/types';
import { listRequirementParts } from './focusedPass';

const NUMBER_TOKEN = '(\\d{1,3}(?:,\\d{3})+|\\d+)';

const RANGE_BETWEEN_RE = new RegExp(
  `\\bbetween\\s+${NUMBER_TOKEN}\\s+and\\s+${NUMBER_TOKEN}\\s+words?\\b`,
  'i'
);
const RANGE_TO_RE = new RegExp(
  `\\b${NUMBER_TOKEN}\\s*(?:to|[-–—])\\s*${NUMBER_TOKEN}\\s+words?\\b`,
  'i'
);
const MAX_RE = new RegExp(
  `\\b(?:no\\s+more\\s+than|up\\s+to|under|at\\s+most|maximum(?:\\s+of)?|max\\.?)\\s+${NUMBER_TOKEN}\\s+words?\\b`,
  'i'
);
const MIN_RE = new RegExp(
  `\\b(?:at\\s+least|minimum(?:\\s+of)?|min\\.?|no\\s+less\\s+than|over)\\s+${NUMBER_TOKEN}\\s+words?\\b`,
  'i'
);
const APPROX_KEYWORD_RE = new RegExp(
  `\\b(?:approximately|approx\\.?|about|around|roughly|target(?:\\s+length)?(?:\\s+of)?(?:\\s+(?:approximately|approx\\.?|about|around|roughly))?)\\s+~?${NUMBER_TOKEN}\\s*(?:-|\\s)?words?\\b`,
  'i'
);
const APPROX_TILDE_RE = new RegExp(`~\\s*${NUMBER_TOKEN}\\s*(?:-|\\s)?words?\\b`, 'i');
const APPROX_HYPHEN_WORD_RE = new RegExp(`\\b${NUMBER_TOKEN}-word\\b`, 'i');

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

/**
 * Parses a word-count target from approved requirements.
 * Search order: final_output.structure, then constraints[], then project_overview.intended_outcome.
 * First match wins. Returns null when no recognized pattern is found.
 */
export function parseLengthTarget(
  requirements: RequirementsContent | Pick<RequirementRecord, 'content'> | null | undefined
): LengthTarget | null {
  const content = getContent(requirements);
  if (!content) return null;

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
  return null;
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

function formatInt(value: number): string {
  return value.toLocaleString('en-US');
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
 * Formats the retry instruction line when a draft falls outside the accepted length range.
 */
export function formatLengthRetryInstruction(check: LengthCheckResult): string {
  const targetDesc = describeTargetPhrase({
    kind: inferKindFromCheck(check),
    target: check.target,
    min: check.min,
    max: check.max,
    source: check.source,
  });
  return `The previous draft was ${formatInt(check.actual)} words; the target is ${targetDesc}. Rewrite to fit, keeping all required sections.`;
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

/**
 * Evaluates deliverable BODY word count against the parsed length target.
 */
export function checkLength(
  requirements: RequirementsContent | Pick<RequirementRecord, 'content'> | null | undefined,
  text: string
): LengthCheckResult {
  const actual = countDeliverableWords(text);
  const target = parseLengthTarget(requirements);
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

/**
 * Computes deterministic automatic checks for a FinalOutputRecord without any model call.
 */
export function computeFinalOutputAutoChecks(
  record: Pick<FinalOutputRecord, 'architecture' | 'source'>,
  approvedReq: RequirementsContent | Pick<RequirementRecord, 'content'> | null | undefined,
  now: number = Date.now()
): FinalOutputAutoChecks {
  const deliverableText = record.architecture ?? '';
  const length = checkLength(approvedReq, deliverableText);
  const removed = record.source.sanitized_ids?.architecture?.length ?? 0;
  const remaining = record.source.remaining_ids?.architecture?.length ?? 0;
  const parts = traceRequirementParts(approvedReq, deliverableText);

  return {
    generated_at: now,
    length,
    ids: { removed, remaining },
    parts,
  };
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
  return `${formatInt(length.actual)} words vs target ${targetDesc}: ${length.status}`;
}

/**
 * Summarizes requirement part traceability counts and missing labels.
 */
export function summarizeRequirementTrace(parts: RequirementTraceItem[]): {
  found: number;
  checked: number;
  notFound: RequirementTraceItem[];
} {
  const checkedItems = parts.filter((p) => p.status === 'found' || p.status === 'not_found');
  const found = checkedItems.filter((p) => p.status === 'found').length;
  const notFound = checkedItems.filter((p) => p.status === 'not_found');
  return { found, checked: checkedItems.length, notFound };
}

export const AUTO_CHECKS_NOTE = 'Automatic word-level checks, no model involved.';
export const AUTO_CHECKS_PARAPHRASE_NOTE =
  'Requirement part check is word-level and can miss paraphrases.';

/**
 * Formats the Automatic checks block as plain text lines for copy and .txt export.
 */
export function formatAutoChecksLines(autoChecks: FinalOutputAutoChecks): string[] {
  const trace = summarizeRequirementTrace(autoChecks.parts);
  const lines: string[] = [
    'Automatic checks',
    AUTO_CHECKS_NOTE,
    `Length: ${formatLengthCheckLine(autoChecks.length)}`,
    `Ledger ids: ${autoChecks.ids.removed} removed, ${autoChecks.ids.remaining} remaining in text`,
    `Requirement parts: ${trace.found} of ${trace.checked} parts found in the text`,
  ];
  if (trace.notFound.length > 0) {
    for (const item of trace.notFound) {
      lines.push(`  - Not found (${item.part_id}): ${item.label}`);
    }
  }
  lines.push(AUTO_CHECKS_PARAPHRASE_NOTE);
  return lines;
}
