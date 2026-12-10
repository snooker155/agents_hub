import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The connectors' chats: every connector's bindings in one shape, and listed
// by connector at the foot of the chat list, each connector folded until its
// row is clicked. The list above them: the recent chats, then the chats by
// project.

const getTelegramBindings = vi.fn();
const getChannelBindings = vi.fn();
const sendTelegramMessage = vi.fn();
const sendChannelMessage = vi.fn();
vi.mock('../../../api', () => ({
  getTelegramBindings: (...a) => getTelegramBindings(...a),
  getChannelBindings: (...a) => getChannelBindings(...a),
  sendTelegramMessage: (...a) => sendTelegramMessage(...a),
  sendChannelMessage: (...a) => sendChannelMessage(...a),
  searchChats: vi.fn(),
}));

import { groupByConnector, loadConnectorBindings, sendAsConnector } from '../connectorChats';
import ChatSidebar from '../ChatSidebar';
import { ChatPageContext } from '../context';

describe('loadConnectorBindings', () => {
  it('reads Telegram and every channel into one shape, skipping a connector that fails', async () => {
    getTelegramBindings.mockResolvedValue({ data: [{ chat_id: 42, conversation_id: 'c-tg', title: 'Family' }] });
    getChannelBindings.mockImplementation((name) => (name === 'slack'
      ? Promise.resolve({ data: [{ chat_key: 'C01', conversation_id: 'c-sl', title: '#general' }] })
      : Promise.reject(new Error('not set up'))));
    const rows = await loadConnectorBindings();
    expect(rows).toEqual([
      expect.objectContaining({ connector: 'telegram', chat_key: '42', conversation_id: 'c-tg' }),
      expect.objectContaining({ connector: 'slack', chat_key: 'C01', conversation_id: 'c-sl' }),
    ]);
  });

  it('answers as the bot through the connector the chat belongs to', () => {
    sendAsConnector({ connector: 'telegram', chat_id: 42, chat_key: '42' }, 'hi');
    expect(sendTelegramMessage).toHaveBeenCalledWith(42, 'hi');
    sendAsConnector({ connector: 'slack', chat_key: 'C01', workspace: 'ws' }, 'hi');
    expect(sendChannelMessage).toHaveBeenCalledWith('slack', 'C01', 'hi', 'ws');
  });

  it('groups by connector in a fixed order and leaves out empty ones', () => {
    const groups = groupByConnector([{ connector: 'slack' }, { connector: 'telegram' }, { connector: 'slack' }]);
    expect(groups.map((g) => [g.id, g.chats.length])).toEqual([['telegram', 1], ['slack', 2]]);
  });
});

