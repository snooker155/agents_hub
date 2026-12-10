/**
 * The window that works with the branches of a project's repository, opened
 * from the card of changed files on its Repository tab (RepoChanges.jsx). It
 * has two uses, picked by `mode`:
 *
 * - `switch`: check another branch out (`POST /api/projects/{id}/git/checkout`).
 *   A remote branch is checked out as the local branch of its name, so a
 *   remote branch that has one is not listed. Changes that are not committed
 *   come along, and git refuses the switch when it would overwrite one.
 * - `merge`: merge a branch into the one checked out
 *   (`POST /api/projects/{id}/git/merge`). The server refuses while a file git
 *   follows is changed and not committed, and undoes a merge that conflicts,
 *   naming the files.
 *
 * The branches are read when the window opens (`GET .../git/branches`): the
 * repository's own, then the remote's as the last sync left them. What the
 * server refuses is shown here and the window stays open.
 */
import { useEffect, useMemo, useState } from 'react';
import { ArrowLeftRight, GitBranch, GitMerge, X } from 'lucide-react';
import { checkoutProjectBranch, getProjectBranches, mergeProjectBranch } from '../../api';
import { useI18n } from '../../i18n';
import SearchSelect from '../SearchSelect';

/**
 * @param {object} props
 * @param {string} props.projectId
 * @param {'switch'|'merge'} props.mode
 * @param {string} [props.current]       the branch checked out, until the list says so itself.
 * @param {number} [props.changedCount]  how many files differ from the last commit.
 * @param {boolean} [props.hasRemote]    the repository has a remote, so its default branch is not pushed from here.
 * @param {function} props.onDone        `(message)` after a switch or a merge went through.
 * @param {function} props.onClose
 */
export default function BranchModal({
  projectId, mode, current = '', changedCount = 0, hasRemote = false, onDone, onClose,
}) {
  const { t } = useI18n();
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [picked, setPicked] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const merging = mode === 'merge';
  const Icon = merging ? GitMerge : ArrowLeftRight;

  useEffect(() => {
    let alive = true;
    getProjectBranches(projectId)
      .then((resp) => { if (alive) setData(resp.data || {}); })
      .catch((e) => { if (alive) setLoadError(e.response?.data?.detail || t('projectDetails.branches.loadFailed')); });
    return () => { alive = false; };
  }, [projectId]); // eslint-disable-line react-hooks/exhaustive-deps -- read once, when the window opens

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const now = data?.current ?? current;
  const items = useMemo(() => {
    const all = data?.branches || [];
    const own = new Set(all.filter((b) => !b.remote).map((b) => b.name));
    return all
      .filter((b) => {
        if (b.name === now) return false;
        // A switch to a remote branch lands on the local branch of its name:
        // when there is one, that is the row to pick.
        if (!merging && b.remote && own.has(b.name.slice(b.name.indexOf('/') + 1))) return false;
        return true;
      })
      .map((b) => ({
        id: b.name,
        name: b.name,
        subtitle: [t(b.remote ? 'projectDetails.branches.remote' : 'projectDetails.branches.local'), b.subject]
          .filter(Boolean).join(' · '),
      }));
  }, [data, now, merging, t]);

  const submit = async (e) => {
    e.preventDefault();
    if (!picked || busy) return;
    setBusy(true);
    setError('');
    try {
      if (merging) {
        const { data: r } = await mergeProjectBranch(projectId, { branch: picked });
        const key = !r.updated ? 'mergedNothing' : r.fast_forward ? 'mergedFastForward' : 'merged';
        onDone?.(t(`projectDetails.branches.${key}`, { branch: r.merged || picked, into: r.into || now }));
      } else {
        const { data: r } = await checkoutProjectBranch(projectId, { branch: picked });
        onDone?.(t('projectDetails.branches.switched', { branch: r.branch || picked }));
      }
      onClose();
    } catch (err) {
      setError(err.response?.data?.detail || t(`projectDetails.branches.${merging ? 'mergeFailed' : 'switchFailed'}`));
    } finally {
      setBusy(false);
    }
  };

  const label = 'block text-xs font-medium text-gray-600 mb-1';
  const titleKey = merging ? 'mergeTitle' : 'switchTitle';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      {/* Not clipped: the list of branches opens under its field and may
          reach past the window's lower edge. */}
      <div role="dialog" aria-modal="true" aria-labelledby="branch-modal-title" data-testid="branch-modal"
        className="w-full max-w-lg bg-white rounded-xl shadow-lg border border-gray-200">
        <div className="flex items-center justify-between px-5 py-3 border-b border-gray-100">
          <h3 id="branch-modal-title" className="text-sm font-semibold text-gray-800 flex items-center gap-2">
            <Icon className="w-4 h-4 text-indigo-600" /> {t(`projectDetails.branches.${titleKey}`)}
          </h3>
          <button type="button" onClick={onClose} aria-label={t('common.close')} className="text-gray-400 hover:text-gray-600">
            <X className="w-4 h-4" />
          </button>
        </div>
        <form onSubmit={submit} className="p-5 space-y-4">
          <p className="text-xs text-gray-500">
            {t(merging ? 'projectDetails.branches.mergeWhat' : 'projectDetails.branches.switchWhat')}
            {now && <> {t('projectDetails.commit.nowOn')} <span className="inline-flex items-center gap-1 font-semibold text-gray-700"><GitBranch className="w-3 h-3" />{now}</span>.</>}
          </p>

          {loadError ? (
            <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg p-2">{loadError}</p>
          ) : (
            <div>
              <span className={label}>{t(merging ? 'projectDetails.branches.mergeFrom' : 'projectDetails.branches.switchTo')}</span>
              <SearchSelect
                testId="branch-select"
                items={items}
                value={picked}
                onChange={(id) => { setPicked(id); setError(''); }}
                placeholder={t(data ? 'projectDetails.branches.pick' : 'common.loading')}
                searchPlaceholder={t('projectDetails.branches.search')}
                noMatchText={t('projectDetails.branches.noMatch')}
                emptyText={t(data ? 'projectDetails.branches.noOther' : 'common.loading')}
              />
              <p className="mt-1 text-xs text-gray-400">{t('projectDetails.branches.remoteHint')}</p>
            </div>
          )}

          {changedCount > 0 && (
            <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg p-2" data-testid="branch-changes-note">
              {t(merging ? 'projectDetails.branches.mergeDirty' : 'projectDetails.branches.switchDirty', { count: changedCount })}
            </p>
          )}
          {merging && hasRemote && now && now === data?.default && (
            <p className="text-xs text-gray-500" data-testid="branch-default-note">
              {t('projectDetails.branches.mergeIntoDefault', { branch: now })}
            </p>
          )}
          {error && (
            <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg p-2 whitespace-pre-wrap">{error}</p>
          )}

          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose}
              className="px-3 py-1.5 text-xs font-medium border border-gray-200 rounded-lg hover:bg-gray-50">
              {t('common.close')}
            </button>
            <button type="submit" disabled={busy || !picked}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 text-white text-xs font-medium rounded-lg hover:bg-indigo-700 disabled:opacity-50">
              <Icon className="w-3.5 h-3.5" />
              {busy ? t('projectDetails.commit.working') : t(`projectDetails.branches.${merging ? 'mergeSubmit' : 'switchSubmit'}`)}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
