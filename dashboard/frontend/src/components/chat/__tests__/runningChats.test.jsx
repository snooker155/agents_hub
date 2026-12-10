import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const getRunningChats = vi.fn();
const searchChats = vi.fn();
vi.mock('../../../api', () => ({
  getRunningChats: (...a) => getRunningChats(...a), searchChats: (...a) => searchChats(...a),
}));

vi.mock('../../phoneNav', () => ({ openAppMenu: vi.fn() }));

import { openAppMenu } from '../../phoneNav';
import { useRunningChats } from '../useRunningChats';
import ChatSidebar from '../ChatSidebar';
import { ChatPageContext } from '../context';
import { StreamContext } from '../../stream';

const handlers = new Map();
const refetchers = new Set();
const streamValue = {
  on: (channel, fn) => { handlers.set(channel, fn); return () => handlers.delete(channel); },
  onRefetch: (fn) => { refetchers.add(fn); return () => refetchers.delete(fn); },
  acquireChannel: () => () => {},
  clientId: 'tab',
};
const wrapper = ({ children }) => <StreamContext.Provider value={streamValue}>{children}</StreamContext.Provider>;

// The list marks every conversation being answered, whoever started the turn.

describe('useRunningChats', () => {
  beforeEach(() => { vi.clearAllMocks(); handlers.clear(); refetchers.clear(); });

  it('asks on mount and again when a turn starts or ends', async () => {
    vi.useFakeTimers();
    try {
      getRunningChats.mockResolvedValueOnce({ data: { conversations: ['a'] } });
      const { result } = renderHook(() => useRunningChats(), { wrapper });
      await act(async () => { await Promise.resolve(); });
      expect([...result.current]).toEqual(['a']);

      getRunningChats.mockResolvedValueOnce({ data: { conversations: ['a', 'b'] } });
      act(() => handlers.get('app')({ type: 'chat_turns.changed' }));
      await act(async () => { vi.advanceTimersByTime(350); await Promise.resolve(); });
      expect([...result.current].sort()).toEqual(['a', 'b']);

      getRunningChats.mockResolvedValueOnce({ data: { conversations: [] } });
      act(() => [...refetchers][0]());
      await act(async () => { await Promise.resolve(); });
      expect(result.current.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ChatSidebar', () => {
  it('marks a conversation another tab is answering', async () => {
    const page = {
      currentConvId: 'a', deleteConversation: vi.fn(), flows: [], listOpen: false, navigate: vi.fn(),
      newConversation: vi.fn(), projects: [], setListOpen: vi.fn(), selectableAgents: [],
      selectedWorkspace: 'default', setConversations: vi.fn(), setSelectedAgent: vi.fn(),
      setSelectedFlow: vi.fn(), setSelectedProject: vi.fn(), setSelectedTeam: vi.fn(),
      setTargetMode: vi.fn(), syncError: false, t: (k) => k, teams: [],
      turns: { a: {} }, runningChats: new Set(['b']),
      visibleConversations: [
        { id: 'a', title: 'mine' }, { id: 'b', title: 'elsewhere' }, { id: 'c', title: 'idle' },
      ],
      visibleConnectorBindings: [],
    };
    render(<ChatPageContext.Provider value={page}><ChatSidebar /></ChatPageContext.Provider>);
    await waitFor(() => expect(screen.getAllByTestId('chat-conv-running')).toHaveLength(2));
    const rows = screen.getAllByRole('button').filter((el) => el.tagName === 'DIV');
    const marked = rows.filter((row) => row.querySelector('[data-testid="chat-conv-running"]'));
    expect(marked.map((row) => row.textContent)).toEqual([
      expect.stringContaining('mine'), expect.stringContaining('elsewhere'),
    ]);
    // The spinner stands where the menu button is: a running chat has none.
    expect(marked.every((row) => !row.querySelector('[data-testid="chat-conv-menu"]'))).toBe(true);
    expect(rows.find((row) => row.textContent.includes('idle')).querySelector('[data-testid="chat-conv-menu"]')).not.toBeNull();
    // New chat and the search: over the list on a wide screen. On a phone, where the
    // list is a drawer, New chat alone is at its foot, in the middle, and the search
    // is in the drawer's heading (shown there only).
    const actions = screen.getByTestId('chat-list-actions');
    expect(actions).toContainElement(screen.getByTestId('chat-search-open'));
    expect(screen.getByTestId('chat-search-open').className).toContain('max-sm:hidden');
    expect(actions.className).toContain('max-sm:order-last');
    expect(actions.className).toContain('max-sm:justify-center');
    expect(screen.getByTestId('chat-new').className).toContain('max-sm:flex-none');
  });

  it('on a phone heads the drawer with the menu\'s button, the page\'s title and the search', () => {
    const setListOpen = vi.fn();
    const page = {
      currentConvId: 'a', deleteConversation: vi.fn(), flows: [], listOpen: true, navigate: vi.fn(),
      newConversation: vi.fn(), projects: [], setListOpen, selectableAgents: [],
      selectedWorkspace: 'default', setConversations: vi.fn(), setSelectedAgent: vi.fn(),
      setSelectedFlow: vi.fn(), setSelectedProject: vi.fn(), setSelectedTeam: vi.fn(),
      setTargetMode: vi.fn(), syncError: false, t: (k) => k, teams: [], turns: {}, runningChats: new Set(),
      visibleConversations: [{ id: 'a', title: 'mine' }], visibleConnectorBindings: [],
    };
    render(<ChatPageContext.Provider value={page}><ChatSidebar /></ChatPageContext.Provider>);
    const heading = screen.getByTestId('chat-list-heading');
    // For a phone alone: a wide screen has the page's bar for all of it.
    expect(heading.className).toContain('sm:hidden');
    expect(within(heading).getByRole('heading')).toHaveTextContent('chat.chat');
    // The menu's button opens the menu over the drawer, which stays open under it.
    fireEvent.click(within(heading).getByTestId('chat-list-menu'));
    expect(openAppMenu).toHaveBeenCalledTimes(1);
    expect(setListOpen).not.toHaveBeenCalled();
    // The drawer itself is always there on a narrow screen, slid out of sight while closed.
    const list = screen.getByTestId('chat-list');
    expect(list).toHaveAttribute('data-open', 'true');
    expect(list.className).toContain('max-sm:transition-transform');
    expect(list.className).toContain('max-sm:translate-x-0');
    // The search opens the same window as on a wide screen.
    fireEvent.click(within(heading).getByTestId('chat-search-open-phone'));
    expect(screen.getByTestId('chat-search-modal')).toBeInTheDocument();
  });

  it('gives a conversation with the Assistant the row menu of any chat, without the move and without a badge', () => {
    const deleteConversation = vi.fn();
    const page = {
      currentConvId: 'a', deleteConversation, flows: [], listOpen: false, navigate: vi.fn(),
      newConversation: vi.fn(), projects: [{ id: 'p1', name: 'Site' }], setListOpen: vi.fn(), selectableAgents: [],
      selectedWorkspace: 'default', setConversations: vi.fn(), setSelectedAgent: vi.fn(),
      setSelectedFlow: vi.fn(), setSelectedProject: vi.fn(), setSelectedTeam: vi.fn(),
      setTargetMode: vi.fn(), syncError: false, t: (k) => k, teams: [], turns: {}, runningChats: new Set(),
      renameConversation: vi.fn(), moveConversation: vi.fn(),
      visibleConversations: [
        { id: 'a', title: 'plain', workspace: 'default' },
        { id: 'assistant~user-local~s1', title: 'with the assistant', origin: 'assistant', workspace: 'default',
          assistant_thread: { mode: 'personal', session_id: 's1', active: true } },
      ],
      visibleConnectorBindings: [],
    };
    render(<ChatPageContext.Provider value={page}><ChatSidebar /></ChatPageContext.Provider>);
    const rows = screen.getAllByRole('button').filter((el) => el.tagName === 'DIV');
    const row = rows.find((el) => el.textContent.includes('with the assistant'));
    expect(screen.queryByTestId('assistant-thread-badge')).toBeNull();
    fireEvent.click(row.querySelector('[data-testid="chat-conv-menu"]'));
    const menu = within(screen.getByTestId('chat-row-menu'));
    const items = menu.getAllByRole('menuitem').map((el) => el.textContent);
    // Rename and delete; it is no project's, so there is nowhere to move it.
    expect(items).toEqual(['common.rename', 'chat.delete']);
    fireEvent.click(menu.getByText('chat.delete'));
    expect(deleteConversation).toHaveBeenCalledWith('assistant~user-local~s1', expect.anything());
    // A plain chat of the same list still moves between the projects.
    fireEvent.click(rows.find((el) => el.textContent.includes('plain')).querySelector('[data-testid="chat-conv-menu"]'));
    expect(within(screen.getByTestId('chat-row-menu')).getAllByRole('menuitem').map((el) => el.textContent))
      .toEqual(['common.rename', 'chat.rowMenu.move', 'chat.delete']);
  });

  it('stops a running chat from its row without opening it', () => {
    const stopConversation = vi.fn();
    const navigate = vi.fn();
    const page = {
      currentConvId: 'a', deleteConversation: vi.fn(), flows: [], listOpen: false, navigate,
      newConversation: vi.fn(), projects: [], setListOpen: vi.fn(), selectableAgents: [],
      selectedWorkspace: 'default', setConversations: vi.fn(), setSelectedAgent: vi.fn(),
      setSelectedFlow: vi.fn(), setSelectedProject: vi.fn(), setSelectedTeam: vi.fn(),
      setTargetMode: vi.fn(), syncError: false, t: (k) => k, teams: [],
      turns: {}, runningChats: new Set(['b']), stopConversation,
      visibleConversations: [{ id: 'b', title: 'elsewhere' }, { id: 'c', title: 'idle' }],
      visibleConnectorBindings: [],
    };
    render(<ChatPageContext.Provider value={page}><ChatSidebar /></ChatPageContext.Provider>);
    // One stop button, on the running chat; shown on hover in place of the spinner.
    const stop = screen.getByTestId('chat-conv-stop');
    expect(stop).toHaveClass('hidden', 'group-hover:flex');
    expect(screen.getByTestId('chat-conv-running')).toHaveClass('group-hover:hidden');
    fireEvent.click(stop);
    expect(stopConversation).toHaveBeenCalledWith('b');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('searches the chats: titles at once, then a message hit and an older chat from the server', async () => {
    searchChats.mockResolvedValue({ data: { items: [
      { id: 'c', title: 'idle', match: '…the coffee report…' },
      { id: 'old', title: 'Old one', match: 'coffee again' },
    ] } });
    const setConversations = vi.fn();
    const navigate = vi.fn();
    const page = {
      currentConvId: 'a', deleteConversation: vi.fn(), flows: [], listOpen: false, navigate,
      newConversation: vi.fn(), projects: [], setListOpen: vi.fn(), selectableAgents: [],
      selectedWorkspace: 'default', setConversations, setSelectedAgent: vi.fn(),
      setSelectedFlow: vi.fn(), setSelectedProject: vi.fn(), setSelectedTeam: vi.fn(),
      setTargetMode: vi.fn(), syncError: false, t: (k) => k, teams: [], turns: {}, runningChats: new Set(),
      visibleConversations: [{ id: 'a', title: 'Coffee trends' }, { id: 'c', title: 'idle' }],
    };
    render(<ChatPageContext.Provider value={page}><ChatSidebar /></ChatPageContext.Provider>);
    // The search is a window opened from the icon beside New chat.
    expect(screen.queryByTestId('chat-search')).toBeNull();
    fireEvent.click(screen.getByTestId('chat-search-open'));
    const modal = within(screen.getByTestId('chat-search-modal'));
    // Nothing typed: the recent chats.
    expect(modal.getByText('idle')).toBeInTheDocument();
    fireEvent.change(modal.getByTestId('chat-search'), { target: { value: 'COFFEE' } });
    // The loaded title matches at once.
    expect(modal.getByText('Coffee trends')).toBeInTheDocument();
    expect(modal.queryByText('idle')).not.toBeInTheDocument();
    await waitFor(() => expect(modal.getAllByTestId('chat-search-match')).toHaveLength(2));
    expect(searchChats).toHaveBeenCalledWith({ q: 'coffee' });
    // An older chat is listed before it opens, marked not loaded; the window closes.
    fireEvent.click(modal.getByText('Old one'));
    expect(screen.queryByTestId('chat-search-modal')).toBeNull();
    const next = setConversations.mock.calls[0][0]([]);
    expect(next).toEqual([expect.objectContaining({ id: 'old', messages: [], _hydrated: false })]);
    expect(next[0].match).toBeUndefined();
    expect(navigate).toHaveBeenCalledWith('/chat/old');
  });
});
