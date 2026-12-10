import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';

// The Repository tab: the card of changed files, and a changed file's window.

const getProjectFileDiff = vi.fn();
const getProjectFileContent = vi.fn();
vi.mock('../../../api', () => ({
  getProjectFileDiff: (...a) => getProjectFileDiff(...a),
  getProjectFileContent: (...a) => getProjectFileContent(...a),
}));

import ChangedFileModal from '../ChangedFileModal';
import RepoChanges from '../RepoChanges';

const FILES = [
  { path: 'site/README.md', repository: 'site', status: 'modified', old_path: null, additions: 2, deletions: 1, binary: false },
  { path: 'site/src/new.py', repository: 'site', status: 'untracked', old_path: null, additions: 5, deletions: 0, binary: false },
  { path: 'vendor/x.py', repository: 'vendor', status: 'modified', old_path: null, additions: 1, deletions: 0, binary: false },
];
const CHANGES = {
  repositories: [
    { path: 'site', branch: 'main', error: null, primary: true, unpublished: 0 },
    { path: 'vendor', branch: 'main', error: null, primary: false },
  ],
  files: FILES,
  truncated: false,
};
const DIFF = '--- a/README.md\n+++ b/README.md\n@@ -1,3 +1,3 @@\n # Site\n \n-Hello.\n+Hello, world.\n';
const wrap = (node) => render(<I18nProvider>{node}</I18nProvider>);

describe('RepoChanges', () => {
  it('lists the files of the project\'s own repository in the card, each a row to open', () => {
    const onOpenFile = vi.fn();
    wrap(<RepoChanges branch="main" changes={CHANGES} onCommit={vi.fn()} onOpenFile={onOpenFile} />);
    const rows = screen.getAllByTestId('repo-changed-file');
    // The other repository's file is not this one's to commit.
    expect(rows.map((r) => r.textContent)).toEqual(['MREADME.md+2 −1', 'Unew.pysrc+5']);
    fireEvent.click(rows[1]);
    expect(onOpenFile).toHaveBeenCalledWith(FILES[1]);
  });

  it('has the buttons that switch the branch and merge one into it', () => {
    const onBranch = vi.fn();
    wrap(<RepoChanges branch="main" changes={CHANGES} onCommit={vi.fn()} onOpenFile={vi.fn()} onBranch={onBranch} />);
    fireEvent.click(screen.getByTestId('repo-branch-switch'));
    expect(onBranch).toHaveBeenLastCalledWith('switch', 2);
    fireEvent.click(screen.getByTestId('repo-branch-merge'));
    expect(onBranch).toHaveBeenLastCalledWith('merge', 2);
  });

  it('commits from the card, and offers a push when only commits are left', () => {
    const onCommit = vi.fn();
    const { unmount } = wrap(<RepoChanges branch="main" changes={CHANGES} onCommit={onCommit} onOpenFile={vi.fn()} />);
    fireEvent.click(screen.getByTestId('repo-commit'));
    expect(onCommit).toHaveBeenCalledWith(CHANGES.repositories[0], FILES.slice(0, 2));
    unmount();
    const ahead = { repositories: [{ path: 'site', branch: 'feature/menu', error: null, primary: true, unpublished: 2 }], files: [], truncated: false };
    const again = wrap(<RepoChanges branch="feature/menu" changes={ahead} canPush onCommit={onCommit} onOpenFile={vi.fn()} />);
    expect(screen.getByTestId('repo-commit')).toHaveTextContent('Push 2 commits');
    again.unmount();
    // Nothing changed and nothing to push: no button, and the card says so.
    wrap(<RepoChanges branch="main" changes={{ ...ahead, repositories: [{ ...ahead.repositories[0], branch: 'main' }] }}
      canPush onCommit={onCommit} onOpenFile={vi.fn()} />);
    expect(screen.queryByTestId('repo-commit')).toBeNull();
    expect(screen.getByText('Clean working tree')).toBeInTheDocument();
  });

  it('falls back to git\'s own status lines when the list does not hold the repository', () => {
    wrap(<RepoChanges branch="main" statusText={' M a.py\n?? b.py'} changes={{ repositories: [], files: [] }} onCommit={vi.fn()} />);
    expect(screen.getByTestId('repo-changes')).toHaveTextContent('M a.py');
    expect(screen.queryByTestId('repo-commit')).toBeNull();
  });
});

describe('ChangedFileModal', () => {
  beforeEach(() => {
    getProjectFileDiff.mockReset();
    getProjectFileContent.mockReset();
    getProjectFileDiff.mockResolvedValue({ data: { path: 'site/README.md', diff: DIFF, binary: false, truncated: false } });
    getProjectFileContent.mockResolvedValue({ data: { content: '# Site\n\nHello, world.\n', kind: 'text', truncated: false } });
  });

  it('shows the diff first and the file itself on request', async () => {
    wrap(<ChangedFileModal projectId="p1" file={FILES[0]} onClose={vi.fn()} />);
    expect(screen.getByRole('dialog')).toHaveTextContent('site/README.md');
    await waitFor(() => expect(screen.getByTestId('changed-file-body')).toHaveTextContent('Hello, world.'));
    expect(getProjectFileDiff).toHaveBeenCalledWith('p1', 'site/README.md');
    expect(getProjectFileContent).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'File' }));
    expect(await screen.findByTestId('changed-file-content')).toHaveTextContent('# Site');
    expect(getProjectFileContent).toHaveBeenCalledWith('p1', 'site/README.md');
    // Back and forth reads nothing again.
    fireEvent.click(screen.getByRole('button', { name: 'Diff' }));
    fireEvent.click(screen.getByRole('button', { name: 'File' }));
    expect(getProjectFileContent).toHaveBeenCalledTimes(1);
  });

  it('a deleted file has only its diff, and Escape closes the window', async () => {
    const onClose = vi.fn();
    wrap(<ChangedFileModal projectId="p1" file={{ ...FILES[0], status: 'deleted' }} onClose={onClose} />);
    await waitFor(() => expect(getProjectFileDiff).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'File' })).toBeDisabled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });
});
