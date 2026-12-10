import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';

const commitProjectBranch = vi.fn();
const publishProjectBranch = vi.fn();
vi.mock('../../../api', () => ({
  commitProjectBranch: (...a) => commitProjectBranch(...a),
  publishProjectBranch: (...a) => publishProjectBranch(...a),
}));

import CommitChangesModal from '../CommitChangesModal';

const PROJECT = { id: 'p1', repo: { type: 'github', url: 'https://example.com/acme/site.git', branch: 'main' } };
// As the changes list names them: under the repository's folder, `site`.
const FILES = [
  { path: 'site/README.md', repository: 'site', status: 'modified', old_path: null, additions: 2, deletions: 1, binary: false },
  { path: 'site/src/new.py', repository: 'site', status: 'untracked', old_path: null, additions: 5, deletions: 0, binary: false },
  { path: 'site/src/menu.py', repository: 'site', status: 'renamed', old_path: 'site/src/nav.py', additions: 0, deletions: 0, binary: false },
];
const show = (props = {}) => {
  const all = { project: PROJECT, branch: 'main', files: FILES, hasRemote: true, connected: true,
    onDone: vi.fn(), onClose: vi.fn(), ...props };
  render(<I18nProvider><CommitChangesModal {...all} /></I18nProvider>);
  return all;
};
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
  commitProjectBranch.mockReset();
  publishProjectBranch.mockReset();
  commitProjectBranch.mockResolvedValue({ data: { ok: true, branch: 'feature/menu', commit: 'abcdef1234', pushed: false } });
  publishProjectBranch.mockResolvedValue({ data: { ok: true, branch: 'feature/menu', commit: 'abcdef1234', pushed: true,
    pr_url: 'https://example.com/acme/site/pull/7' } });
});

