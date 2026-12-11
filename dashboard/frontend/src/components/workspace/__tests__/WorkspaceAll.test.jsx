import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../../../i18n';

// "All" on the Workspaces page: one place for the tasks, projects, files and
// artifacts of every workspace. Agents, instructions and settings are each
// workspace's own, so it has no tab for them.

const ok = (data) => Promise.resolve({ data });
const listWorkspaceFiles = vi.fn((workspace) => ok({
  files: workspace === 'alpha'
    ? [{ file_id: 'f1', workspace: 'alpha', name: 'plan.md', size: 10, source: 'agent', meta: { path: 'docs/plan.md' } }]
    : workspace === 'beta'
      ? [{ file_id: 'f2', workspace: 'beta', name: 'photo.png', size: 20, source: 'upload', meta: {} }]
      : [],
}));
const board = vi.fn();

vi.mock('../../../api', () => ({
  getProjects: (workspace) => ok(workspace ? [] : [
    { id: 'p1', name: 'Site', workspace: 'beta' },
    { id: 'p2', name: 'Bot', workspace: 'alpha' },
  ]),
  listViews: () => ok({ views: [{ view_id: 'v1', title: 'Sales chart', kind: 'chart', workspace: 'beta' }] }),
}));
vi.mock('../../../api/files', () => ({
  listWorkspaceFiles: (...args) => listWorkspaceFiles(...args),
  formatBytes: (n) => `${n} B`,
}));
vi.mock('../../workspace', () => ({
  useWorkspace: () => ({ selectedWorkspace: 'alpha', liveUpdates: false }),
}));
vi.mock('../../TaskBoard', () => ({
  default: (props) => { board(props); return <div data-testid="task-board" />; },
}));
vi.mock('../../projects/ProjectCard', () => ({
  default: ({ project }) => <div data-testid="project">{project.name}</div>,
}));

import WorkspaceAll from '../WorkspaceAll';

const WORKSPACES = [{ name: 'alpha' }, { name: 'beta' }, { name: 'empty' }];
const show = () => render(
  <I18nProvider><MemoryRouter><WorkspaceAll workspaces={WORKSPACES} embedded /></MemoryRouter></I18nProvider>,
);
const groups = () => screen.getAllByTestId('all-group').map((el) => el.getAttribute('data-workspace'));

beforeEach(() => { listWorkspaceFiles.mockClear(); board.mockClear(); });

describe('WorkspaceAll', () => {
  it('has tabs for what is gathered, and none for what is a workspace\'s own', () => {
    show();
    ['tasks', 'projects', 'files', 'artifacts'].forEach((id) => {
      expect(screen.getByTestId(`all-tab-${id}`)).toBeInTheDocument();
    });
    expect(screen.queryByText('Agents')).toBeNull();
    expect(screen.queryByText('Instructions')).toBeNull();
    expect(screen.queryByText('Settings')).toBeNull();
  });

  it('opens on the tasks of every workspace, with the workspace shown', () => {
    show();
    expect(screen.getByTestId('task-board')).toBeInTheDocument();
    const props = board.mock.calls[0][0];
    expect(props.workspace).toBeUndefined();
    expect(props.showWorkspaceColumn).toBe(true);
    // A task made here goes to the workspace picked in the menu.
    expect(props.selectedWorkspace).toBe('alpha');
  });

  it('lists every project, a group per workspace in the list\'s order', async () => {
    show();
    fireEvent.click(screen.getByTestId('all-tab-projects'));
    await waitFor(() => expect(screen.getAllByTestId('project')).toHaveLength(2));
    expect(groups()).toEqual(['alpha', 'beta']);
    expect(within(screen.getAllByTestId('all-group')[0]).getByText('Bot')).toBeInTheDocument();
  });

  it('reads the files of each workspace and opens a file where it lives', async () => {
    show();
    fireEvent.click(screen.getByTestId('all-tab-files'));
    await waitFor(() => expect(screen.getAllByTestId('all-file')).toHaveLength(2));
    expect(listWorkspaceFiles.mock.calls.map((c) => c[0])).toEqual(['alpha', 'beta', 'empty']);
    // A workspace with no files has no group.
    expect(groups()).toEqual(['alpha', 'beta']);
    const [inFolder, inStore] = screen.getAllByTestId('all-file');
    // The name, not the path (the path is the tile's tooltip), and the icon of its kind.
    expect(within(inFolder).getByTestId('all-file-name')).toHaveTextContent(/^plan\.md$/);
    expect(inFolder).toHaveAttribute('title', 'docs/plan.md');
    expect(inFolder).toHaveAttribute('data-kind', 'document');
    expect(inStore).toHaveAttribute('data-kind', 'image');
    expect(inFolder.getAttribute('href')).toBe('/workspaces/alpha?tab=files&file=f1');
    expect(inStore.getAttribute('href')).toBe('/artifacts?file=f2');
  });

  it('lists what the agents built, each opening on its own page', async () => {
    show();
    fireEvent.click(screen.getByTestId('all-tab-artifacts'));
    const view = await screen.findByTestId('all-view');
    expect(view).toHaveTextContent('Sales chart');
    expect(view.getAttribute('href')).toBe('/views/v1');
    expect(groups()).toEqual(['beta']);
  });
});
