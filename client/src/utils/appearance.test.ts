import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BACKGROUND_ANIMATION_OPTIONS,
  COLOR_SCHEME_OPTIONS,
  DEFAULT_APPEARANCE,
  EFFECT_STRENGTH_OPTIONS,
  GLASS_FINISH_OPTIONS,
  ICON_STYLE_OPTIONS,
  INTENSITY_OPTIONS,
  SPEED_OPTIONS,
  SURFACE_PRESETS,
  THEME_MODE_OPTIONS,
  detectActiveSurfacePreset,
  getIntensityMultiplier,
  getSpeedMultiplier,
  getThemeColorForScheme,
  getTiltStrengthMultiplier,
  isDefaultAppearance,
  normalizeAppearance,
  parseAppearance,
  resolveThemeMode,
  serializeAppearance,
} from './appearance.ts';

test('normalizeAppearance returns defaults for invalid or empty inputs', () => {
  assert.deepEqual(normalizeAppearance(null), DEFAULT_APPEARANCE);
  assert.deepEqual(normalizeAppearance(undefined), DEFAULT_APPEARANCE);
  assert.deepEqual(normalizeAppearance('mesh'), DEFAULT_APPEARANCE);
  assert.deepEqual(normalizeAppearance([]), DEFAULT_APPEARANCE);
  assert.deepEqual(normalizeAppearance({}), DEFAULT_APPEARANCE);
});

test('normalizeAppearance preserves valid fields and upgrades legacy partial payloads', () => {
  assert.deepEqual(
    normalizeAppearance({
      animation: 'aurora',
      intensity: 'vivid',
      speed: 'slow',
      cursorGlow: false,
    }),
    {
      ...DEFAULT_APPEARANCE,
      animation: 'aurora',
      intensity: 'vivid',
      speed: 'slow',
      cursorGlow: false,
    }
  );

  assert.deepEqual(
    normalizeAppearance({
      themeMode: 'system',
      colorScheme: 'cyber',
      iconStyle: 'scifi',
      glassFinish: 'clear',
      animation: 'constellation',
      intensity: 'subtle',
      speed: 'brisk',
      cursorGlow: false,
      cursorGlowStrength: 'strong',
      interactive: false,
      grain: true,
      tiltEnabled: false,
      tiltStrength: 'soft',
      spotlightBorders: false,
      ambientParallax: false,
      clickRipples: true,
      edgeVignette: true,
      gradientShimmer: false,
      magneticButtons: true,
      smoothTransitions: false,
      idleCalm: true,
    }),
    {
      themeMode: 'system',
      colorScheme: 'cyber',
      iconStyle: 'scifi',
      glassFinish: 'clear',
      animation: 'constellation',
      intensity: 'subtle',
      speed: 'brisk',
      cursorGlow: false,
      cursorGlowStrength: 'strong',
      interactive: false,
      grain: true,
      tiltEnabled: false,
      tiltStrength: 'soft',
      spotlightBorders: false,
      ambientParallax: false,
      clickRipples: true,
      edgeVignette: true,
      gradientShimmer: false,
      magneticButtons: true,
      smoothTransitions: false,
      idleCalm: true,
    }
  );

  assert.deepEqual(
    normalizeAppearance({
      themeMode: 'sepia',
      colorScheme: 'neon',
      iconStyle: 'clay',
      glassFinish: 'mirror',
      animation: 'bogus',
      intensity: 'balanced',
      speed: 42,
      cursorGlow: 'yes',
      interactive: 'no',
      grain: 1,
      tiltEnabled: 'off',
    }),
    {
      ...DEFAULT_APPEARANCE,
      intensity: 'balanced',
    }
  );
});

test('serializeAppearance and parseAppearance round-trip cleanly and handle malformed JSON', () => {
  const custom = {
    themeMode: 'system' as const,
    colorScheme: 'retro' as const,
    iconStyle: 'comic' as const,
    glassFinish: 'solid' as const,
    animation: 'ripples' as const,
    intensity: 'vivid' as const,
    speed: 'brisk' as const,
    cursorGlow: false,
    cursorGlowStrength: 'strong' as const,
    interactive: false,
    grain: true,
    tiltEnabled: false,
    tiltStrength: 'soft' as const,
    spotlightBorders: false,
    ambientParallax: false,
    clickRipples: true,
    edgeVignette: true,
    gradientShimmer: false,
    magneticButtons: true,
    smoothTransitions: false,
    idleCalm: true,
  };
  const encoded = serializeAppearance(custom);
  assert.deepEqual(parseAppearance(encoded), custom);
  assert.deepEqual(parseAppearance('{not-json'), DEFAULT_APPEARANCE);
  assert.deepEqual(parseAppearance(null), DEFAULT_APPEARANCE);
});

