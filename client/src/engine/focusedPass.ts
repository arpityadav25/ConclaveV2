import type {
  AgentRecord,
  CoverageCheckEntry,
  FocusedPassLens,
  LedgerItemRecord,
  RequirementRecord,
  RequirementsContent,
  RoundProgress,
  RoundRecord,
} from '@/db/types';
import { isOpenProposalStatus, isStyleOrFormatPart } from './ledger';

export const MAX_COVERAGE_GATE_PASSES = 2;
export const MAX_REQUIRED_LENS_ATTEMPTS = MAX_COVERAGE_GATE_PASSES;
export const MAX_EXTRA_REQUIRED_LENS_ROUNDS = 2;
export const MAX_COVERAGE_LISTED_PARTS = 15;
export const COVERAGE_CHECK_FAILED_WARNING = 'Coverage check could not be completed';

export function getLensCheckFailedWarning(lens: FocusedPassLens): string {
  return `${formatFocusedPassLensLabel(lens)} check could not be completed`;
}

export function formatWaivedLensExitSentence(lens: FocusedPassLens): string {
  return `${formatFocusedPassLensLabel(lens)} was not checked (the pass could not be completed).`;
}

export function formatUncheckedLensExitSentence(lens: FocusedPassLens): string {
  return `${formatFocusedPassLensLabel(lens)} was not checked (the pass did not complete).`;
}

export const FOCUSED_PASS_LENS_ORDER: readonly FocusedPassLens[] = [
  'coverage',
  'premises',
  'claims',
  'consistency',
];

/**
 * Maps each focused-pass lens to real seed role tag IDs from client/seed/tags/.
 */
export const LENS_TAG_HINTS: Record<FocusedPassLens, readonly string[]> = {
  coverage: ['requirements-analyst', 'researcher', 'product-strategist', 'qa-test-planner'],
  premises: ['assumption-hunter', 'critic', 'risk-analyst', 'edge-case-finder'],
  claims: ['fact-checker', 'source-evaluator', 'researcher', 'legal-compliance-reviewer'],
  consistency: ['system-architect', 'editor', 'synthesizer', 'qa-test-planner'],
};

export function formatFocusedPassLensLabel(lens: FocusedPassLens): string {
  switch (lens) {
    case 'coverage':
      return 'Coverage';
    case 'premises':
      return 'Premises';
    case 'claims':
      return 'Claims';
    case 'consistency':
      return 'Consistency';
  }
}

export function isFocusedPassLens(value: unknown): value is FocusedPassLens {
  return (
    value === 'coverage' ||
    value === 'premises' ||
    value === 'claims' ||
    value === 'consistency'
  );
}

/**
 * Normalizes a requirement part string for deduplication checks.
 */
export function normalizeRequirementPart(part: string): string {
  return part.trim().toLowerCase().replace(/\s+/g, ' ');
}

const PLACEHOLDER_REQUIREMENT_PARTS = new Set([
  '',
  '-',
  'none',
  'none specified',
  'n/a',
  'na',
  'tbd',
  'not specified',
  'not applicable',
]);

/**
 * True when a requirement part is empty or a placeholder such as "None specified." or "N/A".
 */
export function isPlaceholderRequirementPart(part: string): boolean {
  const normalized = part
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.!;:]+$/g, '')
    .trim();
  return PLACEHOLDER_REQUIREMENT_PARTS.has(normalized);
}

export const MIN_COVERAGE_PARTS_FOR_PASS = 2;

const LENGTH_NUMBER_TOKEN = '(\\d{1,3}(?:,\\d{3})+|\\d+)';
const NOT_PER_MINUTE = '(?!\\s*(?:per\\s+minute|/\\s*min(?:ute)?\\b))';

