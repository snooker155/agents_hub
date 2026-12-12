import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../../i18n';

// A task that waits for a person says so where tasks are listed, on the
// board's card and in the list's row: what the agent wants to run, with the
// yes and the no for a tool call. And the list is divided by status, as the
// board is by column.

const api = vi.hoisted(() => ({ tasks: [], approveTaskCall: null, approveAssignment: null, rejectAssignment: null }));
vi.mock('../../api', () => ({
  getTasks: () => Promise.resolve({ data: api.tasks }),
  getProjects: () => Promise.resolve({ data: [] }),
  approveTaskCall: (...args) => api.approveTaskCall(...args),
  approveAssignment: (...args) => api.approveAssignment(...args),
  rejectAssignment: (...args) => api.rejectAssignment(...args),
  deleteTask: vi.fn(), updateTask: vi.fn(),
}));
vi.mock('../stream', () => ({ useLiveRefetch: () => {} }));
vi.mock('../CreateTaskModal', () => ({ default: () => null }));
vi.mock('../task/AssignExecutorModal', () => ({ default: () => null }));
vi.mock('../task/DependencyChips', () => ({ default: () => null }));

import TaskBoard from '../TaskBoard';
import { callReason, callSummary, taskWait } from '../task/taskWait';

const CALL = {
  id: 'call', title: 'Brighter button', description: 'The pressed state is hard to tell', status: 'awaiting_approval', workspace: 'ws',
  assigned_agent_type: 'swe_agent', agent_state: 'completed',
  pending_approval: {
    tool: 'run_commands', agent_id: 'swe_agent',
    input: { commands: ['npm test', 'npm run build'], timeout: 600 },
    reason: 'The tool policy asks a person before `run_commands` runs.',
  },
};
const QUESTION = {
  id: 'ask', title: 'Pick a colour', status: 'awaiting_input', workspace: 'ws',
  assigned_agent_type: 'designer', agent_state: 'completed',
  pending_question: { question: 'Blue or green?', agent_id: 'designer' },
};
const BUDGET = {
  id: 'cap', title: 'Long research', status: 'awaiting_approval', workspace: 'ws',
  assigned_agent_type: 'researcher', agent_state: 'completed',
  pending_approval: { kind: 'budget', spent_usd: 2, limit_usd: 2, agent_id: 'researcher' },
};
const ASSIGNED = {
  id: 'asg', title: 'Write the docs', status: 'pending', workspace: 'ws',
  assigned_agent_type: 'writer', agent_state: 'pending_approval',
};
const PLAIN = [
  { id: 'd1', title: 'Shipped thing', status: 'done', workspace: 'ws' },
  { id: 't1', title: 'Alpha report', status: 'todo', workspace: 'ws' },
  { id: 'p1', title: 'Beta cleanup', status: 'in_progress', workspace: 'ws', assigned_agent_type: 'swe_agent', agent_state: 'running' },
  { id: 's1', title: 'Gamma draft', status: 'done', workspace: 'ws', parent_id: 'p1' },
];

const show = () => render(
  <MemoryRouter><I18nProvider><TaskBoard workspace="ws" selectedWorkspace="ws" /></I18nProvider></MemoryRouter>,
);
const noteOf = async (title) => {
  const heading = await screen.findByText(title);
  const box = heading.closest('[draggable], tr, [role="button"]');
  return within(box).getByTestId('task-wait');
};

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  api.tasks = [CALL, QUESTION, BUDGET, ASSIGNED, ...PLAIN];
  api.approveTaskCall = vi.fn(() => Promise.resolve({ data: {} }));
  api.approveAssignment = vi.fn(() => Promise.resolve({ data: {} }));
  api.rejectAssignment = vi.fn(() => Promise.resolve({ data: {} }));
});

