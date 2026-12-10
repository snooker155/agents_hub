import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import RecentCommits from '../RecentCommits';

describe('RecentCommits', () => {
  it('shows a commit an entry, its hash apart from its subject', () => {
    render(<RecentCommits log={'d91c338f Magenta preset: a new brand colour\n77b2baaf Neutral paths in fixtures\n'} />);
    const entries = within(screen.getByTestId('recent-commits')).getAllByRole('listitem');
    expect(entries).toHaveLength(2);
    expect(entries[0]).toHaveTextContent('d91c338f');
    expect(within(entries[0]).getByText('Magenta preset: a new brand colour')).toBeInTheDocument();
    expect(within(entries[1]).getByText('Neutral paths in fixtures')).toBeInTheDocument();
  });

  it('says so when there are none', () => {
    render(<RecentCommits log="" emptyText="No commits" />);
    expect(screen.getByText('No commits')).toBeInTheDocument();
    expect(screen.queryByTestId('recent-commits')).toBeNull();
  });
});
