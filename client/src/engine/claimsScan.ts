/**
 * Pure, deterministic claim scanner (no model calls).
 * Identifies candidate factual, numeric, margin, attribution, acronym-expansion,
 * and repeated-qualifier sentences as anchors for a downstream claims audit.
 */

export type ClaimCandidateKind =
  | 'figure'
  | 'year'
  | 'percentage'
  | 'margin'
  | 'attribution'
  | 'acronym_expansion'
  | 'repeated_qualifier';

export interface ClaimCandidate {
  index: number;
  sentence: string;
  kind: ClaimCandidateKind;
  note?: string;
}

const DEFAULT_MAX_CANDIDATES = 40;
const MAX_FORMATTED_SENTENCE_CHARS = 220;

const STOPWORDS = new Set([
  'of',
  'for',
  'the',
  'and',
  'in',
  'on',
  'to',
  'a',
  'an',
  'by',
  'with',
  'at',
  'de',
  'la',
  'or',
]);

// --- Detection patterns ---

// Margin: explicit +/-, ±, or statistical/uncertainty margin phrasing.
const MARGIN_RE =
  /\+\s*\/\s*-|±|\buncertainty\s+margins?\b|\bmargins?\s+of\s+error\b|\bconfidence\s+intervals?\b|\berror\s+bars?\b/i;

// Mask for margin expressions like "+/- 1 hull" so they are not double-flagged as figures.
const MARGIN_VALUE_MASK_RE = /(?:\+\s*\/\s*-|±)\s*\d[\d,]*(?:\.\d+)?(?:\s+[a-z-]+)?/gi;

// Percentage: numbers followed by "%" or "percent".
const PERCENTAGE_RE = /\b\d+(?:\.\d+)?\s*(?:%|percent\b)/i;
const PERCENTAGE_MASK_RE = /\b\d+(?:\.\d+)?\s*(?:%|percent\b)/gi;

// Year: 4-digit years from 1900 through 2100.
const YEAR_RE = /\b(?:19\d{2}|20\d{2}|2100)\b/;
const YEAR_MASK_RE = /\b(?:19\d{2}|20\d{2}|2100)\b/g;

// Figure: numerals (including ranges like "140-150" / "140 to 150") or spelled-out counts
// followed by 0-2 optional modifiers and a unit or count noun.
const SPELLED_NUMBER =
  '(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|dozen)';
const NUMERIC_OR_RANGE =
  '\\d[\\d,]*(?:\\.\\d+)?(?:\\s*(?:[-–—]|to)\\s*\\d[\\d,]*(?:\\.\\d+)?)?';
const UNIT_OR_COUNT_NOUN =
  '(?:vessels?|ships?|hulls?|carriers?|submarines?|destroyers?|frigates?|corvettes?|cruisers?|boats?|aircraft|planes?|jets?|fighters?|bombers?|helicopters?|drones?|uavs?|missiles?|rockets?|torpedoes?|tanks?|vehicles?|batteries?|systems?|units?|bases?|ports?|airfields?|satellites?|radars?|sensors?|personnel|troops?|soldiers?|sailors?|staff|engineers?|users?|customers?|clients?|accounts?|seats?|licenses?|servers?|nodes?|instances?|clusters?|databases?|records?|rows?|files?|pages?|words?|items?|steps?|rounds?|agents?|models?|tokens?|requests?|queries?|dollars?|usd|eur|gbp|inr|crore|lakh|billion|million|thousand|hundred|hours?|days?|weeks?|months?|years?|minutes?|seconds?|ms|km|kilometers?|miles?|nautical\\s+miles?|meters?|metres?|feet|tons?|tonnes?|kg|lbs?|gb|mb|tb|kb|mw|gw|kw|hz|ghz|fps|squadrons?|brigades?|divisions?|battalions?|fleets?|exercises?|deployments?|missions?|launches?|trials?|tests?|cycles?)';
const FIGURE_RE = new RegExp(
  `\\b(?:${NUMERIC_OR_RANGE}|${SPELLED_NUMBER})\\s+(?:[a-z-]+\\s+){0,2}${UNIT_OR_COUNT_NOUN}\\b`,
  'i'
);

