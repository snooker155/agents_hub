import React, { useEffect, useMemo, useState } from 'react';
import {
  Target, Pencil, Trash2, Loader, Play, CheckCircle2, XCircle, AlertTriangle,
  ChevronDown, ChevronRight, Plus, X,
} from 'lucide-react';
import { getModelsCatalog } from '../../api';
import {
  getTaskOutcome, setTaskOutcome, deleteTaskOutcome, gradeTaskOutcome, setTaskUseAgentOutcome,
} from '../../api/outcomes';
import { useI18n } from '../../i18n';
import { InfoHint } from '../PageLayout';

/**
 * TaskOutcomeCard: the task's definition of done (tasks/outcome.py).
 *
 * An outcome is a markdown rubric an independent model grades every finished
 * agent run against, criterion by criterion. Unmet criteria go back to the
 * same agent for another attempt, up to the outcome's limit, after which the
 * task is blocked for a person. The card shows the rubric, lists every
 * grading newest first with its per-criterion feedback, and grades the latest
 * run on request. The rubric, its attempt limit, grader model and pass
 * threshold are set and edited in a modal (OutcomeModal), so the card keeps
 * its size on the task page whether or not it is being edited.
 * Without an outcome it stays a one-line affordance. A checkbox, off by
 * default, lets the task use its assigned agent's own default criterion when
 * it has no rubric of its own; the agent never adds it by itself.
 */

const DEFAULT_MAX_ITERATIONS = 3;

const graderRef = (g) => {
  if (!g) return '';
  if (typeof g === 'string') return g;
  return g.model ? `${g.provider ? `${g.provider}/` : ''}${g.model}` : '';
};

const formFrom = (outcome) => ({
  rubric: outcome?.rubric || '',
  max_iterations: outcome?.max_iterations ?? DEFAULT_MAX_ITERATIONS,
  grader: graderRef(outcome?.grader),
  threshold: outcome?.threshold ?? '',
});

const isAttempt = (ev) => (ev?.trigger || 'run') === 'run';

function UseAgentToggle({ checked, busy, onToggle, agentId, hasAgent, agentRubric, ownRubric, t }) {
  let note = '';
  if (checked && ownRubric) note = t('outcomes.useAgentOwnWins');
  else if (!hasAgent) note = t('outcomes.useAgentNoAgent');
  else if (!agentRubric) note = t('outcomes.useAgentNoDefault', { agent: agentId });
  return (
    <div className="flex items-center gap-2 flex-wrap" data-testid="use-agent-outcome">
      <label className="inline-flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
        <input
          type="checkbox"
          checked={checked}
          disabled={busy}
          onChange={(e) => onToggle(e.target.checked)}
          className="rounded border-gray-300"
        />
        {agentId ? t('outcomes.useAgentNamed', { agent: agentId }) : t('outcomes.useAgent')}
      </label>
      {note && <span className="text-xs text-gray-500">{note}</span>}
    </div>
  );
}

function StatusBadge({ evaluation, t }) {
  if (!evaluation) return null;
  if (evaluation.error) {
    return (
      <span className="inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800">
        <AlertTriangle className="w-3 h-3" /> {t('outcomes.graderError')}
      </span>
    );
  }
  return evaluation.passed ? (
    <span className="inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-full bg-green-100 text-green-700">
      <CheckCircle2 className="w-3 h-3" /> {t('outcomes.met')}
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-full bg-red-100 text-red-700">
      <XCircle className="w-3 h-3" /> {t('outcomes.notMet')}
    </span>
  );
}

