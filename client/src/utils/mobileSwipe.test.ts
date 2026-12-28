import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyTabDragResistance,
  clamp01,
  getNextRouteBySwipe,
  isMobileSwipeViewport,
  resolveSwipeAxis,
  shouldCloseDrawerFromDrag,
  shouldCommitTabSwipe,
  shouldOpenDrawerFromDrag,
} from './mobileSwipe';

const ROUTES = ['chat', 'requirements', 'collab', 'agents', 'models', 'tags', 'appearance', 'settings'] as const;

test('isMobileSwipeViewport strictly isolates gestures below 768px', () => {
  assert.equal(isMobileSwipeViewport(360), true);
  assert.equal(isMobileSwipeViewport(767), true);
  assert.equal(isMobileSwipeViewport(768), false);
  assert.equal(isMobileSwipeViewport(1440), false);
});

test('resolveSwipeAxis waits until threshold and favors vertical scrolling', () => {
  assert.equal(resolveSwipeAxis(4, 3), 'pending');
  assert.equal(resolveSwipeAxis(18, 4), 'horizontal');
  assert.equal(resolveSwipeAxis(-20, 8), 'horizontal');
  assert.equal(resolveSwipeAxis(12, 12), 'vertical');
  assert.equal(resolveSwipeAxis(8, 16), 'vertical');
});

test('getNextRouteBySwipe navigates in sidebar order and stops at boundaries', () => {
  assert.equal(getNextRouteBySwipe(ROUTES, 'chat', 'next'), 'requirements');
  assert.equal(getNextRouteBySwipe(ROUTES, 'chat', 'prev'), null);
  assert.equal(getNextRouteBySwipe(ROUTES, 'settings', 'next'), null);
  assert.equal(getNextRouteBySwipe(ROUTES, 'settings', 'prev'), 'appearance');
  assert.equal(getNextRouteBySwipe(ROUTES, 'collab', 'next'), 'agents');
});

test('shouldCommitTabSwipe commits on distance or fast flick only', () => {
  assert.equal(shouldCommitTabSwipe(-80, 0.2), 'next');
  assert.equal(shouldCommitTabSwipe(80, -0.2), 'prev');
  assert.equal(shouldCommitTabSwipe(-45, -0.6), 'next');
  assert.equal(shouldCommitTabSwipe(45, 0.6), 'prev');
  assert.equal(shouldCommitTabSwipe(-30, -0.8), null);
  assert.equal(shouldCommitTabSwipe(-55, -0.2), null);
});

test('drawer open and close thresholds respond to drag progress and quick flicks', () => {
  assert.equal(shouldOpenDrawerFromDrag(0.35, 90, 0.1), true);
  assert.equal(shouldOpenDrawerFromDrag(0.2, 42, 0.55), true);
  assert.equal(shouldOpenDrawerFromDrag(0.2, 42, 0.2), false);

  assert.equal(shouldCloseDrawerFromDrag(0.7, -80, -0.1), true);
  assert.equal(shouldCloseDrawerFromDrag(0.85, -40, -0.6), true);
  assert.equal(shouldCloseDrawerFromDrag(0.85, -20, -0.8), false);
});

test('clamp01 and applyTabDragResistance clamp values cleanly', () => {
  assert.equal(clamp01(-0.5), 0);
  assert.equal(clamp01(0.42), 0.42);
  assert.equal(clamp01(1.8), 1);
  assert.equal(clamp01(Number.NaN), 0);

  assert.ok(applyTabDragResistance(-100, true) < applyTabDragResistance(-100, false));
  assert.equal(applyTabDragResistance(500, true), 96);
  assert.equal(applyTabDragResistance(-500, false), -28);
});
