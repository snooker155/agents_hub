/**
 * One agent result of a task with a rendered and raw view toggle.
 */
import { Bot, Code2, Eye, FileText, FolderOpen, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import MarkdownRenderer from '../MarkdownRenderer';
import SystemPatchCard from '../SystemPatchCard';
import { parseSystemPatch } from '../systemPatch';
import { useI18n } from '../../i18n';
import { isToolOutputPath } from '../../lib/toolOutputs';
import FileEdits from './FileEdits';
import { editStatus } from './taskUtils';
import { ChangeLines, ChangeMark } from '../projects/ChangeParts';

// The text of an entry of a task's history, a result's or a comment's, in the
// theme's primary text colour: white on the dark theme, near black on the
// light one. The markdown renderer sets a softer gray on its paragraphs,
// lists and table cells, which read as dimmed next to the page's headings,
// so those are set here too.
export const HISTORY_TEXT = 'text-[color:var(--text-primary)] [&_p]:text-[color:var(--text-primary)] '
  + '[&_ul]:text-[color:var(--text-primary)] [&_ol]:text-[color:var(--text-primary)] '
  + '[&_td]:text-[color:var(--text-primary)] [&_th]:text-[color:var(--text-primary)]';

// The side padding of every entry of a task's history: the heading's own
// (TaskHistoryTab.jsx), so an entry's bar and text start where "History"
// does, and the lines between entries run the card's whole width.
export const HISTORY_PAD = 'px-6 phone:px-4';
// The room over and under an entry's text and over and under a line of
// events; an entry's tinted bar keeps its own, smaller one.
export const HISTORY_TEXT_ROOM = 'py-5';
export const HISTORY_LINE_ROOM = 'py-3.5';

// One agent result in a neutral frame of its own: a header line with who
// wrote it (and on which subtask), when, the run and a small view switch,
// then the text, and last the files the run created or changed. A file opens
// its diff right under the list: what the run's file tools recorded of it
// (`entry.changes` says which files have a record, FileEdits reads the
// diffs), with a button that opens the file in the Files tab (`onOpenFile`).
// `taskId` is the task whose page this is; a subtask's result is read through
// it too. No tint, so agents are told apart by the frame alone.
function ResultBlock({ entry, onOpenFile, taskId = null }) {
  const { t } = useI18n();
  const [view, setView] = useState('rendered');
  // The file whose diff is open under the list, or null.
  const [openPath, setOpenPath] = useState(null);
  const text = String(entry.result ?? '');
  // A result the system loop wrote leads with a machine readable marker line;
  // the card built from it goes above the diff, and the marker itself is
  // stripped so it never renders as literal markdown text.
  const patch = useMemo(() => parseSystemPatch(text), [text]);
  const renderedText = patch ? patch.body : text;
  const when = entry.updated_at || entry.timestamp;
  // Saved tool outputs are the agent's scratch, not a result (lib/toolOutputs.js).
  const onDisk = (entry.files || []).filter((path) => !isToolOutputPath(path));
  // What the file tools recorded, by path. A file they removed is in this
  // record alone (the list of files is of those on disk), so it joins the list.
  const changes = Object.fromEntries((entry.changes || []).map((change) => [change.path, change]));
  const files = [...onDisk, ...Object.keys(changes).filter((path) => !onDisk.includes(path) && !isToolOutputPath(path))];
  const shownPath = files.includes(openPath) ? openPath : null;
  const diffTask = taskId || entry.task_id;
  const viewButton = (id, Icon, label) => (
    <button
      type="button"
      onClick={() => setView(id)}
      aria-pressed={view === id}
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded transition-colors ${
        view === id ? 'bg-white text-gray-800 shadow-sm' : 'text-gray-500 hover:text-gray-700'
      }`}
    >
      <Icon className="w-3.5 h-3.5" /> {label}
    </button>
  );
  return (
    // An entry of the task's history, as wide as the card: no frame of its
    // own and no line between its parts (the tinted bars part them); the
    // list draws the line between entries.
    <section>
      {/* The bar is tinted, as a comment's is in the brand colour
          (TaskHistoryTab): gray on white did not show in the light theme. */}
      <div className={`flex items-center gap-2 ${HISTORY_PAD} py-2 min-w-0 flex-wrap bg-teal-100`}>
        <Bot className="w-4 h-4 text-teal-600 shrink-0" />
        <span className="text-sm font-semibold text-gray-800">{entry.agent_id || 'Agent'}</span>
        {entry.subtask && (
          <span className="text-sm text-gray-500 truncate min-w-0" title={entry.subtask.title}>
            {entry.subtask.key ? `${entry.subtask.key} · ` : ''}{entry.subtask.title}
          </span>
        )}
        {when && (
          <span className="text-xs text-gray-400">{new Date(when).toLocaleString()}</span>
        )}
        <div className="ml-auto flex items-center gap-3">
          {entry.run_id && (
            // The run's own page: its input, steps, tools and tokens.
            <Link
              to={`/messages/${entry.run_id}`}
              title={entry.run_id}
              className="text-xs font-mono text-indigo-600 hover:text-indigo-700 hover:underline"
            >
              {entry.run_id.slice(0, 8)}
            </Link>
          )}
          <div className="flex items-center gap-0.5 rounded-md bg-gray-100 p-0.5 text-xs font-medium">
            {viewButton('rendered', Eye, t('taskDetails.rendered'))}
            {viewButton('raw', Code2, t('taskDetails.raw'))}
          </div>
        </div>
      </div>
      <div className={`${HISTORY_PAD} ${HISTORY_TEXT_ROOM}`}>
        {view === 'rendered' ? (
          <div className={`text-sm ${HISTORY_TEXT}`}>
            {patch && <SystemPatchCard meta={patch.meta} />}
            <MarkdownRenderer content={renderedText} />
          </div>
        ) : (
          <pre className={`text-xs whitespace-pre-wrap break-words ${HISTORY_TEXT}`}>{text}</pre>
        )}
      </div>
      {files.length > 0 && (
        <div className={`${HISTORY_PAD} pb-4 flex items-center gap-1.5 flex-wrap`} data-testid="result-files">
          <span className="text-xs text-gray-500">{t('taskDetails.changedFiles')}</span>
          {files.map((path) => {
            const change = changes[path];
            const open = path === shownPath;
            return (
              <button
                key={path}
                type="button"
                onClick={() => setOpenPath(open ? null : path)}
                aria-expanded={open}
                title={path}
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-xs font-mono border max-w-[20rem] ${
                  open ? 'text-white bg-indigo-600 border-indigo-600' : 'text-indigo-700 bg-indigo-50 border-indigo-100 hover:bg-indigo-100'}`}
              >
                <FileText className="w-3 h-3 shrink-0" />
                <span className={`truncate ${change?.op === 'delete' ? 'line-through' : ''}`}>{path}</span>
                {/* The lines the run added and removed, where it recorded them. */}
                {change && !open && <ChangeLines file={change} />}
              </button>
            );
          })}
        </div>
      )}
      {shownPath && (
        // The open file's diff: its name and kind of change, the way to the
        // Files tab, then what this run recorded of it.
        <div data-testid="result-file-diff">
          <div className={`flex items-center gap-2 flex-wrap ${HISTORY_PAD} py-1.5 bg-gray-50`}>
            {changes[shownPath] && <ChangeMark status={editStatus(changes[shownPath].op)} />}
            <span className="min-w-0 flex-1 truncate text-xs font-mono text-gray-700" title={shownPath}>{shownPath}</span>
            {changes[shownPath] && <ChangeLines file={changes[shownPath]} />}
            {onOpenFile && changes[shownPath]?.op !== 'delete' && (
              <button type="button" onClick={() => onOpenFile(shownPath)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-gray-300 bg-white text-xs font-medium text-gray-700 hover:bg-gray-50">
                <FolderOpen className="w-3.5 h-3.5" /> {t('taskDetails.openInFiles')}
              </button>
            )}
            <button type="button" onClick={() => setOpenPath(null)} title={t('common.close')} aria-label={t('common.close')}
              className="p-0.5 rounded text-gray-400 hover:text-gray-600">
              <X className="w-4 h-4" />
            </button>
          </div>
          <FileEdits taskId={diffTask} path={shownPath} runId={entry.run_id} className="max-h-[32rem] overflow-auto" />
        </div>
      )}
    </section>
  );
}

export default ResultBlock;
