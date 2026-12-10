import { useRef } from 'react';

// A press on the microphone shorter than this is a click: the recording goes
// on until the next click. Held longer, it ends when the button is let go.
const HOLD_MS = 400;

/**
 * A click or a hold on a microphone button, as the button's handlers: a
 * click starts listening and a second click ends it; held, it listens until
 * it is let go. For the composer's dictation microphone (ComposerMic.jsx)
 * and the assistant's when it is pressed to speak (there, and in the mark's
 * place in pages/Assistant.jsx).
 *
 * `voice`: `active()` whether a take is going as of now, `start()`, `end()`.
 */
export function usePress(voice, disabled) {
  // Whether the press now held is the one that began the recording, and when.
  const began = useRef(0);
  const press = (e) => {
    if (disabled || e.button > 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    if (voice.active()) { began.current = 0; return; }  // this press ends it, on release
    began.current = Date.now();
    voice.start();
  };
  const release = (e) => {
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    if (!voice.active()) return;
    const held = began.current ? Date.now() - began.current : Infinity;
    began.current = 0;
    if (held >= HOLD_MS) voice.end();
  };
  // Enter on the focused button: a click no pointer made.
  const click = (e) => {
    if (e.detail !== 0 || disabled) return;
    if (voice.active()) voice.end();
    else voice.start();
  };
  return {
    onPointerDown: press, onPointerUp: release, onPointerCancel: release, onClick: click,
    onContextMenu: (e) => e.preventDefault(),
  };
}

export default usePress;
