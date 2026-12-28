import type { CollabDepth, CollabRunRecord, FocusedPassLens, MinRoundsMode } from '@/db/types';

export const COLLAB_DEPTH_SETTING_KEY = 'collab_depth';
export const MAX_ROUNDS_HARD_LIMIT = 10;
export const MIN_ROUNDS_HARD_LIMIT = 2;
export const ENGINE_RULES_VERSION = 18;

/** Formats the shared UTC date line injected into prompt headers. */
export function formatCurrentUtcDateLine(now: number | Date = Date.now()): string {
  const date = now instanceof Date ? now : new Date(now);
  const safe = Number.isNaN(date.getTime()) ? new Date() : date;
  return `Today's date: ${safe.toISOString().slice(0, 10)} (UTC).`;
}

/** Shared integer formatter locked to en-US so output is consistent across locales. */
export function formatInt(value: number): string {
  return value.toLocaleString('en-US');
}

export function getEngineRulesVersion(
  state: Pick<CollabRunRecord, 'engine_rules_version'> | null | undefined
): number {
  return typeof state?.engine_rules_version === 'number' &&
    Number.isFinite(state.engine_rules_version)
    ? state.engine_rules_version
    : 1;
}

export interface DepthPreset {
  id: CollabDepth;
  label: string;
  minRounds: number;
  maxRounds: number;
  tokenBudget: number; // 0 means no cap
  blockOnOpenItems: boolean;
  stallRulingEnabled: boolean;
  focusedPassesEnabled: boolean;
  minRoundsMode: MinRoundsMode;
  coverageGateEnabled: boolean;
  requiredLenses: FocusedPassLens[];
  claimsAuditEnabled: boolean;
}

export const DEPTH_PRESETS: Record<CollabDepth, DepthPreset> = {
  quick: {
    id: 'quick',
    label: 'Quick',
    minRounds: 2,
    maxRounds: 3,
    tokenBudget: 0,
    blockOnOpenItems: false,
    stallRulingEnabled: false,
    focusedPassesEnabled: false,
    minRoundsMode: 'soft',
    coverageGateEnabled: false,
    requiredLenses: [],
    claimsAuditEnabled: false,
  },
  standard: {
    id: 'standard',
    label: 'Standard',
    minRounds: 3,
    maxRounds: 5,
    tokenBudget: 200_000,
    blockOnOpenItems: true,
    stallRulingEnabled: true,
    focusedPassesEnabled: true,
    minRoundsMode: 'soft',
    coverageGateEnabled: true,
    requiredLenses: ['coverage'],
    claimsAuditEnabled: true,
  },
  deep: {
    id: 'deep',
    label: 'Deep',
    minRounds: 4,
    maxRounds: 8,
    tokenBudget: 500_000,
    blockOnOpenItems: true,
    stallRulingEnabled: true,
    focusedPassesEnabled: true,
    minRoundsMode: 'strict',
    coverageGateEnabled: true,
    requiredLenses: ['coverage', 'premises'],
    claimsAuditEnabled: true,
  },
};

export const DEPTH_PRESET_ORDER: readonly CollabDepth[] = ['quick', 'standard', 'deep'];

export const DEFAULT_DEPTH: CollabDepth = 'standard';
export const DEFAULT_TEST_DEPTH: CollabDepth = 'quick';

export function isCollabDepth(value: unknown): value is CollabDepth {
  return value === 'quick' || value === 'standard' || value === 'deep';
}

export interface ResolvedDepthLimits {
  depth: CollabDepth;
  minRounds: number;
  maxRounds: number;
  tokenBudget: number;
  blockOnOpenItems: boolean;
  stallRulingEnabled: boolean;
  focusedPassesEnabled: boolean;
  minRoundsMode: MinRoundsMode;
  coverageGateEnabled: boolean;
  requiredLenses: FocusedPassLens[];
  claimsAuditEnabled: boolean;
}

/**
 * Clamps user/caller depth limits:
 * - minRounds in 2..10
 * - maxRounds in minRounds..10 (guaranteed >= minRounds)
 * - tokenBudget >= 0 (0 means no cap)
 */