export const LENGTH_TARGET_PATTERNS = {
  rangeBetween: new RegExp(
    `\\bbetween\\s+${LENGTH_NUMBER_TOKEN}\\s+and\\s+${LENGTH_NUMBER_TOKEN}\\s+words?${NOT_PER_MINUTE}\\b`,
    'i'
  ),
  rangeTo: new RegExp(
    `\\b${LENGTH_NUMBER_TOKEN}\\s*(?:to|[-–—])\\s*${LENGTH_NUMBER_TOKEN}\\s+words?${NOT_PER_MINUTE}\\b`,
    'i'
  ),
  max: new RegExp(
    `\\b(?:no\\s+more\\s+than|up\\s+to|under|at\\s+most|maximum(?:\\s+of)?|max\\.?)\\s+${LENGTH_NUMBER_TOKEN}\\s+words?${NOT_PER_MINUTE}\\b`,
    'i'
  ),
  min: new RegExp(
    `\\b(?:at\\s+least|minimum(?:\\s+of)?|min\\.?|no\\s+less\\s+than|over)\\s+${LENGTH_NUMBER_TOKEN}\\s+words?${NOT_PER_MINUTE}\\b`,
    'i'
  ),
  approxKeyword: new RegExp(
    `\\b(?:approximately|approx\\.?|about|around|roughly|target(?:\\s+length)?(?:\\s+of)?(?:\\s+(?:approximately|approx\\.?|about|around|roughly))?)\\s+~?${LENGTH_NUMBER_TOKEN}\\s*(?:-|\\s)?words?${NOT_PER_MINUTE}\\b`,
    'i'
  ),
  approxTilde: new RegExp(`~\\s*${LENGTH_NUMBER_TOKEN}\\s*(?:-|\\s)?words?${NOT_PER_MINUTE}\\b`, 'i'),
  approxHyphenWord: new RegExp(`\\b${LENGTH_NUMBER_TOKEN}-word\\b`, 'i'),
} as const;

/**
 * True when a requirement part carries a word-count length target matching
 * any parseLengthTarget pattern.
 */
export function hasLengthTargetPattern(text: string): boolean {
  const source = text.trim().replace(/\s+/g, ' ');
  if (!source) return false;
  return (
    LENGTH_TARGET_PATTERNS.rangeBetween.test(source) ||
    LENGTH_TARGET_PATTERNS.rangeTo.test(source) ||
    LENGTH_TARGET_PATTERNS.max.test(source) ||
    LENGTH_TARGET_PATTERNS.min.test(source) ||
    LENGTH_TARGET_PATTERNS.approxKeyword.test(source) ||
    LENGTH_TARGET_PATTERNS.approxTilde.test(source) ||
    LENGTH_TARGET_PATTERNS.approxHyphenWord.test(source)
  );
}

const LENGTH_BOILERPLATE_WORDS = new Set([
  'target', 'length', 'word', 'words', 'count', 'approx', 'approximately', 'about', 'around',
  'roughly', 'between', 'and', 'no', 'more', 'less', 'than', 'up', 'to', 'under', 'over',
  'at', 'most', 'least', 'maximum', 'minimum', 'max', 'min', 'of', 'in', 'a', 'an', 'the',
  'is', 'be', 'keep', 'stay', 'limit', 'limited', 'strictly', 'total', 'overall', 'final',
  'output', 'deliverable', 'document', 'report', 'draft', 'script', 'article', 'essay',
  'brief', 'text', 'piece', 'write', 'written', 'produce', 'aim', 'for', 'with',
]);

/**
 * True when a requirement part carries a word-count length target AND has little
 * or no substantive topic content beyond specifying length (so substantive parts
 * that merely mention "1,500-word" stay in coverage checks).
 */
export function isPureLengthTargetPart(text: string): boolean {
  const source = text.trim().replace(/\s+/g, ' ');
  if (!hasLengthTargetPattern(source)) return false;
  let stripped = source;
  for (const re of Object.values(LENGTH_TARGET_PATTERNS)) {
    stripped = stripped.replace(new RegExp(re.source, `${re.flags.replace('g', '')}g`), ' ');
  }
  const substantiveTokens = stripped
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 3 && !/^\d+$/.test(tok) && !LENGTH_BOILERPLATE_WORDS.has(tok));
  return substantiveTokens.length <= 2;
}

export interface ListRequirementPartsOptions {
  /** Collapse near-duplicate / subset requirement parts keeping the first in order (default true). */
  deduplicateNearDuplicates?: boolean;
  /** Exclude pure style/format/tone requirement parts from the list. */
  excludeStyleOrFormat?: boolean;
  /** Exclude parts that carry a word-count length target from the list. */
  excludeLengthTarget?: boolean;
}

