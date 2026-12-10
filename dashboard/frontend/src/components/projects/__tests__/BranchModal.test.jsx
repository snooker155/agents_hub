import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';

// The Repository tab's branch window: a switch to another branch, and a
// merge of one into the branch checked out.

const getProjectBranches = vi.fn();
const checkoutProjectBranch = vi.fn();
const mergeProjectBranch = vi.fn();
vi.mock('../../../api', () => ({
  getProjectBranches: (...a) => getProjectBranches(...a),
  checkoutProjectBranch: (...a) => checkoutProjectBranch(...a),
  mergeProjectBranch: (...a) => mergeProjectBranch(...a),
}));

import BranchModal from '../BranchModal';

const BRANCHES = {
  current: 'feature/menu',
  default: 'main',
  branches: [
    { name: 'feature/menu', remote: false, sha: 'aaa1111', date: '2026-12-10T03:00:00+01:00', subject: 'Add the menu', upstream: '' },
    { name: 'main', remote: false, sha: 'bbb2222', date: '2026-12-09T03:00:00+01:00', subject: 'Initial', upstream: 'origin/main' },
    { name: 'origin/main', remote: true, sha: 'ccc3333', date: '2026-12-10T04:00:00+01:00', subject: 'News on main', upstream: '' },
    { name: 'origin/feature/other', remote: true, sha: 'ddd4444', date: '2026-12-08T03:00:00+01:00', subject: 'Another feature', upstream: '' },
  ],
};
const show = (props = {}) => {
  const all = { projectId: 'p1', mode: 'switch', current: 'feature/menu', onDone: vi.fn(), onClose: vi.fn(), ...props };
  render(<I18nProvider><BranchModal {...all} /></I18nProvider>);
  return all;
};
// Open the list once the branches are in, and return its rows' names.
const openList = async () => {
  await waitFor(() => expect(screen.getByTestId('branch-select')).not.toBeDisabled());
  fireEvent.click(screen.getByTestId('branch-select'));
  return screen.getAllByRole('option').map((o) => o.textContent);
};
// A row is named by its branch first: `main` is not `origin/main`.
const pick = (name) => fireEvent.click(screen.getByRole('option', { name: new RegExp(`^${name.replaceAll('/', '\\/')}`) }));

beforeEach(() => {
  getProjectBranches.mockReset();
  checkoutProjectBranch.mockReset();
  mergeProjectBranch.mockReset();
  getProjectBranches.mockResolvedValue({ data: BRANCHES });
});

describe('BranchModal', () => {
  it('switches to a branch: the one checked out and a remote branch that has a local one are not offered', async () => {
    checkoutProjectBranch.mockResolvedValue({ data: { branch: 'feature/other' } });
    const all = show();
    const rows = await openList();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('main');
    expect(rows[0]).not.toContain('origin/main');
    expect(rows[1]).toContain('origin/feature/other');
    expect(rows[1]).toContain('remote · Another feature');
    pick('origin/feature/other');
    fireEvent.click(screen.getByRole('button', { name: 'Switch' }));
    await waitFor(() => expect(checkoutProjectBranch).toHaveBeenCalledWith('p1', { branch: 'origin/feature/other' }));
    // The remote branch lands on the local branch of its name.
    await waitFor(() => expect(all.onDone).toHaveBeenCalledWith('Switched to feature/other.'));
    expect(all.onClose).toHaveBeenCalled();
  });

  it('merges a branch into the one checked out, a remote one too, and says how it went', async () => {
    mergeProjectBranch.mockResolvedValue({ data: { into: 'feature/menu', merged: 'origin/main', updated: true, fast_forward: false } });
    const all = show({ mode: 'merge' });
    const rows = await openList();
    // Every other branch can be merged, the remote main beside the local one.
    expect(rows).toHaveLength(3);
    pick('origin/main');
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    await waitFor(() => expect(mergeProjectBranch).toHaveBeenCalledWith('p1', { branch: 'origin/main' }));
    await waitFor(() => expect(all.onDone).toHaveBeenCalledWith('origin/main was merged into feature/menu.'));
  });

  it('says when a merge was a fast forward or had nothing to take', async () => {
    mergeProjectBranch.mockResolvedValueOnce({ data: { into: 'feature/menu', merged: 'main', updated: true, fast_forward: true } });
    const first = show({ mode: 'merge' });
    await openList();
    pick('main');
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    await waitFor(() => expect(first.onDone).toHaveBeenCalledWith('feature/menu was moved up to main (fast forward).'));

    mergeProjectBranch.mockResolvedValueOnce({ data: { into: 'feature/menu', merged: 'main', updated: false, fast_forward: false } });
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    await waitFor(() => expect(first.onDone).toHaveBeenLastCalledWith('feature/menu already has everything from main.'));
  });

  it('shows a conflict the server undid and stays open', async () => {
    mergeProjectBranch.mockRejectedValue({ response: { data: {
      detail: 'main does not merge into feature/menu by itself: both branches changed README.md. The merge was undone and nothing changed.' } } });
    const all = show({ mode: 'merge' });
    await openList();
    pick('main');
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    expect(await screen.findByText(/both branches changed README.md/)).toBeInTheDocument();
    expect(all.onDone).not.toHaveBeenCalled();
    expect(all.onClose).not.toHaveBeenCalled();
  });

  it('warns about changes that are not committed, and about a merge into the default branch', async () => {
    getProjectBranches.mockResolvedValue({ data: { ...BRANCHES, current: 'main' } });
    show({ mode: 'merge', current: 'main', changedCount: 2, hasRemote: true });
    expect(screen.getByTestId('branch-changes-note')).toHaveTextContent('2 changed files are not committed');
    expect(await screen.findByTestId('branch-default-note')).toHaveTextContent('main is the repository\'s default branch');
  });

  it('says so when the branches cannot be read, and has nothing to submit', async () => {
    getProjectBranches.mockRejectedValue({ response: { data: { detail: 'Repo directory not found. Clone first.' } } });
    show();
    expect(await screen.findByText('Repo directory not found. Clone first.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Switch' })).toBeDisabled();
  });
});