describe('ChatSidebar connectors', () => {
  const BINDINGS = [
    { connector: 'telegram', chat_key: '42', conversation_id: 'c-tg', title: 'Family', agent_id: 'a', workspace: 'ws' },
    { connector: 'slack', chat_key: 'C01', conversation_id: 'c-sl', title: '#general', agent_id: 'a', workspace: 'ws' },
    { connector: 'slack', chat_key: 'C02', conversation_id: 'c-sl2', title: '#random', agent_id: 'a', workspace: 'ws' },
  ];
  const draw = (extra = {}) => {
    const page = {
      currentConvId: null, deleteConversation: vi.fn(), flows: [], listOpen: false, navigate: vi.fn(),
      newConversation: vi.fn(), projects: [], setListOpen: vi.fn(), selectableAgents: [],
      selectedWorkspace: 'ws', setConversations: vi.fn(), setSelectedAgent: vi.fn(),
      setSelectedFlow: vi.fn(), setSelectedProject: vi.fn(), setSelectedTeam: vi.fn(),
      setTargetMode: vi.fn(), syncError: false, t: (k) => k, teams: [],
      visibleConversations: [], visibleConnectorBindings: BINDINGS, ...extra,
    };
    render(<ChatPageContext.Provider value={page}><ChatSidebar /></ChatPageContext.Provider>);
    return page;
  };

  it('lists the connectors folded under the chats, each opening on its own', () => {
    const page = draw({ visibleConversations: [{ id: 'x', title: 'Plan the release' }] });
    expect(screen.getByTestId('recent-chats')).toHaveTextContent('Plan the release');
    // A connector's row is its name alone: no count of its chats.
    expect(screen.getByTestId('connector-telegram')).toHaveTextContent(/^connectors\.tabs\.telegram$/);
    expect(screen.getByTestId('connector-slack')).toHaveTextContent(/^connectors\.tabs\.slack$/);
    expect(screen.getByTestId('connector-slack')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('connector-slack-chats')).toBeNull();

    // An open connector takes nothing away: the chats and the other connector stay.
    fireEvent.click(screen.getByTestId('connector-slack'));
    expect(screen.getByTestId('connector-slack-chats')).toHaveTextContent('#general');
    expect(screen.getByText('Plan the release')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('connector-telegram'));
    expect(screen.getByTestId('connector-slack-chats')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Family'));
    expect(page.navigate).toHaveBeenCalledWith('/chat/c-tg');

    // Its row folds it again.
    fireEvent.click(screen.getByTestId('connector-slack'));
    expect(screen.queryByTestId('connector-slack-chats')).toBeNull();
    expect(screen.getByTestId('connector-telegram-chats')).toBeInTheDocument();
  });

  it('has no connectors part without connector chats', () => {
    draw({ visibleConnectorBindings: [], visibleConversations: [{ id: 'x', title: 'Plan the release' }] });
    expect(screen.queryByTestId('connector-chats')).toBeNull();
    expect(screen.getByText('Plan the release')).toBeInTheDocument();
  });

  it('starts with the open chat\'s connector open', () => {
    draw({ currentConvId: 'c-sl2' });
    expect(screen.getByTestId('connector-slack-chats')).toHaveTextContent('#random');
    expect(screen.getByTestId('connector-slack')).toHaveAttribute('aria-expanded', 'true');
  });
});

describe('ChatSidebar groups', () => {
  const draw = (extra = {}) => {
    const page = {
      currentConvId: null, deleteConversation: vi.fn(), flows: [], listOpen: false, navigate: vi.fn(),
      newConversation: vi.fn(), projects: [], setListOpen: vi.fn(), selectableAgents: [{ id: 'a', name: 'Researcher' }],
      selectedWorkspace: 'ws', setConversations: vi.fn(), setSelectedAgent: vi.fn(),
      setSelectedFlow: vi.fn(), setSelectedProject: vi.fn(), setSelectedTeam: vi.fn(),
      setTargetMode: vi.fn(), syncError: false, t: (k) => k, teams: [],
      visibleConversations: [], visibleConnectorBindings: [], ...extra,
    };
    render(<ChatPageContext.Provider value={page}><ChatSidebar /></ChatPageContext.Provider>);
    return page;
  };
  const chats = (n, extra = {}) => Array.from({ length: n }, (_, i) => ({
    id: `c${i + 1}`, title: `Chat ${i + 1}`, agent_id: 'a', workspace: 'ws', ...extra,
  }));
  const rows = (testId) => within(screen.getByTestId(testId)).getAllByRole('button')
    .filter((el) => el.tagName === 'DIV').map((el) => el.textContent);

  it('shows the ten newest chats, and ten more with each Show more', () => {
    draw({ visibleConversations: chats(23) });
    expect(rows('recent-chats')).toEqual(chats(10).map((c) => c.title));
    fireEvent.click(screen.getByTestId('recent-more'));
    expect(rows('recent-chats')).toHaveLength(20);
    fireEvent.click(screen.getByTestId('recent-more'));
    expect(rows('recent-chats')).toHaveLength(23);
    // Nothing left to show.
    expect(screen.queryByTestId('recent-more')).toBeNull();
  });

  it('has no Show more for ten chats or fewer, and no parts for none', () => {
    draw({ visibleConversations: chats(10) });
    expect(screen.queryByTestId('recent-more')).toBeNull();
    expect(screen.queryByTestId('project-chats')).toBeNull();
  });

  it('groups the chats by project: folded at first, opened by the row, a project without chats listed too', () => {
    const page = draw({
      projects: [{ id: 'p1', name: 'Website' }, { id: 'p2', name: 'Billing' }, { id: 'p3', name: 'Empty' }],
      visibleConversations: [
        { id: 'a', title: 'Landing copy', project_id: 'p1' },
        { id: 'b', title: 'No project' },
        { id: 'c', title: 'Invoices', project_id: 'p2' },
        { id: 'd', title: 'Hero image', project_id: 'p1' },
        { id: 'e', title: 'Elsewhere', project_id: 'gone' },
      ],
    });
    // Recent holds them all, by title alone: a row does not name its project.
    expect(rows('recent-chats')).toEqual(['Landing copy', 'No project', 'Invoices', 'Hero image', 'Elsewhere']);
    // A project's row is its name alone, folded.
    expect(screen.getByTestId('project-p1')).toHaveTextContent(/^Website$/);
    expect(screen.getByTestId('project-p1')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('project-p1-chats')).toBeNull();
    // A project with no chats yet has its row, with the way to start its first one.
    expect(screen.getByTestId('project-p3')).toHaveTextContent(/^Empty$/);
    fireEvent.click(screen.getByTestId('project-p3-new-chat'));
    expect(page.newConversation).toHaveBeenCalledTimes(1);
    expect(page.setSelectedProject).toHaveBeenLastCalledWith('p3');
    fireEvent.click(screen.getByTestId('project-p3'));
    expect(screen.getByTestId('project-p3-empty')).toHaveTextContent('chat.sections.noChats');
    fireEvent.click(screen.getByTestId('project-p3'));

    fireEvent.click(screen.getByTestId('project-p1'));
    expect(rows('project-p1-chats')).toEqual(['Landing copy', 'Hero image']);
    expect(screen.queryByTestId('project-p2-chats')).toBeNull();
    fireEvent.click(screen.getByTestId('project-p2'));
    expect(rows('project-p2-chats')).toEqual(['Invoices']);
    // The row folds it again; the other stays open.
    fireEvent.click(screen.getByTestId('project-p1'));
    expect(screen.queryByTestId('project-p1-chats')).toBeNull();

    fireEvent.click(within(screen.getByTestId('project-p2-chats')).getByText('Invoices'));
    expect(page.navigate).toHaveBeenCalledWith('/chat/c');
    expect(page.setSelectedProject).toHaveBeenCalledWith('p2');
  });

  it('starts a new chat in a project from its row, without folding or unfolding it', () => {
    const page = draw({
      projects: [{ id: 'p1', name: 'Website' }],
      visibleConversations: [{ id: 'a', title: 'Landing copy', project_id: 'p1' }],
      visibleConnectorBindings: [{ connector: 'telegram', conversation_id: 't1', title: 'Support', chat_key: '1' }],
    });
    const add = screen.getByTestId('project-p1-new-chat');
    expect(add).toHaveAccessibleName('chat.newChatInProject');
    fireEvent.click(add);
    expect(page.newConversation).toHaveBeenCalledTimes(1);
    expect(page.setSelectedProject).toHaveBeenCalledWith('p1');
    expect(screen.getByTestId('project-p1')).toHaveAttribute('aria-expanded', 'false');
    // A connector's row offers none.
    expect(screen.queryByTestId('connector-telegram-new-chat')).toBeNull();
    expect(screen.getAllByRole('button').filter((b) => /-new-chat$/.test(b.getAttribute('data-testid') || ''))).toHaveLength(1);
  });

  it('pages a project\'s chats like the recent ones', () => {
    draw({ projects: [{ id: 'p1', name: 'Website' }], visibleConversations: chats(12, { project_id: 'p1' }) });
    fireEvent.click(screen.getByTestId('project-p1'));
    expect(rows('project-p1-chats')).toHaveLength(10);
    fireEvent.click(screen.getByTestId('project-p1-more'));
    expect(rows('project-p1-chats')).toHaveLength(12);
    // Recent pages on its own.
    expect(rows('recent-chats')).toHaveLength(10);
  });

  it('does not name the agent under a chat or a connector\'s chat', () => {
    draw({
      visibleConversations: chats(1),
      visibleConnectorBindings: [{ connector: 'slack', chat_key: 'C01', conversation_id: 'c-sl', title: '#general', agent_id: 'a', agent_name: 'Researcher' }],
      currentConvId: 'c-sl',
    });
    expect(rows('recent-chats')).toEqual(['Chat 1']);
    expect(screen.getByTestId('connector-slack-chats')).toHaveTextContent('#general');
    expect(screen.queryByText('Researcher')).toBeNull();
  });
});

describe('ChatSidebar long titles', () => {
  const draw = () => {
    const page = {
      currentConvId: null, deleteConversation: vi.fn(), flows: [], listOpen: false, navigate: vi.fn(),
      newConversation: vi.fn(), projects: [], setListOpen: vi.fn(), selectableAgents: [],
      selectedWorkspace: 'ws', setConversations: vi.fn(), setSelectedAgent: vi.fn(),
      setSelectedFlow: vi.fn(), setSelectedProject: vi.fn(), setSelectedTeam: vi.fn(),
      setTargetMode: vi.fn(), syncError: false, t: (k) => k, teams: [],
      visibleConversations: [{ id: 'a', title: 'A title far too long for its row' }],
      visibleConnectorBindings: [],
    };
    render(<ChatPageContext.Provider value={page}><ChatSidebar /></ChatPageContext.Provider>);
  };
  // jsdom lays nothing out: the text's width and the row's are given here.
  const sized = (textWidth, boxWidth) => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: textWidth });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(boxWidth);
  };
  afterEach(() => vi.restoreAllMocks());

  it('slides a title that does not fit while the pointer rests on it, and puts it back after', () => {
    draw();
    sized(400, 250);
    const title = screen.getByText('A title far too long for its row').parentElement;
    fireEvent.pointerEnter(title);
    // Past what was cut off, and clear of the row's faded end; after a wait.
    expect(title.style.textIndent).toBe('-190px');
    expect(title.style.transition).toMatch(/^text-indent 4\.22s linear 0\.7s$/);
    fireEvent.pointerLeave(title);
    expect(title.style.textIndent).toBe('');
  });

  it('leaves a title that fits where it is', () => {
    draw();
    sized(200, 250);
    const title = screen.getByText('A title far too long for its row').parentElement;
    fireEvent.pointerEnter(title);
    expect(title.style.textIndent).toBe('');
  });
});

