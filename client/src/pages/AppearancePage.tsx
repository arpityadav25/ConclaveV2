import { useEffect, useRef, useState } from 'react';
import {
  Ban,
  Check,
  Globe,
  IconStyleScope,
  MessageSquare,
  Monitor,
  Moon,
  RotateCcw,
  Shield,
  Sparkles,
  Sun,
} from '@/components/icons';
import {
  BACKGROUND_ANIMATION_OPTIONS,
  COLOR_SCHEME_OPTIONS,
  DEFAULT_APPEARANCE,
  GLASS_FINISH_OPTIONS,
  ICON_STYLE_OPTIONS,
  INTENSITY_OPTIONS,
  SPEED_OPTIONS,
  THEME_MODE_OPTIONS,
  getSpeedMultiplier,
  isDefaultAppearance,
  type AnimationIntensity,
  type AnimationSpeed,
  type AppearanceSettings,
  type BackgroundAnimationStyle,
  type ColorSchemeId,
  type ResolvedTheme,
  type ThemeMode,
} from '@/utils/appearance';
import { drawBackgroundFrame } from '@/components/BackgroundAnimation';
import { TiltButton, TiltCard } from '@/components/TiltCard';

interface AppearancePageProps {
  resolvedTheme: ResolvedTheme;
  appearance: AppearanceSettings;
  onChangeAppearance: (next: AppearanceSettings) => void;
}

interface BackgroundPreviewProps {
  style: BackgroundAnimationStyle;
  theme: ResolvedTheme;
  colorScheme: ColorSchemeId;
  intensity: AnimationIntensity;
  speed: AnimationSpeed;
}

