import ContextMeter from '../ContextMeter';
import { CONTEXT_HIGH, CONTEXT_WARN, hasContextReading } from '../contextUsage';
import { Clock, Send, Send as SendIcon, StopCircle, Terminal, X, Zap } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useChatPage } from './context';
import { useI18n } from '../../i18n';
import ComposerMic, { AssistantButton, AssistantCloseButton, AssistantMicSwitch, AssistantTalkButton, VoiceStatus } from './ComposerMic';
import { attachedNames, attachmentPayload, referencePayload } from './send/buildRequest';
import { useAssistantBridge } from '../assistant/assistantBridge';
import { composerChoices, composerPickers, targetGap } from './composerPickers';
import useChatVoice from './useChatVoice';
import ComposerBox from './ComposerBox';
import { BackgroundRunsButton } from './BackgroundRuns';
import { COMPOSER_SEND_CLS, COMPOSER_STOP_CLS, COMPOSER_TEXTAREA_CLS } from './composerStyles';
import { AttachButton, AttachPickers, PendingAttachments, PendingReferences } from './ComposerAttachments';
import { MentionChip, MentionMenu } from './MentionMenu';
import useAgentMention from './useAgentMention';
import { teamMentionMembers } from './agentMention';
import { usePhone } from '../../lib/phone';
import { PendingQuotes } from './QuoteBlocks';
import { isQuote } from './quote';

function isTyping(target) {
  const tag = target?.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable;
}

/**
 * While a turn runs: how a message typed now reaches it (Steer, Interrupt,
 * Queue; see ./steering.js), the one-line hint for the chosen way, and the
 * messages waiting for the turn to end.
 */
/** The dot on a phone's plus button: the context is getting tight (`warn`)
 *  or is nearly or wholly used up (`high`). */
function contextMark(usage) {
  const { used = 0, window: limit = 0, overflow = false } = usage || {};
  if (overflow) return 'high';
  if (!limit || !used) return null;
  const ratio = used / limit;
  return ratio >= CONTEXT_HIGH ? 'high' : ratio >= CONTEXT_WARN ? 'warn' : null;
}

function SteerBar({ steering, t }) {
  const { modes, activeMode, setMode, queued, removeQueued, error, notice } = steering;
  if (!steering.busy && !queued.length && !error && !notice) return null;
  return (
    <div className="mb-2 space-y-1.5" data-testid="steer-bar">
      {steering.busy && modes.length > 1 && (
        // The modes alone, in the middle over the box; what each one does is
        // on its button, under the pointer.
        <div className="flex justify-center min-w-0">
          <div className="inline-flex flex-shrink-0 rounded-full border border-gray-200 bg-gray-50 p-0.5" role="radiogroup">
            {modes.map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={activeMode === m}
                onClick={() => setMode(m)}
                title={t(`steering.modeHints.${m}`)}
                className={`px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap rounded-full transition-colors ${
                  activeMode === m ? 'bg-white text-indigo-700 shadow-sm' : 'text-gray-500 hover:text-gray-700'
                }`}
              >
                {t(`steering.modes.${m}`)}
              </button>
            ))}
          </div>
        </div>
      )}
      {steering.busy && modes.length === 1 && (
        <p className="text-[11px] text-gray-400">{t('steering.queueOnlyHint')}</p>
      )}
      {queued.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {queued.map((q) => (
            <span
              key={q.id}
              title={t('steering.queuedTitle')}
              className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] text-amber-800"
            >
              {q.interrupt ? <Zap className="h-3 w-3" /> : <Clock className="h-3 w-3" />}
              {q.interrupt && <span className="font-semibold">{t('steering.interruptTag')}</span>}
              <span className="truncate max-w-[18rem]">{q.text}</span>
              <button
                type="button"
                onClick={() => removeQueued(q.id)}
                className="text-amber-500 hover:text-red-600"
                title={t('steering.removeQueued')}
                aria-label={t('steering.removeQueued')}
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}
      {notice === 'restored' && <p className="text-[11px] text-gray-500">{t('steering.restored')}</p>}
      {error && <p className="text-[11px] text-red-600">{t('steering.failed', { error })}</p>}
    </div>
  );
}

/**
 * Writing the next turn: the box, the slash-command picker, the attachments and
 * the hub records that ride along with it. The box stays open while a turn
 * runs, so a message can steer it, interrupt it or wait for it.
 */
