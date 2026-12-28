import { memo, useEffect, useRef, useState } from 'react';
import {
  Ban,
  Check,
  ChevronDown,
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
  EFFECT_STRENGTH_OPTIONS,
  GLASS_FINISH_OPTIONS,
  ICON_STYLE_OPTIONS,
  INTENSITY_OPTIONS,
  SPEED_OPTIONS,
  SURFACE_PRESETS,
  SURFACE_PRESET_OPTIONS,
  THEME_MODE_OPTIONS,
  detectActiveSurfacePreset,
  getSpeedMultiplier,
  isDefaultAppearance,
  type AnimationIntensity,
  type AnimationSpeed,
  type AppearanceSettings,
  type BackgroundAnimationStyle,
  type ColorSchemeId,
  type EffectStrength,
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

type PreviewTick = (dt: number) => void;

const previewSubscribers = new Set<PreviewTick>();
let previewRaf: number | null = null;
let previewLastTs = 0;

function stopPreviewScheduler() {
  if (previewRaf !== null && typeof window !== 'undefined') {
    window.cancelAnimationFrame(previewRaf);
  }
  previewRaf = null;
  previewLastTs = 0;
}

function tickPreviewScheduler(ts: number) {
  previewRaf = null;
  if (previewSubscribers.size === 0 || (typeof document !== 'undefined' && document.hidden)) {
    previewLastTs = 0;
    return;
  }
  if (previewLastTs === 0) previewLastTs = ts;
  const dt = Math.min(0.05, Math.max(0, (ts - previewLastTs) / 1000));
  previewLastTs = ts;
  previewSubscribers.forEach((cb) => cb(dt));
  if (previewSubscribers.size > 0 && !(typeof document !== 'undefined' && document.hidden)) {
    previewRaf = window.requestAnimationFrame(tickPreviewScheduler);
  }
}

function startPreviewScheduler() {
  if (
    previewRaf !== null ||
    previewSubscribers.size === 0 ||
    typeof window === 'undefined' ||
    (typeof document !== 'undefined' && document.hidden)
  ) {
    return;
  }
  previewLastTs = 0;
  previewRaf = window.requestAnimationFrame(tickPreviewScheduler);
}

const BackgroundPreview = memo(function BackgroundPreview({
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

    let hidden = document.hidden;
    let visible = true;
    let subscribed = false;
    let cachedW = 0;
    let cachedH = 0;

    const updateSize = (w: number, h: number) => {
      const nextW = Math.max(1, Math.round(w));
      const nextH = Math.max(1, Math.round(h));
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const pxW = Math.max(1, Math.round(nextW * dpr));
      const pxH = Math.max(1, Math.round(nextH * dpr));
      if (canvas.width !== pxW || canvas.height !== pxH) {
        canvas.width = pxW;
        canvas.height = pxH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      cachedW = nextW;
      cachedH = nextH;
    };

    const renderFrame = () => {
      const cfg = settingsRef.current;
      if (cfg.style === 'none') return;
      if (cachedW === 0 || cachedH === 0) {
        const rect = canvas.getBoundingClientRect();
        updateSize(rect.width || 220, rect.height || 80);
      }
      drawBackgroundFrame(ctx, cachedW, cachedH, elapsedRef.current, {
        style: cfg.style,
        theme: cfg.theme,
        colorScheme: cfg.colorScheme,
        intensity: cfg.intensity,
        compact: true,
      });
    };

    redrawRef.current = renderFrame;

    const onFrame: PreviewTick = (dt) => {
      const cfg = settingsRef.current;
      if (cfg.style === 'none') return;
      elapsedRef.current += dt * getSpeedMultiplier(cfg.speed);
      renderFrame();
    };

    const syncSubscription = () => {
      const want = !hidden && visible;
      if (want && !subscribed) {
        previewSubscribers.add(onFrame);
        subscribed = true;
        startPreviewScheduler();
      } else if (!want && subscribed) {
        previewSubscribers.delete(onFrame);
        subscribed = false;
        if (previewSubscribers.size === 0) stopPreviewScheduler();
      }
    };

    const onVisibility = () => {
      hidden = document.hidden;
      if (hidden) stopPreviewScheduler();
      syncSubscription();
    };

    const initialRect = canvas.getBoundingClientRect();
    updateSize(initialRect.width || 220, initialRect.height || 80);
    renderFrame();
    syncSubscription();

    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver((entries) => {
            const entry = entries[0];
            if (!entry) return;
            const { width, height } = entry.contentRect;
            if (width > 0 && height > 0) {
              updateSize(width, height);
              renderFrame();
            }
          })
        : null;
    ro?.observe(canvas);

    const io =
      typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver(
            (entries) => {
              const entry = entries[0];
              if (!entry) return;
              visible = entry.isIntersecting;
              syncSubscription();
            },
            { rootMargin: '80px' }
          )
        : null;
    io?.observe(canvas);

    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      redrawRef.current = null;
      if (subscribed) {
        previewSubscribers.delete(onFrame);
        if (previewSubscribers.size === 0) stopPreviewScheduler();
      }
      ro?.disconnect();
      io?.disconnect();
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
});

interface ToggleRowProps {
  title: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  ariaLabel: string;
  onToggle: () => void;
  children?: React.ReactNode;
}

function ToggleRow({
  title,
  description,
  checked,
  disabled = false,
  ariaLabel,
  onToggle,
  children,
}: ToggleRowProps) {
  return (
    <div className="space-y-2.5 py-4">
      <div className="flex flex-nowrap items-start justify-between gap-3 md:flex-wrap md:items-center">
        <div className={`min-w-0 flex-1 md:flex-initial ${disabled ? 'opacity-60' : ''}`}>
          <h3 className="ui-text text-sm font-semibold">{title}</h3>
          <p className="ui-text-muted mt-0.5 text-xs">{description}</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={checked}
          aria-label={ariaLabel}
          disabled={disabled}
          onClick={onToggle}
          className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-50 md:mt-0 ${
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
      {children}
    </div>
  );
}

interface StrengthChipsProps {
  label: string;
  value: EffectStrength;
  onChange: (next: EffectStrength) => void;
}

function StrengthChips({ label, value, onChange }: StrengthChipsProps) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="ui-text-muted text-[11px] font-medium">Strength</span>
      <div
        role="radiogroup"
        aria-label={label}
        className="glass-inset flex w-full items-center gap-0.5 rounded-lg p-0.5 md:inline-flex md:w-auto"
      >
        {EFFECT_STRENGTH_OPTIONS.map((opt) => {
          const selected = value === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onChange(opt.id)}
              className={`inline-flex min-h-[36px] flex-1 items-center justify-center whitespace-nowrap rounded-md px-2.5 py-1.5 text-[11px] transition-colors md:min-h-0 md:flex-none md:py-1 ${
                selected
                  ? 'bg-[var(--accent)] text-[var(--accent-ink)] shadow-sm'
                  : 'ui-text-secondary hover:bg-[var(--glass-hover-bg)] hover:text-[var(--text-primary)]'
              }`}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function ThemeModeIcon({ mode }: { mode: ThemeMode }) {
  if (mode === 'system') return <Monitor className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
  if (mode === 'dark') return <Moon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
  return <Sun className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
}

type AppearanceSectionId = 'theme' | 'style' | 'animation' | 'motion' | 'effects';

const ALL_SECTION_IDS: ReadonlyArray<AppearanceSectionId> = [
  'theme',
  'style',
  'animation',
  'motion',
  'effects',
];

const COLLAPSED_STORAGE_KEY = 'conclave_appearance_collapsed';

type CollapsedMap = Record<AppearanceSectionId, boolean>;

const DEFAULT_COLLAPSED: CollapsedMap = {
  theme: false,
  style: false,
  animation: false,
  motion: false,
  effects: false,
};

function loadCollapsedSections(): CollapsedMap {
  if (typeof window === 'undefined') return { ...DEFAULT_COLLAPSED };
  try {
    const raw = window.localStorage.getItem(COLLAPSED_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_COLLAPSED };
    const parsed = JSON.parse(raw) as Partial<Record<AppearanceSectionId, unknown>>;
    const next = { ...DEFAULT_COLLAPSED };
    for (const id of ALL_SECTION_IDS) {
      if (typeof parsed[id] === 'boolean') {
        next[id] = parsed[id] as boolean;
      }
    }
    return next;
  } catch {
    return { ...DEFAULT_COLLAPSED };
  }
}

function saveCollapsedSections(next: CollapsedMap) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

interface CollapsibleCardProps {
  id: AppearanceSectionId;
  title: string;
  description: string;
  summary: string;
  collapsed: boolean;
  onToggle: () => void;
  headerAction?: React.ReactNode;
  bodyClassName?: string;
  children: React.ReactNode;
}

function CollapsibleCard({
  id,
  title,
  description,
  summary,
  collapsed,
  onToggle,
  headerAction,
  bodyClassName = 'p-4 md:p-5',
  children,
}: CollapsibleCardProps) {
  const panelId = `appearance-section-${id}`;
  return (
    <TiltCard as="section" maxTilt={3} flattenOnFocus className="glass-panel rounded-2xl">
      <div className="flex flex-col gap-3 px-4 py-3.5 md:flex-row md:flex-wrap md:items-center md:justify-between md:px-5 md:py-4">
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-controls={panelId}
          onClick={onToggle}
          className="group flex w-full min-w-0 cursor-pointer items-center justify-between gap-3 rounded-xl text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)] md:w-auto md:flex-1"
        >
          <div className="min-w-0 flex-1">
            <h2 className="ui-text text-base font-semibold leading-snug">{title}</h2>
            <p className="ui-text-muted mt-0.5 text-xs leading-relaxed">
              {collapsed ? summary : description}
            </p>
          </div>
          <span
            aria-hidden="true"
            className="ui-text-muted group-hover:text-[var(--text-primary)] flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors group-hover:bg-[var(--glass-hover-bg)] md:h-7 md:w-7"
          >
            <ChevronDown
              className={`h-4 w-4 transition-transform duration-200 ${
                collapsed ? '-rotate-90' : 'rotate-0'
              }`}
            />
          </span>
        </button>
        {headerAction && <div className="w-full shrink-0 md:w-auto">{headerAction}</div>}
      </div>
      {!collapsed && (
        <div id={panelId} className={`border-t border-[var(--glass-border)] ${bodyClassName}`}>
          {children}
        </div>
      )}
    </TiltCard>
  );
}

export function AppearancePage({
  resolvedTheme,
  appearance,
  onChangeAppearance,
}: AppearancePageProps) {
  const [reducedMotion, setReducedMotion] = useState(false);
  const [collapsed, setCollapsed] = useState<CollapsedMap>(loadCollapsedSections);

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
  const allCollapsed = ALL_SECTION_IDS.every((id) => collapsed[id]);

  function update(patch: Partial<AppearanceSettings>) {
    onChangeAppearance({ ...appearance, ...patch });
  }

  function toggleSection(id: AppearanceSectionId) {
    setCollapsed((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      saveCollapsedSections(next);
      return next;
    });
  }

  function toggleAllSections() {
    const target = !allCollapsed;
    const next: CollapsedMap = {
      theme: target,
      style: target,
      animation: target,
      motion: target,
      effects: target,
    };
    setCollapsed(next);
    saveCollapsedSections(next);
  }

  const themeModeLabel =
    THEME_MODE_OPTIONS.find((o) => o.id === appearance.themeMode)?.label ?? appearance.themeMode;
  const schemeLabel =
    COLOR_SCHEME_OPTIONS.find((o) => o.id === appearance.colorScheme)?.label ??
    appearance.colorScheme;
  const iconStyleLabel =
    ICON_STYLE_OPTIONS.find((o) => o.id === appearance.iconStyle)?.label ?? appearance.iconStyle;
  const animationLabel =
    BACKGROUND_ANIMATION_OPTIONS.find((o) => o.id === appearance.animation)?.label ??
    appearance.animation;
  const glassLabel =
    GLASS_FINISH_OPTIONS.find((o) => o.id === appearance.glassFinish)?.label ??
    appearance.glassFinish;
  const intensityLabel =
    INTENSITY_OPTIONS.find((o) => o.id === appearance.intensity)?.label ?? appearance.intensity;
  const speedLabel =
    SPEED_OPTIONS.find((o) => o.id === appearance.speed)?.label ?? appearance.speed;
  const activeSurfacePreset = detectActiveSurfacePreset(appearance);
  const enabledEffectsCount = [
    appearance.cursorGlow,
    animationEnabled && appearance.interactive,
    appearance.grain,
    appearance.tiltEnabled,
    appearance.spotlightBorders,
    animationEnabled && appearance.ambientParallax,
    appearance.clickRipples,
    appearance.edgeVignette,
    appearance.gradientShimmer,
    appearance.magneticButtons,
    appearance.smoothTransitions,
    animationEnabled && appearance.idleCalm,
  ].filter(Boolean).length;

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header className="glass-divider flex flex-wrap items-end justify-between gap-4 border-b pb-5">
        <div>
          <h1 className="ui-text text-2xl font-semibold tracking-tight">Appearance</h1>
          <p className="ui-text-muted mt-1 text-sm">
            Pick a theme, color palette, icon style, glass finish, and calm background motion.
          </p>
        </div>
        <div className="flex w-full shrink-0 items-center gap-2 md:w-auto">
          <button
            type="button"
            onClick={toggleAllSections}
            className="btn-secondary inline-flex min-h-[42px] flex-1 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl px-3.5 py-2 text-xs md:min-h-0 md:flex-none md:px-3 md:py-1.5"
          >
            <ChevronDown
              className={`h-3.5 w-3.5 shrink-0 transition-transform duration-200 ${
                allCollapsed ? '-rotate-90' : 'rotate-0'
              }`}
              aria-hidden="true"
            />
            {allCollapsed ? 'Expand all' : 'Collapse all'}
          </button>
          <button
            type="button"
            disabled={atDefaults}
            onClick={() => onChangeAppearance({ ...DEFAULT_APPEARANCE })}
            className="btn-secondary inline-flex min-h-[42px] flex-1 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl px-3.5 py-2 text-xs disabled:opacity-45 md:min-h-0 md:flex-none md:px-3 md:py-1.5"
          >
            <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Reset defaults
          </button>
        </div>
      </header>

      {reducedMotion && (
        <div role="status" className="notice-info rounded-xl px-4 py-3 text-sm">
          Your device has reduced motion turned on, so interface transitions are toned down. Background animation, cursor glow, and 3D card tilt still follow your choices below.
        </div>
      )}

      {/* Theme & Color Schemes */}
      <CollapsibleCard
        id="theme"
        title="Theme & color scheme"
        description="Every scheme includes coordinated dark and light palettes plus matching animations."
        summary={`${themeModeLabel} · ${schemeLabel}`}
        collapsed={collapsed.theme}
        onToggle={() => toggleSection('theme')}
        headerAction={
          <div
            role="radiogroup"
            aria-label="Theme mode"
            className="glass-inset flex w-full shrink-0 items-center gap-1 rounded-xl p-1 md:inline-flex md:w-auto"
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
                  className={`inline-flex min-h-[40px] flex-1 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-xs transition-colors md:min-h-0 md:flex-none md:px-3 ${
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
        }
      >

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
                    className="flex flex-1 items-end justify-between gap-1 p-2"
                    style={{ backgroundColor: scheme.darkBase }}
                  >
                    <div className="flex items-center gap-1">
                      <span
                        className="h-3.5 w-3.5 rounded-full border border-white/25"
                        style={{ backgroundColor: scheme.darkAccent }}
                      />
                      {scheme.darkAccent2 && (
                        <span
                          className="h-3 w-3 rounded-full border border-white/25"
                          style={{ backgroundColor: scheme.darkAccent2 }}
                        />
                      )}
                    </div>
                    <span
                      className={`h-2 rounded-full opacity-85 ${scheme.darkAccent2 ? 'w-3.5' : 'w-5'}`}
                      style={{ backgroundColor: scheme.darkGlow }}
                    />
                  </div>
                  <div
                    className="flex flex-1 items-end justify-between gap-1 p-2"
                    style={{ backgroundColor: scheme.lightBase }}
                  >
                    <div className="flex items-center gap-1">
                      <span
                        className="h-3.5 w-3.5 rounded-full border border-black/15"
                        style={{ backgroundColor: scheme.lightAccent }}
                      />
                      {scheme.lightAccent2 && (
                        <span
                          className="h-3 w-3 rounded-full border border-black/15"
                          style={{ backgroundColor: scheme.lightAccent2 }}
                        />
                      )}
                    </div>
                    <span
                      className={`h-2 rounded-full opacity-85 ${scheme.lightAccent2 ? 'w-3.5' : 'w-5'}`}
                      style={{ backgroundColor: scheme.lightGlow }}
                    />
                  </div>
                </div>
                <div className="flex items-start justify-between gap-2 px-0.5 pb-0.5">
                  <div className="min-w-0">
                    <div className="flex items-baseline gap-1.5">
                      <span className="ui-text text-sm leading-tight">{scheme.label}</span>
                      {scheme.tones && (
                        <span className="ui-text-muted text-[10px] font-medium uppercase tracking-wider">
                          {scheme.tones}-tone
                        </span>
                      )}
                    </div>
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
      </CollapsibleCard>

      {/* Style & Icon set */}
      <CollapsibleCard
        id="style"
        title="Style"
        description="Choose the icon look used across navigation, buttons, and panels."
        summary={iconStyleLabel}
        collapsed={collapsed.style}
        onToggle={() => toggleSection('style')}
      >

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
      </CollapsibleCard>

      {/* Background animation style */}
      <CollapsibleCard
        id="animation"
        title="Background animation"
        description="Live previews adapt to your active theme and color scheme."
        summary={animationLabel}
        collapsed={collapsed.animation}
        onToggle={() => toggleSection('animation')}
      >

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
      </CollapsibleCard>

      {/* Glass finish & motion */}
      <CollapsibleCard
        id="motion"
        title="Glass finish & motion"
        description="Adjust panel opacity, animation intensity, and movement speed."
        summary={`${glassLabel} · ${intensityLabel} · ${speedLabel}`}
        collapsed={collapsed.motion}
        onToggle={() => toggleSection('motion')}
        bodyClassName="divide-y divide-[var(--glass-border)] px-4 md:px-5"
      >
        <div className="flex flex-col items-stretch gap-2.5 py-4 md:flex-row md:flex-wrap md:items-center md:justify-between md:gap-3">
          <div>
            <h3 className="ui-text text-sm font-semibold">Glass finish</h3>
            <p className="ui-text-muted mt-0.5 text-xs">
              How clear or opaque the panels look over the background.
            </p>
          </div>
          <div
            role="radiogroup"
            aria-label="Glass finish"
            className="glass-inset flex w-full shrink-0 items-center gap-1 rounded-xl p-1 md:inline-flex md:w-auto"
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
                  className={`inline-flex min-h-[40px] flex-1 shrink-0 items-center justify-center whitespace-nowrap rounded-lg px-3 py-1.5 text-xs transition-colors md:min-h-0 md:flex-none ${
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

        <div className="flex flex-col items-stretch gap-2.5 py-4 md:flex-row md:flex-wrap md:items-center md:justify-between md:gap-3">
          <div className={animationEnabled ? '' : 'opacity-60'}>
            <h3 className="ui-text text-sm font-semibold">Intensity</h3>
            <p className="ui-text-muted mt-0.5 text-xs">
              How visible the background shapes appear.
            </p>
          </div>
          <div
            role="radiogroup"
            aria-label="Animation intensity"
            className={`glass-inset flex w-full shrink-0 items-center gap-1 rounded-xl p-1 md:inline-flex md:w-auto ${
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
                  className={`inline-flex min-h-[40px] flex-1 shrink-0 items-center justify-center whitespace-nowrap rounded-lg px-3 py-1.5 text-xs transition-colors disabled:cursor-not-allowed md:min-h-0 md:flex-none ${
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

        <div className="flex flex-col items-stretch gap-2.5 py-4 md:flex-row md:flex-wrap md:items-center md:justify-between md:gap-3">
          <div className={animationEnabled ? '' : 'opacity-60'}>
            <h3 className="ui-text text-sm font-semibold">Speed</h3>
            <p className="ui-text-muted mt-0.5 text-xs">
              Pace of the background motion.
            </p>
          </div>
          <div
            role="radiogroup"
            aria-label="Animation speed"
            className={`glass-inset flex w-full shrink-0 items-center gap-1 rounded-xl p-1 md:inline-flex md:w-auto ${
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
                  className={`inline-flex min-h-[40px] flex-1 shrink-0 items-center justify-center whitespace-nowrap rounded-lg px-3 py-1.5 text-xs transition-colors disabled:cursor-not-allowed md:min-h-0 md:flex-none ${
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
      </CollapsibleCard>

      {/* Surface & pointer effects */}
      <CollapsibleCard
        id="effects"
        title="Surface & pointer effects"
        description="Fine-tune cursor glow, interactivity, card lighting, textures, and transitions."
        summary={
          activeSurfacePreset
            ? `${SURFACE_PRESET_OPTIONS.find((p) => p.id === activeSurfacePreset)?.label} · ${enabledEffectsCount} of 12 on`
            : `${enabledEffectsCount} of 12 on`
        }
        collapsed={collapsed.effects}
        onToggle={() => toggleSection('effects')}
        headerAction={
          <div
            role="radiogroup"
            aria-label="Surface effects preset"
            className="glass-inset flex w-full shrink-0 items-center gap-1 rounded-xl p-1 md:inline-flex md:w-auto"
          >
            {SURFACE_PRESET_OPTIONS.map((preset) => {
              const selected = activeSurfacePreset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => update({ ...SURFACE_PRESETS[preset.id] })}
                  className={`inline-flex min-h-[40px] flex-1 shrink-0 items-center justify-center whitespace-nowrap rounded-lg px-3 py-1.5 text-xs transition-colors md:min-h-0 md:flex-none md:px-2.5 md:py-1 ${
                    selected
                      ? 'bg-[var(--accent)] text-[var(--accent-ink)] shadow-sm'
                      : 'ui-text-secondary hover:bg-[var(--glass-hover-bg)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        }
        bodyClassName="divide-y divide-[var(--glass-border)] px-4 md:px-5"
      >
        <ToggleRow
          title="Cursor glow"
          description="Soft spotlight matched to your color scheme that follows your pointer on desktop."
          checked={appearance.cursorGlow}
          ariaLabel="Toggle cursor glow"
          onToggle={() => update({ cursorGlow: !appearance.cursorGlow })}
        >
          {appearance.cursorGlow && (
            <StrengthChips
              label="Cursor glow strength"
              value={appearance.cursorGlowStrength}
              onChange={(cursorGlowStrength) => update({ cursorGlowStrength })}
            />
          )}
        </ToggleRow>
        <ToggleRow
          title="Spotlight borders"
          description="Soft glowing rim highlight that tracks your pointer along glass card edges."
          checked={appearance.spotlightBorders}
          ariaLabel="Toggle spotlight borders"
          onToggle={() => update({ spotlightBorders: !appearance.spotlightBorders })}
        />
        <ToggleRow
          title="3D card tilt"
          description="Subtle hover tilt and depth lift on interactive cards and navigation items."
          checked={appearance.tiltEnabled}
          ariaLabel="Toggle 3D card tilt"
          onToggle={() => update({ tiltEnabled: !appearance.tiltEnabled })}
        >
          {appearance.tiltEnabled && (
            <StrengthChips
              label="3D card tilt strength"
              value={appearance.tiltStrength}
              onChange={(tiltStrength) => update({ tiltStrength })}
            />
          )}
        </ToggleRow>
        <ToggleRow
          title="Interactive background"
          description="Let the animation respond gently to pointer movement and clicks."
          checked={appearance.interactive}
          disabled={!animationEnabled}
          ariaLabel="Toggle interactive background"
          onToggle={() => update({ interactive: !appearance.interactive })}
        />
        <ToggleRow
          title="Ambient parallax"
          description="Subtle depth drift on the background layer as you move your pointer or scroll."
          checked={appearance.ambientParallax}
          disabled={!animationEnabled}
          ariaLabel="Toggle ambient parallax"
          onToggle={() => update({ ambientParallax: !appearance.ambientParallax })}
        />
        <ToggleRow
          title="Click ripples"
          description="Gentle expanding rings matched to your color scheme when clicking open areas."
          checked={appearance.clickRipples}
          ariaLabel="Toggle click ripples"
          onToggle={() => update({ clickRipples: !appearance.clickRipples })}
        />
        <ToggleRow
          title="Magnetic buttons"
          description="Subtle pull toward the cursor on primary actions and sidebar items on desktop."
          checked={appearance.magneticButtons}
          ariaLabel="Toggle magnetic buttons"
          onToggle={() => update({ magneticButtons: !appearance.magneticButtons })}
        />
        <ToggleRow
          title="Gradient shimmer"
          description="Slow color flow across the CONCLAVE wordmark and primary buttons."
          checked={appearance.gradientShimmer}
          ariaLabel="Toggle gradient shimmer"
          onToggle={() => update({ gradientShimmer: !appearance.gradientShimmer })}
        />
        <ToggleRow
          title="Edge vignette"
          description="Soft darkening around the viewport edges to frame the workspace cleanly."
          checked={appearance.edgeVignette}
          ariaLabel="Toggle edge vignette"
          onToggle={() => update({ edgeVignette: !appearance.edgeVignette })}
        />
        <ToggleRow
          title="Subtle grain"
          description="Light film texture over the backdrop to keep gradients smooth and crisp."
          checked={appearance.grain}
          ariaLabel="Toggle subtle grain"
          onToggle={() => update({ grain: !appearance.grain })}
        />
        <ToggleRow
          title="Smooth transitions"
          description="Animate tab and page changes. Turn off for instant snappy switching."
          checked={appearance.smoothTransitions}
          ariaLabel="Toggle smooth transitions"
          onToggle={() => update({ smoothTransitions: !appearance.smoothTransitions })}
        />
        <ToggleRow
          title="Idle calm"
          description="Gently softens and slows background motion after brief inactivity."
          checked={appearance.idleCalm}
          disabled={!animationEnabled}
          ariaLabel="Toggle idle calm"
          onToggle={() => update({ idleCalm: !appearance.idleCalm })}
        />
      </CollapsibleCard>
    </div>
  );
}

export default AppearancePage;
