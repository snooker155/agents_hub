import { genId } from './turnState';
import { messageQuotes } from './quote';
import { stopMessage, streamChat } from '../../api';
import { targetId } from './targets';
import { takeMention, teamMentionMembers } from './agentMention';
import { applyPersonHandoff, personHandoff } from './handoff';
import { EMPTY_GRAPH_RUN } from '../graphRun';
import { useCallback } from 'react';
import { buildAttachmentLine, buildHistoryPayload, buildStreamRequestBody, resolveConversationTitle } from './send/buildRequest';
import { appendUserMessage, buildAssistantBubble, buildNewConversation } from './send/optimistic';
import { handleAgentEvent } from './send/handleAgentResponse';
import { handleFlowEvent } from './send/handleFlowResponse';
import { handleTeamEvent } from './send/handleTeamResponse';
import { mapSendError, markStopped, noStreamPatch } from './send/errors';
import { DETACHED, streamChatOverChannel } from './send/channelStream';
import { claimTurn, releaseTurn } from '../chatLiveTurn';
import {
  ASSISTANT_AGENT_ID, assistantErrorText, forkMessages, isAssistantThread, markLive,
  sendAssistantTurn, stopAssistantTurn,
} from './send/assistantThread';

// How long a turn followed over its own streaming response stays claimed after
// the response ends: its last events reach the channel after the response
// body, and must still count as this tab's echo.
const ECHO_GRACE_MS = 5000;

// What a stored conversation talks to, for a turn sent to it while another
// one is open (the page's pickers show the open one's).
function targetOf(conv) {
  const targetMode = conv?.target_mode || (conv?.team_id ? 'team' : conv?.flow_id ? 'flow' : 'agent');
  return {
    targetMode,
    selectedAgent: conv?.agent_id || '',
    selectedFlow: conv?.flow_id || '',
    selectedTeam: conv?.team_id || '',
  };
}

/**
 * Sending a turn.
 *
 * The longest single thing this page does, and the reason it used to be one
 * 800-line callback: one send fans out into the optimistic bubble, the three
 * target modes, the token stream and everything that rides on it (tools,
 * thoughts, artifacts, views, the graph mirror), and the transcript that is
 * written when it ends. None of that is of any interest to the panes that
 * render the result, so it now lives in `send/`: buildRequest (the outgoing
 * payload), optimistic (the bubbles shown before any response arrives),
 * handleTeamResponse / handleFlowResponse / handleAgentResponse (the stream,
 * split by which of the three targets it's answering), and errors. This file
 * is just the wiring: it stays a single `sendMessage` that calls those stages
 * in order, so behaviour is unchanged.
 *
 * A turn belongs to its conversation, not to the page (./useChatTurns.js):
 * several conversations can be answering at once. The page-wide panels
 * (Process, the graph mirror, artifacts, the session stream) follow only the
 * conversation that is open, so a turn running behind another chat records
 * its run and session on its own entry and leaves those panels alone.
 *
 * `sendMessage(text, {convId})` sends to a conversation other than the open
 * one (a message that waited for that conversation's turn to end); it talks
 * to whatever that conversation talks to and leaves the composer as it is.
 * `{voice: true}` marks a message that was said, not typed.
 *
 * A conversation with the Assistant (send/assistantThread) is continued
 * through the Assistant's own route while the Assistant is the target; with
 * another agent picked, the message starts an ordinary conversation that
 * carries the Assistant conversation's text.
 *
 * `@agent` in the text (agentMention.js) hands the open conversation to that
 * agent: the turn goes to the agent with the message as it was written, the
 * mention in it (it is how the person addressed the agent, and the line in
 * the transcript reads as they typed it), its bubble carries the handoff
 * (the divider says the person made it), and the conversation talks to it
 * from then on. A mention with nothing else to say hands the chat over
 * without a turn. With a team as the target only its
 * members can be named, and the request goes to that member first
 * (`team_member`); the chat stays with the team.
 *
 * `{agent}` sends the turn to that agent whatever the conversation talks to:
 * the same handoff by the person, without the mention (the assistant called
 * into a conversation, send/assistantInChat.js). `{bare: true}` sends the
 * text alone and leaves the composer as it is (a line that was said while
 * something else is being written). `{onEvent}` is shown every event of the
 * turn's stream as it arrives.
 */
