/**
 * The Repository tab's card of what is changed in the project's own
 * repository: the branch checked out with the buttons that switch it and
 * merge another branch into it (BranchModal), the button that commits the
 * changes (CommitChangesModal), and the changed files set straight in the card, one a
 * row with its mark and the lines it gained and lost. A row opens the file in
 * a window, as its diff and as the file itself (ChangedFileModal).
 *
 * The files come from the project's changes (`GET /api/projects/{id}/changes`),
 * narrowed to the repository marked `primary`: the one a commit acts on.
 * When the list has no such repository (its clone is outside the project
 * folder), git's own short status is shown as plain lines instead.
 *
 * @param {object} props
 * @param {string} props.branch          the branch checked out, from the git status.
 * @param {string} [props.statusText]    `git status --short`, for the fallback.
 * @param {object} [props.changes]       `{repositories, files, truncated}`.
 * @param {boolean} [props.canPush]      the repository has a remote to push to.
 * @param {string} [props.defaultBranch] the branch a commit never goes onto.
 * @param {Function} props.onCommit      `(repository, files)`: open the commit window.
 * @param {Function} props.onOpenFile    `(file)`: open the file's window.
 * @param {Function} [props.onBranch]    `(mode, fileCount)`: open the branch window to
 *   `switch` the branch or to `merge` one into it. Without it the card has no such buttons.
 */
import { ArrowLeftRight, GitCommitHorizontal, GitMerge, Upload } from 'lucide-react';
import { useI18n } from '../../i18n';
import { ChangeLines, ChangeMark, ChangeName } from './ChangeParts';

const HEADING = 'text-xs font-semibold text-gray-500 uppercase tracking-wide';

export default function RepoChanges({
  branch = '', statusText = '', changes, canPush = false, defaultBranch = 'main', onCommit, onOpenFile, onBranch,
}) {
  const { t } = useI18n();
  const repo = (changes?.repositories || []).find((r) => r.primary) || null;
  const files = repo ? (changes?.files || []).filter((f) => f.repository === repo.path) : [];
  const shownBranch = branch || repo?.branch || '';
  // Commits of a branch of its own that are still on this machine alone.
  const toPush = repo && canPush && repo.branch && repo.branch !== defaultBranch ? (repo.unpublished || 0) : 0;
  const commitButton = repo && !repo.error && onCommit && (files.length > 0 || toPush > 0);
  const plainLines = repo ? [] : String(statusText || '').split('\n').filter((line) => line.trim());

  return (
    // No padding under the list: the files run to the card's bottom edge
    // and scroll under it, as the commits beside them do.
    <div className="bg-white rounded-xl border border-gray-200 p-5 pb-0 overflow-hidden" data-testid="repo-changes">
      <div className="flex items-center gap-2 flex-wrap mb-3 min-h-[1.75rem]">
        <h4 className={`${HEADING} min-w-0 truncate`}>
          {t('projectDetails.branch')}: <span className="text-gray-900 normal-case font-bold">{shownBranch || t('common.unknown')}</span>
        </h4>
        {onBranch && !repo?.error && (
          <span className="inline-flex items-center gap-1">
            {[['switch', ArrowLeftRight], ['merge', GitMerge]].map(([mode, Icon]) => (
              <button key={mode} type="button" onClick={() => onBranch(mode, files.length)} data-testid={`repo-branch-${mode}`}
                title={t(`projectDetails.branches.${mode}Title`)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-gray-200 text-xs font-medium text-gray-600 hover:bg-gray-50">
                <Icon className="w-3.5 h-3.5" /> {t(`projectDetails.branches.${mode}Button`)}
              </button>
            ))}
          </span>
        )}
        {commitButton && (
          <button type="button" onClick={() => onCommit(repo, files)} data-testid="repo-commit"
            className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-semibold hover:bg-indigo-700">
            {files.length > 0
              ? <><GitCommitHorizontal className="w-3.5 h-3.5" /> {t('projectDetails.commit.button')}</>
              : <><Upload className="w-3.5 h-3.5" /> {t('projectDetails.commit.pushButton', { count: toPush })}</>}
          </button>
        )}
      </div>
      <h4 className={`${HEADING} mb-2`}>
        {t('projectDetails.changes.changedFiles')}
        {files.length > 0 && <span className="ml-1.5 text-gray-400 tabular-nums">{files.length}</span>}
      </h4>
      {repo?.error ? (
        <p className="pb-5 text-sm text-red-600">{repo.error}</p>
      ) : files.length > 0 ? (
        <ul className="max-h-80 overflow-y-auto -mx-2 pb-3" data-testid="repo-changed-files">
          {files.map((file) => (
            <li key={file.path}>
              <button type="button" onClick={() => onOpenFile?.(file)} data-testid="repo-changed-file"
                title={file.old_path ? `${file.old_path} → ${file.path}` : file.path}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg text-left text-sm text-gray-700 hover:bg-gray-100 transition-colors">
                <ChangeMark status={file.status} className="w-4" />
                <ChangeName file={file} />
                <ChangeLines file={file} />
              </button>
            </li>
          ))}
          {changes?.truncated && <li className="px-2 py-1 text-xs text-amber-700">{t('projectDetails.changes.truncatedList')}</li>}
        </ul>
      ) : plainLines.length > 0 ? (
        // One file a line, never wrapped, so every path starts in the same
        // column after its two status letters.
        <pre className="max-h-80 overflow-auto pb-5 font-mono text-xs text-gray-700 whitespace-pre">{plainLines.join('\n')}</pre>
      ) : (
        <p className="pb-5 text-sm text-gray-400 italic">{t('projectDetails.cleanWorkingTree')}</p>
      )}
    </div>
  );
}
