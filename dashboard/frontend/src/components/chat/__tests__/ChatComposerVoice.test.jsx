import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider, useI18n } from '../../../i18n';

vi.mock('../../../api/steering', () => ({ steerRun: vi.fn() }));
vi.mock('../../../api/palette', () => ({
  getMyPreferences: () => Promise.reject({ response: { status: 404 } }),
  putMyPreferences: () => Promise.resolve({}),
}));
vi.mock('../../ContextMeter', () => ({ default: () => null }));
vi.mock('../../ContextEntityPicker', () => ({ default: () => null }));

// The microphone itself is ../useChatVoice; here it is a stand-in that says
// whether it is listening and hands back what was "said".
const voice = { available: true, talking: false, transcribing: false, level: 0, listening: false };
let lastOptions = null;
vi.mock('../useChatVoice', () => ({
  default: (options) => {
    lastOptions = options;
    return {
      ...voice,
      start: () => { voice.listening = true; voice.started += 1; },
      end: () => { voice.listening = false; voice.ended += 1; },
      cancel: () => { voice.listening = false; voice.cancelled += 1; },
      active: () => voice.listening,
    };
  },
}));

import ChatComposer from '../ChatComposer';
import { ChatPageContext } from '../context';
import { useChatSteering } from '../useChatSteering';

// The composer's two voice buttons. The microphone is dictation: a click and
// a second click (or the button or Space held), and what was said becomes the
// message's text, not a message. The button in Send's place while the box is
// empty starts the voice assistant.

const sendMessage = vi.fn();
const setInput = vi.fn();
const openAssistant = vi.fn();

function Page({ input = '', extra = {} }) {
  const { t } = useI18n();
  const base = {
    addReferences: () => {}, attachMenuOpen: false, attachmentError: '', commandMenuIndex: 0,
    commandMenuOpen: false, commandSuggestions: [], composerPlaceholder: 'Message', contextKinds: [],
    contextUsage: null, currentConnectorBinding: null, fileInputRef: { current: null },
    handleKeyDown: vi.fn(), hasTarget: true, input, loading: false, onPickFiles: () => {},
    pendingAttachments: [], pendingReferences: [], pickerKind: null, removeAttachment: () => {},
    removeReference: () => {}, resizeTextarea: () => {}, selectCommand: () => {},
    selectedProject: '', selectedWorkspace: 'ws', sendAsBot: () => {}, sendMessage,
    setAttachMenuOpen: () => {}, setCommandMenuIndex: () => {}, setCommandMenuOpen: () => {},
    setInput, openAssistant, setPickerKind: () => {}, stopGeneration: vi.fn(), t, telegramError: '',
    connectorReplyAllowed: false, telegramSending: false, textareaRef: { current: null },
    toggleAttachmentStore: () => {}, targetMode: 'agent', currentConvId: 'c1',
    currentConv: { id: 'c1', workspace: 'sales', messages: [] },
    conversations: [{ id: 'c1', messages: [] }], setConversations: vi.fn(),
    ...extra,
  };
  const steering = useChatSteering(base);
  return (
    <ChatPageContext.Provider value={{ ...base, steering }}>
      <ChatComposer />
    </ChatPageContext.Provider>
  );
}

const show = (props = {}) => render(<MemoryRouter><I18nProvider><Page {...props} /></I18nProvider></MemoryRouter>);

