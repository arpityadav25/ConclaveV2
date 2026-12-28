import { useEffect, useRef } from 'react';

interface AmbientCursorGlowProps {
  userEnabled?: boolean;
}

const GLOW_HALF_SIZE = 600;

/**
 * Smooth cursor-following ambient spotlight behind the frosted-glass canvas.
 * Translates a pre-rasterized radial gradient via GPU transform (zero gradient
 * re-rasterization and zero React re-renders).
 */
export function AmbientCursorGlow({ userEnabled = false }: AmbientCursorGlowProps) {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof window === 'undefined') return;
    if (!userEnabled && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      return;
    }

    let tx = window.innerWidth * 0.5;
    let ty = window.innerHeight * 0.35;
    let cx = tx;
    let cy = ty;
    let raf: number | null = null;
    let active = false;

    const applyCoords = (x: number, y: number) => {
      el.style.transform = `translate3d(${(x - GLOW_HALF_SIZE).toFixed(1)}px, ${(y - GLOW_HALF_SIZE).toFixed(1)}px, 0)`;
    };

    const tick = () => {
      cx += (tx - cx) * 0.14;
      cy += (ty - cy) * 0.14;
      applyCoords(cx, cy);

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
        cx = tx;
        cy = ty;
        applyCoords(cx, cy);
        el.dataset.active = 'true';
      }
      schedule();
    };

    const onLeave = () => {
      active = false;
      el.dataset.active = 'false';
      if (raf !== null) {
        window.cancelAnimationFrame(raf);
        raf = null;
      }
    };

    window.addEventListener('pointermove', onMove, { passive: true });
    document.addEventListener('pointerleave', onLeave);
    return () => {
      window.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerleave', onLeave);
      if (raf !== null) window.cancelAnimationFrame(raf);
    };
  }, [userEnabled]);

  return (
    <div
      className="ambient-cursor-glow-stage"
      aria-hidden="true"
    >
      <div
        ref={ref}
        className="ambient-cursor-glow"
        data-user-enabled={userEnabled ? 'true' : undefined}
        aria-hidden="true"
      />
    </div>
  );
}