export const COVERAGE_REQUIREMENT_PART_OPTIONS: Readonly<ListRequirementPartsOptions> = {
  deduplicateNearDuplicates: true,
  excludeStyleOrFormat: true,
  excludeLengthTarget: true,
};

const DEDUP_STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'any', 'can', 'had', 'was',
  'our', 'out', 'has', 'how', 'new', 'now', 'one', 'two', 'use', 'used', 'using', 'via',
  'per', 'with', 'that', 'this', 'from', 'have', 'they', 'will', 'would', 'there',
  'their', 'what', 'about', 'which', 'when', 'make', 'like', 'into', 'onto', 'your',
  'some', 'could', 'them', 'other', 'than', 'then', 'only', 'over', 'also', 'after',
  'well', 'even', 'such', 'been', 'were', 'being', 'both', 'each', 'more', 'most',
  'much', 'should', 'shall', 'must', 'may', 'might', 'while', 'within', 'without',
  'through', 'against', 'between', 'during', 'before', 'under', 'around', 'across',
  'toward', 'towards', 'based', 'base', 'rely', 'ensure', 'maintain', 'include',
  'write', 'focus', 'focusing', 'regarding', 'examine', 'throughout',
  'complete', 'topic', 'explore', 'exploring', 'objectively', 'objective',
  'clear', 'structured', 'detailed', 'detailing', 'comprehensive', 'overall',
]);

function stemSimplePluralToken(token: string): string {
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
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

function tokenizePartForDedup(part: string): Set<string> {
  const result = new Set<string>();
  for (const raw of part.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || /^\d+$/.test(raw) || DEDUP_STOPWORDS.has(raw)) continue;
    const stemmed = stemSimplePluralToken(raw);
    if (stemmed.length < 3 || DEDUP_STOPWORDS.has(stemmed)) continue;
    result.add(stemmed);
  }
  return result;
}

function extractPartNumberSignature(part: string): string {
  const nums = Array.from(part.matchAll(/\d{1,3}(?:,\d{3})+|\d+/g))
    .map((m) => m[0].replace(/,/g, ''))
    .sort();
  return nums.join('|');
}

function areNearDuplicateParts(
  tokensA: Set<string>,
  numsA: string,
  tokensB: Set<string>,
  numsB: string
): boolean {
  if (numsA !== numsB) return false;
  const minSize = Math.min(tokensA.size, tokensB.size);
  if (minSize < 3) return false;
  let shared = 0;
  for (const tok of tokensA) {
    if (tokensB.has(tok)) shared += 1;
  }
  const containment = shared / minSize;
  if (containment === 1) return true;
  const union = tokensA.size + tokensB.size - shared;
  const jaccard = union > 0 ? shared / union : 0;
  return jaccard >= 0.6;
}

function deduplicateNearDuplicateParts(parts: string[]): string[] {
  const kept: Array<{ text: string; tokens: Set<string>; nums: string }> = [];
  for (const part of parts) {
    const tokens = tokenizePartForDedup(part);
    const nums = extractPartNumberSignature(part);
    const matchIdx = kept.findIndex((entry) =>
      areNearDuplicateParts(entry.tokens, entry.nums, tokens, nums)
    );
    if (matchIdx === -1) {
      kept.push({ text: part, tokens, nums });
    }
  }
  return kept.map((entry) => entry.text);
}

/**
 * Extracts distinct requirement parts (short strings) from approved structured requirements.
 * Uses: project_overview.objective, project_overview.intended_outcome, final_output.deliverable,
 * functional_requirements[], non_functional_requirements[].items[], and constraints[].
 * Placeholder entries ("None", "None specified", "N/A", "TBD", etc.) are skipped.
 */
