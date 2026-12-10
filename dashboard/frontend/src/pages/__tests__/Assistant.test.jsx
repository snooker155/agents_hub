import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { I18nProvider } from '../../i18n';
import Assistant from '../Assistant';
import { PREFS_KEY } from '../../components/assistant/assistantState';
import { createAssistantBridge } from '../../components/assistant/assistantBridge';
import { PHONE_QUERY } from '../../lib/phone';

const assistantApi = vi.hoisted(() => {
  class AssistantError extends Error {
    constructor(status, detail) {
      super(detail?.message || String(status));
      this.status = status;
      this.code = detail?.code || '';
    }
  }
  return {
    AssistantError,
    getAssistant: vi.fn(),
    clearAssistant: vi.fn(() => Promise.resolve({ data: {} })),
    stopAssistant: vi.fn(() => Promise.resolve({ data: {} })),
    streamAssistantTurn: vi.fn(),
    transcribeRecording: vi.fn(),
    speakAssistant: vi.fn(() => Promise.resolve(null)),
  };
});
vi.mock('../../api/assistant', () => assistantApi);

// The guided setup (useSetupGuide): inactive by default, so none of the
// tests above have to think about it. The kickoff tests below override it.
const INACTIVE_GUIDE = {
  active: false, started_at: null, finished_at: null, dismissed_at: null,
  mode: '', admin: true, multi: false, needs_model: false,
  steps: [], done: 0, total: 0, next: null, complete: false, work: null,
};
const setupGuideApi = vi.hoisted(() => ({
  getSetupGuide: vi.fn(),
  setupGuideAction: vi.fn(),
  connectFirstModel: vi.fn(),
}));
vi.mock('../../api/setupGuide', () => setupGuideApi);

const recorder = vi.hoisted(() => ({
  start: vi.fn(() => Promise.resolve()),
  stop: vi.fn(() => Promise.resolve({ blob: new Blob(['x'], { type: 'audio/webm' }), type: 'audio/webm', seconds: 2 })),
  cancel: vi.fn(), recording: false, level: 0, error: '', supported: true,
}));
vi.mock('../../components/assistant/useRecorder', () => ({ default: () => recorder }));

// The open microphone: the tests say what it heard through its handlers.
const ear = vi.hoisted(() => ({
  opts: null, start: vi.fn(() => Promise.resolve(true)), stop: vi.fn(), tune: vi.fn(), reset: vi.fn(),
  listening: true, level: 0, speech: false, error: '', engine: 'server', micAllowed: vi.fn(() => Promise.resolve(false)),
}));
vi.mock('../../components/assistant/useHandsFree', () => ({
  default: (opts) => { ear.opts = opts; return ear; },
  micAllowed: () => ear.micAllowed(),
}));

// The workspace picked in the header; the page follows it.
const header = vi.hoisted(() => ({ selectedWorkspace: 'team' }));
vi.mock('../../components/workspace', () => ({ useWorkspace: () => header }));

const META = {
  messages: [], trace: [], chat_ref: { kind: 'assistant', id: 'user-local' }, agent_id: 'assistant',
  mode: 'personal', home: 'default', workspaces: ['default', 'team'], service_available: false,
  voice: { transcription: null, speech: null, max_seconds: 120 },
};

// How it listens is chosen in the settings (the gear in the header).
const pickListen = async (name) => {
  fireEvent.click(await screen.findByRole('button', { name: 'Voice settings' }));
  fireEvent.click(screen.getByRole('radio', { name }));
  fireEvent.keyDown(document, { key: 'Escape' });
};

const show = () => render(
  <MemoryRouter initialEntries={['/assistant']}>
    <I18nProvider><Assistant /></I18nProvider>
  </MemoryRouter>,
);

