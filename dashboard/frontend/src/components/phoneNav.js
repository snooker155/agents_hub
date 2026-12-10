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
 */
import { useEffect, useSyncExternalStore } from 'react';

let lead = null;
let opener = null;
const listeners = new Set();
const emit = () => listeners.forEach((fn) => fn());
const subscribe = (fn) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

/**
 * For a page: `spec` is `{ onClick, label, icon }` (keep it the same object
 * between renders), or null for the app's own button.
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