describe('a waiting task on the board', () => {
  it('shows the commands its agent wants to run, and a yes approves the call', async () => {
    show();
    const note = await noteOf('Brighter button');
    expect(note).toHaveAttribute('data-wait', 'call');
    // The note closes the card, out to its sides and its bottom edge.
    const card = note.closest('[draggable]');
    expect(card.lastElementChild).toBe(note);
    expect(note.className).toContain('-mx-3 -mb-3');
    // The answer closes the note, at its right.
    const answer = within(note).getByTestId('task-wait-answer');
    expect(note.lastElementChild).toBe(answer);
    expect(answer.className).toContain('justify-end');
    expect(within(answer).getAllByRole('button').map((b) => b.textContent.trim())).toEqual(['Approve', 'Deny']);
    expect(note).toHaveTextContent('swe_agent wants to run:');
    const lines = within(note).getByTestId('task-wait-lines');
    expect(within(lines).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['npm test', 'npm run build']);
    // That the tool policy held the call is not said: the note says it waits.
    expect(note).not.toHaveTextContent('The tool policy asks a person');
    // The card has the task's name, not the start of its description.
    expect(screen.queryByText('The pressed state is hard to tell')).toBeNull();
    // The run that stopped to ask closed as completed: the card does not say so.
    expect(within(note.closest('[draggable]')).queryByText('completed')).toBeNull();

    // The call was answered: the next read has the task back at work.
    api.tasks = [{ ...CALL, status: 'in_progress', pending_approval: null, agent_state: 'running' }];
    fireEvent.click(within(note).getByRole('button', { name: 'Approve' }));
    expect(api.approveTaskCall).toHaveBeenCalledWith('call', true);
    await waitFor(() => expect(screen.queryByTestId('task-wait')).toBeNull());
  });

  it('sends a no as a refusal', async () => {
    show();
    const note = await noteOf('Brighter button');
    fireEvent.click(within(note).getByRole('button', { name: 'Deny' }));
    expect(api.approveTaskCall).toHaveBeenCalledWith('call', false);
  });

  it('names any other tool and lists its arguments', async () => {
    api.tasks = [{
      ...CALL,
      pending_approval: { tool: 'git_publish', input: { branch: 'main', force: false }, reason: 'A hook asks before a push to main.' },
    }];
    show();
    const note = await noteOf('Brighter button');
    expect(note).toHaveTextContent('swe_agent wants to call git_publish');
    // A reason that is about this call is kept.
    expect(note).toHaveTextContent('A hook asks before a push to main.');
    expect(within(note).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['branch: main', 'force: false']);
  });

  it('shows a question and a money cap and leads to the task for the answer', async () => {
    show();
    const question = await noteOf('Pick a colour');
    expect(question).toHaveTextContent('designer asks:');
    expect(question).toHaveTextContent('Blue or green?');
    expect(within(question).getByRole('link', { name: 'Answer' })).toHaveAttribute('href', '/tasks/ask');
    expect(within(question).queryByRole('button')).toBeNull();

    const cap = await noteOf('Long research');
    expect(cap).toHaveAttribute('data-wait', 'budget');
    expect(cap).toHaveTextContent('$2.00 spent of $2.00');
    expect(within(cap).getByRole('link', { name: 'Set a new cap' })).toHaveAttribute('href', '/tasks/cap');
    expect(within(cap).queryByRole('button')).toBeNull();
  });

  it('approves and rejects an assignment that waits for its start', async () => {
    show();
    const note = await noteOf('Write the docs');
    expect(note).toHaveTextContent('The assignment of writer waits for approval');
    fireEvent.click(within(note).getByRole('button', { name: 'Approve' }));
    expect(api.approveAssignment).toHaveBeenCalledWith('asg');
    fireEvent.click(within(note).getByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(api.rejectAssignment).toHaveBeenCalledWith('asg'));
    expect(api.approveTaskCall).not.toHaveBeenCalled();
  });
});

