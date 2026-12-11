import React, { Suspense, lazy, useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo, useSyncExternalStore } from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import { conversationTarget } from '../components/chat/handoff';
import { useWorkspace } from '../components/workspace';
import { usePhone } from '../lib/phone';
import { useBootHold } from '../lib/boot';
import { EmptyExamples } from '../components/chat/ChatEmptyState';
import { createAssistantBridge } from '../components/assistant/assistantBridge';
import { useAssistantCallTaker } from '../components/assistant/assistantCall';
import { useStream } from '../components/stream';
import ViewCard from '../views/ViewCard';
import { addPersonalMemoryNote, getAgents, getChatLive, getProjects, getAgentDefinition, stopMessage, listFlows, getTeams } from '../api';
import { CONNECTOR_ORIGINS, sendAsConnector } from '../components/chat/connectorChats';
import { loadWorkspaceSummary } from '../api/workspaceSummary';
import ContextMeter from '../components/ContextMeter';
import {
  PlusCircle,
  Send,
  StopCircle,
  Bot,
  User,
  Trash2,
  MessageSquare,
  ChevronDown,
  ChevronUp,
  Copy,
  Check,
  AlertCircle,
  FileText,
  RefreshCw,
  X,
  Paperclip,
  FolderGit2,
  Terminal,
  Zap,
  Send as SendIcon,
  Workflow,
  BrainCircuit,
  ListChecks,
  Database,
  Repeat,
  UsersRound,
  Link2,
  ArrowUpRight,
  Upload,
  Radio,
} from 'lucide-react';
import ContextEntityPicker from '../components/ContextEntityPicker';
import ProcessGraph, { TokenPill } from '../components/ProcessGraph';
import GraphMirror from '../components/GraphMirror';
import { EMPTY_GRAPH_RUN } from '../components/graphRun';
import { SKILL_TOOL } from '../components/processUtils';
import { SlotData } from '../components/SlotValue';
import { useI18n, LANGUAGES } from '../i18n';
import { useConversationStore } from '../components/chatStore';
import { ASSISTANT_AGENT_ID } from '../components/chat/send/assistantThread';
import { assistantChatTurn, returnFromAssistant, targetNow } from '../components/chat/send/assistantInChat';
import { useLiveChatTurn } from '../components/chatLiveTurn';
import { liveHandoffBubbles } from '../components/chat/handoff';
// The bubbles, the cards, the pickers and the panels this page is made of.
import { genId } from '../components/chat/turnState';
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_COUNT, MAX_REFERENCE_COUNT } from '../components/chat/limits';
import { LiveThoughts, ReasoningStep } from '../components/chat/reasoning';
import { MessageBubble, TypingIndicator } from '../components/chat/MessageBubble';
import { targetId } from '../components/chat/targets';
import { AgentDropdown, FlowDropdown, TeamDropdown } from '../components/chat/targetPickers';
import { ArtifactsPanel, ProcessPanelContent } from '../components/chat/panels';
import { BuildMessage } from '../components/chat/BuildMessage';
import { ChatPageContext } from '../components/chat/context';
import { ChatMathActionsContext } from '../components/chat/chatMarkdownContext';
import ChatSidebar from '../components/chat/ChatSidebar';
import ChatTopBar from '../components/chat/ChatTopBar';
import ChatMessageList from '../components/chat/ChatMessageList';
import { useChatViewMode } from '../components/chat/viewMode';
import ChatComposer from '../components/chat/ChatComposer';
import SelectionDiscuss from '../components/chat/SelectionDiscuss';
import { quoteLabel } from '../components/chat/quote';
import { useBackgroundRuns } from '../components/chat/backgroundRunInfo';
import ChatSidePanel from '../components/chat/ChatSidePanel';
import useChatTelegram from '../components/chat/useChatTelegram';
import useChatSessionStream from '../components/chat/useChatSessionStream';
import useChatProcess from '../components/chat/useChatProcess';
import { useConversationCode } from '../components/chat/useConversationCode';
import { conversationViews } from '../components/chat/turnViews';
import { replyCodeBlocks } from '../components/chat/replyCode';
import useChatComposerInput from '../components/chat/useChatComposerInput';
import useAutoMode from '../components/chat/useAutoMode';
import useChatSend from '../components/chat/useChatSend';
import useChatTurns from '../components/chat/useChatTurns';
import useChatTitles from '../components/chat/useChatTitles';
import useHideBarOnScroll from '../components/chat/useHideBarOnScroll';
import useChatSteering from '../components/chat/useChatSteering';
import useRunningChats from '../components/chat/useRunningChats';
import { useNoticeArtifacts, withNoticeFiles } from '../components/chat/noticeFiles';
import { conversationArtifacts, listedArtifacts } from '../components/chat/artifactOps';
import { useArtifactsMode } from '../components/chat/artifactsMode';
import { FileOpenContext } from '../components/chat/fileOpenContext';

const EMPTY_MESSAGES = [];

// ---------------------------------------------------------------------------
// Page-local preferences
// ---------------------------------------------------------------------------
// The conversations themselves are not here: they are service records, stored
// server-side and reached through `useConversationStore` (components/chatStore.js).
// What stays in the browser is what is true of this browser only — whether a
// panel is open, which view mode was last used.
//
// Whether the agent-process panel is open. Persisted so navigating away from the
// Chat page and back (which unmounts/remounts this component) keeps it open.
const PROCESS_OPEN_KEY = 'agent_hub_chat_process_open';
// Whether the code panel is open, persisted for the same reason.
// The Code panel's old key: a chat that had it open opens Artifacts, where code is now.
const CODE_OPEN_KEY = 'agent_hub_chat_code_open';
// Whether the artifacts panel (files and views the turns produced) is open.
const ARTIFACTS_OPEN_KEY = 'agent_hub_chat_build_panel_open';
// Whether the open Artifacts column takes the chat's place, the whole width.
const ARTIFACTS_FULL_KEY = 'agent_hub_chat_artifacts_full';

// ---------------------------------------------------------------------------
// Slash commands
// ---------------------------------------------------------------------------
// Descriptions resolve through i18n at render time — the command names
// themselves are typed by the user and stay as they are.
const GLOBAL_COMMANDS = [
  { name: '/help', descriptionKey: 'chat.commands.help', template: '/help' },
  { name: '/clear', descriptionKey: 'chat.commands.clear', template: '/clear' },
  { name: '/new', descriptionKey: 'chat.commands.new', template: '/new' },
  { name: '/config', descriptionKey: 'chat.commands.config', template: '/config' },
];


// The Assistant, shown inside this page (see `assistantOpen` below). Its
// code is a part of its own, like every page's, so this page fetches it
// ahead, once it is up (the effect by
// `assistantOpen`): by the time the button is pressed it is there
// (`assistantLoaded`) and is drawn in the same frame, with nothing shown in
// between. A press that comes before that waits for it (`LazyAssistant`).
let assistantLoaded = null;
const loadAssistant = () => import('./Assistant').then((mod) => {
  assistantLoaded = mod.default;
  return mod;
});
const LazyAssistant = lazy(loadAssistant);
//: How long the assistant is still drawn after it was sent away: its mark
//: goes back to rest, then fades (`assistant-leave` in index.css, the delay
//: and the fade there add up to this).
const ASSISTANT_LEAVE_MS = 600;

