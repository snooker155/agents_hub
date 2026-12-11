import { useRef, useState } from 'react';
import PageLoader from '../PageLoader';
import { AlertCircle, AudioLines, Copy, FolderGit2, Loader, Menu, MessageCircle, MessageSquarePlus, MoreHorizontal, PlusCircle, Search, Square, UsersRound, Workflow } from 'lucide-react';
import { openAppMenu } from '../phoneNav';
import { useNarrowScreen } from '../../lib/phone';
import { useChatPage } from './context';
import ChatRowMenu from './ChatRowMenu';
import ChatSearchModal from './ChatSearchModal';
import { groupByConnector } from './connectorChats';

// How many chats a list shows before its "Show more", and how many each click adds.
const PAGE = 10;

/** The name over a part of the list: Recent, Projects, Connectors. */
function GroupLabel({ children }) {
  return (
    <div className="px-3 pt-4 pb-1 text-[10px] font-semibold uppercase tracking-wider text-gray-400">
      {children}
    </div>
  );
}

/** The row of one group (a project, a connector): a click opens its chats or
 * folds them. Its name alone, with no count and no chevron. */
function SectionRow({ icon: Icon, label, open, onClick, testId, action = null }) {
  const ActionIcon = action?.icon;
  return (
    <div className="group relative">
      <button
        type="button"
        onClick={onClick}
        aria-expanded={open}
        data-testid={testId}
        className={`w-full flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-medium text-gray-700 hover:bg-white hover:shadow-sm transition-colors ${
          action ? 'group-hover:pr-9 group-has-[:focus-visible]:pr-9 [@media(hover:none)]:pr-9' : ''}`}
      >
        <Icon className="w-3.5 h-3.5 shrink-0 text-gray-500" />
        <span className="flex-1 min-w-0 truncate text-left">{label}</span>
      </button>
      {/* What the row offers besides folding (a project: a new chat in it),
          at its end, shown as a chat row's menu button is. */}
      {action && (
        <button
          type="button"
          onClick={action.onClick}
          title={action.label}
          aria-label={action.label}
          data-testid={action.testId}
          className={`${BUTTON_SHOWN} absolute right-1.5 top-1/2 -translate-y-1/2 h-6 w-6 items-center justify-center rounded-md text-gray-500 hover:bg-gray-100 hover:text-indigo-600`}
        >
          <ActionIcon className="w-4 h-4" />
        </button>
      )}
    </div>
  );
}

// The end of a row's title fading out under the icons laid over it; written
// out whole for each state so Tailwind finds the classes.
const TITLE_FADE = '[mask-image:linear-gradient(to_right,#000_calc(100%-2.5rem),transparent_calc(100%-1rem))]';
// When a row's menu button shows, and its title fades with it: under the
// pointer; for the keyboard, while the row or the button holds a visible focus
// (not the focus a click leaves on the row, which would keep the button there
// after the pointer left); always where there is no pointer to hover with.
const TITLE_FADE_WITH_BUTTON = 'group-hover:[mask-image:linear-gradient(to_right,#000_calc(100%-2.5rem),transparent_calc(100%-1rem))] group-focus-visible:[mask-image:linear-gradient(to_right,#000_calc(100%-2.5rem),transparent_calc(100%-1rem))] group-has-[:focus-visible]:[mask-image:linear-gradient(to_right,#000_calc(100%-2.5rem),transparent_calc(100%-1rem))] [@media(hover:none)]:[mask-image:linear-gradient(to_right,#000_calc(100%-2.5rem),transparent_calc(100%-1rem))]';
const BUTTON_SHOWN = 'hidden group-hover:flex group-focus-visible:flex group-has-[:focus-visible]:flex [@media(hover:none)]:flex';

// A title that does not fit its row shows its end to a pointer that stays on
// it: after SLIDE_DELAY the line moves left at SLIDE_SPEED until the end is
// clear of the row's faded end (SLIDE_ROOM, where the menu button lies), and
// goes back when the pointer leaves.
const SLIDE_DELAY = 0.7;  // seconds
const SLIDE_SPEED = 45;   // px a second
const SLIDE_ROOM = 40;    // px

