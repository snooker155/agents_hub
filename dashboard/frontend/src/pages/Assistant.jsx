/**
 * The Assistant: the whole service through one agent, by voice and by text
 * (docs/assistant.md). The thread is the person's own (routes/assistant.py);
 * every turn is an ordinary chat turn, so approvals, budgets and the run
 * ledger apply, and voice is a way in and out of it:
 *
 *  - hold the button (or Space) and speak: the recording is turned into text
 *    by the workspace's transcription model, or by the browser's own
 *    recognition when there is none;
 *  - the first paragraph of the answer is read aloud sentence by sentence
 *    while it streams, by the workspace's speech model or the browser's voice;
 *  - while a card waits, a short spoken yes or no answers it.
 *
 * The live mark in the middle shows what is going on: listening, thinking,
 * the step the turn is on, waiting for a card, speaking. Links in an answer
 * open the page in a panel beside the conversation ("show on screen"). On a
 * phone the page is the mark, the button and the last answer.
 *
 * `<Assistant embedded bridge />` is the same assistant inside the Chat page
 * (pages/Chat.jsx), with no button or switch of its own.
 * Until something is said it draws only the mark, in the place of the
 * agent's heading; from the first line on it draws the conversation, the
 * mark at its end, and the Chat page moves its message box to the foot. What
 * it is told is typed or said in that box, which reaches it through `bridge`
 * (assistantBridge.js): a typed message is a turn, with what the box's plus
 * button attached to it. It is a spoken conversation there: it starts
 * listening as it opens, what is said is sent as said and answered aloud,
 * and the box's microphone switches the listening off and on. What another
 * page hands this one through the address (a wake phrase, the guided setup)
 * is not read: the address is the Chat page's. `docked` is the same over a
 * conversation already begun, which stays on the page: only the mark, over
 * the message box (a smaller mark on a phone). There a turn is not its own
 * thread's but that conversation's (`chat`,
 * components/chat/send/assistantInChat.js): `chat.turn` stands in for
 * `streamAssistantTurn` and `chat.stop` for the stop, the line and the answer
 * are written by the Chat page, and here they are only heard and read aloud.
 * `leaving` is the moment after it was sent away from the Chat page: it
 * neither listens nor speaks any more, and is drawn only while its mark goes
 * back to rest and fades. `controlsSlot` is an element of the Chat page's
 * message box where it draws the buttons that are its own there: auto mode
 * (for its own thread; a begun conversation has its own switch), the sound,
 * and the settings, which open over the box. *Voice only* in those settings
 * takes the box away (the bridge's `voiceOnly`): the buttons stand alone.
 * *Push to talk* there (`prefs.pushToTalk`) closes the open microphone: the
 * box's microphone is then pressed to speak (the bridge's `pushToTalk`,
 * `startTalk`, `endTalk`), and what was said is sent as it is; while the mark
 * is the one thing in sight that microphone stands in the mark's place, and
 * gives it back for as long as the assistant works or speaks.
 */
import { Fragment, useCallback, useContext, useEffect, useRef, useState } from 'react';
import PageLoader from '../components/PageLoader';
import { createPortal } from 'react-dom';
import { PhoneTitleSlot } from '../components/phoneTitleSlot';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  AudioLines, Eraser, Loader2, MessageSquarePlus, Mic, PanelRightClose, PanelRightOpen, Paperclip,
  Phone, PhoneOff, Play, Send, Settings2, Square, StopCircle, Volume2, VolumeX, X, Zap,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { loadWorkspaceSummary } from '../api/workspaceSummary';
import LiveMark from '../components/liveMark/LiveMark';
import ChatMarkdown from '../components/chat/ChatMarkdown';
import ComposerBox from '../components/chat/ComposerBox';
import { COMPOSER_SEND_CLS, COMPOSER_TEXTAREA_CLS } from '../components/chat/composerStyles';
import { usePress } from '../components/chat/usePress';
import { autoGrowTextarea } from '../lib/autoGrow';
import { usePhone } from '../lib/phone';
import { AttachButton, AttachPickers, PendingAttachments, PendingReferences } from '../components/chat/ComposerAttachments';
import { useChatComposerInput } from '../components/chat/useChatComposerInput';
import { attachedNames, attachmentPayload, referencePayload } from '../components/chat/send/buildRequest';
import { FeedItem } from '../components/flow/ChatFeed';
import { ToolApprovalCard } from '../components/chat/ToolApprovalCard';
import RefusalCard from '../components/chat/RefusalCard';
import { upsertApproval } from '../components/chat/toolApprovals';
import ScreenPanel from '../components/assistant/ScreenPanel';
import ChatSessionList from '../components/ChatSessionList';
import { useChatSessions } from '../components/chatSessions';
import { useInlineChatOpen } from '../components/pageChat/pageChat';
import { useWorkspace } from '../components/workspace';
import useVoiceSample from '../components/useVoiceSample';
import useRecorder from '../components/assistant/useRecorder';
import useSpeaker, { browserSpeechAvailable } from '../components/assistant/useSpeaker';
import useBrowserRecognition from '../components/assistant/useBrowserRecognition';
import useHandsFree, { micAllowed } from '../components/assistant/useHandsFree';
import { useAssistantPresence } from '../components/assistant/assistantPresence';
import { chime } from '../components/assistant/chime';
import {
  DEFAULT_WAKE, findWake, isEndCommand, isStopCommand, wakePhrases,
} from '../components/assistant/voiceCommands';
import { SentenceStream, firstParagraphSentences, isSpeakable } from '../components/assistant/sentences';
import {
  DOCKED_MARK_PX, LISTEN_MODES, applyTurnEvent, delegateOf, earPhase, earTuning, feedFromThread, firstParagraph,
  isScreenLink, lastAnswer, markState, readPrefs, screenToolPath, showModeSwitch, writePrefs,
} from '../components/assistant/assistantState';
import {
  AssistantError, clearAssistant, forgetAssistantConversation, getAssistant, sampleAssistantVoice, stopAssistant,
  streamAssistantTurn, transcribeRecording,
} from '../api/assistant';
import SetupGuidePanel from '../components/setup/SetupGuidePanel';
import useSetupGuide, { dispatchSetupGuideRefresh, setupStepText } from '../components/setup/useSetupGuide';

//: Quiet for this long into a turn, the hub says which step it is on.
const ANNOUNCE_AFTER_MS = 7000;
//: Wide enough for the side column; below it a link leaves the page instead.
const WIDE_QUERY = '(min-width: 1024px)';
//: Called by name (or after an answer in wake mode), it listens this long
//: for something to be said before it waits for its name again.
const AWAKE_MS = 8000;

function isTyping(target) {
  const tag = target?.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable;
}

