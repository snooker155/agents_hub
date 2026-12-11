import { render, screen, within, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import WorkspaceManager from '../WorkspaceManager';
import { I18nProvider } from '../../i18n';

// The delete button follows the backend's can_delete (readers and editors get
// none), and deleting a personal workspace says a new one comes at sign-in.

const ok = (data) => Promise.resolve({ data });
const deleteWorkspace = vi.fn(() => ok({ deleted: true }));

vi.mock('../../api', () => ({
  getWorkspaces: () => ok([
    { name: 'personal-u1', personal: true, own_personal: true, can_delete: true, tasks_count: 0 },
    { name: 'default', can_delete: false, tasks_count: 0 },
    { name: 'shared', can_delete: false, tasks_count: 0 },
    { name: 'mine', can_delete: true, tasks_count: 0 },
  ]),
  createWorkspace: () => ok({}),
  deleteWorkspace: (...args) => deleteWorkspace(...args),
}));

// The workspace's own page stands beside the list; it has tests of its own.
vi.mock('../WorkspaceDetails', () => ({
  default: ({ name }) => <div data-testid="details">{name}</div>,
}));
vi.mock('../../components/workspace/WorkspaceAll', () => ({
  default: ({ workspaces }) => <div data-testid="all-page">{workspaces.map((w) => w.name).join(',')}</div>,
}));
vi.mock('../../components/stream', () => ({ useLiveRefetch: () => {} }));

const renderPage = () => render(
  <I18nProvider>
    <MemoryRouter><WorkspaceManager /></MemoryRouter>
  </I18nProvider>,
);

const row = (name) => screen.getByTestId('workspace-list').querySelector(`[data-workspace="${name}"]`);

describe('WorkspaceManager delete', () => {
  beforeEach(() => { deleteWorkspace.mockClear(); });

  it('offers delete only where the backend allows it', async () => {
    renderPage();
    await waitFor(() => expect(row('shared')).not.toBeNull());
    expect(within(row('shared')).queryByTitle('Delete workspace')).toBeNull();
    expect(within(row('mine')).getByTitle('Delete workspace')).toBeInTheDocument();
    expect(within(row('personal-u1')).getByTitle('Delete workspace')).toBeInTheDocument();
  });

  it('warns that a new personal workspace comes at the next sign-in', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderPage();
    await waitFor(() => expect(row('personal-u1')).not.toBeNull());
    fireEvent.click(within(row('personal-u1')).getByTitle('Delete workspace'));
    expect(confirm.mock.calls[0][0]).toMatch(/new personal workspace will be created after your next sign-in/);
    await waitFor(() => expect(deleteWorkspace).toHaveBeenCalledWith('personal-u1'));
    confirm.mockRestore();
  });
});

// The list on the left, what is open beside it. "All" is the first row and
// not a workspace: one place for the tasks, projects, files and artifacts of
// every workspace, while `default` is a workspace like the others.
describe('WorkspaceManager list', () => {
  const names = () => [...screen.getByTestId('workspace-list').querySelectorAll('[data-workspace]')]
    .map((el) => el.getAttribute('data-workspace'));

  it('lists "All" first, then the person\'s own workspace, then the rest', async () => {
    renderPage();
    await waitFor(() => expect(names()).toHaveLength(4));
    expect(names()).toEqual(['personal-u1', 'default', 'shared', 'mine']);
    const list = screen.getByTestId('workspace-list');
    const all = screen.getByTestId('workspace-all-row');
    expect(within(all).getByText('All')).toBeInTheDocument();
    expect(all.compareDocumentPosition(list.querySelector('[data-workspace]')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // `default` reads as itself, not as "All".
    expect(within(row('default')).getByText('default')).toBeInTheDocument();
  });

  it('shows "All" beside the list when the address names no workspace', async () => {
    renderPage();
    expect(await screen.findByTestId('all-page')).toBeInTheDocument();
    expect(screen.getByTestId('workspace-all-row')).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByTestId('details')).toBeNull();
    // It is handed the workspaces it gathers from.
    await waitFor(() => expect(screen.getByTestId('all-page')).toHaveTextContent('personal-u1,default,shared,mine'));
  });

  it('opens the workspace the address names', async () => {
    render(
      <I18nProvider>
        <MemoryRouter initialEntries={['/workspaces/mine']}>
          <Routes><Route path="/workspaces/:name" element={<WorkspaceManager />} /></Routes>
        </MemoryRouter>
      </I18nProvider>,
    );
    expect(await screen.findByTestId('details')).toHaveTextContent('mine');
    await waitFor(() => expect(row('mine')).toHaveAttribute('aria-current', 'page'));
    expect(screen.getByTestId('workspace-all-row')).not.toHaveAttribute('aria-current');
    expect(screen.queryByTestId('all-page')).toBeNull();
  });
});
