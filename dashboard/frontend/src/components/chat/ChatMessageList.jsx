import { EmptyExamples, EmptyHeading } from './ChatEmptyState';
import { BuildMessage } from './BuildMessage';
import { MessageBubble, TypingIndicator } from './MessageBubble';
import HandoffDivider from './HandoffDivider';
import { AudioLines, Copy, Radio } from 'lucide-react';
import { connectorMeta } from './connectorChats';
import React from 'react';
import { Link } from 'react-router-dom';
import { useChatPage } from './context';
import PageLoader from '../PageLoader';
import { useChatScroll } from './useChatScroll';
import { withHandoffLine } from './handoff';
import { BackgroundRunCard, BackgroundRunsLive, StoredBackgroundRun } from './BackgroundRuns';

// A prompt that can stay on screen for its reply: the user's own message, not
// one sent while the turn worked (that one steers the reply, it does not start it).
const isTurnPrompt = (msg) => msg.role === 'user' && !msg.steer;

// The transcript as turns: each prompt with the replies that follow it, so
// the prompt can stay on screen for them (useChatScroll). Whatever comes
// before the first prompt is a turn of its own, with nothing held.
function groupTurns(messages) {
  const turns = [];
  messages.forEach((msg, idx) => {
    if (isTurnPrompt(msg) || !turns.length) {
      turns.push({
        key: isTurnPrompt(msg) ? `turn-${msg.id}` : 'lead',
        promptId: isTurnPrompt(msg) ? msg.id : null,
        items: [],
      });
    }
    turns[turns.length - 1].items.push({ msg, idx });
  });
  return turns;
}

/**
 * The transcript itself, in whichever of the two views is selected, plus the
 * banner that appears when the open conversation is a Telegram thread.
 */