// Attribution: direct lead-ins or "indicates that" preceded by a source-like phrase.
const DIRECT_ATTRIBUTION_RE = /\b(?:according\s+to|as\s+reported\s+by|data\s+from)\b/i;
const BASED_ON_OR_PER_RE =
  /\b(?:based\s+on|per)\s+(?:the\s+)?(?:[A-Z][a-zA-Z0-9.-]*|[A-Z]{2,}|(?:reports?|databases?|studies|study|research|surveys?|estimates?|analysis|assessments?|data|sources?|publications?|journals?|editions?|almanacs?))\b/;
const INDICATES_THAT_RE = /\bindicates?\s+that\b/i;
const SOURCE_NOUN_RE =
  /\b(?:reports?|databases?|studies|study|research|surveys?|estimates?|analysis|assessments?|sources?|publications?|journals?|editions?|almanacs?|balance|index|institute|agency|ministry|department|organization|organisation)\b/i;
const ACRONYM_WORD_RE = /\b[A-Z]{2,}\b/;
const CAPITALIZED_WORD_RE = /\b[A-Z][a-z]{2,}\b/;
const VERB_ATTRIBUTION_RE =
  /\b(?:utiliz(?:e|es|ing)|draw(?:s|ing)\s+on|rel(?:y|ies|ying)\s+on|based\s+on|using)\b/gi;
const INSTITUTION_TARGET_RE =
  /\b(?:institutions?|think\s+tanks?|publications?|journals?|documents?|doctrine|studies|study|databases?|archives?|ministries|ministry|agencies|agency|institutes?)\b|\b[A-Z][a-z]{2,}\s+[A-Z][a-z]{2,}\b|(?<![A-Za-z0-9-])[A-Z]{2,}(?![A-Za-z0-9-])/;

// Acronym expansion: capitalized multi-word phrase followed by parenthesized acronym "(ABC)".
const ACRONYM_EXPANSION_RE =
  /\b([A-Z][a-zA-Z'-]+(?:\s+(?:(?:of|for|the|and|in|on|to|a|an|by|with|at|de|la)\s+)?[A-Z][a-zA-Z'-]+){1,9})\s*\(([A-Z][A-Z0-9]{1,9})\)/g;

// Qualifier / caveat wording used for repeated_qualifier detection.
const QUALIFIER_PHRASE_RE =
  /\b(?:uncertainty|approximate(?:ly)?|unverified|caveat|subject\s+to\s+change|needs?\s+verification|open-source\s+(?:uncertainty|estimate)|preliminary\s+estimate|may\s+vary|estimated\s+range)\b/i;

// Common abbreviations whose trailing period should not split a sentence.
const ABBREV_END_RE = /\b(?:e\.g|i\.e|vs|etc|dr|mr|mrs|ms|prof|approx|st|u\.s|u\.k)\.$/i;

function normalizeForDedupe(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s+/%-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Strips Markdown formatting so claim regexes operate on plain prose sentences.
 */
function stripMarkdown(raw: string): string {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];

  for (const originalLine of lines) {
    let line = originalLine.trim();
    if (!line) {
      out.push('');
      continue;
    }
    // Skip fenced code delimiters
    if (/^```/.test(line)) {
      out.push('');
      continue;
    }
    // Images & links -> label text
    line = line.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    line = line.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    // Headings, blockquotes, list markers
    line = line.replace(/^#{1,6}\s+/, '');
    line = line.replace(/^>\s?/, '');
    line = line.replace(/^[-*+]\s+/, '');
    line = line.replace(/^\d+[.)]\s+/, '');
    // Skip pure markdown table separator rows
    if (/^\|?[\s:|-]+\|[\s:|-]*$/.test(line)) {
      continue;
    }
    // Split multi-cell markdown table rows into separate segments
    if (line.includes('|')) {
      line = line
        .replace(/^\||\|$/g, '')
        .split('|')
        .map((cell) => cell.trim())
        .filter(Boolean)
        .join('. ');
    }
    // Inline emphasis/code delimiters
    line = line.replace(/(\*\*|__|~~|`)/g, '');
    line = line.replace(/(^|\s)[*_](?=\S)|(?<=\S)[*_](\s|$|[.,;:!?])/g, '$1$2');
    line = line.replace(/\s+/g, ' ').trim();
    if (line) out.push(line);
  }

  return out.join('\n');
}

/**
 * Splits plain text into sentences (mirrors ledger.ts sentence splitting while
 * preserving decimal numbers and common abbreviations).
 */
