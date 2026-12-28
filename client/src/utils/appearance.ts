export type ThemeMode = 'system' | 'dark' | 'light';

export type ResolvedTheme = 'dark' | 'light';

export type ColorSchemeId =
  | 'default'
  | 'ocean'
  | 'ember'
  | 'forest'
  | 'plum'
  | 'graphite'
  | 'cyber'
  | 'sunset'
  | 'amber'
  | 'rose'
  | 'nord'
  | 'retro'
  | 'patina'
  | 'saffron'
  | 'moss'
  | 'cobalt'
  | 'jade'
  | 'opal'
  | 'solar'
  | 'boreal'
  | 'synthwave'
  | 'botanical';

export type IconStyleId =
  | 'default'
  | 'minimal'
  | 'bold'
  | 'duotone'
  | 'comic'
  | 'scifi'
  | 'sketch'
  | 'pixel';

export type GlassFinish = 'clear' | 'frosted' | 'solid';

export type BackgroundAnimationStyle =
  | 'none'
  | 'mesh'
  | 'rings'
  | 'circles'
  | 'waves'
  | 'grid'
  | 'aurora'
  | 'constellation'
  | 'ripples'
  | 'topography'
  | 'nebula'
  | 'caustics'
  | 'fireflies'
  | 'ribbons'
  | 'isogrid'
  | 'raindrops'
  | 'orbits';

export type AnimationIntensity = 'subtle' | 'balanced' | 'vivid';

export type AnimationSpeed = 'slow' | 'normal' | 'brisk';

export type EffectStrength = 'soft' | 'normal' | 'strong';

export type SurfacePresetId = 'minimal' | 'balanced' | 'vivid';

export interface AppearanceSettings {
  themeMode: ThemeMode;
  colorScheme: ColorSchemeId;
  iconStyle: IconStyleId;
  glassFinish: GlassFinish;
  animation: BackgroundAnimationStyle;
  intensity: AnimationIntensity;
  speed: AnimationSpeed;
  cursorGlow: boolean;
  cursorGlowStrength: EffectStrength;
  interactive: boolean;
  grain: boolean;
  tiltEnabled: boolean;
  tiltStrength: EffectStrength;
  spotlightBorders: boolean;
  ambientParallax: boolean;
  clickRipples: boolean;
  edgeVignette: boolean;
  gradientShimmer: boolean;
  magneticButtons: boolean;
  smoothTransitions: boolean;
  idleCalm: boolean;
}

export const APPEARANCE_STORAGE_KEY = 'conclave_appearance';

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  themeMode: 'dark',
  colorScheme: 'default',
  iconStyle: 'default',
  glassFinish: 'frosted',
  animation: 'mesh',
  intensity: 'balanced',
  speed: 'normal',
  cursorGlow: true,
  cursorGlowStrength: 'normal',
  interactive: true,
  grain: false,
  tiltEnabled: true,
  tiltStrength: 'normal',
  spotlightBorders: true,
  ambientParallax: true,
  clickRipples: false,
  edgeVignette: false,
  gradientShimmer: true,
  magneticButtons: false,
  smoothTransitions: true,
  idleCalm: false,
};

export const THEME_MODE_OPTIONS: ReadonlyArray<{
  id: ThemeMode;
  label: string;
}> = [
  { id: 'system', label: 'System' },
  { id: 'dark', label: 'Dark' },
  { id: 'light', label: 'Light' },
];