describe('the task list', () => {
  const list = async () => {
    show();
    await screen.findByText('Alpha report');
    fireEvent.click(screen.getByTitle('List'));
    return screen.findAllByTestId('task-list-group');
  };

  it('is divided by status, in the order of the board\'s columns', async () => {
    const groups = await list();
    expect(groups.map((g) => g.getAttribute('data-group'))).toEqual(['todo', 'waiting_approval', 'in_progress', 'done']);
    expect(groups.map((g) => within(g).getByTestId('task-list-band').textContent)).toEqual(
      ['Todo1', 'Waiting4', 'In Progress1', 'Done1']);
    const waiting = groups[1];
    for (const title of ['Brighter button', 'Pick a colour', 'Long research', 'Write the docs']) {
      expect(within(waiting).getByText(title)).toBeInTheDocument();
    }
    expect(within(groups[3]).getByText('Shipped thing')).toBeInTheDocument();
  });

  it('keeps a subtask under its task, in its task\'s group', async () => {
    localStorage.setItem('task_manager_show_subtasks_ws', 'true');
    const groups = await list();
    const working = groups.find((g) => g.getAttribute('data-group') === 'in_progress');
    expect(within(working).getByText('Gamma draft').closest('tr')).toHaveAttribute('data-subtask');
    const done = groups.find((g) => g.getAttribute('data-group') === 'done');
    expect(within(done).queryByText('Gamma draft')).toBeNull();
  });

  it('says in a column of its own what the agent wants to run and takes the answer there', async () => {
    await list();
    const row = screen.getByText('Brighter button').closest('tr');
    const note = within(row).getByTestId('task-wait');
    expect(note).toHaveTextContent('swe_agent wants to run:');
    expect(note).toHaveTextContent('npm test');
    // In a row it is a box of its own, not a card's last band.
    expect(note.className).not.toContain('-mb-3');
    expect(within(row).queryByText('The pressed state is hard to tell')).toBeNull();
    // The note is the cell of the "Waiting for" column, not a part of the title's.
    const column = [...document.querySelectorAll('thead th')].findIndex((th) => th.textContent === 'Waiting for');
    expect(column).toBeGreaterThan(-1);
    expect(note.closest('td')).toBe(row.children[column]);
    expect(screen.getByText('Brighter button').closest('td')).not.toBe(note.closest('td'));
    // A task that waits for nobody has a dash there.
    expect(screen.getByText('Alpha report').closest('tr').children[column]).toHaveTextContent('—');

    fireEvent.click(within(note).getByRole('button', { name: 'Approve' }));
    expect(api.approveTaskCall).toHaveBeenCalledWith('call', true);
  });

  it('says so when the answer could not be sent, and reads the tasks again', async () => {
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
    api.approveTaskCall = vi.fn(() => Promise.reject({ response: { data: { detail: 'Task is not awaiting approval' } } }));
    await list();
    const note = within(screen.getByText('Brighter button').closest('tr')).getByTestId('task-wait');
    api.tasks = PLAIN;
    fireEvent.click(within(note).getByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(alert).toHaveBeenCalledWith(expect.stringContaining('Task is not awaiting approval')));
    await waitFor(() => expect(screen.queryByText('Brighter button')).toBeNull());
    alert.mockRestore();
  });
});

describe('what a task waits for', () => {
  it('is read from its status and its pending record', () => {
    expect(taskWait(CALL)).toBe('call');
    expect(taskWait(BUDGET)).toBe('budget');
    expect(taskWait(QUESTION)).toBe('question');
    expect(taskWait(ASSIGNED)).toBe('assignment');
    expect(taskWait(PLAIN[0])).toBeNull();
  });

  it('leaves out the sentence every held call gets, and keeps a reason of the call\'s own', () => {
    expect(callReason(CALL.pending_approval)).toBe('');
    expect(callReason({ tool: 'run_shell', reason: '`run_shell` is on this workspace\'s approval list.' })).toBe('');
    expect(callReason({ tool: 'delete_task', reason: 'Deletes the task and its 3 subtasks.' })).toBe('Deletes the task and its 3 subtasks.');
    expect(callReason({ tool: 'noop' })).toBe('');
  });

  it('is a list of commands for a call that runs them, else the arguments', () => {
    expect(callSummary(CALL.pending_approval)).toEqual({ commands: ['npm test', 'npm run build'] });
    expect(callSummary({ tool: 'run_shell', input: { command: 'ls -la', timeout: 30 } })).toEqual({ commands: ['ls -la'] });
    expect(callSummary({ tool: 'write_file', input: { path: 'a.txt', lines: [1, 2] } }))
      .toEqual({ args: ['path: a.txt', 'lines: [1,2]'] });
    expect(callSummary({ tool: 'noop', input: null })).toEqual({ args: [] });
  });
});
