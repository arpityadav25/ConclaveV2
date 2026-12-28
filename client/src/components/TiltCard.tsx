import React, { useCallback, useEffect, useRef } from 'react';

export interface TiltBaseOptions {
  /** Maximum tilt angle in degrees along each axis before size damping (default: 7). */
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
  /** Disables tilt reactions even when globally enabled. */
  tiltDisabled?: boolean;
}

export type TiltCardTag = 'div' | 'section' | 'article' | 'aside' | 'li';

export interface TiltCardProps
  extends React.HTMLAttributes<HTMLElement>,
    TiltBaseOptions {
  /** Semantic element tag to render (default: 'div'). */
  as?: TiltCardTag;
  children: React.ReactNode;
}

export interface TiltButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    TiltBaseOptions {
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

interface TiltCallbacks<T extends HTMLElement> {
  onPointerEnter?: React.PointerEventHandler<T>;
  onPointerMove?: React.PointerEventHandler<T>;
  onPointerLeave?: React.PointerEventHandler<T>;
  onFocusCapture?: React.FocusEventHandler<T>;
  onBlurCapture?: React.FocusEventHandler<T>;
}

function useTilt3D<T extends HTMLElement>(
  options: TiltBaseOptions,
  callbacks: TiltCallbacks<T>
) {
  const {
    maxTilt = 7,
    liftPx = 4,
    scaleOnHover = 1.015,
    flattenOnFocus = false,
    tiltDisabled = false,
  } = options;
  const {
    onPointerEnter,
    onPointerMove,
    onPointerLeave,
    onFocusCapture,
    onBlurCapture,
  } = callbacks;

  const ref = useRef<T | null>(null);
  const rafRef = useRef<number | null>(null);
  const reducedMotionRef = useRef(false);
  const hoveringRef = useRef(false);
  const focusedRef = useRef(false);

  const currentRef = useRef<TiltState>({ ...REST_STATE });
  const targetRef = useRef<TiltState>({ ...REST_STATE });
  const rectRef = useRef<DOMRect | null>(null);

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
    const glowOff =
      typeof document !== 'undefined' &&
      document.documentElement.dataset.cursorGlow === 'off';
    const bordersOff =
      typeof document !== 'undefined' &&
      document.documentElement.dataset.spotlightBorders === 'off';
    const noPointerLight = glowOff && bordersOff;

    cur.rx += (tgt.rx - cur.rx) * k;
    cur.ry += (tgt.ry - cur.ry) * k;
    cur.lift += (tgt.lift - cur.lift) * k;
    cur.scale += (tgt.scale - cur.scale) * k;
    if (noPointerLight) {
      cur.glare = 0;
      tgt.glare = 0;
    } else {
      cur.gx += (tgt.gx - cur.gx) * k;
      cur.gy += (tgt.gy - cur.gy) * k;
      cur.glare += (tgt.glare - cur.glare) * k;
    }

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
      el.style.willChange = '';
      el.style.setProperty('--glare-opacity', '0');
      el.style.removeProperty('--gx');
      el.style.removeProperty('--gy');
      el.style.removeProperty('--sx');
      el.style.removeProperty('--sy');
      el.dataset.tilting = 'false';
      rafRef.current = null;
      return;
    }

    const hasTiltTransform =
      Math.abs(cur.rx) >= EPS ||
      Math.abs(cur.ry) >= EPS ||
      Math.abs(cur.lift) >= 0.05 ||
      Math.abs(cur.scale - 1) >= 0.0005;

    if (hasTiltTransform) {
      const shadowX = (-cur.ry * 2.1).toFixed(1);
      const shadowY = (14 + cur.lift * 1.4 + cur.rx * 1.4).toFixed(1);
      el.style.transform = `perspective(920px) translateY(${(-cur.lift).toFixed(2)}px) rotateX(${cur.rx.toFixed(2)}deg) rotateY(${cur.ry.toFixed(2)}deg) scale(${cur.scale.toFixed(4)})`;
      el.style.setProperty('--sx', `${shadowX}px`);
      el.style.setProperty('--sy', `${shadowY}px`);
    } else if (el.style.transform) {
      el.style.transform = '';
      el.style.removeProperty('--sx');
      el.style.removeProperty('--sy');
    }

