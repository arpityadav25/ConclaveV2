import { useEffect, useRef, useState } from 'react';
import { Ban, Check, Moon, RotateCcw, Sun } from 'lucide-react';
import {
  BACKGROUND_ANIMATION_OPTIONS,
  DEFAULT_APPEARANCE,
  INTENSITY_OPTIONS,
  SPEED_OPTIONS,
  getSpeedMultiplier,
  isDefaultAppearance,
  type AnimationIntensity,
  type AnimationSpeed,
  type AppearanceSettings,
  type BackgroundAnimationStyle,
} from '@/utils/appearance';
import { drawBackgroundFrame } from '@/components/BackgroundAnimation';

interface AppearancePageProps {
  theme: 'dark' | 'light';
  onSetTheme: (next: 'dark' | 'light') => void;
  appearance: AppearanceSettings;
  onChangeAppearance: (next: AppearanceSettings) => void;
}

interface BackgroundPreviewProps {
  style: BackgroundAnimationStyle;
  theme: 'dark' | 'light';
  intensity: AnimationIntensity;
  speed: AnimationSpeed;
}

function BackgroundPreview({
  style,
  theme,
  intensity,
  speed,
}: BackgroundPreviewProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (style === 'none') return;
    const canvas = canvasRef.current;
    if (!canvas || typeof window === 'undefined') return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let raf: number | null = null;
    let hidden = document.hidden;
    let elapsed = 2.4;
    let lastTs = 0;
    const speedMult = getSpeedMultiplier(speed);
    const previewIntensity: AnimationIntensity =
      intensity === 'subtle' ? 'balanced' : intensity;

    const renderFrame = () => {
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(1, Math.round(rect.width || 220));
      const h = Math.max(1, Math.round(rect.height || 92));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr;
        canvas.height = h * dpr;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawBackgroundFrame(ctx, w, h, elapsed, {
        style,
        theme,
        intensity: previewIntensity,
        compact: true,
      });
    };

    const stopLoop = () => {
      if (raf !== null) {
        window.cancelAnimationFrame(raf);
        raf = null;
      }
      lastTs = 0;
    };

    const tick = (ts: number) => {
      raf = null;
      if (hidden) return;
      if (lastTs === 0) lastTs = ts;
      const dt = Math.min(0.08, Math.max(0, (ts - lastTs) / 1000));
      lastTs = ts;
      elapsed += dt * speedMult;
      renderFrame();
      raf = window.requestAnimationFrame(tick);
    };

    const startLoop = () => {
      if (hidden || raf !== null) return;
      lastTs = 0;
      raf = window.requestAnimationFrame(tick);
    };

    const onVisibility = () => {
      hidden = document.hidden;
      if (hidden) stopLoop();
      else startLoop();
    };

    renderFrame();
    startLoop();

    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => renderFrame())
        : null;
    ro?.observe(canvas);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      stopLoop();
      ro?.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [style, theme, intensity, speed]);

  if (style === 'none') {
    return (
      <div className="flex h-20 w-full items-center justify-center rounded-xl border border-[var(--glass-border)] bg-[var(--bg-base)]">
        <Ban className="h-5 w-5 ui-text-muted" aria-hidden="true" />
      </div>
    );
  }

  return (
    <div className="relative h-20 w-full overflow-hidden rounded-xl border border-[var(--glass-border)] bg-[var(--bg-base)]">
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="block h-full w-full"
      />
    </div>
  );
}

