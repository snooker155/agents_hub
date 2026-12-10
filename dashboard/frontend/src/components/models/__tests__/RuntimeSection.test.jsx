import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { I18nProvider } from '../../../i18n';
import RuntimeSection from '../RuntimeSection';

// Several models loading at once: each row keeps its spinner until its own
// call returns, not only the row pressed last.

const getRuntimeStatus = vi.fn();
const loadRuntimeModel = vi.fn();
const getRuntimeLogs = vi.fn();
const getRuntimeHfFiles = vi.fn();
const downloadRuntimeSpeechModel = vi.fn();

vi.mock('../../../api/localModels', async (importOriginal) => ({
  ...(await importOriginal()),
  getRuntimeStatus: (...a) => getRuntimeStatus(...a),
  loadRuntimeModel: (...a) => loadRuntimeModel(...a),
  getRuntimeLogs: (...a) => getRuntimeLogs(...a),
  getRuntimeHfFiles: (...a) => getRuntimeHfFiles(...a),
  downloadRuntimeSpeechModel: (...a) => downloadRuntimeSpeechModel(...a),
}));
vi.mock('../SpeechEngines', () => ({ default: () => null }));
vi.mock('../ModelSearch', () => ({ default: () => null }));

const speech = (file, engine) => ({ file, name: file, kind: 'speech', engine, loaded: false, loadable: true });

