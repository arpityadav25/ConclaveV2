import React, { useCallback, useEffect, useRef } from 'react';

export interface TiltCardProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Maximum tilt angle in degrees along each axis (default: 7). */
  maxTilt?: number;
  /** Vertical lift in px on hover (default: 4). */
  liftPx?: number;
  /** Slight scale factor on hover (default: 1.015). */
  scaleOnHover?: number;
  /**
   * When true, smoothly levels the tilt rotation while a form control inside
   * the card has focus (keeps inputs/select popups steady while retaining glow).
   */
  flattenOnFocus?: boolean;
  children: React.ReactNode;
}

interface TiltState {
  rx: number;
  ry: number;
  gx: number;
  gy: number;
  lift: number;
  scale: number;
  glare: number;
}

const REST_STATE: TiltState = {
  rx: 0,
  ry: 0,
  gx: 50,
  gy: 50,
  lift: 0,
  scale: 1,
  glare: 0,
};

const LERP_ACTIVE = 0.16;
const LERP_SETTLE = 0.11;
const EPS = 0.015;

/**
 * Smooth, spring-lerped hardware-accelerated CSS 3D tilt wrapper with a
 * cursor-following specular face sheen and illuminated glass rim border.
 * Clears inline transform completely at rest and respects reduced motion.
 */