export function AppearancePage({
  theme,
  onSetTheme,
  appearance,
  onChangeAppearance,
}: AppearancePageProps) {
  const [reducedMotion, setReducedMotion] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReducedMotion(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setReducedMotion(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const animationEnabled = appearance.animation !== 'none';
  const atDefaults = isDefaultAppearance(appearance);

  function update(patch: Partial<AppearanceSettings>) {
    onChangeAppearance({ ...appearance, ...patch });
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header className="glass-divider flex flex-wrap items-end justify-between gap-4 border-b pb-5">
        <div>
          <h1 className="ui-text text-2xl font-semibold tracking-tight">Appearance</h1>
          <p className="ui-text-muted mt-1 text-sm">
            Choose a theme and calm background animation for your workspace.
          </p>
        </div>
        <button
          type="button"
          disabled={atDefaults}
          onClick={() => onChangeAppearance({ ...DEFAULT_APPEARANCE })}
          className="btn-secondary inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs disabled:opacity-45"
        >
          <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Reset defaults
        </button>
      </header>

      {reducedMotion && (
        <div role="status" className="notice-info rounded-xl px-4 py-3 text-sm">
          Your device has reduced motion turned on, so interface transitions are toned down. Background animation and cursor glow still follow your choices below.
        </div>
      )}

      {/* Theme */}
      <section className="glass-panel flex flex-wrap items-center justify-between gap-4 rounded-2xl p-5">
        <div>
          <h2 className="ui-text text-base font-semibold">Theme</h2>
          <p className="ui-text-muted mt-0.5 text-xs">
            Applies across the workspace and adapts animation colors automatically.
          </p>
        </div>
        <div
          role="radiogroup"
          aria-label="Color theme"
          className="glass-inset inline-flex shrink-0 items-center gap-1 rounded-xl p-1"
        >
          <button
            type="button"
            role="radio"
            aria-checked={theme === 'dark'}
            onClick={() => onSetTheme('dark')}
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3.5 py-1.5 text-xs transition-colors ${
              theme === 'dark'
                ? 'bg-[var(--accent)] text-[var(--accent-ink)] shadow-sm'
                : 'ui-text-secondary hover:bg-[var(--glass-hover-bg)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Moon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Dark
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={theme === 'light'}
            onClick={() => onSetTheme('light')}
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3.5 py-1.5 text-xs transition-colors ${
              theme === 'light'
                ? 'bg-[var(--accent)] text-[var(--accent-ink)] shadow-sm'
                : 'ui-text-secondary hover:bg-[var(--glass-hover-bg)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Sun className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Light
          </button>
        </div>
      </section>

      {/* Background animation style */}
      <section className="glass-panel space-y-4 rounded-2xl p-5">
        <div>
          <h2 className="ui-text text-base font-semibold">Background animation</h2>
          <p className="ui-text-muted mt-0.5 text-xs">
            Pick a subtle animated layer behind the frosted glass panels. Changes apply right away.
          </p>
        </div>

        <div
          role="radiogroup"
          aria-label="Background animation style"
          className="grid grid-cols-2 gap-3 sm:grid-cols-3"
        >
          {BACKGROUND_ANIMATION_OPTIONS.map((option) => {
            const selected = appearance.animation === option.id;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => update({ animation: option.id })}
                className={`group flex flex-col gap-2.5 rounded-2xl border p-2.5 text-left transition-all ${
                  selected
                    ? 'border-[var(--accent-soft-border)] bg-[var(--glass-active-bg)] shadow-sm ring-1 ring-[var(--focus-ring)]'
                    : 'border-[var(--glass-border)] bg-[var(--glass-inset-bg)] hover:border-[var(--glass-border-strong)] hover:bg-[var(--glass-hover-bg)]'
                }`}
              >
                <BackgroundPreview
                  style={option.id}
                  theme={theme}
                  intensity={appearance.intensity}
                  speed={appearance.speed}
                />
                <div className="flex items-start justify-between gap-2 px-0.5 pb-0.5">
                  <div className="min-w-0">
                    <div className="ui-text text-sm leading-tight">
                      {option.label}
                    </div>
                    <div className="ui-text-muted mt-0.5 text-xs leading-snug">
                      {option.description}
                    </div>
                  </div>
                  {selected && (
                    <span
                      aria-hidden="true"
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--accent-ink)]"
                    >
                      <Check className="h-3 w-3" />
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Motion & cursor glow */}
      <section className="glass-panel divide-y divide-[var(--glass-border)] rounded-2xl px-5">
        <div className="flex flex-wrap items-center justify-between gap-3 py-4">
          <div className={animationEnabled ? '' : 'opacity-60'}>
            <h2 className="ui-text text-sm font-semibold">Intensity</h2>
            <p className="ui-text-muted mt-0.5 text-xs">
              How visible the background shapes appear.
            </p>
          </div>
          <div
            role="radiogroup"
            aria-label="Animation intensity"
            className={`glass-inset inline-flex shrink-0 items-center gap-1 rounded-xl p-1 ${
              animationEnabled ? '' : 'opacity-50'
            }`}
          >
            {INTENSITY_OPTIONS.map((option) => {
              const selected = appearance.intensity === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={!animationEnabled}
                  onClick={() => update({ intensity: option.id })}
                  className={`whitespace-nowrap rounded-lg px-3 py-1.5 text-xs transition-colors disabled:cursor-not-allowed ${
                    selected
                      ? 'bg-[var(--accent)] text-[var(--accent-ink)] shadow-sm'
                      : 'ui-text-secondary hover:bg-[var(--glass-hover-bg)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 py-4">
          <div className={animationEnabled ? '' : 'opacity-60'}>
            <h2 className="ui-text text-sm font-semibold">Speed</h2>
            <p className="ui-text-muted mt-0.5 text-xs">
              Pace of the background motion.
            </p>
          </div>
          <div
            role="radiogroup"
            aria-label="Animation speed"
            className={`glass-inset inline-flex shrink-0 items-center gap-1 rounded-xl p-1 ${
              animationEnabled ? '' : 'opacity-50'
            }`}
          >
            {SPEED_OPTIONS.map((option) => {
              const selected = appearance.speed === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={!animationEnabled}
                  onClick={() => update({ speed: option.id })}
                  className={`whitespace-nowrap rounded-lg px-3 py-1.5 text-xs transition-colors disabled:cursor-not-allowed ${
                    selected
                      ? 'bg-[var(--accent)] text-[var(--accent-ink)] shadow-sm'
                      : 'ui-text-secondary hover:bg-[var(--glass-hover-bg)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 py-4">
          <div>
            <h2 className="ui-text text-sm font-semibold">Cursor glow</h2>
            <p className="ui-text-muted mt-0.5 text-xs">
              Soft ambient spotlight that follows your pointer on desktop.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={appearance.cursorGlow}
            aria-label="Toggle cursor glow"
            onClick={() => update({ cursorGlow: !appearance.cursorGlow })}
            className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors ${
              appearance.cursorGlow
                ? 'border-transparent bg-[var(--accent)]'
                : 'border-[var(--glass-border-strong)] bg-[var(--glass-inset-bg)]'
            }`}
          >
            <span
              className={`inline-block h-4 w-4 rounded-full bg-[var(--accent-ink)] shadow-sm transition-transform ${
                appearance.cursorGlow ? 'translate-x-6' : 'translate-x-1'
              }`}
            />
          </button>
        </div>
      </section>
    </div>
  );
}

export default AppearancePage;
