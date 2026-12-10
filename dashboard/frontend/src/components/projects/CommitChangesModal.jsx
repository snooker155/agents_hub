/**
 * The window that commits a project's changes, opened from the card of
 * changed files on its Repository tab (RepoChanges.jsx). The changed files
 * of the project's repository are listed with a tick each, all ticked at
 * first; the ticked ones go into one commit on a branch of its own (never
 * the repository's default branch) and the others stay changed in the
 * working tree. The person picks how far the commit goes:
 *
 * - `local`: the branch and the commit stay on this machine
 *   (`POST /api/projects/{id}/git/commit`);
 * - `push`: the branch is also pushed to the remote;
 * - `pr`: and a pull/merge request is opened for it
 *   (both `POST /api/projects/{id}/git/publish`).
 *
 * A branch committed here and never pushed is sent later the same way: with
 * its name in the branch field, a push goes through with nothing new to
 * commit, or with no file ticked.
 *
 * With every file ticked the request names none and the server commits all
 * that is changed, the files past the list's limit included; otherwise it
 * carries `paths`, the ticked files inside the repository (a renamed file
 * as two: where it was and where it is).
 */
import { useEffect, useState } from 'react';
import { GitBranch, GitCommitHorizontal, GitPullRequest, Laptop, Upload, X } from 'lucide-react';
import { commitProjectBranch, publishProjectBranch } from '../../api';
import { useI18n } from '../../i18n';
import { ChangeLines, ChangeMark, ChangeName } from './ChangeParts';
import { pathInRepository } from './changePaths';

const MODES = [
  { id: 'local', Icon: Laptop },
  { id: 'push', Icon: Upload },
  { id: 'pr', Icon: GitPullRequest },
];

/**
 * @param {object} props
 * @param {object} props.project        the project ({id, repo}).
 * @param {string} [props.branch]       the branch checked out now.
 * @param {object[]} [props.files]      the repository's files that differ from the last
 *   commit, as the changes list has them now. Opened with none, the window only sends
 *   the branch's commits that were not pushed yet.
 * @param {boolean} [props.truncated]   the list was cut: more files are changed than it holds.
 * @param {number} [props.unpublished]  how many commits of the branch no remote has.
 * @param {boolean} props.hasRemote     the repository has somewhere to push.
 * @param {boolean} props.connected     a provider is connected, so a pull/merge request can be opened.
 * @param {function} props.onDone       after a commit went through; the lists are read again.
 * @param {function} props.onClose
 */
