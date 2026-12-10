import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, FileText, GitBranch, RefreshCw } from 'lucide-react';
import { getProjectFileDiff } from '../../api';
import { useI18n } from '../../i18n';
import UnifiedDiff from '../diff/UnifiedDiff';
import { ChangeLines, ChangeMark } from './ChangeParts';

/**
 * The Changes view of a project's Files tab, for a project whose files are
 * in a git repository: on the left every file that differs from the
 * repository's last commit (changed, added, deleted, renamed, not followed by
 * git yet) with the lines it gained and lost, on the right the picked file's
 * diff, as a source control view shows it. Read from the working tree as it
 * is now (`GET /api/projects/{id}/changes`, `.../changes/diff`); nothing here
 * commits or reverts (the Repository tab commits, RepoChanges.jsx).
 *
 * On a phone the list is alone and a picked file's diff takes its place, with
 * a back arrow.
 *
 * @param {object} props
 * @param {string} props.projectId
 * @param {{repositories: object[], files: object[], truncated: boolean}} props.changes
 * @param {boolean} props.loading       the list is being read again.
 * @param {string} [props.error]
 * @param {Function} props.onRefresh
 * @param {Function} props.onOpenFile   `(path)`: show the file itself in the tab's Files view.
 * @param {boolean} props.phone
 */