export const COLOR_SCHEME_OPTIONS: ReadonlyArray<{
  id: ColorSchemeId;
  label: string;
  description: string;
  darkBase: string;
  darkAccent: string;
  darkAccent2?: string;
  darkGlow: string;
  lightBase: string;
  lightAccent: string;
  lightAccent2?: string;
  lightGlow: string;
  tones?: 3 | 4;
}> = [
  {
    id: 'default',
    label: 'Coastal',
    description: 'Slate navy & warm sage',
    darkBase: '#1b2735',
    darkAccent: '#466978',
    darkGlow: '#c8d9e6',
    lightBase: '#e5dbd0',
    lightAccent: '#697254',
    lightGlow: '#a7ad89',
  },
  {
    id: 'ocean',
    label: 'Ocean',
    description: 'Deep lagoon & sea salt',
    darkBase: '#0e1d2a',
    darkAccent: '#2c718c',
    darkGlow: '#b4e0ef',
    lightBase: '#e1ecf0',
    lightAccent: '#25647d',
    lightGlow: '#88bccd',
  },
  {
    id: 'ember',
    label: 'Ember',
    description: 'Espresso & terracotta',
    darkBase: '#211714',
    darkAccent: '#9c593e',
    darkGlow: '#e8c6b0',
    lightBase: '#efe4da',
    lightAccent: '#8a4b32',
    lightGlow: '#c9987a',
  },
  {
    id: 'forest',
    label: 'Forest',
    description: 'Pine canopy & eucalyptus',
    darkBase: '#13201a',
    darkAccent: '#3e6d56',
    darkGlow: '#bfe0ce',
    lightBase: '#e1e9e2',
    lightAccent: '#35614b',
    lightGlow: '#8fb59f',
  },
  {
    id: 'plum',
    label: 'Plum',
    description: 'Evening dusk & lilac mist',
    darkBase: '#1d1626',
    darkAccent: '#6e4f8a',
    darkGlow: '#dcccef',
    lightBase: '#ece5f0',
    lightAccent: '#5d4177',
    lightGlow: '#b098c5',
  },
  {
    id: 'graphite',
    label: 'Graphite',
    description: 'Obsidian & quiet stone',
    darkBase: '#17191d',
    darkAccent: '#545c6a',
    darkGlow: '#d0d5dd',
    lightBase: '#e8e8e6',
    lightAccent: '#454b54',
    lightGlow: '#a6adb6',
  },
  {
    id: 'cyber',
    label: 'Cyber',
    description: 'Midnight blue & electric cyan',
    darkBase: '#0b1222',
    darkAccent: '#0d8fae',
    darkGlow: '#7eefff',
    lightBase: '#e2f1f6',
    lightAccent: '#0b718c',
    lightGlow: '#5cc8dc',
  },
  {
    id: 'sunset',
    label: 'Sunset',
    description: 'Twilight plum & coral gold',
    darkBase: '#251422',
    darkAccent: '#c45364',
    darkGlow: '#ffd0aa',
    lightBase: '#f7e8e2',
    lightAccent: '#a83c4e',
    lightGlow: '#eb9f80',
  },
  {
    id: 'amber',
    label: 'Amber',
    description: 'Deep bronze & warm honey',
    darkBase: '#1f1910',
    darkAccent: '#aa7722',
    darkGlow: '#f5d996',
    lightBase: '#f4ece0',
    lightAccent: '#8a5d10',
    lightGlow: '#dcb568',
  },
  {
    id: 'rose',
    label: 'Rose',
    description: 'Velvet mulberry & quartz',
    darkBase: '#23151d',
    darkAccent: '#a14c6e',
    darkGlow: '#f2c8d8',
    lightBase: '#f4e7ec',
    lightAccent: '#853858',
    lightGlow: '#d99fb6',
  },
  {
    id: 'nord',
    label: 'Arctic',
    description: 'Frost slate & glacier blue',
    darkBase: '#141b24',
    darkAccent: '#587ca6',
    darkGlow: '#d7e5f2',
    lightBase: '#e8eef4',
    lightAccent: '#3d608a',
    lightGlow: '#a2bdd9',
  },
  {
    id: 'retro',
    label: 'Arcade',
    description: 'Synth violet & bright mint',
    darkBase: '#170f29',
    darkAccent: '#8b3dd9',
    darkGlow: '#6ee7d8',
    lightBase: '#efe9f7',
    lightAccent: '#6929b8',
    lightGlow: '#3cb3a5',
  },
  // Triple-tone palettes
  {
    id: 'patina',
    label: 'Patina',
    description: 'Verdigris teal & burnished copper',
    darkBase: '#131c1a',
    darkAccent: '#2d8c82',
    darkGlow: '#c97848',
    lightBase: '#e4eeec',
    lightAccent: '#1f7068',
    lightGlow: '#b86435',
    tones: 3,
  },
  {
    id: 'saffron',
    label: 'Saffron Dusk',
    description: 'Indigo night, saffron & rosewood',
    darkBase: '#151426',
    darkAccent: '#d9922b',
    darkGlow: '#c85e76',
    lightBase: '#f4eee5',
    lightAccent: '#b57414',
    lightGlow: '#a8475d',
    tones: 3,
  },
  {
    id: 'moss',
    label: 'Moss & Clay',
    description: 'Warm peat, lichen sage & clay',
    darkBase: '#1a1d17',
    darkAccent: '#5f8a62',
    darkGlow: '#c06e4d',
    lightBase: '#ebe8df',
    lightAccent: '#466e49',
    lightGlow: '#a6573a',
    tones: 3,
  },
  {
    id: 'cobalt',
    label: 'Cobalt & Ochre',
    description: 'Ink navy, cobalt & ochre gold',
    darkBase: '#101829',
    darkAccent: '#2f68c4',
    darkGlow: '#dfb15b',
    lightBase: '#e6ecf4',
    lightAccent: '#2352a3',
    lightGlow: '#bd8c2e',
    tones: 3,
  },
  {
    id: 'jade',
    label: 'Jade & Coral',
    description: 'Lagoon slate, jade & soft coral',
    darkBase: '#0f1f1e',
    darkAccent: '#2d9b83',
    darkGlow: '#e07b6e',
    lightBase: '#e3f0ed',
    lightAccent: '#1d7d68',
    lightGlow: '#c25d50',
    tones: 3,
  },
  // Quad-tone palettes
  {
    id: 'opal',
    label: 'Prismatic',
    description: 'Cyan, iris violet & warm peach',
    darkBase: '#121420',
    darkAccent: '#28b8d5',
    darkAccent2: '#8557d6',
    darkGlow: '#f2a88d',
    lightBase: '#ebeef5',
    lightAccent: '#148ca6',
    lightAccent2: '#6b3fb8',
    lightGlow: '#d17b5c',
    tones: 4,
  },
  {
    id: 'solar',
    label: 'Solar Flare',
    description: 'Crimson, tangerine & sunlit gold',
    darkBase: '#1d1118',
    darkAccent: '#c23c58',
    darkAccent2: '#e07438',
    darkGlow: '#f2ca6b',
    lightBase: '#f7ece6',
    lightAccent: '#a32944',
    lightAccent2: '#c45b20',
    lightGlow: '#c99824',
    tones: 4,
  },
  {
    id: 'boreal',
    label: 'Boreal',
    description: 'Glacier blue, emerald & lavender',
    darkBase: '#0e1722',
    darkAccent: '#3e8cc7',
    darkAccent2: '#2eb88a',
    darkGlow: '#b49ef0',
    lightBase: '#e6eff5',
    lightAccent: '#286fa6',
    lightAccent2: '#1f8f69',
    lightGlow: '#7b63bf',
    tones: 4,
  },
  {
    id: 'synthwave',
    label: 'Synthwave',
    description: 'Hot magenta, cyan & acid amber',
    darkBase: '#140d24',
    darkAccent: '#d93e9a',
    darkAccent2: '#29c7e6',
    darkGlow: '#f5b841',
    lightBase: '#f3eaf6',
    lightAccent: '#b02477',
    lightAccent2: '#138ba3',
    lightGlow: '#c48612',
    tones: 4,
  },
  {
    id: 'botanical',
    label: 'Botanical',
    description: 'Chartreuse, blossom & warm cream',
    darkBase: '#121d16',
    darkAccent: '#6ea84f',
    darkAccent2: '#d9849b',
    darkGlow: '#efe0c6',
    lightBase: '#edf0e6',
    lightAccent: '#4f8234',
    lightAccent2: '#b35c75',
    lightGlow: '#a88c5e',
    tones: 4,
  },
];

