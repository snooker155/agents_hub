import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { I18nProvider } from '../../../i18n';
import ModelSearch from '../ModelSearch';
import { humanBytes } from '../jobs';

// Chat models in MLX format are searched beside GGUF where the runtime runs
// MLX: a Format filter narrows the results, and an MLX repo's row shows the
// one quantization it is, its size and whether it fits.

const searchRuntimeHf = vi.fn();
vi.mock('../../../api/localModels', async (importOriginal) => ({
  ...(await importOriginal()),
  searchRuntimeHf: (...a) => searchRuntimeHf(...a),
}));

const fit = { verdict: 'fits', need_bytes: 26e9, budget_bytes: 48e9, tokens_per_second: 60, quant: '3bit' };
const results = [
  { repo: 'mlx-community/Qwen4-35B-A3B-3bit-text', engine: 'mlx', kind: 'chat', format: 'mlx', quantization: '3bit',
    packages: 1, size_min: 24.3e9, size_max: 24.3e9, moe: true, downloads: 6233, likes: 4, fit },
  { repo: 'org/Qwen4-35B-A3B-GGUF', params: 35e9, downloads: 90000, likes: 10,
    estimates: [{ quant: 'Q4_K_M', verdict: 'fits', need_bytes: 23e9, budget_bytes: 48e9, tokens_per_second: 50 }],
    best: { quant: 'Q4_K_M', verdict: 'fits', need_bytes: 23e9, budget_bytes: 48e9, tokens_per_second: 50 } },
];
const ui = (props) => <I18nProvider><ModelSearch onPick={vi.fn()} {...props} /></I18nProvider>;

describe('ModelSearch', () => {
  beforeEach(() => {
    searchRuntimeHf.mockReset();
    searchRuntimeHf.mockResolvedValue({ data: { results, hardware: null } });
  });

  it('shows an MLX repo with its quantization, size and fit, and hands it to the download form', async () => {
    const onPick = vi.fn();
    render(ui({ mlx: true, onPick }));
    fireEvent.change(screen.getByTestId('model-search-q'), { target: { value: 'qwen4' } });
    fireEvent.click(screen.getByTestId('model-search-submit'));
    const row = await screen.findByTestId('model-result-mlx-community/Qwen4-35B-A3B-3bit-text');
    expect(row.textContent).toContain('MLX');
    expect(row.textContent).toContain('3bit');
    expect(row.textContent).toContain(humanBytes(24.3e9));
    expect(screen.getByTestId('model-fit-mlx-community/Qwen4-35B-A3B-3bit-text').textContent).toContain('60');
    // The GGUF repo beside it keeps its row of quantizations.
    expect(screen.getByTestId('model-best-org/Qwen4-35B-A3B-GGUF')).toBeTruthy();
    // Both formats unless one is picked: the request names none.
    expect(searchRuntimeHf.mock.calls[0][0].format).toBeUndefined();
    fireEvent.click(screen.getByTestId('model-pick-mlx-community/Qwen4-35B-A3B-3bit-text'));
    expect(onPick).toHaveBeenCalledWith('mlx-community/Qwen4-35B-A3B-3bit-text');
  });

  it('narrows the search to MLX with the Format filter', async () => {
    render(ui({ mlx: true }));
    fireEvent.change(screen.getByTestId('model-search-format'), { target: { value: 'mlx' } });
    fireEvent.click(screen.getByTestId('model-search-submit'));
    await waitFor(() => expect(searchRuntimeHf).toHaveBeenCalled());
    expect(searchRuntimeHf.mock.calls[0][0]).toMatchObject({ purpose: 'chat', format: 'mlx' });
    // Speech models are not chat models: the filter goes, and with it the format asked for.
    fireEvent.change(screen.getByTestId('model-search-purpose'), { target: { value: 'speech' } });
    expect(screen.queryByTestId('model-search-format')).toBeNull();
    fireEvent.click(screen.getByTestId('model-search-submit'));
    await waitFor(() => expect(searchRuntimeHf).toHaveBeenCalledTimes(2));
    expect(searchRuntimeHf.mock.calls[1][0].format).toBeUndefined();
  });

  it('has no Format filter where the runtime does not run MLX', () => {
    render(ui({ mlx: false }));
    expect(screen.queryByTestId('model-search-format')).toBeNull();
  });
});
