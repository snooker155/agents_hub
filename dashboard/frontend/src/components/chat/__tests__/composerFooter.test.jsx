import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider, useI18n } from '../../../i18n';

vi.mock('../../../api/toolApprovals', () => ({
  decideToolApproval: vi.fn(), listRunApprovals: () => Promise.resolve({ data: { approvals: [] } }),
}));
const pickerProps = [];
vi.mock('../../ContextEntityPicker', () => ({ default: (props) => { pickerProps.push(props); return null; } }));

import ChatComposer from '../ChatComposer';
import { ChatPageContext } from '../context';
import { useChatSteering } from '../useChatSteering';
import { PHONE_QUERY } from '../../../lib/phone';
import { createAssistantBridge } from '../../assistant/assistantBridge';

// What stands under the Chat page's message box. On a wide screen: the auto
// mode switch at the left and how full the model's context is at the right,
// with a line on how to type between them. On a phone the box has no
// footer: both are in the plus button's menu, which is the chat's settings
// there as well as what attaches, and a tight context puts a dot on the plus.

function Page({ extra = {} }) {
  const { t } = useI18n();
  const base = {
    addReferences: () => {}, attachMenuOpen: false, attachmentError: '', commandMenuIndex: 0,
    commandMenuOpen: false, commandSuggestions: [], composerPlaceholder: 'Message', contextKinds: [],
    contextUsage: null, currentConnectorBinding: null, fileInputRef: { current: null },
    handleKeyDown: vi.fn(), hasTarget: true, input: '', loading: false, onPickFiles: () => {},
    pendingAttachments: [], pendingReferences: [], pickerKind: null, removeAttachment: () => {},
    removeReference: () => {}, resizeTextarea: () => {}, selectCommand: vi.fn(),
    selectedProject: '', selectedWorkspace: 'ws', sendAsBot: () => {}, sendMessage: vi.fn(),
    setAttachMenuOpen: vi.fn(), setCommandMenuIndex: () => {}, setCommandMenuOpen: () => {},
    setInput: () => {}, setPickerKind: () => {}, stopGeneration: vi.fn(), t, telegramError: '',
    connectorReplyAllowed: false, telegramSending: false, textareaRef: { current: null },
    toggleAttachmentStore: () => {}, targetMode: 'agent', currentConvId: 'c1',
    conversations: [{ id: 'c1', messages: [] }], currentConv: { id: 'c1', messages: [] },
    setConversations: vi.fn(), autoMode: { on: false, allowed: true, toggle: vi.fn(), setOn: vi.fn() },
    ...extra,
  };
  const steering = useChatSteering(base);
  return (
    <ChatPageContext.Provider value={{ ...base, steering }}>
      <ChatComposer />
    </ChatPageContext.Provider>
  );
}

const show = (extra) => {
  render(<MemoryRouter><I18nProvider><Page extra={extra} /></I18nProvider></MemoryRouter>);
  return extra;
};

const HALF = { used: 50000, window: 100000, overflow: false };
const TIGHT = { used: 75000, window: 100000, overflow: false };
const FULL = { used: 95000, window: 100000, overflow: false };

describe('under the box on a wide screen', () => {
  beforeEach(() => { window.localStorage.clear(); });

  it('closes the records\' window for good, with no menu to go back to', () => {
    show({ pickerKind: 'task', setPickerKind: vi.fn(), contextKinds: [{ kind: 'task', icon: 'T', noun: 'task' }] });
    expect(pickerProps.at(-1).onCancel).toBeNull();
  });

  it('keeps the placeholder, and the plus holds only what attaches, in a column over the button', () => {
    show({ attachMenuOpen: true, selectableAgents: [{ id: 'main', name: 'Main agent' }], selectedAgent: 'main' });
    expect(screen.getByPlaceholderText('Message')).toBeInTheDocument();
    expect(screen.getByTestId('composer-add-menu').className).toContain('w-60');
    expect(screen.queryByTestId('composer-pick-target')).toBeNull();
    // The mode and the view are in the page's bar there.
    expect(screen.queryByTestId('composer-choice-mode')).toBeNull();
    expect(screen.queryByTestId('composer-pick-view')).toBeNull();
  });

  it('turns the plus into a cross while its menu is open', () => {
    show({});
    expect(screen.getByTestId('composer-add').querySelector('.lucide-plus')).not.toBeNull();
    expect(screen.queryByTestId('composer-add-close')).toBeNull();
  });

  it('shows the cross in the plus\'s place with the menu open', () => {
    show({ attachMenuOpen: true });
    expect(screen.getByTestId('composer-add')).toContainElement(screen.getByTestId('composer-add-close'));
    expect(screen.getByTestId('composer-add').querySelector('.lucide-plus')).toBeNull();
  });

  it('has the auto mode switch and the context meter, and a line on how to type between them', () => {
    show({ contextUsage: HALF });
    const box = screen.getByTestId('composer-box');
    expect(within(box).getByTestId('auto-mode-toggle')).toBeInTheDocument();
    expect(within(box).getByTestId('context-meter')).toHaveTextContent('50%');
    expect(box).toHaveTextContent('Type / for commands');
    expect(screen.queryByTestId('composer-add-mark')).toBeNull();
  });
});

