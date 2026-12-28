export const MOBILE_SWIPE_BREAKPOINT_PX = 768;
export const DRAWER_EDGE_ZONE_PX = 44;
export const SWIPE_AXIS_LOCK_PX = 10;
export const TAB_SWIPE_DISTANCE_PX = 72;
export const TAB_SWIPE_FLICK_DISTANCE_PX = 38;
export const TAB_SWIPE_FLICK_VELOCITY = 0.48; // px/ms
export const DRAWER_OPEN_RATIO = 0.32;
export const DRAWER_CLOSE_RATIO = 0.28;
export const DRAWER_FLICK_VELOCITY = 0.45; // px/ms
export const DRAWER_FLICK_MIN_PX = 32;

export type SwipeGestureMode = 'drawer-open' | 'drawer-close' | 'tab-switch';

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function isMobileSwipeViewport(width: number): boolean {
  return width < MOBILE_SWIPE_BREAKPOINT_PX;
}

/**
 * Determine whether a horizontal move should lock as horizontal swipe, vertical scroll, or wait.
 */
export function resolveSwipeAxis(
  dx: number,
  dy: number,
  lockThreshold = SWIPE_AXIS_LOCK_PX
): 'pending' | 'horizontal' | 'vertical' {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absX < lockThreshold && absY < lockThreshold) return 'pending';
  // Favor vertical scrolling slightly so diagonal scroll never triggers tab switches
  if (absY >= absX * 0.85) return 'vertical';
  return 'horizontal';
}

/**
 * Compute target route index when swiping horizontally across workspace tabs.
 * Swiping left (dx < 0) advances forward; swiping right (dx > 0) goes back.
 */
export function getNextRouteBySwipe<T extends string>(
  routes: readonly T[],
  current: T,
  direction: 'next' | 'prev'
): T | null {
  const idx = routes.indexOf(current);
  if (idx === -1) return null;
  const targetIdx = direction === 'next' ? idx + 1 : idx - 1;
  if (targetIdx < 0 || targetIdx >= routes.length) return null;
  return routes[targetIdx];
}

export function shouldCommitTabSwipe(
  dx: number,
  velocityPxPerMs: number
): 'next' | 'prev' | null {
  const absX = Math.abs(dx);
  const absV = Math.abs(velocityPxPerMs);
  const distanceHit = absX >= TAB_SWIPE_DISTANCE_PX;
  const flickHit = absX >= TAB_SWIPE_FLICK_DISTANCE_PX && absV >= TAB_SWIPE_FLICK_VELOCITY;
  if (!distanceHit && !flickHit) return null;
  return dx < 0 ? 'next' : 'prev';
}

export function shouldOpenDrawerFromDrag(
  progress: number,
  dx: number,
  velocityPxPerMs: number
): boolean {
  if (progress >= DRAWER_OPEN_RATIO) return true;
  return dx >= DRAWER_FLICK_MIN_PX && velocityPxPerMs >= DRAWER_FLICK_VELOCITY;
}

export function shouldCloseDrawerFromDrag(
  progress: number,
  dx: number,
  velocityPxPerMs: number
): boolean {
  if (progress <= 1 - DRAWER_CLOSE_RATIO) return true;
  return dx <= -DRAWER_FLICK_MIN_PX && velocityPxPerMs <= -DRAWER_FLICK_VELOCITY;
}

/**
 * Soft rubber-band resistance for tab drag feedback and end-of-list bounce.
 */
export function applyTabDragResistance(dx: number, hasTargetInDirection: boolean): number {
  if (hasTargetInDirection) {
    return Math.max(-96, Math.min(96, dx * 0.42));
  }
  return Math.max(-28, Math.min(28, dx * 0.16));
}

const INTERACTIVE_SWIPE_EXCLUSION_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable="true"]',
  '[role="slider"]',
  '[role="tablist"]',
  '.mobile-scroll-tabs',
  'pre',
  'table',
  '[data-no-swipe]',
].join(', ');

/**
 * Returns true if the touch started inside a control or horizontally scrollable region
 * that should keep its own native touch interaction.
 */
export function isTouchTargetExcludedFromTabSwipe(target: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) {
    return false;
  }
  if (target.closest(INTERACTIVE_SWIPE_EXCLUSION_SELECTOR)) {
    return true;
  }
  let el: Element | null = target;
  while (el && el !== document.body && el !== document.documentElement) {
    if (el instanceof HTMLElement && el.scrollWidth > el.clientWidth + 4) {
      const style = window.getComputedStyle(el);
      const overflowX = style.overflowX;
      if (overflowX === 'auto' || overflowX === 'scroll') {
        return true;
      }
    }
    el = el.parentElement;
  }
  return false;
}