/** A row's title on one line, cut with an ellipsis, sliding as above. Moved by
 * `text-indent`, which leaves the text inline, so the ellipsis stays at the
 * edge for as long as there is more to come. */
function RowTitle({ title, className = '' }) {
  const box = useRef(null);
  const text = useRef(null);
  const [shift, setShift] = useState(0);
  const start = (e) => {
    // A finger does not rest on a row, it opens it; and no motion where the
    // person asked for less of it.
    if (e.pointerType === 'touch') return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    // The inline text keeps its whole width whatever is cut off or moved.
    const extra = text.current.getBoundingClientRect().width - box.current.clientWidth;
    if (extra > 0) setShift(Math.ceil(extra) + SLIDE_ROOM);
  };
  return (
    <div
      ref={box}
      onPointerEnter={start}
      onPointerLeave={() => setShift(0)}
      className={`truncate leading-5 ${className}`}
      style={shift
        ? { textIndent: -shift, transition: `text-indent ${(shift / SLIDE_SPEED).toFixed(2)}s linear ${SLIDE_DELAY}s` }
        : { transition: 'text-indent 0.2s ease-out' }}
    >
      <span ref={text}>{title}</span>
    </div>
  );
}

/** A row's title as a field, while the chat is renamed: Enter or leaving the
 * field saves, Escape leaves the title as it was. `onDone(title)`, null for
 * no change; called once. */
function RenameField({ title, label, onDone }) {
  const [value, setValue] = useState(title);
  const done = useRef(false);
  const finish = (save) => {
    if (done.current) return;
    done.current = true;
    onDone(save ? value : null);
  };
  return (
    <input
      autoFocus
      value={value}
      maxLength={300}
      aria-label={label}
      data-testid="chat-conv-rename"
      onChange={(e) => setValue(e.target.value)}
      onFocus={(e) => e.target.select()}
      // The row under it opens the chat on a click and on Enter: neither is meant here.
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') finish(true);
        else if (e.key === 'Escape') finish(false);
      }}
      onBlur={() => finish(true)}
      className="block w-full h-5 px-1 -mx-1 rounded bg-white text-sm leading-5 text-gray-900 outline-none ring-1 ring-indigo-400"
    />
  );
}

/**
 * The conversation list, one scrolling column in three parts. Recent: the
 * newest chats, ten at first and ten more with each "Show more". Projects: the
 * chats of every project that has any, a group per project, folded until its
 * row is clicked and paged the same way. Connectors: the connectors' chats
 * (Telegram, Slack...), a group per connector, folded too, except the one that
 * holds the open chat. A row is the chat's title; what it talks to is named
 * only for a team or a flow, and its project by the open chat's top bar alone.
 * Its three dots open a menu to rename the chat, move it to a project or
 * delete it (ChatRowMenu.jsx). The search over the chats opens in a window from
 * the icon beside New chat (ChatSearchModal.jsx).
 */