describe('ChatComposer voice', () => {
  beforeEach(() => {
    sendMessage.mockClear();
    setInput.mockClear();
    openAssistant.mockClear();
    Object.assign(voice, {
      available: true, talking: false, transcribing: false, listening: false, level: 0,
      started: 0, ended: 0, cancelled: 0,
    });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('has the microphone beside the voice assistant while the box is empty, beside Send once something is typed', () => {
    const { unmount } = show();
    expect(screen.getByTestId('composer-mic')).toBeTruthy();
    expect(screen.getByTestId('composer-assistant')).toBeTruthy();
    expect(screen.queryByTitle('Send (Enter)')).toBeNull();
    unmount();
    show({ input: 'hello' });
    // Dictation adds to what is written, so the microphone stays.
    expect(screen.getByTestId('composer-mic')).toBeTruthy();
    expect(screen.queryByTestId('composer-assistant')).toBeNull();
    expect(screen.getByTitle('Send (Enter)')).toBeTruthy();
  });

  it('listens for the conversation\'s workspace', () => {
    show();
    expect(lastOptions.workspace).toBe('sales');
  });

  it('records while Space is held in the empty box', () => {
    show();
    const box = screen.getByPlaceholderText('Message');
    const down = fireEvent.keyDown(box, { key: ' ', code: 'Space' });
    expect(down).toBe(false);  // no space typed
    expect(voice.started).toBe(1);
    fireEvent.keyDown(box, { key: ' ', code: 'Space', repeat: true });
    expect(voice.started).toBe(1);
    fireEvent.keyUp(box, { key: ' ', code: 'Space' });
    expect(voice.ended).toBe(1);
  });

  it('leaves Space alone once something is typed', () => {
    show({ input: 'hi' });
    const down = fireEvent.keyDown(screen.getByPlaceholderText('Message'), { key: ' ', code: 'Space' });
    expect(down).toBe(true);
    expect(voice.started).toBe(0);
  });

  it('starts on a click and ends on the next one', () => {
    show();
    const mic = screen.getByTestId('composer-mic');
    fireEvent.pointerDown(mic, { button: 0, pointerId: 1 });
    fireEvent.pointerUp(mic, { pointerId: 1 });
    // A click, not a hold: still listening.
    expect(voice.started).toBe(1);
    expect(voice.ended).toBe(0);
    fireEvent.pointerDown(mic, { button: 0, pointerId: 2 });
    fireEvent.pointerUp(mic, { pointerId: 2 });
    expect(voice.started).toBe(1);
    expect(voice.ended).toBe(1);
  });

  it('ends when the button is let go after being held', () => {
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000);
    show();
    const mic = screen.getByTestId('composer-mic');
    fireEvent.pointerDown(mic, { button: 0, pointerId: 1 });
    now.mockReturnValue(2_500);
    fireEvent.pointerUp(mic, { pointerId: 1 });
    expect(voice.started).toBe(1);
    expect(voice.ended).toBe(1);
  });

  it('puts what was said into the message, after what is written, and sends nothing', () => {
    const { unmount } = show();
    act(() => { lastOptions.onText('turn the lights off'); });
    expect(setInput).toHaveBeenLastCalledWith('turn the lights off');
    unmount();
    show({ input: 'Please ' });
    act(() => { lastOptions.onText('turn the lights off'); });
    expect(setInput).toHaveBeenLastCalledWith('Please turn the lights off');
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('says that it is recording, for how long, and can throw the take away', () => {
    voice.talking = true;
    voice.listening = true;
    show();
    const status = screen.getByTestId('composer-voice-status');
    expect(status).toHaveTextContent('Recording');
    expect(screen.getByTestId('composer-voice-time')).toHaveTextContent('0:00');
    // The button is the way to finish, and neither Send nor the assistant stands beside it.
    const mic = screen.getByTestId('composer-mic');
    expect(mic).toHaveAttribute('data-state', 'recording');
    expect(mic).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('composer-assistant')).toBeNull();
    fireEvent.click(screen.getByTestId('composer-voice-cancel'));
    expect(voice.cancelled).toBe(1);
    expect(voice.ended).toBe(0);
  });

  it('says so while the recording is turned into text, and nothing while idle', () => {
    voice.transcribing = true;
    const { unmount } = show();
    expect(screen.getByTestId('composer-voice-status')).toHaveTextContent('Turning speech into text');
    expect(screen.getByTestId('composer-mic')).toBeDisabled();
    unmount();
    voice.transcribing = false;
    show();
    expect(screen.queryByTestId('composer-voice-status')).toBeNull();
  });

  it('opens the voice assistant from the button in Send\'s place', () => {
    show();
    fireEvent.click(screen.getByTestId('composer-assistant'));
    // Where it opens is the page's choice (over the chat, or its own page on a phone).
    expect(openAssistant).toHaveBeenCalledTimes(1);
    expect(voice.started).toBe(0);
  });

  it('has no microphone where there is no way to listen, and the assistant still', () => {
    voice.available = false;
    show();
    expect(screen.queryByTestId('composer-mic')).toBeNull();
    expect(screen.getByTestId('composer-assistant')).toBeTruthy();
  });
});