function EvaluationRow({ evaluation, defaultOpen, t }) {
  const [open, setOpen] = useState(defaultOpen);
  const Chevron = open ? ChevronDown : ChevronRight;
  const score = Math.round((Number(evaluation.score) || 0) * 100);
  const model = graderRef(evaluation.grader);
  // Which model graded and when, where the cost used to be: what a reader
  // compares between attempts.
  const when = evaluation.graded_at
    ? new Date(evaluation.graded_at).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })
    : '';
  const gradedBy = [model, when].filter(Boolean).join(' · ');
  return (
    <li className="border border-gray-200 rounded-lg overflow-hidden" data-testid="outcome-evaluation">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-gray-50"
      >
        <Chevron className="w-4 h-4 text-gray-400 shrink-0" />
        <span className="text-sm font-semibold text-gray-900 shrink-0">
          {t('outcomes.iteration', { n: evaluation.iteration })}
        </span>
        <StatusBadge evaluation={evaluation} t={t} />
        {!evaluation.error && (
          <span className="text-xs font-semibold text-gray-700">{t('outcomes.score', { score })}</span>
        )}
        {!isAttempt(evaluation) && (
          <span className="text-xs text-gray-500">{t('outcomes.manual')}</span>
        )}
        {gradedBy && (
          <span className="ml-auto text-xs text-gray-400 truncate min-w-0" data-testid="outcome-graded-by">{gradedBy}</span>
        )}
      </button>
      {open && (
        <div className="px-4 py-3 border-t border-gray-100 bg-gray-50 space-y-2">
          {evaluation.error && (
            <p className="text-sm text-amber-800">{evaluation.error}</p>
          )}
          {(evaluation.criteria || []).length > 0 && (
            <ul className="space-y-1.5">
              {evaluation.criteria.map((c) => (
                <li key={c.name} className="flex items-start gap-2 text-sm" data-testid="outcome-criterion">
                  {c.passed
                    ? <CheckCircle2 className="w-4 h-4 text-green-600 shrink-0 mt-0.5" />
                    : <XCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />}
                  <div className="min-w-0">
                    <span className="font-medium text-gray-900">{c.name}</span>
                    <span className="ml-2 text-xs text-gray-500">
                      {t('outcomes.score', { score: Math.round((Number(c.score) || 0) * 100) })}
                    </span>
                    {c.feedback && (
                      <p className="text-gray-700 whitespace-pre-wrap">{c.feedback}</p>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {evaluation.feedback && !evaluation.error && (
            <p className="text-sm text-gray-700">
              <span className="font-semibold">{t('outcomes.overall')}:</span> {evaluation.feedback}
            </p>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * The window that sets or edits a task's outcome: the rubric, how many
 * attempts it allows, which model grades and the pass threshold. Escape and
 * the backdrop's close button leave it without saving.
 */
function OutcomeModal({ form, setForm, graderOptions, busy, error, canRemove, onSave, onRemove, onClose, t }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-4 z-50">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="outcome-modal-title"
        data-testid="outcome-modal"
        className="bg-white rounded-lg max-w-2xl w-full max-h-full overflow-y-auto p-6 phone:p-4 shadow-xl"
      >
        <div className="flex items-center justify-between mb-4">
          <h3 id="outcome-modal-title" className="text-lg font-bold text-gray-800 inline-flex items-center gap-2">
            <Target className="w-5 h-5 text-indigo-600" /> {t('outcomes.title')}
          </h3>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-600" aria-label={t('outcomes.close')}>
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="space-y-3">
        <div>
          <label htmlFor="outcome-rubric" className="block text-xs font-semibold text-gray-600 mb-1">
            {t('outcomes.rubric')}
          </label>
          <textarea
            id="outcome-rubric"
            value={form.rubric}
            onChange={(e) => setForm({ ...form, rubric: e.target.value })}
            rows={6}
            placeholder={t('outcomes.rubricPlaceholder')}
            className="w-full text-sm font-mono border border-gray-300 rounded-lg px-3 py-2"
          />
          <p className="text-xs text-gray-500 mt-1">{t('outcomes.rubricHint')}</p>
        </div>
        {/* The grader's name is long, so it has a row of its own; the two
            numbers share the next one. */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="sm:col-span-2">
            <label htmlFor="outcome-grader" className="block text-xs font-semibold text-gray-600 mb-1">
              {t('outcomes.grader')}
            </label>
            <select
              id="outcome-grader"
              value={form.grader}
              onChange={(e) => setForm({ ...form, grader: e.target.value })}
              className="w-full text-sm border border-gray-300 rounded-lg px-3 py-2"
            >
              <option value="">{t('outcomes.graderDefault')}</option>
              {graderOptions.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="outcome-max" className="block text-xs font-semibold text-gray-600 mb-1">
              {t('outcomes.maxIterations')}
            </label>
            <input
              id="outcome-max"
              type="number" min={1} max={10}
              value={form.max_iterations}
              onChange={(e) => setForm({ ...form, max_iterations: e.target.value })}
              className="w-full text-sm border border-gray-300 rounded-lg px-3 py-2"
            />
          </div>
          <div>
            {/* The hint waits behind the ⓘ, outside the label so opening it
                does not focus the field. */}
            {/* As tall as the other fields' labels (h-4): the ⓘ button is
                taller and would push this field's input down. */}
            <div className="flex items-center gap-1 mb-1 h-4">
              <label htmlFor="outcome-threshold" className="text-xs font-semibold text-gray-600">
                {t('outcomes.threshold')}
              </label>
              <InfoHint text={t('outcomes.thresholdHint')} label={t('outcomes.thresholdAbout')} align="right" />
              <span className="text-xs text-gray-400">{t('outcomes.thresholdOptional')}</span>
            </div>
            <input
              id="outcome-threshold"
              type="number" min={0} max={1} step="0.05"
              value={form.threshold}
              placeholder={t('outcomes.thresholdAll')}
              onChange={(e) => setForm({ ...form, threshold: e.target.value })}
              className="w-full text-sm border border-gray-300 rounded-lg px-3 py-2"
            />
          </div>
        </div>
        </div>
        {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
        <div className="mt-5 flex items-center gap-2 flex-wrap">
          {canRemove && (
            <button
              type="button"
              onClick={onRemove}
              disabled={!!busy}
              className="inline-flex items-center gap-1 px-3 py-2 rounded-lg text-sm text-red-700 hover:bg-red-50 disabled:opacity-50"
            >
              <Trash2 className="w-3.5 h-3.5" /> {t('outcomes.remove')}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="ml-auto px-4 py-2 rounded-lg border border-gray-300 text-sm text-gray-700 hover:bg-gray-50"
          >
            {t('outcomes.cancel')}
          </button>
          <button
            type="button"
            onClick={onSave}
            disabled={!!busy}
            className="inline-flex items-center gap-1 px-4 py-2 rounded-lg bg-indigo-600 text-white text-sm font-semibold hover:bg-indigo-700 disabled:opacity-50"
          >
            {busy === 'save' && <Loader className="w-3.5 h-3.5 animate-spin" />}
            {busy === 'save' ? t('outcomes.saving') : t('outcomes.save')}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function TaskOutcomeCard({ task, onChanged }) {
  const { t } = useI18n();
  const taskId = task?.id;
  const [outcome, setOutcome] = useState(task?.outcome || null);
  const [evaluations, setEvaluations] = useState(task?.outcome_evaluations || []);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState(formFrom(task?.outcome));
  const [models, setModels] = useState([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  // What the server says about the assigned agent's default criterion.
  const [agentInfo, setAgentInfo] = useState(null);
  const [useAgent, setUseAgent] = useState(!!task?.use_agent_outcome);
  const agentKey = task?.executor?.kind === 'agent' && task.executor.id
    ? task.executor.id
    : (task?.assigned_agent_type || task?.container_agent || '');
  const taskUseAgent = !!task?.use_agent_outcome;
  const [syncedUse, setSyncedUse] = useState(taskUseAgent);
  if (syncedUse !== taskUseAgent) {
    setSyncedUse(taskUseAgent);
    setUseAgent(taskUseAgent);
  }

  useEffect(() => {
    if (!taskId) return undefined;
    let cancelled = false;
    getTaskOutcome(taskId)
      .then(({ data }) => { if (!cancelled) setAgentInfo(data || null); })
      .catch(() => { /* the checkbox still works without the agent's rubric */ });
    return () => { cancelled = true; };
  }, [taskId, agentKey, taskUseAgent]);

  // The page refetches the task after every change and on live updates; follow
  // it. The form keeps its own copy, so a refresh never wipes what is being typed.
  const taskOutcomeKey = JSON.stringify(task?.outcome || null);
  const taskEvalsKey = JSON.stringify(task?.outcome_evaluations || []);
  // Adjusted during render: the local copies restart from the task whenever
  // its outcome or evaluations change.
  const taskKey = `${taskOutcomeKey}|${taskEvalsKey}`;
  const [syncedKey, setSyncedKey] = useState(taskKey);
  if (syncedKey !== taskKey) {
    setSyncedKey(taskKey);
    setOutcome(task?.outcome || null);
    setEvaluations(task?.outcome_evaluations || []);
  }

  useEffect(() => {
    if (!editing || models.length) return;
    getModelsCatalog()
      .then(({ data }) => {
        const providers = data?.providers || {};
        setModels(Object.entries(providers).flatMap(([provider, entry]) => (
          (entry?.models || []).filter((m) => m.enabled).map((m) => `${provider}/${m.id}`)
        )));
      })
      .catch(() => { /* the default grader stays available without a catalogue */ });
  }, [editing, models.length]);

  const newestFirst = useMemo(() => [...evaluations].reverse(), [evaluations]);
  const agentRubric = agentInfo?.agent_outcome || null;
  const agentId = agentInfo?.agent_id || agentKey || '';
  // The own rubric always wins; the agent's applies only when ticked.
  const effective = outcome || (useAgent ? agentRubric : null);
  const fromAgent = !outcome && !!effective;
  const attempts = evaluations.filter(isAttempt).length;
  const latest = evaluations.length ? evaluations[evaluations.length - 1] : null;

  const apply = (data) => {
    setOutcome(data?.outcome || null);
    setEvaluations(data?.evaluations || []);
    if (onChanged) onChanged();
  };

  const toggleUseAgent = async (enabled) => {
    setBusy('useAgent'); setError('');
    setUseAgent(enabled);
    try {
      const { data } = await setTaskUseAgentOutcome(taskId, enabled);
      setAgentInfo(data || null);
      setUseAgent(!!data?.use_agent_outcome);
      if (onChanged) onChanged();
    } catch (e) {
      setUseAgent(!enabled);
      setError(e?.response?.data?.detail || t('outcomes.saveFailed'));
    } finally {
      setBusy('');
    }
  };

  const toggle = (
    <UseAgentToggle
      checked={useAgent}
      busy={busy === 'useAgent'}
      onToggle={toggleUseAgent}
      agentId={agentId}
      hasAgent={!!agentKey}
      agentRubric={agentRubric}
      ownRubric={!!outcome}
      t={t}
    />
  );

  const startEdit = () => {
    setForm(formFrom(outcome));
    setError('');
    setEditing(true);
  };

  const save = async () => {
    if (!form.rubric.trim()) {
      setError(t('outcomes.rubricRequired'));
      return;
    }
    setBusy('save'); setError('');
    try {
      const { data } = await setTaskOutcome(taskId, {
        rubric: form.rubric,
        max_iterations: Number(form.max_iterations) || DEFAULT_MAX_ITERATIONS,
        grader: form.grader || null,
        threshold: form.threshold === '' || form.threshold === null ? null : Number(form.threshold),
      });
      setEditing(false);
      apply(data);
    } catch (e) {
      setError(e?.response?.data?.detail || t('outcomes.saveFailed'));
    } finally {
      setBusy('');
    }
  };

  const remove = async () => {
    if (!window.confirm(t('outcomes.removeConfirm'))) return;
    setBusy('remove'); setError('');
    try {
      const { data } = await deleteTaskOutcome(taskId);
      setEditing(false);
      apply(data);
    } catch (e) {
      setError(e?.response?.data?.detail || t('outcomes.removeFailed'));
    } finally {
      setBusy('');
    }
  };

  const gradeNow = async () => {
    setBusy('grade'); setError('');
    try {
      const { data } = await gradeTaskOutcome(taskId);
      apply(data);
    } catch (e) {
      setError(e?.response?.data?.detail || t('outcomes.gradeFailed'));
    } finally {
      setBusy('');
    }
  };

  if (!task) return null;

  const closeEditor = () => { setEditing(false); setError(''); };
  const graderOptions = form.grader && !models.includes(form.grader) ? [form.grader, ...models] : models;
  // The form is a window over the page; a refusal to save or to remove shows
  // in it, the card under it stays as it was.
  const editor = editing && (
    <OutcomeModal
      form={form}
      setForm={setForm}
      graderOptions={graderOptions}
      busy={busy}
      error={error}
      canRemove={!!outcome}
      onSave={save}
      onRemove={remove}
      onClose={closeEditor}
      t={t}
    />
  );

  if (!effective) {
    return (
      <div className="bg-white shadow-sm border border-gray-200 rounded-xl px-4 py-3 mb-6 flex items-center gap-3 phone:gap-y-1 flex-wrap">
        <Target className="w-4 h-4 text-gray-400 shrink-0" />
        <span className="text-sm font-semibold text-gray-800 inline-flex items-center gap-1">
          {t('outcomes.title')}
          <InfoHint text={t('outcomes.noneHint')} label={t('outcomes.about')} className="font-normal" />
        </span>
        <button
          type="button"
          onClick={startEdit}
          title={t('outcomes.add')}
          className="ml-auto inline-flex items-center gap-1 px-3 py-1.5 phone:px-2 rounded-lg border border-gray-300 text-sm text-gray-700 hover:bg-gray-50"
        >
          <Plus className="w-3.5 h-3.5" /> <span className="phone:hidden">{t('outcomes.add')}</span>
        </button>
        <div className="w-full">{toggle}</div>
        {error && !editing && <p className="w-full text-sm text-red-600">{error}</p>}
        {editor}
      </div>
    );
  }

  return (
    <div className="bg-white shadow-sm border border-gray-200 rounded-xl p-5 phone:p-4 mb-6" data-testid="task-outcome-card">
      <div className="flex items-center gap-3 flex-wrap">
        <Target className="w-4 h-4 text-indigo-600 shrink-0" />
        <h3 className="text-sm font-bold text-gray-900">{t('outcomes.title')}</h3>
        {effective && (
          <span className="text-xs text-gray-500">
            {[
              latest?.criteria?.length > 0 && t('outcomes.criteria', { count: latest.criteria.length }),
              t('outcomes.attempts', { used: attempts, max: effective.max_iterations }),
              effective.threshold !== null && effective.threshold !== undefined
                ? t('outcomes.thresholdLabel', { value: effective.threshold })
                : t('outcomes.thresholdAll'),
            ].filter(Boolean).join(' · ')}
          </span>
        )}
        <StatusBadge evaluation={latest} t={t} />
        {effective && (
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              onClick={gradeNow}
              disabled={!!busy}
              title={t('outcomes.gradeNowHint')}
              className="inline-flex items-center gap-1 px-3 py-1.5 phone:px-2 rounded-lg bg-indigo-600 text-white text-sm font-semibold hover:bg-indigo-700 disabled:opacity-50"
            >
              {busy === 'grade' ? <Loader className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
              <span className="phone:hidden">{busy === 'grade' ? t('outcomes.grading') : t('outcomes.gradeNow')}</span>
            </button>
            <button
              type="button"
              onClick={startEdit}
              title={fromAgent ? t('outcomes.add') : t('outcomes.edit')}
              className="inline-flex items-center gap-1 px-3 py-1.5 phone:px-2 rounded-lg border border-gray-300 text-sm text-gray-700 hover:bg-gray-50"
            >
              {fromAgent ? <Plus className="w-3.5 h-3.5" /> : <Pencil className="w-3.5 h-3.5" />}
              <span className="phone:hidden">{fromAgent ? t('outcomes.add') : t('outcomes.edit')}</span>
            </button>
          </div>
        )}
      </div>

      <div className="mt-3">
        {fromAgent && (
          <p className="text-xs text-gray-500 mb-1" data-testid="agent-outcome-note">
            {t('outcomes.agentCriterionNote', { agent: agentId })}
          </p>
        )}
        {effective?.rubric && (
          <pre className="text-xs text-gray-700 whitespace-pre-wrap bg-gray-50 border border-gray-200 rounded-lg p-3 max-h-40 overflow-auto">
            {effective.rubric}
          </pre>
        )}
        {newestFirst.length === 0 ? (
          <p className="text-sm text-gray-500 mt-3">{t('outcomes.noEvaluations')}</p>
        ) : (
          <>
            <h4 className="text-xs font-bold uppercase tracking-wide text-gray-500 mt-4 mb-2">
              {t('outcomes.evaluations')}
            </h4>
            <ul className="space-y-2">
              {newestFirst.map((ev, i) => (
                <EvaluationRow
                  key={`${ev.iteration}-${ev.graded_at || i}`}
                  evaluation={ev}
                  defaultOpen={false}
                  t={t}
                />
              ))}
            </ul>
          </>
        )}
      </div>
      <div className="mt-3 pt-3 border-t border-gray-100">{toggle}</div>
      {error && !editing && <p className="mt-3 text-sm text-red-600">{error}</p>}
      {editor}
    </div>
  );
}
