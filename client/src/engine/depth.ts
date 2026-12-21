import type { CollabDepth, CollabRunRecord } from '@/db/types';

export const COLLAB_DEPTH_SETTING_KEY = 'collab_depth';
export const MAX_ROUNDS_HARD_LIMIT = 10;

export interface DepthPreset {
  id: CollabDepth;
  label: string;
  minRounds: number;
  maxRounds: number;
  tokenBudget: number; // 0 means no cap
  blockOnOpenItems: boolean;
}

export const DEPTH_PRESETS: Record<CollabDepth, DepthPreset> = {
  quick: {
    id: 'quick',
    label: 'Quick',
    minRounds: 2,
    maxRounds: 3,
    tokenBudget: 0,
    blockOnOpenItems: false,
  },
  standard: {
    id: 'standard',
    label: 'Standard',
    minRounds: 3,
    maxRounds: 5,
    tokenBudget: 200_000,
    blockOnOpenItems: true,
  },
  deep: {
    id: 'deep',
    label: 'Deep',
    minRounds: 4,
    maxRounds: 8,
    tokenBudget: 500_000,
    blockOnOpenItems: true,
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
}

/**
 * Clamps user/caller depth limits:
 * - maxRounds in 1..10
 * - minRounds in 1..maxRounds
 * - tokenBudget >= 0 (0 means no cap)
 */
export function clampDepthLimits(input: {
  depth?: CollabDepth | null;
  minRounds?: number | null;
  maxRounds?: number | null;
  tokenBudget?: number | null;
}): ResolvedDepthLimits {
  const depth: CollabDepth = isCollabDepth(input.depth) ? input.depth : DEFAULT_DEPTH;
  const preset = DEPTH_PRESETS[depth];

  const rawMax =
    typeof input.maxRounds === 'number' && Number.isFinite(input.maxRounds)
      ? Math.round(input.maxRounds)
      : preset.maxRounds;
  const maxRounds = Math.min(MAX_ROUNDS_HARD_LIMIT, Math.max(1, rawMax));

  const rawMin =
    typeof input.minRounds === 'number' && Number.isFinite(input.minRounds)
      ? Math.round(input.minRounds)
      : preset.minRounds;
  const minRounds = Math.min(maxRounds, Math.max(1, rawMin));

  const rawBudget =
    typeof input.tokenBudget === 'number' && Number.isFinite(input.tokenBudget)
      ? Math.round(input.tokenBudget)
      : preset.tokenBudget;
  const tokenBudget = Math.max(0, rawBudget);

  return {
    depth,
    minRounds,
    maxRounds,
    tokenBudget,
    blockOnOpenItems: preset.blockOnOpenItems,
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
 * Returns true when cross-review and per-agent sign-off are enabled for a run depth.
 * Active only in Standard and Deep depths; Quick (and legacy runs without depth) skip it.
 */
export function isCrossReviewEnabled(depth: CollabDepth | null | undefined): boolean {
  return depth === 'standard' || depth === 'deep';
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
