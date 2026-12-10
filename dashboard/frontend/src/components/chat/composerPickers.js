/**
 * What the chat is pointed at and how it is shown, in the message box's
 * plus menu (ComposerAttachments.jsx `choices`, `pickers`). On a phone the
 * page's bar has no room for names or switches, so all of it is in that
 * menu. Whether an agent, a flow or a team answers is a switch across the
 * menu (`composerChoices`). Under it, rows that name what is chosen and open
 * a list in the menu's place (`composerPickers`): which one answers, the
 * project, and the view (the messages only, or the whole transcript), whose
 * list says in a line what each view is.
 *
 * A pick does what the same pick in the top bar does (ChatTopBar.jsx): the
 * page's own choice, and for who answers the open conversation's record too,
 * so the conversation keeps talking to it.
 */
import { createElement } from 'react';
import { Bot, FolderGit2, MessageSquare, Terminal, UsersRound, Workflow } from 'lucide-react';
import AgentPicker from './AgentPicker';

const MODE_ICON = { agent: Bot, flow: Workflow, team: UsersRound };

/**
 * The kind of what answers, as a switch. A flow or a team has to be named
 * before anything can be sent or attached (the box is closed until then),
 * so switching to a kind with nothing picked takes the first there is;
 * where there is none, what attaches says why it is closed (`targetGap`).
 */
export function composerChoices(page, t) {
  const {
    flows = [], selectedFlow, selectedTeam, setSelectedFlow, setSelectedTeam, setTargetMode, targetMode, teams = [],
  } = page;
  return [{
    id: 'mode', label: t('chat.composerMode'), value: MODE_ICON[targetMode] ? targetMode : 'agent',
    onPick: (id) => {
      setTargetMode(id);
      if (id === 'flow' && !selectedFlow && flows.length) setSelectedFlow(flows[0].id);
      if (id === 'team' && !selectedTeam && teams.length) setSelectedTeam(teams[0].team_id);
    },
    options: [
      { id: 'agent', icon: Bot, label: t('chat.agent'), title: t('chat.chatWithASingleAgent') },
      { id: 'flow', icon: Workflow, label: t('chat.flow'), title: t('chat.chatWithAFlowEach') },
      { id: 'team', icon: UsersRound, label: t('chat.team'), title: t('chat.handTheMessageToA') },
    ],
  }];
}

export function composerPickers(page, t) {
  const {
    currentConvId, flows = [], projects = [], selectableAgents = [], selectedAgent, selectedFlow, selectedProject,
    selectedTeam, setConversations, setSelectedAgent, setSelectedFlow, setSelectedProject, setSelectedTeam,
    setViewMode, targetMode, teams = [], viewMode,
  } = page;
  const write = (fields) => {
    if (!currentConvId) return;
    setConversations((prev) => prev.map((c) => (c.id === currentConvId ? { ...c, ...fields } : c)));
  };
  const named = (options, id, none) => options.find((o) => o.id === id)?.name || none;

  const kind = MODE_ICON[targetMode] ? targetMode : 'agent';
  let target;
  if (kind === 'flow') {
    const options = flows.map((f) => ({
      id: f.id, name: f.name, subtitle: t('chat.nodeCount', { count: (f.nodes || []).length }),
    }));
    target = {
      id: 'target', icon: Workflow, label: t('chat.flow'), options, current: selectedFlow,
      value: named(options, selectedFlow, t('chat.selectFlow')), emptyText: t('chat.noFlowsDefined'),
      onPick: (id) => { setSelectedFlow(id); write({ flow_id: id, target_mode: 'flow' }); },
    };
  } else if (kind === 'team') {
    const options = teams.map((team) => ({ id: team.team_id, name: team.name, subtitle: team.mode || '' }));
    target = {
      id: 'target', icon: UsersRound, label: t('chat.team'), options, current: selectedTeam,
      value: named(options, selectedTeam, t('chat.selectTeam')), emptyText: t('chat.noTeamsDefined'),
      onPick: (id) => { setSelectedTeam(id); write({ team_id: id, target_mode: 'team' }); },
    };
  } else {
    // The agents are picked from the list the top bar has on a wide screen
    // (AgentPicker): its search, its kinds (all, own, the hub's), the recent
    // ones first, each with its sign and how many tools it holds.
    const options = selectableAgents.map((a) => ({ id: a.id, name: a.name || a.id }));
    const onPick = (id) => { setSelectedAgent(id); write({ agent_id: id }); };
    target = {
      id: 'target', icon: Bot, label: t('chat.agent'), options, current: selectedAgent,
      value: named(options, selectedAgent, t('chat.selectAgent')), onPick,
      render: (done) => createElement(AgentPicker, {
        variant: 'inline', details: false, agents: selectableAgents, value: selectedAgent,
        conversations: page.visibleConversations || [],
        onChange: (id) => { if (id !== selectedAgent) onPick(id); done(); },
      }),
    };
  }

  const rows = [target];
  if (projects.length) {
    const options = [{ id: '', name: t('chat.noProject') }, ...projects.map((p) => ({ id: p.id, name: p.name }))];
    rows.push({
      id: 'project', icon: FolderGit2, label: t('common.project'), options, current: selectedProject || '',
      value: named(options, selectedProject || '', t('chat.noProject')),
      onPick: (id) => setSelectedProject(id),
    });
  }

  const shown = viewMode === 'build' ? 'build' : 'chat';
  const views = [
    { id: 'chat', icon: MessageSquare, name: t('chat.chat'), subtitle: t('chat.composerViewChatHint') },
    { id: 'build', icon: Terminal, name: t('chat.build'), subtitle: t('chat.composerViewBuildHint') },
  ];
  rows.push({
    id: 'view', icon: shown === 'build' ? Terminal : MessageSquare, label: t('chat.composerView'), options: views,
    current: shown, value: named(views, shown, ''), onPick: (id) => setViewMode(id),
  });
  return rows;
}

/** The name of what answers, for a line that only says it (the phone's bar). */
export function targetName(page) {
  const { flows = [], selectableAgents = [], selectedAgent, selectedFlow, selectedTeam, targetMode, teams = [] } = page;
  if (targetMode === 'flow') return flows.find((f) => f.id === selectedFlow)?.name || '';
  if (targetMode === 'team') return teams.find((tm) => tm.team_id === selectedTeam)?.name || '';
  const agent = selectableAgents.find((a) => a.id === selectedAgent);
  return agent ? agent.name || agent.id : '';
}

/**
 * Why nothing can be sent or attached, where it is for want of someone to
 * answer: flows or teams are the mode and there is none, or none is picked.
 * Empty when that is not the reason.
 */
export function targetGap(page, t) {
  const { flows = [], selectedFlow, selectedTeam, targetMode, teams = [] } = page;
  if (targetMode === 'flow' && !selectedFlow) return t(flows.length ? 'chat.selectFlow' : 'chat.noFlowsDefined');
  if (targetMode === 'team' && !selectedTeam) return t(teams.length ? 'chat.selectTeam' : 'chat.noTeamsDefined');
  return '';
}
