import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Boxes, Hammer, Loader, Square, Trash2 } from 'lucide-react';
import {
  buildProjectTestEnv, getProjectTestEnv, removeProjectTestEnv, stopProjectTestEnvJob,
} from '../../api/projects';
import { useI18n } from '../../i18n';

// The project's test environment, under its checks on the Repository tab:
// the image the install commands are built into (tasks/test_env.py), how its
// build went, and the batches of commands the agents ran in it. This is
// where a build that failed is read, with the end of its log, and where a
// batch that still runs is seen and stopped: every container of the
// environment belongs to a batch listed here, and one whose task is closed
// is removed by the hub.

const LIVE = new Set(['queued', 'building', 'running']);
const STATE_CLS = {
  ready: 'bg-green-100 text-green-700',
  building: 'bg-blue-100 text-blue-700',
  failed: 'bg-red-100 text-red-700',
  none: 'bg-gray-100 text-gray-600',
};
const JOB_CLS = {
  queued: 'bg-blue-100 text-blue-700',
  building: 'bg-blue-100 text-blue-700',
  running: 'bg-blue-100 text-blue-700',
  done: 'bg-green-100 text-green-700',
  failed: 'bg-red-100 text-red-700',
  stopped: 'bg-gray-100 text-gray-600',
};
const when = (value) => (value ? new Date(value).toLocaleString() : '');