export default function ChatSidebar() {
  const {
    closeAssistant, currentConvId, deleteConversation, flows, listOpen, moveConversation, navigate, newConversation, projects,
    renameConversation, setListOpen,
    selectableAgents, selectedWorkspace, setConversations, setSelectedAgent,
    setSelectedFlow, setSelectedProject, setSelectedTeam, setTargetMode, syncError, t,
    runningChats, stopConversation, teams, turns, visibleConversations, visibleConnectorBindings,
    chatsLoaded,
  } = useChatPage();
  // Whether the list is a drawer (a narrow screen), as its classes draw it.
  const drawer = useNarrowScreen();
  // A page with no connectors (a test's page, a hub without them) lists none.
  const connectorGroups = groupByConnector(visibleConnectorBindings || []);
  const [searchOpen, setSearchOpen] = useState(false);
  // The workspace's projects, in their own order, each with its chats: one
  // with none yet is listed too, so its first chat can be started from its
  // row. A chat of a project this page has not loaded (another workspace's)
  // is in Recent only.
  const projectGroups = (projects || [])
    .map((p) => ({ id: p.id, name: p.name, chats: visibleConversations.filter((c) => c.project_id === p.id) }));
  const activeConnector = (visibleConnectorBindings || []).find((b) => b.conversation_id === currentConvId)?.connector || null;
  // A group is open or folded as it starts until its row is clicked.
  const [toggled, setToggled] = useState({});
  const isOpen = (id, atFirst) => toggled[id] ?? atFirst;
  const toggle = (id, atFirst) => setToggled((prev) => ({ ...prev, [id]: !(prev[id] ?? atFirst) }));
  // How many rows a list shows, once its "Show more" was clicked.
  const [shown, setShown] = useState({});
  const paged = (listId, items, row) => {
    const limit = shown[listId] || PAGE;
    return (
      <>
        {items.slice(0, limit).map((item) => row(item, listId))}
        {items.length > limit && (
          <button
            type="button"
            onClick={() => setShown((prev) => ({ ...prev, [listId]: limit + PAGE }))}
            data-testid={`${listId}-more`}
            className="w-full text-left px-3 py-1.5 rounded-lg text-xs font-medium text-gray-500 hover:text-indigo-600 hover:bg-white transition-colors"
          >
            {t('common.showMore')}
          </button>
        )}
      </>
    );
  };

  const openConnectorChat = (b) => {
    const convId = b.conversation_id;
    if (!convId) return;
    setListOpen(false);
    // A local entry so the main pane renders; the messages are read back from
    // the runs (useChatTelegram.js).
    setConversations((prev) => {
      if (prev.some((c) => c.id === convId)) return prev;
      return [{
        id: convId,
        title: b.title || `${t(`connectors.tabs.${b.connector}`)} ${b.chat_key}`,
        agent_id: b.agent_id,
        workspace: b.workspace || null,
        messages: [],
        origin: b.connector,
        chat_id: b.chat_key,
        createdAt: b.created_at || new Date().toISOString(),
      }, ...prev];
    });
    if (b.agent_id && selectableAgents.some((a) => a.id === b.agent_id)) setSelectedAgent(b.agent_id);
    closeAssistant?.();
    navigate(`/chat/${convId}`);
  };

  const openConversation = (conv) => {
    setListOpen(false);
    // Also the one already open, when the assistant is over it (Chat.jsx).
    closeAssistant?.();
    // A chat older than the loaded page, found by the search:
    // listed first, so it opens (and loads) like any other. Marked
    // not loaded, so the store reads its transcript and never
    // writes this empty summary over it (chatStore.js).
    if (conv._searchOnly) {
      const { _searchOnly: _found, match: _match, ...summary } = conv;
      setConversations((prev) => (prev.some((c) => c.id === conv.id)
        ? prev : [...prev, { ...summary, messages: [], _hydrated: false }]));
    }
    navigate(`/chat/${conv.id}`);
    // A conversation with the Assistant opens with the Assistant
    // picked (its record's agent_id), like any other agent's.
    if (conv.target_mode === 'flow' && conv.flow_id) {
      setTargetMode('flow');
      setSelectedFlow(conv.flow_id);
    } else if (conv.target_mode === 'team' && conv.team_id) {
      setTargetMode('team');
      setSelectedTeam(conv.team_id);
    } else if (conv.agent_id && selectableAgents.some((a) => a.id === conv.agent_id)) {
      setTargetMode('agent');
      setSelectedAgent(conv.agent_id);
    }
    // Restore the conversation's project so the selector reflects the
    // scope it was created with (empty = no project).
    setSelectedProject(conv.project_id || '');
  };
  // A chat is listed twice, in Recent and under its project, so the row whose
  // menu is open or whose title is being edited is named by its list too.
  const [menu, setMenu] = useState(null);       // { key, id, button }
  const [renaming, setRenaming] = useState(null);  // the row's key
  const menuConv = menu ? visibleConversations.find((c) => c.id === menu.id) : null;
  const closeMenu = (byKeyboard) => {
    // Escape hands the focus back to the button the menu came from.
    if (byKeyboard) menu?.button.focus();
    setMenu(null);
  };
  // A mirrored copy is read only: it can only be deleted here. A chat moves
  // between the projects of its own workspace, so only where those are the
  // ones listed (not a chat of another workspace, where all are shown). A
  // conversation with the Assistant is renamed and deleted like any other,
  // and is no project's.
  const canRename = (conv) => conv.origin !== 'mirror';
  const canMove = (conv) => !['mirror', 'assistant'].includes(conv.origin) && (projects || []).length > 0
    && (conv.workspace || 'default') === (selectedWorkspace || 'default');

  /** One chat's row, the same in Recent (`listId` 'recent') and under its project. */
  const conversationRow = (conv, listId) => {
    const rowKey = `${listId}:${conv.id}`;
    const menuOpen = menu?.key === rowKey;
    const editing = renaming === rowKey;
    // The icons lie over the end of the title, which fades out under
    // them: always while the conversation is answered or its menu is open,
    // otherwise when the menu button shows.
    const running = Boolean(turns?.[conv.id] || runningChats?.has(conv.id));
    const titleFade = editing ? '' : running || menuOpen ? TITLE_FADE : TITLE_FADE_WITH_BUTTON;
    const team = conv.target_mode === 'team' && conv.team_id ? teams.find((t) => t.team_id === conv.team_id) : null;
    const flow = conv.target_mode === 'flow' && conv.flow_id ? flows.find((f) => f.id === conv.flow_id) : null;
    const allWorkspaces = !selectedWorkspace || selectedWorkspace === 'default';
    // What sets the chat apart, under its title; most rows have none. The
    // agent it talks to and its project are not among them: the open chat's
    // top bar names both.
    const badges = [
      // A conversation stays in its workspace: named where all are listed
      // (one with the Assistant too: it is a chat like the others here).
      allWorkspaces && (
        (!conv.workspace || conv.workspace === 'default') ? (
          <span key="workspace" className="inline-block text-[9px] px-1.5 py-0.5 rounded bg-gray-200 text-gray-500 font-medium">
            {t('chat.default')}
          </span>
        ) : (
          <span key="workspace" className="inline-block text-[9px] px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-600 font-medium truncate max-w-full">
            {conv.workspace}
          </span>
        )
      ),
      conv.target_mode === 'team' && conv.team_id && (
        <span key="team" className="inline-flex items-center gap-0.5 text-[9px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 font-medium truncate max-w-full">
          <UsersRound className="w-2.5 h-2.5 flex-shrink-0" />
          {team ? team.name : 'team'}
        </span>
      ),
      conv.target_mode === 'flow' && conv.flow_id && (
        <span key="flow" className="inline-flex items-center gap-0.5 text-[9px] px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 font-medium truncate max-w-full">
          <Workflow className="w-2.5 h-2.5 flex-shrink-0" />
          {flow ? flow.name : 'flow'}
        </span>
      ),
      conv.origin === 'mirror' && (
        <span key="mirror" className="inline-flex items-center gap-0.5 text-[9px] px-1.5 py-0.5 rounded bg-slate-200 text-slate-700 font-medium" title={conv.mirror?.node} data-testid="mirror-badge">
          <Copy className="w-2.5 h-2.5 flex-shrink-0" />
          {t('chat.mirror.badge')}{conv.mirror?.node ? ` · ${conv.mirror.node}` : ''}
        </span>
      ),
    ].filter(Boolean);
    return (
      // Rendered as a div, not a button: it contains the menu button and
      // nesting a button inside a button is invalid HTML. role/tabIndex/
      // onKeyDown restore the keyboard and a11y behaviour of a button.
      <div
        key={conv.id}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.currentTarget.click();
          }
        }}
        onClick={() => openConversation(conv)}
        className={`relative w-full text-left px-3 py-2 rounded-lg text-sm group flex items-start transition-colors
          ${currentConvId === conv.id
            ? 'bg-indigo-50 text-indigo-700'
            : 'text-gray-700 hover:bg-white hover:shadow-sm'
          }`}
      >
        <div className="flex-1 min-w-0">
          {editing ? (
            <RenameField
              title={conv.title || ''}
              label={t('chat.rowMenu.title')}
              onDone={(title) => { setRenaming(null); if (title != null) renameConversation(conv.id, title); }}
            />
          ) : (
            <RowTitle title={conv.title} className={titleFade} />
          )}
          {badges.length > 0 && <div className="mt-0.5 flex flex-wrap gap-1">{badges}</div>}
        </div>
        {/* Being answered now: a turn this tab sent (it goes on while
            another conversation is open), or anyone else's. The spinner
            takes the menu button's place until the turn ends, and a
            stop button takes the spinner's on hover. Both lie over the
            faded end of the title, so the title keeps the whole width. */}
        {running ? (
          <span className="absolute right-2 top-2 flex items-center h-5">
            <Loader
              className={`w-3.5 h-3.5 flex-shrink-0 animate-spin text-indigo-500 ${stopConversation ? 'group-hover:hidden' : ''}`}
              data-testid="chat-conv-running"
              aria-label={t('chat.answering')}
            />
            {stopConversation && (
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); stopConversation(conv.id); }}
                className="hidden group-hover:flex p-0.5 rounded text-gray-500 hover:text-red-600 hover:bg-red-50 flex-shrink-0"
                title={t('chat.stop')}
                aria-label={t('chat.stop')}
                data-testid="chat-conv-stop"
              >
                <Square className="w-3 h-3 fill-current" />
              </button>
            )}
          </span>
        ) : !editing && (
          <span className={`absolute right-2 top-2 items-center h-5 ${menuOpen ? 'flex' : BUTTON_SHOWN}`}>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setMenu(menuOpen ? null : { key: rowKey, id: conv.id, button: e.currentTarget });
              }}
              // Enter on it opens the menu, not the chat (the row's own key handler).
              onKeyDown={(e) => e.stopPropagation()}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              title={t('chat.rowMenu.open')}
              aria-label={t('chat.rowMenu.open')}
              data-testid="chat-conv-menu"
              className={`p-0.5 rounded hover:text-gray-700 hover:bg-gray-200 ${menuOpen ? 'text-gray-700 bg-gray-200' : 'text-gray-400'}`}
            >
              <MoreHorizontal className="w-4 h-4" />
            </button>
          </span>
        )}
      </div>
    );
  };

  return (
    <>
      {/* ── Sidebar: a column on a wide screen, a drawer on a phone ── */}
      {listOpen && (
        <div className="sm:hidden fixed inset-0 z-40 bg-black/40" onClick={() => setListOpen(false)} aria-hidden="true" />
      )}
      {/* 19.85rem: the column's former 17.25rem and 15% more. On a phone the
          drawer is always there and slides in from the left edge and out
          again, as the app's menu does (Layout.jsx), so going from one to
          the other reads as one leaving and the other arriving; closed, it
          is out of reach of the keyboard and of a screen reader (inert).
          `bg-gray-50` as such, where it is a drawer by the check and not
          by a variant: the dark theme repaints the class by its name. */}
      <div
        inert={drawer && !listOpen}
        data-testid="chat-list" data-open={listOpen ? 'true' : 'false'}
        className={`w-[19.85rem] flex-shrink-0 border-r border-gray-200 flex flex-col ${drawer ? 'bg-gray-50' : ''}
          max-sm:fixed max-sm:inset-y-0 max-sm:left-0 max-sm:z-50 max-sm:w-72 max-sm:max-w-[85vw] max-sm:pt-safe max-sm:pb-safe
          max-sm:transition-transform max-sm:duration-200 ${
          listOpen ? 'max-sm:translate-x-0 max-sm:shadow-xl' : 'max-sm:-translate-x-full'}`}>
        {/* On a phone, where the list is a drawer the app's leading button
            opens (phoneNav.js): the heading the page has given up there.
            First the app's menu, in the corner its button has on every
            other page, so the same spot pressed twice reaches it; then the
            page's title, and the search at the right. */}
        <div className="sm:hidden h-12 flex-shrink-0 flex items-center gap-2 px-3" data-testid="chat-list-heading">
          <button
            type="button"
            // The menu slides in over this list, which stays under it: the
            // menu's cross is then a step back here, not past the list to the chat.
            onClick={() => openAppMenu()}
            title={t('layout.openMenu')}
            aria-label={t('layout.openMenu')}
            data-testid="chat-list-menu"
            className="p-1.5 -ml-1.5 rounded-lg text-gray-400 hover:bg-gray-100 hover:text-indigo-600 transition-colors shrink-0"
          >
            <Menu className="w-5 h-5" />
          </button>
          <MessageCircle className="h-4 w-4 shrink-0 text-indigo-600" />
          <h1 className="min-w-0 flex-1 truncate text-base font-bold text-gray-900">{t('chat.chat')}</h1>
          <button
            type="button"
            onClick={() => setSearchOpen(true)}
            title={t('chat.search.placeholder')}
            aria-label={t('chat.search.placeholder')}
            data-testid="chat-search-open-phone"
            className="h-9 w-9 shrink-0 flex items-center justify-center rounded-xl border border-gray-200 bg-white text-gray-500 hover:text-indigo-600 hover:border-indigo-200 transition-colors"
          >
            <Search className="w-4 h-4" />
          </button>
        </div>
        {/* New chat in a band as tall as the top bar beside it (60px), with
            the search beside it; no line under either. On a phone the band
            is at the drawer's foot, under the chats and within the thumb's
            reach: New chat alone, in the middle (the search is in the
            heading there). */}
        <div className="h-[60px] flex-shrink-0 flex items-center gap-2 px-3 max-sm:order-last max-sm:justify-center"
          data-testid="chat-list-actions">
          <button
            onClick={newConversation}
            data-testid="chat-new"
            className="flex-1 min-w-0 h-9 flex items-center justify-center gap-2 px-3 rounded-xl text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 transition-colors max-sm:flex-none max-sm:px-4"
          >
            <PlusCircle className="w-4 h-4" />
            {t('chat.newChat')}
          </button>
          <button
            type="button"
            onClick={() => setSearchOpen(true)}
            title={t('chat.search.placeholder')}
            aria-label={t('chat.search.placeholder')}
            data-testid="chat-search-open"
            className="max-sm:hidden h-9 w-9 shrink-0 flex items-center justify-center rounded-xl border border-gray-200 bg-white text-gray-500 hover:text-indigo-600 hover:border-indigo-200 transition-colors"
          >
            <Search className="w-4 h-4" />
          </button>
        </div>
        {menu && menuConv && (
          <ChatRowMenu
            anchor={menu.button}
            projectId={menuConv.project_id || null}
            projects={projects || []}
            onRename={canRename(menuConv) ? () => setRenaming(menu.key) : undefined}
            onMove={canMove(menuConv) ? (projectId) => moveConversation(menuConv.id, projectId) : undefined}
            onDelete={(e) => deleteConversation(menuConv.id, e)}
            onClose={closeMenu}
            t={t}
          />
        )}
        {searchOpen && (
          <ChatSearchModal
            conversations={visibleConversations}
            workspace={selectedWorkspace}
            onOpen={openConversation}
            onClose={() => setSearchOpen(false)}
            t={t}
          />
        )}

        {/* Chats are stored on the server; when that write keeps failing the
            conversation only exists in this tab, and saying so is the
            difference between a delay and silent loss. */}
        {syncError && (
          <div
            className="px-3 pt-2 pb-1 flex items-center gap-1 text-[10px] font-semibold text-amber-600 flex-shrink-0"
            title={t('chat.notSavedHint')}
          >
            <AlertCircle className="w-3 h-3" /> {t('chat.notSaved')}
          </div>
        )}
        <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-3">
          {/* While the list is still being read (`chatsLoaded`): the loader,
              not "no conversations". */}
          {visibleConversations.length === 0 && chatsLoaded === false && <PageLoader size="sm" showLabel={false} />}
          {visibleConversations.length === 0 && chatsLoaded !== false && (
            <div className="ah-empty">
              <p className="text-xs text-gray-400 text-center py-10 px-3 leading-relaxed">
                No conversations yet.
                <br />
                Click <strong>{t('chat.newChat')}</strong> to start.
              </p>
            </div>
          )}

          {/* The newest chats, whatever project they are in. */}
          {visibleConversations.length > 0 && (
            <div data-testid="recent-chats">
              <GroupLabel>{t('chat.sections.recent')}</GroupLabel>
              <div className="space-y-0.5">
                {paged('recent', visibleConversations, conversationRow)}
              </div>
            </div>
          )}

          {/* The same chats by project, a group per project. */}
          {projectGroups.length > 0 && (
            <div data-testid="project-chats">
              <GroupLabel>{t('chat.sections.projects')}</GroupLabel>
              {projectGroups.map((group) => {
                const id = `project-${group.id}`;
                const open = isOpen(id, false);
                return (
                  <div key={group.id}>
                    <SectionRow
                      icon={FolderGit2} label={group.name}
                      open={open} onClick={() => toggle(id, false)} testId={id}
                      // A new chat that starts in this project: the empty
                      // start page with the project picked, as the top bar's
                      // own picker would leave it.
                      action={{
                        icon: MessageSquarePlus,
                        label: t('chat.newChatInProject', { project: group.name }),
                        testId: `${id}-new-chat`,
                        onClick: () => { newConversation(); setSelectedProject(group.id); },
                      }}
                    />
                    {open && (
                      <div className="ml-[1.1rem] pl-1.5 border-l border-gray-200 space-y-0.5" data-testid={`${id}-chats`}>
                        {paged(id, group.chats, conversationRow)}
                        {group.chats.length === 0 && (
                          <p className="px-3 py-1.5 text-xs text-gray-400" data-testid={`${id}-empty`}>{t('chat.sections.noChats')}</p>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* The connectors' chats (Telegram, Slack, Discord, Teams, mail), a
              group per connector that has any. */}
          {connectorGroups.length > 0 && (
            <div data-testid="connector-chats">
              <GroupLabel>{t('connectors.title')}</GroupLabel>
              {connectorGroups.map((group) => {
                const id = `connector-${group.id}`;
                const atFirst = activeConnector === group.id;
                const open = isOpen(id, atFirst);
                return (
                  <div key={group.id}>
                    <SectionRow
                      icon={group.icon} label={t(`connectors.tabs.${group.id}`)}
                      open={open} onClick={() => toggle(id, atFirst)} testId={id}
                    />
                    {open && (
                      <div className="ml-[1.1rem] pl-1.5 border-l border-gray-200 space-y-0.5" data-testid={`${id}-chats`}>
                        {group.chats.map((b) => (
                          <button
                            key={`${b.connector}-${b.chat_key}`}
                            type="button"
                            onClick={() => openConnectorChat(b)}
                            className={`w-full text-left px-3 py-2 rounded-lg text-sm transition-colors
                              ${currentConvId === b.conversation_id ? 'bg-indigo-50 text-indigo-700' : 'text-gray-700 hover:bg-white hover:shadow-sm'}`}
                          >
                            <RowTitle title={b.title || t('chat.telegramChat', { id: b.chat_key })} />
                            {b.workspace && (
                              <div className="mt-0.5 flex flex-wrap gap-1">
                                <span className="inline-block text-[9px] px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-600 font-medium truncate max-w-full">
                                  {b.workspace}
                                </span>
                              </div>
                            )}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
