/**
 * The start of the app as one loading.
 *
 * index.html draws a start screen (`#boot-splash`, styled by src/loader.css)
 * before any script runs. Opening the app then takes several steps, each of
 * which used to draw a state of its own, one after another: the sign-in
 * check, the first-run check, the menu around an empty page while the page's
 * code arrived, then the page with nothing in it, then with its data. The
 * start screen stays over all of that until nothing asks for it any more,
 * and the person sees the loader once and then the page as it is.
 *
 * Whatever is still getting ready holds it (`useBootHold`, or a PageLoader
 * mounted meanwhile, which holds it by itself): the sign-in and first-run
 * gates, the menu until it knows its workspaces and model, a page until its
 * first data is in. When the last hold is released and none is taken for a
 * moment (`SETTLE_MS`: one step ending and the next beginning are not always
 * one commit), the screen fades out and is removed. It also goes after
 * `MAX_MS` whatever is held, so a request that never answers leaves the app
 * with its own loaders and errors instead of a start screen for ever.
 *
 * Once it is gone it does not come back: `useBooting()` is false, a hold is
 * nothing, and loading inside the app is each page's own. With no start
 * screen in the document (a test, a page rendered on its own) it is gone
 * from the start.
 */
import { useEffect, useSyncExternalStore } from 'react';

export const SPLASH_ID = 'boot-splash';
export const SETTLE_MS = 80;
export const MAX_MS = 10000;
const FADE_MS = 200;

function splashElement() {
  return typeof document === 'undefined' ? null : document.getElementById(SPLASH_ID);
}

let booting = Boolean(splashElement());
// The app has drawn itself once: before that nothing can hold yet, and no
// holds must not read as ready.
let armed = false;
let holds = 0;
let settleTimer = null;
let maxTimer = null;
const listeners = new Set();

function finish() {
  if (!booting) return;
  booting = false;
  clearTimeout(settleTimer);
  clearTimeout(maxTimer);
  const el = splashElement();
  if (el) {
    el.setAttribute('data-leaving', '');
    setTimeout(() => el.remove(), FADE_MS);
  }
  listeners.forEach((fn) => fn());
}

function settle() {
  clearTimeout(settleTimer);
  if (!booting || !armed || holds > 0) return;
  settleTimer = setTimeout(() => { if (holds === 0) finish(); }, SETTLE_MS);
}

/** Whether the start screen is still up. */
export function isBooting() {
  return booting;
}

/**
 * Keeps the start screen up until the returned function is called. Nothing,
 * and a function that does nothing, once the screen is gone.
 */
export function holdBoot() {
  if (!booting) return () => {};
  holds += 1;
  clearTimeout(settleTimer);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds -= 1;
    settle();
  };
}

/**
 * Called from an effect of the app's root (App.jsx), so the holds of what it
 * drew first are already taken: effects run children first.
 */
export function armBoot() {
  if (!booting || armed) return;
  armed = true;
  maxTimer = setTimeout(finish, MAX_MS);
  settle();
}

function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Whether the start screen is still up, as it changes. */
export function useBooting() {
  return useSyncExternalStore(subscribe, isBooting, () => false);
}

/** Holds the start screen while `active` is true and the caller is mounted. */
export function useBootHold(active = true) {
  useEffect(() => (active ? holdBoot() : undefined), [active]);
}

/** For tests: the state as a page load finds it, with or without a screen. */
export function resetBootForTests() {
  clearTimeout(settleTimer);
  clearTimeout(maxTimer);
  booting = Boolean(splashElement());
  armed = false;
  holds = 0;
}