export function listRequirementParts(
  requirements: RequirementsContent | Pick<RequirementRecord, 'content'>,
  options?: ListRequirementPartsOptions
): string[] {
  const content: RequirementsContent =
    'content' in requirements ? requirements.content : requirements;
  const rawParts: string[] = [];

  if (content.project_overview?.objective) rawParts.push(content.project_overview.objective);
  if (content.project_overview?.intended_outcome) {
    rawParts.push(content.project_overview.intended_outcome);
  }
  if (content.final_output?.deliverable) {
    rawParts.push(content.final_output.deliverable);
  }
  for (const item of content.functional_requirements ?? []) {
    if (typeof item === 'string') rawParts.push(item);
  }
  for (const group of content.non_functional_requirements ?? []) {
    for (const item of group?.items ?? []) {
      if (typeof item === 'string') rawParts.push(item);
    }
  }
  for (const item of content.constraints ?? []) {
    if (typeof item === 'string') rawParts.push(item);
  }

  const seen = new Set<string>();
  const distinct: string[] = [];
  for (const raw of rawParts) {
    const cleaned = raw.trim().replace(/\s+/g, ' ');
    if (!cleaned || isPlaceholderRequirementPart(cleaned)) continue;
    if (options?.excludeStyleOrFormat && isStyleOrFormatPart(cleaned)) continue;
    if (options?.excludeLengthTarget && isPureLengthTargetPart(cleaned)) continue;
    const key = normalizeRequirementPart(cleaned);
    if (seen.has(key)) continue;
    seen.add(key);
    distinct.push(cleaned);
  }
  if (options?.deduplicateNearDuplicates !== false) {
    return deduplicateNearDuplicateParts(distinct);
  }
  return distinct;
}

/**
 * Extracts requirement parts for the coverage focused pass:
 * starts from the deduplicated requirement list and excludes placeholders,
 * pure style/format/tone items, and length-target parts.
 */
export function listCoverageParts(
  requirements: RequirementsContent | Pick<RequirementRecord, 'content'>
): string[] {
  return listRequirementParts(requirements, COVERAGE_REQUIREMENT_PART_OPTIONS);
}

/**
 * Backwards-compatible alias for listCoverageParts().
 */
export function listCoverageRequirementParts(
  requirements: RequirementsContent | Pick<RequirementRecord, 'content'>
): string[] {
  return listCoverageParts(requirements);
}

/**
 * True when the filtered coverage part list is empty or has fewer than 2 parts,
 * so the coverage pass gate should be skipped without a waiver warning.
 */
export function shouldSkipCoveragePass(
  requirements: RequirementsContent | Pick<RequirementRecord, 'content'> | null | undefined
): boolean {
  if (!requirements) return true;
  return listCoverageParts(requirements).length < MIN_COVERAGE_PARTS_FOR_PASS;
}

export interface NumberedRequirementPartsResult {
  ids: string[];
  parts: string[];
  total: number;
  omitted: number;
  text: string;
}

/**
 * Formats extracted requirement parts as a stable numbered list ("R1 ... Rn"),
 * capped at MAX_COVERAGE_LISTED_PARTS (15). If more exist, adds a trailing
 * "(N more parts not listed)" line.
 */
export function formatNumberedRequirementParts(
  requirements: RequirementsContent | Pick<RequirementRecord, 'content'>,
  options?: ListRequirementPartsOptions
): NumberedRequirementPartsResult {
  const allParts = listRequirementParts(requirements, options);
  const total = allParts.length;
  const listed = allParts.slice(0, MAX_COVERAGE_LISTED_PARTS);
  const omitted = Math.max(0, total - listed.length);
  const ids = listed.map((_p, idx) => `R${idx + 1}`);
  const lines = listed.map((part, idx) => `R${idx + 1} ${part}`);
  if (omitted > 0) {
    lines.push(`(${omitted} more parts not listed)`);
  }
  return {
    ids,
    parts: listed,
    total,
    omitted,
    text: lines.join('\n'),
  };
}

/**
 * Returns the numbered coverage part IDs (R1..Rn, capped at 15) for a requirement set.
 */
export function getListedCoveragePartIds(
  requirements: RequirementsContent | Pick<RequirementRecord, 'content'>,
  options?: ListRequirementPartsOptions
): string[] {
  const count = Math.min(
    listRequirementParts(requirements, options).length,
    MAX_COVERAGE_LISTED_PARTS
  );
  return Array.from({ length: count }, (_v, idx) => `R${idx + 1}`);
}

/**
 * Returns IDs of ledger items eligible to back a "covered" coverage_check entry
 * (any status except withdrawn or rejected).
 */
export function getValidCoverageLedgerIds(ledger: LedgerItemRecord[]): string[] {
  return ledger
    .filter((item) => item.status !== 'withdrawn' && item.status !== 'rejected')
    .map((item) => item.id);
}

/**
 * True when a completed coverage pass round contains at least one valid turn
 * with a validated `coverage_check` array (and no invalid turns).
 */