export default function ProjectChanges({ projectId, changes, loading, error = '', onRefresh, onOpenFile, phone }) {
  const { t } = useI18n();
  const files = changes?.files || [];
  const repositories = changes?.repositories || [];
  const [picked, setPicked] = useState('');
  // The picked file while it is still in the list; on a wide screen the
  // first one otherwise, so the pane is never empty beside a list.
  const selected = files.find((f) => f.path === picked) || (phone ? null : files[0]) || null;
  const selectedPath = selected?.path || '';

  const [diff, setDiff] = useState(null);
  const [diffError, setDiffError] = useState('');
  const [diffLoading, setDiffLoading] = useState(false);
  const request = useRef(0);
  // Read again whenever the list is (a refresh), since the file may have
  // changed under the same name.
  useEffect(() => {
    if (!selectedPath) return undefined;
    const mine = ++request.current;
    /* eslint-disable react-hooks/set-state-in-effect -- the pane follows the picked file */
    setDiffLoading(true);
    setDiffError('');
    /* eslint-enable react-hooks/set-state-in-effect */
    getProjectFileDiff(projectId, selectedPath)
      .then(({ data }) => { if (mine === request.current) setDiff(data); })
      .catch((e) => {
        if (mine !== request.current) return;
        setDiff(null);
        setDiffError(e.response?.data?.detail || e.message || t('projectDetails.changes.errors.diff'));
      })
      .finally(() => { if (mine === request.current) setDiffLoading(false); });
    return undefined;
  }, [projectId, selectedPath, changes, t]);

  const shownDiff = diff && diff.path === selectedPath ? diff : null;
  const several = repositories.length > 1;

  const fileRow = (file) => {
    // Inside its repository's group the path starts after the repository's folder.
    const inner = file.repository && file.path.startsWith(`${file.repository}/`)
      ? file.path.slice(file.repository.length + 1) : file.path;
    const slash = inner.lastIndexOf('/');
    const active = file.path === selectedPath;
    return (
      <button
        key={file.path}
        type="button"
        onClick={() => setPicked(file.path)}
        aria-current={active ? 'true' : undefined}
        data-testid="project-change"
        title={file.old_path ? `${file.old_path} → ${file.path}` : file.path}
        className={`w-full flex items-center gap-2 px-2 py-1.5 rounded-lg text-left text-sm transition-colors ${
          active ? 'bg-indigo-50 text-indigo-700' : 'text-gray-700 hover:bg-gray-100'}`}
      >
        <ChangeMark status={file.status} className="w-4" />
        <span className="min-w-0 flex-1 truncate">
          <span className={file.status === 'deleted' ? 'line-through decoration-gray-400' : ''}>{inner.slice(slash + 1)}</span>
          {slash >= 0 && <span className="ml-1.5 text-xs text-gray-400">{inner.slice(0, slash)}</span>}
        </span>
        <ChangeLines file={file} />
      </button>
    );
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[minmax(18rem,1fr)_minmax(0,5fr)] flex-1 min-h-0 border-t border-gray-200 overflow-hidden" data-testid="project-changes">
      <div className={`min-h-0 overflow-y-auto border-b lg:border-b-0 lg:border-r border-gray-200 ${phone && selected ? 'hidden' : ''}`}>
        {repositories.map((repo) => {
          const own = files.filter((f) => f.repository === repo.path);
          return (
            <div key={repo.path || '.'} className="p-2">
              {/* The repository, its branch, and how many files differ; with
                  one repository this is also where the list is read again. */}
              <div className="flex items-center gap-1.5 px-2 pb-1.5 text-xs text-gray-500">
                <GitBranch className="w-3.5 h-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate">
                  {several && repo.path && <span className="font-semibold text-gray-700">{repo.path} · </span>}
                  {repo.branch || t('projectDetails.changes.noBranch')}
                </span>
                <span className="shrink-0 tabular-nums">{own.length}</span>
                {repo === repositories[0] && (
                  <button type="button" onClick={onRefresh} disabled={loading}
                    title={t('common.refresh')} aria-label={t('common.refresh')} data-testid="project-changes-refresh"
                    className="shrink-0 p-1 -my-1 rounded text-gray-400 hover:text-gray-700 hover:bg-gray-100 disabled:opacity-50">
                    <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                  </button>
                )}
              </div>
              {repo.error ? (
                <p className="px-2 py-1 text-xs text-red-600">{repo.error}</p>
              ) : own.length ? own.map(fileRow) : (
                <p className="px-2 py-1 text-xs text-gray-400">{t('projectDetails.changes.clean')}</p>
              )}
            </div>
          );
        })}
        {error && <p className="px-4 py-2 text-xs text-red-600">{error}</p>}
        {changes?.truncated && <p className="px-4 py-2 text-xs text-amber-700">{t('projectDetails.changes.truncatedList')}</p>}
      </div>

      <div className={`min-w-0 min-h-0 flex flex-col ${phone && !selected ? 'hidden' : ''}`}>
        {selected ? (
          <>
            <div className="px-4 py-2 border-b border-gray-200 bg-gray-50 shrink-0 flex flex-wrap items-center justify-between gap-2">
              {phone && (
                <button type="button" onClick={() => setPicked('')} title={t('common.back')} aria-label={t('common.back')}
                  className="-ml-2 p-1.5 rounded-lg text-gray-500 hover:bg-white shrink-0">
                  <ChevronLeft className="w-5 h-5" />
                </button>
              )}
              <div className="min-w-[8rem] flex-1">
                <div className="text-xs text-gray-500">
                  {t(`projectDetails.changes.status.${selected.status}`)}
                  {selected.old_path && <> · {t('projectDetails.changes.renamedFrom', { path: selected.old_path })}</>}
                </div>
                <div className="text-sm text-gray-700 truncate">{selected.path}</div>
              </div>
              <div className="flex items-center gap-3 shrink-0">
                <ChangeLines file={selected} />
                {selected.status !== 'deleted' && (
                  <button type="button" onClick={() => onOpenFile(selected.path)}
                    title={t('projectDetails.changes.openFile')} data-testid="project-change-open"
                    className="inline-flex items-center gap-1.5 px-2.5 phone:px-1.5 py-1 text-xs font-semibold text-gray-600 border border-gray-200 rounded-lg hover:bg-white">
                    <FileText className="w-3.5 h-3.5" />
                    <span className="phone:hidden">{t('projectDetails.changes.openFile')}</span>
                  </button>
                )}
              </div>
            </div>
            {/* The diff fills the pane from edge to edge, with no space or
                frame around it; a line of words in its place keeps a margin. */}
            <div className="flex-1 min-h-0 overflow-auto" data-testid="project-change-diff">
              {diffError ? (
                <p className="p-4 text-sm text-red-600">{diffError}</p>
              ) : !shownDiff ? (
                <p className="p-4 text-sm text-gray-500">{diffLoading ? t('projectDetails.loading') : ''}</p>
              ) : shownDiff.binary ? (
                <p className="p-4 text-sm text-gray-500">{t('projectDetails.changes.binary')}</p>
              ) : !shownDiff.diff.includes('@@') ? (
                // No lines differ: an empty file, or only its mode or name changed.
                <p className="p-4 text-sm text-gray-500">{t('projectDetails.changes.noLines')}</p>
              ) : (
                <>
                  <UnifiedDiff diff={shownDiff.diff} flush hunkContext={false} />
                  {shownDiff.truncated && <p className="px-4 py-2 text-xs text-amber-700">{t('projectDetails.changes.truncatedDiff')}</p>}
                </>
              )}
            </div>
          </>
        ) : (
          <p className="p-4 text-sm text-gray-500">
            {files.length ? t('projectDetails.changes.pick') : t('projectDetails.changes.nothing')}
          </p>
        )}
      </div>
    </div>
  );
}