// The assistant's own buttons (sound, its settings): it draws them itself,
// into an element this box hands to the page.
describe('the assistant\'s buttons in the box', () => {
  beforeEach(() => { window.localStorage.clear(); });
  const withAssistant = (over = {}) => {
    const bridge = createAssistantBridge();
    bridge.set({
      ready: true, canListen: true, busy: false, speaking: false, stopping: false, autoOn: false,
      listening: true, opening: false, talked: false, note: '', voiceOnly: false,
      send: vi.fn(), stop: vi.fn(), toggleListening: vi.fn(), ...over,
    });
    return show({ assistantOpen: true, assistantBridge: bridge, setAssistantSlot: vi.fn(), closeAssistant: vi.fn(), input: 'left over' });
  };

  it('are in the box\'s line on a wide screen, before the microphone, in an element handed to the page', () => {
    const page = withAssistant();
    const box = screen.getByTestId('composer-box');
    const row = within(box).getByTestId('composer-assistant-controls');
    expect(page.setAssistantSlot).toHaveBeenCalledWith(row);
    expect(screen.queryByTestId('composer-assistant-line')).toBeNull();
    // After the text, before the microphone, as large as the box's buttons.
    const field = within(box).getByRole('textbox');
    expect(field.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row.compareDocumentPosition(within(box).getByTestId('composer-assistant-mic')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row.className).toContain('!h-8');
    // The line on how to type is the chat's: not while the box is the assistant's.
    expect(box).not.toHaveTextContent('for commands');
    // Something is written (`withAssistant` leaves text in the box): Send stands where the cross does.
    expect(within(box).getByTestId('composer-assistant-send')).toBeInTheDocument();
    expect(screen.queryByTestId('composer-assistant-close')).toBeNull();
    // No band of shade across the conversation there: that is a phone's.
    expect(screen.getByTestId('chat-composer-frame').className).not.toContain('chat-composer-fade-high');
  });

  it('has the cross after the text, and Send in its place once something is written', () => {
    const bridge = createAssistantBridge();
    bridge.set({
      ready: true, canListen: true, busy: false, speaking: false, stopping: false, autoOn: false,
      listening: true, opening: false, talked: false, voiceOnly: false,
      send: vi.fn(), stop: vi.fn(), toggleListening: vi.fn(),
    });
    const { unmount } = render(
      <MemoryRouter><I18nProvider><Page extra={{ assistantOpen: true, assistantBridge: bridge, input: '' }} /></I18nProvider></MemoryRouter>,
    );
    expect(screen.queryByTestId('composer-assistant-send')).toBeNull();
    expect(screen.getByTestId('composer-assistant-close')).toBeInTheDocument();
    unmount();
    show({ assistantOpen: true, assistantBridge: bridge, input: 'what failed?' });
    expect(screen.getByTestId('composer-assistant-send')).not.toBeDisabled();
    expect(screen.queryByTestId('composer-assistant-close')).toBeNull();
  });

  it('with the text field switched off the line holds the microphone and the cross too', () => {
    withAssistant({ voiceOnly: true });
    const line = screen.getByTestId('composer-assistant-line');
    expect(screen.getByTestId('composer-assistant-bar')).toContainElement(line);
    expect(within(line).getByTestId('composer-assistant-controls')).toBeInTheDocument();
    expect(within(line).getByTestId('composer-assistant-mic')).toBeInTheDocument();
    expect(within(line).getByTestId('composer-assistant-close')).toBeInTheDocument();
  });

  it('with Push to talk the microphone is a larger button that is pressed to speak, a click to start and a click to send', () => {
    const talk = { active: false };
    const asks = {
      startTalk: vi.fn(() => { talk.active = true; }), endTalk: vi.fn(() => { talk.active = false; }),
      talkActive: () => talk.active,
    };
    withAssistant({ pushToTalk: true, talking: false, transcribing: false, ...asks });
    expect(screen.queryByTestId('composer-assistant-mic')).toBeNull();
    const button = screen.getByTestId('composer-assistant-talk');
    expect(button.className).toContain('w-12');
    // A short press starts the take and leaves it going.
    fireEvent.pointerDown(button);
    fireEvent.pointerUp(button);
    expect(asks.startTalk).toHaveBeenCalledTimes(1);
    expect(asks.endTalk).not.toHaveBeenCalled();
    // The next one ends it: what was said goes to the assistant.
    fireEvent.pointerDown(button);
    fireEvent.pointerUp(button);
    expect(asks.endTalk).toHaveBeenCalledTimes(1);
    expect(asks.startTalk).toHaveBeenCalledTimes(1);
  });

  it('stand on their own when the text field is switched off: no box, no field, nothing to attach, the microphone and the cross', () => {
    const page = withAssistant({ voiceOnly: true });
    expect(screen.queryByTestId('composer-box')).toBeNull();
    const bar = within(screen.getByTestId('composer-assistant-bar'));
    expect(bar.getByTestId('composer-assistant-controls')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByTestId('composer-add')).toBeNull();
    expect(bar.getByTestId('composer-assistant-mic')).toBeInTheDocument();
    // What was typed before is not sent with no field to see it in: the cross stays.
    expect(bar.queryByTestId('composer-assistant-send')).toBeNull();
    fireEvent.click(bar.getByTestId('composer-assistant-close'));
    expect(page.closeAssistant).toHaveBeenCalledTimes(1);
  });

  it('moves nothing for the assistant\'s mark, and gives the transcript room to scroll into up to over it', () => {
    // As the browser would lay it out: the frame 120 px tall, the mark's top 108 px above it.
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ height: 120 }));
    const top = vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function offsetTop() {
      return this.dataset?.testid === 'chat-assistant-dock' ? -108 : 0;
    });
    const tall = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function offsetHeight() {
      return this.dataset?.testid === 'chat-assistant-dock' ? 124 : 0;
    });
    const bridge = createAssistantBridge();
    bridge.set({
      ready: true, canListen: true, busy: false, speaking: false, stopping: false, autoOn: false,
      listening: true, opening: false, talked: false, voiceOnly: false,
      send: vi.fn(), stop: vi.fn(), toggleListening: vi.fn(),
    });
    const page = (extra) => (
      <MemoryRouter><I18nProvider><div data-testid="column"><Page extra={extra} /></div></I18nProvider></MemoryRouter>
    );
    const { rerender } = render(page({}));
    const room = (name) => screen.getByTestId('column').style.getPropertyValue(name);
    // The chat's own box: the frame, nothing kept ahead for an assistant that is not there.
    expect(room('--chat-composer-height')).toBe('120px');
    expect(room('--chat-mark-room')).toBe('0px');
    expect(room('--chat-fade-height')).toBe('0px');
    rerender(page({ assistantOpen: true, assistantBridge: bridge, assistantDock: <div />, setAssistantSlot: vi.fn() }));
    // There: what is kept for the box is as it was, so nothing moves; the mark's top is 108 px
    // over the frame, and 116 px more can be scrolled into, which clears it.
    expect(room('--chat-composer-height')).toBe('120px');
    expect(room('--chat-mark-room')).toBe('116px');
    expect(room('--chat-fade-height')).toBe('116px');
    // Over the box, inside the box's wrap.
    expect(screen.getByTestId('chat-assistant-dock').className).toContain('bottom-full');
    expect(screen.getByTestId('composer-box-wrap')).toContainElement(screen.getByTestId('chat-assistant-dock'));
    // With no text field the mark is down in the buttons' line.
    bridge.set({ ...bridge.get(), voiceOnly: true });
    rerender(page({ assistantOpen: true, assistantBridge: bridge, assistantDock: <div />, setAssistantSlot: vi.fn() }));
    expect(screen.getByTestId('chat-assistant-dock').className).toContain('bottom-1.5');
    // Gone: the chat's own again.
    rerender(page({}));
    expect(room('--chat-composer-height')).toBe('120px');
    expect(room('--chat-mark-room')).toBe('0px');
    rect.mockRestore(); top.mockRestore(); tall.mockRestore();
  });

  it('does not push the conversation up for the line that says the microphone is listening', () => {
    // The frame is 152 px tall while that line (32 px) is in it, 120 without.
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ height: 152 }));
    const tall = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function offsetHeight() {
      return this.dataset?.testid === 'composer-voice-status' ? 32 : 0;
    });
    const page = (extra) => (
      <MemoryRouter><I18nProvider><div data-testid="column"><Page extra={extra} /></div></I18nProvider></MemoryRouter>
    );
    const { rerender } = render(page({}));
    const kept = () => screen.getByTestId('column').style.getPropertyValue('--chat-composer-height');
    expect(kept()).toBe('152px');
    // The line appears (as VoiceStatus draws it): the room kept is the frame's without it.
    const line = document.createElement('div');
    line.dataset.testid = 'composer-voice-status';
    screen.getByTestId('composer-box').prepend(line);
    rerender(page({ input: 'x' }));
    expect(kept()).toBe('120px');
    line.remove();
    rect.mockRestore(); tall.mockRestore();
  });

  it('sent away with the box switched off, its buttons fade out in the box\'s place, and the box comes in softly once they are gone', () => {
    const bridge = createAssistantBridge();
    bridge.set({
      ready: true, canListen: true, busy: false, speaking: false, stopping: false, autoOn: false,
      listening: false, opening: false, talked: false, voiceOnly: true,
      send: vi.fn(), stop: vi.fn(), toggleListening: vi.fn(),
    });
    const page = (extra) => (
      <MemoryRouter><I18nProvider><Page extra={{ assistantBridge: bridge, setAssistantSlot: vi.fn(), ...extra }} /></I18nProvider></MemoryRouter>
    );
    const { rerender } = render(page({ assistantOpen: true, assistantDock: <div /> }));
    expect(screen.queryByTestId('composer-box')).toBeNull();
    expect(screen.getByTestId('composer-assistant-line').parentElement.className).not.toContain('assistant-leave-fade');
    // Leaving: the buttons are still there, going out with the mark; no box yet.
    rerender(page({ assistantOpen: false, assistantLeaving: true, assistantDock: <div /> }));
    expect(screen.queryByTestId('composer-box')).toBeNull();
    const line = screen.getByTestId('composer-assistant-line');
    expect(line.parentElement.className).toContain('assistant-leave-fade');
    expect(within(line).getByTestId('composer-assistant-controls')).toBeInTheDocument();
    expect(within(line).getByTestId('composer-assistant-close')).toBeInTheDocument();
    // Gone: the chat's box, coming in softly.
    bridge.set(null);
    rerender(page({ assistantOpen: false, assistantLeaving: false }));
    expect(screen.queryByTestId('composer-assistant-line')).toBeNull();
    expect(screen.getByTestId('composer-box')).toBeInTheDocument();
    expect(screen.getByTestId('composer-box-wrap').className).toContain('composer-appear');
  });

  it('sent away with the box in place, the box is the chat\'s at once and the assistant\'s buttons fade out in it', () => {
    const bridge = createAssistantBridge();
    bridge.set({
      ready: true, canListen: true, busy: false, speaking: false, stopping: false, autoOn: false,
      listening: false, opening: false, talked: false, voiceOnly: false,
      send: vi.fn(), stop: vi.fn(), toggleListening: vi.fn(),
    });
    show({ assistantBridge: bridge, assistantOpen: false, assistantLeaving: true, assistantDock: <div />, setAssistantSlot: vi.fn() });
    // The chat's own buttons are back in the box.
    const box = within(screen.getByTestId('composer-box'));
    expect(box.getByTestId('composer-assistant')).toBeInTheDocument();
    expect(screen.getByTestId('composer-box-wrap').className).not.toContain('composer-appear');
    expect(box.getByTestId('composer-assistant-controls').className).toContain('assistant-leave-fade');
  });

  it('are not there without the assistant', () => {
    show({});
    expect(screen.queryByTestId('composer-assistant-controls')).toBeNull();
  });
});

