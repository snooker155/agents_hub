import { useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../../i18n';

// The task board's toolbar on a phone, under a workspace's tabs
// (`searchInWindow`): one line, with the search as a button that opens a
// small window and the project select taking the room that frees.

const ok = (data) => Promise.resolve({ data });
vi.mock('../../api', () => ({
  getTasks: () => ok([
    { id: 't1', title: 'Alpha report', status: 'todo', workspace: 'ws' },
    { id: 't2', title: 'Beta cleanup', status: 'todo', workspace: 'ws' },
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
  it('is one line: a search button, the project select with the room left, the buttons', async () => {
    show({ searchInWindow: true });
    await screen.findByText('Alpha report');
    const bar = screen.getByTestId('toolbar').firstElementChild;
    expect(bar.className).toContain('flex-nowrap');
    expect(within(bar).getByTestId('task-search-open')).toBeInTheDocument();
    // The field itself is not in the line.
    expect(bar.querySelector('[data-task-search]').className).toContain('hidden');
    expect(within(bar).getByTestId('task-project-open').className).toContain('flex-1');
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

  it('keeps the field in the line where the board is not under a workspace\'s tabs', async () => {
    show({});
    await screen.findByText('Alpha report');
    const bar = screen.getByTestId('toolbar').firstElementChild;
    expect(within(bar).queryByTestId('task-search-open')).toBeNull();
    expect(bar.querySelector('[data-task-search]').className).not.toContain('hidden');
    expect(bar.className).toContain('flex-wrap');
  });
});
