import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../api', () => ({ streamChat: vi.fn(), stopMessage: vi.fn(() => Promise.resolve()) }));

import { streamChat } from '../../../api';
import { useChatSend } from '../useChatSend';
import { asAssistantEvent, assistantChatTurn, returnFromAssistant, targetNow } from '../send/assistantInChat';

/**
 * The assistant called into a conversation already begun: what it is told is
 * a turn of that conversation with the Assistant as the agent, written there
 * (send/assistantInChat.js over useChatSend), not a conversation of its own.
 */

const AGENTS = [
  { id: 'main-agent', name: 'Main agent' },
  { id: 'assistant', name: 'Assistant' },
];

function sendDeps(overrides) {
  return {
    agents: AGENTS,
    beginTurn: vi.fn(), noteTurn: vi.fn(), endTurn: vi.fn(), isTurnRunning: () => false,
    currentConvIdRef: { current: 'c1' }, clientId: 'tab', currentConvId: 'c1',
    loadProcessData: vi.fn(), mergeArtifact: vi.fn(), navigate: vi.fn(),
    pendingAttachments: [], pendingReferences: [], processOpen: false, selectCommand: vi.fn(),
    selectedAgent: 'main-agent', selectedFlow: '', selectedProject: '', selectedTeam: '',
    selectedWorkspace: 'default', setActiveRunId: vi.fn(), setAttachmentError: vi.fn(),
    setCurrentConvId: vi.fn(), setGraphRun: vi.fn(), setInput: vi.fn(),
    setPendingAttachments: vi.fn(), setPendingReferences: vi.fn(), setProcessInsights: vi.fn(),
    setSelectedAgent: vi.fn(), setSessionId: vi.fn(), setTargetMode: vi.fn(), t: (k) => k,
    targetMode: 'agent', textareaRef: { current: null },
    ...overrides,
  };
}

const BEGUN = () => [{
  id: 'c1', agent_id: 'main-agent', target_mode: 'agent', workspace: 'default',
  messages: [{ id: 'u0', role: 'user', content: 'hi' }, { id: 'a0', role: 'agent', agent_id: 'main-agent', content: 'Hello' }],
}];

describe('the events of a chat turn, as the assistant hears them', () => {
  it('names the run, says that text is being written, and hands the answer over once', () => {
    expect(asAssistantEvent({ type: 'meta', run_id: 'r1', session_id: 's' })).toEqual({ type: 'run', run_id: 'r1' });
    expect(asAssistantEvent({ type: 'token', token: 'Two ' })).toEqual({ type: 'token', token: '' });
    expect(asAssistantEvent({ type: 'done', response: 'Two tasks wait.', run_id: 'r1' }))
      .toMatchObject({ type: 'message', content: 'Two tasks wait.', run_id: 'r1' });
    const tool = { type: 'tool_start', tool: 'hub_lookup', input: { kind: 'task' } };
    expect(asAssistantEvent(tool)).toBe(tool);
    expect(asAssistantEvent({ type: 'artifact' })).toBeNull();
    expect(asAssistantEvent({ type: 'meta' })).toBeNull();
  });
});