export const ICON_STYLE_OPTIONS: ReadonlyArray<{
  id: IconStyleId;
  label: string;
  description: string;
}> = [
  { id: 'default', label: 'Classic', description: 'Clean rounded Lucide lines' },
  { id: 'minimal', label: 'Minimal', description: 'Ultra-thin fine-line art' },
  { id: 'bold', label: 'Solid', description: 'Bold filled silhouettes' },
  { id: 'duotone', label: 'Duotone', description: 'Two-tone layered fills' },
  { id: 'comic', label: 'Comic', description: 'Inked sticker pop art' },
  { id: 'scifi', label: 'Sci-Fi', description: 'HUD brackets & glow' },
  { id: 'sketch', label: 'Sketch', description: 'Hand-drawn wobbly ink' },
  { id: 'pixel', label: 'Retro', description: 'Real 8-bit pixel art' },
];

export const GLASS_FINISH_OPTIONS: ReadonlyArray<{
  id: GlassFinish;
  label: string;
}> = [
  { id: 'clear', label: 'Clear' },
  { id: 'frosted', label: 'Frosted' },
  { id: 'solid', label: 'Solid' },
];

export const BACKGROUND_ANIMATION_OPTIONS: ReadonlyArray<{
  id: BackgroundAnimationStyle;
  label: string;
  description: string;
}> = [
  { id: 'none', label: 'Off', description: 'Clean static backdrop' },
  { id: 'mesh', label: 'Mesh', description: 'Drifting soft gradients' },
  { id: 'aurora', label: 'Aurora', description: 'Flowing light curtains' },
  { id: 'rings', label: 'Rings', description: 'Expanding orbital arcs' },
  { id: 'circles', label: 'Circles', description: 'Floating translucent bokeh' },
  { id: 'waves', label: 'Waves', description: 'Flowing contour ribbons' },
  { id: 'grid', label: 'Grid', description: 'Pulsing dot matrix' },
  { id: 'constellation', label: 'Constellation', description: 'Linked drifting nodes' },
  { id: 'ripples', label: 'Ripples', description: 'Expanding water rings' },
  { id: 'topography', label: 'Topography', description: 'Morphing elevation contours' },
  { id: 'nebula', label: 'Nebula', description: 'Layered clouds & starlight' },
  { id: 'caustics', label: 'Caustics', description: 'Shimmering light webs' },
  { id: 'fireflies', label: 'Fireflies', description: 'Bioluminescent drifting motes' },
  { id: 'ribbons', label: 'Silk Ribbons', description: 'Weaving translucent satin bands' },
  { id: 'isogrid', label: 'Iso-Grid', description: 'Isometric lattice light pulses' },
  { id: 'raindrops', label: 'Bokeh Glass', description: 'Falling soft glass orbs' },
  { id: 'orbits', label: 'Astrolabe', description: 'Tilted elliptical orbital rings' },
];

