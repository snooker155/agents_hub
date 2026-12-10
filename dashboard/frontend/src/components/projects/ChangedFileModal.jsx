/**
 * A changed file of a project's repository in a window, opened from the
 * Repository tab's list of changed files: as its diff against the last
 * commit, and as the file itself as it is now. Read only.
 *
 * The diff is read when the window opens (`GET .../changes/diff`), the file
 * the first time its view is asked for (`GET .../file-content`). A deleted
 * file has only a diff.
 */
import { useEffect, useState } from 'react';
import { FileText, GitCompare, X } from 'lucide-react';
import { getProjectFileContent, getProjectFileDiff } from '../../api';
import { useI18n } from '../../i18n';
import { codeLanguageFor } from '../../lib/codeLanguage';
import CodeBlock from '../CodeBlock';
import UnifiedDiff from '../diff/UnifiedDiff';
import { ChangeLines, ChangeMark } from './ChangeParts';

/**
 * @param {object} props
 * @param {string} props.projectId
 * @param {object} props.file      a file of the changes list ({path, status, old_path, additions, deletions, binary}).
 * @param {Function} props.onClose
 */
export default function ChangedFileModal({ projectId, file, onClose }) {
  const { t } = useI18n();
  const [view, setView] = useState('diff');
  const [diff, setDiff] = useState(null);
  const [diffError, setDiffError] = useState('');
  const [content, setContent] = useState(null);
  const [contentError, setContentError] = useState('');
  const path = file.path;
  const deleted = file.status === 'deleted';

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    let alive = true;
    getProjectFileDiff(projectId, path)
      .then(({ data }) => { if (alive) setDiff(data); })
      .catch((e) => {
        if (alive) setDiffError(e.response?.data?.detail || e.message || t('projectDetails.changes.errors.diff'));
      });
    return () => { alive = false; };
  }, [projectId, path, t]);

  // Read once, the first time the file's own view is opened.
  const wantFile = view === 'file' || content !== null || contentError !== '';
  useEffect(() => {
    if (!wantFile) return undefined;
    let alive = true;
    getProjectFileContent(projectId, path)
      .then(({ data }) => { if (alive) setContent(data || {}); })
      .catch((e) => {
        if (alive) setContentError(e.response?.data?.detail || t('projectDetails.errors.loadFile'));
      });
    return () => { alive = false; };
  }, [wantFile, projectId, path, t]);

  const note = (text, tone = 'text-gray-500') => <p className={`p-4 text-sm ${tone}`}>{text}</p>;
  let body;
  if (view === 'diff') {
    if (diffError) body = note(diffError, 'text-red-600');
    else if (!diff) body = note(t('projectDetails.loading'));
    else if (diff.binary) body = note(t('projectDetails.changes.binary'));
    // No lines differ: an empty file, or only its mode or name changed.
    else if (!diff.diff.includes('@@')) body = note(t('projectDetails.changes.noLines'));
    else {
      body = (
        <>
          <UnifiedDiff diff={diff.diff} flush hunkContext={false} />
          {diff.truncated && <p className="px-4 py-2 text-xs text-amber-700">{t('projectDetails.changes.truncatedDiff')}</p>}
        </>
      );
    }
  } else if (contentError) body = note(contentError, 'text-red-600');
  else if (!content) body = note(t('projectDetails.loading'));
  else if (typeof content.content !== 'string') body = note(t('projectDetails.changes.binary'));
  else {
    body = (
      // The code fills the window from edge to edge, as the diff does: no
      // space around it, and the block's own frame and corners are dropped.
      <div className="[&_.hl-code-block]:m-0 [&_.hl-code-block]:rounded-none [&_.hl-code-block]:border-0" data-testid="changed-file-content">
        <CodeBlock language={codeLanguageFor(path)} code={content.content} lineNumbers />
        {content.truncated && <p className="px-4 py-2 text-xs text-amber-700">{t('projectDetails.changes.truncatedFile')}</p>}
      </div>
    );
  }

  const tab = (id, Icon, label, onClick, disabled = false) => (
    <button type="button" onClick={onClick} disabled={disabled} aria-pressed={view === id}
      title={disabled ? t('projectDetails.changes.fileGone') : undefined}
      className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold border-r last:border-r-0 border-gray-200 disabled:opacity-40 disabled:cursor-not-allowed ${
        view === id ? 'bg-indigo-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}>
      <Icon className="w-3.5 h-3.5" /> {label}
    </button>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 phone:p-0">
      <div role="dialog" aria-modal="true" aria-labelledby="changed-file-title" data-testid="changed-file-modal"
        className="w-full max-w-5xl h-[85vh] phone:h-full flex flex-col bg-white rounded-xl phone:rounded-none shadow-lg border border-gray-200 overflow-hidden">
        <div className="shrink-0 flex items-center gap-3 flex-wrap px-4 py-2.5 border-b border-gray-200 bg-gray-50">
          <div className="min-w-[8rem] flex-1">
            <div className="flex items-center gap-1.5 text-xs text-gray-500">
              <ChangeMark status={file.status} />
              {t(`projectDetails.changes.status.${file.status}`)}
              {file.old_path && <> · {t('projectDetails.changes.renamedFrom', { path: file.old_path })}</>}
              <ChangeLines file={file} />
            </div>
            <div id="changed-file-title" className="text-sm font-medium text-gray-800 truncate" title={path}>{path}</div>
          </div>
          <div className="inline-flex rounded-lg border border-gray-200 overflow-hidden shrink-0">
            {tab('diff', GitCompare, t('projectDetails.changes.viewDiff'), () => setView('diff'))}
            {tab('file', FileText, t('projectDetails.changes.viewFile'), () => setView('file'), deleted)}
          </div>
          <button type="button" onClick={onClose} aria-label={t('common.close')} className="shrink-0 p-1 text-gray-400 hover:text-gray-600">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-auto" data-testid="changed-file-body">{body}</div>
      </div>
    </div>
  );
}