export default function ChatMessageList() {
  const {
    agentName, agents, assistantStage, backgroundRuns, convReading, currentConv, currentConvId, currentConnectorBinding, jumpToArtifact,
    landing, targetPending, liveMessages, liveTurn, loading, messages, onTranscriptScroll, openAssistant, renderedMessages,
    runTimelineByRunId, sendMessage, t, connectorReplyAllowed, viewMode,
  } = useChatPage();
  const lastUserId = [...renderedMessages].reverse().find((m) => m.role === 'user')?.id ?? null;
  const { scrollerRef, contentRef, onScroll, onPromptClick } = useChatScroll({
    convId: currentConvId, lastUserId, messages: renderedMessages, stuckHint: t('chat.pinnedPromptHint'),
  });
  // The work of what the agent started in the background is shown in the
  // Build view only; the chat view keeps to the agent's replies (the
  // composer's footer says what runs). A run whose agent was woken has the
  // notice of that turn in the transcript: its card stands right above it,
  // live while this page watched it, else from the run's stored record; the
  // runs still going are at the end.
  const isBuild = viewMode === 'build';
  const bgById = Object.fromEntries((backgroundRuns || []).map((r) => [r.run_id, r]));
  const noticed = new Set(renderedMessages.map((m) => m.notice?.run_id).filter((id) => id && bgById[id]));
  const trailingRuns = isBuild ? (backgroundRuns || []).filter((r) => !noticed.has(r.run_id) && !r.woken) : [];
  const renderMessage = (rawMsg, idx) => {
    // The line that a background run ended stands centred in the Build view
    // only; the chat view keeps to the replies (the reply after it says so).
    if (!isBuild && rawMsg.role === 'system' && rawMsg.notice?.type === 'background_run_finished') return null;
    // The person handed the chat over without a message (@agent): only the line.
    if (rawMsg.role === 'system' && rawMsg.handoff) {
      return (
        <HandoffDivider
          key={rawMsg.id}
          handoff={rawMsg.handoff}
          // A team member goes by its seat's name, not its agent's.
          agentName={rawMsg.handoff.member ? rawMsg.handoff.to_agent_name
            : agents.find((a) => a.id === rawMsg.handoff.to_agent_id)?.name}
        />
      );
    }
    // A bubble that handed the chat over says to whom (chat/handoff.js).
    const nextMsg = renderedMessages[idx + 1];
    const msg = withHandoffLine(rawMsg, nextMsg, t('handoffs.passing', {
      agent: (nextMsg?.handoff && (agents.find((a) => a.id === nextMsg.handoff.to_agent_id)?.name
        || nextMsg.handoff.to_agent_name || nextMsg.handoff.to_agent_id)) || '',
    }));
    // A refused turn is retried with the message that started it.
    const retryText = msg.refusal
      ? [...renderedMessages.slice(0, idx)].reverse().find((m) => m.role === 'user')?.content
      : null;
    const msgAgentName = msg.role !== 'user'
      ? (currentConv?.origin === 'assistant' ? t('chat.assistantThread.badge')
        : msg.agent_label || agents.find((a) => a.id === msg.agent_id)?.name || msg.agent_id || agentName)
      : undefined;
    // A reply that took the conversation over by handoff opens with
    // the line saying who took over and why (chat/handoff.py).
    const handoffDivider = msg.role === 'agent' && msg.handoff ? (
      <HandoffDivider
        key="handoff"
        handoff={msg.handoff}
        agentName={agents.find((a) => a.id === msg.handoff.to_agent_id)?.name}
      />
    ) : null;
    // The mirrored turn is labelled: it is being written somewhere
    // else, so an answer appearing on its own is explained rather
    // than surprising.
    // A turn the hub began (a background run ended) says so in its notice.
    const runNotice = isBuild && msg.role === 'system' && msg.notice?.type === 'background_run_finished'
      ? msg.notice : null;
    const runCard = runNotice?.run_id ? (noticed.has(runNotice.run_id)
      ? <BackgroundRunCard key={`bg-${runNotice.run_id}`} run={bgById[runNotice.run_id]} />
      : <StoredBackgroundRun key={`bg-${runNotice.run_id}`} notice={runNotice} />
    ) : null;
    const liveLabel = msg.id === liveMessages[0]?.id && !liveTurn?.notice ? (
      <div key="live-label" className="flex items-center gap-1.5 mb-2 text-[11px] font-medium text-indigo-500">
        <Radio className="w-3 h-3 animate-pulse" />
        {liveTurn?.source && liveTurn.source !== 'chat'
          ? t('chat.liveFromSource', { source: liveTurn.source })
          : t('chat.liveElsewhere')}
      </div>
    ) : null;
    if (viewMode === 'build') {
      // Reloaded messages lost their live timeline; fall back to the
      // server-reconstructed one (tools + thoughts) keyed by run_id.
      const reconstructed = (!msg.timeline || !msg.timeline.length) && msg.run_id
        ? runTimelineByRunId[String(msg.run_id)]
        : null;
      const buildMsg = reconstructed && reconstructed.length
        ? { ...msg, timeline: reconstructed }
        : msg;
      return (
        <React.Fragment key={msg.id}>
          {runCard}
          {liveLabel}
          {handoffDivider}
          <BuildMessage
            msg={buildMsg}
            isStreaming={loading && idx === renderedMessages.length - 1 && msg.role === 'agent'}
            agentName={msgAgentName}
            onJumpArtifact={jumpToArtifact}
          />
        </React.Fragment>
      );
    }
    return (
      <React.Fragment key={msg.id}>
        {runCard}
        {liveLabel}
        {handoffDivider}
        <MessageBubble
          msg={msg}
          isStreaming={
            (loading && idx === renderedMessages.length - 1 && msg.role === 'agent')
            || (msg.id === 'live-agent' && liveTurn?.status === 'running')
          }
          agentName={msgAgentName}
          onAction={sendMessage}
          onRetry={retryText ? () => sendMessage(retryText) : undefined}
        />
      </React.Fragment>
    );
  };
  const turns = groupTurns(renderedMessages);
  const connector = currentConnectorBinding?.connector || 'telegram';
  const ConnectorIcon = connectorMeta(connector).icon;
  return (
    <>
        {/* A connector's chat (Telegram, Slack...): the debug-mirror banner above the scrolling messages */}
        {currentConnectorBinding && (
          <div className="flex-shrink-0 px-4 py-2 border-b border-sky-200 bg-sky-50 text-xs text-sky-800 flex items-center gap-2">
            <ConnectorIcon className="w-3.5 h-3.5 shrink-0" />
            <div className="flex-1 min-w-0 truncate">
              <strong>{t(`connectors.tabs.${connector}`)}</strong> · {currentConnectorBinding.title || t('chat.telegramChat', { id: currentConnectorBinding.chat_key ?? currentConnectorBinding.chat_id })}
              {' '}· {t('chat.boundTo')} <strong>{currentConnectorBinding.agent_name || currentConnectorBinding.agent_id}</strong>
              {currentConnectorBinding.workspace ? <> · {currentConnectorBinding.workspace}</> : null}
            </div>
            {!connectorReplyAllowed && (
              <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 font-medium" title={`Switch to "${currentConnectorBinding.workspace || 'default'}" to reply.`}>
                {t('chat.readOnly')}
              </span>
            )}
            <span className="px-1.5 py-0.5 rounded bg-sky-100 text-sky-700 font-medium">{t('chat.debugMirror')}</span>
          </div>
        )}

        {/* A copy of a conversation held on a linked hub (docs/hub-link.md): read here, written there. */}
        {currentConv?.origin === 'mirror' && (
          <div className="flex-shrink-0 px-4 py-2 border-b border-slate-200 bg-slate-50 text-xs text-slate-700 flex items-center gap-2"
            data-testid="mirror-banner">
            <Copy className="w-3.5 h-3.5 shrink-0" />
            <span>{t('chat.mirror.banner', { node: currentConv.mirror?.node || '?' })}</span>
          </div>
        )}

        {/* A conversation with the Assistant, by voice or text, as its text; continued here too. */}
        {currentConv?.origin === 'assistant' && (
          <div className="flex-shrink-0 px-4 py-2 border-b border-indigo-200 bg-indigo-50 text-xs text-indigo-800 flex items-center gap-2"
            data-testid="assistant-thread-banner">
            <AudioLines className="w-3.5 h-3.5 shrink-0" />
            <div className="flex-1 min-w-0">
              <strong>{t('chat.assistantThread.title')}</strong>
              {currentConv.assistant_thread?.mode === 'service' && <> · {t('chat.assistantThread.service')}</>}
              {' '}· {t('chat.assistantThread.hint')}
            </div>
            {currentConv.assistant_thread?.active && (
              openAssistant ? (
                // Over this conversation, in this page (Chat.jsx).
                <button type="button" onClick={openAssistant} data-testid="assistant-thread-continue"
                  className="px-2 py-0.5 rounded bg-indigo-600 text-white font-medium hover:bg-indigo-700">
                  {t('chat.assistantThread.continue')}
                </button>
              ) : (
                <Link to="/assistant" className="px-2 py-0.5 rounded bg-indigo-600 text-white font-medium hover:bg-indigo-700">
                  {t('chat.assistantThread.continue')}
                </Link>
              )
            )}
          </div>
        )}

        {/* An empty conversation on a wide screen: who it is with, at the
            foot of the upper half of the page, so the message box after it
            (ChatComposer) is in the middle whatever stands under it. With
            the assistant open that place is its mark, and once something
            was said to it, its conversation, as tall as the transcript it
            stands for (one element in both shapes, so the assistant is the
            same one throughout). */}
        {assistantStage ? (
          <div className={landing
            ? 'flex-1 shrink-0 flex flex-col items-center justify-end text-center px-6 pt-8 pb-6'
            : 'flex-1 min-h-0 flex flex-col'}
            data-testid={landing ? 'chat-landing-heading' : 'chat-assistant-conversation'}>
            {assistantStage}
          </div>
        ) : landing ? (
          // Its place is kept and left blank until it is known who the chat
          // is with (pages/Chat.jsx, `targetPending`).
          <div className={`flex-1 shrink-0 flex flex-col items-center justify-end text-center px-6 pt-8 pb-6 ${targetPending ? 'invisible' : ''}`}
            data-testid="chat-landing-heading">
            <EmptyHeading />
          </div>
        ) : null}

        {/* Messages (kept, hidden, while the page is the landing or the
            assistant's: the scroller is what the page's scrolling is tied to) */}
        <div className={`relative flex-1 min-h-0 flex-col ${landing || assistantStage ? 'hidden' : 'flex'}`}>
        {/* The composer is over the foot of this scroller (ChatComposer sets
            the variable to its height), so the last message can still be
            scrolled clear of it. */}
        <div ref={scrollerRef} onScroll={(e) => { onScroll(e); onTranscriptScroll?.(e.currentTarget); }} className="flex-1 overflow-y-auto"
            style={{ paddingBottom: 'calc(var(--chat-composer-height, 0px) + var(--chat-mark-room, 0px))' }}>
          <div ref={contentRef} className="chat-transcript max-w-full mx-auto px-3 pt-4 sm:px-6 sm:pt-8">
            {/* A conversation still being read (pages/Chat.jsx, `convReading`)
                is not an empty one: the loader, which like every loader
                waits a moment before it shows. */}
            {messages.length === 0 && !loading && !landing && convReading && (
              <div className="flex flex-col items-center justify-center h-full min-h-[40vh]" data-testid="chat-reading">
                <PageLoader size="sm" showLabel={false} />
              </div>
            )}
            {/* An empty conversation where the box stays at the foot (a
                phone): who it is with and example requests, in one column. */}
            {messages.length === 0 && !loading && !landing && !convReading && (
              <div className={`flex flex-col items-center justify-center h-full min-h-[40vh] text-center ${targetPending ? 'invisible' : ''}`}>
                <EmptyHeading />
                <EmptyExamples />
              </div>
            )}

            {turns.map((turn) => (
              <div key={turn.key} data-turn={turn.promptId ?? undefined} className="relative">
                {turn.items.map(({ msg, idx }) => {
                  const rendered = renderMessage(msg, idx);
                  if (!isTurnPrompt(msg)) return rendered;
                  return (
                    <React.Fragment key={msg.id}>
                      {/* The prompt, held at the top while its turn scrolls by
                          (useChatScroll), from a tablet up: a phone has no room
                          to spare for it. The spacer takes up what folding a
                          long held prompt frees, so the replies stay put. */}
                      <div
                        data-turn-prompt={msg.id}
                        className="chat-turn-prompt sm:sticky sm:top-0 z-10 pointer-events-none"
                        onClick={onPromptClick}
                      >
                        {rendered}
                      </div>
                      <div data-turn-spacer aria-hidden="true" />
                    </React.Fragment>
                  );
                })}
              </div>
            ))}

            {loading && (messages.length === 0 || messages[messages.length - 1].role !== 'agent') && (
              <TypingIndicator agentName={agentName} />
            )}

            {/* What the agent started in the background, at work (BackgroundRuns.jsx). */}
            <BackgroundRunsLive runs={trailingRuns} />

          </div>
        </div>
        </div>
    </>
  );
}