export const INTENSITY_OPTIONS: ReadonlyArray<{
  id: AnimationIntensity;
  label: string;
  multiplier: number;
}> = [
  { id: 'subtle', label: 'Subtle', multiplier: 0.5 },
  { id: 'balanced', label: 'Balanced', multiplier: 1.05 },
  { id: 'vivid', label: 'Vivid', multiplier: 1.85 },
];

export const SPEED_OPTIONS: ReadonlyArray<{
  id: AnimationSpeed;
  label: string;
  multiplier: number;
}> = [
  { id: 'slow', label: 'Slow', multiplier: 0.42 },
  { id: 'normal', label: 'Normal', multiplier: 1 },
  { id: 'brisk', label: 'Brisk', multiplier: 2.4 },
];

export const EFFECT_STRENGTH_OPTIONS: ReadonlyArray<{
  id: EffectStrength;
  label: string;
}> = [
  { id: 'soft', label: 'Soft' },
  { id: 'normal', label: 'Normal' },
  { id: 'strong', label: 'Strong' },
];

export type SurfaceEffectKeys = Pick<
  AppearanceSettings,
  | 'cursorGlow'
  | 'cursorGlowStrength'
  | 'interactive'
  | 'grain'
  | 'tiltEnabled'
  | 'tiltStrength'
  | 'spotlightBorders'
  | 'ambientParallax'
  | 'clickRipples'
  | 'edgeVignette'
  | 'gradientShimmer'
  | 'magneticButtons'
  | 'smoothTransitions'
  | 'idleCalm'
>;

export const SURFACE_PRESETS: Record<SurfacePresetId, SurfaceEffectKeys> = {
  minimal: {
    cursorGlow: false,
    cursorGlowStrength: 'soft',
    interactive: false,
    grain: false,
    tiltEnabled: false,
    tiltStrength: 'soft',
    spotlightBorders: false,
    ambientParallax: false,
    clickRipples: false,
    edgeVignette: false,
    gradientShimmer: false,
    magneticButtons: false,
    smoothTransitions: false,
    idleCalm: true,
  },
  balanced: {
    cursorGlow: true,
    cursorGlowStrength: 'normal',
    interactive: true,
    grain: false,
    tiltEnabled: true,
    tiltStrength: 'normal',
    spotlightBorders: true,
    ambientParallax: true,
    clickRipples: false,
    edgeVignette: false,
    gradientShimmer: true,
    magneticButtons: false,
    smoothTransitions: true,
    idleCalm: false,
  },
  vivid: {
    cursorGlow: true,
    cursorGlowStrength: 'strong',
    interactive: true,
    grain: true,
    tiltEnabled: true,
    tiltStrength: 'strong',
    spotlightBorders: true,
    ambientParallax: true,
    clickRipples: true,
    edgeVignette: true,
    gradientShimmer: true,
    magneticButtons: true,
    smoothTransitions: true,
    idleCalm: false,
  },
};

