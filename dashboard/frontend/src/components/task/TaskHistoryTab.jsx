/**
 * The task's history: one list, newest first, of what people wrote on it, what
 * the agents answered and what happened to it, under a box to write a comment.
 *
 * A comment is read by the next run on the task. With the work already done,
 * the box can also send the task back to whoever did it, comment included.
 */
import { FileText, History, List, MessageSquare, RotateCcw, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { addTaskComment, assignAgent, deleteTaskComment } from '../../api';
import { useI18n } from '../../i18n';
import { PaneTab } from '../PageTabs';
import { canAdminister, useAuth } from '../auth';
import { errorDetail, useToast } from '../toast';
import { ActivityText } from './ActivityEntry';
import ResultBlock, { HISTORY_LINE_ROOM, HISTORY_PAD, HISTORY_TEXT, HISTORY_TEXT_ROOM } from './ResultBlock';
import { entryAgent, historyItems, lastWorkExecutor } from './taskUtils';

const FILTERS = [
  { id: 'all', Icon: List },
  { id: 'comment', Icon: MessageSquare },
  { id: 'result', Icon: FileText },
  { id: 'event', Icon: History },
];

// Statuses in which the task waits for a person's decision of its own, made
// on the card above: sending it back from here would start a second run.
const WAITING = new Set(['awaiting_input', 'awaiting_approval', 'stopped']);

const when = (value) => (value ? new Date(value).toLocaleString() : '');

// Every entry of the list runs the card's whole width, with a line across
// the card between it and the next; its content starts where the heading
// "History" does (HISTORY_PAD). No frame around an entry: a comment and a
// result start with a tinted bar, and a run of events is lines of text.
const HISTORY_LINES = 'divide-y divide-gray-200';

// The list as blocks: a comment or a result each, and the events that follow
// one another as one block of lines, so a run of status changes reads as one
// entry between the comments and results around it.
function historyBlocks(items) {
  const blocks = [];
  for (const item of items) {
    const last = blocks[blocks.length - 1];
    if (item.kind === 'event' && last?.kind === 'events') last.items.push(item);
    else if (item.kind === 'event') blocks.push({ kind: 'events', items: [item] });
    else blocks.push(item);
  }
  return blocks;
}

function Comment({ entry, canDelete, onDelete }) {
  const { t } = useI18n();
  return (
    // Laid out as an agent's result is (ResultBlock): a header bar with who
    // and when, then the text. The bar is in the brand tint where a result's
    // is gray, so a person's words are told from an agent's at a glance.
    <section className="group" data-testid="task-comment">
      <div className={`flex items-center gap-2 ${HISTORY_PAD} py-2 min-w-0 bg-indigo-50`}>
        <MessageSquare className="w-4 h-4 text-indigo-500 shrink-0" />
        <span className="text-sm font-semibold text-gray-800 truncate">
          {entry.author || t('taskDetails.history.you')}
        </span>
        <span className="text-xs text-gray-400 shrink-0">{when(entry.timestamp)}</span>
        {canDelete && (
          <button
            type="button"
            onClick={() => onDelete(entry)}
            title={t('taskDetails.history.deleteComment')}
            aria-label={t('taskDetails.history.deleteComment')}
            className="ml-auto p-1 rounded text-gray-400 hover:text-red-600 hover:bg-red-50 opacity-0 group-hover:opacity-100 focus:opacity-100 phone:opacity-100"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
      <p className={`${HISTORY_PAD} ${HISTORY_TEXT_ROOM} text-sm whitespace-pre-wrap break-words ${HISTORY_TEXT}`}>{entry.message}</p>
    </section>
  );
}

/**
 * @param {object} props
 * @param {object} props.task
 * @param {Array} props.activityLog   the task's activity entries, oldest first.
 * @param {Array} props.taskResults   the agents' results, oldest first.
 * @param {Array} props.runs          the task's execution log (names an old entry's agent).
 * @param {boolean} props.agentWorking  an agent is on the task right now.
 * @param {function} props.onChanged  a comment was added or deleted.
 * @param {function} props.onAssigned the task was sent back; gets the assign response.
 * @param {function} props.onOpenFile opens a result's file in the Files tab.
 */
export function TaskHistoryTab({
  task, activityLog = [], taskResults = [], runs = [], agentWorking = false,
  onChanged, onAssigned, onOpenFile,
}) {
  const { t } = useI18n();
  const toast = useToast();
  const auth = useAuth();
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(''); // '' | 'comment' | 'rework'
  const [filter, setFilter] = useState('all');

  const items = useMemo(() => historyItems(activityLog, taskResults), [activityLog, taskResults]);
  const counts = useMemo(() => items.reduce(
    (acc, item) => ({ ...acc, [item.kind]: (acc[item.kind] || 0) + 1 }), {}), [items]);
  const shown = filter === 'all' ? items : items.filter((item) => item.kind === filter);

  // Sending back needs somebody who did the work, and a task that is neither
  // being worked on nor waiting for a decision.
  const executor = useMemo(() => lastWorkExecutor(activityLog), [activityLog]);
  const canSendBack = Boolean(executor) && !agentWorking
    && task.agent_state !== 'pending_approval' && !WAITING.has(task.status);
  const text = draft.trim();

  const comment = async () => {
    if (!text || sending) return;
    setSending('comment');
    try {
      await addTaskComment(task.id, text);
      setDraft('');
      onChanged?.();
    } catch (e) {
      toast.error(t('taskDetails.history.errors.add'), errorDetail(e));
    } finally {
      setSending('');
    }
  };

  const sendBack = async () => {
    if (!text || sending || !executor) return;
    setSending('rework');
    try {
      const body = executor.kind === 'agent'
        ? { agent_id: executor.id, comment: text }
        : { executor, comment: text };
      const resp = await assignAgent(task.id, body);
      setDraft('');
      onAssigned?.(resp.data || {});
    } catch (e) {
      toast.error(t('taskDetails.history.errors.sendBack'), errorDetail(e));
    } finally {
      setSending('');
    }
  };

  const remove = async (entry) => {
    if (!window.confirm(t('taskDetails.history.confirmDeleteComment'))) return;
    try {
      await deleteTaskComment(task.id, entry.id);
      onChanged?.();
    } catch (e) {
      toast.error(t('taskDetails.history.errors.delete'), errorDetail(e));
    }
  };

  // Its author or an admin deletes a comment; the one operator of a hub
  // without accounts wrote them all.
  const ownId = auth?.user?.id || '';
  const mayDelete = (entry) => Boolean(entry.id)
    && (canAdminister(auth) || (ownId && entry.author_id === ownId));

  return (
    // The comment box, a line across the card, then the entries, each in a
    // frame of its own.
    <div className="bg-white shadow-sm border border-gray-200 rounded-xl overflow-hidden pt-6 phone:pt-4" data-testid="task-history">
      <div className="px-6 phone:px-4">
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); comment(); }
          }}
          rows={2}
          aria-label={t('taskDetails.history.comment')}
          placeholder={t('taskDetails.history.commentPlaceholder')}
          data-testid="task-comment-input"
          className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:outline-none focus:border-indigo-400 resize-y"
        />
        <div className="mt-2 flex items-center justify-end gap-2 flex-wrap">
          <p className="mr-auto text-xs text-gray-400 min-w-[12rem] flex-1">
            {t(agentWorking ? 'taskDetails.history.hintWorking' : 'taskDetails.history.hintNextRun')}
          </p>
          <button
            type="button"
            onClick={comment}
            disabled={!text || Boolean(sending)}
            className={`px-3 py-1.5 rounded-lg text-sm font-medium disabled:opacity-50 ${canSendBack
              ? 'text-gray-700 bg-gray-100 hover:bg-gray-200'
              : 'text-white bg-indigo-600 hover:bg-indigo-700'}`}
          >
            {sending === 'comment' ? t('taskDetails.sending') : t('taskDetails.history.comment')}
          </button>
          {canSendBack && (
            <button
              type="button"
              onClick={sendBack}
              disabled={!text || Boolean(sending)}
              title={t('taskDetails.history.sendBackHint', { executor: executor.id })}
              data-testid="task-send-back"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 max-w-full"
            >
              <RotateCcw className="w-4 h-4 shrink-0" />
              <span className="truncate">
                {sending === 'rework' ? t('taskDetails.sending') : t('taskDetails.history.sendBack', { executor: executor.id })}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* A line across the card parts the box that writes from the list that
          is read. The filter stands beside the heading it narrows, not at
          the card's far edge. */}
      <div className="mt-5 pt-4 mb-3 px-6 phone:px-4 border-t border-gray-200 flex items-center gap-4 flex-wrap">
        <h3 className="text-base font-semibold text-gray-800">{t('taskDetails.history.title')}</h3>
        <div className="inline-flex items-center gap-1 p-0.5 rounded-lg bg-gray-100 max-w-full overflow-x-auto">
          {FILTERS.map(({ id, Icon }) => (
            <PaneTab
              key={id}
              active={filter === id}
              onClick={() => setFilter(id)}
              icon={Icon}
              label={t(`taskDetails.history.filters.${id}`)}
              badge={id === 'comment' || id === 'result' ? (counts[id] || 0) : 0}
            />
          ))}
        </div>
      </div>

      {shown.length > 0 ? (
        <div className={`border-t border-gray-200 ${HISTORY_LINES}`} data-testid="task-history-list">
          {historyBlocks(shown).map((block, idx) => {
            const { entry, kind } = block;
            if (kind === 'result') {
              return (
                <ResultBlock key={`r-${entry.subtask?.id || ''}${entry.run_id || idx}`}
                  entry={entry} taskId={task?.id} onOpenFile={onOpenFile} />
              );
            }
            if (kind === 'comment') {
              return (
                <Comment key={`c-${entry.id || idx}`} entry={entry}
                  canDelete={mayDelete(entry)} onDelete={remove} />
              );
            }
            return (
              <div key={`e-${block.items[0].entry?.timestamp || ''}-${idx}`}
                className={HISTORY_LINES} data-testid="task-events">
                {block.items.map(({ entry: event }, i) => (
                  <div key={`${event?.timestamp || ''}-${i}`}
                    className={`${HISTORY_PAD} ${HISTORY_LINE_ROOM} flex items-baseline gap-3 text-sm text-gray-600`}>
                    <span className="text-xs text-gray-400 shrink-0 w-36 phone:w-auto">
                      {when(event?.timestamp) || t('taskDetails.unknownTime')}
                    </span>
                    <span className="min-w-0"><ActivityText entry={event} agent={entryAgent(event, runs)} /></span>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      ) : (
        <p className="text-sm text-gray-400 italic px-6 pb-6 phone:px-4 phone:pb-4">
          {t(filter === 'all' ? 'taskDetails.history.empty' : 'taskDetails.history.emptyFilter')}
        </p>
      )}
    </div>
  );
}

export default TaskHistoryTab;