export default function TestEnvCard({ project }) {
  const { t } = useI18n();
  const [env, setEnv] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [showLog, setShowLog] = useState(false);
  const live = useRef(true);

  const load = useCallback(() => getProjectTestEnv(project.id)
    .then(({ data }) => { if (live.current) setEnv(data); })
    .catch(() => {}), [project.id]);

  useEffect(() => {
    live.current = true;
    load();
    return () => { live.current = false; };
  }, [load]);

  // While a build or a batch goes, the card follows it.
  const moving = env?.state === 'building' || (env?.jobs || []).some((j) => LIVE.has(j.state));
  useEffect(() => {
    if (!moving) return undefined;
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, [moving, load]);

  const act = async (name, call) => {
    setBusy(name);
    setError('');
    try {
      await call();
    } catch (e) {
      setError(e.response?.data?.detail || e.message);
    } finally {
      setBusy('');
      load();
    }
  };

  if (!env) return null;
  const state = STATE_CLS[env.state] ? env.state : 'none';
  const canBuild = env.has_setup && env.docker && state !== 'building';
  const jobs = env.jobs || [];
  // A container no listed batch accounts for: shown, so that nothing of the
  // environment runs unseen.
  const known = new Set(jobs.map((j) => j.container).filter(Boolean));
  const stray = (env.containers || []).filter((c) => !known.has(c.name));

  return (
    <div data-testid="project-test-env" className="bg-white rounded-xl border border-gray-200 p-5 space-y-3">
      <div className="flex items-center gap-3 flex-wrap">
        <h3 className="text-sm font-semibold text-gray-700 flex-1 min-w-0">
          <Boxes className="w-4 h-4 inline mr-1.5 text-gray-500" />
          {t('projectDetails.testEnv.title')}
          <span className={`ml-2 px-1.5 py-0.5 rounded text-[10px] font-medium align-middle ${STATE_CLS[state]}`} data-testid="test-env-state">
            {state === 'building' && <Loader className="w-3 h-3 inline mr-1 animate-spin" />}
            {t(`projectDetails.testEnv.states.${state}`)}
          </span>
        </h3>
        {canBuild && (
          <button
            type="button"
            onClick={() => act('build', () => buildProjectTestEnv(project.id, state === 'ready'))}
            disabled={Boolean(busy)}
            data-testid="test-env-build"
            className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-50"
          >
            <Hammer className="w-3.5 h-3.5" />
            {t(state === 'ready' ? 'projectDetails.testEnv.rebuild' : 'projectDetails.testEnv.build')}
          </button>
        )}
        {(env.images || []).length > 0 && state !== 'building' && (
          <button
            type="button"
            onClick={() => { if (window.confirm(t('projectDetails.testEnv.confirmRemove'))) act('remove', () => removeProjectTestEnv(project.id)); }}
            disabled={Boolean(busy)}
            data-testid="test-env-remove"
            className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-gray-300 text-red-600 hover:bg-red-50 disabled:opacity-50"
          >
            <Trash2 className="w-3.5 h-3.5" /> {t('projectDetails.testEnv.remove')}
          </button>
        )}
      </div>
      <p className="text-xs text-gray-500">
        {!env.has_setup ? t('projectDetails.testEnv.noSetup')
          : !env.docker ? t('projectDetails.testEnv.noDocker')
            : t('projectDetails.testEnv.hint')}
      </p>

      {env.image && (
        <div className="text-xs text-gray-600 flex flex-wrap gap-x-4 gap-y-1">
          <span><span className="text-gray-400">{t('projectDetails.testEnv.image')}</span> <code className="font-mono">{env.image}</code></span>
          {env.built_at && state === 'ready' && <span><span className="text-gray-400">{t('projectDetails.testEnv.builtAt')}</span> {when(env.built_at)}</span>}
          {env.last_used_at && <span><span className="text-gray-400">{t('projectDetails.testEnv.usedAt')}</span> {when(env.last_used_at)}</span>}
        </div>
      )}

      {state === 'failed' && env.error && (
        <div className="p-3 rounded-lg bg-red-50 text-red-700 text-xs whitespace-pre-wrap break-words" data-testid="test-env-error">
          {env.error}
        </div>
      )}
      {error && <div className="p-3 rounded-lg bg-red-50 text-red-700 text-xs">{error}</div>}
      {env.log && (
        <div>
          <button type="button" onClick={() => setShowLog((on) => !on)} className="text-[11px] text-indigo-600 hover:underline" data-testid="test-env-log-toggle">
            {t(showLog ? 'projectDetails.testEnv.hideLog' : 'projectDetails.testEnv.showLog')}
          </button>
          {showLog && (
            <pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-gray-900 text-gray-100 text-[11px] leading-relaxed p-3 whitespace-pre-wrap break-words" data-testid="test-env-log">{env.log}</pre>
          )}
        </div>
      )}

      {jobs.length > 0 && (
        <div className="space-y-1">
          <div className="text-xs font-medium text-gray-600">{t('projectDetails.testEnv.jobs')}</div>
          <ul className="divide-y divide-gray-100 border border-gray-200 rounded-lg" data-testid="test-env-jobs">
            {jobs.map((job) => (
              <li key={job.id} className="px-3 py-2 text-xs text-gray-700 flex items-center gap-2 flex-wrap">
                <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${JOB_CLS[job.state] || JOB_CLS.stopped}`}>
                  {t(`projectDetails.testEnv.jobStates.${JOB_CLS[job.state] ? job.state : 'stopped'}`)}
                </span>
                <Link to={`/tasks/${job.task_id}`} className="font-medium text-indigo-600 hover:underline truncate max-w-[18rem]" title={job.task_title || ''}>
                  {job.task_key || job.task_title || job.task_id}
                </Link>
                {job.agent_id && <span className="text-gray-500">{job.agent_id}</span>}
                <span className="text-gray-400">{t('projectDetails.testEnv.commandsDone', { done: job.done, count: job.commands })}</span>
                <span className="text-gray-400">{when(job.started_at)}</span>
                {job.container && <code className="font-mono text-[10px] text-gray-400 truncate">{job.container}</code>}
                {job.error && <span className="basis-full text-red-600 whitespace-pre-wrap break-words">{job.error.split('\n')[0]}</span>}
                {LIVE.has(job.state) && (
                  <button
                    type="button"
                    onClick={() => act(`stop-${job.id}`, () => stopProjectTestEnvJob(project.id, job.id))}
                    disabled={Boolean(busy)}
                    data-testid="test-env-stop"
                    className="ml-auto inline-flex items-center gap-1 px-2 py-1 rounded border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                  >
                    <Square className="w-3 h-3" /> {t('projectDetails.testEnv.stop')}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {stray.length > 0 && (
        <p className="text-xs text-amber-700" data-testid="test-env-stray">
          {t('projectDetails.testEnv.stray', { names: stray.map((c) => c.name).join(', ') })}
        </p>
      )}
    </div>
  );
}
