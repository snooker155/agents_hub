import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import ReleasesPanel from '../ReleasesPanel';

// The Deploy tab of the system workspace's project (docs/releases.md):
// versions of the hub itself. What matters here is what a person is allowed
// to press and what they are told before a switch: a version becomes primary
// only after a confirmation, a rollback over a schema change names what is
// lost and sends the confirmation with the request, and a hub that cannot be
// switched says why instead of offering the button.

const api = vi.hoisted(() => ({
  getReleases: vi.fn(),
  configureReleases: vi.fn(),
  getReleaseRefs: vi.fn(),
  createRelease: vi.fn(),
  startReleasePreview: vi.fn(),
  stopReleasePreview: vi.fn(),
  removeRelease: vi.fn(),
  getReleaseLogs: vi.fn(),
  getReleasePlan: vi.fn(),
  switchRelease: vi.fn(),
}));
vi.mock('../../../api/system', () => api);
vi.mock('../../../i18n', () => ({
  useI18n: () => ({ t: (k, vars) => (vars ? `${k} ${JSON.stringify(vars)}` : k) }),
}));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('../../toast', () => ({
  useToast: () => toast,
  errorDetail: (e) => e?.response?.data?.detail,
}));

const RELEASE = {
  id: 'aaaa1111', label: 'v-abc1234', ref: 'system/2026-12-08-fix', commit: 'abc1234def', subject: 'fix stale runs',
  status: 'preview', built: true, schema_latest: 56, created_at: '2026-12-08T10:00:00Z', error: null,
  preview: { url: 'https://v-abc1234.hub.example.com', user: 'preview', password: 's3cret' },
};

const STATUS = {
  role: 'controller', current: 'base', enabled: true, primary: 'base', previous: null,
  primary_url: 'https://hub.example.com', can_switch: true, switch_blocked: '',
  config: { enabled: true, domain: 'hub.example.com', tls: 'auto', http_port: 80, https_port: 443, acme_email: '', preview_auth: true },
  base: { kind: 'compose', git_sha: '0123456789', schema_latest: 56 },
  releases: [RELEASE], operation: null, history: [],
};

const ok = (data) => Promise.resolve({ data });

beforeEach(() => {
  vi.clearAllMocks();
  api.getReleases.mockImplementation(() => ok(STATUS));
  api.getReleaseRefs.mockImplementation(() => ok({ items: [
    { ref: 'system/2026-12-08-fix', kind: 'local', commit: 'abc1234def', subject: 'fix stale runs', system: true },
    { ref: 'main', kind: 'local', commit: '0123456789', subject: 'first', system: false },
  ] }));
  api.getReleaseLogs.mockImplementation(() => ok({ text: '' }));
});