export const SURFACE_PRESET_OPTIONS: ReadonlyArray<{
  id: SurfacePresetId;
  label: string;
}> = [
  { id: 'minimal', label: 'Minimal' },
  { id: 'balanced', label: 'Balanced' },
  { id: 'vivid', label: 'Vivid' },
];

export function detectActiveSurfacePreset(
  settings: AppearanceSettings
): SurfacePresetId | null {
  for (const id of ['minimal', 'balanced', 'vivid'] as const) {
    const preset = SURFACE_PRESETS[id];
    const matches = (Object.keys(preset) as Array<keyof SurfaceEffectKeys>).every(
      (k) => settings[k] === preset[k]
    );
    if (matches) return id;
  }
  return null;
}

export function getTiltStrengthMultiplier(strength: EffectStrength): number {
  if (strength === 'soft') return 0.55;
  if (strength === 'strong') return 1.45;
  return 1;
}

const VALID_THEME_MODES = new Set<ThemeMode>(THEME_MODE_OPTIONS.map((o) => o.id));
const VALID_COLOR_SCHEMES = new Set<ColorSchemeId>(
  COLOR_SCHEME_OPTIONS.map((o) => o.id)
);
const VALID_ICON_STYLES = new Set<IconStyleId>(
  ICON_STYLE_OPTIONS.map((o) => o.id)
);
const VALID_GLASS_FINISHES = new Set<GlassFinish>(
  GLASS_FINISH_OPTIONS.map((o) => o.id)
);
const VALID_ANIMATIONS = new Set<BackgroundAnimationStyle>(
  BACKGROUND_ANIMATION_OPTIONS.map((o) => o.id)
);
const VALID_INTENSITIES = new Set<AnimationIntensity>(
  INTENSITY_OPTIONS.map((o) => o.id)
);
const VALID_SPEEDS = new Set<AnimationSpeed>(SPEED_OPTIONS.map((o) => o.id));
const VALID_STRENGTHS = new Set<EffectStrength>(
  EFFECT_STRENGTH_OPTIONS.map((o) => o.id)
);

export function getIntensityMultiplier(intensity: AnimationIntensity): number {
  return INTENSITY_OPTIONS.find((o) => o.id === intensity)?.multiplier ?? 1.05;
}

export function getSpeedMultiplier(speed: AnimationSpeed): number {
  return SPEED_OPTIONS.find((o) => o.id === speed)?.multiplier ?? 1;
}

export function getThemeColorForScheme(
  scheme: ColorSchemeId,
  theme: ResolvedTheme
): string {
  const entry =
    COLOR_SCHEME_OPTIONS.find((o) => o.id === scheme) ?? COLOR_SCHEME_OPTIONS[0];
  return theme === 'dark' ? entry.darkBase : entry.lightBase;
}

export function resolveThemeMode(
  mode: ThemeMode,
  systemPrefersDark: boolean
): ResolvedTheme {
  if (mode === 'system') return systemPrefersDark ? 'dark' : 'light';
  return mode;
}

