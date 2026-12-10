/**
 * The line between the Chat page's message box and the Assistant shown in
 * that page (`<Assistant embedded bridge />`, pages/Chat.jsx). There the
 * assistant draws only its mark and its answer; what it is told is written or
 * said in the chat's own box. Through the bridge the assistant says what it
 * is doing (busy, speaking, listening, whether anything was said yet) and
 * offers what the box can ask of it (send a message, stop, switch its
 * listening); the box reads that with `useAssistantBridge`.
 *
 * A store of one value, so a change in the assistant redraws the box that
 * watches it and not the whole Chat page.
 */
import { useSyncExternalStore } from 'react';

const same = (a, b) => {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
};

export function createAssistantBridge() {
  let state = null;
  const listeners = new Set();
  return {
    get: () => state,
    /** The assistant's state as of now, or null once it is gone. */
    set(next) {
      if (same(state, next)) return;
      state = next;
      listeners.forEach((fn) => fn());
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

const never = () => () => {};
const nothing = () => null;

/** What the assistant behind `bridge` is doing, or null while there is none. */
export function useAssistantBridge(bridge) {
  return useSyncExternalStore(bridge ? bridge.subscribe : never, bridge ? bridge.get : nothing, nothing);
}