function splitSentences(plainText: string): string[] {
  const rawChunks = plainText
    .split(/(?<=[.!?])(?:\s+|$)|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const sentences: string[] = [];
  for (const chunk of rawChunks) {
    if (
      sentences.length > 0 &&
      ABBREV_END_RE.test(sentences[sentences.length - 1])
    ) {
      sentences[sentences.length - 1] = `${sentences[sentences.length - 1]} ${chunk}`;
    } else {
      sentences.push(chunk);
    }
  }
  return sentences;
}

function hasSourceLikeAttribution(sentence: string): boolean {
  if (DIRECT_ATTRIBUTION_RE.test(sentence)) return true;
  if (BASED_ON_OR_PER_RE.test(sentence)) return true;

  const indMatch = sentence.match(INDICATES_THAT_RE);
  if (indMatch && typeof indMatch.index === 'number') {
    const prefix = sentence.slice(0, indMatch.index).trim();
    if (!prefix) return false;
    if (ACRONYM_WORD_RE.test(prefix)) return true;
    if (SOURCE_NOUN_RE.test(prefix)) return true;
    // Any capitalized word after the first token suggests a named source.
    const tokens = prefix.split(/\s+/);
    if (tokens.slice(1).some((t) => CAPITALIZED_WORD_RE.test(t))) return true;
  }

  VERB_ATTRIBUTION_RE.lastIndex = 0;
  let verbMatch: RegExpExecArray | null;
  while ((verbMatch = VERB_ATTRIBUTION_RE.exec(sentence)) !== null) {
    const start = verbMatch.index + verbMatch[0].length;
    const window = sentence.slice(start, start + 80);
    if (INSTITUTION_TARGET_RE.test(window)) {
      return true;
    }
  }
  return false;
}

function matchesAcronymExpansion(phrase: string, acronym: string): boolean {
  const words = phrase
    .split(/[\s-]+/)
    .map((w) => w.replace(/[^a-zA-Z0-9]/g, ''))
    .filter(Boolean);
  const contentWords = words.filter((w) => !STOPWORDS.has(w.toLowerCase()));
  if (contentWords.length < 2) return false;

  const acr = acronym.toUpperCase();
  const initials = contentWords.map((w) => w[0].toUpperCase()).join('');

  // Rule A: exact initials match or ordered subsequence of content-word initials.
  if (initials === acr) return true;
  let pos = 0;
  for (let i = 0; i < initials.length && pos < acr.length; i += 1) {
    if (initials[i] === acr[pos]) pos += 1;
  }
  if (pos === acr.length && acr.length >= 2) return true;

  // Rule B: syllabic/portmanteau acronym (e.g. "Theatre Level Operational Readiness Exercise (TROPEX)").
  // Requires 3+ content words, acronym length 3-8, first word initial present,
  // >= 2 distinct content-word initials contributing, and every acronym letter
  // present in the first 2 characters of some content word.
  if (contentWords.length >= 3 && acr.length >= 3 && acr.length <= 8) {
    const firstWordInitial = contentWords[0][0].toUpperCase();
    if (!acr.includes(firstWordInitial)) return false;

    const acrSet = new Set(acr.split(''));
    const contributedInitials = contentWords.filter((w) =>
      acrSet.has(w[0].toUpperCase())
    ).length;
    if (contributedInitials < 2) return false;

    const prefixPool = contentWords
      .map((w) => w.slice(0, 2).toUpperCase())
      .join('');
    const remaining = new Map<string, number>();
    for (const ch of prefixPool) {
      remaining.set(ch, (remaining.get(ch) ?? 0) + 1);
    }
    for (const ch of acr) {
      const left = remaining.get(ch) ?? 0;
      if (left <= 0) return false;
      remaining.set(ch, left - 1);
    }
    return true;
  }

  return false;
}

function hasAcronymExpansion(sentence: string): boolean {
  ACRONYM_EXPANSION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ACRONYM_EXPANSION_RE.exec(sentence)) !== null) {
    const phrase = match[1];
    const acronym = match[2];
    if (matchesAcronymExpansion(phrase, acronym)) {
      return true;
    }
  }
  return false;
}