export default function ChatComposer() {
  const page = useChatPage();
  // The "from workspace files" dialog (docs/files.md): files already stored
  // in the workspace, attached to the turn by id.
  const [filePickerOpen, setFilePickerOpen] = useState(false);
  const {
    addReferences, addWorkspaceFiles, attachMenuOpen, attachmentError, commandMenuIndex, commandMenuOpen,
    commandSuggestions, composerPlaceholder, contextKinds, contextUsage,
    currentConv, currentConnectorBinding, fileInputRef, handleKeyDown, hasTarget, input, loading,
    onPickFiles, pendingAttachments, pendingReferences, pickerKind, removeAttachment,
    removeReference, resizeTextarea, selectCommand, selectedProject, selectedWorkspace,
    sendAsBot, sendMessage, setAttachMenuOpen, setCommandMenuIndex, setCommandMenuOpen,
    setInput, setPickerKind, t, telegramError, connectorReplyAllowed,
    telegramSending, textareaRef, toggleAttachmentStore,
  } = page;

  // The box follows the text however it got there: typed, a slash command's
  // template, or Discuss, Edit and a run report from the Code panel.
  useEffect(() => { resizeTextarea(); }, [input, resizeTextarea]);
  // Kept by the page (useChatSteering), so what waits for a turn outlives a
  // switch to a conversation this composer is not shown for.
  const { steering } = page;
  // The composer is laid over the foot of the conversation rather than under
  // it, so the messages scroll behind the box, whole down to its upper edge
  // and fading out from there down, behind it (`chat-composer-fade`,
  // index.css). The frame around both (the
  // column in Chat.jsx) learns the composer's height and the message list
  // keeps that much room under its last message. On the landing (an empty
  // conversation on a wide screen, `page.landing`) it is in the page's flow
  // instead, between the heading and the examples, and what opens over the
  // box (the command and mention lists) hangs above it without moving it.
  //
  // With the assistant over a conversation already begun
  // (`page.assistantDock`) nothing moves as it comes: its mark lies over the
  // foot of the transcript, the end of the last message under it if it
  // must be. But the transcript gets more room to scroll into, on top of
  // what it keeps for the box (`--chat-mark-room`, which the scroller adds
  // to its room and does not follow, useChatScroll): scrolled to its end,
  // the last message stops over the mark, and a new answer is followed
  // that far. That room is measured: the mark is over the box, or down in
  // the line of the assistant's buttons where there is no text field. On a
  // phone the messages fade out across the stretch between the mark's top
  // and the frame (`--chat-fade-height`, `chat-composer-fade-high` in
  // index.css) as they scroll behind it.
  const frameRef = useRef(null);
  const dockRef = useRef(null);
  const asstThereRef = useRef(false);
  const chatFrameRef = useRef(0);
  const measureFrame = useCallback(() => {
    const el = frameRef.current;
    const frame = el?.parentElement;
    if (!el || !frame) return;
    const dock = dockRef.current;
    // The assistant was called and its mark is not drawn yet (its code is
    // still arriving, or this is the frame before it): nothing to measure
    // from, and a room taken a moment too small would let the transcript
    // slip down. It is measured once the mark is there.
    if (dock && dock.offsetHeight === 0) return;
    // Where the mark's top is, above the frame's (offsets, which the mark's
    // own coming and going, a scaling, does not change).
    let top = 0;
    for (let node = dock; node && node !== el; node = node.offsetParent) top += node.offsetTop;
    const over = dock ? -top : 0;
    // The frame without what only passes: the line that says the microphone
    // is listening (VoiceStatus) comes and goes with a dictation, and lies
    // over the foot of the transcript for that long instead of pushing it up.
    const passing = el.querySelector('[data-testid="composer-voice-status"]')?.offsetHeight || 0;
    const height = el.getBoundingClientRect().height - passing;
    // What the transcript keeps under its last message: the chat's own box
    // as it stood before the assistant was called into the conversation
    // (the assistant's lines and buttons make this frame taller, and that
    // must move nothing), or this frame; a little more over the assistant's
    // own conversation, whose buttons have no box round them.
    if (!dock) chatFrameRef.current = height;
    const kept = dock ? (chatFrameRef.current || height) : height + (asstThereRef.current ? 24 : 0);
    // What clears the mark, 8 px over its top: the fade's stretch over the
    // frame, and with the frame the room to scroll into.
    const fade = dock ? Math.max(0, over) + 8 : asstThereRef.current ? 24 : 0;
    const markRoom = dock ? Math.max(0, height + fade - kept) : 0;
    frame.style.setProperty('--chat-fade-height', `${Math.round(fade)}px`);
    frame.style.setProperty('--chat-mark-room', `${Math.round(markRoom)}px`);
    frame.style.setProperty('--chat-composer-height', `${Math.round(kept)}px`);
  }, []);
  useLayoutEffect(() => {
    const el = frameRef.current;
    const frame = el?.parentElement;
    if (!el || !frame || typeof window === 'undefined') return undefined;
    measureFrame();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measureFrame);
    observer?.observe(el);
    return () => {
      observer?.disconnect();
      frame.style.removeProperty('--chat-composer-height');
      frame.style.removeProperty('--chat-fade-height');
      frame.style.removeProperty('--chat-mark-room');
    };
  }, [measureFrame]);
  // Enter while a turn runs goes to the turn (in the chosen mode) instead of
  // starting a new one, which the page's own handler would refuse. That is
  // also a turn this tab is not sending (`steering.busy`, see useChatSteering).
  // Two things a voice does here. Dictation: the microphone beside Send (and
  // Space held in the empty box, or anywhere outside a text field) turns
  // what is said into the message's text, added after what is already
  // written, to be read over and sent like anything typed. The voice
  // assistant: the button in Send's place while the box is empty opens it
  // (in this page; on a phone, over an empty conversation, its own page: see
  // `openAssistant` in Chat.jsx). In this page the box then belongs to the
  // assistant (`asst`, what it says of itself over assistantBridge.js): a
  // message written here is its turn, with what the plus button put with
  // it; the microphone is a switch for its listening (on as it opens: a
  // spoken conversation), Stop stops it, and a cross in the button's place
  // goes back to the chat. The chat's own commands, mentions and switches
  // are left out meanwhile. Over a conversation already begun the assistant
  // itself stands over the box (`page.assistantDock`): its mark alone, laid
  // over the foot of the transcript, which scrolls behind it and keeps no
  // room for it (it hangs above this frame and adds nothing to its height);
  // the mark brings a plate of its own to be read against. There a
  // message is a turn of the open conversation with the Assistant as its
  // agent (send/assistantInChat.js): the page sends it with what the plus
  // button put in the box, and the conversation's own auto mode applies. So
  // the box keeps its footer as it is (`asstInChat`): the auto mode switch
  // and the context meter are still the conversation's, and nothing moves
  // when the assistant is called or sent away. A phone's box has no
  // footer: there the switch and the meter stay in the plus button's menu.
  // What goes wrong (a blocked microphone, nothing heard) is not said here:
  // the assistant says it itself, under its mark.
  // The assistant's own buttons (sound, its settings) are in a line over
  // the box, one at each end (`asstLine`): it draws them itself, into an element of this
  // box's (`page.setAssistantSlot`). With Push to talk on there the microphone
  // is not a switch but a larger button to press and speak
  // (AssistantTalkButton), unless the assistant has that button where its
  // mark was (over a begun conversation, or before anything was said). While the
  // assistant is there the messages fade out higher up
  // (`chat-composer-fade-high`, index.css), see the frame's measuring above. With the text field switched off in those
  // settings (Voice only, `asstVoiceOnly`) there is no box at all: that
  // line on its own, where it was, nothing to write in and nothing to attach.
  const { language } = useI18n();
  const [voiceNote, setVoiceNote] = useState('');
  const insertSpoken = useCallback((text) => {
    setVoiceNote('');
    const written = input.replace(/\s+$/, '');
    setInput(written ? `${written} ${text}` : text);
    // Once the text is in the box: its height, and the caret at the end.
    requestAnimationFrame(() => {
      resizeTextarea();
      const box = textareaRef.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange?.(box.value.length, box.value.length);
    });
  }, [input, resizeTextarea, setInput, textareaRef]);
  const onVoiceError = useCallback((code) => {
    setVoiceNote(t(`chat.voice.errors.${code}`, { defaultValue: code }));
  }, [t]);
  const dictation = useChatVoice({
    workspace: currentConv?.workspace || selectedWorkspace || undefined,
    mode: currentConv?.assistant_thread?.mode,
    language, onText: insertSpoken, onError: onVoiceError,
  });
  const asst = useAssistantBridge(page.assistantBridge);
  const withAssistant = Boolean(page.assistantOpen);
  // Called into a conversation already begun, as opposed to standing in an
  // empty one's place with a box of its own.
  const asstInChat = withAssistant && Boolean(page.assistantDock);
  const asstOwnBox = withAssistant && !asstInChat;
  const voice = dictation;
  const asstWorking = withAssistant && Boolean(asst?.busy || asst?.speaking);
  const sendToAssistant = () => {
    const text = input.trim();
    if (!text || !asst?.ready || asst.busy) return;
    asst.send(text, {
      attachments: attachmentPayload(pendingAttachments, selectedWorkspace),
      references: referencePayload(pendingReferences),
      attached: attachedNames(pendingAttachments, pendingReferences),
    });
    setInput('');
    page.clearPending?.();
  };
  const boxEmpty = !input.trim() && pendingAttachments.length === 0 && pendingReferences.length === 0;
  const voiceBusy = voice.talking || voice.transcribing;
  // A mirrored conversation (docs/hub-link.md) is written on another hub; nothing is sent from here.
  const mirrored = currentConv?.origin === 'mirror';
  const micUsable = voice.available && hasTarget && !loading && !mirrored;
  // Space dictates only while it would type nothing worth keeping: the box
  // is empty and no turn is running (then Space belongs to the steering).
  // Not with the assistant open: its microphone is a switch, not a key held.
  const spaceTalks = micUsable && boxEmpty && !steering.busy && !currentConnectorBinding && !withAssistant;
  useEffect(() => {
    if (!spaceTalks) return undefined;
    const down = (e) => {
      if (e.code !== 'Space' || e.altKey || e.ctrlKey || e.metaKey) return;
      const inBox = e.target === textareaRef.current;
      if (!inBox && isTyping(e.target)) return;
      e.preventDefault();
      if (e.repeat) return;
      setVoiceNote('');
      voice.start();
    };
    const up = (e) => {
      if (e.code !== 'Space' || !voice.active()) return;
      e.preventDefault();
      voice.end();
    };
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    return () => {
      window.removeEventListener('keydown', down, true);
      window.removeEventListener('keyup', up, true);
    };
  }, [spaceTalks, textareaRef, voice]);

  // `@agent`: the list of agents the chat can be handed to (agentMention.js);
  // the send hands it over (useChatSend). Not the agent it is with already.
  // With a team as the target, only its members: the request goes to one.
  const { selectableAgents, selectedAgent, selectedTeam, targetMode, teams } = page;
  const teamMode = targetMode === 'team';
  const mentionAgents = useMemo(() => {
    if (currentConnectorBinding || mirrored) return [];
    if (teamMode) return teamMentionMembers((teams || []).find((tm) => tm.team_id === selectedTeam));
    return (selectableAgents || [])
      .filter((a) => !(targetMode === 'agent' && a.id === selectedAgent))
      .map((a) => ({ id: a.id, name: a.name, description: a.description }));
  }, [currentConnectorBinding, mirrored, selectableAgents, selectedAgent, selectedTeam, targetMode, teamMode, teams]);
  const mention = useAgentMention({ text: input, setText: setInput, textareaRef, agents: mentionAgents });

  const { autoMode, landing } = page;
  // The box's switches. On a wide screen they stand under the box, at the
  // left of its footer; a phone has no room there, so they are rows of the
  // plus button's menu (AttachButton `settings`). A switch added here shows
  // in both places. The same goes for how full the model's context is: at
  // the right of the footer on a wide screen, in the plus button's menu on a
  // phone, whose box has no footer at all, with a dot on the plus once the
  // context is tight. On a phone that menu is the chat's settings as a
  // whole: it is as wide as the screen, and it holds what the page's bar
  // has no room for there (composerPickers.js): whether an agent, a flow or
  // a team answers and which one, the view, and the project. The box itself says nothing where it is empty there: a line
  // naming the agent would wrap, so the text area is only labelled.
  const phone = usePhone();
  // Sent away, the assistant leaves in a moment (`page.assistantLeaving`):
  // the box is the chat's again at once, but the assistant's buttons are
  // still drawn, fading out with its mark (`assistant-leave-fade`,
  // index.css), and take no press.
  const leavingNow = Boolean(page.assistantLeaving);
  const asstThere = withAssistant || leavingNow;
  const asstVoiceOnly = asstThere && Boolean(asst?.voiceOnly);
  // Sent away with the box switched off, the assistant leaves first: its
  // buttons stay in the box's place until the mark is gone, and the box
  // then comes in softly (`composer-appear`, index.css). A box that was
  // there all along only changes its buttons.
  const boxWaits = leavingNow && Boolean(asst?.voiceOnly);
  const [boxWaited, setBoxWaited] = useState(false);
  if (boxWaits && !boxWaited) setBoxWaited(true);
  if (withAssistant && boxWaited) setBoxWaited(false);
  // The assistant's mark hangs from the top of what is here, so while it
  // leaves (`page.assistantLeaving`) the box keeps the height it had as the
  // assistant's, the chat's own box at the foot of it: a box that turned
  // shorter under the mark would let it drop as it fades.
  // Voice only, also while the assistant leaves: where its mark stands.
  const dockLow = asstVoiceOnly;
  useLayoutEffect(() => {
    asstThereRef.current = withAssistant;
    measureFrame();
  });
  const boxWrapRef = useRef(null);
  const asstBoxHeightRef = useRef(0);
  useLayoutEffect(() => {
    const el = boxWrapRef.current;
    if (!el) return;
    if (leavingNow) { el.style.minHeight = asstBoxHeightRef.current ? `${asstBoxHeightRef.current}px` : ''; return; }
    el.style.minHeight = '';
    if (withAssistant) asstBoxHeightRef.current = el.offsetHeight;
  });
  const { setAssistantSlot } = page;
  const asstSlotRef = useCallback((el) => { setAssistantSlot?.(el); }, [setAssistantSlot]);
  // Where the assistant's own buttons stand. `apart`: one at each end of
  // the line over the box, the mark between them (a phone). `box`: in the
  // box's line, before the microphone, as large as the box's buttons (a
  // wide screen); they go out with the assistant as it leaves.
  const asstControls = (where) => (asstThere ? (
    <div ref={asstSlotRef} data-testid="composer-assistant-controls"
      className={`flex items-center ${where === 'apart' ? 'w-full justify-between gap-1.5' : ''} ${where === 'line' ? 'gap-1.5' : ''} ${where === 'box'
        ? `flex-shrink-0 gap-2 sm:gap-3 [&>button]:!h-8 [&>button]:!w-8 [&>div>button]:!h-8 [&>div>button]:!w-8 [&>button>svg]:!h-4 [&>button>svg]:!w-4 [&>div>button>svg]:!h-4 [&>div>button>svg]:!w-4${
          leavingNow ? ' assistant-leave-fade' : ''}` : ''}`} />
  ) : null);
  // With the text field the assistant's buttons are in a line over the box
  // on a phone, and in the box's own line, before the microphone, on a
  // wide screen.
  const asstInBox = asstThere && !asstVoiceOnly && !phone;
  const boxLabel = withAssistant ? t('chat.voice.assistantPlaceholder')
    : steering.busy ? t('steering.placeholderBusy') : composerPlaceholder;
  const settings = autoMode && !currentConnectorBinding && !mirrored ? [{
    id: 'auto-mode',
    icon: Zap,
    label: autoMode.on ? t('chat.autoMode.on') : t('chat.autoMode.off'),
    on: autoMode.on,
    disabled: !autoMode.allowed,
    hint: autoMode.allowed ? null : t('chat.autoMode.disabledByAdmin'),
    onToggle: autoMode.toggle,
  }] : [];
  // The assistant's microphone when it is pressed to speak (Push to talk in
  // its settings), in the shape the microphone button takes (ComposerMic).
  const asstTalk = useMemo(() => (asst?.pushToTalk ? {
    talking: Boolean(asst.talking), transcribing: Boolean(asst.transcribing),
    active: asst.talkActive, start: asst.startTalk, end: asst.endTalk,
  } : null), [asst]);
  // The microphone (a switch, or a button to press) and Stop.
  const asstListen = asstThere ? (
    <>
      {/* Not where the assistant has it in its mark's place (`talkInMark`). */}
      {asst?.canListen && asstTalk && !asst.talkInMark && <AssistantTalkButton voice={asstTalk} disabled={!asst.ready} t={t} />}
      {asst?.canListen && !asstTalk && (
        <AssistantMicSwitch
          on={Boolean(asst.listening)} opening={Boolean(asst.opening)}
          disabled={!asst.ready} onClick={() => asst.toggleListening()} t={t}
        />
      )}
      {asstWorking && (
        <button
          type="button"
          onClick={() => asst.stop()}
          disabled={asst.stopping}
          title={t('chat.voice.assistantStop')}
          aria-label={t('chat.voice.assistantStop')}
          data-testid="composer-assistant-stop"
          className={COMPOSER_STOP_CLS}
        >
          <StopCircle className="w-4 h-4" />
        </button>
      )}
    </>
  ) : null;
  // With no box: those, and the cross.
  const asstActions = asstThere ? (
    <>
      {asstListen}
      <AssistantCloseButton t={t} onClick={() => page.closeAssistant?.()} />
    </>
  ) : null;
  // The assistant's line. With the text field, on a phone, it is over the
  // box and holds the assistant's own buttons alone (the element it draws
  // them into), one at each end, and the microphone, Stop and the cross
  // (or Send) are in the box's line after the text; on a wide screen there
  // is no such line, the assistant's buttons being in the box's own line,
  // before the microphone (`asstInBox`). With the field switched off (`alone`)
  // there is no box, and it holds them all: the assistant's at the left,
  // the microphone, Stop and the cross at the right, a tenth larger. Over
  // a conversation already begun the assistant's mark stands in the middle
  // of it either way (the dock, below). It is as tall either way, and not
  // positioned: the settings the assistant opens from it are measured from
  // the box's wrap, and come up from its foot over all of this.
  const asstLine = (alone) => (
    <div className={`border border-transparent${leavingNow ? ' assistant-leave-fade' : ''}`}>
      {/* As tall as its buttons make it from the first frame, before the
          assistant has drawn its own into it: a line that grew a moment
          later would have the room under the transcript measured too small. */}
      <div className="flex min-h-[calc(2.2rem+1.25rem+1px)] items-center gap-2 border-t border-transparent px-2 py-2.5 sm:min-h-[calc(2.2rem+1.5rem+1px)] sm:gap-3 sm:px-4 sm:py-3"
        data-testid="composer-assistant-line">
        {asstControls(alone ? 'line' : 'apart')}
        {alone && <div className="flex-1" />}
        {alone && (
          <div className="flex items-center gap-2 sm:gap-3 [&>button]:w-[2.2rem] [&>button]:h-[2.2rem] [&>button>svg]:w-[1.1rem] [&>button>svg]:h-[1.1rem]">
            {asstActions}
          </div>
        )}
      </div>
    </div>
  );
  // The box's own line while it is the assistant's: the microphone and Stop,
  // then the cross, which gives way to Send once something is written (and
  // is back while the assistant works, when nothing can be sent).
  const asstBoxActions = withAssistant ? (
    <>
      {asstInBox && asstControls('box')}
      {asstListen}
      {boxEmpty || asstWorking ? (
        <AssistantCloseButton t={t} onClick={() => page.closeAssistant?.()} />
      ) : (
        <button
          type="button"
          onClick={sendToAssistant}
          disabled={!asst?.ready || !input.trim()}
          title={t('chat.voice.assistantSend')}
          aria-label={t('chat.voice.assistantSend')}
          data-testid="composer-assistant-send"
          className={COMPOSER_SEND_CLS}
        >
          <Send className="w-3.5 h-3.5" />
        </button>
      )}
    </>
  ) : null;
  const onKeyDown = (e) => {
    if (withAssistant) {
      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing) {
        e.preventDefault();
        sendToAssistant();
      }
      return;
    }
    if (mention.onKeyDown(e)) return;
    // Shift+Tab switches auto mode, as in Claude Code.
    if (e.key === 'Tab' && e.shiftKey && autoMode?.allowed && !currentConnectorBinding) {
      e.preventDefault();
      autoMode.toggle();
      return;
    }
    if (steering.busy && e.key === 'Enter' && !e.shiftKey && !(commandMenuOpen && commandSuggestions.length > 0)) {
      e.preventDefault();
      steering.steer();
      return;
    }
    handleKeyDown(e);
  };
  return (
    <>
        {/* Input area: over the foot of the conversation, no rule above it */}
        <div ref={frameRef} data-testid="chat-composer-frame"
          className={landing ? 'relative z-10 shrink-0 px-3 sm:px-4'
            // The fade that starts higher, across the whole width, is a
            // phone's: on a wide screen the mark's own shadow sets it off
            // from the text behind it, and a band of shade from edge to
            // edge of a wide conversation would be too much.
            : `chat-composer-fade ${(withAssistant || page.assistantDock) && phone ? 'chat-composer-fade-high ' : ''}absolute inset-x-0 bottom-0 z-10 px-3 sm:px-4 pb-3 sm:pb-4 pt-2 pointer-events-none`}>
          <div className={`relative max-w-3xl mx-auto ${landing ? 'w-full' : 'pointer-events-auto'}`}>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={onPickFiles}
            />
            <PendingReferences references={pendingReferences} onRemove={removeReference} disabled={loading} />
            {/* Passages quoted with Discuss (SelectionDiscuss), then the files. */}
            <PendingQuotes quotes={pendingAttachments.filter(isQuote)} onRemove={removeAttachment} disabled={loading} />
            <PendingAttachments
              attachments={pendingAttachments.filter((a) => !isQuote(a))}
              workspace={selectedWorkspace}
              onToggleStore={toggleAttachmentStore}
              onRemove={removeAttachment}
              disabled={loading}
            />

            <div ref={boxWrapRef} data-testid="composer-box-wrap"
              className={`relative${leavingNow ? ' flex flex-col justify-end' : ''}${boxWaited && !boxWaits ? ' composer-appear' : ''}`}>
            {page.assistantDock && (
              // The assistant's mark, in the middle of the line of its
              // buttons, between them: its foot level with theirs, the rest
              // of it over the line. That line is over the box, or, with no
              // text field, at the foot (`dockLow`). Only the mark takes the
              // pointer: the messages beside it stay within reach.
              <div ref={dockRef} data-testid="chat-assistant-dock"
                className={`absolute inset-x-0 z-10 flex justify-center pointer-events-none [&>*]:pointer-events-auto ${
                  dockLow ? 'bottom-1.5' : phone ? 'bottom-full -mb-[47px] sm:-mb-[49px]' : 'bottom-full pb-3'}`}>
                {page.assistantDock}
              </div>
            )}
            {asstThere && !asstVoiceOnly && phone && asstLine(false)}
            <div className={landing ? 'absolute inset-x-0 bottom-full z-20' : undefined}>
            {/* Slash command picker */}
            {!withAssistant && commandMenuOpen && commandSuggestions.length > 0 && (
              <div className="mb-2 bg-white border border-gray-200 rounded-xl shadow-lg overflow-hidden">
                <div className="px-3 py-1.5 bg-gray-50 border-b border-gray-100 flex items-center gap-1.5">
                  <Terminal className="w-3 h-3 text-indigo-500" />
                  <span className="text-[11px] font-semibold text-gray-500 uppercase tracking-wide">{t('chat.commandsLabel')}</span>
                </div>
                {commandSuggestions.map((cmd, idx) => (
                  <button
                    key={cmd.name}
                    type="button"
                    onMouseDown={(e) => { e.preventDefault(); selectCommand(cmd); }}
                    className={`w-full flex items-start gap-3 px-3 py-2 text-left transition-colors ${
                      idx === commandMenuIndex ? 'bg-indigo-50' : 'hover:bg-gray-50'
                    }`}
                  >
                    <span className=" text-sm font-semibold text-indigo-600 shrink-0">{cmd.name}</span>
                    <span className="text-xs text-gray-500 mt-0.5">{cmd.descriptionKey ? t(cmd.descriptionKey) : cmd.description}</span>
                  </button>
                ))}
              </div>
            )}

            {!withAssistant && (
              <MentionMenu
                mention={mention}
                label={t(teamMode ? 'chat.mention.memberLabel' : 'chat.mention.label')}
                hint={t(teamMode ? 'chat.mention.memberHint' : 'chat.mention.hint')}
              />
            )}
            </div>
            {!withAssistant && !steering.busy && !mention.open && (
              <MentionChip
                agent={mention.named}
                label={mention.named
                  ? t(teamMode ? 'chat.mention.toMember' : 'chat.mention.handTo', { agent: mention.named.name || mention.named.id })
                  : ''}
              />
            )}

            {!withAssistant && <SteerBar steering={steering} t={t} />}

            {/* Under the line, past a rule: auto mode (on a phone it is in
                the plus button's menu), how to type, and what is left of the
                model's window. Clearing is offered once the
                context is tight; /clear is the same action from the keyboard. */}
            {asstVoiceOnly ? (
              // No text field, so no box either: the assistant's line stands
              // on its own over the foot of the page.
              <div data-testid="composer-assistant-bar">{asstLine(true)}</div>
            ) : (
            <ComposerBox
              highlight={asstOwnBox ? Boolean(asst?.autoOn)
                : Boolean(autoMode?.on) && !currentConnectorBinding && !mirrored}
              status={withAssistant ? null : <VoiceStatus voice={voice} t={t} />}
              // Attach: a file from the computer, or a record the hub already
              // holds (task / view / project / loop / …). An entity picked
              // here is folded into the prompt whether or not the agent owns
              // a tool that could have fetched it.
              // With the assistant open the same button puts files and hub
              // records with the message to it.
              leading={(
                <AttachButton
                  open={attachMenuOpen}
                  onOpenChange={setAttachMenuOpen}
                  disabled={withAssistant ? !asst?.ready || asst.busy : loading || !hasTarget}
                  contextKinds={contextKinds}
                  onFiles={() => fileInputRef.current?.click()}
                  onWorkspaceFiles={() => setFilePickerOpen(true)}
                  onKind={setPickerKind}
                  settings={phone && !asstOwnBox ? settings : []}
                  info={phone && !asstOwnBox && hasContextReading(contextUsage) ? (
                    <ContextMeter
                      usage={contextUsage}
                      onClear={loading ? null : () => { setAttachMenuOpen(false); selectCommand({ name: '/clear' }); }}
                    />
                  ) : null}
                  mark={phone && !asstOwnBox ? contextMark(contextUsage) : null}
                  pickers={phone && !withAssistant ? composerPickers(page, t) : []}
                  choices={phone && !withAssistant ? composerChoices(page, t) : []}
                  disabledNote={phone && !withAssistant && !hasTarget ? targetGap(page, t) : ''}
                  spanBox={phone}
                />
              )}
              // The assistant's own buttons stay before the chat's while it
              // leaves (a wide screen), fading out.
              actions={(
                <>
                {!withAssistant && asstInBox && asstControls('box')}
                {withAssistant ? asstBoxActions : steering.busy ? (
                  <>
                    {input.trim() && (
                      <button
                        type="button"
                        onClick={() => steering.steer()}
                        title={steering.activeMode ? t(`steering.modeHints.${steering.activeMode}`) : t('steering.send')}
                        data-testid="steer-send"
                        className="flex-shrink-0 h-8 px-3 flex items-center gap-1.5 rounded-full
                          bg-indigo-600 text-white hover:bg-indigo-700 text-xs font-semibold transition-colors"
                      >
                        <Send className="w-3.5 h-3.5" />
                        {steering.activeMode ? t(`steering.modes.${steering.activeMode}`) : t('steering.send')}
                      </button>
                    )}
                    <button
                      onClick={steering.stop}
                      title={t('chat.stop')}
                      className={COMPOSER_STOP_CLS}
                    >
                      <StopCircle className="w-4 h-4" />
                    </button>
                  </>
                ) : currentConnectorBinding ? (
                  <button
                    onClick={sendAsBot}
                    disabled={!input.trim() || telegramSending || !connectorReplyAllowed}
                    title={!connectorReplyAllowed
                      ? t('chat.telegramBoundElsewhere', { workspace: currentConnectorBinding.workspace || 'default' })
                      : t('chat.sendAsBotToChat')}
                    className="flex-shrink-0 h-8 px-3 flex items-center gap-1.5 rounded-full
                      bg-sky-600 text-white hover:bg-sky-700 text-xs font-semibold
                      disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  >
                    <SendIcon className="w-3.5 h-3.5" />
                    {telegramSending ? t('chat.sending') : t('chat.sendAsBot')}
                  </button>
                ) : (
                  <>
                    {voice.available && <ComposerMic voice={voice} disabled={!micUsable} t={t} />}
                    {/* In Send's place while there is nothing to send: the
                        voice assistant. Neither while the microphone works. */}
                    {voiceBusy ? null : boxEmpty ? (
                      <AssistantButton t={t} onClick={() => page.openAssistant?.()} />
                    ) : (
                      <button
                        onClick={sendMessage}
                        disabled={!hasTarget || mirrored}
                        title={t('chat.sendEnter')}
                        className={COMPOSER_SEND_CLS}
                      >
                        <Send className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </>
                )}
                </>
              )}
              footerLeft={!asstOwnBox && !phone && settings.length > 0 ? settings.map(({ id, icon: Icon, label, on, disabled, hint, onToggle }) => (
                    <button
                      key={id}
                      type="button"
                      role="switch"
                      aria-checked={on}
                      onClick={onToggle}
                      disabled={disabled}
                      data-testid={`${id}-toggle`}
                      title={hint || undefined}
                      className={`inline-flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 font-medium transition-colors
                        disabled:opacity-40 disabled:cursor-not-allowed ${on
                          ? 'bg-amber-100 text-amber-800 hover:bg-amber-200'
                          : 'text-gray-500 hover:bg-gray-100'}`}
                    >
                      <Icon className="w-3.5 h-3.5" />
                      {label}
                    </button>
              )) : null}
              // The footer's middle: how to type (a wide screen; a phone's box
              // has no footer), or what the agent set going in the
              // background, while it runs (BackgroundRuns.jsx). Not how to
              // type while the box is the assistant's: commands and
              // mentions are the chat's.
              hint={asstOwnBox || phone ? null
                : page.backgroundRuns?.some((r) => !r.finished)
                ? <BackgroundRunsButton runs={page.backgroundRuns} />
                : withAssistant ? null
                : <>{t('chat.composerHint')} / {t('chat.forCommands')} · {t(teamMode ? 'chat.mention.memberComposerHint' : 'chat.mention.composerHint')}</>}
              // On a phone the meter is in the plus button's menu (above).
              footerRight={asstOwnBox || phone ? null : (
                  <ContextMeter
                    usage={contextUsage}
                    onClear={loading ? null : () => selectCommand({ name: '/clear' })}
                    compact
                  />
              )}
            >
                <textarea
                  ref={textareaRef}
                  // The assistant's own buttons narrow the field; its
                  // placeholder stays on one line, cut if it must be, so
                  // the empty box is not a line taller for it (an empty box
                  // is as tall as its placeholder, lib/autoGrow.js) and the
                  // conversation does not jump as the assistant is called.
                  // Also while the assistant leaves: its buttons are still in
                  // the line then, and the chat's own, longer placeholder is back.
                  className={`${COMPOSER_TEXTAREA_CLS}${asstThere ? ' placeholder:overflow-hidden placeholder:text-ellipsis placeholder:whitespace-nowrap' : ''}`}
                  placeholder={phone ? '' : boxLabel}
                  aria-label={boxLabel}
                  rows={1}
                  value={input}
                  disabled={!withAssistant && !hasTarget}
                  onChange={(e) => {
                    const val = e.target.value;
                    setInput(val);
                    resizeTextarea();
                    // A message to the assistant is only its text.
                    if (withAssistant) return;
                    setCommandMenuOpen(val.startsWith('/'));
                    setCommandMenuIndex(0);
                    mention.onChange(e);
                  }}
                  onBlur={mention.close}
                  onKeyDown={onKeyDown}
                />
            </ComposerBox>
            )}
            </div>
            {telegramError && (
              <p className="text-xs text-red-600 mt-2">{telegramError}</p>
            )}
            {attachmentError && (
              <p className="text-xs text-red-600 mt-2">{attachmentError}</p>
            )}
            {/* What went wrong with the microphone; while it works the box
                itself says so (VoiceStatus). */}
            {voiceNote && !voiceBusy && (
              <p className="text-xs mt-2 text-red-600" data-testid="composer-voice-note">{voiceNote}</p>
            )}

            <AttachPickers
              workspace={selectedWorkspace}
              projectId={selectedProject}
              filePickerOpen={filePickerOpen}
              onCloseFilePicker={() => setFilePickerOpen(false)}
              attachments={pendingAttachments}
              onAddWorkspaceFiles={addWorkspaceFiles}
              pickerKind={pickerKind}
              onClosePicker={() => setPickerKind(null)}
              references={pendingReferences}
              onAddReferences={addReferences}
              // On a phone a picker left with nothing picked is a step back to the menu.
              onBack={phone ? () => setAttachMenuOpen(true) : null}
            />
          </div>
        </div>
    </>
  );
}
