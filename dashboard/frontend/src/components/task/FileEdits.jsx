/**
 * The recorded edits of one file of a task, as diffs: what a run's file
 * tools wrote, in the order they wrote it (`GET /api/tasks/{id}/file-diff`,
 * tasks/file_changes.py on the backend). Under a run's result it is that
 * run's edits (`runId`); in the Files tab every run's, each under a line
 * that says whose it is (`showRuns`).
 *
 * A file changed by a command has no record, and says so.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getTaskFileDiff } from '../../api';
import { useI18n } from '../../i18n';
import UnifiedDiff from '../diff/UnifiedDiff';
import { ChangeLines, ChangeMark } from '../projects/ChangeParts';
import { editStatus } from './taskUtils';

export default function FileEdits({ taskId, path, runId = null, showRuns = false, className = '' }) {
  const { t } = useI18n();
  // Kept with what they were read for: another file or run starts unread.
  const key = `${taskId}|${runId || ''}|${path}`;
  const [state, setState] = useState({ key: null, edits: null, error: '' });
  const { edits, error } = state.key === key ? state : { edits: null, error: '' };

  useEffect(() => {
    if (!taskId || !path) return undefined;
    let alive = true;
    getTaskFileDiff(taskId, path, runId)
      .then(({ data }) => { if (alive) setState({ key, edits: data?.changes || [], error: '' }); })
      .catch((e) => {
        if (alive) setState({ key, edits: [], error: e.response?.data?.detail || t('taskDetails.errors.fileDiff') });
      });
    return () => { alive = false; };
  }, [key, taskId, path, runId, t]);

  const note = (text, tone = 'text-gray-500') => <p className={`px-4 py-3 text-sm ${tone}`}>{text}</p>;
  let body;
  if (error) body = note(error, 'text-red-600');
  else if (!edits) body = note(t('taskDetails.loadingFileDiff'));
  else if (edits.length === 0) body = note(t('taskDetails.noRecordedEdits'));
  else {
    body = edits.map((edit, i) => (
      <div key={`${edit.run_id}:${i}`} data-testid="file-edit" className="border-t border-gray-200 first:border-t-0">
        {showRuns && (
          // Whose edit it is: the agent, its subtask, when, and the run's page.
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-4 py-1.5 bg-gray-50 border-b border-gray-200 text-xs text-gray-500">
            <ChangeMark status={editStatus(edit.op)} />
            <span className="font-semibold text-gray-700">{edit.agent_id || t('taskBoard.agent')}</span>
            {edit.subtask && <span className="truncate">{edit.subtask.key ? `${edit.subtask.key} · ` : ''}{edit.subtask.title}</span>}
            {edit.at && <span>{new Date(edit.at).toLocaleString()}</span>}
            <ChangeLines file={edit} />
            {edit.run_id && (
              <Link to={`/messages/${edit.run_id}`} title={edit.run_id}
                className="ml-auto font-mono text-indigo-600 hover:text-indigo-700 hover:underline">
                {edit.run_id.slice(0, 8)}
              </Link>
            )}
          </div>
        )}
        {edit.binary ? note(t('projectDetails.changes.binary'))
          // No lines differ: an empty file was made or removed.
          : !edit.diff.includes('@@') ? note(t('projectDetails.changes.noLines'))
            : <UnifiedDiff diff={edit.diff} flush hunkContext={false} />}
      </div>
    ));
  }
  return <div className={className} data-testid="file-edits">{body}</div>;
}
