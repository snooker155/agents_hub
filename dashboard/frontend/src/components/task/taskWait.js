/**
 * What a task waits for from a person, read from the task as the list of
 * tasks gives it: which wait it is, and what a waiting tool call would do.
 * Shown by TaskWaitNote.jsx (a board's card, a list's row) and by the task
 * page's cards (TaskPendingCards.jsx).
 */
import { generalReason } from '../toolApprovalReason';

/**
 * Which wait a task is in: `call` (a tool call that needs a yes), `budget`
 * (its run reached its money cap), `question` (the agent asked something),
 * `assignment` (an assigned agent waits for its start), or null.
 */
export function taskWait(task) {
  if (task?.status === 'awaiting_approval') return task.pending_approval?.kind === 'budget' ? 'budget' : 'call';
  if (task?.status === 'awaiting_input') return 'question';
  if (task?.agent_state === 'pending_approval') return 'assignment';
  return null;
}

/** The commands of a waiting `run_commands` call, or null for any other call. */
export function commandList(pending) {
  const commands = pending?.tool === 'run_commands' ? pending?.input?.commands : null;
  return Array.isArray(commands) && commands.length > 0 ? commands.map(String) : null;
}

/**
 * Why a call was held, when that says something about this call: what a hook
 * or the classifier answered, or the tool's own sentence on what the call
 * would do. Not the sentence every call held by the tool policy or the
 * approval list gets (toolApprovalReason.js): that the call waits for a yes
 * is what the note itself says.
 */
export function callReason(pending) {
  const reason = String(pending?.reason || '').trim();
  return generalReason(reason) ? '' : reason;
}

/**
 * What a waiting call would do: `{ commands }` for a call that runs commands
 * (the list of `run_commands`, the one command of `run_shell`), else
 * `{ args }`, the call's arguments as `name: value` lines.
 */
export function callSummary(pending) {
  const commands = commandList(pending);
  if (commands) return { commands };
  const input = pending?.input;
  if (input == null || input === '') return { args: [] };
  if (typeof input !== 'object') return { args: [String(input)] };
  if (typeof input.command === 'string' && input.command.trim()) return { commands: [input.command] };
  return {
    args: Object.entries(input).map(([name, value]) => (
      `${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)),
  };
}