describe('a turn told to the assistant in a begun conversation', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('is written in that conversation, which is the Assistant\'s from then on', async () => {
    streamChat.mockImplementation(async ({ onEvent }) => {
      onEvent({ type: 'meta', run_id: 'r1', agent_id: 'assistant' });
      onEvent({ type: 'token', token: 'Two tasks wait.' });
      onEvent({ type: 'done', ok: true, response: 'Two tasks wait.', run_id: 'r1', agent_id: 'assistant' });
    });
    let convs = BEGUN();
    const deps = sendDeps({
      conversations: convs, input: 'a draft for the main agent',
      setConversations: (fn) => { convs = typeof fn === 'function' ? fn(convs) : fn; },
    });
    const { result } = renderHook(() => useChatSend(deps));
    const heard = [];
    const page = { ...deps, sendMessage: result.current.sendMessage };
    await act(async () => {
      await assistantChatTurn(page, { body: { message: 'what is new?', voice: true }, onEvent: (e) => heard.push(e) });
    });

    // One request, to the chat's own route, for this conversation.
    expect(streamChat).toHaveBeenCalledTimes(1);
    expect(streamChat.mock.calls[0][0].body).toMatchObject({
      agent_id: 'assistant', message: 'what is new?', handed_from: 'main-agent',
    });
    // No conversation was made or opened: the line and the answer are in this one.
    expect(convs).toHaveLength(1);
    expect(deps.setCurrentConvId).not.toHaveBeenCalled();
    expect(deps.navigate).not.toHaveBeenCalled();
    const [line, answer] = convs[0].messages.slice(-2);
    expect(line).toMatchObject({ role: 'user', content: 'what is new?', voice: true });
    expect(answer).toMatchObject({ role: 'agent', agent_id: 'assistant', content: 'Two tasks wait.' });
    expect(answer.handoff).toMatchObject({ by: 'user', from_agent_id: 'main-agent', to_agent_id: 'assistant' });
    expect(convs[0]).toMatchObject({ agent_id: 'assistant', target_mode: 'agent' });
    expect(deps.setSelectedAgent).toHaveBeenCalledWith('assistant');
    // What was said went alone: the draft in the box is left as it was.
    expect(deps.setInput).not.toHaveBeenCalled();
    // The assistant over the box follows the turn in its own stream's words.
    expect(heard.map((e) => e.type)).toEqual(['run', 'token', 'message']);
    expect(heard[2].content).toBe('Two tasks wait.');
  });

  it('takes what was written with the box: the text, cleared like any message sent', async () => {
    streamChat.mockImplementation(async ({ onEvent }) => {
      onEvent({ type: 'done', ok: true, response: 'Ok.', run_id: 'r2', agent_id: 'assistant' });
    });
    let convs = BEGUN();
    const deps = sendDeps({
      conversations: convs, selectedAgent: 'assistant', input: 'and yesterday?',
      setConversations: (fn) => { convs = typeof fn === 'function' ? fn(convs) : fn; },
    });
    const { result } = renderHook(() => useChatSend(deps));
    await act(async () => {
      await assistantChatTurn({ ...deps, sendMessage: result.current.sendMessage },
        { body: { message: 'and yesterday?', voice: false }, onEvent: () => {} });
    });
    expect(deps.setInput).toHaveBeenCalledWith('');
    // Already the Assistant's: no second handoff line.
    expect(convs[0].messages[convs[0].messages.length - 1].handoff).toBeUndefined();
  });

  it('is refused while the conversation is being answered, or where the Assistant is no agent', async () => {
    const sendMessage = vi.fn();
    const t = (k) => k;
    await expect(assistantChatTurn(
      { agents: AGENTS, isTurnRunning: () => true, currentConvId: 'c1', sendMessage, t },
      { body: { message: 'hello' }, onEvent: () => {} },
    )).rejects.toThrow('assistant.errors.busy');
    await expect(assistantChatTurn(
      { agents: [AGENTS[0]], isTurnRunning: () => false, currentConvId: 'c1', sendMessage, t },
      { body: { message: 'hello' }, onEvent: () => {} },
    )).rejects.toThrow('chat.voice.assistantUnavailable');
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

describe('the cross: the conversation goes back to what it talked to', () => {
  const pageOf = (over = {}) => {
    let convs = [{ id: 'c1', agent_id: 'assistant', target_mode: 'agent', messages: [] }, { id: 'c2', agent_id: 'assistant' }];
    const page = {
      currentConvId: 'c1', targetMode: 'agent', selectedAgent: 'assistant', selectedFlow: '', selectedTeam: '',
      setConversations: (fn) => { convs = fn(convs); },
      setTargetMode: vi.fn(), setSelectedAgent: vi.fn(), setSelectedFlow: vi.fn(), setSelectedTeam: vi.fn(),
      ...over,
    };
    return { page, convs: () => convs };
  };

  it('remembers the target as the assistant is called and gives it back', () => {
    const was = targetNow({ currentConvId: 'c1', targetMode: 'agent', selectedAgent: 'main-agent', selectedFlow: '', selectedTeam: '' });
    const { page, convs } = pageOf();
    expect(returnFromAssistant(page, was)).toBe(true);
    expect(convs()[0]).toMatchObject({ agent_id: 'main-agent', target_mode: 'agent' });
    // Only the conversation it was called into.
    expect(convs()[1].agent_id).toBe('assistant');
    expect(page.setTargetMode).toHaveBeenCalledWith('agent');
    expect(page.setSelectedAgent).toHaveBeenCalledWith('main-agent');
  });

  it('gives a flow or a team back as such', () => {
    const flow = pageOf();
    expect(returnFromAssistant(flow.page, { convId: 'c1', targetMode: 'flow', flowId: 'f1' })).toBe(true);
    expect(flow.convs()[0]).toMatchObject({ target_mode: 'flow', flow_id: 'f1' });
    expect(flow.page.setSelectedFlow).toHaveBeenCalledWith('f1');
    const team = pageOf();
    expect(returnFromAssistant(team.page, { convId: 'c1', targetMode: 'team', teamId: 't1' })).toBe(true);
    expect(team.convs()[0]).toMatchObject({ target_mode: 'team', team_id: 't1' });
    expect(team.page.setSelectedTeam).toHaveBeenCalledWith('t1');
  });

  it('leaves the conversation alone when nothing was said, another target was picked, or it is another one', () => {
    const was = { convId: 'c1', targetMode: 'agent', agentId: 'main-agent' };
    // Nothing was said: the chat never became the Assistant's.
    const untouched = pageOf({ selectedAgent: 'main-agent' });
    expect(returnFromAssistant(untouched.page, was)).toBe(false);
    // The person picked another agent while the assistant was open.
    const picked = pageOf({ selectedAgent: 'swe_agent' });
    expect(returnFromAssistant(picked.page, was)).toBe(false);
    // Another conversation is open by now.
    const moved = pageOf({ currentConvId: 'c2' });
    expect(returnFromAssistant(moved.page, was)).toBe(false);
    // It was the Assistant's before the call, or nothing was remembered.
    const same = pageOf();
    expect(returnFromAssistant(same.page, { convId: 'c1', targetMode: 'agent', agentId: 'assistant' })).toBe(false);
    expect(returnFromAssistant(same.page, null)).toBe(false);
    for (const p of [untouched, picked, moved, same]) {
      expect(p.page.setSelectedAgent).not.toHaveBeenCalled();
      expect(p.convs()[0].agent_id).toBe('assistant');
    }
  });
});
