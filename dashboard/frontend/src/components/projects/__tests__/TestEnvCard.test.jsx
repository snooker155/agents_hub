import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import TestEnvCard from '../TestEnvCard';

// The project's test environment on its Repository tab (tasks/test_env.py):
// where a failed build is read and a running batch is seen and stopped.

const api = vi.hoisted(() => ({
  getProjectTestEnv: vi.fn(), buildProjectTestEnv: vi.fn(), removeProjectTestEnv: vi.fn(),
  stopProjectTestEnvJob: vi.fn(),
}));
vi.mock('../../../api/projects', () => api);
vi.mock('../../../i18n', () => ({
  useI18n: () => ({ t: (k, vars) => (vars ? `${k} ${JSON.stringify(vars)}` : k) }),
}));

const ENV = {
  has_setup: true, docker: true, state: 'ready', image: 'agents-hub-testenv:shop-abc', error: '', log: '',
  built_at: '2026-12-12T03:00:00Z', images: [{ image: 'agents-hub-testenv:shop-abc' }], jobs: [], containers: [],
};
const show = async (env) => {
  api.getProjectTestEnv.mockResolvedValue({ data: env });
  render(<MemoryRouter><TestEnvCard project={{ id: 'p1' }} /></MemoryRouter>);
  await screen.findByTestId('project-test-env');
};

describe('TestEnvCard', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows a built environment with its image and offers to rebuild or remove it', async () => {
    api.buildProjectTestEnv.mockResolvedValue({ data: ENV });
    await show(ENV);
    expect(screen.getByTestId('test-env-state')).toHaveTextContent('projectDetails.testEnv.states.ready');
    expect(screen.getByText('agents-hub-testenv:shop-abc')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('test-env-build'));
    await waitFor(() => expect(api.buildProjectTestEnv).toHaveBeenCalledWith('p1', true));
    expect(screen.getByTestId('test-env-remove')).toBeInTheDocument();
  });

  it('says why there is none, and offers nothing to build, without install commands or docker', async () => {
    await show({ ...ENV, has_setup: false, state: 'none', image: '', images: [] });
    expect(screen.getByText('projectDetails.testEnv.noSetup')).toBeInTheDocument();
    expect(screen.queryByTestId('test-env-build')).toBeNull();
    expect(screen.queryByTestId('test-env-remove')).toBeNull();
  });

  it('shows a failed build with its error and the end of its log', async () => {
    await show({ ...ENV, state: 'failed', image: '', images: [], error: 'An install command did not exit 0 (exit 1): npm ci', log: '#9 npm ERR! code E404' });
    expect(screen.getByTestId('test-env-error')).toHaveTextContent('did not exit 0 (exit 1): npm ci');
    expect(screen.queryByTestId('test-env-log')).toBeNull();
    fireEvent.click(screen.getByTestId('test-env-log-toggle'));
    expect(screen.getByTestId('test-env-log')).toHaveTextContent('npm ERR! code E404');
    // A build that failed is started without --no-cache: the layers before the failure are kept.
    api.buildProjectTestEnv.mockResolvedValue({ data: ENV });
    fireEvent.click(screen.getByTestId('test-env-build'));
    await waitFor(() => expect(api.buildProjectTestEnv).toHaveBeenCalledWith('p1', false));
  });

  it('lists the batches with their task, and stops one that runs', async () => {
    api.stopProjectTestEnvJob.mockResolvedValue({ data: { stopped: true } });
    await show({ ...ENV, jobs: [
      { id: 'j2', task_id: 't2', task_key: 'SHOP-2', agent_id: 'code_reviewer', state: 'running', commands: 3, done: 1, container: 'agents-hub-testenv-j2-aa', error: '' },
      { id: 'j1', task_id: 't1', task_key: 'SHOP-1', agent_id: 'swe_agent', state: 'failed', commands: 2, done: 0, container: '', error: 'The task was closed before the batch was through.' },
    ], containers: [{ name: 'agents-hub-testenv-j2-aa' }, { name: 'agents-hub-testenv-lost' }] });
    const rows = within(screen.getByTestId('test-env-jobs')).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('SHOP-2');
    expect(rows[0].querySelector('a').getAttribute('href')).toBe('/tasks/t2');
    expect(rows[1]).toHaveTextContent('The task was closed before the batch was through.');
    // Only the running one can be stopped.
    expect(screen.getAllByTestId('test-env-stop')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('test-env-stop'));
    await waitFor(() => expect(api.stopProjectTestEnvJob).toHaveBeenCalledWith('p1', 'j2'));
    // A container no batch accounts for is named.
    expect(screen.getByTestId('test-env-stray')).toHaveTextContent('agents-hub-testenv-lost');
    expect(screen.getByTestId('test-env-stray')).not.toHaveTextContent('agents-hub-testenv-j2-aa');
  });
});