function useWide() {
  const [wide, setWide] = useState(() => (typeof window !== 'undefined' && window.matchMedia
    ? window.matchMedia(WIDE_QUERY).matches : true));
  useEffect(() => {
    if (!window.matchMedia) return undefined;
    const mq = window.matchMedia(WIDE_QUERY);
    const on = () => setWide(mq.matches);
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, []);
  return wide;
}

export default function Assistant({
  embedded = false, docked = false, leaving = false, chat = null, bridge = null, controlsSlot = null,
}) {
  // The app's top bar on a phone (Layout.jsx), null elsewhere; over the chat
  // the header is the assistant's own.
  const topBarSlot = useContext(PhoneTitleSlot);
  const phoneSlot = embedded ? null : topBarSlot;
  const { t, language } = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  // What another page handed over, read once (see "the hand overs" below).
  const handed = embedded ? null : location.state;
  const setupQuery = !embedded && new URLSearchParams(location.search).get('setup') === '1';
  const wide = useWide();
  const phone = usePhone();
  useAssistantPresence();
  // The page is a conversation already: the page chat's button stands down.
  useInlineChatOpen(true);
  // Turns run in the workspace picked in the header, and voice uses its
  // models (else the home's). One the assistant cannot reach (another
  // person's personal workspace) falls back to the thread's home.
  const { selectedWorkspace } = useWorkspace() || {};
  // The guided setup (docs/assistant.md "Guided setup"): the Setup tab beside
  // the transcript, and what the welcome window or the header's own pill
  // hands this page into (below, "the setup hand over").
  const { guide, act: guideAct } = useSetupGuide();
  const [prefs, setPrefsState] = useState(readPrefs);
  // Whether a turn was asked for since it was opened: inside the Chat page
  // the answer shown is this visit's, not the one the thread ended on.
  const [asked, setAsked] = useState(false);
  const [talkVisit, setTalkVisit] = useState(() => Boolean(handed?.talk));
  const [mode, setMode] = useState('personal');
  const [meta, setMeta] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [feed, setFeed] = useState([]);
  const [cards, setCards] = useState([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [talking, setTalking] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [notice, setNotice] = useState('');
  const [screen, setScreen] = useState(null);
  // A `show_on_screen` tool offered a page while there was no room to show it
  // (a phone): a link under the answer opens it, instead of leaving the
  // conversation mid-turn.
  const [screenOffer, setScreenOffer] = useState(null);
  const [rightTab, setRightTab] = useState('transcript');
  // On a phone the side column opens over the page and is not remembered:
  // the saved transcriptOpen is the wide screen's choice.
  const [sheetOpen, setSheetOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // In the Chat page the settings rise from the foot as they open, once:
  // switching the text field there moves the element they are drawn into
  // (ChatComposer), which draws them anew, and they must not rise again.
  const [settingsRose, setSettingsRose] = useState(false);
  if (!settingsOpen && settingsRose) setSettingsRose(false);
  const [sttFallback, setSttFallback] = useState(false);
  const [turn, setTurn] = useState({ tool: '', input: null, thinking: false, text: false });
  // Hands-free: a conversation that is on, the assistant called by name,
  // a stretch of speech being turned into text, the microphone already allowed.
  const [conversing, setConversing] = useState(false);
  const [awake, setAwake] = useState(false);
  const [earTranscribing, setEarTranscribing] = useState(false);
  const [micOk, setMicOk] = useState(false);
  const settingsRef = useRef(null);

  // The settings popover closes on a click outside it or on Escape.
  useEffect(() => {
    if (!settingsOpen) return undefined;
    const onDown = (e) => {
      if (settingsRef.current && !settingsRef.current.contains(e.target)) setSettingsOpen(false);
    };
    const onKey = (e) => { if (e.key === 'Escape') setSettingsOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [settingsOpen]);

  const runIdRef = useRef(null);
  const abortRef = useRef(null);
  const sentencesRef = useRef(null);
  const speakTurnRef = useRef(false);
  const spokeSegmentRef = useRef(false);
  const lastSpokeRef = useRef(0);
  const talkRef = useRef(null);       // 'server' | 'browser' while the button is held
  const typedFromVoiceRef = useRef(false);
  const inputRef = useRef(null);
  const feedRef = useRef(null);
  const busyRef = useRef(false);        // set at once, before the state catches up
  const awakeTimerRef = useRef(0);
  const earChainRef = useRef(Promise.resolve());
  const earTurnRef = useRef(false);     // the last turn came from the open microphone
  const earRef = useRef({ phase: 'off' }); // the hands-free handlers of the latest render

  const setPrefs = useCallback((patch) => {
    setPrefsState((prev) => {
      const next = { ...prev, ...patch };
      writePrefs(next);
      return next;
    });
  }, []);

  const voice = meta?.voice || {};
  const serverStt = Boolean(voice.transcription) && !sttFallback;
  const serverSpeech = Boolean(voice.speech);
  const speaker = useSpeaker({
    serverSpeech, language, voice: prefs.voice,
    onFallback: () => setNotice(t('assistant.notes.voiceFellBack')),
  });
  const browserRec = useBrowserRecognition();
  const endTalkRef = useRef(() => {});
  const recorder = useRecorder({
    maxSeconds: Math.min(60, Number(voice.max_seconds) || 60),
    onLimit: () => endTalkRef.current(),
  });
  const canListen = (serverStt && recorder.supported) || browserRec.available;
  // Voice only is the saved setting, or this visit when the page that led
  // here asked for it (`state.talk`; none does now: the Chat page's voice
  // assistant button, which did on a phone, opens the assistant in that
  // page): the page opens as a voice screen and nothing listens until the
  // person starts it. The visit's choice is not saved, and holds only where
  // something can listen (elsewhere the text field is the one way to ask).
  const voiceOnly = prefs.voiceOnly || (talkVisit && canListen);
  const chooseVoiceOnly = (on) => { setTalkVisit(false); setPrefs({ voiceOnly: on }); };
  const workspace = (meta?.workspaces || []).includes(selectedWorkspace) ? selectedWorkspace : (meta?.home || '');
  // What rides with the next written message, as on the Chat page: files
  // from the computer or the workspace, and hub records, put there by the
  // text field's plus button (chat/ComposerAttachments.jsx). Inside the Chat
  // page that page's own box holds them and hands them over (the bridge).
  const fileInputRef = useRef(null);
  const [pendingAttachments, setPendingAttachments] = useState([]);
  const [pendingReferences, setPendingReferences] = useState([]);
  const [attachmentError, setAttachmentError] = useState('');
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [contextKinds, setContextKinds] = useState([]);
  const [pickerKind, setPickerKind] = useState(null);
  const [filePickerOpen, setFilePickerOpen] = useState(false);
  const {
    onPickFiles, removeAttachment, toggleAttachmentStore, addReferences, removeReference, addWorkspaceFiles,
  } = useChatComposerInput({
    attachMenuOpen, contextKinds, pendingAttachments, selectedWorkspace: workspace,
    setAttachmentError, setContextKinds, setPendingAttachments, setPendingReferences, textareaRef: inputRef,
  });
  // Auto mode, where the turn's workspace allows it (its summary says).
  const [autoAllowed, setAutoAllowed] = useState(true);
  useEffect(() => {
    let alive = true;
    loadWorkspaceSummary(workspace || 'default')
      .then((summary) => { if (alive) setAutoAllowed(summary?.auto_approve_allowed !== false); })
      .catch(() => { if (alive) setAutoAllowed(true); });
    return () => { alive = false; };
  }, [workspace]);
  const autoOn = autoAllowed && Boolean(prefs.autoApprove);
  const pending = cards.some((c) => c.status === 'pending');

  // ── the thread ─────────────────────────────────────────────────────────────
  const [sessionsKey, setSessionsKey] = useState(0);
  const load = useCallback(async () => {
    try {
      // A header workspace this person is not a member of (a stale choice)
      // is refused outright: the thread still loads, with the home's voice.
      const { data } = await getAssistant(mode, selectedWorkspace).catch((e) => {
        if (selectedWorkspace && e?.response?.status === 403) return getAssistant(mode);
        throw e;
      });
      setMeta(data);
      setFeed(feedFromThread(data));
      setLoadError('');
      // A conversation stays in its workspace: loading the page in another
      // one may have filed the live conversation among the past ones.
      setSessionsKey((k) => k + 1);
    } catch (e) {
      setLoadError(e?.response?.data?.detail || e.message || t('assistant.errors.load'));
    }
  }, [mode, selectedWorkspace, t]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => () => abortRef.current?.abort(), []);

  // Past conversations (the History tab): the thread's archive, refreshed
  // when a turn lands or a conversation is started, cleared or switched to.
  const bumpSessions = useCallback(() => setSessionsKey((k) => k + 1), []);
  const pastChats = useChatSessions(meta?.chat_ref || null, sessionsKey);
  // A conversation stays in the workspace it started in (one from before
  // turns were stamped is the home's), so the page lists this workspace's.
  const pastSessions = pastChats.sessions.filter(
    (s) => s.active || (s.workspace || meta?.home) === workspace);
  // The assistant asked to go back to a past conversation: the server swaps
  // it in once the turn ends, and the page reloads it then.
  const switchedRef = useRef(false);
  useEffect(() => {
    if (feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight;
  }, [feed, cards]);

  // ── speech out ─────────────────────────────────────────────────────────────
  // Sent away from the Chat page (`leaving`): nothing more is said.
  const leavingRef = useRef(leaving);
  useEffect(() => { leavingRef.current = leaving; }, [leaving]);
  const sayLocal = useCallback((text) => {
    if (!prefs.muted && text && !leavingRef.current) speaker.say({ local: true, fallback: text });
  }, [prefs.muted, speaker]);

  const saySentence = useCallback((sentence) => {
    if (!isSpeakable(sentence) || !runIdRef.current || leavingRef.current) return;
    speaker.say({ run_id: runIdRef.current, text: sentence });
    spokeSegmentRef.current = true;
    lastSpokeRef.current = Date.now();
  }, [speaker]);

  // The assistant's "show on screen": a page opened beside the conversation
  // when there is room for it, or just navigated to on a phone. Declared
  // ahead of `runTurn`, which calls it for the `show_on_screen` tool.
  const openScreen = useCallback((path) => {
    // No column beside it (a phone, or inside the Chat page): the page itself.
    if (!wide || embedded) { navigate(path); return; }
    setScreen(path);
    setRightTab('screen');
    if (!prefs.transcriptOpen) setPrefs({ transcriptOpen: true });
  }, [embedded, navigate, prefs.transcriptOpen, setPrefs, wide]);

  // ── a turn ─────────────────────────────────────────────────────────────────
  const runTurn = useCallback(async (message, {
    spoken = false, ear = false, speakReply = false, attachments = [], references = [], attached = [],
  } = {}) => {
    const text = String(message || '').trim();
    if (!text || busy || busyRef.current) return;
    busyRef.current = true;
    setAsked(true);
    earTurnRef.current = ear;
    speaker.cancel();
    setBusy(true);
    setNotice('');
    setCards([]);
    setScreenOffer(null);
    setTurn({ tool: '', input: null, thinking: false, text: false });
    // With the names of what came with it (the hub stores the same: `attached`).
    setFeed((f) => [...f, { k: 'user', text, ...(attached.length ? { attached } : {}) }]);
    runIdRef.current = null;
    speakTurnRef.current = !prefs.muted && (spoken || voiceOnly || speakReply);
    sentencesRef.current = new SentenceStream();
    spokeSegmentRef.current = false;
    lastSpokeRef.current = Date.now();
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      // Called into a conversation of the Chat page, the turn is that
      // conversation's: the page sends it and its events come back here.
      await (chat ? chat.turn : streamAssistantTurn)({
        body: {
          message: text, workspace: workspace || undefined, mode, voice: spoken,
          ...(autoOn ? { auto_approve: true } : {}),
          ...(attachments.length ? { attachments } : {}),
          ...(references.length ? { references } : {}),
        },
        signal: ac.signal,
        onEvent: (ev) => {
          setFeed((f) => applyTurnEvent(f, ev));
          const speak = speakTurnRef.current;
          switch (ev.type) {
            case 'run':
              runIdRef.current = ev.run_id;
              break;
            case 'token':
              setTurn((s) => ({ ...s, text: true, thinking: false }));
              if (speak) sentencesRef.current.push(ev.token || '').forEach(saySentence);
              break;
            case 'tool_start': {
              setTurn((s) => ({ ...s, tool: ev.tool || '', input: ev.input ?? null, thinking: false }));
              // A page opened for the person: beside the conversation when
              // there is room, offered under the answer otherwise, never a
              // mid-turn navigation away from the assistant.
              if (ev.tool === 'show_on_screen') {
                const path = screenToolPath(ev.input);
                if (path) { if (wide && !embedded) openScreen(path); else setScreenOffer(path); }
              }
              if (!speak) break;
              // What the model said before a tool is a segment of its own; the
              // answer after the tools starts a fresh first paragraph.
              sentencesRef.current.end().forEach(saySentence);
              sentencesRef.current = new SentenceStream();
              spokeSegmentRef.current = false;
              if (Date.now() - lastSpokeRef.current > ANNOUNCE_AFTER_MS && runIdRef.current) {
                speaker.say({
                  run_id: runIdRef.current, tool: ev.tool, agent: delegateOf(ev.input),
                  fallback: t('assistant.voice.working', { step: String(ev.tool || '').replace(/_tool$/, '').replace(/_/g, ' ') }),
                });
                lastSpokeRef.current = Date.now();
              }
              break;
            }
            case 'tool_end':
              setTurn((s) => ({ ...s, tool: '', input: null }));
              // A setup tool just changed something the guide reports on.
              if (ev.tool === 'setup_guide' || ev.tool === 'setup_step' || ev.tool === 'propose_connection') {
                dispatchSetupGuideRefresh();
              }
              break;
            case 'tool_error':
              setTurn((s) => ({ ...s, tool: '', input: null }));
              break;
            case 'think_delta':
            case 'think':
              setTurn((s) => ({ ...s, thinking: true }));
              break;
            case 'tool_approval':
              setCards((c) => upsertApproval(c, ev));
              if (speak && runIdRef.current) {
                speaker.say({
                  run_id: runIdRef.current, approval_id: ev.approval_id,
                  fallback: ev.tool === 'propose_connection'
                    ? t('assistant.voice.connection') : t('assistant.voice.approval'),
                });
                lastSpokeRef.current = Date.now();
              }
              break;
            case 'tool_approval_resolved':
              setCards((c) => upsertApproval(c, ev));
              break;
            case 'message':
              if (speak) {
                const rest = sentencesRef.current.end();
                if (!spokeSegmentRef.current && !rest.length) {
                  firstParagraphSentences(ev.content).forEach(saySentence);
                } else {
                  rest.forEach(saySentence);
                }
              }
              break;
            case 'conversation':
              switchedRef.current = true;
              break;
            default:
              break;
          }
        },
      });
    } catch (e) {
      if (e.name !== 'AbortError') {
        const msg = e instanceof AssistantError && e.code === 'budget'
          ? t('assistant.errors.budget')
          : e instanceof AssistantError && e.code === 'busy' ? t('assistant.errors.busy')
            : (e.message || t('assistant.errors.turn'));
        setFeed((f) => [...f, { k: 'error', text: msg, refusal: e instanceof AssistantError ? e.refusal : null }]);
        // Under the button as well: on a phone there is no transcript to read it in.
        setNotice(msg);
        if (speakTurnRef.current || spoken) sayLocal(msg);
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
      setStopping(false);
      setTurn({ tool: '', input: null, thinking: false, text: false });
      abortRef.current = null;
      if (switchedRef.current) {
        switchedRef.current = false;
        setCards([]);
        load();
      }
      bumpSessions();
    }
  }, [autoOn, busy, bumpSessions, chat, load, mode, openScreen, prefs.muted, voiceOnly, saySentence, sayLocal, speaker, t, wide, workspace, embedded]);

  /** A spoken yes or no while a card waits: answered by the hub, no turn. */
  const answerByVoice = useCallback(async (text) => {
    try {
      await streamAssistantTurn({
        body: { message: text, workspace: workspace || undefined, mode, voice: true },
        onEvent: (ev) => {
          if (ev.type !== 'voice_answer') return;
          const key = ev.status === 'on_screen' || ev.status === 'ambiguous' ? ev.status : ev.decision;
          setFeed((f) => [...f, { k: 'note', text: t(`assistant.voiceAnswer.${key}`) }]);
          if (ev.status === 'on_screen' || ev.status === 'ambiguous') sayLocal(t(`assistant.voiceAnswer.${key}`));
        },
      });
    } catch (e) {
      setNotice(e instanceof AssistantError && e.code === 'busy' ? t('assistant.errors.busyCard') : e.message);
    }
  }, [mode, sayLocal, t, workspace]);

  /** The Setup tab's "Do it with the assistant": a turn naming the step. */
  const askStep = useCallback((step) => {
    runTurn(t('assistant.setup.ask', { title: setupStepText(t, step, 'title') }), { speakReply: guide?.mode === 'voice' });
  }, [guide?.mode, runTurn, t]);

  // ── speech in ──────────────────────────────────────────────────────────────
  const heard = useCallback((text) => {
    const said = String(text || '').trim();
    if (!said) { setNotice(t('assistant.notes.nothingHeard')); return; }
    // "Stop" said with the button held stops the turn, even with a card waiting.
    if ((busy || speaker.speaking) && isStopCommand(said, wakePhrases(prefs.wakePhrase))) {
      earRef.current.stop?.();
      return;
    }
    if (busy) {
      // A card of a chat's turn is answered in the chat, where it is drawn.
      if (pending && !chat) answerByVoice(said);
      else { setInput(said); setNotice(t('assistant.errors.busy')); }
      return;
    }
    // Inside the Chat page what is said is the request, as in voice only mode.
    if (voiceOnly || embedded) { runTurn(said, { spoken: true }); return; }
    // Shown first, so a misheard word is fixed before it becomes an instruction.
    setInput(said);
    typedFromVoiceRef.current = true;
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [answerByVoice, busy, chat, embedded, pending, voiceOnly, prefs.wakePhrase, runTurn, speaker.speaking, t]);

  const startTalk = useCallback(async () => {
    if (talkRef.current || transcribing) return;
    speaker.cancel();
    speaker.unlock();
    setNotice('');
    if (serverStt && recorder.supported) {
      talkRef.current = 'server';
      setTalking(true);
      try {
        await recorder.start();
        setMicOk(true);
      } catch {
        talkRef.current = null;
        setTalking(false);
        setNotice(t(recorder.error === 'denied' ? 'assistant.errors.micDenied' : 'assistant.errors.mic'));
      }
    } else if (browserRec.available) {
      talkRef.current = 'browser';
      setTalking(true);
      browserRec.start(language);
      setMicOk(true);
    } else {
      setNotice(t('assistant.notes.noListen'));
    }
  }, [browserRec, language, recorder, serverStt, speaker, t, transcribing]);

  const endTalk = useCallback(async () => {
    const how = talkRef.current;
    if (!how) return;
    talkRef.current = null;
    setTalking(false);
    if (how === 'browser') { heard(await browserRec.stop()); return; }
    const take = await recorder.stop();
    if (!take) {
      if (recorder.wasSilent?.()) heard('');
      return;
    }
    setTranscribing(true);
    try {
      const res = await transcribeRecording(take.blob, { mode, workspace, language });
      heard(res.text);
    } catch (e) {
      if (e instanceof AssistantError && e.code === 'model_not_added') {
        setSttFallback(true);
        setNotice(t('assistant.notes.browserListen'));
      } else if (e instanceof AssistantError && e.code === 'budget') {
        setNotice(t('assistant.errors.budget'));
        sayLocal(t('assistant.errors.budget'));
      } else {
        setNotice(e.message || t('assistant.errors.transcribe'));
      }
    } finally {
      setTranscribing(false);
    }
  }, [browserRec, heard, language, mode, recorder, sayLocal, t, workspace]);
  useEffect(() => { endTalkRef.current = endTalk; }, [endTalk]);
  // Space is the talk button while nothing else wants the key; hands-free
  // it is a tap on the button (start or end the conversation, call it now).
  // Outside text fields the page owns the key outright: no scroll (also while
  // the page is still loading or the key is held), and the menu link that
  // kept focus after navigation is let go instead of lighting up or firing.
  // Inside the Chat page the key is the message box's (ChatComposer).
  const tapRef = useRef(null);
  useEffect(() => {
    if (embedded) return undefined;
    const down = (e) => {
      if (e.code !== 'Space' || isTyping(e.target)) return;
      e.preventDefault();
      const focused = document.activeElement;
      if (focused && focused !== document.body) focused.blur?.();
      if (e.repeat || !canListen) return;
      if (tapRef.current) { tapRef.current(); return; }
      startTalk();
    };
    const up = (e) => {
      if (e.code !== 'Space' || (isTyping(e.target) && !talkRef.current)) return;
      e.preventDefault();
      if (talkRef.current) endTalk();
    };
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    return () => {
      window.removeEventListener('keydown', down, true);
      window.removeEventListener('keyup', up, true);
    };
  }, [canListen, embedded, endTalk, startTalk]);

  // ── controls ───────────────────────────────────────────────────────────────
  // The text field grows with what is written, as the chat's does (lib/autoGrow.js).
  useEffect(() => { autoGrowTextarea(inputRef.current); }, [input, voiceOnly]);
  const onSend = () => {
    const text = input.trim();
    if (!text) return;
    setInput('');
    const spoken = typedFromVoiceRef.current;
    typedFromVoiceRef.current = false;
    runTurn(text, {
      spoken,
      attachments: attachmentPayload(pendingAttachments, workspace),
      references: referencePayload(pendingReferences),
      attached: attachedNames(pendingAttachments, pendingReferences),
    });
    setPendingAttachments([]);
    setPendingReferences([]);
  };

  const onStop = async () => {
    speaker.cancel();
    if (!busy) return;
    setStopping(true);
    try { await (chat ? chat.stop() : stopAssistant(mode)); } catch (e) { setNotice(e.message); setStopping(false); }
  };

  // ── hands-free ─────────────────────────────────────────────────────────────
  // Inside the Chat page it is a conversation, whatever the page's own
  // choice: started as it opens, switched by the box's microphone. Unless
  // Push to talk is on in the settings there (`prefs.pushToTalk`): then the
  // box's microphone is pressed to speak, as the page's button is held.
  const pushToTalk = embedded && canListen && Boolean(prefs.pushToTalk);
  const listenMode = !canListen ? 'hold' : embedded ? (pushToTalk ? 'hold' : 'conversation') : prefs.listen;
  const handsFree = listenMode !== 'hold';
  const wake = wakePhrases(prefs.wakePhrase);
  const wakeName = prefs.wakePhrase.trim() || DEFAULT_WAKE[language] || DEFAULT_WAKE.en;
  const phase = earPhase({ busy, speaking: speaker.speaking, conversing, listen: listenMode, awake });
  const monitoring = phase === 'monitor';
  const earEngine = serverStt && recorder.supported ? 'server' : 'browser';
  // In hold mode a spoken stop needs the microphone open while the assistant
  // works: only once it is allowed, so a typed question never brings up the
  // browser's prompt.
  const wantEar = Boolean(meta) && canListen && !talking && !transcribing && (
    conversing || listenMode === 'wake' || (prefs.voiceStop && (busy || speaker.speaking) && micOk));
  const voiceStopOn = wantEar && (handsFree || prefs.voiceStop);

  const cancelSpeech = speaker.cancel;
  const sleep = useCallback(() => {
    clearTimeout(awakeTimerRef.current);
    setAwake(false);
  }, []);
  const wakeUp = useCallback(({ sound = true } = {}) => {
    clearTimeout(awakeTimerRef.current);
    if (sound) {
      cancelSpeech();
      chime();
    }
    setAwake(true);
    awakeTimerRef.current = setTimeout(() => setAwake(false), AWAKE_MS);
  }, [cancelSpeech]);
  useEffect(() => () => clearTimeout(awakeTimerRef.current), []);

  const endHandsFree = useCallback((byVoice = false) => {
    // In wake mode a goodbye only stops listening for a follow-up: it still
    // waits for its name, so there is nothing to announce.
    if (byVoice && conversing) setNotice(t('assistant.notes.conversationEnded'));
    setConversing(false);
    sleep();
  }, [conversing, sleep, t]);

  // What the open microphone heard, handled by the render it arrives in.
  const lastStopRef = useRef(0);
  useEffect(() => {
    const stopByVoice = () => {
      // The same "stop" comes in as interim words and then as the settled
      // utterance: acted on once.
      if (Date.now() - lastStopRef.current < 2000) return;
      lastStopRef.current = Date.now();
      if (busyRef.current) {
        onStop();
        setNotice(t('assistant.notes.stoppedByVoice'));
      } else if (speaker.speaking) {
        speaker.cancel();
      } else if (awake) {
        sleep();
      }
    };
    const heardByEar = (text, at) => {
      const said = String(text || '').trim();
      if (!said || at === 'off') return;
      if (isStopCommand(said, wake)) { stopByVoice(); return; }
      if (at === 'monitor') {
        // Hands-free, a short yes or no answers a waiting card (the hub
        // decides which it is); anything else waits for the turn to end.
        if (handsFree && pending && said.split(/\s+/).length <= 4) answerByVoice(said);
        return;
      }
      const hit = findWake(said, wake);
      if (at === 'wake') {
        if (!hit) return;
        if (!hit.rest) { wakeUp(); return; }
        if (isEndCommand(hit.rest)) return;
      } else if (isEndCommand(said, wake)) {
        endHandsFree(true);
        return;
      }
      const command = hit ? hit.rest : said;
      if (!command) { wakeUp({ sound: false }); return; }
      if (busyRef.current) { setNotice(t('assistant.errors.busy')); return; }
      sleep();
      runTurn(command, { spoken: true, ear: true });
    };
    const failed = (e) => {
      if (e instanceof AssistantError && e.code === 'model_not_added') {
        // The ear starts over with the browser's recognition.
        setSttFallback(true);
        setNotice(t('assistant.notes.browserListen'));
      } else if (e instanceof AssistantError && e.code === 'budget') {
        setNotice(t('assistant.errors.budget'));
        sayLocal(t('assistant.errors.budget'));
        endHandsFree();
        if (listenMode === 'wake') setPrefs({ listen: 'hold' });
      } else {
        setNotice(e?.message || t('assistant.errors.transcribe'));
      }
    };
    earRef.current = {
      phase, awake, wake, mode, workspace, language, heard: heardByEar, failed, stop: stopByVoice, wakeUp,
    };
  });

  const onEarSegment = useCallback(({ blob }) => {
    const at = earRef.current.phase;
    if (at === 'off') return;
    const { mode: m, workspace: w, language: lang } = earRef.current;
    if (at === 'command') setEarTranscribing(true);
    // One at a time, in the order they were said.
    earChainRef.current = earChainRef.current.then(async () => {
      try {
        const res = await transcribeRecording(blob, { mode: m, workspace: w, language: lang, purpose: at });
        earRef.current.heard(res.text, at);
      } catch (e) {
        earRef.current.failed(e);
      } finally {
        if (at === 'command') setEarTranscribing(false);
      }
    });
  }, []);
  const onEarUtterance = useCallback((text) => earRef.current.heard(text, earRef.current.phase), []);
  // The browser's recognition gives words as they come: a stop is acted on
  // before the sentence settles, and the name is answered with the chime.
  const onEarInterim = useCallback((text) => {
    const cur = earRef.current;
    if (cur.phase === 'monitor' && isStopCommand(text, cur.wake)) cur.stop();
    else if (cur.phase === 'wake' && !cur.awake && findWake(text, cur.wake)) cur.wakeUp();
  }, []);
  const onEarError = useCallback((code) => {
    setNotice(t(code === 'denied' ? 'assistant.errors.micDenied' : 'assistant.errors.mic'));
    setConversing(false);
  }, [t]);
  const ear = useHandsFree({
    engine: earEngine, language, onSegment: onEarSegment, onUtterance: onEarUtterance,
    onInterim: onEarInterim, onError: onEarError,
  });
  const { start: earStart, stop: earStop, tune: earTune, reset: earReset } = ear;

  useEffect(() => { micAllowed().then((ok) => { if (ok) setMicOk(true); }); }, []);
  useEffect(() => {
    if (!wantEar) { earStop(); return; }
    earStart().then((ok) => { if (ok) setMicOk(true); });
  }, [wantEar, earStart, earStop]);
  // A conversation starts when sound comes in, not on the press: the chime
  // says when to speak, since opening the microphone can take a second.
  const earReady = ear.ready;
  const chimedRef = useRef(false);
  useEffect(() => {
    if (!conversing || !earReady) { chimedRef.current = false; return; }
    if (chimedRef.current) return;
    chimedRef.current = true;
    chime();
  }, [conversing, earReady]);
  useEffect(() => {
    earTune(earTuning(phase, { speaking: speaker.speaking, pending, maxSeconds: Number(voice.max_seconds) || 60 }));
  }, [earTune, pending, phase, speaker.speaking, voice.max_seconds]);

  // Into or out of a turn, what was being heard is dropped: it belonged to
  // the other side. In wake mode an answer is followed by a moment of
  // listening without the name, for a follow-up question.
  const wasMonitoring = useRef(false);
  useEffect(() => {
    earReset();
    if (wasMonitoring.current && !monitoring && listenMode === 'wake' && earTurnRef.current) {
      wakeUp({ sound: false });
    }
    wasMonitoring.current = monitoring;
  }, [earReset, listenMode, monitoring, wakeUp]);

  // Called, it waits while something is being said or turned into text.
  useEffect(() => {
    if (!awake) return undefined;
    clearTimeout(awakeTimerRef.current);
    if (ear.speech || earTranscribing) return undefined;
    awakeTimerRef.current = setTimeout(() => setAwake(false), AWAKE_MS);
    return () => clearTimeout(awakeTimerRef.current);
  }, [awake, ear.speech, earTranscribing]);

  // Called by name on another page (WakeListener): what followed the name is
  // this page's first turn, or it listens for it.
  const wakeHandoff = useRef(handed?.wake || null);
  // The guided setup's own hand over: the welcome window's buttons
  // (`state.setup`), or the header's pill (`?setup=1`, which names no mode
  // of its own, since it only shows once the guide already picked one).
  const setupHandoff = useRef(handed?.setup || (setupQuery ? { fromQuery: true } : null));
  useEffect(() => {
    if (handed?.wake || handed?.setup || handed?.talk || setupQuery) {
      navigate(location.pathname, { replace: true, state: null });
    }
  }, [handed, location.pathname, navigate, setupQuery]);
  useEffect(() => {
    const handoff = wakeHandoff.current;
    if (!handoff || !meta) return;
    wakeHandoff.current = null;
    if (handoff.command) runTurn(handoff.command, { spoken: true, ear: true });
    else wakeUp({ sound: false });
  }, [meta, runTurn, wakeUp]);
  useEffect(() => {
    const handoff = setupHandoff.current;
    if (!handoff || !meta || busyRef.current) return;
    if (handoff.fromQuery && !guide) return; // its mode is the guide's own
    setupHandoff.current = null;
    const voiceMode = (handoff.fromQuery ? guide?.mode : handoff.mode) === 'voice';
    // A voice hand over reads the replies aloud and listens while the button
    // or the space bar is held: hold is where the assistant starts, a
    // conversation or the wake phrase only when the person picks one.
    if (voiceMode) {
      speaker.unlock();
      setPrefs({ listen: 'hold' });
      setConversing(false);
    }
    runTurn(t(handoff.fromQuery ? 'assistant.setup.resume' : 'assistant.setup.kickoff'), { speakReply: voiceMode });
    if (wide) { setPrefs({ transcriptOpen: true }); setRightTab('setup'); }
  }, [guide, meta, runTurn, setPrefs, speaker, t, wide]);

  const chooseListen = (next) => {
    speaker.unlock();
    setPrefs({ listen: next });
    setConversing(false);
    sleep();
    setNotice('');
  };
  const tapHandsFree = () => {
    speaker.unlock();
    setNotice('');
    if (listenMode === 'conversation') {
      if (conversing) endHandsFree();
      else setConversing(true);
    } else if (awake) {
      sleep();
    } else {
      wakeUp();
    }
  };
  useEffect(() => { tapRef.current = handsFree ? tapHandsFree : null; });
  // Inside the Chat page the conversation is on from the start: the press
  // that opened the assistant is the one that asked for it. Where nothing
  // can listen it stays a written one.
  const autoListen = useRef(embedded);
  useEffect(() => {
    if (!autoListen.current || !meta) return;
    autoListen.current = false;
    if (!canListen || prefs.pushToTalk) return;
    speaker.unlock();
    setConversing(true);
  }, [canListen, meta, prefs.pushToTalk, speaker]);
  // Push to talk chosen in the Chat page: the open microphone closes; taken
  // back, the conversation is on again, as it is when the assistant opens.
  const choosePushToTalk = (on) => {
    setPrefs({ pushToTalk: on });
    if (on) { setConversing(false); sleep(); return; }
    if (!canListen) return;
    speaker.unlock();
    setNotice('');
    setConversing(true);
  };
  // Sent away (the cross in the Chat page's box): it stops listening and
  // speaking at once, and is still drawn for a moment, while its mark goes
  // back to rest and fades (`assistant-leave`, index.css); then the page
  // takes it off.
  useEffect(() => {
    if (!leaving) return;
    autoListen.current = false;
    setConversing(false);
    sleep();
    cancelSpeech();
    // A take that was going is thrown away, not sent.
    if (talkRef.current) {
      const how = talkRef.current;
      talkRef.current = null;
      setTalking(false);
      if (how === 'browser') browserRec.cancel?.();
      else recorder.cancel?.();
    }
  }, [browserRec, cancelSpeech, leaving, recorder, sleep]);

  const onNewThread = async () => {
    if (busy) return;
    speaker.cancel();
    try {
      await clearAssistant(mode);
      setFeed([]);
      setCards([]);
      bumpSessions();
    } catch (e) {
      setNotice(e?.response?.data?.detail || e.message);
    }
  };

  // Clear the transcript: unlike a new conversation, this one is not kept
  // among the past ones (its turns stay in Messages).
  const onClearTranscript = async () => {
    if (busy || !feed.length) return;
    if (!window.confirm(t('assistant.clearConfirm'))) return;
    speaker.cancel();
    try {
      await forgetAssistantConversation(mode);
      setFeed([]);
      setCards([]);
      bumpSessions();
    } catch (e) {
      setNotice(e?.response?.data?.detail?.message || e?.response?.data?.detail || e.message);
    }
  };

  // A past conversation picked in the History tab becomes the live one: the
  // next message continues it.
  const onPickConversation = async (session) => {
    if (session.active) { setRightTab('transcript'); return; }
    if (busy) return;
    speaker.cancel();
    const data = await pastChats.activate(session.id);
    if (!data) return;
    setFeed(feedFromThread(data));
    setCards([]);
    setRightTab('transcript');
  };

  const AnswerLink = useCallback(({ href, children }) => {
    if (isScreenLink(href)) {
      return (
        <button type="button" onClick={() => openScreen(href)}
          className="inline text-indigo-600 dark:text-indigo-300 underline hover:text-indigo-800 rounded-sm">
          {children}
        </button>
      );
    }
    if (/^https?:\/\//i.test(href || '')) return <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>;
    return <>{children}</>;
  }, [openScreen]);
  const renderReply = useCallback(
    (text) => <div className="whitespace-normal"><ChatMarkdown content={text} linkComponent={AnswerLink} /></div>,
    [AnswerLink],
  );

  const earListening = ear.listening && ear.ready && phase === 'command' && !earTranscribing;
  // Held, but the microphone is still opening: what is said now is not heard.
  const micOpening = talking && talkRef.current === 'server' && !recorder.recording;
  const state = leaving ? 'idle' : markState({
    recording: (talking && !micOpening) || earListening, transcribing: transcribing || earTranscribing,
    speaking: speaker.speaking, busy, waiting: pending,
    tool: turn.tool, input: turn.input, thinking: turn.thinking, text: turn.text,
  });
  // It comes in and goes out softly inside the Chat page (index.css).
  const motion = leaving ? ' assistant-leave' : ' assistant-enter';
  // The talk button turns into stop while the assistant works or speaks, so nothing below it moves.
  // A waiting card keeps the microphone: a spoken yes or no answers it.
  const stopInPlace = !talking && !transcribing && (busy ? !pending : speaker.speaking);
  // Push to talk in the Chat page: where the mark is the one thing in sight
  // (over a begun conversation, or before anything was said) the microphone
  // stands in its place, a button to press and speak, and the box's line
  // has none (the bridge's `talkInMark`). A click starts the take and the
  // next one sends it, or it is held and let go (usePress). While the
  // assistant works or speaks the mark is back in that place, showing what
  // it is doing (`markBack`; Stop is in the box's line), and the microphone
  // returns when it is done, or sooner for a card that waits for a yes.
  const micIsMark = pushToTalk && (docked || !asked);
  const markBack = micIsMark && stopInPlace;
  const talkPress = usePress({
    talking, transcribing, active: () => Boolean(talkRef.current), start: startTalk, end: endTalk,
  }, !meta);
  // The ring around the button: the voice while it is held or heard hands-free
  // (the browser's recognition gives no level, only that someone speaks).
  const ring = talking ? recorder.level
    : earListening ? (ear.engine === 'server' ? ear.level : (ear.speech ? 0.5 : 0.1)) : 0;
  const empty = !canListen ? 'assistant.emptyText'
    : listenMode === 'conversation' ? 'assistant.emptyConversation'
      : listenMode === 'wake' ? 'assistant.emptyWake' : phone ? 'assistant.emptyVoicePhone' : 'assistant.emptyVoice';
  const answer = firstParagraph(lastAnswer(feed));
  const voiceNames = voice.speech?.voices || [];
  const voiceLanguages = voice.speech?.languages || {};
  // A line read with the picked voice, in its own language or the page's.
  const sample = useVoiceSample(`${workspace}|${mode}|${voice.speech?.provider}|${voice.speech?.model}|${prefs.voice}`);
  const playSample = () => sample.toggle(
    (signal) => sampleAssistantVoice({ voice: prefs.voice, language, workspace, mode }, { signal }),
    t('assistant.settings.sampleFailed'),
  );
  const rightOpen = wide ? prefs.transcriptOpen : sheetOpen;
  // Auto mode with the input hidden: the amber frame the input wears moves to
  // the microphone, so the person still sees tools run without asking. An
  // outline, not a ring: the dark theme repaints shadow-lg's box-shadow, which
  // would wipe a ring drawn with box-shadow too.
  const micFrame = autoOn && voiceOnly ? ' outline outline-2 outline-offset-2 outline-amber-400' : '';
  const toggleSide = () => (wide ? setPrefs({ transcriptOpen: !prefs.transcriptOpen }) : setSheetOpen(!sheetOpen));
  // The Setup tab: while the guide runs, and for a day after it finishes so
  // the person can still see what it did.
  const guideFinishedRecently = Boolean(guide?.finished_at)
    && Date.now() - new Date(guide.finished_at).getTime() < 24 * 60 * 60 * 1000;
  const showSetupTab = Boolean(guide?.active) || guideFinishedRecently;
  const listenNote = !serverStt && browserRec.available ? t('assistant.notes.browserListen')
    : !canListen ? t('assistant.notes.noListen')
      // Waiting for its name, the workspace's model hears every phrase said near the microphone.
      : listenMode === 'wake' && earEngine === 'server' ? t('assistant.notes.wakeCost') : '';
  // Every note but the cost of listening says that something is missing.
  const listenMissing = Boolean(listenNote) && listenNote !== t('assistant.notes.wakeCost');
  const speakNote = !serverSpeech ? (browserSpeechAvailable() ? t('assistant.notes.browserVoice') : t('assistant.notes.noVoice')) : '';

  // ── the Chat page's message box (assistantBridge.js) ───────────────────────
  // What the box may ask, as of the latest render, behind functions that stay
  // the same, so the bridge only speaks up when something it shows changes.
  const askedRef = useRef({});
  useEffect(() => {
    askedRef.current = {
      send: runTurn,
      stop: onStop,
      // The box's microphone: the conversation off, or on again.
      toggleListening: () => {
        speaker.unlock();
        setNotice('');
        if (conversing) endHandsFree();
        else setConversing(true);
      },
      // The box's microphone when it is pressed to speak.
      startTalk, endTalk, talkActive: () => Boolean(talkRef.current),
    };
  });
  const [asks] = useState(() => ({
    // `extras`: what the box's plus button put with the message (runTurn).
    send: (text, extras) => askedRef.current.send?.(text, extras),
    stop: () => askedRef.current.stop?.(),
    toggleListening: () => askedRef.current.toggleListening?.(),
    startTalk: () => askedRef.current.startTalk?.(),
    endTalk: () => askedRef.current.endTalk?.(),
    talkActive: () => Boolean(askedRef.current.talkActive?.()),
  }));
  const ready = Boolean(meta);
  // The Chat page's box is switched off in the settings (Voice only): only
  // where something can listen (taken for granted until that is known, so
  // the box does not show and go as it opens).
  const boxOff = Boolean(prefs.voiceOnly) && (canListen || !ready);
  const speaking = speaker.speaking;
  // The microphone is on, and still opening: what is said now is not heard yet.
  const opening = conversing && !ear.ready;
  useEffect(() => {
    bridge?.set({
      ready, canListen, busy, speaking, stopping, autoOn,
      listening: conversing, opening,
      voiceOnly: boxOff,
      // Push to talk: the box's microphone is a button to press, and what it
      // is doing; or the assistant draws that button itself, where its mark was.
      pushToTalk, talking, transcribing, talkInMark: micIsMark,
      // Something was said or written since it opened: the page is the
      // conversation from then on (pages/Chat.jsx).
      talked: asked,
      ...asks,
    });
  }, [asked, asks, autoOn, boxOff, bridge, busy, canListen, conversing, micIsMark, opening, pushToTalk, ready, speaking, stopping, talking, transcribing]);
  useEffect(() => () => bridge?.set(null), [bridge]);

  // The settings popover, the same under the gear in the header and in a
  // phone's top bar: how it listens, then what it does with the voice. On a
  // phone it is a sheet under the top bar (h-12 and its border, Layout.jsx)
  // across the whole screen, edge to edge with no sides of its own, and
  // scrolls when the screen is shorter than it.
  // In the Chat page it opens from the very foot, over the message box and
  // the line of its own buttons, the gear among them, so it has a heading
  // and a cross of its own to close it. It is measured from the box's wrap
  // (the nearest positioned element above the gear, ChatComposer): a card
  // in the middle on a wide screen; on a phone a sheet as the chat's
  // Session sheet is, let out past the box by the margin it keeps from the
  // screen's edges and its foot, rising from there, with a thick rule of
  // the brand's colour above, where it ends against the messages (forced:
  // the dark theme repaints borders by their class names).
  const settingsPanel = (
    <div className={`border-gray-200 bg-white shadow-lg p-3 space-y-3 text-sm text-left ${embedded
      ? `absolute z-50 overflow-y-auto ${phone
        ? `-bottom-3 -inset-x-3 sm:-bottom-4 sm:-inset-x-4 max-h-[75vh] border-t-2 !border-t-indigo-500${settingsRose ? '' : ' sheet-rise'}`
        : 'bottom-0 left-1/2 -translate-x-1/2 w-80 max-h-[calc(100dvh-9rem)] rounded-lg border'}`
      : `z-20 ${phoneSlot
        ? 'fixed inset-x-0 top-[calc(3rem+1px+env(safe-area-inset-top,0px))] max-h-[calc(100dvh-3rem-1px-env(safe-area-inset-top,0px))] overflow-y-auto border-b'
        : 'absolute right-0 top-full mt-1 w-80 max-w-[calc(100vw-2rem)] rounded-lg border'}`}`}
      onAnimationEnd={embedded ? (e) => { if (e.target === e.currentTarget) setSettingsRose(true); } : undefined}
      data-testid="assistant-settings">
      {embedded && (
        <div className="relative -mr-1.5 -mt-1.5 flex items-center justify-end">
          <h2 className="pointer-events-none absolute inset-x-0 text-center text-base font-semibold text-gray-800">
            {t('assistant.settings.title')}
          </h2>
          <button type="button" onClick={() => setSettingsOpen(false)} data-testid="assistant-settings-close"
            title={t('common.close')} aria-label={t('common.close')}
            className="shrink-0 w-8 h-8 flex items-center justify-center rounded-full text-gray-500 hover:bg-gray-100">
            {/* As tall as the heading's capitals, its foot on their line (the
                cross is the middle half of the icon's box). */}
            <X className="w-5 h-5" />
          </button>
        </div>
      )}
      {/* How it listens. The mode is the page's: inside the Chat page it
          listens only while that page's microphone is on, so there is
          nothing to choose there. */}
      {canListen && !embedded && (
        <div className="text-xs text-gray-600">
          <span id="assistant-listen-label" className="font-medium text-gray-800 text-sm">{t('assistant.listen.label')}</span>
          <div className="mt-1 flex rounded-lg border border-gray-200 overflow-hidden" role="radiogroup"
            aria-labelledby="assistant-listen-label" data-testid="assistant-listen-mode">
            {LISTEN_MODES.map((m, i) => (
              <button key={m} type="button" role="radio" aria-checked={listenMode === m}
                onClick={() => chooseListen(m)}
                className={`flex-1 px-2 py-1.5 ${i ? 'border-l border-gray-200' : ''} ${listenMode === m
                  ? 'bg-indigo-50 text-indigo-700 font-medium' : 'text-gray-600 hover:bg-gray-50'}`}>
                {t(`assistant.listen.modes.${m}`)}
              </button>
            ))}
          </div>
          {/* Every way's explanation lies in the one cell and only the chosen
              one shows, so the cell is as tall as the longest and the panel
              does not change height with the choice. */}
          <span className="mt-1 grid text-gray-400">
            {LISTEN_MODES.map((m) => (
              <span key={m} aria-hidden={listenMode === m ? undefined : true}
                data-testid={listenMode === m ? 'assistant-listen-hint' : undefined}
                className={`col-start-1 row-start-1 ${listenMode === m ? '' : 'invisible'}`}>
                {t(`assistant.listen.modes.${m}Hint${m === 'hold' && phone ? 'Phone' : ''}`, { phrase: wakeName })}
              </span>
            ))}
          </span>
        </div>
      )}
      <label className="flex items-start gap-2">
        <input type="checkbox" checked={voiceOnly} onChange={(e) => chooseVoiceOnly(e.target.checked)} className="mt-1" />
        <span><span className="font-medium text-gray-800">{t('assistant.settings.voiceOnly')}</span>
          <span className="block text-xs text-gray-500">{t('assistant.settings.voiceOnlyHint')}</span></span>
      </label>
      {/* The sound is the button beside the gear, so it is not a setting
          here. In the Chat page: whether the microphone stays open or is
          pressed to speak. */}
      {embedded && canListen && (
        <label className="flex items-start gap-2">
          <input type="checkbox" checked={Boolean(prefs.pushToTalk)} onChange={(e) => choosePushToTalk(e.target.checked)} className="mt-1" />
          <span><span className="font-medium text-gray-800">{t('assistant.settings.pushToTalk')}</span>
            <span className="block text-xs text-gray-500">{t('assistant.settings.pushToTalkHint')}</span></span>
        </label>
      )}
      <label className="flex items-start gap-2">
        <input type="checkbox" checked={prefs.voiceStop} onChange={(e) => setPrefs({ voiceStop: e.target.checked })} className="mt-1" />
        <span><span className="font-medium text-gray-800">{t('assistant.settings.voiceStop')}</span>
          <span className="block text-xs text-gray-500">{t('assistant.settings.voiceStopHint')}</span></span>
      </label>
      <label className="block text-xs text-gray-600">
        {t('assistant.settings.wakePhrase')}
        <input type="text" value={prefs.wakePhrase} maxLength={40}
          onChange={(e) => setPrefs({ wakePhrase: e.target.value })}
          placeholder={DEFAULT_WAKE[language] || DEFAULT_WAKE.en}
          className="mt-1 w-full border border-gray-200 rounded px-2 py-1 bg-white text-sm" />
        <span className="block mt-1 text-gray-400">{t('assistant.settings.wakePhraseHint')}</span>
      </label>
      {serverSpeech && (
        <div className="text-xs text-gray-600">
          <label htmlFor="assistant-voice">{t('assistant.settings.voice')}</label>
          <div className="mt-1 flex items-stretch gap-1.5">
            <select id="assistant-voice" value={prefs.voice} onChange={(e) => setPrefs({ voice: e.target.value })}
              className="min-w-0 flex-1 border border-gray-200 rounded px-2 py-1 bg-white text-sm">
              <option value="">{t('assistant.settings.modelVoice', { voice: voice.speech?.voice || t('assistant.settings.providerDefault') })}</option>
              {voiceNames.map((v) => (
                <option key={v} value={v}>{voiceLanguages[v] ? `${v} (${voiceLanguages[v]})` : v}</option>
              ))}
            </select>
            <button type="button" onClick={playSample} data-testid="assistant-voice-sample"
              title={t('assistant.settings.sampleHint')}
              aria-label={sample.busy ? t('assistant.settings.sampleStop') : t('assistant.settings.sample')}
              className="inline-flex shrink-0 items-center justify-center w-8 rounded border border-gray-200 text-gray-700 hover:border-indigo-300 hover:text-indigo-700">
              {sample.state.loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                : sample.state.playing ? <Square className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            </button>
          </div>
          {sample.state.error && <span className="block mt-1 text-red-600">{sample.state.error}</span>}
          {!sample.state.error && sample.state.text && (
            <span className="block mt-1 italic text-gray-400">
              {sample.state.language ? `${sample.state.language}: ` : ''}«{sample.state.text}»
            </span>
          )}
          <span className="block mt-1 text-gray-400">{t('assistant.settings.voiceHint')}</span>
        </div>
      )}
    </div>
  );

  // The conversation line by line: a person's line with the names of what
  // came with it under it.
  const transcript = feed.map((e, i) => (e.k === 'note'
    ? <div key={i} className="text-[11px] text-center text-gray-500">{e.text}</div>
    : e.refusal
      ? <RefusalCard key={i} refusal={e.refusal} />
      : (
        <Fragment key={i}>
          <FeedItem e={e} renderText={renderReply} />
          {e.k === 'user' && e.attached?.length > 0 && (
            <div className="flex flex-wrap justify-end gap-1" data-testid="assistant-attached">
              {e.attached.map((name) => (
                <span key={name} className="inline-flex max-w-full items-center gap-1 rounded-full border border-gray-200 bg-white px-2 py-0.5 text-[11px] text-gray-600">
                  <Paperclip className="w-3 h-3 shrink-0" /><span className="truncate">{name}</span>
                </span>
              ))}
            </div>
          )}
        </Fragment>
      )));

  // Inside the Chat page. Until something is said: the mark with its state
  // and a line on how to ask, where the agent's heading stands on an empty
  // conversation. From then on: the conversation, with what waits for a
  // decision and the mark at its end, scrolling behind the message box that
  // the page has moved to the foot (the room for it is the page's
  // `--chat-composer-height`). Nothing else of the page is drawn there but
  // what went wrong, under the mark (`wrong`).
  if (embedded) {
    // Its own buttons, drawn in the Chat page's message box.
    // A tenth larger than the box's other buttons, as the microphone and
    // the cross beside them in that line are (ChatComposer, `asstLine`).
    const round = 'flex-shrink-0 w-[2.2rem] h-[2.2rem] flex items-center justify-center rounded-full transition-colors disabled:opacity-40';
    const glyph = 'w-[1.1rem] h-[1.1rem]';
    const plain = 'bg-gray-100 text-gray-600 hover:bg-gray-200';
    // Still drawn while it leaves: the box fades them out with the mark.
    const controls = controlsSlot ? createPortal(
      <>
        {!chat && (
          <button type="button" role="switch" aria-checked={autoOn} disabled={!autoAllowed}
            onClick={() => setPrefs({ autoApprove: !prefs.autoApprove })}
            title={autoAllowed ? (autoOn ? t('chat.autoMode.on') : t('chat.autoMode.off')) : t('chat.autoMode.disabledByAdmin')}
            aria-label={autoOn ? t('chat.autoMode.on') : t('chat.autoMode.off')}
            data-testid="assistant-auto-mode"
            className={`${round} ${autoOn ? 'bg-amber-100 text-amber-800 hover:bg-amber-200' : plain}`}>
            <Zap className={glyph} />
          </button>
        )}
        {/* The settings first, the sound after: at the two ends of the line when they stand apart. */}
        <div ref={settingsRef}>
          <button type="button" onClick={() => setSettingsOpen((o) => !o)} aria-expanded={settingsOpen}
            title={t('assistant.settings.title')} aria-label={t('assistant.settings.title')}
            data-testid="assistant-settings-toggle"
            // Filled while its settings are open; not on a phone, where the
            // sheet lies over it.
            className={`${round} ${settingsOpen && !phone ? 'bg-indigo-600 text-white hover:bg-indigo-700' : plain}`}>
            <Settings2 className={glyph} />
          </button>
          {settingsOpen && settingsPanel}
        </div>
        <button type="button" onClick={() => setPrefs({ muted: !prefs.muted })}
          title={prefs.muted ? t('assistant.unmute') : t('assistant.mute')}
          aria-label={prefs.muted ? t('assistant.unmute') : t('assistant.mute')} aria-pressed={prefs.muted}
          data-testid="assistant-mute"
          className={`${round} ${plain}`}>
          {prefs.muted ? <VolumeX className={glyph} /> : <Volume2 className={glyph} />}
        </button>
      </>,
      controlsSlot,
    ) : null;
    // What went wrong (nothing was heard, the microphone is blocked): said
    // under the mark, in each of the three shapes, not by the message box.
    const wrong = leaving ? '' : (loadError || notice || '');
    const mark = (size) => (
      <>
        <LiveMark state={state} size={size} minHold={500} />
        <div className="text-sm text-gray-500 h-5" aria-live="polite" data-testid="assistant-state">
          {state === 'idle' ? '' : t(`liveMark.states.${state}`, { defaultValue: '' })}
        </div>
      </>
    );
    // The microphone in the mark's place (`micIsMark`, and not `markBack`):
    // red with a square while it listens, and turning while what was said
    // is made text.
    const talkMark = (box, glyph, look) => (
      <button type="button" data-testid="assistant-talk"
        {...talkPress}
        disabled={!meta || transcribing}
        title={t(talking ? 'chat.voice.assistantTalkStop' : 'chat.voice.assistantTalk')}
        aria-label={t(talking ? 'chat.voice.assistantTalkStop' : 'chat.voice.assistantTalk')}
        aria-pressed={talking}
        data-state={transcribing ? 'transcribing' : talking ? 'recording' : 'idle'}
        style={{ width: box, height: box }}
        className={`${look} flex items-center justify-center rounded-full text-white select-none touch-none [-webkit-touch-callout:none] transition-colors disabled:opacity-60 ${
          talking ? 'bg-red-500 hover:bg-red-600' : 'bg-indigo-600 hover:bg-indigo-700'}`}>
        {transcribing ? <Loader2 className="animate-spin" style={{ width: glyph, height: glyph }} />
          : talking ? <Square className="fill-current" style={{ width: glyph * 0.8, height: glyph * 0.8 }} />
            : <Mic style={{ width: glyph, height: glyph }} />}
      </button>
    );
    // The plate's shadow; with the message box right under it, a shadow
    // that falls less far down, so it does not lie on the box (index.css).
    const plate = boxOff ? 'assistant-plate' : 'assistant-plate assistant-plate-near';
    const waiting = (
      <>
        {screenOffer && (
          <button type="button" onClick={() => { const path = screenOffer; setScreenOffer(null); openScreen(path); }}
            data-testid="assistant-screen-offer"
            className="text-sm font-medium text-indigo-600 underline hover:text-indigo-800">
            {t('assistant.screen.show')}
          </button>
        )}
        {cards.length > 0 && (
          <div className="w-full max-w-xl space-y-2 text-left">
            {cards.map((c) => <ToolApprovalCard key={c.approval_id} approval={c} live={busy} />)}
          </div>
        )}
      </>
    );
    if (docked) {
      // The mark alone, with no frame, name or line of text: what it is
      // doing is the mark's own scene (and said aloud to a screen reader),
      // the answer is spoken, and the line, the answer and a card that
      // waits for a decision are in the conversation behind it, which the
      // Chat page writes. Only a page it offers to show is drawn with it.
      // It lies over the foot of the transcript (ChatComposer), so it is as
      // wide as the mark and no wider, and smaller on a phone, whose
      // transcript has less to spare.
      return (
        <div className={`relative flex flex-col items-center gap-2${motion}`} data-testid="assistant-stage">
          {controls}
          {/* Hung over the mark, so it moves nothing: the mark stands in
              the line of the assistant's buttons (ChatComposer), with the
              box or the foot of the page right under it. The end of the
              conversation is just there, so it has a plate of its own to
              be read on. */}
          {wrong && (
            <p className="absolute bottom-full mb-2 left-1/2 -translate-x-1/2 w-max max-w-[min(22rem,calc(100vw-2rem))] rounded-lg border border-amber-200 bg-white px-2.5 py-1 text-center text-[11px] leading-tight text-amber-700 shadow"
              role="alert" data-testid="assistant-wrong">{wrong}</p>
          )}
          {/* Over the messages, which scroll behind it: on a plate of its
              own, the page's surface inside a ring of the brand's colour and
              a shadow all the way round (`assistant-plate`, index.css), so
              the mark reads whatever passes under it and the plate is told
              from a message's bubble of the same surface. */}
          {/* The microphone is as large as the plate, so nothing moves as
              one takes the other's place. The plate is DOCKED_MARK_PX tall
              (assistantState.js): the mark, 8 or 12 px round it, the border. */}
          {micIsMark && !markBack ? talkMark(phone ? DOCKED_MARK_PX.phone : DOCKED_MARK_PX.wide, phone ? 32 : 44, plate) : (
            <div className={`${plate} rounded-full border-2 border-indigo-500 bg-white ${phone ? 'p-2' : 'p-3'}`} data-testid="assistant-mark">
              <LiveMark state={state} size={phone ? 64 : 96} minHold={500} />
            </div>
          )}
          <span className="sr-only" aria-live="polite" data-testid="assistant-state">
            {state === 'idle' ? '' : t(`liveMark.states.${state}`, { defaultValue: '' })}
          </span>
          {chat ? screenOffer && (
            <button type="button" onClick={() => { const path = screenOffer; setScreenOffer(null); openScreen(path); }}
              data-testid="assistant-screen-offer"
              className="text-sm font-medium text-indigo-600 underline hover:text-indigo-800">
              {t('assistant.screen.show')}
            </button>
          ) : waiting}
        </div>
      );
    }
    if (!asked) {
      // A phone has no landing (the box is at the foot from the start), so
      // there the mark is in the middle of what is left of the page above
      // the box, whose height the page keeps in `--chat-composer-height`.
      return (
        <div className={`${phone ? 'flex-1 min-h-0 w-full flex flex-col items-center justify-center gap-4 px-6 text-center' : 'w-full flex flex-col items-center gap-4'}${motion}`}
          style={phone ? { paddingBottom: 'var(--chat-composer-height, 0px)' } : undefined} data-testid="assistant-stage">
          {controls}
          <div className="flex flex-col items-center gap-2">
            {micIsMark && !markBack ? (
              <>
                {/* In the room the mark takes, so nothing moves as one takes the other's place. */}
                <div className="flex h-32 items-center justify-center">{talkMark(104, 40, 'shadow-lg')}</div>
                <div className="text-sm text-gray-500 h-5" aria-live="polite" data-testid="assistant-state">
                  {state === 'idle' ? '' : t(`liveMark.states.${state}`, { defaultValue: '' })}
                </div>
              </>
            ) : mark(128)}
          </div>
          {/* Its room is kept, so the mark and the line under it stay put when it comes and goes. */}
          <p className="-my-2 min-h-8 max-w-md text-center text-xs text-amber-700" role={wrong ? 'alert' : undefined}
            data-testid="assistant-wrong">{wrong}</p>
          <div className="w-full max-w-2xl min-h-[3rem] text-center text-lg leading-relaxed text-gray-800"
            data-testid="assistant-answer">
            <p className="text-gray-400 text-base">
              {t(!canListen ? 'assistant.emptyChatText'
                : pushToTalk ? (prefs.voiceOnly ? 'assistant.emptyChatPushVoice' : 'assistant.emptyChatPush')
                  : prefs.voiceOnly ? 'assistant.emptyChatVoice' : 'assistant.emptyChat')}
            </p>
          </div>
          {waiting}
        </div>
      );
    }
    return (
      <div ref={feedRef} className="flex-1 min-h-0 w-full overflow-y-auto" data-testid="assistant-stage"
        style={{ paddingBottom: 'var(--chat-composer-height, 0px)' }}>
        {controls}
        <div className="max-w-3xl mx-auto px-3 sm:px-6 pt-6 pb-4 space-y-2 text-left" data-testid="assistant-transcript">
          {transcript}
          {waiting}
          <div className="flex items-center gap-3 pt-3" data-testid="assistant-mark">{mark(48)}</div>
          {wrong && <p className="text-xs text-amber-700" role="alert" data-testid="assistant-wrong">{wrong}</p>}
        </div>
      </div>
    );
  }

  // What the notes say. Something that went wrong just now (nothing was
  // heard, the microphone is blocked), and what stands the whole visit: a
  // voice model that is not added, or what listening costs. The second kind
  // stays while the first is shown: one does not say the other.
  const noticeLine = notice ? <p className="text-xs text-amber-700" data-testid="assistant-notice">{notice}</p> : null;
  const showSpeakNote = Boolean(speakNote) && !prefs.muted;
  const modelLines = (listenNote || showSpeakNote) ? (
    <>
      {/* A note that a model is not added is a warning (something
          is missing and the browser stands in), in the warning's
          colour; what listening costs is a remark, in gray. */}
      {listenNote && (
        <p className={`text-[11px] ${listenMissing ? 'text-amber-700' : 'text-gray-400'}`}
          data-testid={listenMissing ? 'assistant-no-listen-model' : undefined}>{listenNote}</p>
      )}
      {showSpeakNote && (
        <p className="text-[11px] text-amber-700" data-testid="assistant-no-speech-model">{speakNote}</p>
      )}
    </>
  ) : null;
  // The button that listens, with Stop or the end of a conversation beside
  // it. On a wide screen it is in the column under the answer, a line on how
  // to use it under it and the notes hung below. A phone has it at the foot
  // of the page, over the text field when there is one, with no line of
  // text under it (the mark says what is going on; a screen reader still
  // gets the line, which names no Space there); what went wrong is hung
  // over the button, and what is missing is under the answer, in the column.
  const controls = (
    <div className="relative flex flex-col items-center gap-2">
      <div className="relative">
        {/* The level of the voice, around the button, while it is held or heard. */}
        <span aria-hidden className="absolute inset-0 rounded-full bg-indigo-400/30 transition-transform duration-75"
          style={{ transform: `scale(${1 + ring * 0.6})` }} />
        {stopInPlace ? (
          <button
            type="button"
            data-tour="assistant-talk"
            onClick={onStop}
            disabled={stopping}
            aria-label={t('assistant.stop')}
            className={`relative w-20 h-20 rounded-full flex items-center justify-center text-white shadow-lg select-none bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40${micFrame}`}
          >
            {stopping ? <Loader2 className="w-8 h-8 animate-spin" /> : <Square className="w-7 h-7 fill-current" />}
          </button>
        ) : handsFree ? (
          <button
            type="button"
            data-tour="assistant-talk"
            data-testid="assistant-handsfree"
            disabled={!canListen}
            onClick={tapHandsFree}
            aria-label={listenMode === 'conversation'
              ? t(conversing ? 'assistant.listen.end' : 'assistant.listen.start')
              : t(awake ? 'assistant.listen.sleep' : 'assistant.listen.callNow')}
            aria-pressed={listenMode === 'conversation' ? conversing : awake}
            className={`relative w-20 h-20 rounded-full flex items-center justify-center text-white shadow-lg select-none transition-colors ${
              (listenMode === 'conversation' ? conversing : awake) ? 'bg-red-500 hover:bg-red-600' : 'bg-indigo-600 hover:bg-indigo-700'} disabled:opacity-40${micFrame}`}
          >
            {earTranscribing ? <Loader2 className="w-8 h-8 animate-spin" />
              : listenMode === 'conversation' ? (conversing ? <PhoneOff className="w-8 h-8" /> : <Phone className="w-8 h-8" />)
                : <Mic className="w-8 h-8" />}
          </button>
        ) : (
          <button
            type="button"
            data-tour="assistant-talk"
            disabled={!canListen || transcribing}
            onPointerDown={(e) => { e.preventDefault(); startTalk(); }}
            onPointerUp={endTalk}
            onPointerLeave={() => { if (talkRef.current) endTalk(); }}
            onContextMenu={(e) => e.preventDefault()}
            aria-label={t('assistant.talk')}
            aria-pressed={talking}
            className={`relative w-20 h-20 rounded-full flex items-center justify-center text-white shadow-lg select-none touch-none [-webkit-touch-callout:none] transition-colors ${
              talking ? 'bg-red-500' : 'bg-indigo-600 hover:bg-indigo-700'} disabled:opacity-40${micFrame}`}
          >
            {transcribing ? <Loader2 className="w-8 h-8 animate-spin" /> : <Mic className="w-8 h-8" />}
          </button>
        )}
        {/* While a card waits the button stays a microphone for a spoken yes, so stop sits beside it. */}
        {busy && pending && !stopInPlace && (
          <button type="button" onClick={onStop} disabled={stopping}
            title={t('assistant.stop')} aria-label={t('assistant.stop')}
            className="absolute left-full top-1/2 -translate-y-1/2 ml-3 w-9 h-9 rounded-full flex items-center justify-center border border-gray-200 bg-white text-gray-600 hover:bg-gray-50 disabled:opacity-40">
            {stopping ? <Loader2 className="w-4 h-4 animate-spin" /> : <StopCircle className="w-4 h-4" />}
          </button>
        )}
        {/* A conversation goes on while it answers: ending it sits beside Stop. */}
        {conversing && stopInPlace && (
          <button type="button" onClick={() => endHandsFree()}
            title={t('assistant.listen.end')} aria-label={t('assistant.listen.end')}
            className="absolute left-full top-1/2 -translate-y-1/2 ml-3 w-9 h-9 rounded-full flex items-center justify-center border border-gray-200 bg-white text-gray-600 hover:bg-gray-50">
            <PhoneOff className="w-4 h-4" />
          </button>
        )}
      </div>
      <div className={`text-xs text-gray-500 text-center${phone ? ' sr-only' : ''}`} data-testid="assistant-hint">
        {stopInPlace ? t(stopping ? 'assistant.stopping' : voiceStopOn ? 'assistant.tapOrSayStop' : 'assistant.tapToStop')
          : micOpening || (conversing && !ear.ready) ? t('assistant.micOpening')
            : talking ? t('assistant.release') : transcribing || earTranscribing ? t('assistant.transcribing')
            : listenMode === 'conversation' ? t(conversing ? 'assistant.listen.conversing' : phone ? 'assistant.listen.tapToStartPhone' : 'assistant.listen.tapToStart')
              : listenMode === 'wake' ? (awake ? t('assistant.listen.awake') : t('assistant.listen.sayName', { phrase: wakeName }))
                : t(phone ? 'assistant.holdPhone' : 'assistant.hold')}
      </div>
      {/* Notes hang below the controls rather than in the column, so one
          appearing (a conversation ended, a voice fell back) does not
          push the centred mark and button up. */}
      {!phone && (noticeLine || modelLines) && (
        <div className="absolute top-full left-1/2 -translate-x-1/2 mt-3 w-[min(36rem,calc(100cqw-2rem))] text-center space-y-1"
          data-testid="assistant-notes">
          {noticeLine}
          {modelLines}
        </div>
      )}
    </div>
  );

  return (
    <div className="h-full flex min-h-0" data-testid="assistant-page">
      {/* A container, so what hangs under the controls (the notes) is as wide
          as this column allows, not as the window: with the transcript open
          beside it the column is the narrower of the two. */}
      <section className="flex-1 min-w-0 flex flex-col [container-type:inline-size]">
        {/* On a phone the header's line is the app's top bar (PhoneTitleSlot):
            the title on the left, the controls on the right. */}
        {phoneSlot ? createPortal(
          <>
            <h1 className="min-w-0 truncate text-base font-bold text-gray-900 flex items-center gap-2">
              <AudioLines className="w-4 h-4 shrink-0 text-indigo-600" /> {t('assistant.title')}
            </h1>
            <div className="ml-auto flex shrink-0 items-center gap-0.5">
              {showModeSwitch(meta) && (
                <div className="inline-flex rounded-lg border border-gray-200 overflow-hidden text-xs" role="tablist"
                  aria-label={t('assistant.mode.label')} data-testid="assistant-mode-switch">
                  {['personal', 'service'].map((m, i) => (
                    <button key={m} type="button" role="tab" aria-selected={mode === m} disabled={busy}
                      onClick={() => setMode(m)}
                      className={`px-3 py-1.5 ${i ? 'border-l border-gray-200' : ''} ${mode === m
                        ? 'bg-indigo-50 text-indigo-700' : 'text-gray-600 hover:bg-gray-50'}`}>
                      {t(`assistant.mode.${m}`)}
                    </button>
                  ))}
                </div>
              )}
              <button type="button" role="switch" aria-checked={autoOn} disabled={!autoAllowed}
                onClick={() => setPrefs({ autoApprove: !prefs.autoApprove })}
                title={autoAllowed ? undefined : t('chat.autoMode.disabledByAdmin')}
                data-testid="assistant-auto-mode"
                className={`inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium disabled:opacity-40 ${autoOn
                  ? 'bg-amber-100 text-amber-800 hover:bg-amber-200' : 'text-gray-500 hover:bg-gray-100'}`}>
                <Zap className="w-4 h-4" />
                <span className="hidden sm:inline">{autoOn ? t('chat.autoMode.on') : t('chat.autoMode.off')}</span>
              </button>
              <button type="button" onClick={() => setPrefs({ muted: !prefs.muted })}
                title={prefs.muted ? t('assistant.unmute') : t('assistant.mute')}
                aria-label={prefs.muted ? t('assistant.unmute') : t('assistant.mute')} aria-pressed={prefs.muted}
                className="p-2 rounded-lg text-gray-500 hover:bg-gray-100">
                {prefs.muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>
              <div className="relative" ref={settingsRef}>
                <button type="button" onClick={() => setSettingsOpen((o) => !o)} aria-expanded={settingsOpen}
                  title={t('assistant.settings.title')} aria-label={t('assistant.settings.title')}
                  className={`p-2 rounded-lg ${settingsOpen ? 'bg-indigo-50 text-indigo-700' : 'text-gray-500 hover:bg-gray-100'}`}>
                  <Settings2 className="w-4 h-4" />
                </button>
                {settingsOpen && settingsPanel}
              </div>
              <button type="button" onClick={onNewThread} disabled={busy || !feed.length}
                title={t('assistant.newThread')} aria-label={t('assistant.newThread')}
                className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 disabled:opacity-40">
                <MessageSquarePlus className="w-4 h-4" />
              </button>
              <button type="button" onClick={toggleSide} data-testid="assistant-side-toggle"
                title={rightOpen ? t('assistant.hideTranscript') : t('assistant.showTranscript')}
                aria-label={rightOpen ? t('assistant.hideTranscript') : t('assistant.showTranscript')}
                className="p-2 rounded-lg text-gray-500 hover:bg-gray-100">
                {rightOpen ? <PanelRightClose className="w-4 h-4" /> : <PanelRightOpen className="w-4 h-4" />}
              </button>
            </div>
          </>,
          phoneSlot,
        ) : (
          <header className="flex flex-wrap items-center gap-2 px-4 sm:px-6 py-2 min-h-14">
            <h1 className="text-lg font-semibold text-gray-900 flex items-center gap-2 mr-auto">
              <AudioLines className="w-5 h-5 text-indigo-600" /> {t('assistant.title')}
            </h1>
            {showModeSwitch(meta) && (
              <div className="inline-flex rounded-lg border border-gray-200 overflow-hidden text-xs" role="tablist"
                aria-label={t('assistant.mode.label')} data-testid="assistant-mode-switch">
                {['personal', 'service'].map((m, i) => (
                  <button key={m} type="button" role="tab" aria-selected={mode === m} disabled={busy}
                    onClick={() => setMode(m)}
                    className={`px-3 py-1.5 ${i ? 'border-l border-gray-200' : ''} ${mode === m
                      ? 'bg-indigo-50 text-indigo-700' : 'text-gray-600 hover:bg-gray-50'}`}>
                    {t(`assistant.mode.${m}`)}
                  </button>
                ))}
              </div>
            )}
            <button type="button" role="switch" aria-checked={autoOn} disabled={!autoAllowed}
              onClick={() => setPrefs({ autoApprove: !prefs.autoApprove })}
              title={autoAllowed ? undefined : t('chat.autoMode.disabledByAdmin')}
              data-testid="assistant-auto-mode"
              className={`inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium disabled:opacity-40 ${autoOn
                ? 'bg-amber-100 text-amber-800 hover:bg-amber-200' : 'text-gray-500 hover:bg-gray-100'}`}>
              <Zap className="w-4 h-4" />
              <span className="hidden sm:inline">{autoOn ? t('chat.autoMode.on') : t('chat.autoMode.off')}</span>
            </button>
            <button type="button" onClick={() => setPrefs({ muted: !prefs.muted })}
              title={prefs.muted ? t('assistant.unmute') : t('assistant.mute')}
              aria-label={prefs.muted ? t('assistant.unmute') : t('assistant.mute')} aria-pressed={prefs.muted}
              className="p-2 rounded-lg text-gray-500 hover:bg-gray-100">
              {prefs.muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
            </button>
            <div className="relative" ref={settingsRef}>
              <button type="button" onClick={() => setSettingsOpen((o) => !o)} aria-expanded={settingsOpen}
                title={t('assistant.settings.title')} aria-label={t('assistant.settings.title')}
                className={`p-2 rounded-lg ${settingsOpen ? 'bg-indigo-50 text-indigo-700' : 'text-gray-500 hover:bg-gray-100'}`}>
                <Settings2 className="w-4 h-4" />
              </button>
              {settingsOpen && settingsPanel}
            </div>
            <button type="button" onClick={onNewThread} disabled={busy || !feed.length}
              title={t('assistant.newThread')} aria-label={t('assistant.newThread')}
              className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 disabled:opacity-40">
              <MessageSquarePlus className="w-4 h-4" />
            </button>
            <button type="button" onClick={toggleSide} data-testid="assistant-side-toggle"
              title={rightOpen ? t('assistant.hideTranscript') : t('assistant.showTranscript')}
              aria-label={rightOpen ? t('assistant.hideTranscript') : t('assistant.showTranscript')}
              className="p-2 rounded-lg text-gray-500 hover:bg-gray-100">
              {rightOpen ? <PanelRightClose className="w-4 h-4" /> : <PanelRightOpen className="w-4 h-4" />}
            </button>
          </header>
        )}
        <div className="flex-1 min-h-0 overflow-y-auto flex flex-col items-center justify-center gap-6 px-4 sm:px-8 py-8">
          {loadError && <div className="text-sm text-red-600">{loadError}</div>}
          <div className="flex flex-col items-center gap-2">
            <LiveMark state={state} size={wide ? 168 : 128} minHold={500} />
            <div className="text-sm text-gray-500 h-5" aria-live="polite" data-testid="assistant-state">
              {state === 'idle' ? '' : t(`liveMark.states.${state}`, { defaultValue: '' })}
            </div>
          </div>

          <div className="w-full max-w-2xl min-h-[3rem] text-center text-lg leading-relaxed text-gray-800"
            data-testid="assistant-answer">
            {answer ? renderReply(answer)
              : <p className="text-gray-400 text-base">{t(empty, { phrase: wakeName })}</p>}
            {phone && modelLines && (
              <div className="mt-3 space-y-1 leading-normal" data-testid="assistant-model-notes">{modelLines}</div>
            )}
          </div>

          {screenOffer && (
            <button type="button" onClick={() => { const path = screenOffer; setScreenOffer(null); openScreen(path); }}
              data-testid="assistant-screen-offer"
              className="text-sm font-medium text-indigo-600 underline hover:text-indigo-800">
              {t('assistant.screen.show')}
            </button>
          )}

          {cards.length > 0 && (
            <div className="w-full max-w-xl space-y-2">
              {cards.map((c) => <ToolApprovalCard key={c.approval_id} approval={c} live={busy} />)}
            </div>
          )}

          {!phone && controls}

        </div>

        {phone && (
          <div className={`relative shrink-0 flex justify-center pt-2 ${voiceOnly ? 'pb-5' : 'pb-2'}`} data-testid="assistant-controls">
            {/* Hung over the button, on the foot of the column above, so a
                note that comes and goes moves nothing on the page. */}
            {noticeLine && (
              <div className="pointer-events-none absolute inset-x-0 bottom-full px-4 pb-1 text-center" data-testid="assistant-notes">{noticeLine}</div>
            )}
            {controls}
          </div>
        )}
        {/* The text field: the Chat page's message box (ComposerBox), at the
            foot of the page, amber-framed in auto mode as it is there, with
            the same plus button for what goes with the message. */}
        {!voiceOnly && (
          <div className="shrink-0 px-3 sm:px-4 pb-3 sm:pb-4 pt-2">
            <div className="max-w-3xl mx-auto">
              <input ref={fileInputRef} type="file" multiple className="hidden" onChange={onPickFiles} />
              <PendingReferences references={pendingReferences} onRemove={removeReference} disabled={busy} />
              <PendingAttachments
                attachments={pendingAttachments}
                workspace={workspace}
                onToggleStore={toggleAttachmentStore}
                onRemove={removeAttachment}
                disabled={busy}
              />
              <ComposerBox
                testId="assistant-composer"
                highlight={autoOn}
                leading={(
                  <AttachButton
                    open={attachMenuOpen}
                    onOpenChange={setAttachMenuOpen}
                    disabled={busy || !meta}
                    contextKinds={contextKinds}
                    onFiles={() => fileInputRef.current?.click()}
                    onWorkspaceFiles={() => setFilePickerOpen(true)}
                    onKind={setPickerKind}
                  />
                )}
                actions={(
                  <button type="button" onClick={onSend} disabled={busy || !input.trim()}
                    title={t('assistant.send')} aria-label={t('assistant.send')}
                    className={COMPOSER_SEND_CLS}>
                    <Send className="w-3.5 h-3.5" />
                  </button>
                )}
              >
                <textarea
                  ref={inputRef}
                  rows={1}
                  value={input}
                  onChange={(e) => { setInput(e.target.value); if (!e.target.value) typedFromVoiceRef.current = false; }}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); onSend(); } }}
                  placeholder={t('assistant.placeholder')}
                  disabled={busy}
                  className={COMPOSER_TEXTAREA_CLS}
                />
              </ComposerBox>
              {attachmentError && <p className="mt-2 text-xs text-red-600">{attachmentError}</p>}
              <AttachPickers
                workspace={workspace}
                filePickerOpen={filePickerOpen}
                onCloseFilePicker={() => setFilePickerOpen(false)}
                attachments={pendingAttachments}
                onAddWorkspaceFiles={addWorkspaceFiles}
                pickerKind={pickerKind}
                onClosePicker={() => setPickerKind(null)}
                references={pendingReferences}
                onAddReferences={addReferences}
              />
            </div>
          </div>
        )}
      </section>

      {rightOpen && (
        <aside className={wide
          ? 'w-[26rem] xl:w-[32rem] shrink-0 border-l border-gray-200 bg-white flex flex-col min-h-0'
          // A phone: the whole screen, above the app's own top bar and drawer.
          : 'fixed inset-0 z-50 bg-white flex flex-col min-h-0 pt-safe pb-safe px-safe'}
          data-testid="assistant-side">
          {/* As tall as the page's header beside it (min-h-14 there). */}
          <div className="flex items-center gap-1 px-3 h-14 border-b border-gray-200 shrink-0 text-xs" role="tablist"
            data-testid="assistant-side-tabs">
            {['transcript', 'history', ...(screen ? ['screen'] : []), ...(showSetupTab ? ['setup'] : [])].map((tab) => (
              <button key={tab} type="button" role="tab" aria-selected={rightTab === tab}
                onClick={() => { if (tab === 'history') pastChats.reload(); setRightTab(tab); }}
                className={`px-2.5 py-1 rounded-md ${rightTab === tab ? 'bg-indigo-50 text-indigo-700' : 'text-gray-500 hover:bg-gray-50'}`}>
                {t(`assistant.tabs.${tab}`)}
              </button>
            ))}
            {rightTab === 'transcript' && (
              <button type="button" onClick={onClearTranscript} disabled={busy || !feed.length}
                title={t('assistant.clearTranscript')} aria-label={t('assistant.clearTranscript')}
                className="ml-auto p-2 rounded-lg text-gray-500 hover:bg-gray-100 disabled:opacity-40">
                <Eraser className="w-4 h-4" />
              </button>
            )}
            {!wide && (
              <button type="button" onClick={() => setSheetOpen(false)} data-testid="assistant-side-close"
                title={t('common.close')} aria-label={t('common.close')}
                className={`${rightTab === 'transcript' ? '' : 'ml-auto '}p-2 rounded-lg text-gray-500 hover:bg-gray-100`}>
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
          {rightTab === 'screen' && screen ? (
            <ScreenPanel path={screen} onClose={() => { setScreen(null); setRightTab('transcript'); }} />
          ) : rightTab === 'setup' ? (
            <SetupGuidePanel guide={guide} act={guideAct} onAsk={askStep} />
          ) : rightTab === 'history' ? (
            <div className="flex-1 min-h-0 overflow-y-auto p-3" data-testid="assistant-history">
              {pastSessions.length === 0 && !pastChats.loaded ? (
                <PageLoader size="sm" showLabel={false} />
              ) : pastSessions.length === 0 ? (
                <p className="text-xs text-gray-400">{t('assistant.historyEmpty')}</p>
              ) : (
                <ChatSessionList
                  sessions={pastSessions}
                  working={pastChats.working}
                  error={busy ? t('assistant.historyBusy') : pastChats.error}
                  onPick={onPickConversation}
                  onDelete={(s) => pastChats.remove(s.id)}
                  onClose={() => setRightTab('transcript')}
                />
              )}
            </div>
          ) : (
            <div ref={feedRef} className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2" data-testid="assistant-transcript">
              {feed.length === 0 && <p className="text-xs text-gray-400">{t('assistant.transcriptEmpty')}</p>}
              {transcript}
              {busy && (
                <div className="flex items-center gap-1.5 text-xs text-violet-500">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" /> {t('assistant.working')}
                </div>
              )}
            </div>
          )}
        </aside>
      )}
    </div>
  );
}