export function isValidCoveragePassRound(round: RoundRecord): boolean {
  if (round.status !== 'complete' || round.kind !== 'focused' || round.lens !== 'coverage') {
    return false;
  }
  const outputs = round.agent_outputs ?? [];
  if (outputs.length === 0) return false;
  return outputs.every(
    (o) => o.status === 'valid' && Boolean(o.output?.coverage_check)
  );
}

export function countCompletedCoveragePassRounds(rounds: RoundRecord[]): number {
  return countCompletedLensPassRounds(rounds, 'coverage');
}

export function isValidLensPassRound(round: RoundRecord, lens: FocusedPassLens): boolean {
  if (lens === 'coverage') {
    return isValidCoveragePassRound(round);
  }
  if (round.status !== 'complete' || round.kind !== 'focused' || round.lens !== lens) {
    return false;
  }
  const outputs = round.agent_outputs ?? [];
  if (outputs.length === 0) return false;
  return outputs.every((o) => o.status === 'valid' && Boolean(o.output));
}

export function countCompletedLensPassRounds(
  rounds: RoundRecord[],
  lens: FocusedPassLens
): number {
  return rounds.filter(
    (r) => r.status === 'complete' && r.kind === 'focused' && r.lens === lens
  ).length;
}

export function isLensGateExhausted(rounds: RoundRecord[], lens: FocusedPassLens): boolean {
  return (
    !rounds.some((r) => isValidLensPassRound(r, lens)) &&
    countCompletedLensPassRounds(rounds, lens) >= MAX_REQUIRED_LENS_ATTEMPTS
  );
}

export function hasSatisfiedLensGate(rounds: RoundRecord[], lens: FocusedPassLens): boolean {
  return (
    rounds.some((r) => isValidLensPassRound(r, lens)) ||
    countCompletedLensPassRounds(rounds, lens) >= MAX_REQUIRED_LENS_ATTEMPTS
  );
}

export function getWaivedRequiredLenses(
  rounds: RoundRecord[],
  requiredLenses: readonly FocusedPassLens[]
): FocusedPassLens[] {
  const waived: FocusedPassLens[] = [];
  for (const lens of requiredLenses) {
    if (isLensGateExhausted(rounds, lens)) {
      waived.push(lens);
    }
  }
  return waived;
}

/**
 * Returns required lenses that have no completed valid focused-pass round
 * (covers waived 2-failure lenses AND lenses skipped due to cap/budget/early stop).
 */
export function getMissingRequiredLenses(
  rounds: RoundRecord[],
  requiredLenses: readonly FocusedPassLens[]
): FocusedPassLens[] {
  const missing: FocusedPassLens[] = [];
  for (const lens of requiredLenses) {
    if (!rounds.some((r) => isValidLensPassRound(r, lens))) {
      missing.push(lens);
    }
  }
  return missing;
}

export function getNextUnsatisfiedRequiredLens(
  rounds: RoundRecord[],
  requiredLenses: readonly FocusedPassLens[]
): FocusedPassLens | null {
  for (const lens of requiredLenses) {
    if (!hasSatisfiedLensGate(rounds, lens)) {
      return lens;
    }
  }
  return null;
}

/**
 * True when the coverage gate failed MAX_COVERAGE_GATE_PASSES times without a valid coverage_check.
 */
export function isCoverageGateExhaustedWithoutValidCheck(rounds: RoundRecord[]): boolean {
  return isLensGateExhausted(rounds, 'coverage');
}

/**
 * Formats a deterministic summary line from validated coverage_check entries (no model call).
 * Example: "Coverage check: 5 of 6 parts covered, 1 partial"
 */
export function formatCoverageCheckLine(
  entries: readonly CoverageCheckEntry[],
  listedPartCount?: number
): string {
  const total =
    typeof listedPartCount === 'number' && listedPartCount >= 0
      ? listedPartCount
      : entries.length;
  let covered = 0;
  let partial = 0;
  let notCovered = 0;
  for (const e of entries) {
    if (e.status === 'covered') covered += 1;
    else if (e.status === 'partial') partial += 1;
    else if (e.status === 'not_covered') notCovered += 1;
  }
  const extras: string[] = [];
  if (partial > 0) extras.push(`${partial} partial`);
  if (notCovered > 0) extras.push(`${notCovered} not covered`);
  return `Coverage check: ${covered} of ${total} parts covered${extras.length > 0 ? `, ${extras.join(', ')}` : ''}`;
}