export function useChatSend(deps) {
  const {
    agents, autoMode, beginTurn, clientId, conversations, currentConvId, currentConvIdRef, endTurn, input,
    isTurnRunning, loadProcessData, mergeArtifact, navigate, noteTurn, pendingAttachments,
    pendingReferences, processOpen, reloadChat, selectCommand, selectedAgent, selectedFlow, selectedProject,
    selectedTeam, selectedWorkspace, setActiveRunId, setAttachmentError, setConversations,
    setCurrentConvId, setGraphRun, setInput, setPendingAttachments, setPendingReferences,
    setProcessInsights, setSelectedAgent, setSessionId, setTargetMode, stream, t, targetMode, teams, textareaRef,
  } = deps;

  // ---- a turn of a conversation with the Assistant ----
  const sendToAssistant = useCallback(async (conv, userMsg, { background, voice }) => {
    const convId = conv.id;
    const here = () => currentConvIdRef.current === convId;
    if (!background) {
      setInput('');
      setPendingAttachments([]);
      setPendingReferences([]);
      setAttachmentError('');
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
    }
    const assistantId = genId();
    setConversations((prev) => prev.map((c) => (c.id !== convId ? c : {
      ...c,
      messages: [...(c.messages || []), userMsg, buildAssistantBubble(assistantId, ASSISTANT_AGENT_ID)],
    })));
    const ctrl = new AbortController();
    beginTurn(convId, ctrl, { stop: () => stopAssistantTurn(conv) });
    const state = { runId: null, finalPayload: null, currentNodeId: null, nodeMsgIds: {}, handoffs: [] };
    const ctx = {
      convId, setConversations,
      setActiveRunId: (id) => { noteTurn(convId, { runId: id }); if (here()) setActiveRunId(id); },
      setSessionId: (id) => { noteTurn(convId, { sessionId: id }); if (here()) setSessionId(id); },
      setGraphRun: (update) => { if (here()) setGraphRun(update); },
      setProcessInsights: (update) => { if (here()) setProcessInsights(update); },
      mergeArtifact: (art) => { if (here()) mergeArtifact(art); },
      processOpen, isMultiAgent: false, isFlowMode: false,
      assistantId, userMsgText: userMsg.content, t, state,
    };
    const fail = (text) => setConversations((prev) => prev.map((c) => (c.id !== convId ? c : {
      ...c,
      messages: c.messages.map((m) => (m.id === assistantId ? { ...m, content: m.content || text, error: true } : m)),
    })));
    let reload = true;
    try {
      // The conversation becomes the live one of its thread before the turn.
      setConversations((prev) => markLive(prev, convId));
      await sendAssistantTurn({
        conv, text: userMsg.content, voice, signal: ctrl.signal,
        onEvent: (event) => {
          if (event.type === 'run' && event.run_id) { state.runId = event.run_id; ctx.setActiveRunId(event.run_id); return; }
          if (event.type === 'error') { fail(event.error || t('chat.assistantThread.failed')); return; }
          if (event.type === 'stopped') return;
          handleAgentEvent(event, ctx);
        },
      });
      if (!state.finalPayload) {
        setConversations((prev) => prev.map((c) => (c.id !== convId ? c : {
          ...c,
          messages: c.messages.map((m) => (m.id === assistantId && !m.content ? { ...m, ...noStreamPatch(t) } : m)),
        })));
      }
    } catch (err) {
      // A stop aborts the request: the transcript is read back below. A
      // refused turn wrote nothing, so what is shown stays, error included.
      if (!ctrl.signal.aborted) {
        fail(assistantErrorText(err, t));
        reload = false;
      }
    } finally {
      endTurn(convId, ctrl);
      // What the Assistant stored is the transcript: read it back (a turn
      // may also have opened another past conversation, see routes/assistant.py).
      if (reload && reloadChat) reloadChat(convId);
    }
  }, [beginTurn, currentConvIdRef, endTurn, mergeArtifact, noteTurn, processOpen, reloadChat,
    setActiveRunId, setAttachmentError, setConversations, setGraphRun, setInput, setPendingAttachments,
    setPendingReferences, setProcessInsights, setSessionId, t, textareaRef]);

  // ---- send message ----
  const sendMessage = useCallback(async (overrideText, {
    convId: toConvId = null, voice = false, agent: toAgent = null, bare = false, onEvent = null,
  } = {}) => {
    const background = Boolean(toConvId && toConvId !== currentConvId);
    const backgroundConv = background ? conversations.find((c) => c.id === toConvId) : null;
    if (background && !backgroundConv) return;
    let target = background
      ? targetOf(backgroundConv)
      : { targetMode, selectedAgent, selectedFlow, selectedTeam };
    // Button clicks call this with their value; the onClick handler passes a
    // SyntheticEvent, so only honour an explicit string override.
    let text = (typeof overrideText === 'string' ? overrideText : input).trim();
    // The composer's attachments belong to the open conversation.
    const attachments = background || bare ? [] : pendingAttachments;
    const references = background || bare ? [] : pendingReferences;
    // The agent this turn was asked for by the caller, not by a mention.
    const asked = !background && toAgent ? (agents || []).find((a) => a.id === toAgent) || null : null;
    if (toAgent && !asked) return;

    // `@member` with a team as the target: the request goes to that member
    // first, the chat stays with the team. A bare mention is sent as typed.
    const team = target.targetMode === 'team'
      ? (teams || []).find((tm) => tm.team_id === target.selectedTeam) : null;
    const namedMember = background || target.targetMode !== 'team' ? null : takeMention(text, teamMentionMembers(team));
    // The message goes as written, the mention in it.
    const teamMember = !asked && namedMember?.text ? namedMember.agent : null;
    // `@agent`: the person hands the chat to another agent. Naming the agent
    // the chat is with already changes nothing.
    const named = asked || background || target.targetMode === 'team' ? null : takeMention(text, agents);
    const toHand = asked || named?.agent || null;
    const handTo = toHand && !(target.targetMode === 'agent' && toHand.id === target.selectedAgent)
      ? toHand : null;
    const handedConv = handTo ? conversations.find((c) => c.id === currentConvId) : null;
    // The agent that had it, told to the receiving one (chat/handoff.py).
    const handedFrom = handTo && target.targetMode === 'agent' ? target.selectedAgent || null : null;
    if (handTo) {
      // The message keeps the mention: it goes to the agent as written.
      target = { ...target, targetMode: 'agent', selectedAgent: handTo.id };
      if (named && !named.text && !attachments.length && !references.length) {
        if (isTurnRunning(currentConvId)) return;
        // Nothing to say: the chat changes hands, and the line says so.
        if (handedConv?.messages?.length && !isAssistantThread(handedConv) && handedConv.origin !== 'mirror') {
          const marker = { id: genId(), role: 'system', content: '', handoff: personHandoff(handTo, handedFrom) };
          setConversations((prev) => applyPersonHandoff(prev, handedConv.id, handTo, marker));
        }
        setTargetMode?.('agent');
        setSelectedAgent?.(handTo.id);
        setInput('');
        return;
      }
    }
    const isFlowMode = target.targetMode === 'flow';
    const isTeamMode = target.targetMode === 'team';
    // Flows and teams both answer with several bubbles rather than one streamed
    // reply, so the single-assistant-bubble path is skipped for both.
    const isMultiAgent = isFlowMode || isTeamMode;
    if (!text && !attachments.length && !references.length) return;
    if (isTurnRunning(background ? toConvId : currentConvId)) return;
    if (!targetId(target.targetMode, target)) return;

    if (!background) {
      // Each turn walks the graph again: carrying the previous turn's path over
      // would show a route this run never took.
      setGraphRun(EMPTY_GRAPH_RUN);

      // Handle special client-side slash commands
      if (text === '/clear') { selectCommand({ name: '/clear' }); return; }
      if (text === '/new') { selectCommand({ name: '/new' }); return; }
      if (text === '/help') { selectCommand({ name: '/help' }); return; }
      if (text === '/config') { selectCommand({ name: '/config' }); return; }
    }

    const attachmentLine = buildAttachmentLine(t, { pendingAttachments: attachments, pendingReferences: references });
    const userMsgText = [text, attachmentLine].filter(Boolean).join('\n');
    // Passages quoted with Discuss ride on the message, shown above its
    // text; a message of quotes alone is titled by its first passage.
    const quotes = messageQuotes(attachments);
    const titleLine = attachmentLine || (quotes[0]?.text || '').trim().split('\n')[0];
    const userMsg = {
      id: genId(), role: 'user', content: userMsgText,
      ...(quotes.length ? { quotes } : {}), ...(voice ? { voice: true } : {}),
    };

    const openConv = background ? backgroundConv : conversations.find((c) => c.id === currentConvId);
    // A copy of a conversation held on a linked hub (docs/hub-link.md) is
    // written there; nothing is sent from here.
    if (openConv?.origin === 'mirror') return;
    if (isAssistantThread(openConv) && target.targetMode === 'agent' && target.selectedAgent === ASSISTANT_AGENT_ID) {
      await sendToAssistant(openConv, userMsg, { background, voice });
      return;
    }
    // Another target for an Assistant conversation: a new conversation that
    // carries its text (send/assistantThread).
    const forkFrom = !background && isAssistantThread(openConv) ? openConv : null;

    // Ensure there is an active conversation
    let convId = background ? toConvId : (forkFrom ? null : currentConvId);
    let createdConv = null;
    if (!convId) {
      convId = genId();
      const newConv = buildNewConversation({
        convId, text, attachmentLine: titleLine, t, targetMode: target.targetMode, isFlowMode, isTeamMode,
        selectedAgent: target.selectedAgent, selectedFlow, selectedTeam, selectedWorkspace, selectedProject,
      });
      if (forkFrom) {
        newConv.messages = forkMessages(forkFrom.messages);
        newConv.title = forkFrom.title || newConv.title;
      }
      // Auto mode switched on before the first message rides on the new chat.
      if (autoMode?.takeDraft?.()) newConv.auto_approve = true;
      createdConv = newConv;
      setConversations((prev) => [newConv, ...prev]);
      setCurrentConvId(convId);
      // Ahead of the render, so the turn's first events already count as
      // the open conversation's.
      currentConvIdRef.current = convId;
      navigate(`/chat/${convId}`);
    }

    // Append user message
    setConversations((prev) => appendUserMessage(prev, convId, userMsg, text, titleLine));
    // Handed over with @: the conversation is the named agent's from this
    // turn on, and the bubble below says the person chose it. A chat that
    // starts here has nobody to hand over from.
    const handoff = handTo && !createdConv ? personHandoff(handTo, handedFrom) : null;
    // The line under the request: whom of the team it went to.
    if (teamMember) {
      const marker = {
        id: genId(), role: 'system', content: '',
        handoff: { ...personHandoff(teamMember, null), member: true },
      };
      setConversations((prev) => prev.map((c) => (c.id !== convId ? c : { ...c, messages: [...c.messages, marker] })));
    }
    if (handTo) {
      setConversations((prev) => applyPersonHandoff(prev, convId, handTo));
      setTargetMode?.('agent');
      setSelectedAgent?.(handTo.id);
    }

    if (!background && !bare) {
      setInput('');
      setPendingAttachments([]);
      setPendingReferences([]);
      setAttachmentError('');
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
    }

    const ctrl = new AbortController();
    const turnKey = genId();
    // Over the tab's SSE connection once it is up (see send/channelStream);
    // before that, the turn's own streaming response.
    const overChannel = Boolean(clientId && stream);
    claimTurn(turnKey);
    // Leaving the Chat page lets go of the turn without stopping it: the
    // conversation's live mirror shows it when the page is back (chatLiveTurn)
    // and the server writes its answer (chat/broadcast.py). A turn on its own
    // streaming response keeps reading it, since closing that would end the
    // turn's bookkeeping on the server.
    const detach = () => {
      releaseTurn(turnKey);
      if (overChannel) ctrl.abort(DETACHED);
    };
    beginTurn(convId, ctrl, { detach });
    // Whether this turn's conversation is the one on screen, asked per event:
    // the person can switch away and back while it runs.
    const here = () => currentConvIdRef.current === convId;

    // Use the conversation's own workspace (set at creation time), not the current global selection.
    // This locks the conversation to the workspace it was started in.
    const convRecord = createdConv || conversations.find((c) => c.id === convId);
    const effectiveWorkspace = convRecord?.workspace || selectedWorkspace;
    const historyPayload = buildHistoryPayload(convRecord?.messages);
    const convTitle = resolveConversationTitle({ text, attachmentLine: titleLine, convRecord, t });
    // The turn's handoffs (the agent gave the conversation to another one, see
    // send/handleAgentResponse), read once the turn is over however it ended.
    const handoffs = [];
    // Read by the catch below: which bubble a stopped turn was writing.
    let ctx = null;
    // Stopped by the person (not let go of by leaving the page).
    let stopped = false;

    try {
      // In agent mode we create one assistant bubble up front and stream into it.
      // In flow mode we wait for node_start events and create one bubble per node.
      const assistantId = isMultiAgent ? null : genId();
      if (!isMultiAgent) {
        setConversations((prev) =>
          prev.map((c) =>
            c.id === convId
              ? {
                ...c,
                messages: [...c.messages, {
                  ...buildAssistantBubble(assistantId, target.selectedAgent),
                  ...(handoff ? { handoff } : {}),
                }],
              }
              : c,
          ),
        );
      }

      // Mutated from inside the event handlers; read after the stream resolves.
      // nodeMsgIds maps node_id -> message bubble id, for flow mode.
      // handoffs collects the turn's `handoff` events (the agent gave the
      // conversation to another one, see send/handleAgentResponse).
      const state = { runId: null, finalPayload: null, currentNodeId: null, nodeMsgIds: {}, handoffs };
      ctx = {
        convId, setConversations,
        setActiveRunId: (id) => { noteTurn(convId, { runId: id }); if (here()) setActiveRunId(id); },
        setSessionId: (id) => { noteTurn(convId, { sessionId: id }); if (here()) setSessionId(id); },
        setGraphRun: (update) => { if (here()) setGraphRun(update); },
        setProcessInsights: (update) => { if (here()) setProcessInsights(update); },
        mergeArtifact: (art) => { if (here()) mergeArtifact(art); },
        processOpen, isMultiAgent, isFlowMode,
        assistantId, userMsgText, t, state, teamMember,
      };

      const body = {
        ...buildStreamRequestBody({
          targetMode: target.targetMode, isFlowMode, isTeamMode,
          selectedAgent: target.selectedAgent, selectedFlow: target.selectedFlow,
          selectedTeam: target.selectedTeam, text, effectiveWorkspace,
          projectId: convRecord?.project_id, convId, convTitle, clientId, historyPayload,
          pendingAttachments: attachments, pendingReferences: references, selectedWorkspace,
          handedFrom: handoff ? handedFrom : null,
          teamMember: teamMember?.id || null,
        }),
        client_turn_id: turnKey,
        // The server checks it too (an interactive chat, a workspace that allows it).
        ...(convRecord?.auto_approve && autoMode?.allowed !== false ? { auto_approve: true } : {}),
      };
      const follow = overChannel
        ? (args) => streamChatOverChannel({
          ...args, stream, onLateRun: (runId) => { stopMessage(runId).catch(() => {}); },
        })
        : streamChat;
      await follow({
        signal: ctrl.signal,
        body,
        onEvent: (event) => {
          onEvent?.(event);
          if (handleTeamEvent(event, ctx)) return;
          if (handleFlowEvent(event, ctx)) return;
          handleAgentEvent(event, ctx);
        },
      });

      if (!state.finalPayload) {
        if (!isMultiAgent) {
          setConversations((prev) =>
            prev.map((c) =>
              c.id !== convId ? c : {
                ...c,
                // ctx.assistantId: after a handoff the open bubble is the
                // receiving agent's, not the one created above.
                messages: c.messages.map((m) =>
                  m.id === ctx.assistantId && !m.content
                    ? { ...m, ...noStreamPatch(t) }
                    : m
                ),
              },
            ),
          );
        }
      } else if ((state.runId || state.finalPayload.run_id) && processOpen && here()) {
        loadProcessData(state.runId || state.finalPayload.run_id);
      }
    } catch (err) {
      if (err?.name === 'AbortError' && ctrl.signal.reason !== DETACHED) {
        stopped = true;
        // ctx.assistantId: after a handoff the open bubble is the receiving
        // agent's; in a flow, the node that was running.
        const bubbleId = ctx && (ctx.assistantId || ctx.state.nodeMsgIds[ctx.state.currentNodeId]);
        setConversations((prev) => prev.map((c) => (
          c.id !== convId ? c : { ...c, messages: markStopped(c.messages, bubbleId, ctx?.state.runId) }
        )));
        return;
      }
      const errMsg = mapSendError(err, t);
      if (!errMsg) return;
      setConversations((prev) =>
        prev.map((c) =>
          c.id === convId ? { ...c, messages: [...c.messages, errMsg] } : c,
        ),
      );
    } finally {
      endTurn(convId, ctrl);
      // A stopped turn stays claimed: the server still finishes it ("Stopped
      // by user"), and that echo would otherwise be mirrored as someone
      // else's turn over the bubble marked stopped above.
      if (!stopped) {
        if (overChannel) releaseTurn(turnKey);
        else setTimeout(() => releaseTurn(turnKey), ECHO_GRACE_MS);
      }
      // The conversation now belongs to the agent that answered: the top bar
      // shows it and the next turn goes to it (the conversation record was
      // pointed at it when the handoff arrived).
      const lastHandoff = handoffs[handoffs.length - 1];
      if (lastHandoff?.to_agent_id && setSelectedAgent && here()) setSelectedAgent(lastHandoff.to_agent_id);
      // The turn is over however it ended (done, abort, network error): drop any
      // half-written thought so no bubble is left with a stale live ticker.
      setConversations((prev) =>
        prev.map((c) =>
          c.id !== convId ? c : {
            ...c,
            messages: c.messages.map((m) => (m.thinking_live ? { ...m, thinking_live: '' } : m)),
          },
        ),
      );
    }
  }, [agents, autoMode, sendToAssistant, input, pendingAttachments, pendingReferences, targetMode, selectedAgent, selectedFlow, selectedTeam, t, currentConvId, currentConvIdRef, conversations, setConversations, clientId, stream, selectedWorkspace, selectCommand, selectedProject, navigate, processOpen, mergeArtifact, loadProcessData, beginTurn, noteTurn, endTurn, isTurnRunning, setActiveRunId, setAttachmentError, setCurrentConvId, setGraphRun, setInput, setPendingAttachments, setPendingReferences, setProcessInsights, setSelectedAgent, setSessionId, setTargetMode, teams, textareaRef]);

  // Build view: clicking a file chip in the transcript scrolls the always-open
  // Artifacts panel to that file's diff.
  return { sendMessage };
}

export default useChatSend;
