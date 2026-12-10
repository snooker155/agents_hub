import { useState } from 'react';
import { ListChecks, Save } from 'lucide-react';
import { updateProject } from '../../api/projects';
import { useI18n } from '../../i18n';

const lines = (list) => (list || []).join('\n');
const commands = (text) => text.split('\n').map((c) => c.trim()).filter(Boolean);

// The project's own checks, on its Repository tab: the commands that install
// what the checks need, the checks themselves (the build, the tests, the
// linter), and whether a task that writes code works in a copy of the
// repository of its own and commits to a branch of its own (the agent
// commits; the hub commits nothing). An agent working on a task of the
// project reads both lists, the reviewer runs them, and a review passes only
// when every check exited 0 in it.
export default function ChecksCard({ project, onSaved }) {
  const { t } = useI18n();
  const [setup, setSetup] = useState(lines(project.checks?.setup));
  const [checks, setChecks] = useState(lines(project.checks?.commands));
  const [branches, setBranches] = useState(project.task_branches !== false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null);

  const changed = setup !== lines(project.checks?.setup)
    || checks !== lines(project.checks?.commands)
    || branches !== (project.task_branches !== false);

  const save = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const { data } = await updateProject(project.id, {
        checks: { setup: commands(setup), commands: commands(checks) },
        task_branches: branches,
      });
      setSetup(lines(data?.checks?.setup));
      setChecks(lines(data?.checks?.commands));
      setMessage({ ok: true, text: t('projectDetails.checks.saved') });
      onSaved?.(data);
    } catch (e) {
      setMessage({ ok: false, text: e.response?.data?.detail || e.message });
    } finally {
      setSaving(false);
    }
  };

  const field = 'w-full rounded-lg border border-gray-300 px-3 py-2 font-mono text-xs leading-relaxed text-gray-800 placeholder:text-gray-400';
  return (
    <div data-testid="project-checks" className="bg-white rounded-xl border border-gray-200 p-5 space-y-3">
      <div className="flex items-center gap-3 flex-wrap">
        <h3 className="text-sm font-semibold text-gray-700 flex-1">
          <ListChecks className="w-4 h-4 inline mr-1.5 text-gray-500" />
          {t('projectDetails.checks.title')}
        </h3>
        <button
          type="button"
          onClick={save}
          disabled={saving || !changed}
          data-testid="project-checks-save"
          className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 text-white text-xs font-medium rounded-lg hover:bg-indigo-700 disabled:opacity-50"
        >
          <Save className="w-3.5 h-3.5" /> {t('common.save')}
        </button>
      </div>
      <p className="text-xs text-gray-500">{t('projectDetails.checks.hint')}</p>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <label className="block space-y-1">
          <span className="text-xs font-medium text-gray-600">{t('projectDetails.checks.setup')}</span>
          <textarea
            rows={3}
            value={setup}
            onChange={(e) => setSetup(e.target.value)}
            placeholder={'npm ci'}
            spellCheck={false}
            data-testid="project-checks-setup"
            className={field}
          />
        </label>
        <label className="block space-y-1">
          <span className="text-xs font-medium text-gray-600">{t('projectDetails.checks.commands')}</span>
          <textarea
            rows={3}
            value={checks}
            onChange={(e) => setChecks(e.target.value)}
            placeholder={'npm run build\nnpm test'}
            spellCheck={false}
            data-testid="project-checks-commands"
            className={field}
          />
        </label>
      </div>
      <p className="text-[11px] text-gray-400">{t('projectDetails.checks.perLine')}</p>
      <button
        type="button"
        role="switch"
        aria-checked={branches}
        onClick={() => setBranches((on) => !on)}
        data-testid="project-task-branches"
        className="flex w-full items-start gap-3 rounded-lg border border-gray-200 px-3 py-2 text-left hover:bg-gray-50"
      >
        <span className="min-w-0 flex-1">
          <span className="block text-sm text-gray-800">{t('projectDetails.checks.taskBranches')}</span>
          <span className="block text-xs leading-snug text-gray-500">{t('projectDetails.checks.taskBranchesHint')}</span>
        </span>
        <span aria-hidden="true" className={`relative mt-0.5 h-4 w-7 shrink-0 rounded-full transition-colors ${branches ? 'bg-indigo-500' : 'bg-gray-300'}`}>
          <span className={`absolute top-0.5 h-3 w-3 rounded-full bg-white shadow transition-all ${branches ? 'left-3.5' : 'left-0.5'}`} />
        </span>
      </button>
      {message && (
        <div className={`p-3 rounded-lg text-xs ${message.ok ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-700'}`}>{message.text}</div>
      )}
    </div>
  );
}