function hasFigureClaim(sentence: string): boolean {
  // Mask margin phrases, percentages, and 4-digit years so they do not double-fire as figures.
  const masked = sentence
    .replace(MARGIN_VALUE_MASK_RE, ' ')
    .replace(PERCENTAGE_MASK_RE, ' ')
    .replace(YEAR_MASK_RE, ' ');
  return FIGURE_RE.test(masked);
}

/**
 * Scans Markdown or plain text for claim candidates in document order.
 * A sentence matching multiple kinds emits one candidate per kind.
 * Duplicates of (kind, normalized sentence) are collapsed, and repeated
 * margin/caveat qualifiers (2+ occurrences) emit a single `repeated_qualifier`
 * candidate with note `"appears N times"`.
 */
export function scanClaimCandidates(
  text: string,
  options: { max?: number } = {}
): ClaimCandidate[] {
  const max =
    typeof options.max === 'number' && options.max >= 0
      ? Math.floor(options.max)
      : DEFAULT_MAX_CANDIDATES;
  if (!text || !text.trim() || max === 0) return [];

  const plain = stripMarkdown(text);
  const sentences = splitSentences(plain);
  if (sentences.length === 0) return [];

  const seen = new Set<string>();
  const rawCandidates: Array<{ sentence: string; kind: ClaimCandidateKind; note?: string; firstPos: number }> = [];

  const qualifierCounts = new Map<string, { count: number; sentence: string; firstPos: number }>();

  for (let sIdx = 0; sIdx < sentences.length; sIdx += 1) {
    const sentence = sentences[sIdx];
    const normSentence = normalizeForDedupe(sentence);
    if (!normSentence) continue;

    const isMargin = MARGIN_RE.test(sentence);
    const isQualifier = isMargin || QUALIFIER_PHRASE_RE.test(sentence);
    if (isQualifier) {
      const existing = qualifierCounts.get(normSentence);
      if (existing) {
        existing.count += 1;
      } else {
        qualifierCounts.set(normSentence, { count: 1, sentence, firstPos: sIdx });
      }
    }

    const pushCandidate = (kind: ClaimCandidateKind, note?: string): void => {
      const key = `${kind}::${normSentence}`;
      if (seen.has(key)) return;
      seen.add(key);
      rawCandidates.push({ sentence, kind, ...(note ? { note } : {}), firstPos: sIdx });
    };

    if (hasFigureClaim(sentence)) pushCandidate('figure');
    if (YEAR_RE.test(sentence)) pushCandidate('year');
    if (PERCENTAGE_RE.test(sentence)) pushCandidate('percentage');
    if (isMargin) pushCandidate('margin');
    if (hasSourceLikeAttribution(sentence)) pushCandidate('attribution');
    if (hasAcronymExpansion(sentence)) pushCandidate('acronym_expansion');
  }

  for (const [normSentence, info] of qualifierCounts.entries()) {
    if (info.count >= 2) {
      const key = `repeated_qualifier::${normSentence}`;
      if (!seen.has(key)) {
        seen.add(key);
        rawCandidates.push({
          sentence: info.sentence,
          kind: 'repeated_qualifier',
          note: `appears ${info.count} times`,
          firstPos: info.firstPos,
        });
      }
    }
  }

  rawCandidates.sort((a, b) => a.firstPos - b.firstPos);

  return rawCandidates.slice(0, max).map((c, idx) => ({
    index: idx + 1,
    sentence: c.sentence,
    kind: c.kind,
    ...(c.note ? { note: c.note } : {}),
  }));
}

/**
 * Formats claim candidates as a compact numbered list for prompts
 * (max 40 lines, each sentence truncated to ~220 characters).
 */
export function formatClaimCandidates(candidates: readonly ClaimCandidate[]): string {
  if (candidates.length === 0) return '';
  return candidates.slice(0, DEFAULT_MAX_CANDIDATES).map((c, idx) => {
    const num = c.index || idx + 1;
    const tag = c.note ? `${c.kind} | ${c.note}` : c.kind;
    const trimmed = c.sentence.replace(/\s+/g, ' ').trim();
    const snippet =
      trimmed.length > MAX_FORMATTED_SENTENCE_CHARS
        ? `${trimmed.slice(0, MAX_FORMATTED_SENTENCE_CHARS - 3).trimEnd()}...`
        : trimmed;
    return `${num}. [${tag}] ${snippet}`;
  }).join('\n');
}