export default function CommitChangesModal({
  project, branch = '', files = [], truncated = false, unpublished = 0, hasRemote = false, connected = false,
  onDone, onClose,
}) {
  const { t } = useI18n();
  const defaultBranch = project?.repo?.branch || 'main';
  // On a branch of its own already, the next commit goes onto it; on the
  // default branch the field is empty and a name is made from the message.
  const onOwnBranch = Boolean(branch) && branch !== defaultBranch;
  // Opened with nothing changed there is nothing to commit here: only
  // sending is left. Decided once, so the choices do not move under the
  // person when a commit made here empties the list.
  const [sendOnly] = useState(files.length === 0);
  // The files left out of the commit, by path. Kept as the ones unticked,
  // so a file that turns up while the window is open starts ticked, and the
  // ones left out of a commit stay left out after it.
  const [skipped, setSkipped] = useState(() => new Set());
  const picked = files.filter((f) => !skipped.has(f.path));
  const allPicked = picked.length === files.length;
  const toggle = (path) => setSkipped((prev) => {
    const next = new Set(prev);
    if (!next.delete(path)) next.add(path);
    return next;
  });
  const toggleAll = () => setSkipped(allPicked ? new Set(files.map((f) => f.path)) : new Set());
  const [mode, setMode] = useState(sendOnly ? 'push' : 'local');
  const [form, setForm] = useState({
    title: '', body: '', branch: onOwnBranch ? branch : '', base: '', draft: true,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const set = (field) => (e) => setForm((f) => ({
    ...f, [field]: e.target.type === 'checkbox' ? e.target.checked : e.target.value,
  }));

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const modes = MODES.filter(({ id }) => (
    (id === 'local' && !sendOnly) || (id === 'push' && hasRemote) || (id === 'pr' && connected)));

  // A commit on this machine needs a file to take; a push may go with none,
  // to send the commits the branch already has.
  const canSubmit = Boolean(form.title.trim()) && (sendOnly || picked.length > 0 || mode !== 'local');

  const submit = async (e) => {
    e.preventDefault();
    if (!canSubmit || busy) return;
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const named = form.branch.trim() || null;
      // Named only when some file is left out: where each ticked file is
      // and, for a renamed one, where it was.
      const chosen = sendOnly || allPicked ? {} : {
        paths: picked.flatMap((f) => [f.old_path, f.path].filter(Boolean).map((p) => pathInRepository(f, p))),
      };
      const { data } = mode === 'local'
        ? await commitProjectBranch(project.id, { title: form.title, branch: named, ...chosen })
        : await publishProjectBranch(project.id, {
          title: form.title,
          branch: named,
          body: mode === 'pr' ? form.body : '',
          base: mode === 'pr' ? (form.base.trim() || null) : null,
          draft: form.draft,
          open_pr: mode === 'pr',
          ...chosen,
        });
      setResult(data || {});
      onDone?.(data || {});
    } catch (err) {
      setError(err.response?.data?.detail || t('projectDetails.commit.failed'));
    } finally {
      setBusy(false);
    }
  };

  const field = 'w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-indigo-400';
  const label = 'block text-xs font-medium text-gray-600 mb-1';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div
        role="dialog" aria-modal="true" aria-labelledby="commit-modal-title" data-testid="commit-modal"
        className="w-full max-w-lg max-h-full overflow-y-auto bg-white rounded-xl shadow-lg border border-gray-200"
      >
        <div className="flex items-center justify-between px-5 py-3 border-b border-gray-100">
          <h3 id="commit-modal-title" className="text-sm font-semibold text-gray-800 flex items-center gap-2">
            <GitCommitHorizontal className="w-4 h-4 text-indigo-600" /> {t('projectDetails.commit.title')}
          </h3>
          <button type="button" onClick={onClose} aria-label={t('common.close')} className="text-gray-400 hover:text-gray-600">
            <X className="w-4 h-4" />
          </button>
        </div>
        <form onSubmit={submit} className="p-5 space-y-4">
          <p className="text-xs text-gray-500">
            {sendOnly
              ? t('projectDetails.commit.whatSendOnly', { count: unpublished })
              : t('projectDetails.commit.what')}
            {branch && <> {t('projectDetails.commit.nowOn')} <span className="inline-flex items-center gap-1 font-semibold text-gray-700"><GitBranch className="w-3 h-3" />{branch}</span>.</>}
          </p>
          <div>
            <label htmlFor="commit-title" className={label}>{t('projectDetails.commit.message')}</label>
            <input id="commit-title" required autoFocus value={form.title} onChange={set('title')} className={field} />
          </div>
          <div>
            <label htmlFor="commit-branch" className={label}>{t('projectDetails.commit.branch')}</label>
            <input
              id="commit-branch" value={form.branch} onChange={set('branch')}
              placeholder={t('projectDetails.commit.branchPlaceholder')}
              className={`${field} font-mono`}
            />
            <p className="mt-1 text-xs text-gray-400">
              {t(onOwnBranch ? 'projectDetails.commit.branchHintOwn' : 'projectDetails.commit.branchHintDefault',
                { branch: defaultBranch })}
            </p>
          </div>

          {!sendOnly && (
            // min-w-0: a fieldset is otherwise as wide as its longest row,
            // and a long path would push the list past a narrow window.
            <fieldset data-testid="commit-files" className="min-w-0">
              <legend className={label}>{t('projectDetails.commit.files')}</legend>
              {files.length === 0 ? (
                <p className="text-xs text-gray-400">{t('projectDetails.commit.noFilesLeft')}</p>
              ) : (
                <div className="border border-gray-200 rounded-lg overflow-hidden">
                  <label className="flex items-center gap-2 px-3 py-1.5 border-b border-gray-100 bg-gray-50 text-xs text-gray-600 cursor-pointer">
                    <input type="checkbox" checked={allPicked} onChange={toggleAll}
                      ref={(el) => { if (el) el.indeterminate = picked.length > 0 && !allPicked; }}
                      aria-label={t('projectDetails.commit.allFiles')} className="accent-indigo-600" />
                    <span className="tabular-nums" data-testid="commit-files-count">
                      {t('projectDetails.commit.picked', { count: picked.length, total: files.length })}
                    </span>
                  </label>
                  <ul className="max-h-44 overflow-y-auto py-1">
                    {files.map((file) => (
                      <li key={file.path}>
                        <label title={file.old_path ? `${file.old_path} → ${file.path}` : file.path}
                          className="flex items-center gap-2 px-3 py-1 text-sm text-gray-700 hover:bg-gray-50 cursor-pointer">
                          <input type="checkbox" checked={!skipped.has(file.path)} onChange={() => toggle(file.path)}
                            aria-label={pathInRepository(file)} className="shrink-0 accent-indigo-600" />
                          <ChangeMark status={file.status} className="w-4" />
                          <ChangeName file={file} />
                          <ChangeLines file={file} />
                        </label>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {truncated && <p className="mt-1 text-xs text-amber-700">{t('projectDetails.commit.truncated')}</p>}
              {files.length > 0 && picked.length === 0 && (
                <p className="mt-1 text-xs text-gray-400">
                  {t(mode === 'local' ? 'projectDetails.commit.pickOne' : 'projectDetails.commit.pickedNoneSend')}
                </p>
              )}
            </fieldset>
          )}

          <fieldset>
            <legend className={label}>{t('projectDetails.commit.where')}</legend>
            <div className="space-y-1.5">
              {modes.map(({ id, Icon }) => (
                <label key={id}
                  className={`flex items-start gap-2.5 px-3 py-2 rounded-lg border cursor-pointer transition-colors ${
                    mode === id ? 'border-indigo-300 bg-indigo-50' : 'border-gray-200 hover:bg-gray-50'}`}>
                  <input type="radio" name="commit-mode" value={id} checked={mode === id}
                    onChange={() => { setMode(id); setError(''); }} className="mt-0.5 accent-indigo-600" />
                  <span className="min-w-0">
                    <span className="flex items-center gap-1.5 text-sm font-medium text-gray-800">
                      <Icon className="w-3.5 h-3.5 text-gray-500" /> {t(`projectDetails.commit.modes.${id}`)}
                    </span>
                    <span className="block text-xs text-gray-500 break-words">
                      {t(`projectDetails.commit.modeHints.${id}`, { remote: project?.repo?.url || '' })}
                    </span>
                  </span>
                </label>
              ))}
            </div>
            {!hasRemote && <p className="mt-1.5 text-xs text-gray-400">{t('projectDetails.commit.noRemote')}</p>}
            {hasRemote && !connected && <p className="mt-1.5 text-xs text-gray-400">{t('projectDetails.commit.noProvider')}</p>}
          </fieldset>

          {mode === 'pr' && (
            <>
              <div>
                <label htmlFor="commit-body" className={label}>{t('projectDetails.commit.body')}</label>
                <textarea id="commit-body" rows={3} value={form.body} onChange={set('body')}
                  placeholder={t('projectDetails.commit.bodyPlaceholder')} className={field} />
              </div>
              <div className="flex items-end gap-3 flex-wrap">
                <div className="flex-1 min-w-[10rem]">
                  <label htmlFor="commit-base" className={label}>{t('projectDetails.commit.base')}</label>
                  <input id="commit-base" value={form.base} onChange={set('base')} placeholder={defaultBranch}
                    className={`${field} font-mono`} />
                </div>
                <label className="flex items-center gap-2 pb-2 text-sm text-gray-700">
                  <input type="checkbox" checked={form.draft} onChange={set('draft')} className="accent-indigo-600" />
                  {t('projectDetails.commit.draft')}
                </label>
              </div>
            </>
          )}

          {error && (
            <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg p-2">{error}</p>
          )}
          {result && (
            <div className="text-xs text-green-700 bg-green-50 border border-green-200 rounded-lg p-2 space-y-1" data-testid="commit-result">
              <p>
                {t(result.pushed ? 'projectDetails.commit.donePushed' : 'projectDetails.commit.doneLocal',
                  { branch: result.branch || '', commit: String(result.commit || '').slice(0, 8) })}
              </p>
              {result.pr_url && (
                <p>
                  {t('projectDetails.commit.opened')}{' '}
                  <a href={result.pr_url} target="_blank" rel="noreferrer" className="underline font-medium">{result.pr_url}</a>
                </p>
              )}
              {result.pr_error && (
                <p className="text-amber-700">{t('projectDetails.commit.prFailed', { error: result.pr_error })}</p>
              )}
            </div>
          )}

          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose}
              className="px-3 py-1.5 text-xs font-medium border border-gray-200 rounded-lg hover:bg-gray-50">
              {t('common.close')}
            </button>
            <button type="submit" disabled={busy || !canSubmit}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 text-white text-xs font-medium rounded-lg hover:bg-indigo-700 disabled:opacity-50">
              <GitCommitHorizontal className="w-3.5 h-3.5" />
              {busy ? t('projectDetails.commit.working') : t(`projectDetails.commit.submit.${mode}`)}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