describe('ReleasesPanel', () => {
  it('shows the versions, the preview address and its password', async () => {
    render(<ReleasesPanel />);
    await waitFor(() => expect(screen.getByText('v-abc1234')).toBeInTheDocument());
    expect(screen.getByText('releases.base.name')).toBeInTheDocument();
    expect(screen.getByText('https://v-abc1234.hub.example.com')).toBeInTheDocument();
    expect(screen.getByText('s3cret')).toBeInTheDocument();
    // The base is the primary, so only the release offers a switch.
    expect(screen.getAllByText('releases.actions.promote')).toHaveLength(1);
    expect(screen.queryByText('releases.actions.rollback')).not.toBeInTheDocument();
  });

  it('asks before making a version primary and then starts the switch', async () => {
    api.getReleasePlan.mockImplementation(() => ok({ allowed: true, kind: 'promote', data_loss: false, no_snapshot: false }));
    api.switchRelease.mockImplementation(() => ok({ id: 'op1', state: 'pending' }));
    render(<ReleasesPanel />);
    fireEvent.click(await screen.findByText('releases.actions.promote'));
    const dialog = await screen.findByRole('dialog');
    expect(api.getReleasePlan).toHaveBeenCalledWith('aaaa1111');
    expect(api.switchRelease).not.toHaveBeenCalled();
    expect(within(dialog).getByText('releases.confirm.body')).toBeInTheDocument();
    expect(within(dialog).queryByText(/releases\.confirm\.dataLoss/)).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByText('releases.confirm.promote'));
    await waitFor(() => expect(api.switchRelease).toHaveBeenCalledWith('aaaa1111', false));
  });

  it('names what a rollback over a schema change loses, and confirms it in the request', async () => {
    api.getReleases.mockImplementation(() => ok({
      ...STATUS, current: 'aaaa1111', primary: 'aaaa1111', previous: 'base',
      releases: [{ ...RELEASE, status: 'primary', schema_latest: 57 }],
      history: [{ op_id: 'op1', kind: 'promote', source: 'base', target: 'aaaa1111', at: '2026-12-08T11:00:00Z', snapshot: 'op1' }],
    }));
    api.getReleasePlan.mockImplementation(() => ok({
      allowed: true, kind: 'rollback', data_loss: true, restore_snapshot: 'op1', snapshot_at: '2026-12-08T11:00:00Z',
    }));
    api.switchRelease.mockImplementation(() => ok({ id: 'op2', state: 'pending' }));
    render(<ReleasesPanel />);
    fireEvent.click(await screen.findByText('releases.actions.rollback'));
    const dialog = await screen.findByRole('dialog');
    expect(api.getReleasePlan).toHaveBeenCalledWith('base');
    expect(within(dialog).getByText(/releases\.confirm\.dataLoss/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByText('releases.confirm.rollback'));
    await waitFor(() => expect(api.switchRelease).toHaveBeenCalledWith('base', true));
  });

  it('says why a switch is refused instead of opening the confirmation', async () => {
    api.getReleasePlan.mockImplementation(() => ok({ allowed: false, reason: 'A switch is already in progress.' }));
    render(<ReleasesPanel />);
    fireEvent.click(await screen.findByText('releases.actions.promote'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('releases.actionFailed', 'A switch is already in progress.'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('explains a hub that cannot be switched and disables the button', async () => {
    api.getReleases.mockImplementation(() => ok({
      ...STATUS, can_switch: false, switch_blocked: 'The hub runs as a process on the host.',
    }));
    render(<ReleasesPanel />);
    await waitFor(() => expect(screen.getByText(/The hub runs as a process on the host\./)).toBeInTheDocument());
    expect(screen.getByText('releases.actions.promote').closest('button')).toBeDisabled();
  });

  it('says the reason in the page\'s own language when the server names it by its word', async () => {
    api.getReleases.mockImplementation(() => ok({
      ...STATUS, can_switch: false, switch_blocked: 'The hub runs as a process on the host, not from docker compose.',
      switch_blocked_code: 'host', switch_blocked_params: {},
    }));
    render(<ReleasesPanel />);
    const banner = await screen.findByTestId('rel-blocked');
    // The translation's key with its names (this file's `t` writes both out), not the
    // server's English sentence.
    expect(banner).toHaveTextContent('releases.blocked releases.blockedReasons.host {}');
    expect(banner).not.toHaveTextContent('The hub runs as a process');
    expect(screen.getByText('releases.actions.promote').closest('button')).toHaveAttribute('title', 'releases.blockedReasons.host {}');
  });

  it('follows a switch: the steps while it runs, then how it ended', async () => {
    api.getReleases.mockImplementation(() => ok({
      ...STATUS,
      operation: { id: 'op1', kind: 'promote', source: 'base', target: 'aaaa1111', state: 'rolled_back',
        error: 'version v-abc1234 did not come up: the backend container is exited',
        error_log: 'RuntimeError: broken on purpose',
        steps: [{ at: '2026-12-08T11:00:00Z', text: 'starting the base installation again' }] },
      releases: [{ ...RELEASE, status: 'failed', error: 'did not come up' }],
    }));
    render(<ReleasesPanel />);
    await waitFor(() => expect(screen.getByText(/releases\.operation\.rolledBack/)).toBeInTheDocument());
    expect(screen.getByText(/the backend container is exited/)).toBeInTheDocument();
    expect(screen.getByText('starting the base installation again')).toBeInTheDocument();
    fireEvent.click(screen.getByText('releases.operation.log'));
    expect(screen.getByText('RuntimeError: broken on purpose')).toBeInTheDocument();
  });

  it('builds a version from the chosen branch', async () => {
    api.createRelease.mockImplementation(() => ok({ id: 'bbbb2222', status: 'building' }));
    render(<ReleasesPanel />);
    const select = await screen.findByTestId('rel-ref');
    expect(screen.getByTestId('rel-build')).toBeDisabled();
    fireEvent.click(select);
    // A row is the branch with its commit under it; the loop's branches come first.
    const rows = screen.getAllByRole('option');
    expect(rows.map((r) => r.textContent)).toEqual([
      'system/2026-12-08-fixreleases.build.system · abc1234 · fix stale runs',
      'main0123456 · first',
    ]);
    fireEvent.click(rows[0]);
    // The field holds the branch alone, and its commit is written out under it.
    expect(select).toHaveTextContent('system/2026-12-08-fix');
    expect(select).not.toHaveTextContent('fix stale runs');
    expect(screen.getByTestId('rel-ref-commit')).toHaveTextContent('abc1234fix stale runs');
    fireEvent.click(screen.getByTestId('rel-build'));
    await waitFor(() => expect(api.createRelease).toHaveBeenCalledWith('system/2026-12-08-fix'));
  });

  it('shows the setup form while versions are off, and a preview hub manages nothing', async () => {
    api.getReleases.mockImplementation(() => ok({
      ...STATUS, enabled: false, can_switch: false, releases: [], config: { ...STATUS.config, enabled: false, domain: '' },
    }));
    const { unmount } = render(<ReleasesPanel />);
    await waitFor(() => expect(screen.getByLabelText('releases.config.domain')).toBeInTheDocument());
    expect(screen.getByText('releases.config.enable').closest('button')).toBeDisabled();
    expect(screen.queryByText('releases.build.title')).not.toBeInTheDocument();
    unmount();

    api.getReleases.mockImplementation(() => ok({ role: 'preview', current: 'aaaa1111' }));
    render(<ReleasesPanel />);
    await waitFor(() => expect(screen.getByText('releases.previewRole.title')).toBeInTheDocument());
    expect(screen.queryByText('releases.setup')).not.toBeInTheDocument();
  });
});
