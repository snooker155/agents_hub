import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';

// The Changes view of a project's Files tab: the files that differ from the
// repository's last commit, and the picked one's diff.

const getProjectFileDiff = vi.fn();
vi.mock('../../../api', () => ({ getProjectFileDiff: (...a) => getProjectFileDiff(...a) }));

import ProjectChanges from '../ProjectChanges';

const CHANGES = {
  repositories: [{ path: 'site', branch: 'main', error: null }],
  files: [
    { path: 'site/README.md', repository: 'site', status: 'modified', old_path: null, additions: 2, deletions: 1, binary: false },
    { path: 'site/src/new.py', repository: 'site', status: 'untracked', old_path: null, additions: 5, deletions: 0, binary: false },
    { path: 'site/old.txt', repository: 'site', status: 'deleted', old_path: null, additions: 0, deletions: 3, binary: false },
    { path: 'site/logo.png', repository: 'site', status: 'modified', old_path: null, additions: null, deletions: null, binary: true },
  ],
  truncated: false,
};
const DIFF = '--- a/README.md\n+++ b/README.md\n@@ -1,3 +1,3 @@\n # Site\n \n-Hello.\n+Hello, world.\n';

const show = (props = {}) => {
  const all = { projectId: 'p1', changes: CHANGES, loading: false, onRefresh: vi.fn(), onOpenFile: vi.fn(), phone: false, ...props };
  render(<I18nProvider><ProjectChanges {...all} /></I18nProvider>);
  return all;
};

describe('ProjectChanges', () => {
  beforeEach(() => {
    getProjectFileDiff.mockReset();
    getProjectFileDiff.mockImplementation((_id, path) => Promise.resolve({
      data: { path, status: 'modified', old_path: null, diff: DIFF, binary: path.endsWith('.png'), truncated: false },
    }));
  });

  it('lists the changed files with their mark, folder and lines, under the branch', async () => {
    show();
    expect(screen.getByText('main')).toBeInTheDocument();
    const rows = screen.getAllByTestId('project-change').map((r) => r.textContent);
    // Named inside the repository: its folder is the group, not part of every row.
    expect(rows).toEqual(['MREADME.md+2 −1', 'Unew.pysrc+5', 'Dold.txt−3', 'Mlogo.pngbinary']);
    await waitFor(() => expect(getProjectFileDiff).toHaveBeenCalled());
  });

  it('shows the first file\'s diff on a wide screen and another\'s once picked', async () => {
    const page = show();
    // The first file is open without a click.
    await waitFor(() => expect(getProjectFileDiff).toHaveBeenCalledWith('p1', 'site/README.md'));
    const pane = await screen.findByTestId('project-change-diff');
    await waitFor(() => expect(pane).toHaveTextContent('Hello, world.'));
    expect(within(pane).getByText('+')).toBeInTheDocument();

    fireEvent.click(screen.getAllByTestId('project-change')[1]);
    await waitFor(() => expect(getProjectFileDiff).toHaveBeenLastCalledWith('p1', 'site/src/new.py'));
    fireEvent.click(screen.getByTestId('project-change-open'));
    expect(page.onOpenFile).toHaveBeenCalledWith('site/src/new.py');
  });

  it('says a picture cannot be shown, and offers no file to open for a deleted one', async () => {
    show();
    fireEvent.click(screen.getAllByTestId('project-change')[3]);
    expect(await screen.findByText(/Not a text file/)).toBeInTheDocument();
    fireEvent.click(screen.getAllByTestId('project-change')[2]);
    await waitFor(() => expect(screen.queryByTestId('project-change-open')).toBeNull());
  });

  it('reads the list again from its refresh button', () => {
    const page = show();
    fireEvent.click(screen.getByTestId('project-changes-refresh'));
    expect(page.onRefresh).toHaveBeenCalledTimes(1);
  });

  it('says so when nothing differs, and names what git could not read', () => {
    show({ changes: { repositories: [
      { path: 'site', branch: 'main', error: null },
      { path: 'broken', branch: '', error: 'not a git repository' },
    ], files: [], truncated: false } });
    expect(screen.getByText('No changes since the last commit.')).toBeInTheDocument();
    expect(screen.getByText('not a git repository')).toBeInTheDocument();
    // Two repositories: each is named.
    expect(screen.getByText(/site ·/)).toBeInTheDocument();
    expect(getProjectFileDiff).not.toHaveBeenCalled();
  });

  it('on a phone shows the list alone, then the picked file with a way back', async () => {
    show({ phone: true });
    expect(screen.queryByTestId('project-change-diff')).toBeNull();
    expect(getProjectFileDiff).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByTestId('project-change')[0]);
    expect(await screen.findByTestId('project-change-diff')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Back'));
    expect(screen.queryByTestId('project-change-diff')).toBeNull();
  });
});
