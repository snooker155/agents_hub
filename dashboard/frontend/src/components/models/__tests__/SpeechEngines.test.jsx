import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { I18nProvider } from '../../../i18n';
import { ToastContext } from '../../toast';
import SpeechEngines from '../SpeechEngines';

// llama.cpp, once installed, shows its build and can be updated: the same
// install job, whose end says whether anything changed.

const installRuntimeEngine = vi.fn();
vi.mock('../../../api/localModels', async (importOriginal) => ({
  ...(await importOriginal()),
  installRuntimeEngine: (...a) => installRuntimeEngine(...a),
}));

const toast = { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() };
const job = (status, meta = {}, extra = {}) => ({
  id: 'j1', kind: 'engine_install', status, meta: { engine: 'llama', ...meta }, ...extra,
});
const ui = (props) => (
  <I18nProvider>
    <ToastContext.Provider value={toast}>
      <SpeechEngines engines={{ llama: true, whisper: false }} jobs={[]} {...props} />
    </ToastContext.Provider>
  </I18nProvider>
);

describe('SpeechEngines', () => {
  beforeEach(() => {
    installRuntimeEngine.mockReset();
    Object.values(toast).forEach((f) => f.mockReset());
  });

  it('shows the llama.cpp build and updates it through the install job', async () => {
    installRuntimeEngine.mockResolvedValue({ data: { job_id: 'j1' } });
    const onJobStarted = vi.fn();
    render(ui({ llama: { version: 'b100', updatable: true }, onJobStarted }));
    expect(screen.getByTestId('llama-version').textContent).toBe('b100');
    // An engine that is not installed keeps its Install button.
    expect(screen.getByTestId('install-engine-whisper')).toBeTruthy();
    fireEvent.click(screen.getByTestId('update-engine-llama'));
    await waitFor(() => expect(onJobStarted).toHaveBeenCalled());
    expect(installRuntimeEngine).toHaveBeenCalledWith('llama');
  });

  it('offers no update where an install would change nothing', () => {
    const { rerender } = render(ui({ llama: { version: null, updatable: false } }));
    expect(screen.queryByTestId('update-engine-llama')).toBeNull();
    expect(screen.queryByTestId('llama-version')).toBeNull();
    // A runtime older than the update says nothing about llama.cpp.
    rerender(ui({ llama: undefined }));
    expect(screen.queryByTestId('update-engine-llama')).toBeNull();
  });

  it('says how an update it saw running ended, once', () => {
    const llama = { version: 'b100', updatable: true };
    const { rerender } = render(ui({ llama, jobs: [job('running')] }));
    // While it runs the button gives way to the spinner.
    expect(screen.queryByTestId('update-engine-llama')).toBeNull();
    rerender(ui({ llama, jobs: [job('done', { tag: 'b101', previous: 'b100', updated: true })] }));
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success.mock.calls[0][0]).toContain('b101');
    expect(toast.success.mock.calls[0][0]).toContain('b100');
    rerender(ui({ llama: { version: 'b101', updatable: true }, jobs: [job('done', { tag: 'b101', previous: 'b100', updated: true })] }));
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('llama-version').textContent).toBe('b101');
  });

  it('says when the build here is already the newest, and when the update failed', () => {
    const llama = { version: 'b100', updatable: true };
    const { rerender } = render(ui({ llama, jobs: [job('queued')] }));
    rerender(ui({ llama, jobs: [job('done', { tag: 'b100', previous: 'b100', updated: false })] }));
    expect(toast.success.mock.calls[0][0]).toContain('already the newest');
    rerender(ui({ llama, jobs: [{ ...job('running'), id: 'j2' }] }));
    rerender(ui({ llama, jobs: [{ ...job('error', {}, { error: 'GitHub answered HTTP 403' }), id: 'j2' }] }));
    expect(toast.error).toHaveBeenCalledWith(expect.any(String), 'GitHub answered HTTP 403');
  });

  it('is silent about an install that had ended before the page opened', () => {
    render(ui({ llama: { version: 'b100', updatable: true }, jobs: [job('done', { tag: 'b100', previous: null, updated: true })] }));
    expect(toast.success).not.toHaveBeenCalled();
  });
});
