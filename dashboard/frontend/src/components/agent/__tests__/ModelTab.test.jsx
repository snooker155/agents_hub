import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ok = (data) => Promise.resolve({ data });
const updateAgentModel = vi.fn();
const SAVED = { provider: 'openai', model: 'gpt-5.6-luna', base_url: '', temperature: null, max_tokens: 4096, effort: 'none', has_api_key: false };
vi.mock('../../../api', async (importOriginal) => ({
  ...(await importOriginal()),
  getAgentModel: () => ok(SAVED),
  getModelReasoning: () => ok({ profile: { efforts: ['none', 'low', 'medium', 'high'], default: 'medium' }, value: 'medium', source: 'provider' }),
  getWorkspaceModelPolicy: () => ok({ policy: null }),
  updateAgentModel: (...a) => updateAgentModel(...a),
}));

import { I18nProvider, useI18n } from '../../../i18n';
import ModelTab from '../ModelTab';
import { AgentPageContext } from '../context';
import useAgentModel, { modelFormChanged } from '../useAgentModel';

function Page() {
  const { t } = useI18n();
  const model = useAgentModel({ id: 'swe_agent', t });
  return (
    <AgentPageContext.Provider value={{ ...model, customBackends: [], id: 'swe_agent', t, setLocalModels: () => {}, setLocalModelsError: () => {} }}>
      <ModelTab />
    </AgentPageContext.Provider>
  );
}

const show = async () => {
  render(<I18nProvider><Page /></I18nProvider>);
  await waitFor(() => expect(screen.getByDisplayValue('gpt-5.6-luna')).toBeInTheDocument());
};

beforeEach(() => { updateAgentModel.mockReset(); });

describe('modelFormChanged', () => {
  const saved = { provider: 'openai', model: 'm', base_url: '', temperature: '', max_tokens: '4096', effort: '', api_key: '' };
  it('is false for the form as it was read, and true for any field a save writes', () => {
    expect(modelFormChanged({ ...saved }, saved)).toBe(false);
    expect(modelFormChanged({ ...saved, effort: 'low' }, saved)).toBe(true);
    expect(modelFormChanged({ ...saved, max_tokens: '' }, saved)).toBe(true);
    // A typed key is a change; the stored one is never in the form.
    expect(modelFormChanged({ ...saved, api_key: ' sk-1 ' }, saved)).toBe(true);
    expect(modelFormChanged({ ...saved, api_key: '  ' }, saved)).toBe(false);
  });
});

describe('ModelTab saving', () => {
  it('offers Save only once something changed, and says the changes are not saved', async () => {
    await show();
    const save = screen.getByTestId('model-save');
    expect(save).toBeDisabled();
    expect(save).toHaveTextContent('Save');
    expect(screen.queryByTestId('model-unsaved')).toBeNull();

    fireEvent.change(screen.getByDisplayValue('4096'), { target: { value: '8192' } });
    expect(save).toBeEnabled();
    expect(screen.getByTestId('model-unsaved')).toHaveTextContent('Unsaved changes');

    // Back to what is saved: nothing to save again.
    fireEvent.change(screen.getByDisplayValue('8192'), { target: { value: '4096' } });
    expect(save).toBeDisabled();
    expect(screen.queryByTestId('model-unsaved')).toBeNull();
  });

  it('says a save went through in green, whatever the words, and has nothing left to save', async () => {
    updateAgentModel.mockReturnValue(ok({ has_api_key: false, effective_effort: null }));
    await show();
    fireEvent.change(screen.getByDisplayValue('4096'), { target: { value: '8192' } });
    fireEvent.click(screen.getByTestId('model-save'));
    const message = await screen.findByTestId('model-message');
    expect(message.dataset.kind).toBe('ok');
    expect(message.className).toContain('green');
    expect(message.className).not.toContain('red');
    expect(updateAgentModel).toHaveBeenCalledWith('swe_agent', expect.objectContaining({ max_tokens: 8192 }), undefined);
    expect(screen.getByTestId('model-save')).toBeDisabled();
    expect(screen.queryByTestId('model-unsaved')).toBeNull();
  });

  it('says a refused save in red and keeps the changes to save', async () => {
    updateAgentModel.mockImplementation(() => Promise.reject({ response: { data: { detail: 'Model not allowed' } } }));
    await show();
    fireEvent.change(screen.getByDisplayValue('4096'), { target: { value: '8192' } });
    fireEvent.click(screen.getByTestId('model-save'));
    const message = await screen.findByTestId('model-message');
    expect(message).toHaveTextContent('Model not allowed');
    expect(message.dataset.kind).toBe('error');
    expect(message.className).toContain('red');
    expect(screen.getByTestId('model-save')).toBeEnabled();
    expect(screen.getByTestId('model-unsaved')).toBeInTheDocument();
  });
});
