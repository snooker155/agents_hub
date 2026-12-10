import { useEffect, useState } from 'react';

// A phone whichever way it is held: narrow, or turned on its side (short and
// touched). Kept equal to the `phone:` variant in tailwind.config.js, so what
// the code decides and what the classes draw agree.
export const PHONE_QUERY = '(max-width: 639px), (max-height: 500px) and (pointer: coarse)';

/** Whether the page is on a phone (PHONE_QUERY), following the phone as it
    turns. */
export function usePhone() {
  const query = () => (typeof window !== 'undefined' && window.matchMedia
    ? window.matchMedia(PHONE_QUERY).matches : false);
  const [phone, setPhone] = useState(query);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return undefined;
    const mq = window.matchMedia(PHONE_QUERY);
    const on = () => setPhone(mq.matches);
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, []);
  return phone;
}

// A screen narrower than Tailwind's `sm`: what the `max-sm:` classes draw
// for, which is a phone held upright and not one on its side (PHONE_QUERY
// takes both). For what the code has to decide where those classes lay a
// thing out (a drawer that is one only there).
export const NARROW_QUERY = '(max-width: 639px)';

/** Whether the screen is narrower than `sm` (NARROW_QUERY), as it changes. */
export function useNarrowScreen() {
  const query = () => (typeof window !== 'undefined' && window.matchMedia
    ? window.matchMedia(NARROW_QUERY).matches : false);
  const [narrow, setNarrow] = useState(query);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return undefined;
    const mq = window.matchMedia(NARROW_QUERY);
    const on = () => setNarrow(mq.matches);
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, []);
  return narrow;
}

// A page's content edge to edge on a phone: the page's side gutter undone
// (px-4, sm:px-6 on a phone on its side) and its cards, the block's own or
// one level down (a grid of them), square with no side borders.
export const PHONE_BLEED = 'max-sm:-mx-4 sm:phone:-mx-6 '
  + 'phone:[&>div.rounded-xl]:rounded-none phone:[&>div.rounded-xl]:border-x-0 '
  + 'phone:[&>div>div.rounded-xl]:rounded-none phone:[&>div>div.rounded-xl]:border-x-0';

// A row across the page edge to edge on a phone (a tab row's line): the
// page's side gutter undone on the row, and given back inside it, so what
// scrolls in it runs to the screen's edge but starts in line with the page.
export const PHONE_ROW_BLEED = 'max-sm:-mx-4 sm:phone:-mx-6';
export const PHONE_ROW_PAD = 'max-sm:px-4 sm:phone:px-6';

// A file's code with nothing around it, on any screen: the pane's padding
// gone when what it holds is a code block (its header and line numbers frame
// it), the block square and edge to edge. Plain text keeps the pane's
// padding, on a phone a hair off the edge.
export const SOURCE_EDGE = 'has-[>.hl-code-block]:p-0 '
  + '[&>.hl-code-block]:m-0 [&>.hl-code-block]:rounded-none [&>.hl-code-block]:border-0 '
  + 'phone:has-[>pre]:p-2';
