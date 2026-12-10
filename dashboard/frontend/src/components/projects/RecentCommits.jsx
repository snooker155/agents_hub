/**
 * The last commits of a project's repository, on the Repository tab: one
 * entry a commit, its short hash over its subject, with a line between
 * entries, set straight in the card (no box of its own).
 *
 * `log` is what `git log --oneline` prints (projects/git_service.py): a line
 * a commit, the hash, a space, the subject.
 */
export default function RecentCommits({ log = '', emptyText = '' }) {
  const commits = String(log || '').split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const space = line.indexOf(' ');
    return space < 0 ? { hash: line, subject: '' } : { hash: line.slice(0, space), subject: line.slice(space + 1) };
  });
  if (!commits.length) return <p className="pb-5 text-sm text-gray-400 italic">{emptyText}</p>;
  return (
    // The list takes whatever height its card has and scrolls inside it, so
    // it always reaches the card's bottom edge: the card is as tall as the
    // one beside it (the changed files), which a list with a height of its
    // own fell short of. Laid over its box, it adds no height itself; the
    // box is at least a few commits tall.
    <div className="relative flex-1 min-h-[20rem]">
      <ul className="absolute inset-y-0 left-0 -right-2 pr-2 overflow-y-auto divide-y divide-gray-200" data-testid="recent-commits">
        {commits.map((commit) => (
          <li key={commit.hash} className="py-2.5 first:pt-0">
            <span className="inline-block font-mono text-[11px] font-semibold text-indigo-700 bg-indigo-50 rounded px-1.5 py-0.5">
              {commit.hash}
            </span>
            {commit.subject && (
              <p className="mt-1 text-sm text-gray-700 leading-snug break-words">{commit.subject}</p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