describe('ChatSidebar row menu', () => {
  const draw = (extra = {}) => {
    const page = {
      currentConvId: null, deleteConversation: vi.fn(), flows: [], listOpen: false, navigate: vi.fn(),
      newConversation: vi.fn(), projects: [{ id: 'p1', name: 'Website' }, { id: 'p2', name: 'Billing' }],
      setListOpen: vi.fn(), selectableAgents: [], selectedWorkspace: 'ws', setConversations: vi.fn(),
      setSelectedAgent: vi.fn(), setSelectedFlow: vi.fn(), setSelectedProject: vi.fn(), setSelectedTeam: vi.fn(),
      setTargetMode: vi.fn(), syncError: false, t: (k) => k, teams: [],
      moveConversation: vi.fn(), renameConversation: vi.fn(),
      visibleConversations: [
        { id: 'a', title: 'Landing copy', workspace: 'ws', project_id: 'p1' },
        { id: 'b', title: 'No project', workspace: 'ws' },
      ],
      visibleConnectorBindings: [], ...extra,
    };
    render(<ChatPageContext.Provider value={page}><ChatSidebar /></ChatPageContext.Provider>);
    return page;
  };
  const row = (title) => within(screen.getByTestId('recent-chats')).getByText(title).closest('[role="button"]');
  const openMenu = (title) => {
    fireEvent.click(within(row(title)).getByTestId('chat-conv-menu'));
    return within(screen.getByTestId('chat-row-menu'));
  };

  it('opens from the three dots without opening the chat, and closes on a press elsewhere', () => {
    const page = draw();
    const menu = openMenu('Landing copy');
    expect(menu.getAllByRole('menuitem').map((el) => el.textContent)).toEqual([
      'common.rename', 'chat.rowMenu.move', 'chat.delete',
    ]);
    expect(page.navigate).not.toHaveBeenCalled();
    expect(within(row('Landing copy')).getByTestId('chat-conv-menu')).toHaveAttribute('aria-expanded', 'true');

    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('chat-row-menu')).toBeNull();
    // The button closes its own menu too.
    openMenu('Landing copy');
    fireEvent.click(within(row('Landing copy')).getByTestId('chat-conv-menu'));
    expect(screen.queryByTestId('chat-row-menu')).toBeNull();
  });

  it('renames in the row: Enter saves, Escape does not', () => {
    const page = draw();
    fireEvent.click(openMenu('No project').getByText('common.rename'));
    expect(screen.queryByTestId('chat-row-menu')).toBeNull();
    const field = screen.getByTestId('chat-conv-rename');
    expect(field).toHaveValue('No project');
    // Typing and Enter in the field are not the row's: the chat does not open.
    fireEvent.change(field, { target: { value: 'Release plan' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(page.renameConversation).toHaveBeenCalledWith('b', 'Release plan');
    expect(page.renameConversation).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('chat-conv-rename')).toBeNull();
    expect(page.navigate).not.toHaveBeenCalled();

    fireEvent.click(openMenu('No project').getByText('common.rename'));
    fireEvent.change(screen.getByTestId('chat-conv-rename'), { target: { value: 'Dropped' } });
    fireEvent.keyDown(screen.getByTestId('chat-conv-rename'), { key: 'Escape' });
    expect(screen.queryByTestId('chat-conv-rename')).toBeNull();
    expect(page.renameConversation).toHaveBeenCalledTimes(1);
  });

  it('moves the chat to a project picked from a second menu at the side, or to none', () => {
    const page = draw();
    let menu = openMenu('Landing copy');
    expect(screen.queryByTestId('chat-row-projects')).toBeNull();
    fireEvent.click(menu.getByText('chat.rowMenu.move'));
    // The first menu stays as it was; the projects open beside it, "No
    // project" first, the chat's own marked.
    expect(menu.getAllByRole('menuitem').map((el) => el.textContent)).toEqual([
      'common.rename', 'chat.rowMenu.move', 'chat.delete',
    ]);
    expect(menu.getByText('chat.rowMenu.move').closest('button')).toHaveAttribute('aria-expanded', 'true');
    let side = within(screen.getByTestId('chat-row-projects'));
    expect(side.getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['chat.noProject', 'Website', 'Billing']);
    expect(side.getByText('Website').closest('button')).toHaveAttribute('aria-current', 'true');
    fireEvent.click(side.getByText('Billing'));
    expect(page.moveConversation).toHaveBeenCalledWith('a', 'p2');
    expect(screen.queryByTestId('chat-row-menu')).toBeNull();
    expect(screen.queryByTestId('chat-row-projects')).toBeNull();

    menu = openMenu('Landing copy');
    fireEvent.click(menu.getByText('chat.rowMenu.move'));
    fireEvent.click(within(screen.getByTestId('chat-row-projects')).getByText('chat.noProject'));
    expect(page.moveConversation).toHaveBeenLastCalledWith('a', '');
    expect(page.navigate).not.toHaveBeenCalled();
  });

  it('opens the projects under the pointer and folds them when it goes to another item', () => {
    draw();
    const menu = openMenu('Landing copy');
    fireEvent.mouseEnter(menu.getByText('chat.rowMenu.move').closest('button'));
    expect(screen.getByTestId('chat-row-projects')).toBeInTheDocument();
    fireEvent.mouseEnter(menu.getByText('chat.delete').closest('button'));
    expect(screen.queryByTestId('chat-row-projects')).toBeNull();
    expect(screen.getByTestId('chat-row-menu')).toBeInTheDocument();
  });

  it('is worked from the keyboard: arrows move, right opens the projects, left and Escape go back', () => {
    draw();
    const menu = openMenu('Landing copy');
    const items = menu.getAllByRole('menuitem');
    expect(items[0]).toHaveFocus();
    fireEvent.keyDown(items[0], { key: 'ArrowDown' });
    expect(items[1]).toHaveFocus();
    fireEvent.keyDown(items[1], { key: 'ArrowRight' });
    const side = within(screen.getByTestId('chat-row-projects')).getAllByRole('menuitem');
    expect(side[0]).toHaveFocus();
    fireEvent.keyDown(side[0], { key: 'ArrowUp' });
    expect(side[2]).toHaveFocus();
    fireEvent.keyDown(side[2], { key: 'ArrowLeft' });
    expect(screen.queryByTestId('chat-row-projects')).toBeNull();
    expect(items[1]).toHaveFocus();
    // Escape closes the projects first, then the menu.
    fireEvent.keyDown(items[1], { key: 'ArrowRight' });
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(screen.queryByTestId('chat-row-projects')).toBeNull();
    expect(screen.getByTestId('chat-row-menu')).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(screen.queryByTestId('chat-row-menu')).toBeNull();
  });

  it('deletes from the menu', () => {
    const page = draw();
    fireEvent.click(openMenu('No project').getByText('chat.delete'));
    expect(page.deleteConversation).toHaveBeenCalledWith('b', expect.anything());
    expect(screen.queryByTestId('chat-row-menu')).toBeNull();
  });

  it('offers only what the chat has: no move to another workspace\'s projects, delete alone for a mirrored copy, rename and delete for the Assistant', () => {
    draw({
      selectedWorkspace: 'default',
      visibleConversations: [
        { id: 'a', title: 'Elsewhere', workspace: 'ws' },
        { id: 'm', title: 'Copy', workspace: 'default', origin: 'mirror' },
        { id: 'v', title: 'Voice', origin: 'assistant' },
      ],
    });
    expect(openMenu('Elsewhere').getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['common.rename', 'chat.delete']);
    fireEvent.mouseDown(document.body);
    expect(openMenu('Copy').getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['chat.delete']);
    fireEvent.mouseDown(document.body);
    // A conversation with the Assistant is a chat like the others, and no project's.
    expect(openMenu('Voice').getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['common.rename', 'chat.delete']);
  });
});