function BackgroundPreview({
  style,
  theme,
  colorScheme,
  intensity,
  speed,
}: BackgroundPreviewProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const elapsedRef = useRef(2.4);
  const settingsRef = useRef({ style, theme, colorScheme, intensity, speed });
  const redrawRef = useRef<(() => void) | null>(null);

  settingsRef.current = { style, theme, colorScheme, intensity, speed };

  useEffect(() => {
    redrawRef.current?.();
  }, [style, theme, colorScheme, intensity, speed]);

  useEffect(() => {
    if (style === 'none') {
      redrawRef.current = null;
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas || typeof window === 'undefined') return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let raf: number | null = null;
    let hidden = document.hidden;
    let lastTs = 0;

    const renderFrame = () => {
      const cfg = settingsRef.current;
      if (cfg.style === 'none') return;
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(1, Math.round(rect.width || 220));
      const h = Math.max(1, Math.round(rect.height || 80));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr;
        canvas.height = h * dpr;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawBackgroundFrame(ctx, w, h, elapsedRef.current, {
        style: cfg.style,
        theme: cfg.theme,
        colorScheme: cfg.colorScheme,
        intensity: cfg.intensity,
        compact: true,
      });
    };

    redrawRef.current = renderFrame;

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
      const cfg = settingsRef.current;
      if (cfg.style === 'none') return;
      if (lastTs === 0) lastTs = ts;
      const dt = Math.min(0.08, Math.max(0, (ts - lastTs) / 1000));
      lastTs = ts;
      elapsedRef.current += dt * getSpeedMultiplier(cfg.speed);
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
      redrawRef.current = null;
      stopLoop();
      ro?.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [style]);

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

interface ToggleRowProps {
  title: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  ariaLabel: string;
  onToggle: () => void;
}

function ToggleRow({
  title,
  description,
  checked,
  disabled = false,
  ariaLabel,
  onToggle,
}: ToggleRowProps) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-4">
      <div className={disabled ? 'opacity-60' : ''}>
        <h2 className="ui-text text-sm font-semibold">{title}</h2>
        <p className="ui-text-muted mt-0.5 text-xs">{description}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={onToggle}
        className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
          checked
            ? 'border-transparent bg-[var(--accent)]'
            : 'border-[var(--glass-border-strong)] bg-[var(--glass-inset-bg)]'
        }`}
      >
        <span
          className={`inline-block h-4 w-4 rounded-full shadow-sm transition-transform ${
            checked ? 'translate-x-[22px] bg-[var(--accent-ink)]' : 'translate-x-1 bg-[var(--text-secondary)]'
          }`}
        />
      </button>
    </div>
  );
}

function ThemeModeIcon({ mode }: { mode: ThemeMode }) {
  if (mode === 'system') return <Monitor className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
  if (mode === 'dark') return <Moon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
  return <Sun className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
}

export function AppearancePage({
  resolvedTheme,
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
            Pick a theme, color palette, icon style, glass finish, and calm background motion.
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
          Your device has reduced motion turned on, so interface transitions are toned down. Background animation, cursor glow, and 3D card tilt still follow your choices below.
        </div>
      )}

      {/* Theme & Color Schemes */}
      <TiltCard as="section" maxTilt={3} flattenOnFocus className="glass-panel space-y-5 rounded-2xl p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="ui-text text-base font-semibold">Theme &amp; color scheme</h2>
            <p className="ui-text-muted mt-0.5 text-xs">
              Every scheme includes coordinated dark and light palettes plus matching animations.
            </p>
          </div>
          <div
            role="radiogroup"
            aria-label="Theme mode"
            className="glass-inset inline-flex shrink-0 items-center gap-1 rounded-xl p-1"
          >
            {THEME_MODE_OPTIONS.map((option) => {
              const selected = appearance.themeMode === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => update({ themeMode: option.id })}
                  className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs transition-colors ${
                    selected
                      ? 'bg-[var(--accent)] text-[var(--accent-ink)] shadow-sm'
                      : 'ui-text-secondary hover:bg-[var(--glass-hover-bg)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <ThemeModeIcon mode={option.id} />
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>

        <div
          role="radiogroup"
          aria-label="Color scheme"
          className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4"
        >
          {COLOR_SCHEME_OPTIONS.map((scheme) => {
            const selected = appearance.colorScheme === scheme.id;
            return (
              <TiltButton
                key={scheme.id}
                type="button"
                role="radio"
                aria-checked={selected}
                maxTilt={7}
                liftPx={4}
                onClick={() => update({ colorScheme: scheme.id })}
                className={`flex flex-col gap-2.5 rounded-2xl border p-2.5 text-left transition-colors ${
                  selected
                    ? 'border-[var(--focus-ring)] bg-[var(--glass-active-bg)] outline-1 -outline-offset-1 outline-[var(--focus-ring)]'
                    : 'border-[var(--glass-border)] bg-[var(--glass-inset-bg)] hover:border-[var(--glass-border-strong)] hover:bg-[var(--glass-hover-bg)]'
                }`}
              >
                {/* Split dark / light preview swatch */}
                <div className="flex h-12 w-full overflow-hidden rounded-xl border border-[var(--glass-border)]">
                  <div
                    className="flex flex-1 items-end justify-between p-2"
                    style={{ backgroundColor: scheme.darkBase }}
                  >
                    <span
                      className="h-3.5 w-3.5 rounded-full border border-white/25"
                      style={{ backgroundColor: scheme.darkAccent }}
                    />
                    <span
                      className="h-2 w-5 rounded-full opacity-80"
                      style={{ backgroundColor: scheme.darkGlow }}
                    />
                  </div>
                  <div
                    className="flex flex-1 items-end justify-between p-2"
                    style={{ backgroundColor: scheme.lightBase }}
                  >
                    <span
                      className="h-3.5 w-3.5 rounded-full border border-black/15"
                      style={{ backgroundColor: scheme.lightAccent }}
                    />
                    <span
                      className="h-2 w-5 rounded-full opacity-85"
                      style={{ backgroundColor: scheme.lightGlow }}
                    />
                  </div>
                </div>
                <div className="flex items-start justify-between gap-2 px-0.5 pb-0.5">
                  <div className="min-w-0">
                    <div className="ui-text text-sm leading-tight">{scheme.label}</div>
                    <div className="ui-text-muted mt-0.5 text-xs leading-snug">
                      {scheme.description}
                    </div>
                  </div>
                  {selected && (
                    <span
                      aria-hidden="true"
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-[var(--focus-ring)]/55 bg-[var(--accent)] text-[var(--accent-ink)] shadow-sm"
                    >
                      <Check className="h-3 w-3" />
                    </span>
                  )}
                </div>
              </TiltButton>
            );
          })}
        </div>
      </TiltCard>

      {/* Style & Icon set */}
      <TiltCard as="section" maxTilt={3} flattenOnFocus className="glass-panel space-y-4 rounded-2xl p-5">
        <div>
          <h2 className="ui-text text-base font-semibold">Style</h2>
          <p className="ui-text-muted mt-0.5 text-xs">
            Choose the icon look used across navigation, buttons, and panels.
          </p>
        </div>

        <div
          role="radiogroup"
          aria-label="Icon style"
          className="grid grid-cols-2 gap-3 sm:grid-cols-4"
        >
          {ICON_STYLE_OPTIONS.map((option) => {
            const selected = appearance.iconStyle === option.id;
            return (
              <TiltButton
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                maxTilt={7}
                liftPx={4}
                onClick={() => update({ iconStyle: option.id })}
                className={`group flex flex-col gap-2.5 rounded-2xl border p-2.5 text-left transition-colors ${
                  selected
                    ? 'border-[var(--focus-ring)] bg-[var(--glass-active-bg)] outline-1 -outline-offset-1 outline-[var(--focus-ring)]'
                    : 'border-[var(--glass-border)] bg-[var(--glass-inset-bg)] hover:border-[var(--glass-border-strong)] hover:bg-[var(--glass-hover-bg)]'
                }`}
              >
                <IconStyleScope style={option.id}>
                  <div
                    data-icon-preview={option.id}
                    className={`icon-preview-stage icon-preview-${option.id} flex h-16 w-full items-center justify-around rounded-xl border border-[var(--glass-border)] bg-[var(--bg-base)] px-2.5 text-[var(--text-primary)]`}
                  >
                    <Sparkles className="h-6 w-6 shrink-0" aria-hidden="true" />
                    <MessageSquare className="h-6 w-6 shrink-0" aria-hidden="true" />
                    <Shield className="h-6 w-6 shrink-0" aria-hidden="true" />
                    <Globe className="h-6 w-6 shrink-0" aria-hidden="true" />
                  </div>
                </IconStyleScope>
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
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-[var(--focus-ring)]/55 bg-[var(--accent)] text-[var(--accent-ink)] shadow-sm"
                    >
                      <Check className="h-3 w-3" />
                    </span>
                  )}
                </div>
              </TiltButton>
            );
          })}
        </div>
      </TiltCard>

      {/* Background animation style */}
      <TiltCard as="section" maxTilt={3} flattenOnFocus className="glass-panel space-y-4 rounded-2xl p-5">
        <div>
          <h2 className="ui-text text-base font-semibold">Background animation</h2>
          <p className="ui-text-muted mt-0.5 text-xs">
            Live previews adapt to your active theme and color scheme.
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
              <TiltButton
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                maxTilt={7}
                liftPx={4}
                onClick={() => update({ animation: option.id })}
                className={`group flex flex-col gap-2.5 rounded-2xl border p-2.5 text-left transition-colors ${
                  selected
                    ? 'border-[var(--focus-ring)] bg-[var(--glass-active-bg)] outline-1 -outline-offset-1 outline-[var(--focus-ring)]'
                    : 'border-[var(--glass-border)] bg-[var(--glass-inset-bg)] hover:border-[var(--glass-border-strong)] hover:bg-[var(--glass-hover-bg)]'
                }`}
              >
                <BackgroundPreview
                  style={option.id}
                  theme={resolvedTheme}
                  colorScheme={appearance.colorScheme}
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
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-[var(--focus-ring)]/55 bg-[var(--accent)] text-[var(--accent-ink)] shadow-sm"
                    >
                      <Check className="h-3 w-3" />
                    </span>
                  )}
                </div>
              </TiltButton>
            );
          })}
        </div>
      </TiltCard>

      {/* Glass finish & motion */}
      <TiltCard as="section" maxTilt={3} flattenOnFocus className="glass-panel divide-y divide-[var(--glass-border)] rounded-2xl px-5">
        <div className="flex flex-wrap items-center justify-between gap-3 py-4">
          <div>
            <h2 className="ui-text text-sm font-semibold">Glass finish</h2>
            <p className="ui-text-muted mt-0.5 text-xs">
              How clear or opaque the panels look over the background.
            </p>
          </div>
          <div
            role="radiogroup"
            aria-label="Glass finish"
            className="glass-inset inline-flex shrink-0 items-center gap-1 rounded-xl p-1"
          >
            {GLASS_FINISH_OPTIONS.map((option) => {
              const selected = appearance.glassFinish === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => update({ glassFinish: option.id })}
                  className={`whitespace-nowrap rounded-lg px-3 py-1.5 text-xs transition-colors ${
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
      </TiltCard>

      {/* Surface & pointer effects */}
      <TiltCard as="section" maxTilt={3} flattenOnFocus className="glass-panel divide-y divide-[var(--glass-border)] rounded-2xl px-5">
        <ToggleRow
          title="Cursor glow"
          description="Soft spotlight matched to your color scheme that follows your pointer on desktop."
          checked={appearance.cursorGlow}
          ariaLabel="Toggle cursor glow"
          onToggle={() => update({ cursorGlow: !appearance.cursorGlow })}
        />
        <ToggleRow
          title="Interactive background"
          description="Let the animation respond gently to pointer movement and clicks."
          checked={appearance.interactive}
          disabled={!animationEnabled}
          ariaLabel="Toggle interactive background"
          onToggle={() => update({ interactive: !appearance.interactive })}
        />
        <ToggleRow
          title="Subtle grain"
          description="Light film texture over the backdrop to keep gradients smooth and crisp."
          checked={appearance.grain}
          ariaLabel="Toggle subtle grain"
          onToggle={() => update({ grain: !appearance.grain })}
        />
        <ToggleRow
          title="3D card tilt"
          description="Subtle hover tilt and edge sheen on interactive cards and navigation items."
          checked={appearance.tiltEnabled}
          ariaLabel="Toggle 3D card tilt"
          onToggle={() => update({ tiltEnabled: !appearance.tiltEnabled })}
        />
      </TiltCard>
    </div>
  );
}

export default AppearancePage;
