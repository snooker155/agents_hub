import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import ChecksCard from '../ChecksCard';

// The project's own install and check commands and the switch for a branch
// per task (projects/models.py ChecksConfig, Project.task_branches): written
// a command a line, saved with the project.

const api = vi.hoisted(() => ({ updateProject: vi.fn() }));
vi.mock('../../../api/projects', () => api);
vi.mock('../../../i18n', () => ({ useI18n: () => ({ t: (k) => k }) }));

const project = { id: 'p1', checks: { setup: ['npm ci'], commands: ['npm run build', 'npm test'] }, task_branches: true };

describe('ChecksCard', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows the saved commands a line each, with nothing to save', () => {
    render(<ChecksCard project={project} />);
    expect(screen.getByTestId('project-checks-setup').value).toBe('npm ci');
    expect(screen.getByTestId('project-checks-commands').value).toBe('npm run build\nnpm test');
    expect(screen.getByTestId('project-task-branches').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('project-checks-save').disabled).toBe(true);
  });

  it('saves the lines as commands, blank ones dropped, and the switch', async () => {
    const saved = { ...project, checks: { setup: [], commands: ['pytest -q'] }, task_branches: false };
    api.updateProject.mockResolvedValue({ data: saved });
    const onSaved = vi.fn();
    render(<ChecksCard project={project} onSaved={onSaved} />);

    fireEvent.change(screen.getByTestId('project-checks-setup'), { target: { value: '  \n' } });
    fireEvent.change(screen.getByTestId('project-checks-commands'), { target: { value: ' pytest -q \n\n' } });
    fireEvent.click(screen.getByTestId('project-task-branches'));
    fireEvent.click(screen.getByTestId('project-checks-save'));

    await waitFor(() => expect(api.updateProject).toHaveBeenCalledWith('p1', {
      checks: { setup: [], commands: ['pytest -q'] }, task_branches: false,
    }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved));
    expect(screen.getByTestId('project-checks-commands').value).toBe('pytest -q');
    expect(screen.getByText('projectDetails.checks.saved')).toBeTruthy();
  });

  it('a project from before the switch has a branch per task', () => {
    render(<ChecksCard project={{ id: 'p2' }} />);
    expect(screen.getByTestId('project-task-branches').getAttribute('aria-checked')).toBe('true');
  });

  it('says why a save was refused', async () => {
    api.updateProject.mockRejectedValue({ response: { data: { detail: 'checks: bad' } } });
    render(<ChecksCard project={project} />);
    fireEvent.change(screen.getByTestId('project-checks-commands'), { target: { value: 'x' } });
    fireEvent.click(screen.getByTestId('project-checks-save'));
    await waitFor(() => expect(screen.getByText('checks: bad')).toBeTruthy());
  });
});
