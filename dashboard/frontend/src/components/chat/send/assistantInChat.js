/**
 * The assistant called into a conversation already begun (pages/Chat.jsx,
 * `assistantDocked`): what it is told there is a turn of that conversation,
 * sent as any other with the Assistant as the agent (`sendMessage` with
 * `{agent}`: the person hands the chat to it, as `@assistant` would), so the
 * line and the answer are written in the conversation and it goes on with
 * the Assistant like any chat, until the cross gives it back to whatever it
 * talked to before (`returnFromAssistant`). The assistant over the box only listens,
 * shows its mark and reads the answer aloud; it follows the turn through the
 * events below, in the words of its own stream (`POST /api/assistant`), which
 * is what its page understands.
 *
 * The text is handed over once, when the turn ends: the hub reads aloud only
 * what it knows the turn said, and of a chat's turn it knows the answer, not
 * the words as they stream (chat/voice.py `spoken_from_turn`). A token still
 * says that the answer is being written.
 */
import { ASSISTANT_AGENT_ID } from './assistantThread';

const AS_IS = new Set([
  'tool_start', 'tool_end', 'tool_error', 'think', 'think_delta', 'tool_approval', 'tool_approval_resolved',
]);

/** A chat stream's event as the assistant's own stream would say it, or null. */
export function asAssistantEvent(event) {
  const type = event?.type;
  if (type === 'meta') return event.run_id ? { type: 'run', run_id: event.run_id } : null;
  if (type === 'token') return { type: 'token', token: '' };
  if (type === 'done') {
    return { type: 'message', role: 'assistant', content: String(event.response || ''), run_id: event.run_id };
  }
  return AS_IS.has(type) ? event : null;
}

/**
 * One turn the assistant was told in the conversation it was called into, in
 * the shape of `streamAssistantTurn`: over when the turn is. `page` is the
 * Chat page as of now: `sendMessage`, `isTurnRunning`, `currentConvId`,
 * `agents`, `t`.
 */
export async function assistantChatTurn(page, { body, onEvent }) {
  if (!(page.agents || []).some((a) => a.id === ASSISTANT_AGENT_ID)) {
    throw new Error(page.t('chat.voice.assistantUnavailable'));
  }
  if (page.isTurnRunning(page.currentConvId)) throw new Error(page.t('assistant.errors.busy'));
  const spoken = Boolean(body.voice);
  await page.sendMessage(body.message, {
    agent: ASSISTANT_AGENT_ID, voice: spoken,
    // What was said goes alone; what was written takes the box with it.
    bare: spoken,
    onEvent: (event) => {
      const said = asAssistantEvent(event);
      if (said) onEvent(said);
    },
  });
}

/** What the open conversation talks to as of now, to give it back later. */
export function targetNow(page) {
  return {
    convId: page.currentConvId, targetMode: page.targetMode,
    agentId: page.selectedAgent, flowId: page.selectedFlow, teamId: page.selectedTeam,
  };
}

/**
 * The assistant is sent away (the cross): the conversation it was called
 * into goes back to what it talked to before (`was`, from `targetNow`), as a
 * pick in the top bar would put it. Only when the conversation is the
 * Assistant's because of the call: nothing was said to it, or the person
 * picked another target meanwhile, and it stays as it is. True when it was
 * given back.
 */
export function returnFromAssistant(page, was) {
  if (!was || !was.convId || was.convId !== page.currentConvId) return false;
  if (page.targetMode !== 'agent' || page.selectedAgent !== ASSISTANT_AGENT_ID) return false;
  const stored = was.targetMode === 'flow' ? (was.flowId && { target_mode: 'flow', flow_id: was.flowId })
    : was.targetMode === 'team' ? (was.teamId && { target_mode: 'team', team_id: was.teamId })
      : (was.agentId && was.agentId !== ASSISTANT_AGENT_ID && { target_mode: 'agent', agent_id: was.agentId });
  if (!stored) return false;
  page.setConversations((prev) => prev.map((c) => (c.id === was.convId ? { ...c, ...stored } : c)));
  page.setTargetMode(stored.target_mode);
  if (stored.flow_id) page.setSelectedFlow(stored.flow_id);
  else if (stored.team_id) page.setSelectedTeam(stored.team_id);
  else page.setSelectedAgent(stored.agent_id);
  return true;
}
