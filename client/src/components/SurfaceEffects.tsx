import { useEffect, useRef } from 'react';

interface SurfaceEffectsProps {
  clickRipples: boolean;
  edgeVignette: boolean;
  magneticButtons: boolean;
  idleCalm: boolean;
}

const INTERACTIVE_SELECTOR =
  'button, a, input, select, textarea, label, summary, [contenteditable="true"], [role="button"], [role="radio"], [role="switch"], [role="tab"], [role="slider"], [role="checkbox"], [role="option"], [role="menuitem"], .glass-modal';

const MAGNETIC_SELECTOR =
  '.btn-primary, .btn-success, .btn-danger, .btn-secondary, .btn-soft, .btn-danger-outline, .btn-ghost, .nav-item-3d';
const MAGNETIC_EXCLUDED_SELECTOR = '[role="tab"], [role="radio"]';
const IDLE_DELAY_MS = 45_000;

interface MagneticState {
  cx: number;
  cy: number;
  tx: number;
  ty: number;
  restCenterX: number;
  restCenterY: number;
  restWidth: number;
  restHeight: number;
}

const MAGNETIC_LERP_ACTIVE = 0.24;
const MAGNETIC_LERP_SETTLE = 0.14;
const MAGNETIC_EPS = 0.02;

function getMagneticMaxShift(el: HTMLElement): number {
  if (el.classList.contains('btn-primary')) return 6;
  if (el.classList.contains('btn-success')) return 5.5;
  if (el.classList.contains('nav-item-3d')) return 4.5;
  if (el.classList.contains('btn-danger')) return 4;
  if (
    el.classList.contains('btn-secondary') ||
    el.classList.contains('btn-soft') ||
    el.classList.contains('btn-danger-outline')
  ) {
    return 3;
  }
  if (el.classList.contains('btn-ghost')) return 1.5;
  return 0;
}

/**
 * Lightweight zero-rerender overlay & delegated listener controller for
 * optional surface effects: edge vignette, click ripples, magnetic buttons,
 * and idle-calm dimming.
 */
