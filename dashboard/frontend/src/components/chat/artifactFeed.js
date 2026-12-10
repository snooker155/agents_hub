// The Artifacts column's feed (panels.jsx): how much of a file or a snippet
// stands in it before the rest is left to the modal that shows it whole.
export const FEED_LINES = 30;

/** The lines of a text the feed shows: `head`, how many there are in `total`,
 * and whether some were left out. Trailing blank lines do not count. */
export function feedHead(text) {
  const all = String(text ?? '').replace(/\s+$/, '').split('\n');
  return { head: all.slice(0, FEED_LINES).join('\n'), total: all.length, more: all.length > FEED_LINES };
}
