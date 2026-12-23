import type { CollabDepth, CollabRunRecord, FocusedPassLens, MinRoundsMode } from '@/db/types';

export const COLLAB_DEPTH_SETTING_KEY = 'collab_depth';
export const MAX_ROUNDS_HARD_LIMIT = 10;
export const MIN_ROUNDS_HARD_LIMIT = 2;
export const ENGINE_RULES_VERSION = 13;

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
      ? `up to ${limits.tokenBudget.toLocaleString()} tokens`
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