export function clampDepthLimits(input: {
  depth?: CollabDepth | null;
  minRounds?: number | null;
  maxRounds?: number | null;
  tokenBudget?: number | null;
  focusedPassesEnabled?: boolean;
  minRoundsMode?: MinRoundsMode;
  coverageGateEnabled?: boolean;
  requiredLenses?: FocusedPassLens[];
  claimsAuditEnabled?: boolean;
}): ResolvedDepthLimits {
  const depth: CollabDepth = isCollabDepth(input.depth) ? input.depth : DEFAULT_DEPTH;
  const preset = DEPTH_PRESETS[depth];

  const rawMax =
    typeof input.maxRounds === 'number' && Number.isFinite(input.maxRounds)
      ? Math.round(input.maxRounds)
      : preset.maxRounds;
  const maxRounds = Math.min(MAX_ROUNDS_HARD_LIMIT, Math.max(MIN_ROUNDS_HARD_LIMIT, rawMax));

  const rawMin =
    typeof input.minRounds === 'number' && Number.isFinite(input.minRounds)
      ? Math.round(input.minRounds)
      : preset.minRounds;
  const minRounds = Math.min(maxRounds, Math.max(MIN_ROUNDS_HARD_LIMIT, rawMin));

  const rawBudget =
    typeof input.tokenBudget === 'number' && Number.isFinite(input.tokenBudget)
      ? Math.round(input.tokenBudget)
      : preset.tokenBudget;
  const tokenBudget = Math.max(0, rawBudget);

  const requiredLenses: FocusedPassLens[] = Array.isArray(input.requiredLenses)
    ? Array.from(new Set(input.requiredLenses))
    : typeof input.coverageGateEnabled === 'boolean'
      ? input.coverageGateEnabled
        ? ['coverage']
        : []
      : [...preset.requiredLenses];

  const coverageGateEnabled =
    typeof input.coverageGateEnabled === 'boolean'
      ? input.coverageGateEnabled
      : requiredLenses.includes('coverage');

  return {
    depth,
    minRounds,
    maxRounds,
    tokenBudget,
    blockOnOpenItems: preset.blockOnOpenItems,
    stallRulingEnabled: preset.stallRulingEnabled,
    focusedPassesEnabled:
      typeof input.focusedPassesEnabled === 'boolean'
        ? input.focusedPassesEnabled
        : preset.focusedPassesEnabled,
    minRoundsMode: input.minRoundsMode ?? preset.minRoundsMode,
    coverageGateEnabled,
    requiredLenses,
    claimsAuditEnabled:
      typeof input.claimsAuditEnabled === 'boolean'
        ? input.claimsAuditEnabled
        : preset.claimsAuditEnabled,
  };
}

/**
 * Formats the one-line description shown under the Depth selector.
 * Example: "Standard: at least 3 rounds, up to 5, up to 200,000 tokens"
 */
export function formatDepthSummary(limits: {
  depth: CollabDepth;
  minRounds: number;
  maxRounds: number;
  tokenBudget: number;
}): string {
  const label = DEPTH_PRESETS[limits.depth].label;
  const capText =
    limits.tokenBudget > 0
      ? `up to ${limits.tokenBudget.toLocaleString('en-US')} tokens`
      : 'no token cap';
  return `${label}: at least ${limits.minRounds} round${limits.minRounds === 1 ? '' : 's'}, up to ${limits.maxRounds}, ${capText}`;
}

/**
 * Non-blocking note shown under the depth selector when the user lowers
 * minRounds below the selected preset's default minimum.
 */
export function getBelowPresetMinRoundsNote(
  depth: CollabDepth,
  minRounds: number
): string | null {
  const preset = DEPTH_PRESETS[depth];
  if (minRounds < preset.minRounds) {
    return `Below the ${preset.label} preset minimum of ${preset.minRounds}: runs may end earlier.`;
  }
  return null;
}

/**
 * Returns true when cross-review and per-agent sign-off are enabled for a run depth.
 * Active only in Standard and Deep depths; Quick (and legacy runs without depth) skip it.
 */
export function isCrossReviewEnabled(depth: CollabDepth | null | undefined): boolean {
  return depth === 'standard' || depth === 'deep';
}

/**
 * Returns true when Orchestrator stall rulings are enabled for a run depth.
 * Active only in Standard and Deep depths; Quick skips stall rulings.
 */
export function isStallRulingEnabled(depth: CollabDepth | null | undefined): boolean {
  return depth === 'standard' || depth === 'deep';
}

/**
 * Returns true when automatic post-deliverable claims audit is enabled for a run depth.
 * Active only in Standard and Deep depths; Quick (and legacy runs without depth) skip auto-audit.
 */
export function isClaimsAuditEnabled(depth: CollabDepth | null | undefined): boolean {
  if (!isCollabDepth(depth)) return false;
  return DEPTH_PRESETS[depth].claimsAuditEnabled;
}

