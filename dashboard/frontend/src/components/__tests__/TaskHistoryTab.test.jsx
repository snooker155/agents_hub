import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import ToastProvider from '../ToastProvider';

const ok = (data) => Promise.resolve({ data });
const addTaskComment = vi.fn();
const assignAgent = vi.fn();
const deleteTaskComment = vi.fn();
vi.mock('../../api', async (importOriginal) => ({
  ...(await importOriginal()),
  addTaskComment: (...a) => { addTaskComment(...a); return ok({ comment: {} }); },
  assignAgent: (...a) => { assignAgent(...a); return ok({ run_id: 'run-2' }); },
  deleteTaskComment: (...a) => { deleteTaskComment(...a); return ok({ deleted: true }); },
}));

import { TaskHistoryTab } from '../task/TaskHistoryTab';
import { historyItems, lastWorkExecutor } from '../task/taskUtils';

const TASK = { id: 't1', title: 'Menu page', status: 'resolved', agent_state: 'none' };
const LOG = [
  { type: 'created', timestamp: '2026-12-01T10:00:00Z', message: 'Task created' },
  { type: 'agent_assigned', timestamp: '2026-12-01T10:01:00Z', agent: 'swe_agent' },
  { type: 'comment', id: 'c1', timestamp: '2026-12-01T10:20:00Z', message: 'Make the logo bigger', author: 'Ann' },
];
const RESULTS = [
  { run_id: 'run-1', agent_id: 'swe_agent', result: 'Made index.html', updated_at: '2026-12-01T10:10:00Z' },
];

const show = (props = {}) => render(
  <MemoryRouter><I18nProvider><ToastProvider>
    <TaskHistoryTab task={TASK} activityLog={LOG} taskResults={RESULTS} {...props} />
  </ToastProvider></I18nProvider></MemoryRouter>,
);

beforeEach(() => { addTaskComment.mockClear(); assignAgent.mockClear(); deleteTaskComment.mockClear(); });

describe('history helpers', () => {
  it('puts comments, results and events in one list, newest first', () => {
    expect(historyItems(LOG, RESULTS).map((i) => i.kind)).toEqual(['comment', 'result', 'event', 'event']);
  });

  it('names who last did the work, skipping routing and review', () => {
    expect(lastWorkExecutor(LOG)).toEqual({ kind: 'agent', id: 'swe_agent' });
    expect(lastWorkExecutor([...LOG, { type: 'agent_assigned', agent: 'code_reviewer' }]))
      .toEqual({ kind: 'agent', id: 'swe_agent' });
    expect(lastWorkExecutor([...LOG, { type: 'agent_assigned', agent: 'flow:fl_1' }]))
      .toEqual({ kind: 'flow', id: 'fl_1' });
    expect(lastWorkExecutor([...LOG, { type: 'history_cleared' }])).toBeNull();
    expect(lastWorkExecutor([LOG[0]])).toBeNull();
  });
});

describe('TaskHistoryTab', () => {
  it('shows the comment, the result and the events together', () => {
    show();
    const history = screen.getByTestId('task-history');
    expect(within(history).getByTestId('task-comment')).toHaveTextContent('Make the logo bigger');
    expect(within(history).getByTestId('task-comment')).toHaveTextContent('Ann');
    expect(history).toHaveTextContent('Made index.html');
    expect(history).toHaveTextContent('Task created');
  });

  it('narrows the list to comments', () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: /Comments/ }));
    const history = screen.getByTestId('task-history');
    expect(history).toHaveTextContent('Make the logo bigger');
    expect(history).not.toHaveTextContent('Made index.html');
    expect(history).not.toHaveTextContent('Task created');
  });

  it('saves a comment', async () => {
    const onChanged = vi.fn();
    show({ onChanged });
    fireEvent.change(screen.getByTestId('task-comment-input'), { target: { value: ' Add a footer ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
    await waitFor(() => expect(addTaskComment).toHaveBeenCalledWith('t1', 'Add a footer'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(screen.getByTestId('task-comment-input')).toHaveValue('');
  });

  it('sends the task back to who did the work, with the comment', async () => {
    const onAssigned = vi.fn();
    show({ onAssigned });
    const button = screen.getByTestId('task-send-back');
    expect(button).toHaveTextContent('swe_agent');
    expect(button).toBeDisabled();   // nothing written yet
    fireEvent.change(screen.getByTestId('task-comment-input'), { target: { value: 'The header overlaps the logo' } });
    fireEvent.click(button);
    await waitFor(() => expect(assignAgent).toHaveBeenCalledWith(
      't1', { agent_id: 'swe_agent', comment: 'The header overlaps the logo' }));
    await waitFor(() => expect(onAssigned).toHaveBeenCalledWith({ run_id: 'run-2' }));
  });

  it('offers no sending back while an agent works or nobody has worked yet', () => {
    const { unmount } = show({ agentWorking: true });
    expect(screen.queryByTestId('task-send-back')).toBeNull();
    expect(screen.getByTestId('task-history')).toHaveTextContent(/Live output/);
    unmount();
    show({ activityLog: [LOG[0]], taskResults: [] });
    expect(screen.queryByTestId('task-send-back')).toBeNull();
  });

  it('deletes a comment after asking', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onChanged = vi.fn();
    show({ onChanged });
    fireEvent.click(screen.getByRole('button', { name: 'Delete comment' }));
    await waitFor(() => expect(deleteTaskComment).toHaveBeenCalledWith('t1', 'c1'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });
});