describe('on a phone', () => {
  // The phone's media query answers yes (lib/phone.js); everything else as jsdom has it.
  const real = window.matchMedia;
  beforeEach(() => {
    window.localStorage.clear();
    window.matchMedia = (query) => ({ ...real(query), matches: query === PHONE_QUERY });
  });
  afterEach(() => { window.matchMedia = real; });

  it('has nothing under the box: auto mode and the context are in the plus button\'s menu', () => {
    show({ contextUsage: HALF, attachMenuOpen: true });
    const box = screen.getByTestId('composer-box');
    expect(within(box).queryByTestId('auto-mode-toggle')).toBeNull();
    expect(within(box).queryByTestId('context-meter')).toBeNull();
    const menu = within(screen.getByTestId('composer-add-menu'));
    // What attaches, then the chat's settings.
    expect(menu.getByText('Attach files')).toBeInTheDocument();
    // Set off by a rule; the sheet's heading names all of it, so nothing is named here again.
    expect(menu.getByTestId('composer-add-rule')).toBeInTheDocument();
    expect(menu.queryByText('Settings')).toBeNull();
    expect(menu.getByTestId('composer-setting-auto-mode')).toHaveAttribute('role', 'switch');
    expect(menu.getByTestId('composer-add-info')).toHaveTextContent('50k/100k · 50%');
    // The plus says it holds more than what attaches, and is quiet while there is room.
    expect(screen.getByTestId('composer-add')).toHaveAttribute('title', 'Add to the message, settings');
    expect(screen.queryByTestId('composer-add-mark')).toBeNull();
  });

  it('marks the plus once the context is tight, and offers to clear the chat from the menu', () => {
    const page = show({
      contextUsage: TIGHT, attachMenuOpen: true, setAttachMenuOpen: vi.fn(), selectCommand: vi.fn(),
    });
    expect(screen.getByTestId('composer-add-mark').className).toContain('bg-amber-500');
    fireEvent.click(within(screen.getByTestId('composer-add-info')).getByRole('button'));
    // The menu closes and the chat is cleared, as `/clear` does.
    expect(page.setAttachMenuOpen).toHaveBeenCalledWith(false);
    expect(page.selectCommand).toHaveBeenCalledWith({ name: '/clear' });
  });

  it('marks it red when the context is nearly or wholly used up', () => {
    show({ contextUsage: FULL });
    expect(screen.getByTestId('composer-add-mark').className).toContain('bg-red-500');
  });

  it('switches the kind of who answers across the menu, and opens the view as a list with a line on each', () => {
    const page = show({
      autoMode: null, attachMenuOpen: true, setAttachMenuOpen: vi.fn(),
      targetMode: 'agent', setTargetMode: vi.fn(), viewMode: 'chat', setViewMode: vi.fn(),
      selectableAgents: [{ id: 'main', name: 'Main agent' }], selectedAgent: 'main',
    });
    expect(screen.getByTestId('composer-add')).toHaveAttribute('title', 'Add to the message, settings');
    const menu = screen.getByTestId('composer-add-menu');
    // The kind: one switch as wide as the menu, named by what it offers, with no caption.
    const mode = screen.getByRole('radiogroup', { name: 'Who answers' });
    expect(mode).toBe(within(menu).getByTestId('composer-choice-mode'));
    expect(menu).not.toHaveTextContent('Who answers');
    const kinds = within(mode).getAllByRole('radio');
    expect(kinds.map((b) => [b.textContent, b.getAttribute('aria-checked')])).toEqual([
      ['Agent', 'true'], ['Flow', 'false'], ['Team', 'false'],
    ]);
    kinds.forEach((b) => expect(b.className).toContain('flex-1'));
    fireEvent.click(within(mode).getByRole('radio', { name: 'Team' }));
    expect(page.setTargetMode).toHaveBeenCalledWith('team');
    expect(page.setAttachMenuOpen).not.toHaveBeenCalled();

    // Under it the rows: the one that answers, then the view, which is no switch.
    const order = [...menu.querySelectorAll('[data-testid^="composer-choice-"], [data-testid^="composer-pick-"]')]
      .map((el) => el.dataset.testid);
    expect(order).toEqual(['composer-choice-mode', 'composer-pick-target', 'composer-pick-view']);
    const view = within(menu).getByTestId('composer-pick-view');
    expect(view).toHaveTextContent('View');
    expect(view).toHaveTextContent('Chat');
    fireEvent.click(view);
    const views = within(screen.getByTestId('composer-add-picker'));
    expect(views.getAllByRole('menuitemradio').map((el) => el.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    expect(views.getByRole('menuitemradio', { name: /Chat/ })).toHaveTextContent('Messages only');
    expect(views.getByRole('menuitemradio', { name: /Build/ })).toHaveTextContent('The whole transcript');
    fireEvent.click(views.getByRole('menuitemradio', { name: /Build/ }));
    expect(page.setViewMode).toHaveBeenCalledWith('build');
    expect(page.setAttachMenuOpen).not.toHaveBeenCalled();
    expect(screen.queryByTestId('composer-add-info')).toBeNull();
  });

  it('picks who answers under its kind: the agent, named whole, its list in the menu\'s place', () => {
    const LONG = 'Software Engineering Agent for the very long running refactorings';
    const page = show({
      attachMenuOpen: true, targetMode: 'agent', selectedAgent: 'swe',
      selectableAgents: [{ id: 'main', name: 'Main agent' }, { id: 'swe', name: LONG }],
      setSelectedAgent: vi.fn(), setConversations: vi.fn(),
    });
    const menu = screen.getByTestId('composer-add-menu');
    const target = within(menu).getByTestId('composer-pick-target');
    expect(target).toHaveTextContent('Agent');
    expect(target).toHaveTextContent(LONG);
    fireEvent.click(target);
    // The agents' own list, as the top bar has it on a wide screen: a search,
    // the kinds, each agent with its tools, the one picked marked.
    const list = within(screen.getByTestId('composer-add-picker'));
    expect(list.getByTestId('agent-picker-panel')).toBeInTheDocument();
    expect(list.getByRole('textbox', { name: 'Search agents' })).toBeInTheDocument();
    expect(list.getByRole('button', { name: /All/ })).toBeInTheDocument();
    expect(list.getByRole('option', { name: new RegExp(LONG) })).toHaveAttribute('aria-selected', 'true');
    // No button of its own: the row that opened it is the sheet's.
    expect(list.queryByTestId('agent-picker')).toBeNull();
    fireEvent.click(list.getByRole('option', { name: /Main agent/ }));
    expect(page.setSelectedAgent).toHaveBeenCalledWith('main');
    // Picked, the sheet is back.
    expect(screen.getByTestId('composer-add-menu')).toBeInTheDocument();
    // The open conversation follows the pick, as from the top bar.
    const written = page.setConversations.mock.calls[0][0]([{ id: 'c1', agent_id: 'swe' }, { id: 'c2', agent_id: 'swe' }]);
    expect(written).toEqual([{ id: 'c1', agent_id: 'main' }, { id: 'c2', agent_id: 'swe' }]);
  });

  it('names the flow or the team there when that is the kind', () => {
    show({ attachMenuOpen: true, targetMode: 'flow', flows: [{ id: 'f1', name: 'Review' }], selectedFlow: 'f1' });
    expect(screen.getByTestId('composer-pick-target')).toHaveTextContent('Review');
    cleanup();
    show({ attachMenuOpen: true, targetMode: 'team', teams: [{ team_id: 't1', name: 'Launch crew' }], selectedTeam: '' });
    expect(screen.getByTestId('composer-pick-target')).toHaveTextContent('Select team');
  });

  it('picks the project in the plus button\'s menu, its name shown whole and its list as tall as the menu', () => {
    const LONG = 'The customer portal and everything that was ever bolted on to it';
    const page = show({
      attachMenuOpen: true, setAttachMenuOpen: vi.fn(), setSelectedProject: vi.fn(),
      selectableAgents: [{ id: 'main', name: 'Main agent' }], selectedAgent: 'main',
      projects: [{ id: 'p1', name: 'Site' }, { id: 'p2', name: LONG }], selectedProject: 'p2',
    });
    // The menu is a sheet up from the foot of the screen, over the box: as wide
    // as the screen, past the box's own margins, with a rule above that is seen
    // against the messages and a cross of its own, the plus being under it.
    const menu = screen.getByTestId('composer-add-menu');
    expect(menu.className).toContain('-left-3 -right-3');
    expect(menu.className).toContain('-bottom-3');
    expect(menu.className).toContain('border-t-2');
    expect(within(menu).getByTestId('composer-add-title')).toHaveTextContent('Session');
    fireEvent.click(within(menu).getByTestId('composer-add-dismiss'));
    expect(page.setAttachMenuOpen).toHaveBeenCalledWith(false);
    const project = within(menu).getByTestId('composer-pick-project');
    expect(project).toHaveTextContent('Project');
    expect(project).toHaveTextContent(LONG);

    // Its list takes the menu's place, the one picked marked, and is as tall
    // as the menu was (jsdom lays nothing out, so a height is given here).
    Object.defineProperty(menu, 'offsetHeight', { configurable: true, value: 420 });
    fireEvent.click(project);
    expect(screen.getByTestId('composer-add-picker').style.height).toBe('420px');
    expect(screen.queryByTestId('composer-add-menu')).toBeNull();
    const list = within(screen.getByTestId('composer-add-picker'));
    expect(list.getByRole('menuitemradio', { name: LONG })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(list.getByRole('menuitemradio', { name: 'No project' }));
    expect(page.setSelectedProject).toHaveBeenCalledWith('');
    // Back at the menu.
    expect(screen.getByTestId('composer-add-menu')).toBeInTheDocument();
  });

  it('switching to flows takes the first flow there is, so the box and what attaches stay open', () => {
    const page = show({
      attachMenuOpen: true, targetMode: 'agent', setTargetMode: vi.fn(), setSelectedFlow: vi.fn(),
      flows: [{ id: 'f1', name: 'Review' }, { id: 'f2', name: 'Deploy' }], selectedFlow: '',
    });
    fireEvent.click(within(screen.getByTestId('composer-choice-mode')).getByRole('radio', { name: 'Flow' }));
    expect(page.setTargetMode).toHaveBeenCalledWith('flow');
    expect(page.setSelectedFlow).toHaveBeenCalledWith('f1');
  });

  it('with a flow already picked leaves it, and with none to pick says why nothing attaches', () => {
    const kept = show({
      attachMenuOpen: true, targetMode: 'agent', setTargetMode: vi.fn(), setSelectedFlow: vi.fn(),
      flows: [{ id: 'f1', name: 'Review' }, { id: 'f2', name: 'Deploy' }], selectedFlow: 'f2',
    });
    fireEvent.click(within(screen.getByTestId('composer-choice-mode')).getByRole('radio', { name: 'Flow' }));
    expect(kept.setSelectedFlow).not.toHaveBeenCalled();
    cleanup();
    // Flows are the mode, there is none: the box is closed (no target), and it is
    // written over the buttons that attach, which take no press at all.
    show({ attachMenuOpen: true, targetMode: 'flow', hasTarget: false, flows: [], selectedFlow: '' });
    const row = screen.getByTestId('composer-add-attach');
    expect(within(row).getByTestId('composer-attach-note')).toHaveTextContent('No flows defined');
    const files = screen.getByTestId('composer-attach-files');
    expect(files).toBeDisabled();
    expect(files.className).toContain('disabled:pointer-events-none');
    cleanup();
    // The same for teams; and a box closed for another reason (a turn runs) says nothing there.
    show({ attachMenuOpen: true, targetMode: 'team', hasTarget: false, teams: [], selectedTeam: '' });
    expect(screen.getByTestId('composer-attach-note')).toHaveTextContent('No teams defined');
    cleanup();
    show({ attachMenuOpen: true, loading: true });
    expect(screen.getByTestId('composer-attach-files')).toBeDisabled();
    expect(screen.queryByTestId('composer-attach-note')).toBeNull();
  });

  it('attaches from three buttons across the top of the menu, with no list of the hub\'s kinds', () => {
    const page = show({
      attachMenuOpen: true, setAttachMenuOpen: vi.fn(), setPickerKind: vi.fn(),
      contextKinds: [{ kind: 'task', icon: 'T', noun: 'task' }, { kind: 'scenario', icon: 'S', noun: 'scenario' }],
    });
    const row = within(screen.getByTestId('composer-add-attach'));
    expect(row.getAllByRole('button').map((b) => b.dataset.testid)).toEqual([
      'composer-attach-files', 'composer-attach-workspace', 'composer-attach-hub',
    ]);
    // The kinds are picked in the records' window, not listed here as well.
    const menu = within(screen.getByTestId('composer-add-menu'));
    expect(menu.queryByText('Task')).toBeNull();
    expect(menu.queryByText('Scenario')).toBeNull();
    fireEvent.click(row.getByTestId('composer-attach-hub'));
    expect(page.setAttachMenuOpen).toHaveBeenCalledWith(false);
    expect(page.setPickerKind).toHaveBeenCalledWith('task');
  });

  it('goes back to the plus menu when the records\' window is left with nothing picked, and not when something is added', () => {
    const page = show({
      pickerKind: 'task', setPickerKind: vi.fn(), setAttachMenuOpen: vi.fn(), addReferences: vi.fn(),
      contextKinds: [{ kind: 'task', icon: 'T', noun: 'task' }],
    });
    // The picker is mocked in this file: what the composer hands it is read off the mock.
    const given = pickerProps.at(-1);
    given.onCancel();
    expect(page.setPickerKind).toHaveBeenCalledWith(null);
    expect(page.setAttachMenuOpen).toHaveBeenCalledWith(true);
    page.setAttachMenuOpen.mockClear();
    given.onClose();
    expect(page.setAttachMenuOpen).not.toHaveBeenCalled();
  });

  it('with the assistant called into a begun conversation keeps the conversation\'s switch and meter in the menu', () => {
    const bridge = createAssistantBridge();
    bridge.set({
      ready: true, canListen: true, busy: false, speaking: false, stopping: false, autoOn: false,
      listening: false, opening: false, talked: false,
      send: vi.fn(), stop: vi.fn(), toggleListening: vi.fn(),
    });
    show({
      contextUsage: HALF, attachMenuOpen: true, assistantOpen: true, assistantBridge: bridge,
      assistantDock: <div data-testid="dock" />, closeAssistant: vi.fn(),
      selectableAgents: [{ id: 'main', name: 'Main agent' }], selectedAgent: 'main',
    });
    // The mark stands over the box, as on a wide screen.
    expect(screen.getByTestId('chat-composer-frame')).toContainElement(screen.getByTestId('dock'));
    const menu = within(screen.getByTestId('composer-add-menu'));
    expect(menu.getByTestId('composer-setting-auto-mode')).toHaveAttribute('role', 'switch');
    expect(menu.getByTestId('composer-add-info')).toHaveTextContent('50k/100k · 50%');
    // Who answers is the Assistant while it is there: nothing to pick.
    expect(menu.queryByTestId('composer-pick-target')).toBeNull();
  });

  it('rises from the foot of the screen as it opens, and not again on the way back from a list', () => {
    show({ attachMenuOpen: true, selectableAgents: [{ id: 'main', name: 'Main agent' }], selectedAgent: 'main' });
    expect(screen.getByTestId('composer-add-menu').className).toContain('sheet-rise');
    fireEvent.click(screen.getByTestId('composer-pick-target'));
    fireEvent.click(screen.getByTestId('composer-add-back'));
    expect(screen.getByTestId('composer-add-menu').className).not.toContain('sheet-rise');
  });

  it('has the assistant\'s own buttons in a line over the box, one at each end; the microphone and the cross stay in the box', () => {
    const bridge = createAssistantBridge();
    bridge.set({
      ready: true, canListen: true, busy: false, speaking: false, stopping: false, autoOn: false,
      listening: true, opening: false, talked: false, voiceOnly: false,
      send: vi.fn(), stop: vi.fn(), toggleListening: vi.fn(),
    });
    const page = show({ assistantOpen: true, assistantBridge: bridge, setAssistantSlot: vi.fn(), closeAssistant: vi.fn() });
    const box = screen.getByTestId('composer-box');
    const line = screen.getByTestId('composer-assistant-line');
    expect(box).not.toContainElement(line);
    expect(line.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const row = within(line).getByTestId('composer-assistant-controls');
    expect(row.className).toContain('justify-between');
    expect(page.setAssistantSlot).toHaveBeenCalledWith(row);
    expect(within(box).getByTestId('composer-assistant-mic')).toBeInTheDocument();
    expect(within(box).getByTestId('composer-assistant-close')).toBeInTheDocument();
    expect(within(line).queryByTestId('composer-assistant-close')).toBeNull();
  });

  it('has no placeholder in the box, only its label', () => {
    show({});
    const box = screen.getByLabelText('Message');
    expect(box.tagName).toBe('TEXTAREA');
    expect(box).toHaveAttribute('placeholder', '');
  });
});
