export const STILL_WORKING_DELAY_MS = 10_000;

export function shouldShowSecondaryStillWorking(
  active: boolean,
  elapsedMs: number,
  delayMs: number = STILL_WORKING_DELAY_MS
): boolean {
  if (!active || !Number.isFinite(elapsedMs) || elapsedMs < delayMs) return false;
  return true;
}

export function formatStillWorkingLabel(
  elapsedMs: number,
  delayMs: number = STILL_WORKING_DELAY_MS
): string | null {
  if (!shouldShowSecondaryStillWorking(true, elapsedMs, delayMs)) return null;
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000));
  if (seconds < 60) return `Still working... (${seconds}s)`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return `Still working... (${mins}m ${rem}s)`;
}

export function getSpinnerMotionMode(prefersReducedMotion: boolean): 'spin' | 'pulse' {
  return prefersReducedMotion ? 'pulse' : 'spin';
}

export function getLoadingButtonAttrs(options: {
  loading: boolean;
  disabled?: boolean;
}): {
  disabled: boolean;
  'aria-busy'?: true;
} {
  return {
    disabled: Boolean(options.disabled) || options.loading,
    ...(options.loading ? { 'aria-busy': true } : {}),
  };
}
