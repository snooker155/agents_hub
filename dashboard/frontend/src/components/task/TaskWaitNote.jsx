/**
 * What a task waits for from a person, said on the task wherever tasks are
 * listed (a board's card, a list's row): the tool call its agent stopped on,
 * with the commands or arguments it would run and the yes and the no (why it
 * was held only when that is about this call, taskWait.js callReason); the
 * question it asked; the money cap its run reached; an assignment that waits
 * for its start. The question and the cap are answered on the task's page (an
 * answer is text, a new cap is a number), so those two lead there. The answer
 * stands in the note's bottom right corner.
 */
import { Link } from 'react-router-dom';
import { DollarSign, HelpCircle, Loader, ShieldQuestion, ThumbsDown, ThumbsUp, UserCheck } from 'lucide-react';
import { fmtUsd } from './taskUtils';
import { callReason, callSummary, taskWait } from './taskWait';
import { useI18n } from '../../i18n';

const BUTTON = 'inline-flex items-center justify-center gap-1 rounded border px-2 py-0.5 text-xs font-medium disabled:opacity-50';
const YES = `${BUTTON} border-green-200 bg-green-50 text-green-700 hover:bg-green-100`;
const NO = `${BUTTON} border-red-200 bg-red-50 text-red-700 hover:bg-red-100`;

/**
 * `onCall(approved)` answers the tool call, `onAssignment(approved)` the
 * assignment; `busy` while an answer is on its way. `linkState` is the router
 * state the task's page gets (the way back to the board it was opened from).
 * `footer`: the note closes a board's card, out to the card's sides and its
 * bottom edge (the card's own padding undone), with a line over it alone.
 */
export default function TaskWaitNote({ task, busy = false, onCall, onAssignment, linkState, footer = false, className = '' }) {
  const { t } = useI18n();
  const kind = taskWait(task);
  if (!kind) return null;

  const pending = task.pending_approval || {};
  const agentWord = t('taskBoard.agent');
  let Icon = ShieldQuestion;
  let headline;
  let lines = [];
  // Commands run in their order, so more than one are numbered; arguments are not.
  let numbered = false;
  let detail = '';
  let answer = null;

  // The yes and the no, each a button; a click on one is not a click on the
  // row or the card under it.
  const buttons = (decide, yesLabel, noLabel) => (
    <>
      <button type="button" disabled={busy} className={YES} data-testid="task-wait-yes"
        onClick={(e) => { e.stopPropagation(); decide(true); }}>
        {busy ? <Loader className="w-3 h-3 animate-spin" /> : <ThumbsUp className="w-3 h-3" />} {yesLabel}
      </button>
      <button type="button" disabled={busy} className={NO} data-testid="task-wait-no"
        onClick={(e) => { e.stopPropagation(); decide(false); }}>
        <ThumbsDown className="w-3 h-3" /> {noLabel}
      </button>
    </>
  );
  const toTask = (label) => (
    <Link to={`/tasks/${task.id}`} state={linkState} onClick={(e) => e.stopPropagation()}
      className="font-medium text-amber-800 underline hover:text-amber-950">
      {label}
    </Link>
  );

  if (kind === 'call') {
    const agent = pending.agent_id || task.assigned_agent_type || agentWord;
    const summary = callSummary(pending);
    if (summary.commands) {
      headline = t('taskBoard.wait.run', { agent });
      lines = summary.commands;
      numbered = lines.length > 1;
    } else {
      headline = (
        <>
          {t('taskBoard.wait.call', { agent })}{' '}
          <code className="rounded bg-amber-100 px-1 font-mono">{pending.tool || '—'}</code>
        </>
      );
      lines = summary.args;
    }
    detail = callReason(pending);
    if (onCall) answer = buttons(onCall, t('taskDetails.approveCall'), t('taskDetails.denyCall'));
  } else if (kind === 'budget') {
    Icon = DollarSign;
    headline = t('taskBoard.wait.budget', { spent: fmtUsd(pending.spent_usd), limit: fmtUsd(pending.limit_usd) });
    answer = toTask(t('taskBoard.wait.raiseCap'));
  } else if (kind === 'question') {
    Icon = HelpCircle;
    const question = task.pending_question || {};
    headline = t('taskBoard.wait.question', { agent: question.agent_id || task.assigned_agent_type || agentWord });
    detail = question.question || '';
    answer = toTask(t('taskBoard.wait.answer'));
  } else {
    Icon = UserCheck;
    headline = t('taskBoard.wait.assignment', { agent: task.executor?.id || task.assigned_agent_type || agentWord });
    if (onAssignment) answer = buttons(onAssignment, t('taskBoard.approve'), t('taskBoard.reject'));
  }

  return (
    <div
      data-testid="task-wait"
      data-wait={kind}
      className={`${footer
        ? '-mx-3 -mb-3 rounded-b-[7px] border-t px-3 py-2'
        : 'rounded border px-2 py-1.5'} border-amber-200 bg-amber-50 text-xs text-amber-900 whitespace-normal ${className}`}
    >
      <div className="flex items-start gap-1.5">
        <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
        <span className="min-w-0 font-medium break-words">{headline}</span>
      </div>
      {lines.length > 0 && (
        // All of what would run, never a part: the person says yes to the
        // whole call. A long one scrolls inside its box.
        <ol data-testid="task-wait-lines"
          className={`mt-1 max-h-40 overflow-y-auto rounded border border-amber-200 bg-white px-2 py-1 text-gray-800 space-y-0.5 ${
            numbered ? 'list-decimal list-inside' : 'list-none'}`}>
          {lines.map((line, i) => (
            // The list is fixed and may repeat a line: the position is the key.
            <li key={`${i}:${line}`}><code className="font-mono whitespace-pre-wrap break-words">{line}</code></li>
          ))}
        </ol>
      )}
      {detail && <p className="mt-1 whitespace-pre-wrap break-words text-amber-800">{detail}</p>}
      {/* The answer, in the note's bottom right corner. */}
      {answer && <div className="mt-1.5 flex justify-end gap-1.5" data-testid="task-wait-answer">{answer}</div>}
    </div>
  );
}