describe('RuntimeSection', () => {
  beforeEach(() => {
    getRuntimeStatus.mockReset();
    loadRuntimeModel.mockReset();
    getRuntimeLogs.mockReset();
    getRuntimeHfFiles.mockReset();
    downloadRuntimeSpeechModel.mockReset();
  });

  it('keeps a spinner on every model still loading', async () => {
    getRuntimeStatus.mockResolvedValue({ data: {
      configured: true, ok: true, url: 'http://runtime', engines: {},
      models: [speech('kokoro-v1.0', 'kokoro'), speech('faster-whisper-small', 'whisper')],
    } });
    const pending = {};
    loadRuntimeModel.mockImplementation((file) => new Promise((resolve) => { pending[file] = resolve; }));
    const { container } = render(
      <MemoryRouter><I18nProvider><RuntimeSection jobs={[]} /></I18nProvider></MemoryRouter>);
    const kokoro = await screen.findByTestId('runtime-load-kokoro-v1.0');
    const whisper = screen.getByTestId('runtime-load-faster-whisper-small');
    fireEvent.click(kokoro);
    fireEvent.click(whisper);
    const spinning = (el) => !!el.querySelector('.animate-spin');
    await waitFor(() => expect(spinning(kokoro) && spinning(whisper)).toBe(true));
    pending['faster-whisper-small']({ data: {} });
    await waitFor(() => expect(spinning(whisper)).toBe(false));
    expect(spinning(kokoro)).toBe(true);
    expect(container).toBeTruthy();
  });

  // A model that did not load keeps the reason on its row, in the page's
  // language for a reason the runtime names by code, and its server's log is
  // one press away.
  it('says on the row why a model did not load and opens its log', async () => {
    getRuntimeStatus.mockResolvedValue({ data: {
      configured: true, ok: true, url: 'http://runtime', engines: {},
      models: [{
        file: 'part.gguf', name: 'part', kind: 'chat', engine: 'llama', format: 'gguf', loaded: false, loadable: true,
        has_log: true,
        load_error: { code: 'unknown_architecture', architecture: 'strata-ple', engine_version: 'b13077', message: 'raw words' },
      }, {
        file: 'odd.gguf', name: 'odd', kind: 'chat', engine: 'llama', format: 'gguf', loaded: false, loadable: true,
        has_log: false, load_error: { code: 'load_error', message: "missing tensor 'x'" },
      }],
    } });
    getRuntimeLogs.mockImplementation((model) => Promise.resolve({ data: {
      source: model || 'runtime', path: `/models/.logs/${model || 'runtime'}.log`, truncated: false,
      text: model ? "0.1 E llama_model_load: error loading model: unknown model architecture: 'strata-ple'" : 'the model runtime is up',
      models: [{ name: 'part', loaded: false, failed: true }],
    } }));
    render(<MemoryRouter><I18nProvider><RuntimeSection jobs={[]} /></I18nProvider></MemoryRouter>);
    const why = await screen.findByTestId('runtime-load-error-part.gguf');
    expect(why.textContent).toContain('llama.cpp b13077 does not know the model architecture “strata-ple”');
    expect(why.textContent).not.toContain('raw words');
    // A reason without words of the page's own is shown as the runtime gave it.
    expect(screen.getByTestId('runtime-load-error-odd.gguf').textContent).toContain("missing tensor 'x'");
    expect(screen.queryByTestId('runtime-log-odd.gguf')).toBeNull();

    fireEvent.click(screen.getByTestId('runtime-log-part.gguf'));
    await waitFor(() => expect(screen.getByTestId('runtime-log-text').textContent).toContain('unknown model architecture'));
    expect(getRuntimeLogs).toHaveBeenCalledWith('part', expect.any(Number));
    expect(screen.getByTestId('runtime-log-source').value).toBe('part');

    // The same window reads the runtime's own log.
    fireEvent.change(screen.getByTestId('runtime-log-source'), { target: { value: '' } });
    await waitFor(() => expect(screen.getByTestId('runtime-log-text').textContent).toContain('the model runtime is up'));
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('runtime-log-modal')).toBeNull());
  });

  // An MLX chat model is one package of the repo: it comes with whether it
  // fits, and with a warning when the installed mlx-lm cannot run its type.
  it('offers an MLX chat model as a folder and warns when mlx-lm cannot run it', async () => {
    getRuntimeStatus.mockResolvedValue({ data: {
      configured: true, ok: true, url: 'http://runtime', engines: { llama: true, mlx: false }, models: [] } });
    getRuntimeHfFiles.mockResolvedValue({ data: {
      repo: 'mlx-community/Qwen4-35B-A3B-3bit-text', files: [], model: { moe: true, mlx_chat: true },
      packages: [{
        name: 'Qwen4-35B-A3B-3bit-text', engine: 'mlx', kind: 'chat', quantization: '3bit', size_bytes: 24.3e9,
        downloaded: false, model_type: 'qwen4_moe', supported: false, engine_version: '0.32.2',
        fit: { verdict: 'fits', need_bytes: 26e9, budget_bytes: 48e9, tokens_per_second: 60 },
      }],
    } });
    downloadRuntimeSpeechModel.mockResolvedValue({ data: { job_id: 'j1' } });
    render(<MemoryRouter><I18nProvider><RuntimeSection jobs={[]} /></I18nProvider></MemoryRouter>);
    const repo = await screen.findByPlaceholderText(/Repo/);
    fireEvent.change(repo, { target: { value: 'mlx-community/Qwen4-35B-A3B-3bit-text' } });
    fireEvent.click(screen.getByText('List files'));
    const warn = await screen.findByTestId('package-unsupported');
    expect(warn.textContent).toContain('qwen4_moe');
    expect(warn.textContent).toContain('0.32.2');
    expect(screen.getByTestId('selected-package-fit').textContent).toContain('3bit');
    // The MLX engine is not installed here: the page says what loading will need.
    expect(screen.getByTestId('mlx-engine-missing')).toBeTruthy();
    fireEvent.click(screen.getByTestId('speech-package-download'));
    await waitFor(() => expect(downloadRuntimeSpeechModel).toHaveBeenCalledWith(
      'mlx-community/Qwen4-35B-A3B-3bit-text', 'Qwen4-35B-A3B-3bit-text', undefined));
  });

  it('opens the runtime log from the header, and shows what a failed read says', async () => {
    getRuntimeStatus.mockResolvedValue({ data: { configured: true, ok: true, url: 'http://runtime', engines: {}, models: [] } });
    getRuntimeLogs.mockRejectedValue({ response: { data: { detail: 'this model runtime is older than its log view' } } });
    render(<MemoryRouter><I18nProvider><RuntimeSection jobs={[]} /></I18nProvider></MemoryRouter>);
    fireEvent.click(await screen.findByTestId('runtime-log-open'));
    expect((await screen.findByTestId('runtime-log-error')).textContent).toContain('older than its log view');
    expect(getRuntimeLogs).toHaveBeenCalledWith(undefined, expect.any(Number));
  });
});
