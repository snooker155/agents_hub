import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { TaskBranch } from '../TaskMetaRow';
import { ActivityText } from '../ActivityEntry';

// A task's branch in its project's repository (tasks/branch.py) on the task
// page: the branch beside the task's key, and in the History list the
// commits an agent made and how a review ended.

vi.mock('../../../i18n', () => ({
  useI18n: () => ({ t: (k, p) => (p ? `${k} ${JSON.stringify(p)}` : k) }),
}));

describe('TaskBranch', () => {
  it('shows nothing for a task without a branch', () => {
    const { container } = render(<TaskBranch git={{ started: true, commits: [] }} />);
    expect(container.firstChild).toBeNull();
  });

  it('names the branch, counts its commits and says they are not reviewed', () => {
    render(<TaskBranch git={{ branch: 'agent/demo-1-add-flag', base: 'main', folder: '.tasks/shop/DEMO-1',
      commits: [{ sha: 'a', reviewed: true }, { sha: 'b', reviewed: false }] }} />);
    const chip = screen.getByTestId('task-branch');
    expect(chip.textContent).toContain('agent/demo-1-add-flag');
    expect(chip.textContent).toContain('taskDetails.branch.commits {"count":2}');
    expect(chip.textContent).toContain('taskDetails.branch.notReviewed');
    expect(chip.getAttribute('title')).toContain('main');
    expect(chip.getAttribute('title')).toContain('.tasks/shop/DEMO-1');
  });

  it('says reviewed once a review has passed every commit', () => {
    render(<TaskBranch git={{ branch: 'agent/x', commits: [{ sha: 'a', reviewed: true }] }} />);
    expect(screen.getByTestId('task-branch').textContent).toContain('taskDetails.branch.reviewed');
  });
});

describe('ActivityText: the branch and the review cycle', () => {
  it('writes a commit with its branch, its files and a short sha', () => {
    render(<ActivityText entry={{ type: 'git_commit', branch: 'agent/x', files: 3, sha: '0123456789abcdef' }} />);
    expect(screen.getByText(/activityEntry\.committed .*"count":3.*"branch":"agent\/x".*"sha":"01234567"/)).toBeTruthy();
  });

  it('says so when the project\'s repository did not get the commit, with git\'s reason', () => {
    const { unmount } = render(<ActivityText entry={{ type: 'git_commit', branch: 'agent/x', files: 1, sha: '0123456789abcdef',
      in_project: false, why: 'the branch is checked out there' }} />);
    expect(screen.getByTestId('commit-not-in-project').textContent)
      .toMatch(/activityEntry\.notInProject .*"why":"the branch is checked out there"/);
    unmount();
    render(<ActivityText entry={{ type: 'git_commit', branch: 'agent/x', files: 1, sha: '0123456789abcdef' }} />);
    expect(screen.queryByTestId('commit-not-in-project')).toBeNull();
  });

  it('says where the task\'s own copy of the repository is', () => {
    render(<ActivityText entry={{ type: 'git_folder', folder: '.tasks/shop/DEMO-1', base: 'main', message: 'raw' }} />);
    expect(screen.getByText(/activityEntry\.ownCopy .*"folder":"\.tasks\/shop\/DEMO-1".*"base":"main"/)).toBeTruthy();
  });

  it('writes a commit the agent made itself as such', () => {
    render(<ActivityText entry={{ type: 'git_commit', branch: 'agent/x', files: 0, sha: 'abcdef0123' }} />);
    expect(screen.getByText(/activityEntry\.committedOwn/)).toBeTruthy();
  });

  it('has a sentence for checks that did not pass in a review and for the review limit', () => {
    render(<><ActivityText entry={{ type: 'review_cycle_limit', message: 'raw limit' }} />
      <ActivityText entry={{ type: 'review_checks_failed', message: 'raw text' }} /></>);
    expect(screen.getByText(/activityEntry\.reviewCycleLimit/)).toBeTruthy();
    expect(screen.getByText(/activityEntry\.reviewChecksFailed/)).toBeTruthy();
    expect(screen.queryByText('raw text')).toBeNull();
  });
});