export function normalizeAppearance(raw: unknown): AppearanceSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_APPEARANCE };
  }
  const obj = raw as Record<string, unknown>;
  const themeMode =
    typeof obj.themeMode === 'string' &&
    VALID_THEME_MODES.has(obj.themeMode as ThemeMode)
      ? (obj.themeMode as ThemeMode)
      : DEFAULT_APPEARANCE.themeMode;
  const colorScheme =
    typeof obj.colorScheme === 'string' &&
    VALID_COLOR_SCHEMES.has(obj.colorScheme as ColorSchemeId)
      ? (obj.colorScheme as ColorSchemeId)
      : DEFAULT_APPEARANCE.colorScheme;
  const iconStyle =
    typeof obj.iconStyle === 'string' &&
    VALID_ICON_STYLES.has(obj.iconStyle as IconStyleId)
      ? (obj.iconStyle as IconStyleId)
      : DEFAULT_APPEARANCE.iconStyle;
  const glassFinish =
    typeof obj.glassFinish === 'string' &&
    VALID_GLASS_FINISHES.has(obj.glassFinish as GlassFinish)
      ? (obj.glassFinish as GlassFinish)
      : DEFAULT_APPEARANCE.glassFinish;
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
  const cursorGlowStrength =
    typeof obj.cursorGlowStrength === 'string' &&
    VALID_STRENGTHS.has(obj.cursorGlowStrength as EffectStrength)
      ? (obj.cursorGlowStrength as EffectStrength)
      : DEFAULT_APPEARANCE.cursorGlowStrength;
  const interactive =
    typeof obj.interactive === 'boolean'
      ? obj.interactive
      : DEFAULT_APPEARANCE.interactive;
  const grain =
    typeof obj.grain === 'boolean' ? obj.grain : DEFAULT_APPEARANCE.grain;
  const tiltEnabled =
    typeof obj.tiltEnabled === 'boolean'
      ? obj.tiltEnabled
      : DEFAULT_APPEARANCE.tiltEnabled;
  const tiltStrength =
    typeof obj.tiltStrength === 'string' &&
    VALID_STRENGTHS.has(obj.tiltStrength as EffectStrength)
      ? (obj.tiltStrength as EffectStrength)
      : DEFAULT_APPEARANCE.tiltStrength;
  const spotlightBorders =
    typeof obj.spotlightBorders === 'boolean'
      ? obj.spotlightBorders
      : DEFAULT_APPEARANCE.spotlightBorders;
  const ambientParallax =
    typeof obj.ambientParallax === 'boolean'
      ? obj.ambientParallax
      : DEFAULT_APPEARANCE.ambientParallax;
  const clickRipples =
    typeof obj.clickRipples === 'boolean'
      ? obj.clickRipples
      : DEFAULT_APPEARANCE.clickRipples;
  const edgeVignette =
    typeof obj.edgeVignette === 'boolean'
      ? obj.edgeVignette
      : DEFAULT_APPEARANCE.edgeVignette;
  const gradientShimmer =
    typeof obj.gradientShimmer === 'boolean'
      ? obj.gradientShimmer
      : DEFAULT_APPEARANCE.gradientShimmer;
  const magneticButtons =
    typeof obj.magneticButtons === 'boolean'
      ? obj.magneticButtons
      : DEFAULT_APPEARANCE.magneticButtons;
  const smoothTransitions =
    typeof obj.smoothTransitions === 'boolean'
      ? obj.smoothTransitions
      : DEFAULT_APPEARANCE.smoothTransitions;
  const idleCalm =
    typeof obj.idleCalm === 'boolean'
      ? obj.idleCalm
      : DEFAULT_APPEARANCE.idleCalm;

  return {
    themeMode,
    colorScheme,
    iconStyle,
    glassFinish,
    animation,
    intensity,
    speed,
    cursorGlow,
    cursorGlowStrength,
    interactive,
    grain,
    tiltEnabled,
    tiltStrength,
    spotlightBorders,
    ambientParallax,
    clickRipples,
    edgeVignette,
    gradientShimmer,
    magneticButtons,
    smoothTransitions,
    idleCalm,
  };
}

export function isDefaultAppearance(settings: AppearanceSettings): boolean {
  return (
    settings.themeMode === DEFAULT_APPEARANCE.themeMode &&
    settings.colorScheme === DEFAULT_APPEARANCE.colorScheme &&
    settings.iconStyle === DEFAULT_APPEARANCE.iconStyle &&
    settings.glassFinish === DEFAULT_APPEARANCE.glassFinish &&
    settings.animation === DEFAULT_APPEARANCE.animation &&
    settings.intensity === DEFAULT_APPEARANCE.intensity &&
    settings.speed === DEFAULT_APPEARANCE.speed &&
    settings.cursorGlow === DEFAULT_APPEARANCE.cursorGlow &&
    settings.cursorGlowStrength === DEFAULT_APPEARANCE.cursorGlowStrength &&
    settings.interactive === DEFAULT_APPEARANCE.interactive &&
    settings.grain === DEFAULT_APPEARANCE.grain &&
    settings.tiltEnabled === DEFAULT_APPEARANCE.tiltEnabled &&
    settings.tiltStrength === DEFAULT_APPEARANCE.tiltStrength &&
    settings.spotlightBorders === DEFAULT_APPEARANCE.spotlightBorders &&
    settings.ambientParallax === DEFAULT_APPEARANCE.ambientParallax &&
    settings.clickRipples === DEFAULT_APPEARANCE.clickRipples &&
    settings.edgeVignette === DEFAULT_APPEARANCE.edgeVignette &&
    settings.gradientShimmer === DEFAULT_APPEARANCE.gradientShimmer &&
    settings.magneticButtons === DEFAULT_APPEARANCE.magneticButtons &&
    settings.smoothTransitions === DEFAULT_APPEARANCE.smoothTransitions &&
    settings.idleCalm === DEFAULT_APPEARANCE.idleCalm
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