    if (noPointerLight) {
      el.style.setProperty('--glare-opacity', '0');
      el.style.removeProperty('--gx');
      el.style.removeProperty('--gy');
    } else {
      el.style.setProperty('--gx', `${cur.gx.toFixed(1)}%`);
      el.style.setProperty('--gy', `${cur.gy.toFixed(1)}%`);
      el.style.setProperty('--glare-opacity', cur.glare.toFixed(3));
    }

    const moving =
      Math.abs(tgt.rx - cur.rx) > EPS ||
      Math.abs(tgt.ry - cur.ry) > EPS ||
      Math.abs(tgt.lift - cur.lift) > 0.05 ||
      Math.abs(tgt.scale - cur.scale) > 0.0005 ||
      (!noPointerLight &&
        (Math.abs(tgt.gx - cur.gx) > 0.1 ||
          Math.abs(tgt.gy - cur.gy) > 0.1 ||
          Math.abs(tgt.glare - cur.glare) > 0.005));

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

  const settleToRest = useCallback(() => {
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
  }, [ensureLoop]);

  const clearGlareImmediate = useCallback(() => {
    targetRef.current.glare = 0;
    targetRef.current.gx = REST_STATE.gx;
    targetRef.current.gy = REST_STATE.gy;
    currentRef.current.glare = 0;
    currentRef.current.gx = REST_STATE.gx;
    currentRef.current.gy = REST_STATE.gy;
    const el = ref.current;
    if (el) {
      el.style.setProperty('--glare-opacity', '0');
      el.style.removeProperty('--gx');
      el.style.removeProperty('--gy');
    }
  }, []);

  const resetTiltImmediate = useCallback(() => {
    hoveringRef.current = false;
    targetRef.current = { ...REST_STATE };
    currentRef.current = { ...REST_STATE };
    stopLoop();
    const el = ref.current;
    if (el) {
      el.style.transform = '';
      el.style.willChange = '';
      el.style.setProperty('--glare-opacity', '0');
      el.style.removeProperty('--gx');
      el.style.removeProperty('--gy');
      el.style.removeProperty('--sx');
      el.style.removeProperty('--sy');
      el.dataset.tilting = 'false';
    }
    rectRef.current = null;
  }, [stopLoop]);

  const isCursorGlowDisabled = useCallback(() => {
    if (typeof document !== 'undefined') {
      return document.documentElement.dataset.cursorGlow === 'off';
    }
    return false;
  }, []);

  const isSpotlightBordersDisabled = useCallback(() => {
    if (typeof document !== 'undefined') {
      return document.documentElement.dataset.spotlightBorders === 'off';
    }
    return false;
  }, []);

  const getTiltStrengthFactor = useCallback(() => {
    if (typeof document !== 'undefined') {
      const s = document.documentElement.dataset.tiltStrength;
      if (s === 'soft') return 0.55;
      if (s === 'strong') return 1.45;
    }
    return 1;
  }, []);