test('isDefaultAppearance detects changes across all fields', () => {
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE }), true);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, themeMode: 'system' }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, colorScheme: 'ocean' }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, iconStyle: 'comic' }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, glassFinish: 'clear' }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, animation: 'none' }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, intensity: 'subtle' }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, speed: 'slow' }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, cursorGlow: false }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, cursorGlowStrength: 'strong' }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, interactive: false }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, grain: true }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, tiltEnabled: false }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, tiltStrength: 'soft' }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, spotlightBorders: false }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, ambientParallax: false }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, clickRipples: true }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, edgeVignette: true }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, gradientShimmer: false }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, magneticButtons: true }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, smoothTransitions: false }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, idleCalm: true }), false);
});

test('surface presets and strength multipliers behave accurately', () => {
  assert.equal(detectActiveSurfacePreset(DEFAULT_APPEARANCE), 'balanced');
  assert.equal(detectActiveSurfacePreset({ ...DEFAULT_APPEARANCE, ...SURFACE_PRESETS.minimal }), 'minimal');
  assert.equal(detectActiveSurfacePreset({ ...DEFAULT_APPEARANCE, ...SURFACE_PRESETS.vivid }), 'vivid');
  assert.equal(detectActiveSurfacePreset({ ...DEFAULT_APPEARANCE, clickRipples: true }), null);
  assert.equal(EFFECT_STRENGTH_OPTIONS.length, 3);
  assert.ok(getTiltStrengthMultiplier('soft') < getTiltStrengthMultiplier('normal'));
  assert.ok(getTiltStrengthMultiplier('normal') < getTiltStrengthMultiplier('strong'));
});

test('resolveThemeMode and getThemeColorForScheme return accurate values', () => {
  assert.equal(resolveThemeMode('dark', false), 'dark');
  assert.equal(resolveThemeMode('light', true), 'light');
  assert.equal(resolveThemeMode('system', true), 'dark');
  assert.equal(resolveThemeMode('system', false), 'light');

  assert.equal(COLOR_SCHEME_OPTIONS.length, 22);
  for (const scheme of COLOR_SCHEME_OPTIONS) {
    assert.equal(getThemeColorForScheme(scheme.id, 'dark'), scheme.darkBase);
    assert.equal(getThemeColorForScheme(scheme.id, 'light'), scheme.lightBase);
    if (scheme.tones === 4) {
      assert.ok(scheme.darkAccent2 && scheme.lightAccent2);
    }
  }
});

test('appearance option catalogs expose unique IDs and positive multipliers', () => {
  assert.equal(
    new Set(THEME_MODE_OPTIONS.map((o) => o.id)).size,
    THEME_MODE_OPTIONS.length
  );
  assert.equal(
    new Set(COLOR_SCHEME_OPTIONS.map((o) => o.id)).size,
    COLOR_SCHEME_OPTIONS.length
  );
  assert.equal(
    new Set(ICON_STYLE_OPTIONS.map((o) => o.id)).size,
    ICON_STYLE_OPTIONS.length
  );
  assert.equal(ICON_STYLE_OPTIONS.length, 8);
  assert.equal(
    new Set(GLASS_FINISH_OPTIONS.map((o) => o.id)).size,
    GLASS_FINISH_OPTIONS.length
  );
  assert.equal(
    new Set(BACKGROUND_ANIMATION_OPTIONS.map((o) => o.id)).size,
    BACKGROUND_ANIMATION_OPTIONS.length
  );
  assert.equal(BACKGROUND_ANIMATION_OPTIONS.length, 17);
  assert.equal(
    new Set(INTENSITY_OPTIONS.map((o) => o.id)).size,
    INTENSITY_OPTIONS.length
  );
  assert.equal(
    new Set(SPEED_OPTIONS.map((o) => o.id)).size,
    SPEED_OPTIONS.length
  );
  assert.ok(getIntensityMultiplier('subtle') < getIntensityMultiplier('balanced'));
  assert.ok(getIntensityMultiplier('balanced') < getIntensityMultiplier('vivid'));
  assert.ok(getSpeedMultiplier('slow') < getSpeedMultiplier('normal'));
  assert.ok(getSpeedMultiplier('normal') < getSpeedMultiplier('brisk'));
});
