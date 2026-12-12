import { useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../../i18n';

// The task board's toolbar on a phone, under a workspace's tabs
// (`searchInWindow`): one line, with the search as a button that opens a
// small window and the project select taking the room that frees; and in the
// app's top bar on the Tasks page (`inPhoneBar`), where every control is a
// button with an icon.

const ok = (data) => Promise.resolve({ data });
vi.mock('../../api', () => ({
  getTasks: () => ok([
    { id: 't1', title: 'Alpha report', status: 'todo', workspace: 'ws' },
    { id: 't2', title: 'Beta cleanup', status: 'todo', workspace: 'ws' },
    { id: 't3', title: 'Gamma draft', status: 'done', workspace: 'ws', parent_id: 't1' },
  ]),
  getProjects: () => ok([{ id: 'p1', name: 'Site' }]),
  deleteTask: vi.fn(), approveAssignment: vi.fn(), rejectAssignment: vi.fn(), updateTask: vi.fn(),
}));
vi.mock('../stream', () => ({ useLiveRefetch: () => {} }));
vi.mock('../../lib/phone', async (original) => ({ ...(await original()), usePhone: () => true }));
vi.mock('../CreateTaskModal', () => ({ default: () => null }));
vi.mock('../task/AssignExecutorModal', () => ({ default: () => null }));
vi.mock('../task/DependencyChips', () => ({ default: () => null }));

import TaskBoard from '../TaskBoard';

function Host(props) {
  const [target, setTarget] = useState(null);
  return (
    <>
      <div ref={setTarget} data-testid="toolbar" />
      <TaskBoard workspace="ws" selectedWorkspace="ws" toolbarTarget={target} {...props} />
    </>
  );
}
const show = (props) => render(<MemoryRouter><I18nProvider><Host {...props} /></I18nProvider></MemoryRouter>);

describe('the task toolbar on a phone under a workspace\'s tabs', () => {
  // The board keeps its filter for the session and the subtasks switch for good.
  beforeEach(() => { sessionStorage.clear(); localStorage.clear(); });

  it('is one line: a search button, the project select with the room left, the buttons', async () => {
    show({ searchInWindow: true });
    await screen.findByText('Alpha report');
    const bar = screen.getByTestId('toolbar').firstElementChild;
    expect(bar.className).toContain('flex-nowrap');
    expect(within(bar).getByTestId('task-search-open')).toBeInTheDocument();
    // The field itself is not in the line.
    expect(bar.querySelector('[data-task-search]').className).toContain('hidden');
    expect(within(bar).getByTestId('task-project-open').className).toContain('flex-1');
    // The line starts at the left, where the tasks under it start.
    expect(bar.className).toContain('justify-start');
  });

  it('offers the projects in a sheet across the screen and filters by the one picked', async () => {
    show({ searchInWindow: true });
    await screen.findByText('Alpha report');
    expect(screen.queryByTestId('task-project-sheet')).toBeNull();

    fireEvent.click(screen.getByTestId('task-project-open'));
    const sheet = screen.getByTestId('task-project-sheet');
    const options = within(sheet).getAllByRole('option').map((el) => el.textContent);
    expect(options).toEqual(['All projects', 'No project', 'Site']);
    expect(within(sheet).getByRole('option', { name: 'All projects' })).toHaveAttribute('aria-selected', 'true');

    fireEvent.click(within(sheet).getByRole('option', { name: 'Site' }));
    expect(screen.queryByTestId('task-project-sheet')).toBeNull();
    // The button names the project picked, and no task here is in it.
    expect(screen.getByTestId('task-project-open')).toHaveTextContent('Site');
    await waitFor(() => expect(screen.queryByText('Alpha report')).toBeNull());
  });

  it('lists the tasks as rows, not as a table wider than the screen', async () => {
    show({ searchInWindow: true });
    await screen.findByText('Alpha report');
    fireEvent.click(screen.getByTitle('List'));
    expect(await screen.findByTestId('task-list-phone')).toBeInTheDocument();
    expect(document.querySelector('table')).toBeNull();
    expect(within(screen.getByTestId('task-list-phone')).getByText('Beta cleanup')).toBeInTheDocument();
  });

  it('opens the search in a window, filters as the person types and keeps the filter when closed', async () => {
    show({ searchInWindow: true });
    await screen.findByText('Beta cleanup');
    expect(screen.queryByTestId('task-search-window')).toBeNull();

    fireEvent.click(screen.getByTestId('task-search-open'));
    const field = within(screen.getByTestId('task-search-window')).getByRole('searchbox');
    fireEvent.change(field, { target: { value: 'alpha' } });
    await waitFor(() => expect(screen.queryByText('Beta cleanup')).toBeNull());
    expect(screen.getByText('Alpha report')).toBeInTheDocument();

    fireEvent.keyDown(field, { key: 'Enter' });
    expect(screen.queryByTestId('task-search-window')).toBeNull();
    expect(screen.queryByText('Beta cleanup')).toBeNull();
    // The button shows that a search is on.
    expect(screen.getByTestId('task-search-open').className).toContain('bg-indigo-50');
  });

  it('is buttons alone in the app\'s top bar: the search, the projects, one view switch', async () => {
    show({ inPhoneBar: true });
    await screen.findByText('Alpha report');
    const bar = screen.getByTestId('toolbar').firstElementChild;
    expect(bar.className).toContain('flex-nowrap');
    expect(bar.className).not.toContain('w-full');
    expect(bar.querySelector('[data-task-search]').className).toContain('hidden');
    // Nothing in the bar carries text: every control is an icon with a name.
    const buttons = within(bar).getAllByRole('button');
    expect(buttons.map((b) => b.getAttribute('aria-label') || b.title)).toEqual(
      ['Search tasks', 'Show subtasks', 'List', 'New Task']);
    buttons.forEach((b) => expect(b.querySelector('svg')).not.toBeNull());
    // The project filter is not in the bar: it is a block over the tasks.
    expect(within(bar).queryByTestId('task-project-open')).toBeNull();

    // One button for the view: it names the view a tap switches to.
    fireEvent.click(within(bar).getByTestId('task-view-switch'));
    expect(await screen.findByTestId('task-list-phone')).toBeInTheDocument();
    expect(within(bar).getByTestId('task-view-switch')).toHaveAttribute('title', 'Kanban');
  });

  it('has the project filter as a block over the tasks, which names the choice and drops it', async () => {
    show({ inPhoneBar: true });
    await screen.findByText('Alpha report');
    const block = screen.getByTestId('task-project-block');
    expect(block).toHaveTextContent('All projects');
    expect(within(block).queryByTitle('Clear')).toBeNull();

    fireEvent.click(within(block).getByTestId('task-project-open'));
    fireEvent.click(within(screen.getByTestId('task-project-sheet')).getByRole('option', { name: 'Site' }));
    expect(block).toHaveTextContent('Site');
    expect(block.className).toContain('bg-indigo-50');
    await waitFor(() => expect(screen.queryByText('Alpha report')).toBeNull());

    fireEvent.click(within(block).getByTitle('Clear'));
    expect(block).toHaveTextContent('All projects');
    expect(await screen.findByText('Alpha report')).toBeInTheDocument();
  });

  it('keeps the project picked and the search when the person leaves the page and comes back', async () => {
    const first = show({ inPhoneBar: true });
    await screen.findByText('Alpha report');
    fireEvent.click(screen.getByTestId('task-search-open'));
    fireEvent.change(within(screen.getByTestId('task-search-window')).getByRole('searchbox'), { target: { value: 'beta' } });
    fireEvent.click(screen.getByTestId('task-project-open'));
    fireEvent.click(within(screen.getByTestId('task-project-sheet')).getByRole('option', { name: 'No project' }));
    await waitFor(() => expect(screen.queryByText('Alpha report')).toBeNull());
    first.unmount();

    show({ inPhoneBar: true });
    expect(await screen.findByText('Beta cleanup')).toBeInTheDocument();
    expect(screen.queryByText('Alpha report')).toBeNull();
    expect(screen.getByTestId('task-project-block')).toHaveTextContent('No project');
    expect(screen.getByTestId('task-search-open').className).toContain('bg-indigo-50');
  });

  it('drops a kept filter that names a project the workspace no longer has', async () => {
    sessionStorage.setItem('task_board_filter_ws_', JSON.stringify({ query: '', project: 'gone' }));
    show({ inPhoneBar: true });
    expect(await screen.findByText('Alpha report')).toBeInTheDocument();
    expect(screen.getByTestId('task-project-block')).toHaveTextContent('All projects');
  });

  it('shows the subtasks in the list too, as rows under their task', async () => {
    show({ inPhoneBar: true });
    await screen.findByText('Alpha report');
    fireEvent.click(screen.getByTestId('task-view-switch'));
    const list = await screen.findByTestId('task-list-phone');
    // The button stays in the toolbar in the list, and subtasks start hidden.
    const toggle = screen.getByTitle('Show subtasks');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(within(list).queryByText('Gamma draft')).toBeNull();

    fireEvent.click(toggle);
    // The rows of the list, in its groups by status.
    const rows = [...list.querySelectorAll('[role="button"]')].map((row) => row.textContent);
    expect(rows.findIndex((text) => text.includes('Gamma draft')))
      .toBe(rows.findIndex((text) => text.includes('Alpha report')) + 1);
    expect(within(list).getByText('Gamma draft').closest('[data-subtask]')).not.toBeNull();
    expect(within(list).getByText('Alpha report').closest('[data-subtask]')).toBeNull();

    fireEvent.click(toggle);
    expect(within(list).queryByText('Gamma draft')).toBeNull();
  });

  it('shows in the list a subtask a search finds, with subtasks hidden', async () => {
    show({ searchInWindow: true });
    await screen.findByText('Alpha report');
    fireEvent.click(screen.getByTitle('List'));
    const list = await screen.findByTestId('task-list-phone');
    fireEvent.click(screen.getByTestId('task-search-open'));
    fireEvent.change(within(screen.getByTestId('task-search-window')).getByRole('searchbox'), { target: { value: 'gamma' } });
    await waitFor(() => expect(within(list).getByText('Gamma draft')).toBeInTheDocument());
    // Its task stays over it, and the task with nothing found is gone.
    expect(within(list).getByText('Alpha report')).toBeInTheDocument();
    expect(within(list).queryByText('Beta cleanup')).toBeNull();
  });

  it('keeps the field in the line where the board is not under a workspace\'s tabs', async () => {
    show({});
    await screen.findByText('Alpha report');
    const bar = screen.getByTestId('toolbar').firstElementChild;
    expect(within(bar).queryByTestId('task-search-open')).toBeNull();
    expect(bar.querySelector('[data-task-search]').className).not.toContain('hidden');
    expect(bar.className).toContain('flex-wrap');
  });
});