export function SurfaceEffects({
  clickRipples,
  edgeVignette,
  magneticButtons,
  idleCalm,
}: SurfaceEffectsProps) {
  const rippleLayerRef = useRef<HTMLDivElement | null>(null);

  // Expanding click ripples on open canvas areas
  useEffect(() => {
    const layer = rippleLayerRef.current;
    if (!clickRipples || !layer || typeof window === 'undefined') return;

    const activeTimers = new Set<number>();

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target && target.closest(INTERACTIVE_SELECTOR)) return;

      const dot = document.createElement('span');
      dot.className = 'surface-click-ripple';
      dot.style.left = `${e.clientX}px`;
      dot.style.top = `${e.clientY}px`;
      let fallbackTimer: number | null = null;
      const cleanup = () => {
        if (fallbackTimer !== null) {
          window.clearTimeout(fallbackTimer);
          activeTimers.delete(fallbackTimer);
          fallbackTimer = null;
        }
        dot.remove();
      };
      dot.addEventListener('animationend', cleanup, { once: true });
      fallbackTimer = window.setTimeout(cleanup, 800);
      activeTimers.add(fallbackTimer);
      layer.appendChild(dot);

      // Keep DOM bounded during rapid clicking
      while (layer.childElementCount > 12) {
        layer.firstElementChild?.remove();
      }
    };

    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      for (const timer of activeTimers) {
        window.clearTimeout(timer);
      }
      activeTimers.clear();
      layer.replaceChildren();
    };
  }, [clickRipples]);

  // Smooth frame-rate-independent magnetic pull with soft tanh falloff and multi-element settle
  useEffect(() => {
    if (!magneticButtons || typeof window === 'undefined') return;
    if (window.matchMedia?.('(hover: none) and (pointer: coarse)').matches) {
      return;
    }

    const states = new Map<HTMLElement, MagneticState>();
    let activeEl: HTMLElement | null = null;
    let rafId: number | null = null;
    let lastTime = 0;

    const isElementUsable = (el: HTMLElement | null): el is HTMLElement =>
      el !== null &&
      el.isConnected &&
      !el.matches(MAGNETIC_EXCLUDED_SELECTOR) &&
      el.closest('[role="tablist"]') === null &&
      !(el as HTMLButtonElement).disabled &&
      el.getAttribute('aria-disabled') !== 'true';

    const clearElementStyles = (el: HTMLElement) => {
      el.style.translate = '';
      el.style.willChange = '';
    };

    const measureRestBounds = (el: HTMLElement, currentX: number, currentY: number) => {
      const rect = el.getBoundingClientRect();
      return {
        restWidth: rect.width,
        restHeight: rect.height,
        restCenterX: rect.left + rect.width * 0.5 - currentX,
        restCenterY: rect.top + rect.height * 0.5 - currentY,
      };
    };

    const tick = (now: number) => {
      const dt = lastTime === 0 ? 16.6667 : Math.min(48, Math.max(1, now - lastTime));
      lastTime = now;
      const frameScale = dt / 16.6667;
      const activeAlpha = 1 - Math.pow(1 - MAGNETIC_LERP_ACTIVE, frameScale);
      const settleAlpha = 1 - Math.pow(1 - MAGNETIC_LERP_SETTLE, frameScale);

      for (const [el, s] of states) {
        if (!el.isConnected) {
          states.delete(el);
          if (activeEl === el) activeEl = null;
          continue;
        }

        const isActive = el === activeEl;
        const alpha = isActive ? activeAlpha : settleAlpha;
        s.cx += (s.tx - s.cx) * alpha;
        s.cy += (s.ty - s.cy) * alpha;

        const settled =
          !isActive &&
          Math.abs(s.cx) < MAGNETIC_EPS &&
          Math.abs(s.cy) < MAGNETIC_EPS;

        if (settled) {
          clearElementStyles(el);
          states.delete(el);
          continue;
        }

        if (
          Math.abs(s.tx - s.cx) < MAGNETIC_EPS &&
          Math.abs(s.ty - s.cy) < MAGNETIC_EPS
        ) {
          s.cx = s.tx;
          s.cy = s.ty;
        }

        el.style.translate = `${s.cx.toFixed(2)}px ${s.cy.toFixed(2)}px`;
      }

      // Stop the loop once every element has either settled or reached its stationary target
      let needsAnotherFrame = false;
      for (const [el, s] of states) {
        if (el !== activeEl) {
          needsAnotherFrame = true;
          break;
        }
        if (Math.abs(s.tx - s.cx) >= MAGNETIC_EPS || Math.abs(s.ty - s.cy) >= MAGNETIC_EPS) {
          needsAnotherFrame = true;
          break;
        }
      }

      if (needsAnotherFrame) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        rafId = null;
        lastTime = 0;
      }
    };

    const schedule = () => {
      if (rafId === null) {
        lastTime = 0;
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const releaseActive = () => {
      if (!activeEl) return;
      const prev = states.get(activeEl);
      if (prev) {
        prev.tx = 0;
        prev.ty = 0;
        schedule();
      }
      activeEl = null;
    };

    const invalidateAll = () => {
      activeEl = null;
      for (const [el, s] of states) {
        if (!el.isConnected) {
          states.delete(el);
          continue;
        }
        s.tx = 0;
        s.ty = 0;
      }
      if (states.size > 0) {
        schedule();
      }
    };

    const onMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      if (activeEl && !activeEl.isConnected) {
        states.delete(activeEl);
        activeEl = null;
      }

      const target = e.target instanceof Element ? e.target : null;
      const candidate = target?.closest<HTMLElement>(MAGNETIC_SELECTOR) ?? null;
      const usable = isElementUsable(candidate) ? candidate : null;

      if (activeEl && activeEl !== usable) {
        releaseActive();
      }
      if (!usable) return;

      const maxShift = getMagneticMaxShift(usable);
      if (maxShift <= 0) return;

      let state = states.get(usable);
      if (activeEl !== usable) {
        const currentX = state?.cx ?? 0;
        const currentY = state?.cy ?? 0;
        const bounds = measureRestBounds(usable, currentX, currentY);
        if (state) {
          state.restWidth = bounds.restWidth;
          state.restHeight = bounds.restHeight;
          state.restCenterX = bounds.restCenterX;
          state.restCenterY = bounds.restCenterY;
        } else {
          state = {
            cx: 0,
            cy: 0,
            tx: 0,
            ty: 0,
            ...bounds,
          };
          states.set(usable, state);
        }
        usable.style.willChange = 'translate';
        activeEl = usable;
      }

      if (!state || state.restWidth === 0 || state.restHeight === 0) return;

      const nx = (e.clientX - state.restCenterX) / (state.restWidth * 0.5);
      const ny = (e.clientY - state.restCenterY) / (state.restHeight * 0.5);
      // Soft hyperbolic tangent falloff eliminates hard clamp walls near button edges
      state.tx = Math.tanh(nx * 0.95) * maxShift;
      state.ty = Math.tanh(ny * 0.95) * maxShift;
      schedule();
    };

    const onClick = () => {
      if (!activeEl) return;
      const clicked = activeEl;
      queueMicrotask(() => {
        if (activeEl === clicked && !isElementUsable(clicked)) {
          releaseActive();
        }
      });
    };

    const onImmediateReset = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      lastTime = 0;
      activeEl = null;
      for (const el of states.keys()) {
        clearElementStyles(el);
      }
      states.clear();
    };

    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointercancel', invalidateAll, { passive: true });
    window.addEventListener('click', onClick, { passive: true });
    window.addEventListener('scroll', onImmediateReset, { passive: true });
    window.addEventListener('resize', onImmediateReset, { passive: true });
    window.addEventListener('blur', invalidateAll);
    document.addEventListener('pointerleave', invalidateAll);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointercancel', invalidateAll);
      window.removeEventListener('click', onClick);
      window.removeEventListener('scroll', onImmediateReset);
      window.removeEventListener('resize', onImmediateReset);
      window.removeEventListener('blur', invalidateAll);
      document.removeEventListener('pointerleave', invalidateAll);
      onImmediateReset();
    };
  }, [magneticButtons]);

  // Idle-calm mode: softens background animation after brief inactivity
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const root = document.documentElement;
    if (!idleCalm) {
      delete root.dataset.idle;
      return;
    }

    let timer: number | null = null;
    let lastResetAt = 0;
    const setIdle = () => {
      root.dataset.idle = 'true';
    };
    const resetIdle = () => {
      const wasIdle = root.dataset.idle === 'true';
      if (wasIdle) {
        delete root.dataset.idle;
      }
      const now = Date.now();
      if (!wasIdle && now - lastResetAt < 300) return;
      lastResetAt = now;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(setIdle, IDLE_DELAY_MS);
    };

    resetIdle();
    window.addEventListener('pointermove', resetIdle, { passive: true });
    window.addEventListener('pointerdown', resetIdle, { passive: true });
    window.addEventListener('keydown', resetIdle, { passive: true });
    window.addEventListener('scroll', resetIdle, { passive: true });
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      delete root.dataset.idle;
      window.removeEventListener('pointermove', resetIdle);
      window.removeEventListener('pointerdown', resetIdle);
      window.removeEventListener('keydown', resetIdle);
      window.removeEventListener('scroll', resetIdle);
    };
  }, [idleCalm]);

  return (
    <>
      {edgeVignette && <div className="edge-vignette-overlay" aria-hidden="true" />}
      {clickRipples && (
        <div
          ref={rippleLayerRef}
          className="surface-click-ripple-layer"
          aria-hidden="true"
        />
      )}
    </>
  );
}
