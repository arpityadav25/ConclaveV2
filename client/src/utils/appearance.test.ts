import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BACKGROUND_ANIMATION_OPTIONS,
  DEFAULT_APPEARANCE,
  INTENSITY_OPTIONS,
  SPEED_OPTIONS,
  getIntensityMultiplier,
  getSpeedMultiplier,
  isDefaultAppearance,
  normalizeAppearance,
  parseAppearance,
  serializeAppearance,
} from './appearance.ts';

test('normalizeAppearance returns defaults for invalid or empty inputs', () => {
  assert.deepEqual(normalizeAppearance(null), DEFAULT_APPEARANCE);
  assert.deepEqual(normalizeAppearance(undefined), DEFAULT_APPEARANCE);
  assert.deepEqual(normalizeAppearance('mesh'), DEFAULT_APPEARANCE);
  assert.deepEqual(normalizeAppearance([]), DEFAULT_APPEARANCE);
  assert.deepEqual(normalizeAppearance({}), DEFAULT_APPEARANCE);
});

test('normalizeAppearance preserves valid fields and falls back only on invalid ones', () => {
  assert.deepEqual(
    normalizeAppearance({
      animation: 'rings',
      intensity: 'vivid',
      speed: 'slow',
      cursorGlow: false,
    }),
    {
      animation: 'rings',
      intensity: 'vivid',
      speed: 'slow',
      cursorGlow: false,
    }
  );

  assert.deepEqual(
    normalizeAppearance({
      animation: 'bogus',
      intensity: 'balanced',
      speed: 42,
      cursorGlow: 'yes',
    }),
    {
      animation: DEFAULT_APPEARANCE.animation,
      intensity: 'balanced',
      speed: DEFAULT_APPEARANCE.speed,
      cursorGlow: DEFAULT_APPEARANCE.cursorGlow,
    }
  );
});

test('serializeAppearance and parseAppearance round-trip cleanly and handle malformed JSON', () => {
  const custom = {
    animation: 'circles' as const,
    intensity: 'vivid' as const,
    speed: 'brisk' as const,
    cursorGlow: false,
  };
  const encoded = serializeAppearance(custom);
  assert.deepEqual(parseAppearance(encoded), custom);
  assert.deepEqual(parseAppearance('{not-json'), DEFAULT_APPEARANCE);
  assert.deepEqual(parseAppearance(null), DEFAULT_APPEARANCE);
});

test('isDefaultAppearance detects changes accurately', () => {
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE }), true);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, animation: 'none' }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, intensity: 'subtle' }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, speed: 'slow' }), false);
  assert.equal(isDefaultAppearance({ ...DEFAULT_APPEARANCE, cursorGlow: false }), false);
});

test('appearance option catalogs expose unique IDs and positive multipliers', () => {
  assert.equal(
    new Set(BACKGROUND_ANIMATION_OPTIONS.map((o) => o.id)).size,
    BACKGROUND_ANIMATION_OPTIONS.length
  );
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
