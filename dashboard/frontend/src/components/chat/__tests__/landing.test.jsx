import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

import { I18nProvider, useI18n } from '../../../i18n';

vi.mock('../../../api', () => ({
  getAgentExamples: () => Promise.resolve({ data: { examples: ['Find the failed tasks'] } }),
  getFlowExamples: () => Promise.resolve({ data: { examples: [] } }),
}));
vi.mock('../../../api/toolApprovals', () => ({
  decideToolApproval: vi.fn(), listRunApprovals: () => Promise.resolve({ data: { approvals: [] } }),
}));
vi.mock('../../ContextMeter', () => ({ default: () => null }));
vi.mock('../../ContextEntityPicker', () => ({ default: () => null }));
// The chat's own dictation: there, so the tests can tell it from the assistant's ear.
const dictation = vi.hoisted(() => ({ available: true, talking: false, transcribing: false, level: 0, start: vi.fn(), end: vi.fn(), cancel: vi.fn(), active: () => false }));
vi.mock('../useChatVoice', () => ({ default: () => dictation }));

import ChatComposer from '../ChatComposer';
import ChatMessageList from '../ChatMessageList';
import { ChatPageContext } from '../context';
import { useChatSteering } from '../useChatSteering';
import { createAssistantBridge } from '../../assistant/assistantBridge';

// An empty conversation on a wide screen is the landing (`landing` in
// pages/Chat.jsx): who the message goes to above the box, the box in the
// page's flow, the examples under it (the page puts them there). Elsewhere
// (a phone) the box stays over the foot of the conversation and the heading
// and the examples are one column in the transcript's scroller.

function Page({ extra = {} }) {
  const { t } = useI18n();
  const base = {
    addReferences: () => {}, agentName: 'Front desk', attachMenuOpen: false, attachmentError: '', commandMenuIndex: 0,
    commandMenuOpen: false, commandSuggestions: [], composerPlaceholder: 'Message', contextKinds: [],
    contextUsage: null, currentConnectorBinding: null, fileInputRef: { current: null },
    handleKeyDown: vi.fn(), hasTarget: true, input: '', loading: false, onPickFiles: () => {},
    pendingAttachments: [], pendingReferences: [], pickerKind: null, removeAttachment: () => {},
    removeReference: () => {}, resizeTextarea: () => {}, selectCommand: () => {}, selectedAgent: 'front',
    selectedProject: '', selectedWorkspace: 'ws', sendAsBot: () => {}, sendMessage: vi.fn(),
    setAttachMenuOpen: () => {}, setCommandMenuIndex: () => {}, setCommandMenuOpen: () => {},
    setInput: () => {}, setPickerKind: () => {}, stopGeneration: vi.fn(), t, telegramError: '',
    connectorReplyAllowed: false, telegramSending: false, textareaRef: { current: null },
    toggleAttachmentStore: () => {}, targetMode: 'agent', currentConvId: null,
    conversations: [], currentConv: null, setConversations: vi.fn(), autoMode: null,
    renderedMessages: [], messages: [], liveMessages: [], agents: [], flows: [], teams: [],
    artifacts: {}, runTimelineByRunId: {}, viewMode: 'chat', ...extra,
  };
  const steering = useChatSteering(base);
  return (
    <ChatPageContext.Provider value={{ ...base, steering }}>
      <ChatMessageList />
      <ChatComposer />
    </ChatPageContext.Provider>
  );
}

const show = (extra) => render(<MemoryRouter><I18nProvider><Page extra={extra} /></I18nProvider></MemoryRouter>);

