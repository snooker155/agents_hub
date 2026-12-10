import { Bot, UsersRound, Workflow } from 'lucide-react';
import AgentExamples, { FlowExamples } from './AgentExamples';
import { useChatPage } from './context';

/**
 * What an empty conversation shows, in two pieces, because on a wide screen
 * the message box stands between them in the middle of the page (see
 * `landing` in pages/Chat.jsx): who the message goes to (EmptyHeading) above
 * it, example requests (EmptyExamples) under it. On a phone the box stays at
 * the foot of the screen and both pieces are one column over it
 * (ChatMessageList).
 */

const ICONS = {
  team: { icon: UsersRound, box: 'bg-amber-100', tone: 'text-amber-600' },
  flow: { icon: Workflow, box: 'bg-emerald-100', tone: 'text-emerald-600' },
  agent: { icon: Bot, box: 'bg-indigo-100', tone: 'text-indigo-600' },
};

/** The target's mark, its name and a line on what a message to it does. */
export function EmptyHeading() {
  const { agentName, flows, selectedFlow, selectedTeam, selectedWorkspace, t, targetMode, teams } = useChatPage();
  const kind = targetMode === 'team' || targetMode === 'flow' ? targetMode : 'agent';
  const { icon: Icon, box, tone } = ICONS[kind];
  const title = kind === 'team' ? (teams.find((tm) => tm.team_id === selectedTeam)?.name || t('chat.selectATeam'))
    : kind === 'flow' ? (flows.find((f) => f.id === selectedFlow)?.name || t('chat.selectAFlow'))
      : agentName;
  return (
    <>
      <div className={`w-16 h-16 ${box} rounded-2xl flex items-center justify-center mb-5 shadow-sm`}>
        <Icon className={`w-8 h-8 ${tone}`} />
      </div>
      <h2 className="text-xl font-semibold text-gray-800 mb-2">{title}</h2>
      <p className="text-sm text-gray-500 max-w-sm leading-relaxed">
        {t(kind === 'team' ? 'chat.emptyTeam' : kind === 'flow' ? 'chat.emptyFlow' : 'chat.emptyAgent')}
        {/* Where the agent works, on a line of its own. */}
        {kind === 'agent' && selectedWorkspace && (
          <span className="block">{t('chat.agentWorksIn')} <strong className="text-gray-700">{selectedWorkspace}</strong> {t('chat.workspace')}</span>
        )}
      </p>
    </>
  );
}

/** Example requests for the target: an agent's or a flow's; a team has none. */
export function EmptyExamples({ wide = false }) {
  const { targetMode } = useChatPage();
  if (targetMode === 'team') return null;
  return targetMode === 'flow' ? <FlowExamples wide={wide} /> : <AgentExamples wide={wide} />;
}
