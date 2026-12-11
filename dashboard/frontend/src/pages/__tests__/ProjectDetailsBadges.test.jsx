import { render, screen, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import ProjectDetails from '../ProjectDetails';
import { I18nProvider } from '../../i18n';
import { WorkspaceContext } from '../../components/workspace';

// What a project is and where it stands (type, status, repository, tags) is
// said on its Overview tab; the page's heading is its name alone, and no
// other tab repeats them. The button that changes them is on that tab too.

const ok = (data) => Promise.resolve({ data });

vi.mock('../../api', () => ({
  getProject: () => ok({
    id: 'p1', name: 'Site', workspace: 'jobs', status: 'active', type: 'code',
    tags: ['landing'], repo: { type: 'github', url: 'https://example.test/site.git', branch: 'main' },
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z',
  }),
  updateProject: () => ok({}),
  deleteProject: () => ok({}),
  getProjectTasks: () => ok([]),
  cloneProjectRepo: () => ok({}),
  getProjectGitStatus: () => ok({}),
  pullProjectRepo: () => ok({}),
  getProjectFiles: () => ok({ files: [], ids: {} }),
  getProjectFileContent: () => ok({}),
  getProjectFileBlob: () => ok(new Blob(['x'])),
  getProjectFileId: () => ok({ file_id: null }),
  syncProjectIssues: () => ok({}),
  publishProjectBranch: () => ok({}),
}));
vi.mock('../../components/ImportRepoModal', () => ({ default: () => null }));
vi.mock('../../components/projects/DeployPanel', () => ({ default: () => null }));
vi.mock('../../components/projects/TrackerCard', () => ({ default: () => null }));
vi.mock('../../components/flow/ProjectGraph', () => ({ default: () => null }));
vi.mock('../../components/flow/PlannerChat', () => ({ default: () => null }));
vi.mock('../../components/TaskBoard', () => ({ default: () => null }));
vi.mock('../../components/stream', () => ({ useLiveRefetch: () => {} }));

function show() {
  localStorage.setItem('agents_hub_language', 'en');
  return render(
    <WorkspaceContext.Provider value={{ selectedWorkspace: 'jobs', liveUpdates: false }}>
      <I18nProvider>
        <MemoryRouter initialEntries={['/projects/p1']}>
          <Routes><Route path="/projects/:id" element={<ProjectDetails />} /></Routes>
        </MemoryRouter>
      </I18nProvider>
    </WorkspaceContext.Provider>,
  );
}

describe('a project\'s type, status, repository and tags', () => {
  beforeEach(() => { localStorage.clear(); });

  it('stand on the Overview tab, not in the page\'s heading', async () => {
    show();
    const badges = await screen.findByTestId('project-badges');
    expect(badges).toHaveTextContent('code');
    expect(badges).toHaveTextContent('active');
    expect(badges).toHaveTextContent('github');
    expect(badges).toHaveTextContent('landing');
    const heading = screen.getByRole('banner');
    expect(heading).toHaveTextContent('Site');
    expect(within(heading).queryByText('active')).toBeNull();
    expect(within(heading).queryByText('landing')).toBeNull();
  });

  it('are not shown on another tab', async () => {
    show();
    await screen.findByTestId('project-badges');
    fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
    expect(screen.queryByTestId('project-badges')).toBeNull();
    expect(screen.queryByText('landing')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    expect(screen.getByTestId('project-badges')).toBeInTheDocument();
  });

  it('can be changed from the Overview tab alone: no other tab has the button', async () => {
    show();
    await screen.findByTestId('project-badges');
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByTestId('project-edit')).toBeInTheDocument();
  });
});