describe('an empty conversation', () => {
  it('on the landing has the heading above the box and the box in the flow', async () => {
    show({ landing: true });
    const heading = screen.getByTestId('chat-landing-heading');
    expect(heading).toHaveTextContent('Front desk');
    const frame = screen.getByTestId('chat-composer-frame');
    expect(frame.className).not.toContain('absolute');
    // The heading comes before the box, and the examples are not in the list:
    // the page puts them under the box.
    expect(heading.compareDocumentPosition(frame) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await Promise.resolve();
    expect(screen.queryByText('Find the failed tasks')).toBeNull();
  });

  it('on the landing hangs the command list over the box without moving it', () => {
    show({
      landing: true, input: '/', commandMenuOpen: true,
      commandSuggestions: [{ name: '/help', description: 'Show the commands' }],
    });
    const menu = screen.getByText('/help').closest('.absolute');
    expect(menu).not.toBeNull();
    expect(menu.className).toContain('bottom-full');
    expect(screen.getByTestId('chat-composer-frame').contains(menu)).toBe(true);
  });

  it('elsewhere keeps the box over the foot and the heading with the examples in the transcript', async () => {
    show({ landing: false });
    expect(screen.queryByTestId('chat-landing-heading')).toBeNull();
    expect(screen.getByText('Front desk')).toBeInTheDocument();
    expect(await screen.findByText('Find the failed tasks')).toBeInTheDocument();
    expect(screen.getByTestId('chat-composer-frame').className).toContain('absolute');
  });
});

// What is still being read is not drawn as empty (`convReading` and
// `targetPending` in pages/Chat.jsx): opening a chat by its address showed an
// empty chat with a nameless agent, then with the default one, then with the
// chat's own, and only then the chat.
describe('a conversation still being read', () => {
  it('shows the loader in the transcript, and neither the heading nor the examples', async () => {
    show({ landing: false, convReading: true, currentConvId: 'c1' });
    expect(screen.getByTestId('chat-reading')).toBeInTheDocument();
    expect(screen.queryByText('Front desk')).toBeNull();
    await Promise.resolve();
    expect(screen.queryByText('Find the failed tasks')).toBeNull();
  });

  it('keeps the heading\'s place blank until it is known who the chat is with', () => {
    show({ landing: true, targetPending: true });
    expect(screen.getByTestId('chat-landing-heading').className).toContain('invisible');
    expect(screen.queryByTestId('chat-reading')).toBeNull();
  });

  it('is the heading again once it is known', () => {
    show({ landing: true, targetPending: false });
    expect(screen.getByTestId('chat-landing-heading').className).not.toContain('invisible');
  });
});

describe('a conversation with the Assistant', () => {
  const conv = {
    id: 'a1', origin: 'assistant', messages: [{ id: 'u1', role: 'user', content: 'hello' }],
    assistant_thread: { mode: 'personal', active: true },
  };

  it('is continued with the assistant the page opens, not by leaving for its page', () => {
    const openAssistant = vi.fn();
    show({ currentConv: conv, currentConvId: 'a1', messages: conv.messages, renderedMessages: conv.messages, openAssistant });
    const go = screen.getByTestId('assistant-thread-continue');
    expect(go.tagName).toBe('BUTTON');
    fireEvent.click(go);
    expect(openAssistant).toHaveBeenCalledTimes(1);
  });
});

// The assistant inside the page (`assistantOpen`): the landing with its mark
// in the heading's place until something is said, then its conversation in
// the transcript's place with the box at the foot; and the box writing to it
// over the bridge (assistantBridge.js) instead of to the chat, its
// microphone a switch for the assistant's listening.
describe('the voice assistant in the page', () => {
  const assistant = (over = {}) => {
    const bridge = createAssistantBridge();
    const asks = { send: vi.fn(), stop: vi.fn(), toggleListening: vi.fn() };
    bridge.set({
      ready: true, canListen: true, busy: false, speaking: false, stopping: false, autoOn: false,
      listening: true, opening: false, talked: false, note: '', ...asks, ...over,
    });
    return { bridge, asks };
  };
  const open = (bridge, extra = {}) => show({
    landing: true, assistantOpen: true, assistantBridge: bridge, assistantStage: <div data-testid="stage" />,
    autoMode: { on: false, allowed: true, toggle: vi.fn(), setOn: vi.fn() }, ...extra,
  });

  it('stands where the agent was, with the plus button and none of the chat\'s switches in the box', () => {
    const { bridge } = assistant();
    open(bridge);
    expect(screen.getByTestId('chat-landing-heading')).toContainElement(screen.getByTestId('stage'));
    expect(screen.queryByText('Front desk')).toBeNull();
    expect(screen.getByPlaceholderText('Message the assistant…')).toBeInTheDocument();
    expect(screen.getByTestId('composer-add')).not.toBeDisabled();
    expect(screen.queryByTestId('auto-mode-toggle')).toBeNull();
    expect(screen.queryByTestId('composer-assistant')).toBeNull();
  });

  it('once something was said is its conversation in the transcript\'s place, the box at the foot', () => {
    const { bridge } = assistant({ talked: true });
    open(bridge, { landing: false });
    expect(screen.queryByTestId('chat-landing-heading')).toBeNull();
    expect(screen.getByTestId('chat-assistant-conversation')).toContainElement(screen.getByTestId('stage'));
    expect(screen.getByTestId('chat-composer-frame').className).toContain('absolute');
  });

  it('over a conversation already begun stands on the box and leaves the conversation in place', () => {
    const { bridge } = assistant();
    const said = [{ id: 'u1', role: 'user', content: 'what failed today?' }];
    open(bridge, {
      landing: false, assistantStage: null, assistantDock: <div data-testid="dock" />,
      currentConvId: 'c1', messages: said, renderedMessages: said,
    });
    expect(screen.getByTestId('chat-composer-frame')).toContainElement(screen.getByTestId('dock'));
    expect(screen.getByTestId('chat-composer-frame').className).toContain('absolute');
    expect(screen.queryByTestId('chat-landing-heading')).toBeNull();
    expect(screen.queryByTestId('chat-assistant-conversation')).toBeNull();
    // The conversation is still there, and shown.
    expect(screen.getByText('what failed today?').closest('.hidden')).toBeNull();
    // The box is the assistant's all the same.
    expect(screen.getByPlaceholderText('Message the assistant…')).toBeInTheDocument();
    // And keeps its footer, the conversation's own, so nothing moves: auto mode stays where it was.
    expect(screen.getByTestId('auto-mode-toggle')).toBeInTheDocument();
    expect(screen.queryByTestId('composer-alert')).toBeNull();
  });

  it('says nothing of what went wrong: the assistant says that itself, under its mark', () => {
    const { bridge } = assistant();
    const said = [{ id: 'u1', role: 'user', content: 'what failed today?' }];
    open(bridge, {
      landing: false, assistantStage: null, assistantDock: <div data-testid="dock" />,
      currentConvId: 'c1', messages: said, renderedMessages: said,
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('auto-mode-toggle')).toBeInTheDocument();
  });

  it('has a cross in the assistant button\'s place that goes back to the chat', () => {
    const { bridge } = assistant();
    const closeAssistant = vi.fn();
    open(bridge, { closeAssistant });
    fireEvent.click(screen.getByRole('button', { name: 'Back to the chat' }));
    expect(closeAssistant).toHaveBeenCalledTimes(1);
  });

  it('sends what is written to the assistant, not to the chat', () => {
    const { bridge, asks } = assistant();
    const setInput = vi.fn();
    const sendMessage = vi.fn();
    const handleKeyDown = vi.fn();
    const clearPending = vi.fn();
    open(bridge, { input: 'what failed today?', setInput, sendMessage, handleKeyDown, clearPending });
    fireEvent.keyDown(screen.getByPlaceholderText('Message the assistant…'), { key: 'Enter' });
    expect(asks.send).toHaveBeenCalledWith('what failed today?', { attachments: [], references: [], attached: [] });
    expect(setInput).toHaveBeenCalledWith('');
    expect(clearPending).toHaveBeenCalledTimes(1);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(handleKeyDown).not.toHaveBeenCalled();
    // With text in the box the cross gives way to Send.
    expect(screen.queryByTestId('composer-assistant-close')).toBeNull();
    fireEvent.click(screen.getByTestId('composer-assistant-send'));
    expect(asks.send).toHaveBeenCalledTimes(2);
  });

  it('sends what the plus button put with the message along with it', () => {
    const { bridge, asks } = assistant();
    open(bridge, {
      input: 'what is in it?',
      pendingAttachments: [{ id: 'a1', filename: 'notes.txt', content: 'the launch is on Friday', size: 23 }],
      pendingReferences: [{ kind: 'task', id: '7', label: 'Ship 0.13' }],
    });
    fireEvent.click(screen.getByTestId('composer-assistant-send'));
    expect(asks.send).toHaveBeenCalledWith('what is in it?', {
      attachments: [{ filename: 'notes.txt', content: 'the launch is on Friday', store_to_workspace: false }],
      references: [{ kind: 'task', id: '7', label: 'Ship 0.13' }],
      attached: ['notes.txt', 'Ship 0.13'],
    });
  });

  it('has the microphone as a switch for the assistant\'s listening, on as it opens', () => {
    const { bridge, asks } = assistant();
    const { unmount } = open(bridge);
    const mic = screen.getByRole('switch', { name: 'Switch the microphone off' });
    expect(mic).toHaveAttribute('aria-checked', 'true');
    // A plain button while it is on; red only when it is off.
    expect(mic.className).toContain('bg-gray-100');
    expect(mic.className).not.toContain('red');
    expect(mic.style.boxShadow).toBe('');
    fireEvent.click(mic);
    expect(asks.toggleListening).toHaveBeenCalledTimes(1);
    // The chat's own dictation and its recording strip are not part of this.
    expect(screen.queryByTestId('composer-mic')).toBeNull();
    expect(dictation.start).not.toHaveBeenCalled();
    unmount();
    const off = assistant({ listening: false });
    open(off.bridge);
    const muted = screen.getByRole('switch', { name: /Switch the microphone on/ });
    expect(muted).toHaveAttribute('aria-checked', 'false');
    expect(muted.className).toContain('bg-red-100');
  });

  it('shows Stop while it works, beside the microphone, and keeps the way back', () => {
    const { bridge, asks } = assistant({ busy: true });
    open(bridge, { input: 'and then?' });
    expect(screen.getByTestId('composer-assistant-mic')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('composer-assistant-stop'));
    expect(asks.stop).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('composer-assistant-close')).toBeInTheDocument();
    expect(screen.getByTestId('composer-add')).toBeDisabled();
    // Enter does not start a second turn over the one that runs.
    fireEvent.keyDown(screen.getByPlaceholderText('Message the assistant…'), { key: 'Enter' });
    expect(asks.send).not.toHaveBeenCalled();
  });

  it('has no hint under the line', () => {
    const { bridge } = assistant();
    open(bridge);
    expect(screen.queryByTestId('composer-alert')).toBeNull();
    expect(screen.getByTestId('composer-box')).not.toHaveTextContent('Enter');
  });

  it('has no microphone where nothing can listen, only the text', () => {
    const { bridge } = assistant({ canListen: false, listening: false });
    open(bridge);
    expect(screen.queryByTestId('composer-assistant-mic')).toBeNull();
    expect(screen.getByPlaceholderText('Message the assistant…')).not.toBeDisabled();
  });
});
