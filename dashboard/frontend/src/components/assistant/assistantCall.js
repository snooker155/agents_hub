/**
 * A call by the wake phrase, taken where the person is. Said on most pages
 * it opens the Assistant's own page (WakeListener.jsx). The Chat page, with
 * a conversation already begun on a wide screen, takes it instead: the
 * assistant is called into that conversation, and what followed the name is
 * a turn of it (pages/Chat.jsx, `takeAssistantCall`).
 *
 * One taker at a time: the page that is on the screen.
 */
import { useEffect } from 'react';

let taker = null;

/** For the page that takes calls: `take(command)` answers true when it did. */
export function useAssistantCallTaker(take) {
  useEffect(() => {
    taker = take;
    return () => { if (taker === take) taker = null; };
  }, [take]);
}

/** Hand a call to the page on the screen. False when none takes it. */
export function callAssistantHere(command) {
  return taker ? taker(command) === true : false;
}