  const isTiltDisabled = useCallback(() => {
    if (tiltDisabled) return true;
    if (typeof document !== 'undefined') {
      const mode = document.documentElement.dataset.tilt;
      if (mode === 'off') return true;
      if (mode === 'on') return false;
    }
    return reducedMotionRef.current;
  }, [tiltDisabled]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const reduced =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;

    const syncDisabled = () => {
      if (reduced) reducedMotionRef.current = reduced.matches;
      const tiltOff = isTiltDisabled();
      const lightOff = isCursorGlowDisabled() && isSpotlightBordersDisabled();
      if (tiltOff && lightOff) {
        resetTiltImmediate();
      } else {
        if (lightOff) {
          clearGlareImmediate();
        }
        if (tiltOff) {
          targetRef.current.rx = 0;
          targetRef.current.ry = 0;
          targetRef.current.lift = 0;
          targetRef.current.scale = 1;
          currentRef.current.rx = 0;
          currentRef.current.ry = 0;
          currentRef.current.lift = 0;
          currentRef.current.scale = 1;
          const el = ref.current;
          if (el) {
            el.style.transform = '';
            el.style.removeProperty('--sx');
            el.style.removeProperty('--sy');
          }
        }
      }
    };

    syncDisabled();
    reduced?.addEventListener?.('change', syncDisabled);

    const observer =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => syncDisabled())
        : null;
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-tilt', 'data-tilt-strength', 'data-cursor-glow', 'data-spotlight-borders'],
    });

    const invalidateRect = () => {
      rectRef.current = null;
    };

    window.addEventListener('scroll', invalidateRect, { passive: true });
    window.addEventListener('resize', invalidateRect, { passive: true });

    return () => {
      window.removeEventListener('scroll', invalidateRect);
      window.removeEventListener('resize', invalidateRect);
      reduced?.removeEventListener?.('change', syncDisabled);
      observer?.disconnect();
      stopLoop();
    };
  }, [clearGlareImmediate, isCursorGlowDisabled, isSpotlightBordersDisabled, isTiltDisabled, resetTiltImmediate, stopLoop]);

  const isYieldingToChildCard = (target: EventTarget | null, el: T | null): boolean => {
    if (!el || !(target instanceof Element)) return false;
    const closestTilt = target.closest('.tilt-3d');
    return Boolean(closestTilt && closestTilt !== el);
  };

  const handleEnter = useCallback(
    (e: React.PointerEvent<T>) => {
      onPointerEnter?.(e);
      const tiltOff = isTiltDisabled();
      const lightOff = isCursorGlowDisabled() && isSpotlightBordersDisabled();
      if (tiltOff && lightOff) {
        resetTiltImmediate();
        return;
      }
      if (e.pointerType === 'touch') return;
      const el = ref.current;
      if (isYieldingToChildCard(e.target, el)) {
        settleToRest();
        return;
      }
      hoveringRef.current = true;
      const rect = el ? el.getBoundingClientRect() : null;
      rectRef.current = rect;
      if (el) {
        el.dataset.tilting = 'true';
        if (!tiltOff) el.style.willChange = 'transform';
      }
      if (lightOff) {
        clearGlareImmediate();
      } else {
        targetRef.current.glare = 1;
      }
      if (!tiltOff && (!flattenOnFocus || !focusedRef.current)) {
        const maxSide = rect ? Math.max(rect.width, rect.height, 340) : 340;
        const sizeScale = Math.min(1, 340 / maxSide);
        const strength = getTiltStrengthFactor();
        targetRef.current.lift = liftPx * Math.max(0.45, sizeScale) * strength;
        targetRef.current.scale = 1 + (scaleOnHover - 1) * Math.max(0.28, sizeScale) * Math.min(1.25, strength);
      }
      ensureLoop();
    },
    [
      clearGlareImmediate,
      ensureLoop,
      flattenOnFocus,
      getTiltStrengthFactor,
      isCursorGlowDisabled,
      isSpotlightBordersDisabled,
      isTiltDisabled,
      liftPx,
      onPointerEnter,
      resetTiltImmediate,
      scaleOnHover,
      settleToRest,
    ]
  );

  const handleMove = useCallback(
    (e: React.PointerEvent<T>) => {
      onPointerMove?.(e);
      const tiltOff = isTiltDisabled();
      const lightOff = isCursorGlowDisabled() && isSpotlightBordersDisabled();
      if (tiltOff && lightOff) {
        resetTiltImmediate();
        return;
      }
      if (e.pointerType === 'touch') return;
      const el = ref.current;
      if (!el) return;

      // Only the innermost hovered card under the pointer should tilt & glow
      if (isYieldingToChildCard(e.target, el)) {
        settleToRest();
        return;
      }

      const rect = rectRef.current ?? el.getBoundingClientRect();
      rectRef.current = rect;
      if (rect.width === 0 || rect.height === 0) return;

      const px = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      const py = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
      const level = tiltOff || (flattenOnFocus && focusedRef.current);

      // Adapt rotation & lift proportionally so large workspace cards stay poised
      const maxSide = Math.max(rect.width, rect.height, 340);
      const sizeScale = Math.min(1, 340 / maxSide);
      const strength = getTiltStrengthFactor();
      const effTilt = maxTilt * Math.max(0.32, sizeScale) * strength;
      const effLift = liftPx * Math.max(0.45, sizeScale) * strength;
      const effScale = 1 + (scaleOnHover - 1) * Math.max(0.28, sizeScale) * Math.min(1.25, strength);

      hoveringRef.current = true;
      el.dataset.tilting = 'true';
      if (lightOff) {
        clearGlareImmediate();
      }
      targetRef.current = {
        rx: level ? 0 : (0.5 - py) * 2 * effTilt,
        ry: level ? 0 : (px - 0.5) * 2 * effTilt,
        gx: lightOff ? REST_STATE.gx : px * 100,
        gy: lightOff ? REST_STATE.gy : py * 100,
        lift: tiltOff ? 0 : level ? 1 : effLift,
        scale: tiltOff ? 1 : level ? 1 : effScale,
        glare: lightOff ? 0 : 1,
      };
      ensureLoop();
    },
    [
      clearGlareImmediate,
      ensureLoop,
      flattenOnFocus,
      getTiltStrengthFactor,
      isCursorGlowDisabled,
      isSpotlightBordersDisabled,
      isTiltDisabled,
      liftPx,
      maxTilt,
      onPointerMove,
      resetTiltImmediate,
      scaleOnHover,
      settleToRest,
    ]
  );

  const handleLeave = useCallback(
    (e: React.PointerEvent<T>) => {
      onPointerLeave?.(e);
      rectRef.current = null;
      settleToRest();
    },
    [onPointerLeave, settleToRest]
  );

  const handleFocusCapture = useCallback(
    (e: React.FocusEvent<T>) => {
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
    (e: React.FocusEvent<T>) => {
      onBlurCapture?.(e);
      if (!flattenOnFocus) return;
      const next = e.relatedTarget as HTMLElement | null;
      if (!next || !ref.current?.contains(next)) {
        focusedRef.current = false;
      }
    },
    [flattenOnFocus, onBlurCapture]
  );

  return {
    ref,
    handleEnter,
    handleMove,
    handleLeave,
    handleFocusCapture,
    handleBlurCapture,
  };
}

