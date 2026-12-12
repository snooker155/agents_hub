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

  const AGENTS = [
    { id: 'swe_agent', name: 'Software Engineering Agent' },
    { id: 'code_reviewer', name: 'Code Reviewer' },
  ];

  it('offers the agents as an @ is typed, and writes the pick into the comment', () => {
    show({ agents: AGENTS });
    const box = screen.getByTestId('task-comment-input');
    fireEvent.change(box, { target: { value: 'Check the header @rev', selectionStart: 21 } });
    const menu = screen.getByTestId('mention-menu');
    expect(within(menu).getAllByRole('option')).toHaveLength(1);
    expect(menu).toHaveTextContent('Code Reviewer');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(screen.queryByTestId('mention-menu')).toBeNull();
    expect(box).toHaveValue('Check the header @code_reviewer ');
  });

  it('starts the agent a comment names on the task, the comment as written', async () => {
    const onAssigned = vi.fn();
    show({ agents: AGENTS, onAssigned });
    expect(screen.queryByTestId('task-start-named')).toBeNull();
    fireEvent.change(screen.getByTestId('task-comment-input'),
      { target: { value: '@code_reviewer check the header once more' } });
    // The named agent takes the place of "send back to who did the work".
    expect(screen.queryByTestId('task-send-back')).toBeNull();
    expect(screen.getByTestId('task-comment-hint')).toHaveTextContent('Code Reviewer');
    const start = screen.getByTestId('task-start-named');
    expect(start).toHaveTextContent('code_reviewer');
    fireEvent.click(start);
    await waitFor(() => expect(assignAgent).toHaveBeenCalledWith(
      't1', { agent_id: 'code_reviewer', comment: '@code_reviewer check the header once more' }));
    await waitFor(() => expect(onAssigned).toHaveBeenCalledWith({ run_id: 'run-2' }));
    expect(addTaskComment).not.toHaveBeenCalled();
    expect(screen.getByTestId('task-comment-input')).toHaveValue('');
  });

  it('starts the named agent on Ctrl+Enter, and still saves a plain comment with the button', async () => {
    show({ agents: AGENTS });
    const box = screen.getByTestId('task-comment-input');
    fireEvent.change(box, { target: { value: '@swe_agent make the logo bigger' } });
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
    await waitFor(() => expect(addTaskComment).toHaveBeenCalledWith('t1', '@swe_agent make the logo bigger'));
    expect(assignAgent).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: '@swe_agent make the logo bigger' } });
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(assignAgent).toHaveBeenCalledWith(
      't1', { agent_id: 'swe_agent', comment: '@swe_agent make the logo bigger' }));
  });

  it('starts nobody while an agent works on the task or it waits for a decision', async () => {
    const { unmount } = show({ agents: AGENTS, agentWorking: true });
    const box = screen.getByTestId('task-comment-input');
    fireEvent.change(box, { target: { value: '@code_reviewer look at this' } });
    expect(screen.queryByTestId('task-start-named')).toBeNull();
    expect(screen.getByTestId('task-comment-hint')).toHaveTextContent(/no agent is started/);
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(addTaskComment).toHaveBeenCalledWith('t1', '@code_reviewer look at this'));
    expect(assignAgent).not.toHaveBeenCalled();
    unmount();
    show({ agents: AGENTS, task: { ...TASK, status: 'awaiting_approval' } });
    fireEvent.change(screen.getByTestId('task-comment-input'), { target: { value: '@code_reviewer look' } });
    expect(screen.queryByTestId('task-start-named')).toBeNull();
  });

  it('leaves an @word that is no agent as plain text', () => {
    show({ agents: AGENTS });
    fireEvent.change(screen.getByTestId('task-comment-input'), { target: { value: 'ask @ann about the logo' } });
    expect(screen.queryByTestId('task-start-named')).toBeNull();
    expect(screen.getByTestId('task-send-back')).toBeInTheDocument();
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