/**
 * Total tokens consumed by a collaboration run (input + output + thinking).
 */
export function totalRunTokens(
  runState: Pick<CollabRunRecord, 'tokens_in' | 'tokens_out' | 'tokens_thinking'> | null | undefined
): number {
  if (!runState) return 0;
  return (runState.tokens_in ?? 0) + (runState.tokens_out ?? 0) + (runState.tokens_thinking ?? 0);
}

const FACTUAL_RESEARCH_CUE_PATTERNS: readonly RegExp[] = [
  /\b(?:research|fact[- ]?check|evidence|citation(?:s)?|cite|open[- ]source|primary\s+source(?:s)?|public\s+domain|unclassified)\b/i,
  /\b(?:statistic(?:s|al)?|percentage(?:s)?|dataset(?:s)?|survey(?:s)?|study|studies|empirical|peer[- ]reviewed|benchmark(?:s)?)\b/i,
  /\b(?:history|historical|geopolit\w*|military|defense|defence|naval|tactic(?:s)?|treaty|treaties|policy|regulation(?:s)?)\b/i,
  /\b(?:market\s+(?:size|share|data|analysis)|revenue|forecast(?:s)?|economic|financial\s+data|industry\s+report)\b/i,
  /\b(?:documentary|explainer|report|briefing|white\s*paper|literature\s+review|journalistic|non[- ]?fiction)\b/i,
];

const CONSISTENCY_CUE_PATTERNS: readonly RegExp[] = [
  /\b(?:consistent|consistency|contradict\w*|reconcil\w*|align\s+with|must\s+match|cross[- ]reference)\b/i,
  /\b(?:budget|timeline|deadline|milestone(?:s)?|target\s+length|word\s+count|\d[\d,]*\s*(?:words?|minutes?|hours?|days?|weeks?|months?|%|usd|\$|eur))\b/i,
];

/**
 * Returns true when a brief or requirements summary looks factual/research-heavy
 * (at least 2 distinct factual/research cue groups matched), making the `claims`
 * focused pass lens worth enabling before final drafting.
 */
export function isFactualOrResearchBrief(text: string | null | undefined): boolean {
  const clean = (text ?? '').trim();
  if (!clean) return false;
  let hits = 0;
  for (const re of FACTUAL_RESEARCH_CUE_PATTERNS) {
    if (re.test(clean)) hits += 1;
    if (hits >= 2) return true;
  }
  return false;
}

/**
 * Returns true when a brief contains multiple consistency cues (numeric targets,
 * budgets, timelines, or explicit alignment requirements).
 */
export function hasConsistencyRiskBrief(text: string | null | undefined): boolean {
  const clean = (text ?? '').trim();
  if (!clean) return false;
  let hits = 0;
  for (const re of CONSISTENCY_CUE_PATTERNS) {
    if (re.test(clean)) hits += 1;
    if (hits >= 2) return true;
  }
  return false;
}

/**
 * Resolves effective required focused-pass lenses, optionally appending `claims`
 * (for factual/research briefs) and `consistency` (for briefs with numeric/alignment cues).
 * Never adds lenses in Quick depth or when `explicitOverride` is true.
 */
export function resolveEffectiveRequiredLenses(input: {
  depth: CollabDepth;
  baseLenses: readonly FocusedPassLens[];
  briefText?: string | null;
  explicitOverride?: boolean;
  autoDetectClaims?: boolean;
  autoDetectConsistency?: boolean;
}): { lenses: FocusedPassLens[]; autoAdded: FocusedPassLens[] } {
  const uniqueBase = Array.from(new Set(input.baseLenses));
  if (input.depth === 'quick' || input.explicitOverride) {
    return { lenses: uniqueBase, autoAdded: [] };
  }
  const next = [...uniqueBase];
  const autoAdded: FocusedPassLens[] = [];
  const shouldDetectClaims = input.autoDetectClaims !== false;
  if (shouldDetectClaims && !next.includes('claims') && isFactualOrResearchBrief(input.briefText)) {
    next.push('claims');
    autoAdded.push('claims');
  }
  const shouldDetectConsistency = Boolean(input.autoDetectConsistency);
  if (
    shouldDetectConsistency &&
    !next.includes('consistency') &&
    hasConsistencyRiskBrief(input.briefText)
  ) {
    next.push('consistency');
    autoAdded.push('consistency');
  }
  return { lenses: next, autoAdded };
}
