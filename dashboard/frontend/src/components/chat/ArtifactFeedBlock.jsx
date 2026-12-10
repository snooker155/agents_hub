/**
 * One item of the Artifacts column's feed (panels.jsx): a file or a snippet
 * as a block with its name on a line over its text. A text longer than
 * the feed's limit (artifactFeed.js) shows its first lines and a line under
 * them that opens the whole of it in a modal; the button on the name's line
 * opens any item there.
 */
import { Maximize2 } from 'lucide-react';
import FitText from '../FitText';

/**
 * @param {string}  feedKey  `file:<path>` / `code:<id>`: what the panel scrolls to and marks.
 * @param {string}  [path]   a file's path, as the chat's links look it up.
 * @param {boolean} [marked] the item the page asked to show.
 * @param {node}    icon     before the name.
 * @param {string}  title    the name; `folder` after it, giving way first.
 * @param {node}    [marks]  after the name, at the right: counts, version.
 * @param {function} onOpen  opens the item whole.
 * @param {boolean} [more]   lines were left out: `total` is how many there are.
 */
export default function ArtifactFeedBlock({
  feedKey, path = undefined, testId, marked = false, icon, title, folder = '', marks = null,
  onOpen, more = false, total = 0, t, children,
}) {
  return (
    <section data-feed-key={feedKey} data-artifact-path={path} data-testid={testId} data-marked={marked ? 'true' : undefined}
      className={`scroll-mt-2 overflow-hidden rounded-lg border bg-white shadow-sm ${
        marked ? 'border-indigo-400 ring-2 ring-indigo-200' : 'border-gray-300'}`}>
      <div className="flex items-center gap-2 border-b border-gray-300 bg-gray-200 px-3 py-1.5">
        {icon}
        <FitText sizes={[14, 13, 12, 11]} className="min-w-0 font-semibold text-gray-900" title={path || title}>{title}</FitText>
        {folder && <span className="min-w-0 shrink-[4] truncate text-xs text-gray-500">{folder}</span>}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-xs text-gray-500">
          {marks}
          <button type="button" onClick={onOpen} title={t('chat.artifactOpenWhole')} aria-label={t('chat.artifactOpenWhole')}
            data-testid="feed-open"
            className="rounded p-1 text-gray-500 transition-colors hover:bg-white hover:text-indigo-700">
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
        </span>
      </div>
      {children}
      {more && (
        <button type="button" onClick={onOpen} data-testid="feed-more"
          className="block w-full border-t border-gray-200 px-3 py-1.5 text-left text-xs font-medium text-indigo-600 transition-colors hover:bg-indigo-50">
          {t('chat.artifactShowAll', { count: total })}
        </button>
      )}
    </section>
  );
}