/**
 * Returns the deterministic coverage check line for a completed coverage pass round, or null.
 */
export function getRoundCoverageCheckLine(
  round: RoundRecord | undefined | null,
  listedPartCount?: number
): string | null {
  if (!round || round.kind !== 'focused' || round.lens !== 'coverage') return null;
  const out = (round.agent_outputs ?? []).find(
    (o) => o.status === 'valid' && Array.isArray(o.output?.coverage_check)
  );
  if (!out?.output?.coverage_check) return null;
  return formatCoverageCheckLine(out.output.coverage_check, listedPartCount);
}

/**
 * Returns true when the coverage gate is satisfied:
 * - either a completed coverage pass has a valid coverage_check turn, OR
 * - MAX_COVERAGE_GATE_PASSES (2) coverage passes have already completed (loop guard).
 */
export function hasCompletedCoveragePass(rounds: RoundRecord[]): boolean {
  return (
    rounds.some(isValidCoveragePassRound) ||
    countCompletedCoveragePassRounds(rounds) >= MAX_COVERAGE_GATE_PASSES
  );
}

/**
 * Returns the last focused pass round in the run (if any), ordered by round number.
 */
export function getLastFocusedRound(rounds: RoundRecord[]): RoundRecord | null {
  let last: RoundRecord | null = null;
  for (const r of rounds) {
    if (r.kind !== 'focused' || !r.lens) continue;
    if (!last || r.number > last.number) {
      last = r;
    }
  }
  return last;
}

/**
 * Chooses the next focused-pass lens:
 * - First focused pass in a run is always 'coverage'.
 * - `forceCoverage: true` always returns 'coverage'.
 * - Otherwise rotates strictly through coverage -> premises -> claims -> consistency -> repeat.
 */
export function getNextFocusedPassLens(
  rounds: RoundRecord[],
  options: { forceCoverage?: boolean; forceLens?: FocusedPassLens } = {}
): FocusedPassLens {
  if (options.forceLens) return options.forceLens;
  if (options.forceCoverage) return 'coverage';
  const last = getLastFocusedRound(rounds);
  if (!last || !last.lens) return 'coverage';
  const prevIdx = FOCUSED_PASS_LENS_ORDER.indexOf(last.lens);
  if (prevIdx === -1) return 'coverage';
  return FOCUSED_PASS_LENS_ORDER[(prevIdx + 1) % FOCUSED_PASS_LENS_ORDER.length];
}

/**
 * Selects focused-pass participants:
 * - 'coverage' selects 1 agent; other lenses select up to 2 agents.
 * - Matches `primary_tag` against `LENS_TAG_HINTS[lens]` in hint priority order.
 * - Falls back to rotating by agent position when fewer than `maxCount` match tags.
 * - Avoids picking agents from `previousFocusAgentIds` when other candidates exist.
 */
export function selectFocusedPassAgents(
  readyAgents: AgentRecord[],
  lens: FocusedPassLens,
  previousFocusAgentIds: readonly string[] = []
): AgentRecord[] {
  if (readyAgents.length === 0) return [];
  const maxCount = lens === 'coverage' ? 1 : Math.min(2, readyAgents.length);
  const prevSet = new Set(previousFocusAgentIds);
  const hints = LENS_TAG_HINTS[lens];
  const sorted = [...readyAgents].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));

  const tagMatches = sorted
    .filter((a) => a.primary_tag !== null && hints.includes(a.primary_tag))
    .sort((a, b) => {
      const rankA = hints.indexOf(a.primary_tag ?? '');
      const rankB = hints.indexOf(b.primary_tag ?? '');
      if (rankA !== rankB) return rankA - rankB;
      return a.position - b.position || a.id.localeCompare(b.id);
    });

  const chosen: AgentRecord[] = [];
  const chosenIds = new Set<string>();
  const addCandidate = (agent: AgentRecord): void => {
    if (chosen.length >= maxCount || chosenIds.has(agent.id)) return;
    chosen.push(agent);
    chosenIds.add(agent.id);
  };

  if (tagMatches.length > 0) {
    // Prefer tag-matched agents not used in the immediately preceding focused pass
    for (const a of tagMatches) {
      if (!prevSet.has(a.id)) addCandidate(a);
    }
    // If we still need more tag-matched agents, allow reusing previous focused agent
    for (const a of tagMatches) {
      addCandidate(a);
    }
  }

  // If no tag matched at all (or fewer than maxCount matched), rotate by position avoiding prev
  if (chosen.length < maxCount) {
    const startIdx =
      previousFocusAgentIds.length > 0
        ? Math.max(
            0,
            (sorted.findIndex((a) => a.id === previousFocusAgentIds[previousFocusAgentIds.length - 1]) + 1) %
              sorted.length
          )
        : 0;
    const rotated = [...sorted.slice(startIdx), ...sorted.slice(0, startIdx)];
    for (const a of rotated) {
      if (!prevSet.has(a.id)) addCandidate(a);
    }
    for (const a of rotated) {
      addCandidate(a);
    }
  }

  return chosen;
}