describe('CommitChangesModal', () => {
  it('commits to a branch on this machine by default, pushing nothing', async () => {
    const all = show();
    expect(screen.getByRole('radio', { name: /Only on this machine/ })).toBeChecked();
    type('Commit message', 'Add the menu');
    type('Branch', 'feature/menu');
    fireEvent.click(screen.getByRole('button', { name: 'Commit' }));
    await waitFor(() => expect(commitProjectBranch).toHaveBeenCalledWith('p1', { title: 'Add the menu', branch: 'feature/menu' }));
    expect(publishProjectBranch).not.toHaveBeenCalled();
    expect(await screen.findByTestId('commit-result')).toHaveTextContent('feature/menu (abcdef12)');
    expect(screen.getByTestId('commit-result')).toHaveTextContent('on this machine only');
    expect(all.onDone).toHaveBeenCalled();
  });

  it('pushes without a pull request, or opens one with its own fields', async () => {
    show();
    type('Commit message', 'Add the menu');
    fireEvent.click(screen.getByRole('radio', { name: /Push the branch/ }));
    expect(screen.queryByLabelText('Pull request description')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Commit and push' }));
    await waitFor(() => expect(publishProjectBranch).toHaveBeenCalledWith('p1', {
      title: 'Add the menu', branch: null, body: '', base: null, draft: true, open_pr: false }));

    fireEvent.click(screen.getByRole('radio', { name: /Open a pull request/ }));
    type('Pull request description', 'What changed');
    type('Into the branch', 'develop');
    fireEvent.click(screen.getByRole('button', { name: 'Open the pull request' }));
    await waitFor(() => expect(publishProjectBranch).toHaveBeenLastCalledWith('p1', {
      title: 'Add the menu', branch: null, body: 'What changed', base: 'develop', draft: true, open_pr: true }));
    expect(await screen.findByRole('link', { name: 'https://example.com/acme/site/pull/7' })).toBeInTheDocument();
  });

  it('offers only what the repository can do', () => {
    show({ hasRemote: false, connected: false });
    expect(screen.getAllByRole('radio')).toHaveLength(1);
    expect(screen.getByText(/has no remote/)).toBeInTheDocument();
  });

  it('on a branch of its own keeps committing onto it', () => {
    show({ branch: 'feature/menu' });
    expect(screen.getByLabelText('Branch')).toHaveValue('feature/menu');
  });

  it('with nothing changed only sends the commits not pushed yet', () => {
    show({ branch: 'feature/menu', files: [], unpublished: 2 });
    expect(screen.queryByTestId('commit-files')).toBeNull();
    expect(screen.queryByRole('radio', { name: /Only on this machine/ })).toBeNull();
    expect(screen.getByRole('radio', { name: /Push the branch/ })).toBeChecked();
    expect(screen.getByText(/2 commits of this branch are not pushed yet/)).toBeInTheDocument();
  });

  it('lists the changed files ticked, and commits only the ones left ticked', async () => {
    show();
    const boxes = () => ['README.md', 'src/new.py', 'src/menu.py'].map((name) => screen.getByRole('checkbox', { name }));
    expect(boxes().every((box) => box.checked)).toBe(true);
    expect(screen.getByTestId('commit-files-count')).toHaveTextContent('3 of 3 ticked');
    fireEvent.click(boxes()[0]);
    expect(screen.getByTestId('commit-files-count')).toHaveTextContent('2 of 3 ticked');
    expect(screen.getByRole('checkbox', { name: 'All files' }).indeterminate).toBe(true);
    type('Commit message', 'Add the menu');
    fireEvent.click(screen.getByRole('button', { name: 'Commit' }));
    // Inside the repository, and a renamed file from both of its places.
    await waitFor(() => expect(commitProjectBranch).toHaveBeenCalledWith('p1', {
      title: 'Add the menu', branch: null, paths: ['src/new.py', 'src/nav.py', 'src/menu.py'] }));

    fireEvent.click(screen.getByRole('radio', { name: /Push the branch/ }));
    fireEvent.click(boxes()[2]);
    fireEvent.click(screen.getByRole('button', { name: 'Commit and push' }));
    await waitFor(() => expect(publishProjectBranch).toHaveBeenCalledWith('p1', {
      title: 'Add the menu', branch: null, body: '', base: null, draft: true, open_pr: false, paths: ['src/new.py'] }));
  });

  it('ticks and unticks every file at once; with none, a local commit waits and a push sends what is there', async () => {
    show();
    type('Commit message', 'Add the menu');
    const all = screen.getByRole('checkbox', { name: 'All files' });
    fireEvent.click(all);
    expect(screen.getByTestId('commit-files-count')).toHaveTextContent('0 of 3 ticked');
    expect(screen.getByRole('button', { name: 'Commit' })).toBeDisabled();
    expect(screen.getByText('Tick a file to commit.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: /Push the branch/ }));
    expect(screen.getByText(/No file is ticked/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Commit and push' }));
    await waitFor(() => expect(publishProjectBranch).toHaveBeenCalledWith('p1', expect.objectContaining({ paths: [] })));

    fireEvent.click(all);
    expect(screen.getByTestId('commit-files-count')).toHaveTextContent('3 of 3 ticked');
  });

  it('follows the list after a commit: the files left out stay unticked', async () => {
    const props = { project: PROJECT, branch: 'main', hasRemote: true, connected: true, onDone: vi.fn(), onClose: vi.fn() };
    const { rerender } = render(<I18nProvider><CommitChangesModal {...props} files={FILES} /></I18nProvider>);
    fireEvent.click(screen.getByRole('checkbox', { name: 'README.md' }));
    type('Commit message', 'Add the menu');
    fireEvent.click(screen.getByRole('button', { name: 'Commit' }));
    await screen.findByTestId('commit-result');
    // The page reads the changes again: only the file left out is there.
    rerender(<I18nProvider><CommitChangesModal {...props} files={FILES.slice(0, 1)} /></I18nProvider>);
    expect(screen.getByTestId('commit-files-count')).toHaveTextContent('0 of 1 ticked');
    expect(screen.getByRole('button', { name: 'Commit' })).toBeDisabled();
    rerender(<I18nProvider><CommitChangesModal {...props} files={[]} /></I18nProvider>);
    expect(screen.getByText('No changed files are left.')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Only on this machine/ })).toBeChecked();
  });

  it('shows the server refusal and stays open', async () => {
    commitProjectBranch.mockRejectedValueOnce({ response: { data: { detail: "Refusing to commit onto the repo's default branch ('main')." } } });
    const all = show();
    type('Commit message', 'Straight onto main');
    type('Branch', 'main');
    fireEvent.click(screen.getByRole('button', { name: 'Commit' }));
    expect(await screen.findByText(/Refusing to commit onto/)).toBeInTheDocument();
    expect(all.onDone).not.toHaveBeenCalled();
    expect(all.onClose).not.toHaveBeenCalled();
  });
});
