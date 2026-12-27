export type BackgroundAnimationStyle =
  | 'none'
  | 'mesh'
  | 'rings'
  | 'circles'
  | 'waves'
  | 'grid';

export type AnimationIntensity = 'subtle' | 'balanced' | 'vivid';

export type AnimationSpeed = 'slow' | 'normal' | 'brisk';

export interface AppearanceSettings {
  animation: BackgroundAnimationStyle;
  intensity: AnimationIntensity;
  speed: AnimationSpeed;
  cursorGlow: boolean;
}

export const APPEARANCE_STORAGE_KEY = 'conclave_appearance';

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  animation: 'mesh',
  intensity: 'balanced',
  speed: 'normal',
  cursorGlow: true,
};

export const BACKGROUND_ANIMATION_OPTIONS: ReadonlyArray<{
  id: BackgroundAnimationStyle;
  label: string;
  description: string;
}> = [
  { id: 'none', label: 'Off', description: 'Clean static backdrop' },
  { id: 'mesh', label: 'Mesh', description: 'Drifting soft gradients' },
  { id: 'rings', label: 'Rings', description: 'Expanding orbital arcs' },
  { id: 'circles', label: 'Circles', description: 'Floating translucent bokeh' },
  { id: 'waves', label: 'Waves', description: 'Flowing contour ribbons' },
  { id: 'grid', label: 'Grid', description: 'Pulsing dot matrix' },
];

export const INTENSITY_OPTIONS: ReadonlyArray<{
  id: AnimationIntensity;
  label: string;
  multiplier: number;
}> = [
  { id: 'subtle', label: 'Subtle', multiplier: 0.72 },
  { id: 'balanced', label: 'Balanced', multiplier: 1.08 },
  { id: 'vivid', label: 'Vivid', multiplier: 1.52 },
];

export const SPEED_OPTIONS: ReadonlyArray<{
  id: AnimationSpeed;
  label: string;
  multiplier: number;
}> = [
  { id: 'slow', label: 'Slow', multiplier: 0.55 },
  { id: 'normal', label: 'Normal', multiplier: 1 },
  { id: 'brisk', label: 'Brisk', multiplier: 1.75 },
];

const VALID_ANIMATIONS = new Set<BackgroundAnimationStyle>(
  BACKGROUND_ANIMATION_OPTIONS.map((o) => o.id)
);
const VALID_INTENSITIES = new Set<AnimationIntensity>(
  INTENSITY_OPTIONS.map((o) => o.id)
);
const VALID_SPEEDS = new Set<AnimationSpeed>(SPEED_OPTIONS.map((o) => o.id));

export function getIntensityMultiplier(intensity: AnimationIntensity): number {
  return INTENSITY_OPTIONS.find((o) => o.id === intensity)?.multiplier ?? 1.08;
}

export function getSpeedMultiplier(speed: AnimationSpeed): number {
  return SPEED_OPTIONS.find((o) => o.id === speed)?.multiplier ?? 1;
}

export function normalizeAppearance(raw: unknown): AppearanceSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_APPEARANCE };
  }
  const obj = raw as Record<string, unknown>;
  const animation =
    typeof obj.animation === 'string' &&
    VALID_ANIMATIONS.has(obj.animation as BackgroundAnimationStyle)
      ? (obj.animation as BackgroundAnimationStyle)
      : DEFAULT_APPEARANCE.animation;
  const intensity =
    typeof obj.intensity === 'string' &&
    VALID_INTENSITIES.has(obj.intensity as AnimationIntensity)
      ? (obj.intensity as AnimationIntensity)
      : DEFAULT_APPEARANCE.intensity;
  const speed =
    typeof obj.speed === 'string' && VALID_SPEEDS.has(obj.speed as AnimationSpeed)
      ? (obj.speed as AnimationSpeed)
      : DEFAULT_APPEARANCE.speed;
  const cursorGlow =
    typeof obj.cursorGlow === 'boolean'
      ? obj.cursorGlow
      : DEFAULT_APPEARANCE.cursorGlow;

  return { animation, intensity, speed, cursorGlow };
}

export function isDefaultAppearance(settings: AppearanceSettings): boolean {
  return (
    settings.animation === DEFAULT_APPEARANCE.animation &&
    settings.intensity === DEFAULT_APPEARANCE.intensity &&
    settings.speed === DEFAULT_APPEARANCE.speed &&
    settings.cursorGlow === DEFAULT_APPEARANCE.cursorGlow
  );
}

export function serializeAppearance(settings: AppearanceSettings): string {
  return JSON.stringify(normalizeAppearance(settings));
}

export function parseAppearance(raw: string | null | undefined): AppearanceSettings {
  if (!raw || typeof raw !== 'string') {
    return { ...DEFAULT_APPEARANCE };
  }
  try {
    return normalizeAppearance(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

export function loadAppearanceFromStorage(): AppearanceSettings {
  if (typeof window === 'undefined') {
    return { ...DEFAULT_APPEARANCE };
  }
  try {
    return parseAppearance(window.localStorage.getItem(APPEARANCE_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

export function saveAppearanceToStorage(settings: AppearanceSettings): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(APPEARANCE_STORAGE_KEY, serializeAppearance(settings));
  } catch {
    // Ignore storage quota or privacy mode errors; Dexie remains the primary store.
  }
}
