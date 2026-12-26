import { useEffect, useRef } from 'react';

/**
 * Smooth cursor-following ambient spotlight behind the frosted-glass canvas.
 * Uses rAF interpolation and zero React re-renders; hidden under reduced motion.
 */
export function AmbientCursorGlow() {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof window === 'undefined') return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;

    let tx = window.innerWidth * 0.5;
    let ty = window.innerHeight * 0.35;
    let cx = tx;
    let cy = ty;
    let raf: number | null = null;
    let active = false;

    const tick = () => {
      cx += (tx - cx) * 0.085;
      cy += (ty - cy) * 0.085;
      el.style.setProperty('--cx', `${cx.toFixed(1)}px`);
      el.style.setProperty('--cy', `${cy.toFixed(1)}px`);

      if (Math.abs(tx - cx) > 0.4 || Math.abs(ty - cy) > 0.4) {
        raf = window.requestAnimationFrame(tick);
      } else {
        raf = null;
      }
    };

    const schedule = () => {
      if (raf === null) raf = window.requestAnimationFrame(tick);
    };

    const onMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      tx = e.clientX;
      ty = e.clientY;
      if (!active) {
        active = true;
        el.dataset.active = 'true';
      }
      schedule();
    };

    const onLeave = () => {
      active = false;
      el.dataset.active = 'false';
    };

    window.addEventListener('pointermove', onMove, { passive: true });
    document.addEventListener('pointerleave', onLeave);
    return () => {
      window.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerleave', onLeave);
      if (raf !== null) window.cancelAnimationFrame(raf);
    };
  }, []);

  return <div ref={ref} className="ambient-cursor-glow" aria-hidden="true" />;
}