export function TiltCard({
  maxTilt = 7,
  liftPx = 4,
  scaleOnHover = 1.015,
  flattenOnFocus = false,
  className = '',
  onPointerMove,
  onPointerLeave,
  onPointerEnter,
  onFocusCapture,
  onBlurCapture,
  children,
  ...rest
}: TiltCardProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const reducedMotionRef = useRef(false);
  const hoveringRef = useRef(false);
  const focusedRef = useRef(false);

  const currentRef = useRef<TiltState>({ ...REST_STATE });
  const targetRef = useRef<TiltState>({ ...REST_STATE });

  const stopLoop = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const step = useCallback(() => {
    const el = ref.current;
    if (!el) {
      rafRef.current = null;
      return;
    }

    const cur = currentRef.current;
    const tgt = targetRef.current;
    const k = hoveringRef.current ? LERP_ACTIVE : LERP_SETTLE;

    cur.rx += (tgt.rx - cur.rx) * k;
    cur.ry += (tgt.ry - cur.ry) * k;
    cur.gx += (tgt.gx - cur.gx) * k;
    cur.gy += (tgt.gy - cur.gy) * k;
    cur.lift += (tgt.lift - cur.lift) * k;
    cur.scale += (tgt.scale - cur.scale) * k;
    cur.glare += (tgt.glare - cur.glare) * k;

    const settled =
      !hoveringRef.current &&
      Math.abs(cur.rx) < EPS &&
      Math.abs(cur.ry) < EPS &&
      Math.abs(cur.lift) < 0.05 &&
      Math.abs(cur.scale - 1) < 0.001 &&
      Math.abs(cur.glare) < 0.01;

    if (settled) {
      currentRef.current = { ...REST_STATE };
      el.style.transform = '';
      el.style.setProperty('--glare-opacity', '0');
      el.style.removeProperty('--sx');
      el.style.removeProperty('--sy');
      el.dataset.tilting = 'false';
      rafRef.current = null;
      return;
    }

    const shadowX = (-cur.ry * 2.1).toFixed(1);
    const shadowY = (14 + cur.lift * 1.4 + cur.rx * 1.4).toFixed(1);

    el.style.transform = `perspective(920px) translateY(${(-cur.lift).toFixed(2)}px) rotateX(${cur.rx.toFixed(2)}deg) rotateY(${cur.ry.toFixed(2)}deg) scale(${cur.scale.toFixed(4)})`;
    el.style.setProperty('--gx', `${cur.gx.toFixed(1)}%`);
    el.style.setProperty('--gy', `${cur.gy.toFixed(1)}%`);
    el.style.setProperty('--glare-opacity', cur.glare.toFixed(3));
    el.style.setProperty('--sx', `${shadowX}px`);
    el.style.setProperty('--sy', `${shadowY}px`);

    const moving =
      Math.abs(tgt.rx - cur.rx) > EPS ||
      Math.abs(tgt.ry - cur.ry) > EPS ||
      Math.abs(tgt.gx - cur.gx) > 0.1 ||
      Math.abs(tgt.gy - cur.gy) > 0.1 ||
      Math.abs(tgt.lift - cur.lift) > 0.05 ||
      Math.abs(tgt.scale - cur.scale) > 0.0005 ||
      Math.abs(tgt.glare - cur.glare) > 0.005;

    if (moving) {
      rafRef.current = window.requestAnimationFrame(step);
    } else {
      rafRef.current = null;
    }
  }, []);

  const ensureLoop = useCallback(() => {
    if (rafRef.current === null && typeof window !== 'undefined') {
      rafRef.current = window.requestAnimationFrame(step);
    }
  }, [step]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => {
      reducedMotionRef.current = reduced.matches;
      if (reduced.matches) {
        hoveringRef.current = false;
        targetRef.current = { ...REST_STATE };
        currentRef.current = { ...REST_STATE };
        stopLoop();
        const el = ref.current;
        if (el) {
          el.style.transform = '';
          el.style.setProperty('--glare-opacity', '0');
          el.dataset.tilting = 'false';
        }
      }
    };
    update();
    reduced.addEventListener?.('change', update);
    return () => {
      reduced.removeEventListener?.('change', update);
      stopLoop();
    };
  }, [stopLoop]);

  const handleEnter = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      onPointerEnter?.(e);
      if (reducedMotionRef.current || e.pointerType === 'touch') return;
      hoveringRef.current = true;
      if (ref.current) ref.current.dataset.tilting = 'true';
      targetRef.current.glare = 1;
      if (!flattenOnFocus || !focusedRef.current) {
        targetRef.current.lift = liftPx;
        targetRef.current.scale = scaleOnHover;
      }
      ensureLoop();
    },
    [ensureLoop, flattenOnFocus, liftPx, onPointerEnter, scaleOnHover]
  );

  const handleMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      onPointerMove?.(e);
      if (reducedMotionRef.current || e.pointerType === 'touch') return;
      const el = ref.current;
      if (!el) return;

      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;

      const px = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      const py = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
      const level = flattenOnFocus && focusedRef.current;

      hoveringRef.current = true;
      el.dataset.tilting = 'true';
      targetRef.current = {
        rx: level ? 0 : (0.5 - py) * 2 * maxTilt,
        ry: level ? 0 : (px - 0.5) * 2 * maxTilt,
        gx: px * 100,
        gy: py * 100,
        lift: level ? 1 : liftPx,
        scale: level ? 1 : scaleOnHover,
        glare: 1,
      };
      ensureLoop();
    },
    [ensureLoop, flattenOnFocus, liftPx, maxTilt, onPointerMove, scaleOnHover]
  );

  const handleLeave = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      onPointerLeave?.(e);
      if (!hoveringRef.current && ref.current?.dataset.tilting !== 'true' && rafRef.current === null) {
        return;
      }
      hoveringRef.current = false;
      targetRef.current = {
        ...targetRef.current,
        rx: 0,
        ry: 0,
        lift: 0,
        scale: 1,
        glare: 0,
      };
      ensureLoop();
    },
    [ensureLoop, onPointerLeave]
  );

  const handleFocusCapture = useCallback(
    (e: React.FocusEvent<HTMLDivElement>) => {
      onFocusCapture?.(e);
      if (!flattenOnFocus) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        focusedRef.current = true;
        targetRef.current = {
          ...targetRef.current,
          rx: 0,
          ry: 0,
          lift: 1,
          scale: 1,
        };
        ensureLoop();
      }
    },
    [ensureLoop, flattenOnFocus, onFocusCapture]
  );

  const handleBlurCapture = useCallback(
    (e: React.FocusEvent<HTMLDivElement>) => {
      onBlurCapture?.(e);
      if (!flattenOnFocus) return;
      const next = e.relatedTarget as HTMLElement | null;
      if (!next || !ref.current?.contains(next)) {
        focusedRef.current = false;
      }
    },
    [flattenOnFocus, onBlurCapture]
  );

  return (
    <div
      ref={ref}
      className={`tilt-3d ${className}`.trim()}
      onPointerEnter={handleEnter}
      onPointerMove={handleMove}
      onPointerLeave={handleLeave}
      onFocusCapture={handleFocusCapture}
      onBlurCapture={handleBlurCapture}
      {...rest}
    >
      {children}
    </div>
  );
}