/**
 * Smooth, spring-lerped hardware-accelerated CSS 3D tilt wrapper with a
 * cursor-following specular face sheen and illuminated glass rim border.
 * Adapts smoothly to card size, yields to nested cards, clears inline transform
 * at rest, and honors explicit data-tilt preference.
 */
export function TiltCard({
  as = 'div',
  maxTilt = 7,
  liftPx = 4,
  scaleOnHover = 1.015,
  flattenOnFocus = false,
  tiltDisabled = false,
  className = '',
  onPointerMove,
  onPointerLeave,
  onPointerEnter,
  onFocusCapture,
  onBlurCapture,
  children,
  ...rest
}: TiltCardProps) {
  const {
    ref,
    handleEnter,
    handleMove,
    handleLeave,
    handleFocusCapture,
    handleBlurCapture,
  } = useTilt3D<HTMLElement>(
    { maxTilt, liftPx, scaleOnHover, flattenOnFocus, tiltDisabled },
    { onPointerEnter, onPointerMove, onPointerLeave, onFocusCapture, onBlurCapture }
  );

  const Tag = as as React.ElementType;

  return (
    <Tag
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
    </Tag>
  );
}

/**
 * Interactive button card with the same pointer-following 3D tilt, specular
 * face sheen, and illuminated rim border as TiltCard.
 */
export function TiltButton({
  maxTilt = 7,
  liftPx = 4,
  scaleOnHover = 1.015,
  flattenOnFocus = false,
  tiltDisabled = false,
  disabled,
  className = '',
  onPointerMove,
  onPointerLeave,
  onPointerEnter,
  onFocusCapture,
  onBlurCapture,
  children,
  ...rest
}: TiltButtonProps) {
  const {
    ref,
    handleEnter,
    handleMove,
    handleLeave,
    handleFocusCapture,
    handleBlurCapture,
  } = useTilt3D<HTMLButtonElement>(
    {
      maxTilt,
      liftPx,
      scaleOnHover,
      flattenOnFocus,
      tiltDisabled: Boolean(disabled) || tiltDisabled,
    },
    { onPointerEnter, onPointerMove, onPointerLeave, onFocusCapture, onBlurCapture }
  );

  return (
    <button
      ref={ref}
      disabled={disabled}
      className={`tilt-3d ${className}`.trim()}
      onPointerEnter={handleEnter}
      onPointerMove={handleMove}
      onPointerLeave={handleLeave}
      onFocusCapture={handleFocusCapture}
      onBlurCapture={handleBlurCapture}
      {...rest}
    >
      {children}
    </button>
  );
}
