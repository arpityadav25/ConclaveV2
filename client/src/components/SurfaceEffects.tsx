import { useEffect, useRef } from 'react';

interface SurfaceEffectsProps {
  clickRipples: boolean;
  edgeVignette: boolean;
  magneticButtons: boolean;
  idleCalm: boolean;
}

const INTERACTIVE_SELECTOR =
  'button, a, input, select, textarea, label, [role="button"], [role="radio"], [role="switch"], [role="tab"], .glass-modal';

const MAGNETIC_SELECTOR = '.btn-primary, .nav-item-3d';
const IDLE_DELAY_MS = 45_000;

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

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target && target.closest(INTERACTIVE_SELECTOR)) return;

      const dot = document.createElement('span');
      dot.className = 'surface-click-ripple';
      dot.style.left = `${e.clientX}px`;
      dot.style.top = `${e.clientY}px`;
      const cleanup = () => dot.remove();
      dot.addEventListener('animationend', cleanup, { once: true });
      layer.appendChild(dot);

      // Keep DOM bounded during rapid clicking
      while (layer.childElementCount > 12) {
        layer.firstElementChild?.remove();
      }
    };

    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      layer.replaceChildren();
    };
  }, [clickRipples]);

  // Subtle magnetic pull on primary buttons and sidebar nav items (uses CSS translate so it composes with transform)
  useEffect(() => {
    if (!magneticButtons || typeof window === 'undefined') return;
    if (window.matchMedia?.('(hover: none) and (pointer: coarse)').matches) {
      return;
    }

    let activeEl: HTMLElement | null = null;
    const resetEl = (el: HTMLElement | null) => {
      if (!el) return;
      el.style.translate = '';
      el.style.transition = '';
    };

    const onMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      const target = e.target instanceof Element ? e.target : null;
      const candidate = target?.closest<HTMLElement>(MAGNETIC_SELECTOR) ?? null;
      const usable =
        candidate && !(candidate as HTMLButtonElement).disabled ? candidate : null;

      if (activeEl && activeEl !== usable) {
        resetEl(activeEl);
        activeEl = null;
      }
      if (!usable) return;

      const rect = usable.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      const dx = (e.clientX - (rect.left + rect.width * 0.5)) / rect.width;
      const dy = (e.clientY - (rect.top + rect.height * 0.5)) / rect.height;
      const maxShift = usable.classList.contains('nav-item-3d') ? 4.5 : 6;
      const tx = Math.max(-maxShift, Math.min(maxShift, dx * maxShift * 1.9));
      const ty = Math.max(-maxShift, Math.min(maxShift, dy * maxShift * 1.9));

      activeEl = usable;
      usable.style.transition = 'translate 120ms cubic-bezier(0.16, 1, 0.3, 1)';
      usable.style.translate = `${tx.toFixed(2)}px ${ty.toFixed(2)}px`;
    };

    const onLeave = () => {
      resetEl(activeEl);
      activeEl = null;
    };

    window.addEventListener('pointermove', onMove, { passive: true });
    document.addEventListener('pointerleave', onLeave);
    return () => {
      window.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerleave', onLeave);
      resetEl(activeEl);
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
    const setIdle = () => {
      root.dataset.idle = 'true';
    };
    const resetIdle = () => {
      if (root.dataset.idle === 'true') {
        delete root.dataset.idle;
      }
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