describe('the Assistant page', () => {
  beforeEach(() => {
    // jsdom has no audio; the page only needs play() to resolve.
    vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    vi.spyOn(window.HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    localStorage.removeItem(PREFS_KEY);
    Object.values(assistantApi).forEach((fn) => fn?.mockReset?.());
    Object.values(setupGuideApi).forEach((fn) => fn?.mockReset?.());
    assistantApi.getAssistant.mockResolvedValue({ data: META });
    assistantApi.speakAssistant.mockResolvedValue(null);
    setupGuideApi.getSetupGuide.mockResolvedValue({ data: INACTIVE_GUIDE });
    ['start', 'stop', 'tune', 'reset'].forEach((k) => ear[k].mockClear());
    ear.start.mockImplementation(() => Promise.resolve(true));
    ear.micAllowed.mockImplementation(() => Promise.resolve(false));
  });

  it('has no personal / service switch in single mode', async () => {
    show();
    await screen.findByTestId('assistant-answer');
    expect(screen.queryByTestId('assistant-mode-switch')).toBeNull();
  });

  it('offers the switch to an administrator in multi mode and loads the service thread', async () => {
    assistantApi.getAssistant.mockResolvedValue({ data: { ...META, service_available: true } });
    show();
    const service = await screen.findByRole('tab', { name: 'Service' });
    fireEvent.click(service);
    await waitFor(() => expect(assistantApi.getAssistant).toHaveBeenLastCalledWith('service', 'team'));
  });

  it('Space never scrolls the page or presses the menu link that kept focus', async () => {
    assistantApi.getAssistant.mockReturnValue(new Promise(() => {}));
    show();
    const link = document.createElement('a');
    link.href = '/assistant';
    document.body.appendChild(link);
    link.focus();
    for (const repeat of [false, true]) {
      const down = new KeyboardEvent('keydown', { code: 'Space', key: ' ', repeat, bubbles: true, cancelable: true });
      link.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
    }
    const up = new KeyboardEvent('keyup', { code: 'Space', key: ' ', bubbles: true, cancelable: true });
    link.dispatchEvent(up);
    expect(up.defaultPrevented).toBe(true);
    expect(document.activeElement).not.toBe(link);
    expect(recorder.start).not.toHaveBeenCalled();
    link.remove();
  });

  it('names no workspace and asks for the voice models of the header one', async () => {
    show();
    await screen.findByTestId('assistant-answer');
    await waitFor(() => expect(assistantApi.getAssistant).toHaveBeenCalledWith('personal', 'team'));
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByText('Workspace')).toBeNull();
  });

  it('says in the warning\'s colour that a voice model is not added', async () => {
    show();
    await screen.findByTestId('assistant-answer');
    // No transcription and no speech model (META): both notes warn, neither is the gray of a remark.
    const listen = await screen.findByTestId('assistant-no-listen-model');
    const speak = screen.getByTestId('assistant-no-speech-model');
    for (const note of [listen, speak]) {
      expect(note.textContent).toMatch(/[Nn]o (transcription|speech) model is added/);
      expect(note.className).toContain('text-amber-700');
      expect(note.className).not.toContain('text-gray-400');
    }
  });

  it('sends a turn to the home workspace when the header one is out of reach', async () => {
    header.selectedWorkspace = 'someone-elses';
    assistantApi.streamAssistantTurn.mockImplementation(async ({ body, onEvent }) => {
      expect(body).toMatchObject({ workspace: 'default' });
      onEvent({ type: 'done', run_id: 'r1' });
    });
    try {
      show();
      await screen.findByTestId('assistant-answer');
      fireEvent.change(screen.getByPlaceholderText('Or type here'), { target: { value: 'hi' } });
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      await waitFor(() => expect(assistantApi.streamAssistantTurn).toHaveBeenCalled());
    } finally {
      header.selectedWorkspace = 'team';
    }
  });

  it('sends a typed turn to the header workspace and shows the answer large', async () => {
    assistantApi.streamAssistantTurn.mockImplementation(async ({ body, onEvent }) => {
      expect(body).toMatchObject({ message: 'what is new?', workspace: 'team', mode: 'personal', voice: false });
      onEvent({ type: 'run', run_id: 'r1' });
      onEvent({ type: 'token', token: 'Two tasks wait. ' });
      onEvent({ type: 'message', content: 'Two tasks wait.\n\n[Open them](/tasks)', run_id: 'r1' });
      onEvent({ type: 'done', run_id: 'r1' });
    });
    show();
    await screen.findByTestId('assistant-answer');
    fireEvent.change(screen.getByPlaceholderText('Or type here'), { target: { value: 'what is new?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(screen.getByTestId('assistant-answer')).toHaveTextContent('Two tasks wait.'));
    // A typed turn is not read aloud unless the page is in voice only mode.
    expect(assistantApi.speakAssistant).not.toHaveBeenCalled();
  });

  it('keeps room for the longest explanation of a way to listen, so the settings do not change height', async () => {
    assistantApi.getAssistant.mockResolvedValue({ data: LISTENS });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Voice settings' }));
    const shown = screen.getByTestId('assistant-listen-hint');
    // The three explanations lie in one cell; the two not chosen only take room.
    const cell = shown.parentElement;
    expect(cell.className).toContain('grid');
    expect(cell.children).toHaveLength(3);
    expect([...cell.children].filter((c) => c.className.includes('invisible'))).toHaveLength(2);
    expect(shown.className).not.toContain('invisible');
    const before = shown.textContent;
    fireEvent.click(screen.getByRole('radio', { name: 'Conversation' }));
    const now = screen.getByTestId('assistant-listen-hint');
    expect(now.textContent).not.toBe(before);
    expect(now.parentElement.children).toHaveLength(3);
  });

  it('sent away from the chat it stops listening, its mark rests and fades', async () => {
    assistantApi.getAssistant.mockResolvedValue({ data: LISTENS });
    const bridge = createAssistantBridge();
    const chat = { turn: vi.fn(), stop: vi.fn(() => Promise.resolve()) };
    const view = (leaving) => (
      <MemoryRouter initialEntries={['/chat/c1']}>
        <I18nProvider><Assistant embedded docked leaving={leaving} chat={chat} bridge={bridge} /></I18nProvider>
      </MemoryRouter>
    );
    const { rerender } = render(view(false));
    await waitFor(() => expect(bridge.get()?.listening).toBe(true));
    // It came in softly.
    expect(screen.getByTestId('assistant-stage').className).toContain('assistant-enter');
    rerender(view(true));
    await waitFor(() => expect(bridge.get()?.listening).toBe(false));
    const stage = screen.getByTestId('assistant-stage');
    expect(stage.className).toContain('assistant-leave');
    expect(stage.className).not.toContain('assistant-enter');
    expect(screen.getByTestId('assistant-state')).toHaveTextContent('');
  });

  it('in the Chat page draws its sound and settings buttons into the box, and Voice only there switches the box\'s field off', async () => {
    assistantApi.getAssistant.mockResolvedValue({ data: LISTENS });
    const bridge = createAssistantBridge();
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <I18nProvider><Assistant embedded bridge={bridge} controlsSlot={slot} /></I18nProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(bridge.get()?.ready).toBe(true));
    expect(bridge.get().voiceOnly).toBe(false);
    const inSlot = within(slot);
    // Its own thread: auto mode is its own switch here.
    expect(inSlot.getByTestId('assistant-auto-mode')).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(inSlot.getByRole('button', { name: 'Mute the voice' }));
    expect(inSlot.getByRole('button', { name: 'Turn the voice on' })).toHaveAttribute('aria-pressed', 'true');
    const gear = inSlot.getByRole('button', { name: 'Voice settings' });
    expect(gear.className).not.toContain('bg-indigo-600');
    fireEvent.click(gear);
    // The gear shows that its menu is open.
    expect(gear.className).toContain('bg-indigo-600');
    let panel = inSlot.getByTestId('assistant-settings');
    // It comes up from the foot, over the box and its own button, so it has a cross of its own;
    // and it has no way of listening to choose: that is the box's microphone.
    expect(panel.className).toContain('bottom-0');
    expect(within(panel).getByRole('heading', { name: 'Voice settings' })).toBeInTheDocument();
    fireEvent.click(within(panel).getByTestId('assistant-settings-close'));
    expect(inSlot.queryByTestId('assistant-settings')).toBeNull();
    fireEvent.click(gear);
    panel = inSlot.getByTestId('assistant-settings');
    // The settings stand before the sound.
    expect(gear.compareDocumentPosition(inSlot.getByTestId('assistant-mute')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(panel).queryByTestId('assistant-listen-mode')).toBeNull();
    fireEvent.click(within(panel).getByRole('checkbox', { name: /Voice only/ }));
    await waitFor(() => expect(bridge.get().voiceOnly).toBe(true));
    // The sound is the button beside the gear, not a setting here.
    expect(within(panel).queryByRole('checkbox', { name: /No sound/ })).toBeNull();
    // Push to talk: the open microphone closes, and the box's is pressed to speak.
    expect(bridge.get().listening).toBe(true);
    expect(bridge.get().pushToTalk).toBe(false);
    fireEvent.click(within(panel).getByRole('checkbox', { name: /Push to talk/ }));
    await waitFor(() => expect(bridge.get().pushToTalk).toBe(true));
    expect(bridge.get().listening).toBe(false);
    await act(async () => { bridge.get().startTalk(); });
    expect(bridge.get().talkActive()).toBe(true);
    await waitFor(() => expect(bridge.get().talking).toBe(true));
    // Nothing was heard: said under the mark, in the room kept for it, not by the box.
    assistantApi.transcribeRecording.mockResolvedValue({ text: '' });
    expect(screen.getByTestId('assistant-wrong')).toHaveTextContent('');
    await act(async () => { await bridge.get().endTalk(); });
    await waitFor(() => expect(screen.getByTestId('assistant-wrong')).toHaveTextContent('Nothing was heard'));
    expect(screen.getByTestId('assistant-wrong').previousElementSibling).toContainElement(screen.getByTestId('assistant-state'));
    expect(bridge.get().note).toBeUndefined();
    // Taken back: a conversation again.
    fireEvent.click(within(panel).getByRole('checkbox', { name: /Push to talk/ }));
    await waitFor(() => expect(bridge.get().listening).toBe(true));
    expect(bridge.get().pushToTalk).toBe(false);
    slot.remove();
  });

  it('with Push to talk the microphone stands in the mark\'s place over a begun chat, and the box\'s line has none', async () => {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ pushToTalk: true }));
    assistantApi.getAssistant.mockResolvedValue({ data: LISTENS });
    const bridge = createAssistantBridge();
    let endTurn;
    const chat = { turn: vi.fn(() => new Promise((done) => { endTurn = done; })), stop: vi.fn(() => Promise.resolve()) };
    render(
      <MemoryRouter initialEntries={['/chat/c1']}>
        <I18nProvider><Assistant embedded docked chat={chat} bridge={bridge} /></I18nProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(bridge.get()?.ready).toBe(true));
    // Nothing listens until it is pressed.
    expect(bridge.get()).toMatchObject({ pushToTalk: true, talkInMark: true, listening: false });
    expect(screen.queryByTestId('assistant-mark')).toBeNull();
    const talk = screen.getByTestId('assistant-talk');
    expect(talk).toHaveAttribute('data-state', 'idle');
    // A press starts the take, the next one sends what was said.
    fireEvent.pointerDown(talk);
    fireEvent.pointerUp(talk);
    await waitFor(() => expect(screen.getByTestId('assistant-talk')).toHaveAttribute('data-state', 'recording'));
    expect(recorder.start).toHaveBeenCalled();
    assistantApi.transcribeRecording.mockResolvedValue({ text: 'what is new?' });
    fireEvent.pointerDown(screen.getByTestId('assistant-talk'));
    await act(async () => { fireEvent.pointerUp(screen.getByTestId('assistant-talk')); });
    await waitFor(() => expect(chat.turn).toHaveBeenCalledTimes(1));
    expect(chat.turn.mock.calls[0][0].body).toMatchObject({ message: 'what is new?', voice: true });
    // While the assistant works the mark is back in that place, showing what it is doing.
    await waitFor(() => expect(screen.getByTestId('assistant-mark')).toBeInTheDocument());
    expect(screen.queryByTestId('assistant-talk')).toBeNull();
    expect(bridge.get().talkInMark).toBe(true);
    // Done: the microphone again.
    await act(async () => { endTurn(); });
    await waitFor(() => expect(screen.getByTestId('assistant-talk')).toHaveAttribute('data-state', 'idle'));
    expect(screen.queryByTestId('assistant-mark')).toBeNull();
  });

  it('the voice settings close on a click outside them or on Escape', async () => {
    show();
    const toggle = await screen.findByRole('button', { name: 'Voice settings' });
    fireEvent.click(toggle);
    const panel = screen.getByTestId('assistant-settings');
    // A click inside keeps the panel open.
    fireEvent.mouseDown(panel);
    expect(screen.getByTestId('assistant-settings')).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByTestId('assistant-answer'));
    expect(screen.queryByTestId('assistant-settings')).toBeNull();
    fireEvent.click(toggle);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('assistant-settings')).toBeNull();
  });

  it('in voice only mode there is no text field', async () => {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ voiceOnly: true }));
    assistantApi.getAssistant.mockResolvedValue({
      data: { ...META, voice: { ...META.voice, speech: { provider: 'openai', model: 'tts', voice: '', voices: ['nova'] } } },
    });
    show();
    await screen.findByTestId('assistant-page');
    expect(screen.queryByPlaceholderText('Or type here')).toBeNull();
  });

  const fromChat = () => render(
    <MemoryRouter initialEntries={[{ pathname: '/assistant', state: { talk: true } }]}>
      <I18nProvider><Assistant /></I18nProvider>
    </MemoryRouter>,
  );
  const LISTENS = { ...META, voice: { ...META.voice, transcription: { provider: 'openai', model: 'stt' } } };

  it('opened from the chat\'s voice assistant button it is voice only for the visit, and nothing listens yet', async () => {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ listen: 'conversation' }));
    assistantApi.getAssistant.mockResolvedValue({ data: LISTENS });
    fromChat();
    const start = await screen.findByRole('button', { name: 'Start a conversation' });
    expect(start).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByPlaceholderText('Or type here')).toBeNull();
    expect(ear.start).not.toHaveBeenCalled();
    // The saved setting is the person's own: the visit does not write it.
    expect(JSON.parse(localStorage.getItem(PREFS_KEY) || '{}').voiceOnly).not.toBe(true);
    // Its checkbox shows the visit's mode, and unticking it brings the field back.
    fireEvent.click(screen.getByRole('button', { name: 'Voice settings' }));
    const box = screen.getByRole('checkbox', { name: /Voice only/ });
    expect(box).toBeChecked();
    fireEvent.click(box);
    expect(await screen.findByPlaceholderText('Or type here')).toBeInTheDocument();
    // The conversation starts on the person's own press.
    fireEvent.click(screen.getByRole('button', { name: 'Start a conversation' }));
    await waitFor(() => expect(ear.start).toHaveBeenCalled());
  });

  it('opened from the chat with nothing that can listen it keeps the text field', async () => {
    recorder.supported = false;
    try {
      fromChat();
      expect(await screen.findByPlaceholderText('Or type here')).toBeInTheDocument();
    } finally {
      recorder.supported = true;
    }
  });

  it('inside the chat it is the mark, then the conversation, told through the chat\'s message box', async () => {
    // Saved for the page of its own: hold to talk, and the transcript beside it.
    localStorage.setItem(PREFS_KEY, JSON.stringify({ listen: 'hold', transcriptOpen: true }));
    assistantApi.getAssistant.mockResolvedValue({ data: LISTENS });
    assistantApi.streamAssistantTurn.mockImplementation(async ({ onEvent }) => {
      onEvent({ type: 'run', run_id: 'r1' });
      onEvent({ type: 'message', content: 'Two tasks wait.', run_id: 'r1' });
    });
    const bridge = createAssistantBridge();
    render(
      // What another page handed the Chat page is not this assistant's to read.
      <MemoryRouter initialEntries={[{ pathname: '/chat', state: { wake: { command: 'show the costs' } } }]}>
        <I18nProvider><Assistant embedded bridge={bridge} /></I18nProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(bridge.get()?.ready).toBe(true));
    // Only the mark at first: no button or switch of its own, no transcript.
    expect(screen.getByTestId('assistant-stage')).toBeInTheDocument();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByTestId('assistant-transcript')).toBeNull();
    expect(assistantApi.streamAssistantTurn).not.toHaveBeenCalled();
    // It listens as it opens: a conversation, whatever the page's own choice.
    await waitFor(() => expect(ear.start).toHaveBeenCalled());
    expect(bridge.get()).toMatchObject({ canListen: true, busy: false, listening: true, talked: false });
    expect(JSON.parse(localStorage.getItem(PREFS_KEY)).listen).toBe('hold');

    // A message written in the chat's box is a turn, with what its plus button put with it.
    await act(async () => {
      bridge.get().send('what is new?', {
        attachments: [{ filename: 'notes.txt', content: 'the launch is on Friday' }],
        references: [{ kind: 'task', id: '7', label: 'Ship 0.13' }],
        attached: ['notes.txt', 'Ship 0.13'],
      });
    });
    expect(assistantApi.streamAssistantTurn.mock.calls[0][0].body).toMatchObject({
      message: 'what is new?', voice: false,
      attachments: [{ filename: 'notes.txt', content: 'the launch is on Friday' }],
      references: [{ kind: 'task', id: '7', label: 'Ship 0.13' }],
    });
    // From the first line on it is the conversation, the mark at its end.
    const transcript = await screen.findByTestId('assistant-transcript');
    await waitFor(() => expect(transcript).toHaveTextContent('Two tasks wait.'));
    expect(transcript).toHaveTextContent('what is new?');
    expect(screen.getByTestId('assistant-attached')).toHaveTextContent('notes.txt');
    expect(screen.getByTestId('assistant-attached')).toHaveTextContent('Ship 0.13');
    expect(transcript).toContainElement(screen.getByTestId('assistant-mark'));
    expect(bridge.get().talked).toBe(true);

    // What is said goes as said, and is another line of it.
    await heard('and yesterday?');
    await waitFor(() => expect(assistantApi.streamAssistantTurn).toHaveBeenCalledTimes(2));
    expect(assistantApi.streamAssistantTurn.mock.calls[1][0].body).toMatchObject({ message: 'and yesterday?', voice: true });

    // What goes wrong is said under the mark, at the end of the conversation.
    assistantApi.streamAssistantTurn.mockImplementationOnce(async () => { throw new Error('The hub is not answering.'); });
    await act(async () => { bridge.get().send('again'); });
    await waitFor(() => expect(screen.getByTestId('assistant-wrong')).toHaveTextContent('The hub is not answering.'));

    // The box's microphone switches the listening off, and on again.
    act(() => { bridge.get().toggleListening(); });
    await waitFor(() => expect(bridge.get().listening).toBe(false));
    expect(ear.stop).toHaveBeenCalled();
    act(() => { bridge.get().toggleListening(); });
    await waitFor(() => expect(bridge.get().listening).toBe(true));
  });

  it('docked over a begun chat it is the mark alone, and its turn is that chat\'s, not its own thread\'s', async () => {
    assistantApi.getAssistant.mockResolvedValue({ data: LISTENS });
    const bridge = createAssistantBridge();
    // The Chat page's side (components/chat/send/assistantInChat.js).
    const chat = {
      turn: vi.fn(async ({ onEvent }) => {
        onEvent({ type: 'run', run_id: 'r1' });
        onEvent({ type: 'message', content: 'Two tasks wait.', run_id: 'r1' });
      }),
      stop: vi.fn(() => Promise.resolve()),
    };
    render(
      <MemoryRouter initialEntries={['/chat/c1']}>
        <I18nProvider><Assistant embedded docked chat={chat} bridge={bridge} /></I18nProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(bridge.get()?.ready).toBe(true));
    const stage = screen.getByTestId('assistant-stage');
    expect(stage).toContainElement(screen.getByTestId('assistant-mark'));
    expect(screen.queryByTestId('assistant-answer')).toBeNull();
    // Nothing went wrong, so nothing is said under the mark.
    expect(screen.queryByTestId('assistant-wrong')).toBeNull();
    expect(screen.queryByText('Assistant')).toBeNull();
    expect(screen.queryAllByRole('button')).toHaveLength(0);

    // Written in the box: the page sends it as the conversation's turn.
    await act(async () => { bridge.get().send('what is new?'); });
    expect(chat.turn).toHaveBeenCalledTimes(1);
    expect(chat.turn.mock.calls[0][0].body).toMatchObject({ message: 'what is new?', voice: false });
    // Said: the same way, marked as spoken.
    await heard('and yesterday?');
    await waitFor(() => expect(chat.turn).toHaveBeenCalledTimes(2));
    expect(chat.turn.mock.calls[1][0].body).toMatchObject({ message: 'and yesterday?', voice: true });
    // Nothing goes to the assistant's own thread, so no conversation of its own is made.
    expect(assistantApi.streamAssistantTurn).not.toHaveBeenCalled();
    expect(bridge.get().talked).toBe(true);

    // Nothing is drawn but the mark: the line and the answer are the chat's to show.
    expect(screen.queryByTestId('assistant-transcript')).toBeNull();
    expect(stage).not.toHaveTextContent('Two tasks wait.');
    expect(stage).not.toHaveTextContent('what is new?');

    // Stop stops the conversation's turn.
    let release;
    chat.turn.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await act(async () => { bridge.get().send('a long one'); });
    await waitFor(() => expect(bridge.get().busy).toBe(true));
    await act(async () => { bridge.get().stop(); });
    expect(chat.stop).toHaveBeenCalledTimes(1);
    expect(assistantApi.stopAssistant).not.toHaveBeenCalled();
    await act(async () => { release(); });
    await waitFor(() => expect(bridge.get().busy).toBe(false));
  });

  it('sends what the text field\'s plus button put with the message', async () => {
    assistantApi.streamAssistantTurn.mockImplementation(async ({ onEvent }) => {
      onEvent({ type: 'run', run_id: 'r1' });
      onEvent({ type: 'message', content: 'It says Friday.', run_id: 'r1' });
    });
    show();
    const field = await screen.findByPlaceholderText('Or type here');
    expect(await screen.findByTestId('composer-add')).not.toBeDisabled();
    const file = new File(['the launch is on Friday'], 'notes.txt', { type: 'text/plain' });
    file.text = () => Promise.resolve('the launch is on Friday');
    await act(async () => {
      fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [file] } });
    });
    expect(await screen.findByText('notes.txt')).toBeInTheDocument();
    fireEvent.change(field, { target: { value: 'what is in it?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(assistantApi.streamAssistantTurn).toHaveBeenCalledTimes(1));
    expect(assistantApi.streamAssistantTurn.mock.calls[0][0].body).toMatchObject({
      message: 'what is in it?',
      attachments: [{ filename: 'notes.txt', content: 'the launch is on Friday', store_to_workspace: false }],
    });
    // The box is empty again, and the transcript names the file under the person's line.
    await waitFor(() => expect(screen.queryByText('notes.txt')).toBeNull());
    if (!screen.queryByTestId('assistant-side')) fireEvent.click(screen.getByTestId('assistant-side-toggle'));
    expect(await screen.findByTestId('assistant-attached')).toHaveTextContent('notes.txt');
  });

  it('keeps how it listens in the settings, not under the button', async () => {
    assistantApi.getAssistant.mockResolvedValue({ data: LISTENS });
    show();
    await screen.findByRole('button', { name: 'Hold to talk' });
    expect(screen.queryByRole('radiogroup')).toBeNull();
    await pickListen('Conversation');
    expect(JSON.parse(localStorage.getItem(PREFS_KEY)).listen).toBe('conversation');
    expect(await screen.findByRole('button', { name: 'Start a conversation' })).toBeInTheDocument();
  });

  it('frames the microphone in amber in auto mode when the text field is hidden', async () => {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ voiceOnly: true, autoApprove: true }));
    show();
    await screen.findByTestId('assistant-page');
    const mic = document.querySelector('[data-tour="assistant-talk"]');
    expect(mic.className).toContain('outline-amber-400');
    fireEvent.click(screen.getByRole('switch'));
    expect(document.querySelector('[data-tour="assistant-talk"]').className).not.toContain('outline-amber-400');
  });

  it('keeps the microphone unframed in auto mode while the text field shows', async () => {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ autoApprove: true }));
    show();
    await screen.findByPlaceholderText('Or type here');
    expect(document.querySelector('[data-tour="assistant-talk"]').className).not.toContain('outline-amber-400');
  });

  it('says a refusal for the budget in words, not as a raw error', async () => {
    assistantApi.streamAssistantTurn.mockRejectedValue(
      new assistantApi.AssistantError(402, { code: 'budget', message: 'limit' }));
    show();
    fireEvent.change(await screen.findByPlaceholderText('Or type here'), { target: { value: 'run the team' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText(/spending limit is used up/)).toBeInTheDocument();
  });

  it('a spoken question is shown for correction, then its answer is read aloud from its run', async () => {
    assistantApi.getAssistant.mockResolvedValue({
      data: { ...META, voice: { max_seconds: 120, transcription: { provider: 'openai', model: 'stt' },
        speech: { provider: 'openai', model: 'tts', voice: '', voices: [] } } },
    });
    assistantApi.transcribeRecording.mockResolvedValue({ text: 'what is new?', consent: null });
    assistantApi.streamAssistantTurn.mockImplementation(async ({ body, onEvent }) => {
      expect(body.voice).toBe(true);
      onEvent({ type: 'run', run_id: 'r9' });
      onEvent({ type: 'token', token: 'Two tasks wait for you. ' });
      onEvent({ type: 'token', token: 'Both are due today.\n\n- one' });
      onEvent({ type: 'message', content: 'Two tasks wait for you. Both are due today.\n\n- one', run_id: 'r9' });
    });
    show();
    const talk = await screen.findByRole('button', { name: 'Hold to talk' });
    await waitFor(() => expect(talk).not.toBeDisabled());
    fireEvent.pointerDown(talk);
    await waitFor(() => expect(recorder.start).toHaveBeenCalled());
    fireEvent.pointerUp(talk);
    const field = await screen.findByDisplayValue('what is new?');
    expect(assistantApi.transcribeRecording).toHaveBeenCalledWith(expect.any(Blob), { mode: 'personal', workspace: 'team', language: 'en' });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(assistantApi.speakAssistant).toHaveBeenCalledTimes(2));
    expect(assistantApi.speakAssistant.mock.calls.map(([b]) => [b.run_id, b.text])).toEqual([
      ['r9', 'Two tasks wait for you.'], ['r9', 'Both are due today.'],
    ]);
  });

  it('the talk button turns into stop while a turn runs, and back after it', async () => {
    assistantApi.getAssistant.mockResolvedValue({
      data: { ...META, voice: { max_seconds: 120, transcription: { provider: 'openai', model: 'stt' }, speech: null } },
    });
    let releaseTurn;
    assistantApi.streamAssistantTurn.mockImplementation(async ({ onEvent }) => {
      onEvent({ type: 'run', run_id: 'r1' });
      await new Promise((r) => { releaseTurn = r; });
    });
    show();
    fireEvent.change(await screen.findByPlaceholderText('Or type here'), { target: { value: 'run the team' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    const stop = await screen.findByRole('button', { name: 'Stop' });
    expect(screen.queryByRole('button', { name: 'Hold to talk' })).toBeNull();
    fireEvent.click(stop);
    await waitFor(() => expect(assistantApi.stopAssistant).toHaveBeenCalledWith('personal'));
    releaseTurn();
    expect(await screen.findByRole('button', { name: 'Hold to talk' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });

  it('a spoken yes while a card waits answers the card instead of starting a turn', async () => {
    assistantApi.getAssistant.mockResolvedValue({
      data: { ...META, voice: { max_seconds: 120, transcription: { provider: 'openai', model: 'stt' }, speech: null } },
    });
    let releaseTurn;
    assistantApi.streamAssistantTurn
      .mockImplementationOnce(async ({ onEvent }) => {
        onEvent({ type: 'run', run_id: 'r1' });
        onEvent({ type: 'tool_approval', approval_id: 'a1', run_id: 'r1', tool: 'run_team_tool', status: 'pending', input: {} });
        await new Promise((r) => { releaseTurn = r; });
      })
      .mockImplementationOnce(async ({ body, onEvent }) => {
        expect(body).toMatchObject({ message: 'yes', voice: true });
        onEvent({ type: 'voice_answer', approval_id: 'a1', decision: 'approve', status: 'approved' });
      });
    assistantApi.transcribeRecording.mockResolvedValue({ text: 'yes', consent: 'approve' });
    show();
    fireEvent.change(await screen.findByPlaceholderText('Or type here'), { target: { value: 'run the team' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('run_team_tool', { exact: false });
    const talk = screen.getByRole('button', { name: 'Hold to talk' });
    fireEvent.pointerDown(talk);
    await waitFor(() => expect(recorder.start).toHaveBeenCalled());
    fireEvent.pointerUp(talk);
    await waitFor(() => expect(assistantApi.streamAssistantTurn).toHaveBeenCalledTimes(2));
    releaseTurn();
  });

  // ── hands-free ─────────────────────────────────────────────────────────────

  const STT_META = { ...META, voice: { max_seconds: 120, transcription: { provider: 'openai', model: 'stt' }, speech: null } };
  const heard = async (text) => {
    assistantApi.transcribeRecording.mockResolvedValueOnce({ text, consent: null });
    await act(async () => { ear.opts.onSegment({ blob: new Blob(['x'], { type: 'audio/wav' }), seconds: 1 }); });
  };

  it('a conversation listens after every answer until it is ended by voice', async () => {
    assistantApi.getAssistant.mockResolvedValue({ data: STT_META });
    assistantApi.streamAssistantTurn.mockImplementation(async ({ onEvent }) => {
      onEvent({ type: 'run', run_id: 'r1' });
      onEvent({ type: 'message', content: 'Two tasks.', run_id: 'r1' });
    });
    show();
    await pickListen('Conversation');
    expect(ear.start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Start a conversation' }));
    await waitFor(() => expect(ear.start).toHaveBeenCalled());
    expect(JSON.parse(localStorage.getItem(PREFS_KEY)).listen).toBe('conversation');

    await heard('what is new?');
    await waitFor(() => expect(assistantApi.streamAssistantTurn).toHaveBeenCalledTimes(1));
    expect(assistantApi.streamAssistantTurn.mock.calls[0][0].body).toMatchObject({ message: 'what is new?', voice: true });
    expect(assistantApi.transcribeRecording).toHaveBeenCalledWith(expect.any(Blob), expect.objectContaining({ purpose: 'command' }));
    await screen.findByRole('button', { name: 'End the conversation' });

    // Still listening after the answer: the next thing said is the next turn.
    await heard('and tomorrow?');
    await waitFor(() => expect(assistantApi.streamAssistantTurn).toHaveBeenCalledTimes(2));

    await heard('Goodbye.');
    expect(await screen.findByRole('button', { name: 'Start a conversation' })).toBeInTheDocument();
    expect(assistantApi.streamAssistantTurn).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(ear.stop).toHaveBeenCalled());
  });

  it('"stop" said while a turn runs stops it, even in hold mode once the microphone is allowed', async () => {
    ear.micAllowed.mockImplementation(() => Promise.resolve(true));
    assistantApi.getAssistant.mockResolvedValue({ data: STT_META });
    let releaseTurn;
    assistantApi.streamAssistantTurn.mockImplementation(async ({ onEvent }) => {
      onEvent({ type: 'run', run_id: 'r1' });
      await new Promise((r) => { releaseTurn = r; });
    });
    show();
    fireEvent.change(await screen.findByPlaceholderText('Or type here'), { target: { value: 'run the team' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Tap or say "stop"');
    await waitFor(() => expect(ear.start).toHaveBeenCalled());
    // Something longer is not a stop: the turn goes on.
    await heard('stop the nightly job instead');
    expect(assistantApi.stopAssistant).not.toHaveBeenCalled();
    await heard('Стоп!');
    await waitFor(() => expect(assistantApi.stopAssistant).toHaveBeenCalledWith('personal'));
    expect(screen.getByText('Stopped by voice.')).toBeInTheDocument();
    expect(assistantApi.transcribeRecording).toHaveBeenLastCalledWith(expect.any(Blob), expect.objectContaining({ purpose: 'monitor' }));
    releaseTurn();
  });

  it('the browser\'s interim words stop a turn before the sentence settles', async () => {
    ear.micAllowed.mockImplementation(() => Promise.resolve(true));
    let releaseTurn;
    assistantApi.streamAssistantTurn.mockImplementation(async ({ onEvent }) => {
      onEvent({ type: 'run', run_id: 'r1' });
      await new Promise((r) => { releaseTurn = r; });
    });
    assistantApi.getAssistant.mockResolvedValue({ data: STT_META });
    show();
    fireEvent.change(await screen.findByPlaceholderText('Or type here'), { target: { value: 'go' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(ear.start).toHaveBeenCalled());
    act(() => { ear.opts.onInterim('hör auf'); });
    await waitFor(() => expect(assistantApi.stopAssistant).toHaveBeenCalledTimes(1));
    // The same words settling a moment later are not a second stop.
    act(() => { ear.opts.onUtterance('hör auf'); });
    expect(assistantApi.stopAssistant).toHaveBeenCalledTimes(1);
    releaseTurn();
  });

  it('in wake mode only what follows the name is a turn', async () => {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ listen: 'wake' }));
    assistantApi.getAssistant.mockResolvedValue({ data: STT_META });
    assistantApi.streamAssistantTurn.mockImplementation(async ({ onEvent }) => {
      onEvent({ type: 'message', content: 'Nothing failed.' });
    });
    show();
    await screen.findByText('Say "assistant", or tap');
    await waitFor(() => expect(ear.start).toHaveBeenCalled());
    await heard('what failed today?');
    expect(assistantApi.transcribeRecording).toHaveBeenLastCalledWith(expect.any(Blob), expect.objectContaining({ purpose: 'wake' }));
    expect(assistantApi.streamAssistantTurn).not.toHaveBeenCalled();
    await heard('Assistant, what failed today?');
    await waitFor(() => expect(assistantApi.streamAssistantTurn).toHaveBeenCalledTimes(1));
    expect(assistantApi.streamAssistantTurn.mock.calls[0][0].body).toMatchObject({ message: 'what failed today?', voice: true });
  });

  it('the name alone wakes it, and the next thing said is the turn', async () => {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ listen: 'wake', wakePhrase: 'Привет хаб' }));
    assistantApi.getAssistant.mockResolvedValue({ data: STT_META });
    assistantApi.streamAssistantTurn.mockImplementation(async () => {});
    show();
    await screen.findByText('Say "Привет хаб", or tap');
    await waitFor(() => expect(ear.start).toHaveBeenCalled());
    await heard('Привет, хаб!');
    await waitFor(() => expect(screen.getByTestId('assistant-hint')).toHaveTextContent('Listening'));
    await heard('покажи расходы');
    await waitFor(() => expect(assistantApi.streamAssistantTurn).toHaveBeenCalledTimes(1));
    expect(assistantApi.streamAssistantTurn.mock.calls[0][0].body.message).toBe('покажи расходы');
  });

  it('a request said to another page arrives as this page\'s first turn', async () => {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ listen: 'wake' }));
    assistantApi.getAssistant.mockResolvedValue({ data: STT_META });
    assistantApi.streamAssistantTurn.mockImplementation(async () => {});
    render(
      <MemoryRouter initialEntries={[{ pathname: '/assistant', state: { wake: { command: 'show the costs' } } }]}>
        <I18nProvider><Assistant /></I18nProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(assistantApi.streamAssistantTurn).toHaveBeenCalledTimes(1));
    expect(assistantApi.streamAssistantTurn.mock.calls[0][0].body).toMatchObject({ message: 'show the costs', voice: true });
  });

  // ── the guided setup's hand over (docs/assistant.md "Guided setup") ─────────

  it('a text kickoff from the welcome window sends the hand-over message as a plain turn', async () => {
    assistantApi.streamAssistantTurn.mockImplementation(async ({ body, onEvent }) => {
      expect(body).toMatchObject({ message: 'Help me set up the hub, step by step.', voice: false });
      onEvent({ type: 'run', run_id: 'r1' });
      onEvent({ type: 'message', content: "Let's connect a model first.", run_id: 'r1' });
    });
    render(
      <MemoryRouter initialEntries={[{ pathname: '/assistant', state: { setup: { mode: 'text', kickoff: true } } }]}>
        <I18nProvider><Assistant /></I18nProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(assistantApi.streamAssistantTurn).toHaveBeenCalledTimes(1));
    await screen.findByText("Let's connect a model first.");
    // Text mode leaves the voice prefs alone: nothing is read aloud.
    expect(assistantApi.speakAssistant).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(PREFS_KEY) || '{}').listen).not.toBe('conversation');
  });

  it('a voice kickoff speaks the reply in hold mode, without marking the kickoff itself as spoken', async () => {
    assistantApi.getAssistant.mockResolvedValue({
      data: {
        ...META,
        voice: {
          max_seconds: 120, transcription: { provider: 'openai', model: 'stt' },
          speech: { provider: 'openai', model: 'tts', voice: '', voices: [] },
        },
      },
    });
    assistantApi.streamAssistantTurn.mockImplementation(async ({ body, onEvent }) => {
      expect(body).toMatchObject({ message: 'Help me set up the hub, step by step.', voice: false });
      onEvent({ type: 'run', run_id: 'r1' });
      // A beat, as a real network reply would take: enough for the speaker's
      // own "does the hub have a voice" effect to settle before it is asked
      // to say anything (see useSpeaker's `useBrowser` effect).
      await new Promise((r) => setTimeout(r, 20));
      onEvent({ type: 'message', content: "Let's connect a model first.", run_id: 'r1' });
    });
    render(
      <MemoryRouter initialEntries={[{ pathname: '/assistant', state: { setup: { mode: 'voice', kickoff: true } } }]}>
        <I18nProvider><Assistant /></I18nProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(assistantApi.streamAssistantTurn).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(assistantApi.speakAssistant).toHaveBeenCalledWith(
      expect.objectContaining({ run_id: 'r1', text: "Let's connect a model first." }), expect.anything(),
    ));
    expect(JSON.parse(localStorage.getItem(PREFS_KEY)).listen).toBe('hold');
    fireEvent.click(screen.getByRole('button', { name: 'Voice settings' }));
    expect(screen.getByRole('radio', { name: 'Hold to talk' })).toHaveAttribute('aria-checked', 'true');
    expect(ear.start).not.toHaveBeenCalled();
  });
});

// A phone (lib/phone.js): the button that listens is at the foot of the page,
// over the text field when there is one, with no line of text under it.
describe('the Assistant page on a phone', () => {
  beforeEach(() => {
    const real = window.matchMedia;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({ ...real(query), matches: query === PHONE_QUERY }));
    localStorage.removeItem(PREFS_KEY);
    Object.values(assistantApi).forEach((fn) => fn?.mockReset?.());
    Object.values(setupGuideApi).forEach((fn) => fn?.mockReset?.());
    assistantApi.getAssistant.mockResolvedValue({ data: META });
    setupGuideApi.getSetupGuide.mockResolvedValue({ data: INACTIVE_GUIDE });
    ear.micAllowed.mockImplementation(() => Promise.resolve(false));
  });

  it('has the button at the foot over the text field, and under the answer no more', async () => {
    show();
    const answer = await screen.findByTestId('assistant-answer');
    const controls = screen.getByTestId('assistant-controls');
    const field = screen.getByTestId('assistant-composer');
    expect(controls).toContainElement(screen.getByRole('button', { name: 'Hold to talk' }));
    expect(answer.parentElement).not.toContainElement(controls);
    // The button, then the field under it.
    expect(controls.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // No line on how to use it: only a screen reader gets it.
    expect(screen.getByTestId('assistant-hint').className).toContain('sr-only');
  });

  it('with the text field switched off has the button alone at the foot', async () => {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ voiceOnly: true }));
    show();
    await screen.findByTestId('assistant-answer');
    expect(screen.queryByTestId('assistant-composer')).toBeNull();
    const controls = screen.getByTestId('assistant-controls');
    expect(controls.nextElementSibling).toBeNull();
  });

  it('says what is missing under the hint, and keeps it there while it says what went wrong over the button', async () => {
    assistantApi.getAssistant.mockResolvedValue({
      data: { ...META, voice: { ...META.voice, transcription: { provider: 'openai', model: 'stt' } } },
    });
    assistantApi.transcribeRecording.mockResolvedValue({ data: { text: '' } });
    show();
    const note = await screen.findByTestId('assistant-no-speech-model');
    // Under the hint, in the column.
    expect(screen.getByTestId('assistant-answer')).toContainElement(note);
    expect(screen.queryByTestId('assistant-notes')).toBeNull();
    // Nothing was heard: hung over the button, where it moves nothing, and the model's note stays.
    const talk = screen.getByRole('button', { name: 'Hold to talk' });
    await waitFor(() => expect(talk).not.toBeDisabled());
    fireEvent.pointerDown(talk);
    await waitFor(() => expect(recorder.start).toHaveBeenCalled());
    fireEvent.pointerUp(talk);
    const notes = await screen.findByTestId('assistant-notes');
    expect(notes).toHaveTextContent('Nothing was heard');
    expect(notes.className).toContain('absolute');
    expect(screen.getByTestId('assistant-controls')).toContainElement(notes);
    expect(screen.getByTestId('assistant-no-speech-model')).toBeInTheDocument();
  });

  it('names no Space, which a phone has not, and asks for anything at all', async () => {
    assistantApi.getAssistant.mockResolvedValue({
      data: { ...META, voice: { ...META.voice, transcription: { provider: 'openai', model: 'stt' } } },
    });
    show();
    const answer = await screen.findByTestId('assistant-answer');
    expect(answer).toHaveTextContent('Hold the button and ask anything.');
    expect(screen.getByTestId('assistant-hint')).toHaveTextContent('Hold to talk');
    expect(screen.getByTestId('assistant-hint')).not.toHaveTextContent('Space');
    fireEvent.click(screen.getByRole('button', { name: 'Voice settings' }));
    expect(screen.getByTestId('assistant-listen-hint')).toHaveTextContent('Hold the button while you speak.');
  });
});

