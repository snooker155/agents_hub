/**
 * Whether the Assistant is on the screen: its own page, or laid over the
 * conversation on the Chat page (`<Assistant embedded />`). It listens for
 * itself, so whatever else holds the microphone open for it (WakeListener)
 * stands down while it is there, whatever the address says.
 */
import { useEffect, useSyncExternalStore } from 'react';

let shown = 0;
const listeners = new Set();
const emit = () => listeners.forEach((fn) => fn());
const subscribe = (fn) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
const present = () => shown > 0;

/** Called by the Assistant: it is on the screen for as long as it is mounted. */
export function useAssistantPresence() {
  useEffect(() => {
    shown += 1;
    emit();
    return () => {
      shown -= 1;
      emit();
    };
  }, []);
}

/** Whether an Assistant is mounted anywhere in this tab. */
export function useAssistantPresent() {
  return useSyncExternalStore(subscribe, present, () => false);
}