// ---------------------------------------------------------------------------
// Main Chat page
// ---------------------------------------------------------------------------
export default function Chat() {
  const { t } = useI18n();
  const { convId: urlConvId } = useParams();
  const navigate = useNavigate();
  const { selectedWorkspace } = useWorkspace();
  // This tab's id on the shared SSE stream: sent with a turn so the
  // broadcast can name its author, and with a save for the same reason. The
  // turns themselves arrive over that stream (chat/send/channelStream.js).
  const stream = useStream();
  const { clientId } = stream;
  const [agents, setAgents] = useState([]);
  // Whether the workspace has personal memory (memory/personal.py) at all.
  const [personalMemoryOn, setPersonalMemoryOn] = useState(true);
  const [selectedAgent, setSelectedAgent] = useState('');
  // Flow chat support: when targetMode === 'flow', messages run through the selected flow
  // (each user turn is processed by every node in the DAG in topological order).
  const [flows, setFlows] = useState([]);
  const [selectedFlow, setSelectedFlow] = useState('');
  // Team chat support: when targetMode === 'team', the message is handed to a
  // roster of agents that talk to each other; each board entry becomes a bubble.
  const [teams, setTeams] = useState([]);
  const [selectedTeam, setSelectedTeam] = useState('');
  const [targetMode, setTargetMode] = useState('agent'); // 'agent' | 'flow' | 'team'

  const [projects, setProjects] = useState([]);
  const [selectedProject, setSelectedProject] = useState('');
  // Which of the lists above have had their first answer (or failure). Until
  // then an empty list means "not known yet", not "there are none", and the
  // page draws nothing that would say otherwise (`targetPending` below).
  const [listsLoaded, setListsLoaded] = useState({});
  const markLoaded = useCallback((name) => {
    setListsLoaded((prev) => (prev[name] ? prev : { ...prev, [name]: true }));
  }, []);

  const [currentConvId, setCurrentConvId] = useState(urlConvId || null);
  // The voice assistant (pages/Assistant.jsx). On a wide screen it is part of
  // this page: the page takes the shape of an empty conversation (the
  // landing, below) with the assistant's mark where the agent's heading
  // stands and no examples, and the message box writes and speaks to the
  // assistant (through `assistantBridge`, see ChatComposer) with a cross in
  // it that goes back to the chat, which is left as it was. Once something
  // was said or written (`assistantTalked`) the box is at the foot again and
  // the assistant's conversation scrolls above it, in the transcript's
  // place. A phone has no room for the landing: there the box stays at the
  // foot from the start and the mark stands in the middle of the page above
  // it (the assistant lays that out itself), then its conversation.
  //
  // Over a conversation already begun the page does not change shape
  // (`assistantDocked`), on a phone as on a wide screen: the transcript
  // stays where it is and the assistant
  // is its mark alone, over the message box (drawn by ChatComposer,
  // `assistantDock`). What it is told there is a turn of that conversation
  // with the Assistant as its agent (`assistantChat`,
  // send/assistantInChat.js), written in it like any other, so the chat goes
  // on with the Assistant and no conversation of its own is made; the cross
  // gives the conversation back to what it talked to before the call
  // (`returnToRef`). Which of the
  // two it is is settled as it opens and kept until it closes, so the
  // assistant is one element throughout. A conversation with the Assistant
  // itself is not such a case: what the assistant shows is that conversation.
  const phone = usePhone();
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [assistantDocked, setAssistantDocked] = useState(false);
  // Sent away, and still drawn while its mark goes back to rest and fades
  // (ASSISTANT_LEAVE_MS). The box is the chat's again from the first moment.
  const [assistantLeaving, setAssistantLeaving] = useState(false);
  // One per opening: opened again while the last one leaves, it is a new one.
  const [assistantRun, setAssistantRun] = useState(0);
  // Where the assistant draws its own buttons (sound, settings) while it is
  // open: an element of the message box's (ChatComposer), handed to it.
  const [assistantSlot, setAssistantSlot] = useState(null);
  const convStartedRef = useRef(false);
  // What the conversation talked to when the assistant was called into it.
  const returnToRef = useRef(null);
  // The page as of the latest render, for the docked assistant's turns.
  const pageNowRef = useRef({});
  const assistantTurn = useCallback((args) => assistantChatTurn(pageNowRef.current, args), []);
  const assistantStop = useCallback(() => pageNowRef.current.stopGeneration?.(), []);
  const assistantChat = useMemo(() => ({ turn: assistantTurn, stop: assistantStop }), [assistantTurn, assistantStop]);
  const [assistantBridge] = useState(createAssistantBridge);
  // The component it is drawn with, picked when it is opened and kept while
  // it is open (the fetched one arriving meanwhile would start it over).
  const [AssistantView, setAssistantView] = useState(null);
  const openAssistant = useCallback(() => {
    setAssistantView(() => assistantLoaded || LazyAssistant);
    setAssistantDocked(convStartedRef.current);
    returnToRef.current = convStartedRef.current ? targetNow(pageNowRef.current) : null;
    setAssistantLeaving(false);
    setAssistantRun((n) => n + 1);
    setAssistantOpen(true);
    // Not on a phone, where the caret in the box brings the keyboard up over
    // a conversation that is about to be spoken.
    if (!phone) setTimeout(() => textareaRef.current?.focus(), 0);
  }, [phone]);
  const closeAssistant = useCallback(() => {
    returnFromAssistant(pageNowRef.current, returnToRef.current);
    returnToRef.current = null;
    // The mark is what goes out softly: over a begun conversation, or before
    // anything was said. Its own conversation gives way to the chat at once,
    // as does everything where motion is not wanted.
    const markAlone = assistantDocked || !assistantBridge.get()?.talked;
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (markAlone && !still) setAssistantLeaving(true);
    else setAssistantOpen(false);
    if (!phone) setTimeout(() => textareaRef.current?.focus(), 0);
  }, [assistantBridge, assistantDocked, phone]);
  const leaving = assistantOpen && assistantLeaving;
  useEffect(() => {
    if (!leaving) return undefined;
    const id = setTimeout(() => { setAssistantOpen(false); setAssistantLeaving(false); }, ASSISTANT_LEAVE_MS);
    return () => clearTimeout(id);
  }, [leaving]);
  // Whether the page and its box are the assistant's; while it leaves they
  // are the chat's already, and only the mark is still there.
  const assistantShown = assistantOpen && !leaving;
  // The wake phrase said on this page over a conversation already begun
  // (components/assistant/assistantCall.js): the assistant is called into
  // it, and what followed the name is told to it once it is there, as a
  // line that was said. Elsewhere on this page the call opens the
  // Assistant's own page, as on any other.
  const calledWithRef = useRef('');
  const [calls, setCalls] = useState(0);
  const takeAssistantCall = useCallback((command) => {
    if (!convStartedRef.current) return false;
    calledWithRef.current = String(command || '').trim();
    openAssistant();
    setCalls((n) => n + 1);
    return true;
  }, [openAssistant]);
  useAssistantCallTaker(takeAssistantCall);
  const assistantReady = useSyncExternalStore(
    assistantBridge.subscribe, () => Boolean(assistantBridge.get()?.ready), () => false);
  useEffect(() => {
    if (!assistantShown || !assistantReady || !calledWithRef.current) return;
    const command = calledWithRef.current;
    calledWithRef.current = '';
    assistantBridge.get()?.send?.(command, { spoken: true });
  }, [assistantBridge, assistantReady, assistantShown, calls]);
  // Read off the bridge as one yes or no, so the mark's every frame does not
  // redraw this page.
  const assistantTalked = useSyncExternalStore(
    assistantBridge.subscribe, () => Boolean(assistantBridge.get()?.talked), () => false);
  useEffect(() => {
    const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 1500));
    const cancel = window.cancelIdleCallback || clearTimeout;
    const id = idle(() => { loadAssistant().catch(() => {}); });
    return () => cancel(id);
  }, []);
  // The open conversation as of the last commit, for a turn's event handlers,
  // which outlive the render they were made in (see useChatSend).
  const currentConvIdRef = useRef(currentConvId);
  useLayoutEffect(() => { currentConvIdRef.current = currentConvId; }, [currentConvId]);
  // On a phone the conversation list is a drawer (ChatSidebar), open from the
  // top bar and closed again by picking or starting a conversation.
  const [listOpen, setListOpen] = useState(false);
  // Closed again whenever the URL moves to another conversation (adjusted while
  // rendering, not in an effect).
  const [listOpenFor, setListOpenFor] = useState(urlConvId);
  if (urlConvId !== listOpenFor) {
    setListOpenFor(urlConvId);
    setListOpen(false);
  }
  // The turns this tab is sending, one per conversation at most, so several
  // conversations can be answering at once (components/chat/useChatTurns.js).
  // `loading` is the open conversation's: declared here because both the
  // conversation store and the live-turn mirror below are steered by it.
  const {
    turns, begin: beginTurn, note: noteTurn, end: endTurn, get: getTurn, isRunning: isTurnRunning,
  } = useChatTurns();
  const loading = Boolean(currentConvId && turns[currentConvId]);
  // Every conversation being answered now, by anyone (the list marks them);
  // `turns` adds this tab's own the moment they are sent.
  const runningChats = useRunningChats();
  // The conversation list is server state, not browser state: the store loads
  // it, fetches the open chat's transcript, and writes changes back. What this
  // page sees is the array it has always mutated.
  // `paused` for a conversation with a turn running here: a reload triggered by
  // someone else's save would drop the turn this tab is in the middle of writing.
  const {
    conversations, setConversations, removeConversation, updateConversation, syncError, reloadChat,
    ready: chatsLoaded, unreadableId,
  } = useConversationStore(currentConvId, { paused: isTurnRunning });
  // A new chat's title, named by its agent once the first answer is in.
  useChatTitles({ turns, conversations, setConversations });
  const [connectorBindings, setConnectorBindings] = useState([]);
  const [telegramSending, setTelegramSending] = useState(false);
  const [telegramError, setTelegramError] = useState('');

  const [input, setInput] = useState('');
  const [pendingAttachments, setPendingAttachments] = useState([]);
  const [attachmentError, setAttachmentError] = useState('');
  // Hub records attached to the next message — {kind, id, label, icon, url}.
  // Separate from pendingAttachments: a reference is a pointer the server
  // resolves at send time, not a payload the browser carries.
  const [pendingReferences, setPendingReferences] = useState([]);
  // The paperclip's menu (a file, or one of the entity kinds) and the kind the
  // picker modal is open on (null = closed).
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [pickerKind, setPickerKind] = useState(null);
  const [contextKinds, setContextKinds] = useState([]);
  const [processOpen, setProcessOpen] = useState(() => {
    try { return localStorage.getItem(PROCESS_OPEN_KEY) === '1'; } catch { return false; }
  });
  // Artifacts (views, code and files) is the column beside the transcript
  // (ChatSidePanel); Process, in chat view only, is a column of its own.
  // The snippet the Artifacts panel should show next: set by "Open in Code panel"
  // on a code block in a reply, `{ view, nonce }` so opening the same one
  // twice still selects it.
  const [codeFocus, setCodeFocus] = useState(null);
  // 'chat' = clean message bubbles (default). 'build' = full inline transcript
  // (messages + thinking + plan + tool calls).
  // Shared with every chat embedded in other pages (components/chat/viewMode.js).
  const [viewMode, setViewMode] = useChatViewMode();
  const [artifactsOpen, setArtifactsOpen] = useState(() => {
    try {
      return localStorage.getItem(ARTIFACTS_OPEN_KEY) === '1' || localStorage.getItem(CODE_OPEN_KEY) === '1';
    } catch { return false; }
  });
  const [artifactsFull, setArtifactsFull] = useState(() => {
    try { return localStorage.getItem(ARTIFACTS_FULL_KEY) === '1'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem(ARTIFACTS_FULL_KEY, artifactsFull ? '1' : '0'); } catch { /* storage unavailable */ }
  }, [artifactsFull]);
  // Latest cumulative diff per file path for the current conversation.
  // Shape: { [path]: { op, path, diff, additions, deletions, binary, truncated, run_id } }
  const [artifacts, setArtifacts] = useState({});
  const [activeRunId, setActiveRunId] = useState(null);
  const [processLoading, setProcessLoading] = useState(false);
  const [processError, setProcessError] = useState('');
  // Where the current turn is inside an imported agent's own graph, folded by
  // components/graphRun.js. Lights the mirror while the run is in flight; the
  // record of the path is the timeline stored with the message.
  const [graphRun, setGraphRun] = useState(EMPTY_GRAPH_RUN);
  const [processInsights, setProcessInsights] = useState({
    messages: [],
    tools: [],
    thinking: [],
    message_runs: [],
    token_usage: { inbound_tokens: 0, outbound_tokens: 0, total_tokens: 0 },
    context_peak: 0,
    context_window_tokens: 0,
  });

  // Persist the process-panel open state so it survives leaving and returning to
  // the Chat page (the component unmounts on navigation, resetting React state).
  useEffect(() => {
    try { localStorage.setItem(PROCESS_OPEN_KEY, processOpen ? '1' : '0'); } catch { /* storage unavailable */ }
  }, [processOpen]);

  useEffect(() => {
    try {
      localStorage.setItem(ARTIFACTS_OPEN_KEY, artifactsOpen ? '1' : '0');
      localStorage.removeItem(CODE_OPEN_KEY);
    } catch { /* storage unavailable */ }
  }, [artifactsOpen]);

  const [commandMenuOpen, setCommandMenuOpen] = useState(false);
  const [commandMenuIndex, setCommandMenuIndex] = useState(0);

  // session_id from the backend — used to subscribe to continuation SSE
  const [sessionId, setSessionId] = useState(null);

  const continuationMsgIdRef = useRef(null);   // active continuation bubble on the session channel
  const textareaRef = useRef(null);
  const fileInputRef = useRef(null);
  const loadedRunIdsRef = useRef(new Set());   // tracks which run_ids have been fetched
  const processInsightsRef = useRef(processInsights); // used inside loadProcessData to check if silent

  // ---- derived state ----
  // Top (normal) chat list: never show telegram-origin convs here — they live
  // in the dedicated Telegram panel below.
  // A conversation with the Assistant stays in the workspace it started in,
  // like any other (routes/chats.py lists them the same way).
  const visibleConversations = useMemo(() => {
    // A connector's chats are listed under their connector at the foot of the list.
    const ours = conversations.filter((c) => !CONNECTOR_ORIGINS.has(c.origin));
    if (!selectedWorkspace || selectedWorkspace === 'default') return ours;
    return ours.filter((c) => c.workspace === selectedWorkspace);
  }, [conversations, selectedWorkspace]);

  // Strict workspace isolation: a Telegram binding is shown only when its
  // workspace exactly matches the active workspace. The `default` selection
  // matches only bindings that explicitly point at `default` (no fallback to
  // "show everything"), so each workspace owns its slice of the Telegram thread.
  const visibleConnectorBindings = useMemo(() => {
    if (!selectedWorkspace) return [];
    return connectorBindings.filter((b) => (b.workspace || null) === selectedWorkspace);
  }, [connectorBindings, selectedWorkspace]);

  const currentConnectorBinding = useMemo(() => {
    if (!currentConvId) return null;
    return connectorBindings.find((b) => b.conversation_id === currentConvId) || null;
  }, [connectorBindings, currentConvId]);

  const currentConv = conversations.find((c) => c.id === currentConvId) || null;
  // A stable fallback (EMPTY_MESSAGES): a fresh `[]` per render would re-run
  // every effect that watches the transcript.
  const currentMessages = currentConv?.messages;
  const messages = currentMessages || EMPTY_MESSAGES;
  // ---- what is not known yet ----
  // The page is drawn before its data: the agents, the list of chats and the
  // open chat's transcript each arrive on their own. Drawing every step in
  // between showed, in a row, an empty chat with a nameless agent, the same
  // with the workspace's default agent, the same with the chat's own agent,
  // and only then the chat. So what is still being read is drawn as nothing
  // (or as a loader, when it takes long), never as "empty":
  // `convReading`: the conversation in the address is not here yet: the list
  // has not arrived, or its transcript has not. Not a connector's thread,
  // which the store leaves unhydrated on purpose, and not one whose read
  // failed.
  const convReading = Boolean(currentConvId) && (currentConv
    ? (currentConv._hydrated === false && !CONNECTOR_ORIGINS.has(currentConv.origin)
      && !currentConnectorBinding && unreadableId !== currentConvId)
    : !chatsLoaded);
  // `targetPending`: who the page talks to is not settled yet: the agents
  // are not in, or the conversation that names its own agent is not.
  const targetPending = !listsLoaded.agents || (Boolean(currentConvId) && !currentConv && !chatsLoaded);
  // As the app starts, the start screen stays up until all of it is in
  // (src/lib/boot.js), so the page is first seen complete.
  useBootHold(!chatsLoaded || convReading || !listsLoaded.agents || !listsLoaded.flows || !listsLoaded.teams
    || (Boolean(selectedWorkspace) && !listsLoaded.projects));

  // Whether the open conversation has begun, for `openAssistant`: it has
  // messages, or they are still being read (`_hydrated`).
  useLayoutEffect(() => {
    convStartedRef.current = Boolean(currentConv) && !['assistant', 'mirror'].includes(currentConv.origin)
      && (messages.length > 0 || currentConv._hydrated === false);
  }, [currentConv, messages]);
  // Context fill for the open conversation: whatever the most recent turn that
  // reported it left behind. Read off the transcript rather than tracked live,
  // so it is still right after a reload or a switch between conversations, and
  // empties by itself when /clear empties the messages.
  const contextUsage = useMemo(() => {
    const m = (currentMessages || []).findLast((x) => x?.context_window || x?.context_overflow);
    if (!m) return { used: 0, window: 0, overflow: false };
    return {
      used: m.context_used || 0,
      window: m.context_window || 0,
      overflow: Boolean(m.context_overflow),
    };
  }, [currentMessages]);
  const conversationRunIds = useMemo(() => {
    const ids = new Set();
    // `assistant` is a reply in a conversation with the Assistant (routes/assistant.py).
    for (const m of (currentMessages || [])) {
      if ((m?.role === 'agent' || m?.role === 'assistant') && m?.run_id) ids.add(String(m.run_id));
    }
    return ids;
  }, [currentMessages]);

  // A turn someone else is running in this same conversation — another tab,
  // another device, Telegram, an agent writing to its own inbox. It is mirrored
  // live and never saved: the tab that ran it writes the transcript, and this
  // mirror steps aside as soon as that lands (hence the run ids above).
  // `muted` while this tab is the one sending: it renders its own stream and
  // would otherwise draw every token twice.
  const liveTurnSeen = useLiveChatTurn(currentConvId, {
    muted: loading,
    resolvedRunIds: conversationRunIds,
    keepResolved: true,
  });
  // The transcript's last bubble can be a reply still being written: the page
  // sending it saves as it streams, and a page that was left mid-turn saved it
  // that way last. While the live mirror follows that run it draws the bubble
  // instead, so the reply keeps moving rather than standing at the last save.
  const unfinishedRunId = useMemo(() => {
    const last = messages[messages.length - 1];
    return last?.role === 'agent' && last.run_id && last.duration_ms == null
      && last.total_tokens == null && !last.error && !last.stopped
      ? String(last.run_id) : null;
  }, [messages]);
  const mirrorTakesOver = Boolean(
    !loading && unfinishedRunId && liveTurnSeen?.runId && String(liveTurnSeen.runId) === unfinishedRunId,
  );
  const liveTurn = mirrorTakesOver || (liveTurnSeen && !liveTurnSeen.resolved) ? liveTurnSeen : null;
  const liveMessages = useMemo(() => {
    if (!liveTurn) return [];
    const bubbles = [];
    // Taking over a stored bubble: the person's message is stored above it.
    if (!mirrorTakesOver && liveTurn.notice) {
      bubbles.push({ id: 'live-notice', role: 'system', notice: liveTurn.notice, content: '' });
    }
    // A conversation opened with its message stored (a scheduled run) already
    // shows it as the last bubble.
    const lastStored = messages[messages.length - 1];
    const userStored = lastStored?.role === 'user'
      && String(lastStored.content || '').trim() === (liveTurn.user || '').trim();
    if (!mirrorTakesOver && !userStored && (liveTurn.user || '').trim()) {
      bubbles.push({ id: 'live-user', role: 'user', content: liveTurn.user });
    }
    // A turn that changed hands: each handing agent's reply, then the agent
    // answering now, under the divider its handoff draws.
    const handoffs = liveTurn.handoffs || [];
    bubbles.push(...liveHandoffBubbles(handoffs));
    bubbles.push({
      id: 'live-agent',
      role: 'agent',
      ...(handoffs.length ? { handoff: handoffs[handoffs.length - 1] } : {}),
      agent_id: liveTurn.agentId || selectedAgent,
      content: liveTurn.text,
      reasoning: liveTurn.thinking,
      thinking_live: liveTurn.thinkingLive,
      ...(() => {
        const call = liveTurn.tools.find((x) => x.output === null && x.error === null);
        return { running_tool: call?.tool || null, running_tool_input: call?.input ?? null };
      })(),
      error: liveTurn.status === 'failed',
      run_id: liveTurn.runId,
    });
    return bubbles;
  }, [liveTurn, mirrorTakesOver, selectedAgent, messages]);
  // What the feed renders: the stored transcript, plus the mirrored turn while
  // one is in flight. The mirror is appended here and nowhere else, so nothing
  // downstream of `messages` (persistence, context fill, run ids) ever sees it.
  // The files a background run wrote are listed under the reply to its
  // notice (components/chat/noticeFiles.js).
  const renderedMessages = useMemo(() => {
    if (!liveMessages.length) return withNoticeFiles(messages);
    const stored = mirrorTakesOver ? messages.slice(0, -1) : messages;
    return withNoticeFiles([...stored, ...liveMessages]);
  }, [messages, liveMessages, mirrorTakesOver]);
  // Build-view timelines for messages stored before the trail was kept with
  // the chat (components/chatStore.js stores it now, clipped). Reconstructed
  // per run_id from the server-fetched process insights, the same reasoning
  // and tools merge the Process graph uses, so the Build view shows tools and
  // thoughts for those too, not just the final text. Consumed only in build view.
  const runTimelineByRunId = useMemo(() => {
    const map = {};
    for (const mr of (processInsights.message_runs || [])) {
      const rid = String(mr?.run_id || '');
      if (!rid) continue;
      const merged = [
        ...((mr.reasoning || []).map((r) => ({ step: r.step, entry: { type: 'reasoning', kind: r.kind || 'think', step: r.step, content: r.content } }))),
        ...((mr.tools || []).map((t) => ({ step: t.step, entry: { type: 'tool', step: t.step, tool: t.tool, input: t.input, output: t.output, status: t.status } }))),
      ].sort((a, b) => (a.step ?? Infinity) - (b.step ?? Infinity));
      const timeline = merged.map((m) => m.entry);
      // The final response text follows the tool/thought steps.
      if ((mr.output || '').trim()) timeline.push({ type: 'text', text: mr.output });
      map[rid] = timeline;
    }
    return map;
  }, [processInsights]);

  const agentName = agents.find((a) => a.id === selectedAgent)?.name || selectedAgent || 'Agent';
  // Whether the composer has something to send to, and what it says while it
  // waits. Derived once for all three target modes so a new mode cannot be
  // added to one control and forgotten in the next.
  const hasTarget = Boolean(targetId(targetMode, { selectedAgent, selectedFlow, selectedTeam }));
  const composerPlaceholder = (() => {
    // Not "no agent" while the agents are still on their way.
    if (targetPending) return '';
    if (targetMode === 'flow') {
      return selectedFlow
        ? t('chat.placeholders.flow', { name: flows.find((f) => f.id === selectedFlow)?.name || '' })
        : t('chat.placeholders.pickFlow');
    }
    if (targetMode === 'team') {
      return selectedTeam
        ? t('chat.placeholders.team', { name: teams.find((tm) => tm.team_id === selectedTeam)?.name || '' })
        : t('chat.placeholders.pickTeam');
    }
    return selectedAgent
      ? t('chat.placeholders.agent', { name: agents.find((a) => a.id === selectedAgent)?.name || selectedAgent })
      : t('chat.placeholders.noAgent');
  })();
  const _agentObj = agents.find((a) => a.id === selectedAgent) || {};
  // Present only for an imported agent that publishes its own shape; every
  // other agent leaves the mirror out of the panel entirely.
  const agentTopology = _agentObj.remote?.topology || null;
  // The highlight belongs to the run being watched, not to the page: switching
  // agent or conversation leaves a lit node that nothing is running in.
  // Reset while rendering when either changes, not in an effect.
  const graphRunKey = `${selectedAgent}|${currentConvId}`;
  const [graphRunFor, setGraphRunFor] = useState(graphRunKey);
  if (graphRunKey !== graphRunFor) {
    setGraphRunFor(graphRunKey);
    setGraphRun(EMPTY_GRAPH_RUN);
  }
  // A snippet opened from a reply belongs to that conversation: the Code panel
  // of the next one must not pick it up again when it refetches its list.
  const [codeFocusFor, setCodeFocusFor] = useState(currentConvId);
  if (currentConvId !== codeFocusFor) {
    setCodeFocusFor(currentConvId);
    setCodeFocus(null);
  }
  // provider/model are top-level fields on AgentSpec
  const agentProvider = _agentObj.provider || 'inherit';
  const agentModel = _agentObj.model || '';
  // GET /api/agents?workspace= already applies the workspace's
  // allowed_agents (system agents and its own agents always pass, no list
  // means no restriction), so the list it returns is the list to offer.
  const selectableAgents = agents;

  const allCommands = useMemo(() => {
    const agentCmds = agents.find((a) => a.id === selectedAgent)?.commands || [];
    return [...GLOBAL_COMMANDS, ...agentCmds];
  }, [agents, selectedAgent]);

  const commandSuggestions = useMemo(() => {
    if (!commandMenuOpen) return [];
    const query = input.toLowerCase();
    return allCommands.filter((cmd) => cmd.name.toLowerCase().startsWith(query));
  }, [commandMenuOpen, input, allCommands]);

  // A chat turn running in the open conversation that this page is not
  // sending: another tab's, another device's, or this tab's own from before
  // the Chat page was left. The composer can still talk to it (useChatSteering).
  // A Telegram thread's turns are the bot's, and its composer replies as the bot.
  const liveRunId = (
    !loading && !currentConnectorBinding && targetMode === 'agent'
    && liveTurnSeen?.status === 'running' && ['chat', 'steer'].includes(liveTurnSeen.source)
  ) ? (liveTurnSeen.runId || null) : null;

  // ---- sync URL → state ----
  // Adjusted while rendering when the URL moves, not in an effect.
  const [seenUrlConvId, setSeenUrlConvId] = useState(urlConvId);
  if (urlConvId !== seenUrlConvId) {
    setSeenUrlConvId(urlConvId);
    setCurrentConvId(urlConvId || null);
    // Another conversation was picked: the page is that conversation again.
    setAssistantOpen(false);
  }

  // ---- close the active conversation when its workspace doesn't match ----
  // Each workspace owns its own chat history; switching workspace should drop
  // the current conv and land on the start page rather than show a chat that
  // belongs to a different workspace.
  useEffect(() => {
    if (!currentConvId) return;
    if (!selectedWorkspace) return;
    // The Telegram binding takes priority — it carries the authoritative workspace
    // for any conv promoted from a binding (the local conv may not exist yet).
    const tgBinding = connectorBindings.find((b) => b.conversation_id === currentConvId);
    if (tgBinding) {
      if ((tgBinding.workspace || null) !== selectedWorkspace) {
        navigate('/chat');
      }
      return;
    }
    const conv = conversations.find((c) => c.id === currentConvId);
    if (!conv) return;
    // For non-Telegram conversations, the `default` selection means "no filter",
    // matching the current visibleConversations behaviour.
    if (selectedWorkspace === 'default') return;
    if ((conv.workspace || null) !== selectedWorkspace) {
      navigate('/chat');
    }
  }, [selectedWorkspace, currentConvId, connectorBindings, conversations, navigate]);

  // Persistence lives in useConversationStore: changes to `conversations` are
  // debounced into `PUT /api/chats/{id}` rather than rewritten into localStorage.

  // ---- load agents ----
  useEffect(() => {
    getAgents(selectedWorkspace || 'default')
      .then((r) => { setAgents(r.data || []); })
      .catch(() => {})
      .finally(() => markLoaded('agents'));
  }, [selectedWorkspace, markLoaded]);

  // ---- load flows (re-runs when workspace changes so we see workspace-bound flows) ----
  useEffect(() => {
    listFlows(selectedWorkspace || undefined)
      .then((r) => setFlows(r.data || []))
      .catch(() => setFlows([]))
      .finally(() => markLoaded('flows'));
  }, [selectedWorkspace, markLoaded]);

  // ---- load teams (workspace-scoped, same as flows) ----
  useEffect(() => {
    getTeams(selectedWorkspace || undefined)
      .then((r) => setTeams(r.data?.teams || []))
      .catch(() => setTeams([]))
      .finally(() => markLoaded('teams'));
  }, [selectedWorkspace, markLoaded]);

  useChatTelegram({
    currentConnectorBinding, messages, setConversations, setSessionId,
    setConnectorBindings,
  });
  // ---- load projects for selected workspace ----
  // Leaving every workspace clears what was loaded for the last one (adjusted
  // while rendering).
  const [seenWorkspace, setSeenWorkspace] = useState(selectedWorkspace);
  if (selectedWorkspace !== seenWorkspace) {
    setSeenWorkspace(selectedWorkspace);
    if (!selectedWorkspace) {
      setProjects([]);
      setSelectedProject('');
    }
  }
  useEffect(() => {
    if (!selectedWorkspace) return;
    getProjects(selectedWorkspace)
      .then((r) => setProjects(r.data || []))
      .catch(() => setProjects([]))
      .finally(() => markLoaded('projects'));
  }, [selectedWorkspace, markLoaded]);

  // ---- the open conversation decides what the page talks to ----
  // Its stored target (agent, flow or team) is followed whenever it changes:
  // opening it by link or after a reload, a handoff moving it to another
  // agent (chat/handoff.js), or another tab changing it. A pick in the top
  // bar writes the conversation too, so it never fights this. Adjusted while
  // rendering, like the URL sync above.
  // Primitive copies of the fields: handing the object itself to a function
  // makes the React Compiler treat it as mutable and drop the memos above.
  const convTarget = conversationTarget(currentConv ? {
    id: String(currentConv.id), target_mode: String(currentConv.target_mode || ''),
    agent_id: String(currentConv.agent_id || ''), flow_id: String(currentConv.flow_id || ''),
    team_id: String(currentConv.team_id || ''),
  } : null, selectableAgents.map((a) => a.id));
  const [seenConvTarget, setSeenConvTarget] = useState(null);
  const followTarget = convTarget && convTarget.key !== seenConvTarget ? convTarget : null;
  // The agent picked here in this render, for the validity check below
  // (state set while rendering is only read on the next render).
  const followedAgent = followTarget?.targetMode === 'agent' ? followTarget.agentId : null;
  if (followTarget) {
    setSeenConvTarget(followTarget.key);
    if (followTarget.targetMode === 'flow') {
      setTargetMode('flow');
      setSelectedFlow(followTarget.flowId);
    } else if (followTarget.targetMode === 'team') {
      setTargetMode('team');
      setSelectedTeam(followTarget.teamId);
    } else if (followedAgent) {
      setTargetMode('agent');
      if (followedAgent !== selectedAgent) setSelectedAgent(followedAgent);
    }
  }

  // ---- and the project the top bar shows ----
  // The open conversation's project (or none), however it was opened: the
  // list, a link, a reload, where its record arrives after the page does. A
  // turn is scoped to the record's project, not to the picker. With no
  // conversation open the picker is the person's, for the chat they start.
  const convProjectKey = currentConv ? `${currentConv.id}|${currentConv.project_id || ''}` : '';
  const [seenConvProject, setSeenConvProject] = useState('');
  if (convProjectKey !== seenConvProject) {
    setSeenConvProject(convProjectKey);
    if (currentConv) setSelectedProject(currentConv.project_id || '');
  }

  // ---- a conversation with the Assistant opens with the Assistant picked ----
  // However it was opened (the list, a link, a reload), once per opening: the
  // person may pick another agent after that, and the next message then
  // starts a conversation with it (components/chat/send/assistantThread.js).
  const pickedForConvRef = useRef(null);
  useEffect(() => {
    if (!currentConv || pickedForConvRef.current === currentConv.id) return;
    pickedForConvRef.current = currentConv.id;
    if (currentConv.origin !== 'assistant') return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- follows the opened conversation, once per opening
    setTargetMode('agent');
    setSelectedAgent(ASSISTANT_AGENT_ID);
  }, [currentConv]);

  // ---- ensure selected agent is valid for current workspace ----
  // Adjusted while rendering, so the page never draws an agent the workspace
  // does not offer.
  const agentNow = followedAgent || selectedAgent;
  if (!selectableAgents.length) {
    if (selectedAgent) setSelectedAgent('');
  } else if (!selectableAgents.some((a) => a.id === agentNow)) {
    const defaultAgent = selectableAgents.find((a) => a.is_default_chat_agent);
    setSelectedAgent((defaultAgent || selectableAgents[0]).id);
  }

  // ---- focus textarea on mount and whenever loading ends ----
  useEffect(() => {
    textareaRef.current?.focus();
  }, []);  // mount only

  useEffect(() => {
    if (!loading) {
      // Defer by one tick so React finishes re-enabling the textarea first
      const t = setTimeout(() => textareaRef.current?.focus(), 0);
      return () => clearTimeout(t);
    }
  }, [loading]);

  // Select latest run when switching conversations
  // Adjusted while rendering whenever the conversation or its record changes.
  const [runPickedId, setRunPickedId] = useState(undefined);
  const [runPickedConv, setRunPickedConv] = useState(undefined);
  if (runPickedId !== currentConvId || runPickedConv !== currentConv) {
    setRunPickedId(currentConvId);
    setRunPickedConv(currentConv);
    if (!currentConv) {
      setActiveRunId(null);
    } else {
      const latestRunMsg = [...(currentConv.messages || [])]
        .reverse()
        .find((m) => m.role === 'agent' && m.run_id);
      setActiveRunId(latestRunMsg?.run_id || null);
    }
  }

  // Merge a streamed/persisted artifact into the per-path map (last write wins).
  const mergeArtifact = useCallback((art) => {
    if (!art || !art.path) return;
    setArtifacts((prev) => ({ ...prev, [art.path]: { ...art } }));
  }, []);

  useChatSessionStream({
    continuationMsgIdRef, currentConvId, mergeArtifact, messages, sessionId,
    setActiveRunId, setConversations,
  });

  // The runs' data feeds both the Process panel and the artifacts (file diffs
  // arrive with a run's insights), so either panel being open asks for it.
  const runDataWanted = processOpen || artifactsOpen;
  const { loadProcessData } = useChatProcess({
    activeRunId, continuationMsgIdRef, conversationRunIds, currentConvId, loadedRunIdsRef,
    loading, processInsights, processInsightsRef, processOpen: runDataWanted, setArtifacts,
    setProcessError, setProcessInsights, setProcessLoading, setSessionId, t, viewMode,
  });
  // Back in a conversation whose turn is still running: the panels were reset
  // for it above, and the turn's run and session (said before the switch) are
  // what they follow until it ends.
  // Adjusted while rendering when the conversation changes (and on the first
  // render), reading the turn from `turns` state, which mirrors the turn ref.
  const [turnAdoptedFor, setTurnAdoptedFor] = useState(undefined);
  if (turnAdoptedFor !== (currentConvId ?? null)) {
    setTurnAdoptedFor(currentConvId ?? null);
    const turn = currentConvId ? turns[currentConvId] : null;
    if (turn?.sessionId) setSessionId(turn.sessionId);
    if (turn?.runId) setActiveRunId(turn.runId);
  }

  const { codeRows, codeListLoading, codeListError } = useConversationCode({
    conversationRunIds, currentConvId, codeFocus, t,
  });
  // What the two panel buttons count: files and views the turns produced
  // (code views belong to the Code panel, so they are counted there only).
  const artifactViews = useMemo(() => {
    const codeIds = new Set(codeRows.map((r) => r.view_id));
    return conversationViews(messages).filter((v) => v.view_kind !== 'code' && !codeIds.has(v.view_id));
  }, [messages, codeRows]);
  // The files the turns' own runs changed, after those of the background
  // runs they were woken by (a later change by the agent wins).
  const noticeArtifacts = useNoticeArtifacts(renderedMessages, artifactsOpen);
  // Under both, the files each reply lists (its saved `files`): the runs'
  // diffs load only while a panel is open, so a conversation opened with the
  // panels closed still has its files, and the button counts them.
  const replyArtifacts = useMemo(() => conversationArtifacts(messages), [messages]);
  const shownArtifacts = useMemo(
    () => ({ ...replyArtifacts, ...noticeArtifacts, ...artifacts }),
    [replyArtifacts, noticeArtifacts, artifacts],
  );
  // Files or Diff: the panel lists, and the button counts, by it.
  const [artifactsMode, setArtifactsMode] = useArtifactsMode();
  // The fenced blocks of the replies count as code too, until one is saved as
  // a view (then it is a row). Saved ids are kept for this page visit only.
  const replyBlocks = useMemo(() => replyCodeBlocks(messages), [messages]);
  const [savedReplyIds, setSavedReplyIds] = useState(() => new Set());
  const markReplySaved = useCallback((id) => {
    setSavedReplyIds((prev) => { const next = new Set(prev); next.add(id); return next; });
  }, []);
  const codeCount = codeRows.length + replyBlocks.filter((b) => !savedReplyIds.has(b.id)).length;
  // The Artifacts button counts all three: files, views and code.
  const artifactCount = listedArtifacts(shownArtifacts, artifactsMode).length + artifactViews.length + codeCount;

  const {
    resizeTextarea, onPickFiles, addQuote, removeAttachment, toggleAttachmentStore,
    addReferences, removeReference, addWorkspaceFiles,
  } = useChatComposerInput({
    attachMenuOpen, contextKinds, pendingAttachments, selectedWorkspace,
    setAttachmentError, setContextKinds, setPendingAttachments, setPendingReferences,
    textareaRef,
  });

  // Discuss over a selection (SelectionDiscuss): the passage goes to the
  // composer as a quote. From the Artifacts column at full width the
  // conversation comes back, since that is where the composer is.
  const quoteSelection = useCallback((pick) => {
    addQuote({ text: pick.text, label: quoteLabel(t, pick) });
    setArtifactsFull(false);
  }, [addQuote, t, setArtifactsFull]);

  // ---- new conversation ----
  // Don't create a conversation record yet — just land on the empty start page.
  // sendMessage lazily creates the conversation when the first message is sent,
  // so repeated "New chat" clicks never pile up empty conversations in the list.
  const newConversation = useCallback(() => {
    setAssistantOpen(false);
    setCurrentConvId(null);
    setInput('');
    setListOpen(false);
    navigate('/chat');
    setTimeout(() => textareaRef.current?.focus(), 0);
  }, [navigate]);

  // ---- delete conversation ----
  const deleteConversation = useCallback((id, e) => {
    e.stopPropagation();
    const conv = conversations.find((c) => c.id === id);
    const label = conv?.title || t('chat.thisConversation');
    if (!window.confirm(t('chat.confirmDeleteConversation', { label }))) return;
    removeConversation(id);
    if (currentConvId === id) navigate('/chat');
  }, [conversations, currentConvId, navigate, removeConversation, t]);

  // ---- rename, move to a project (the chat list's row menu) ----
  const renameConversation = useCallback((id, title) => {
    const next = String(title || '').trim();
    const conv = conversations.find((c) => c.id === id);
    if (!next || !conv || next === conv.title) return;
    updateConversation(id, { title: next });
  }, [conversations, updateConversation]);

  // The open conversation's project is the one the top bar shows and the next
  // turn is scoped to, so the picker follows the move.
  const moveConversation = useCallback((id, projectId) => {
    const next = projectId || null;
    const conv = conversations.find((c) => c.id === id);
    if (!conv || (conv.project_id || null) === next) return;
    updateConversation(id, { project_id: next });
    if (id === currentConvId) setSelectedProject(next || '');
  }, [conversations, currentConvId, updateConversation]);

  // ---- slash command selection ----
  const selectCommand = useCallback(async (cmd) => {
    setCommandMenuOpen(false);
    setCommandMenuIndex(0);
    if (cmd.name === '/clear') {
      if (currentConvId) {
        setConversations((prev) => prev.map((c) => c.id === currentConvId ? { ...c, messages: [] } : c));
      }
      setInput('');
      return;
    }
    if (cmd.name === '/new') {
      setCurrentConvId(null);
      setInput('');
      setTimeout(() => textareaRef.current?.focus(), 0);
      return;
    }
    if (cmd.name === '/help') {
      const lines = allCommands
        .map((c) => `**${c.name}** — ${c.descriptionKey ? t(c.descriptionKey) : c.description}`)
        .join('\n');
      const helpMsg = { id: genId(), role: 'agent', content: `${t('chat.availableCommands')}\n\n${lines}`, error: false };
      if (currentConvId) {
        setConversations((prev) => prev.map((c) => c.id === currentConvId ? { ...c, messages: [...c.messages, helpMsg] } : c));
      }
      setInput('');
      return;
    }
    if (cmd.name === '/config') {
      const agentObj = agents.find((a) => a.id === selectedAgent) || {};
      const inherit = t('chat.inheritGlobal');
      const provider = agentObj.provider || inherit;
      const model = agentObj.model || inherit;
      const baseUrl = agentObj.base_url || '—';
      const temperature = agentObj.temperature != null ? agentObj.temperature : inherit;
      const maxTokens = agentObj.max_tokens != null ? agentObj.max_tokens : inherit;
      const tools = (agentObj.tools || []).length > 0 ? (agentObj.tools || []).join(', ') : '—';
      const streaming = agentObj.streaming ? t('common.yes') : t('common.no');
      const verbose = agentObj.verbose ? t('common.yes') : t('common.no');
      setInput('');
      let systemPrompt = agentObj.system_prompt || '';
      try {
        const defResp = await getAgentDefinition(selectedAgent);
        systemPrompt = defResp.data?.system_prompt || systemPrompt;
      } catch { /* keep the default system prompt */ }
      const lines = [
        `**${t('chat.config.agent')}:** ${agentObj.name || selectedAgent} (\`${agentObj.id || selectedAgent}\`)`,
        `**${t('chat.config.description')}:** ${agentObj.description || '—'}`,
        ``,
        `**${t('chat.config.provider')}:** ${provider}`,
        `**${t('chat.config.model')}:** ${model}`,
        `**${t('chat.config.baseUrl')}:** ${baseUrl}`,
        `**${t('chat.config.temperature')}:** ${temperature}`,
        `**${t('chat.config.maxTokens')}:** ${maxTokens}`,
        `**${t('chat.config.streaming')}:** ${streaming}`,
        `**${t('chat.config.verbose')}:** ${verbose}`,
        ``,
        `**${t('chat.config.tools')}:** ${tools}`,
        ``,
        `**${t('chat.config.systemPrompt')}:**\n${systemPrompt || '—'}`,
      ].join('\n');
      const configMsg = { id: genId(), role: 'agent', content: lines, error: false };
      if (currentConvId) {
        setConversations((prev) => prev.map((c) => c.id === currentConvId ? { ...c, messages: [...c.messages, configMsg] } : c));
      }
      return;
    }
    setInput(cmd.template);
    setTimeout(() => textareaRef.current?.focus(), 0);
  }, [agents, allCommands, currentConvId, selectedAgent, setConversations, t]);

  // Auto mode: every confirmation of this conversation accepted without a card.
  const autoMode = useAutoMode({
    currentConv, setConversations, workspace: currentConv?.workspace || selectedWorkspace,
  });
  const { sendMessage } = useChatSend({
    agents: selectableAgents, autoMode, beginTurn, clientId, conversations, currentConvId, currentConvIdRef, endTurn, input,
    isTurnRunning, loadProcessData, mergeArtifact, navigate, noteTurn, pendingAttachments,
    pendingReferences, processOpen: runDataWanted, reloadChat, selectCommand, selectedAgent, selectedFlow,
    selectedProject, selectedTeam, selectedWorkspace, setActiveRunId, setAttachmentError,
    setConversations, setCurrentConvId, setGraphRun, setInput, setPendingAttachments,
    setPendingReferences, setProcessInsights, setSelectedAgent, setSessionId, setTargetMode, stream, t,
    targetMode, teams, textareaRef,
  });
  // A file a turn changed, clicked in the chat: shown in the Artifacts
  // column, which opens for it; the file's own page is a click further.
  // `{ key, nonce }`, so the same file clicked twice is picked again.
  const [artifactPick, setArtifactPick] = useState(null);
  // A file the panel has not loaded yet (its run's data comes when the panel
  // opens, an older turn's maybe never) is listed from the reply's own entry
  // meanwhile, so the click always lands on it.
  const showFileInArtifacts = useCallback((path, file = null) => {
    if (file?.path) {
      // A timeline step's entry has its `type` too; the panel's do not.
      const { type: _step, ...change } = file;
      setArtifacts((prev) => (prev[file.path] ? prev : { ...prev, [file.path]: change }));
    }
    setArtifactPick({ key: `file:${path}`, nonce: Date.now() });
    setArtifactsOpen(true);
  }, []);

  const jumpToArtifact = useCallback((path) => {
    setTimeout(() => {
      const el = document.querySelector(`[data-artifact-path="${CSS.escape(path)}"]`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 50);
  }, []);

  // Stops one conversation's turn; the others keep running. A turn this tab
  // sent is aborted here (one stopped before it named its run is stopped when
  // it does, channelStream); anyone else's (another tab or device, Telegram)
  // is stopped by its run, asked of the server when it is not the open one.
  const stopConversation = useCallback(async (convId) => {
    if (!convId) return;
    const open = convId === currentConvId;
    const turn = getTurn(convId);
    if (turn) {
      turn.ctrl.abort();
      if (turn.stop) {
        turn.stop();
      } else {
        const runId = turn.runId || (open ? activeRunId : null);
        if (runId) stopMessage(runId).catch(() => {});
      }
      endTurn(convId);
      return;
    }
    if (open && liveRunId) {
      stopMessage(liveRunId).catch(() => {});
      return;
    }
    try {
      const { data } = await getChatLive(convId);
      const live = data?.turn;
      if (live?.status === 'running' && live.run_id) await stopMessage(live.run_id);
    } catch { /* gone already, or not ours to stop */ }
  }, [activeRunId, currentConvId, endTurn, getTurn, liveRunId]);

  const stopGeneration = useCallback(() => stopConversation(currentConvId), [currentConvId, stopConversation]);
  useLayoutEffect(() => {
    pageNowRef.current = {
      agents: selectableAgents, currentConvId, isTurnRunning, selectedAgent, selectedFlow, selectedTeam,
      sendMessage, setConversations, setSelectedAgent, setSelectedFlow, setSelectedTeam, setTargetMode,
      stopGeneration, t, targetMode,
    };
  }, [selectableAgents, currentConvId, isTurnRunning, selectedAgent, selectedFlow, selectedTeam, sendMessage,
    setConversations, stopGeneration, t, targetMode]);

  // True only when the conversation's binding workspace matches the active workspace.
  // Reply-as-bot is forbidden across workspaces to keep the Telegram surface
  // anchored to whichever workspace the operator is actually working in.
  const connectorReplyAllowed = Boolean(
    currentConnectorBinding
    && selectedWorkspace
    && (currentConnectorBinding.workspace || null) === selectedWorkspace
  );

  // Send the composer text back to the connector's chat as its bot (debug surface).
  const sendAsBot = useCallback(async () => {
    if (!currentConnectorBinding) return;
    if (!connectorReplyAllowed) return;
    const text = input.trim();
    if (!text) return;
    setTelegramSending(true);
    setTelegramError('');
    try {
      await sendAsConnector(currentConnectorBinding, text);
      const convId = currentConnectorBinding.conversation_id;
      setConversations((prev) =>
        prev.map((c) => c.id !== convId ? c : {
          ...c,
          messages: [...(c.messages || []), {
            id: genId(),
            role: 'user',
            content: text,
            origin: `${currentConnectorBinding.connector || 'telegram'}-bot`,
            createdAt: new Date().toISOString(),
          }],
        })
      );
      setInput('');
    } catch (e) {
      setTelegramError(e.response?.data?.detail || e.message || t('chat.sendFailed'));
    } finally {
      setTelegramSending(false);
    }
  }, [currentConnectorBinding, connectorReplyAllowed, input, setConversations, t]);

  const handleKeyDown = (e) => {
    if (commandMenuOpen && commandSuggestions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setCommandMenuIndex((i) => Math.min(i + 1, commandSuggestions.length - 1));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setCommandMenuIndex((i) => Math.max(i - 1, 0));
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && commandSuggestions.length > 0)) {
        e.preventDefault();
        selectCommand(commandSuggestions[commandMenuIndex]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setCommandMenuOpen(false);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (currentConnectorBinding) {
        sendAsBot();
      } else {
        sendMessage();
      }
    }
  };

  // A code block in a reply, shown in the Artifacts panel's code, marked unsaved.
  // Nothing is stored by opening it: it becomes a code view (versions, runs,
  // a place in a project) only when the person saves it as one there.
  const openInCodePanel = useCallback(async ({ code, runId }) => {
    const block = replyBlocks.find((b) => b.body === code && (!runId || !b.run_id || b.run_id === runId))
      || replyBlocks.find((b) => b.body === code);
    setCodeFocus({ replyId: block?.id || null, nonce: Date.now() });
    setArtifactsOpen(true);
  }, [replyBlocks]);

  // Personal memory is read from the workspace the formula is saved to: the
  // conversation's, which can differ from the one picked in the header.
  const mathWorkspace = currentConv?.workspace || selectedWorkspace || 'default';
  useEffect(() => {
    let alive = true;
    loadWorkspaceSummary(mathWorkspace)
      .then((summary) => { if (alive) setPersonalMemoryOn(summary?.personal_memory_enabled !== false); })
      .catch(() => { if (alive) setPersonalMemoryOn(false); });
    return () => { alive = false; };
  }, [mathWorkspace]);

  // A display formula in a reply, kept in the user's personal memory for this
  // conversation's workspace (memory/personal.py on the backend). Not offered
  // where the workspace has personal memory off.
  const mathActions = useMemo(() => (personalMemoryOn ? {
    save: (tex, title) => addPersonalMemoryNote({
      title, content: `$$\n${tex}\n$$`, workspace: mathWorkspace,
    }),
  } : null), [personalMemoryOn, mathWorkspace]);

  // Messages sent while a turn works (chat/useChatSteering.js). Here and not
  // in the composer, which is not rendered for every conversation.
  const steering = useChatSteering({
    conversations, currentConvId, input, liveRunId, loading, sendMessage, setConversations,
    setInput, stopGeneration, targetMode, turns,
  });

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------
  // Published once for the five panes below; see `chat/context.js`.
  // The flows, loops and teams this chat's agent started that are still going.
  const backgroundRuns = useBackgroundRuns(currentConvId);
  // On a phone the top bar scrolls away with the transcript.
  const { barRef, barOffset, onTranscriptScroll } = useHideBarOnScroll(currentConvId);

  // An empty conversation on a wide screen is the landing: the message box
  // in the middle of the page between who it writes to and example requests
  // (the layout is below). Not while the transcript is still being read
  // (`_hydrated`), where empty only means not loaded yet, and not on a phone,
  // whose box stays over the keyboard. The assistant takes the same shape
  // over an empty conversation (or its own), with its mark as the heading
  // and no examples, until something is said to it (on a phone the box
  // stays at the foot then too). Over a conversation
  // already begun it is docked over the box and the page stays as it is.
  // While it leaves (`leaving`) it is still drawn where it was, so the page
  // keeps its shape until the mark is gone.
  const docked = assistantOpen && assistantDocked;
  const landing = assistantOpen && !docked ? !phone && !assistantTalked
    : (!phone && messages.length === 0 && renderedMessages.length === 0 && !loading
      && currentConv?._hydrated !== false && !convReading);
  // What the plus button put with the message, sent to the assistant: gone
  // from the box, as after a chat turn.
  const clearPending = () => { setPendingAttachments([]); setPendingReferences([]); };
  const assistantView = assistantOpen && AssistantView ? (
    // Nothing while its code arrives (a press before the page fetched it):
    // the place stays empty for that instant, the box does not move.
    <Suspense fallback={null}>
      <AssistantView key={assistantRun} embedded docked={docked} leaving={leaving}
        chat={docked ? assistantChat : null} bridge={assistantBridge} controlsSlot={assistantSlot} />
    </Suspense>
  ) : null;
  const assistantStage = docked ? null : assistantView;
  const assistantDock = docked ? assistantView : null;

  const page = {
    activeRunId, addReferences, chatsLoaded, convReading, targetPending, assistantBridge, assistantLeaving: leaving, assistantOpen: assistantShown, assistantStage, assistantDock, backgroundRuns, clearPending, addWorkspaceFiles, closeAssistant, landing, openAssistant, agentModel, autoMode, agentName, agentProvider, agentTopology, agents,
    artifactCount, artifactPick, artifactViews, artifacts: shownArtifacts, artifactsFull, artifactsMode, setArtifactsMode, artifactsOpen, setArtifactsFull, setArtifactsOpen, attachMenuOpen, attachmentError,
    codeCount, codeFocus, codeListError, listOpen, setListOpen, codeListLoading, codeRows, commandMenuIndex, commandMenuOpen,
    markReplySaved, replyBlocks, savedReplyIds, setCodeFocus,
    commandSuggestions, composerPlaceholder, contextKinds, contextUsage, conversationRunIds,
    conversations, currentConv, currentConvId, currentConnectorBinding, deleteConversation,
    fileInputRef, flows, graphRun, handleKeyDown, hasTarget, input, jumpToArtifact, liveMessages,
    liveTurn, loadProcessData, loading, messages, moveConversation, navigate, newConversation, onTranscriptScroll,
    onPickFiles, openInCodePanel, pendingAttachments, pendingReferences, pickerKind, processError, processInsights,
    processLoading, processOpen, projects, removeAttachment, removeReference, renameConversation, renderedMessages,
    resizeTextarea, runTimelineByRunId, selectCommand, selectableAgents, selectedAgent,
    selectedFlow, selectedProject, selectedTeam, selectedWorkspace, sendAsBot, sendMessage,
    setAssistantSlot, setAttachMenuOpen, setCommandMenuIndex, setCommandMenuOpen, setConversations,
    setInput, setPickerKind, setProcessOpen, setSelectedAgent, setSelectedFlow, setSelectedProject,
    setSelectedTeam, setTargetMode, setViewMode, steering, stopConversation, stopGeneration, syncError, t, targetMode,
    teams, telegramError, turns, runningChats, connectorReplyAllowed, telegramSending, textareaRef,
    toggleAttachmentStore, viewMode, visibleConversations, visibleConnectorBindings
  };

  return (
    <ChatPageContext.Provider value={page}>
    <ChatMathActionsContext.Provider value={mathActions}>
    <FileOpenContext.Provider value={showFileInArtifacts}>
    <div className="h-full flex overflow-hidden">
      <ChatSidebar />
      {/* The conversation gives way to the Artifacts column when that is set
          to the whole width (ChatSidePanel). */}
      <div className={`${artifactsOpen && artifactsFull ? 'hidden' : 'flex'} flex-1 flex-col min-w-0`}>
        {/* Slid up out of sight by its own height while hidden (a phone only;
            sm:!mt-0 keeps it in place on a wider screen whatever was set). */}
        <div ref={barRef} className="shrink-0 transition-[margin] duration-200 ease-out sm:!mt-0"
          style={barOffset != null ? { marginTop: barOffset } : undefined} data-testid="chat-top-bar-wrap">
          <ChatTopBar />
        </div>
        {/* The composer floats over the foot of the conversation, which
            scrolls behind it (see ChatComposer). An empty conversation on a
            wide screen is the landing instead: the box in the middle of the
            page, who it writes to above it (ChatMessageList) and example
            requests under it, the three scrolling together when the window
            is too short for them. The assistant, opened over an empty
            conversation, is that same page with its mark above the box and
            nothing under it; over one already begun it is docked over the
            box and the conversation stays. */}
        <div className={`relative flex-1 min-h-0 flex flex-col ${landing ? 'overflow-y-auto' : ''}`}
          data-testid={landing ? 'chat-landing' : undefined}>
          <ChatMessageList />
          {/* A conversation with the Assistant is continued here too, through /api/assistant (useChatSend). */}
          <ChatComposer />
          {/* The lower half, as tall as the upper one, so the box is in the middle. */}
          {landing && (
            <div className="flex-1 shrink-0 flex flex-col items-center px-3 sm:px-4 pb-8" data-testid="chat-landing-examples">
              {!assistantOpen && <EmptyExamples wide />}
            </div>
          )}
        </div>
      </div>
      <ChatSidePanel />
      <SelectionDiscuss onQuote={quoteSelection} />
    </div>
    </FileOpenContext.Provider>
    </ChatMathActionsContext.Provider>
    </ChatPageContext.Provider>
  );
}
