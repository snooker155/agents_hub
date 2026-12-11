import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../../i18n';

// A list that is still being read is not an empty one: the page shows the
// loader until the first answer, and "No teams yet" only when the answer
// holds none.

const answer = vi.hoisted(() => ({ teams: null }));
vi.mock('../../api', () => ({
  getTeams: () => new Promise((resolve) => { answer.teams = resolve; }),
  getTeamRuns: () => Promise.resolve({ data: { runs: [] } }),
  getAgents: () => Promise.resolve({ data: [] }),
  createTeam: vi.fn(),
  deleteTeam: vi.fn(),
}));
vi.mock('../../components/workspace', () => ({
  useWorkspace: () => ({ selectedWorkspace: 'ws' }),
}));

import Teams from '../Teams';

const show = () => render(<MemoryRouter><I18nProvider><Teams /></I18nProvider></MemoryRouter>);

describe('the Teams page while its list is on the way', () => {
  it('shows the loader, and the empty state only once the answer holds no teams', async () => {
    show();
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.queryByText(/No teams yet/)).toBeNull();

    await act(async () => { answer.teams({ data: { teams: [] } }); });
    expect(await screen.findByText(/No teams yet/)).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows the teams once they are in', async () => {
    show();
    await act(async () => {
      answer.teams({ data: { teams: [{ team_id: 't1', name: 'Launch crew', mode: 'lead', members: [] }] } });
    });
    expect(await screen.findByText('Launch crew')).toBeInTheDocument();
    expect(screen.queryByText(/No teams yet/)).toBeNull();
  });
});