/**
 * True when every participating agent in a focused round returned a valid
 * `no_findings: true` turn with zero objections and zero proposals.
 */
export function isFocusedPassAllNoFindings(round: RoundRecord): boolean {
  if (round.kind !== 'focused') return false;
  const outputs = round.agent_outputs ?? [];
  if (outputs.length === 0) return false;
  return outputs.every(
    (o) =>
      o.status === 'valid' &&
      Boolean(o.output) &&
      o.output!.no_findings === true &&
      o.output!.objections.length === 0 &&
      o.output!.proposals.length === 0
  );
}

export function buildEmptyFocusedSummary(lens: FocusedPassLens): string {
  return `Focused pass (${lens}): nothing new`;
}

const NO_FINDINGS_FOCUSED_SUMMARY_RE =
  /^Focused pass(?:\s*[:(][^\n)]+[):])?(?:\s*\(beyond round cap\))?:\s*nothing new\b/i;

export function isNoFindingsFocusedSummary(summary: string): boolean {
  return NO_FINDINGS_FOCUSED_SUMMARY_RE.test(summary.trim());
}

/**
 * Picks the latest round carrying a substantive rolling summary, skipping
 * one-line "nothing new" focused-pass notes unless no substantive summary exists.
 */
export function selectLatestSubstantiveSummaryRound(
  rounds: readonly RoundRecord[]
): RoundRecord | null {
  const ordered = [...rounds].sort((a, b) => a.number - b.number);
  let fallback: RoundRecord | null = null;
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const text = ordered[i].summary.trim();
    if (!text) continue;
    if (!fallback) fallback = ordered[i];
    if (!isNoFindingsFocusedSummary(text)) return ordered[i];
  }
  return fallback;
}

/**
 * Returns any "nothing new" focused-pass rounds completed after the chosen
 * substantive Latest summary round so their status remains visible beneath it.
 */
export function getTrailingNoFindingsFocusedRounds(
  rounds: readonly RoundRecord[],
  latestSummaryRound: RoundRecord | null
): RoundRecord[] {
  if (!latestSummaryRound) return [];
  return [...rounds]
    .sort((a, b) => a.number - b.number)
    .filter(
      (r) =>
        r.number > latestSummaryRound.number &&
        isNoFindingsFocusedSummary(r.summary)
    );
}

export function buildEmptyFocusedProgress(ledger: LedgerItemRecord[]): RoundProgress {
  let objections = 0;
  let proposals = 0;
  let issues = 0;
  for (const item of ledger) {
    if (item.type === 'objection' && item.status === 'open') objections += 1;
    else if (item.type === 'proposal' && isOpenProposalStatus(item.status)) proposals += 1;
    else if (item.type === 'open_issue' && item.status === 'open') issues += 1;
  }
  return {
    new_objections_by_severity: { low: 0, medium: 0, high: 0, critical: 0, null: 0 },
    new_proposals: 0,
    new_issues: 0,
    reraises: 0,
    duplicates_suppressed: 0,
    closed: {
      objections_resolved: 0,
      objections_withdrawn: 0,
      objections_accepted_risk: 0,
      proposals_accepted: 0,
      proposals_rejected: 0,
      proposals_withdrawn: 0,
    },
    revised_count: 0,
    open_after: { objections, proposals, issues },
    progress_score: 0,
  };
}
