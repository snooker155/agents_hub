/**
 * The button at the start of the phone's top bar (Layout.jsx). It opens the
 * app's menu, a drawer there. A page with a drawer of its own can put that
 * drawer's button in its place (`usePhoneLead`): the Chat page's list of
 * chats, which a phone reaches far more often than the menu. The menu is
 * then opened from inside the page's drawer (`openAppMenu`), where its
 * button stands in the same corner, so the same spot pressed twice gets to
 * it. The menu slides in over the page's drawer, which stays where it is
 * under it, so the menu's own cross is a step back to that drawer and not
 * past it to the page.
 *
 * One lead at a time: the page that is on the screen.
 *
 * The same two drawers answer a swipe from the screen's left edge to the
 * right (`useEdgeSwipe`, `nextDrawer`): the page's own drawer first, when it
 * has one that is closed, and the app's menu on the next swipe, or at once
 * on a page with no drawer of its own.
 */
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';

let lead = null;
let opener = null;
const listeners = new Set();
const emit = () => listeners.forEach((fn) => fn());
const subscribe = (fn) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

/**
 * For a page: `spec` is `{ onClick, label, icon, open }` (keep it the same
 * object between renders, a new one only when `open` changes), or null for
 * the app's own button. `open` says whether the page's drawer is out, so a
 * swipe knows whether to open it or the menu after it.
 */
export function usePhoneLead(spec) {
  useEffect(() => {
    if (!spec) return undefined;
    lead = spec;
    emit();
    return () => {
      if (lead === spec) { lead = null; emit(); }
    };
  }, [spec]);
}

/** For the Layout: what a page put in the menu button's place, or null. */
export function useCurrentPhoneLead() {
  return useSyncExternalStore(subscribe, () => lead, () => null);
}

/** For the Layout: how the app's menu is opened, for `openAppMenu`. */
export function useAppMenuOpener(open) {
  useEffect(() => {
    opener = open;
    return () => { if (opener === open) opener = null; };
  }, [open]);
}

/** Open the app's menu from a page that took its button's place. */
export function openAppMenu() {
  opener?.();
}

// A swipe that opens a drawer: it starts at the screen's left edge, goes
// right at least this far, stays about level and is over quickly. From the
// edge only, so that it is not a sideways scroll of something on the page.
export const SWIPE_EDGE = 32;
export const SWIPE_MIN = 56;
export const SWIPE_DRIFT = 48;
export const SWIPE_MS = 700;

/** Whether a touch from `start` to `end` (`{ x, y, at }`) is that swipe. */
export function isOpeningSwipe(start, end) {
  if (!start || !end) return false;
  return start.x <= SWIPE_EDGE
    && end.x - start.x >= SWIPE_MIN
    && Math.abs(end.y - start.y) <= SWIPE_DRIFT
    && end.at - start.at <= SWIPE_MS;
}

/**
 * Which drawer a swipe opens: 'page' for the page's own when it has one that
 * is closed, 'menu' for the app's menu otherwise, null when the menu is
 * already out.
 */
export function nextDrawer({ menuOpen, pageLead }) {
  if (menuOpen) return null;
  return pageLead && !pageLead.open ? 'page' : 'menu';
}

/** Call `onSwipe` on a swipe from the left edge to the right, while `enabled`. */
export function useEdgeSwipe(onSwipe, enabled = true) {
  const handler = useRef(onSwipe);
  useLayoutEffect(() => { handler.current = onSwipe; });
  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return undefined;
    let start = null;
    const onStart = (e) => {
      const touch = e.touches?.[0];
      start = touch && e.touches.length === 1 ? { x: touch.clientX, y: touch.clientY, at: Date.now() } : null;
    };
    const onEnd = (e) => {
      const touch = e.changedTouches?.[0];
      const from = start;
      start = null;
      if (touch && isOpeningSwipe(from, { x: touch.clientX, y: touch.clientY, at: Date.now() })) handler.current?.();
    };
    const onCancel = () => { start = null; };
    window.addEventListener('touchstart', onStart, { passive: true });
    window.addEventListener('touchend', onEnd, { passive: true });
    window.addEventListener('touchcancel', onCancel, { passive: true });
    return () => {
      window.removeEventListener('touchstart', onStart);
      window.removeEventListener('touchend', onEnd);
      window.removeEventListener('touchcancel', onCancel);
    };
  }, [enabled]);
}
