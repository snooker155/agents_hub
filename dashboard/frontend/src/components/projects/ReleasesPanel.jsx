import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import PageLoader from '../PageLoader';
import {
  Rocket, Loader, Settings, Hammer, ExternalLink, Copy, Undo2, Square, Play, Terminal, Trash2,
  AlertTriangle, CheckCircle, History, Crown, RefreshCw, X, ListChecks,
} from 'lucide-react';

import {
  getReleases, configureReleases, getReleaseRefs, createRelease, startReleasePreview,
  stopReleasePreview, removeRelease, getReleaseLogs, getReleasePlan, switchRelease,
} from '../../api/system';
import ConfirmModal from '../ConfirmModal';
import SearchSelect from '../SearchSelect';
import { useI18n } from '../../i18n';
import { useToast, errorDetail } from '../toast';

/*
 * The Deploy tab of the system workspace's project (docs/releases.md):
 * versions of the hub itself. A version is built from a branch of the copy,
 * runs as a preview on a subdomain of its own, and becomes the primary with
 * a button; rolling back is the same button on an earlier version (or on the
 * base installation docker compose started).
 *
 * A switch replaces the hub this page talks to. So while one is in
 * progress the poll is allowed to fail: the page says the hub is being
 * replaced and keeps asking until the new one answers, then shows how the
 * switch ended.
 */

const POLL_ACTIVE_MS = 2500;
const POLL_IDLE_MS = 10000;
const BASE = 'base';

// The two ways a preview opens (docs/releases.md, "The first setup of a
// preview"): as a hub already set up, or on the first setup, as a new
// installation does. The one a person built with last is offered next time.
const FIRST_RUN_MODES = ['skip', 'setup'];
const FIRST_RUN_KEY = 'releases_preview_first_run';
const readFirstRun = () => {
  try {
    const kept = localStorage.getItem(FIRST_RUN_KEY);
    return FIRST_RUN_MODES.includes(kept) ? kept : 'skip';
  } catch { return 'skip'; }
};

const STATUS_STYLE = {
  primary: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  preview: 'bg-green-50 text-green-700 border-green-200',
  starting: 'bg-amber-50 text-amber-700 border-amber-200',
  building: 'bg-amber-50 text-amber-700 border-amber-200',
  built: 'bg-gray-50 text-gray-600 border-gray-200',
  unhealthy: 'bg-orange-50 text-orange-700 border-orange-200',
  failed: 'bg-red-50 text-red-700 border-red-200',
  stopped: 'bg-gray-50 text-gray-500 border-gray-200',
};

// The reasons no version can be made primary that the page says in its own
// language (`switch_blocked_code` of GET /api/system/releases; releases/models.py
// BaseInfo.reason_code). Any other comes as the server's sentence.
const BLOCKED_REASONS = ['host', 'preview', 'off', 'no_socket', 'not_compose', 'ha_service', 'no_frontend'];

const field = 'w-full border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm focus:outline-none';
const label = 'block text-[11px] font-semibold text-gray-500 uppercase tracking-wider mb-1';
const ghost = 'inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-gray-200 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-50';
const solid = 'inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700 disabled:opacity-50';
// The one button a version starts from: as tall as the field beside it.
const build = 'inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-indigo-600 text-white text-sm font-semibold hover:bg-indigo-700 disabled:opacity-50';

function StatusPill({ status, t }) {
  const busy = status === 'building' || status === 'starting';
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium border ${STATUS_STYLE[status] || STATUS_STYLE.stopped}`}>
      {busy ? <Loader className="w-3 h-3 animate-spin" /> : null}
      {t(`releases.status.${status}`)}
    </span>
  );
}

function fmtDate(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch {
    return iso;
  }
}

function ConfigForm({ config, enabled, busy, onSave, t }) {
  // Remounted (by its key) when the saved configuration changes, so the form
  // starts from what is saved without an effect copying props into state.
  const [form, setForm] = useState(config);
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const tlsOn = form.tls !== 'off';
  return (
    <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
      <div className="text-sm font-semibold text-gray-900">{t('releases.config.title')}</div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div className="md:col-span-2">
          <label className={label} htmlFor="rel-domain">{t('releases.config.domain')}</label>
          <input id="rel-domain" className={`${field} font-mono`} value={form.domain || ''} placeholder="hub.example.com"
            onChange={(e) => set('domain', e.target.value)} />
          <p className="text-xs text-gray-500 mt-1">{t('releases.config.domainHint')}</p>
        </div>
        <div className="md:col-span-2">
          <label className={label} htmlFor="rel-tls">{t('releases.config.tls')}</label>
          <select id="rel-tls" className={field} value={form.tls || 'off'} onChange={(e) => set('tls', e.target.value)}>
            <option value="off">{t('releases.config.tlsOff')}</option>
            <option value="auto">{t('releases.config.tlsAuto')}</option>
            <option value="internal">{t('releases.config.tlsInternal')}</option>
          </select>
        </div>
        <div>
          <label className={label} htmlFor="rel-http">{t('releases.config.httpPort')}</label>
          <input id="rel-http" className={field} type="number" min="1" max="65535" value={form.http_port ?? 80}
            onChange={(e) => set('http_port', Number(e.target.value))} />
        </div>
        {tlsOn && (
          <div>
            <label className={label} htmlFor="rel-https">{t('releases.config.httpsPort')}</label>
            <input id="rel-https" className={field} type="number" min="1" max="65535" value={form.https_port ?? 443}
              onChange={(e) => set('https_port', Number(e.target.value))} />
          </div>
        )}
        {form.tls === 'auto' && (
          <div className="md:col-span-2">
            <label className={label} htmlFor="rel-email">{t('releases.config.acmeEmail')}</label>
            <input id="rel-email" className={field} type="email" value={form.acme_email || ''}
              onChange={(e) => set('acme_email', e.target.value)} />
          </div>
        )}
        <label className="md:col-span-2 flex items-start gap-2 text-sm text-gray-700">
          <input type="checkbox" className="mt-0.5" checked={form.preview_auth !== false}
            onChange={(e) => set('preview_auth', e.target.checked)} />
          <span>{t('releases.config.previewAuth')}<span className="block text-xs text-gray-500">{t('releases.config.previewAuthHint')}</span></span>
        </label>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        {enabled && (
          <button type="button" className={ghost} disabled={busy} onClick={() => onSave({ ...form, enabled: false }, 'disabled')}>
            {t('releases.config.disable')}
          </button>
        )}
        <button type="button" className={solid} disabled={busy || !String(form.domain || '').trim()}
          onClick={() => onSave({ ...form, enabled: true }, 'saved')}>
          {busy ? <Loader className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle className="w-3.5 h-3.5" />}
          {enabled ? t('releases.config.save') : t('releases.config.enable')}
        </button>
      </div>
    </div>
  );
}

function LogsPane({ release, onClose, t }) {
  const [source, setSource] = useState(release.status === 'failed' || release.status === 'building' ? 'build' : 'backend');
  const [text, setText] = useState('');
  const boxRef = useRef(null);
  const load = useCallback(() => getReleaseLogs(release.id, source, 400)
    .then((res) => setText(res.data?.text || ''))
    .catch(() => setText('')), [release.id, source]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, [load]);
  useEffect(() => {
    if (boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight;
  }, [text]);
  return (
    <div className="bg-white rounded-xl border border-gray-200 p-4">
      <div className="flex flex-wrap items-center gap-2 mb-2">
        <Terminal className="w-4 h-4 text-gray-400" />
        <span className="text-sm font-semibold text-gray-900">{t('releases.logs.title', { name: release.label })}</span>
        <div className="ml-auto flex items-center gap-1">
          {['build', 'backend', 'web'].map((s) => (
            <button key={s} type="button" onClick={() => setSource(s)}
              className={`px-2 py-1 rounded-md text-xs ${source === s ? 'bg-indigo-50 text-indigo-700' : 'text-gray-500 hover:bg-gray-50'}`}>
              {t(`releases.logs.${s}`)}
            </button>
          ))}
          <button type="button" onClick={onClose} aria-label={t('releases.logs.close')} title={t('releases.logs.close')}
            className="ml-1 text-gray-400 hover:text-gray-600"><X className="w-4 h-4" /></button>
        </div>
      </div>
      <pre ref={boxRef} className="bg-gray-900 text-gray-100 text-xs rounded-lg p-3 overflow-auto whitespace-pre-wrap break-all" style={{ height: 320 }}>
        {text || t('releases.logs.empty')}
      </pre>
    </div>
  );
}

function OperationBanner({ op, nameOf, unreachable, onDismiss, t }) {
  const [showLog, setShowLog] = useState(false);
  if (!op) return null;
  const name = nameOf(op.target);
  const active = op.state === 'pending' || op.state === 'running';
  const tone = active ? 'border-amber-200 bg-amber-50'
    : op.state === 'done' ? 'border-green-200 bg-green-50' : 'border-red-200 bg-red-50';
  return (
    <div className={`rounded-xl border p-4 ${tone}`} role="status" aria-live="polite">
      <div className="flex items-start gap-2">
        {active ? <Loader className="w-4 h-4 mt-0.5 animate-spin text-amber-600" />
          : op.state === 'done' ? <CheckCircle className="w-4 h-4 mt-0.5 text-green-600" />
            : <AlertTriangle className="w-4 h-4 mt-0.5 text-red-600" />}
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-gray-900">
            {active && t(`releases.operation.${op.kind === 'rollback' ? 'rollback' : 'promote'}`, { name })}
            {op.state === 'done' && t('releases.operation.done', { name })}
            {op.state === 'rolled_back' && t('releases.operation.rolledBack', { name })}
            {op.state === 'failed' && t('releases.operation.failed', { name })}
          </div>
          {active && unreachable && <p className="text-xs text-amber-800 mt-1">{t('releases.operation.unreachable')}</p>}
          {!active && op.error && <p className="text-xs text-red-700 mt-1 break-words">{op.error}</p>}
          <ol className="mt-2 space-y-0.5 text-xs text-gray-600">
            {(op.steps || []).slice(active ? -6 : -12).map((s) => (
              <li key={`${s.at}-${s.text}`} className="flex gap-2"><span className="text-gray-400 shrink-0">{fmtDate(s.at)}</span><span className="break-words">{s.text}</span></li>
            ))}
          </ol>
          {!active && op.error_log && (
            <div className="mt-2">
              <button type="button" className="text-xs text-red-700 underline" onClick={() => setShowLog((v) => !v)}>{t('releases.operation.log')}</button>
              {showLog && <pre className="mt-1 bg-gray-900 text-gray-100 text-xs rounded-lg p-3 overflow-auto whitespace-pre-wrap break-all max-h-64">{op.error_log}</pre>}
            </div>
          )}
        </div>
        {!active && (
          <div className="flex items-center gap-2 shrink-0">
            {op.state === 'done' && (
              <button type="button" className={ghost} onClick={() => window.location.reload()}>
                <RefreshCw className="w-3.5 h-3.5" /> {t('releases.operation.reload')}
              </button>
            )}
            <button type="button" onClick={onDismiss} aria-label={t('releases.operation.dismiss')} title={t('releases.operation.dismiss')}
              className="text-gray-400 hover:text-gray-600"><X className="w-4 h-4" /></button>
          </div>
        )}
      </div>
    </div>
  );
}

export default function ReleasesPanel() {
  const { t } = useI18n();
  const toast = useToast();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [unreachable, setUnreachable] = useState(false);
  const [refs, setRefs] = useState([]);
  const [ref, setRef] = useState('');
  const [firstRun, setFirstRunMode] = useState(readFirstRun);
  const setFirstRun = (mode) => {
    setFirstRunMode(mode);
    try { localStorage.setItem(FIRST_RUN_KEY, mode); } catch { /* storage unavailable */ }
  };
  const [busy, setBusy] = useState('');
  const [showConfig, setShowConfig] = useState(false);
  const [logsFor, setLogsFor] = useState(null);
  const [confirm, setConfirm] = useState(null); // { target, plan } | { remove: release }
  const [dismissed, setDismissed] = useState('');

  const load = useCallback((quiet = false) => getReleases()
    .then((res) => {
      setData(res.data);
      setError('');
      setUnreachable(false);
    })
    .catch((err) => {
      // During a switch the hub that answers is being replaced: keep what
      // is on screen and keep asking.
      setUnreachable(true);
      if (!quiet) setError(errorDetail(err) || t('releases.loadFailed'));
    }), [t]);

  const [refsRead, setRefsRead] = useState(false);
  const loadRefs = useCallback(() => getReleaseRefs()
    .then((res) => setRefs(res.data?.items || []))
    .catch(() => setRefs([]))
    .finally(() => setRefsRead(true)), []);

  useEffect(() => { load(); loadRefs(); }, [load, loadRefs]);

  const op = data?.operation || null;
  const opActive = !!op && (op.state === 'pending' || op.state === 'running');
  const active = opActive || (data?.releases || []).some((r) => r.status === 'building' || r.status === 'starting');
  useEffect(() => {
    const timer = setInterval(() => load(true), active || unreachable ? POLL_ACTIVE_MS : POLL_IDLE_MS);
    return () => clearInterval(timer);
  }, [load, active, unreachable]);

  const releases = useMemo(() => data?.releases || [], [data]);
  const nameOf = useCallback((id) => {
    if (id === BASE) return t('releases.base.name');
    return releases.find((r) => r.id === id)?.label || id;
  }, [releases, t]);

  const act = async (key, fn, okMessage) => {
    setBusy(key);
    try {
      const res = await fn();
      if (res?.data?.role) setData(res.data);
      else await load(true);
      if (okMessage) toast.success(okMessage);
      return true;
    } catch (err) {
      toast.error(t('releases.actionFailed'), errorDetail(err));
      return false;
    } finally {
      setBusy('');
    }
  };

  const copy = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('releases.copied'));
    } catch {
      toast.error(t('releases.copyFailed'));
    }
  };

  const askSwitch = async (target) => {
    setBusy(`plan-${target}`);
    try {
      const res = await getReleasePlan(target);
      const plan = res.data || {};
      if (!plan.allowed) toast.error(t('releases.actionFailed'), plan.reason);
      else setConfirm({ target, plan });
    } catch (err) {
      toast.error(t('releases.actionFailed'), errorDetail(err));
    } finally {
      setBusy('');
    }
  };

  const doSwitch = async () => {
    const { target, plan } = confirm;
    setConfirm(null);
    setDismissed('');
    await act(`switch-${target}`, () => switchRelease(target, !!(plan.data_loss || plan.no_snapshot)),
      t('releases.toast.switchStarted'));
  };

  const doRemove = async () => {
    const release = confirm.remove;
    setConfirm(null);
    if (logsFor === release.id) setLogsFor(null);
    await act(`remove-${release.id}`, () => removeRelease(release.id), t('releases.toast.removed'));
  };

  if (!data && error) return <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg p-3">{error}</div>;
  if (!data) return <div className="ah-wait text-sm text-gray-400 flex items-center gap-2"><Loader className="w-4 h-4 animate-spin" /> {t('releases.loading')}</div>;

  if (data.role === 'preview') {
    return (
      <div className="bg-white rounded-xl border border-gray-200 p-4 flex items-start gap-3">
        <Rocket className="w-5 h-5 text-indigo-500 mt-0.5" />
        <div>
          <div className="text-sm font-semibold text-gray-900">{t('releases.previewRole.title')}</div>
          <p className="text-sm text-gray-600">{t('releases.previewRole.body')}</p>
        </div>
      </div>
    );
  }

  const config = data.config || {};
  const base = data.base || {};
  const primary = data.primary;
  const canSwitch = data.can_switch && !opActive;
  // The branches a version can be built from: the maintenance loop's first,
  // marked with a dot. A row is the branch's name with its commit under it,
  // so a long commit message is cut in its own line and never stretches the
  // field.
  const refItems = [...refs.filter((r) => r.system), ...refs.filter((r) => !r.system)].map((r) => ({
    id: r.ref,
    name: r.ref,
    subtitle: [r.system ? t('releases.build.system') : null, r.commit.slice(0, 7), r.subject].filter(Boolean).join(' · '),
    dot: r.system ? 'bg-indigo-500' : undefined,
  }));
  const pickedRef = refs.find((r) => r.ref === ref) || null;
  const logsRelease = releases.find((r) => r.id === logsFor) || null;
  const showOp = op && !(dismissed === op.id && !opActive);
  const wasPrimary = (id) => (data.history || []).some((h) => h.target === id);
  const blockedReason = BLOCKED_REASONS.includes(data.switch_blocked_code)
    ? t(`releases.blockedReasons.${data.switch_blocked_code}`, data.switch_blocked_params || {})
    : data.switch_blocked || '';

  // `quiet`: a rollback, or a version that has already failed to start, is
  // offered without the page's one strong button.
  const switchButton = (target, isRollback, quiet = isRollback) => (
    <button type="button" className={quiet ? ghost : solid} disabled={!canSwitch || !!busy}
      title={canSwitch ? undefined : blockedReason || undefined} onClick={() => askSwitch(target)}>
      {busy === `plan-${target}` || busy === `switch-${target}` ? <Loader className="w-3.5 h-3.5 animate-spin" />
        : isRollback ? <Undo2 className="w-3.5 h-3.5" /> : <Crown className="w-3.5 h-3.5" />}
      {isRollback ? t('releases.actions.rollback') : t('releases.actions.promote')}
    </button>
  );

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="bg-white rounded-xl border border-gray-200 p-4 flex flex-wrap items-center gap-3">
        <Rocket className="w-5 h-5 text-indigo-500" />
        <div className="min-w-0">
          <div className="text-sm font-semibold text-gray-900">{t('releases.title')}</div>
          {data.enabled && data.primary_url ? (
            <a href={data.primary_url} target="_blank" rel="noreferrer" className="text-xs text-indigo-600 hover:underline break-all">
              {t('releases.domainGoesTo', { domain: config.domain, name: nameOf(primary) })}
            </a>
          ) : (
            <p className="text-xs text-gray-500">{t('releases.intro')}</p>
          )}
        </div>
        <div className="ml-auto">
          <button type="button" className={ghost} onClick={() => setShowConfig((v) => !v)}>
            <Settings className="w-3.5 h-3.5" /> {t('releases.setup')}
          </button>
        </div>
      </div>

      {showOp && (
        <OperationBanner op={op} nameOf={nameOf} unreachable={unreachable} t={t} onDismiss={() => setDismissed(op.id)} />
      )}

      {!data.enabled && !showConfig && (
        <div className="text-sm text-gray-600 bg-gray-50 border border-gray-200 rounded-xl p-4">{t('releases.off')}</div>
      )}
      {(showConfig || !data.enabled) && (
        <ConfigForm key={JSON.stringify(config)} config={config} enabled={data.enabled} busy={busy === 'config'} t={t}
          onSave={(next, message) => act('config', () => configureReleases(next), t(`releases.config.${message}`)).then((ok) => ok && setShowConfig(false))} />
      )}

      {data.enabled && !data.can_switch && data.switch_blocked && (
        <div className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-3 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          <span data-testid="rel-blocked">{t('releases.blocked')} {blockedReason}</span>
        </div>
      )}

      {data.enabled && (
        <>
          {/* Build a version */}
          <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-2">
            <div className="text-sm font-semibold text-gray-900">{t('releases.build.title')}</div>
            {refs.length === 0 && !refsRead ? (
              <PageLoader size="sm" showLabel={false} />
            ) : refs.length === 0 ? (
              <p className="text-sm text-gray-500">{t('releases.build.noRefs')}</p>
            ) : (
              <>
                <div className="flex flex-wrap items-end gap-3">
                  {/* 27.6rem: the 24rem it had and 15% more, room for a branch's full name. */}
                  <div className="w-full max-w-[27.6rem] min-w-0">
                    <span className={label}>{t('releases.build.ref')}</span>
                    <SearchSelect
                      testId="rel-ref"
                      singleLine
                      items={refItems}
                      value={ref}
                      onChange={setRef}
                      placeholder={t('releases.build.pick')}
                      searchPlaceholder={t('releases.build.search')}
                      noMatchText={t('releases.build.noMatch')}
                    />
                  </div>
                  {/* Which of the two previews follows the build. */}
                  <div>
                    <span className={label}>{t('releases.firstRun.label')}</span>
                    <div className="inline-flex rounded-lg border border-gray-300 overflow-hidden" role="group"
                      aria-label={t('releases.firstRun.label')} data-testid="rel-first-run">
                      {FIRST_RUN_MODES.map((mode) => (
                        <button key={mode} type="button" aria-pressed={firstRun === mode}
                          title={t(`releases.firstRun.${mode}Hint`)} onClick={() => setFirstRun(mode)}
                          className={`px-3 py-2 text-sm border-l first:border-l-0 border-gray-300 ${
                            firstRun === mode ? 'bg-indigo-50 text-indigo-700 font-semibold' : 'bg-white text-gray-600 hover:bg-gray-50'}`}>
                          {t(`releases.firstRun.${mode}`)}
                        </button>
                      ))}
                    </div>
                  </div>
                  <button type="button" className={build} disabled={!ref || !!busy || opActive} data-testid="rel-build"
                    onClick={() => act('build', () => createRelease(ref, firstRun), t('releases.build.started')).then((ok) => ok && setRef(''))}>
                    {busy === 'build' ? <Loader className="w-4 h-4 animate-spin" /> : <Hammer className="w-4 h-4" />}
                    {t('releases.build.button')}
                  </button>
                </div>
                {/* What the picked branch ends at: the commit a version is
                    built from, its message in full under the field. */}
                {pickedRef && (
                  <p className="max-w-2xl text-xs text-gray-600 break-words" data-testid="rel-ref-commit">
                    <span className="font-mono text-gray-800 bg-gray-100 rounded px-1 py-0.5 mr-1.5">{pickedRef.commit.slice(0, 7)}</span>
                    {pickedRef.subject}
                  </p>
                )}
              </>
            )}
            <p className="text-xs text-gray-500">{t(`releases.firstRun.${firstRun}Hint`)}</p>
            <p className="text-xs text-gray-500">{t('releases.build.warning')}</p>
          </div>

          {/* Versions */}
          <div className="bg-white rounded-xl border border-gray-200 divide-y divide-gray-100">
            {/* The base installation */}
            <div className="p-4 flex flex-wrap items-center gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-gray-900">{t('releases.base.name')}</span>
                  {primary === BASE && <StatusPill status="primary" t={t} />}
                  {data.previous === BASE && <span className="text-xs text-gray-500">{t('releases.previousBadge')}</span>}
                </div>
                <div className="text-xs text-gray-500">
                  {t('releases.base.hint')}
                  {base.git_sha ? ` · ${String(base.git_sha).slice(0, 7)}` : ''}
                  {base.schema_latest != null ? ` · ${t('releases.schema', { n: base.schema_latest })}` : ''}
                </div>
              </div>
              {primary !== BASE && switchButton(BASE, true)}
            </div>

            {releases.length === 0 && <div className="p-4 text-sm text-gray-500">{t('releases.noVersions')}</div>}
            {releases.map((r) => {
              const live = ['starting', 'preview', 'unhealthy'].includes(r.status);
              const isPrimary = r.id === primary;
              const promotable = r.built && !isPrimary && r.status !== 'building';
              return (
                <div key={r.id} className="p-4 space-y-2">
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-gray-900 font-mono">{r.label}</span>
                        <StatusPill status={isPrimary ? 'primary' : r.status} t={t} />
                        {data.previous === r.id && <span className="text-xs text-gray-500">{t('releases.previousBadge')}</span>}
                      </div>
                      <div className="text-xs text-gray-500 break-words">
                        {r.ref} · {String(r.commit).slice(0, 7)} · {r.subject}
                        {r.schema_latest != null ? ` · ${t('releases.schema', { n: r.schema_latest })}` : ''}
                        {` · ${fmtDate(r.created_at)}`}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {promotable && switchButton(r.id, wasPrimary(r.id),
                        wasPrimary(r.id) || r.status === 'failed' || r.status === 'unhealthy')}
                      {live && r.preview?.url && (
                        // By its link with the token, where the caller is given one:
                        // the first visit keeps the access in the browser.
                        <a href={r.preview.link || r.preview.url} target="_blank" rel="noreferrer" className={ghost}
                          data-testid={`rel-open-${r.id}`}>
                          <ExternalLink className="w-3.5 h-3.5" /> {t('releases.actions.open')}
                        </a>
                      )}
                      {live && (
                        <button type="button" className={ghost} disabled={!!busy || opActive} title={t('releases.actions.stopPreview')}
                          onClick={() => act(`stop-${r.id}`, () => stopReleasePreview(r.id), t('releases.toast.previewStopped'))}>
                          {busy === `stop-${r.id}` ? <Loader className="w-3.5 h-3.5 animate-spin" /> : <Square className="w-3.5 h-3.5" />}
                          <span className="phone:hidden">{t('releases.actions.stopPreview')}</span>
                        </button>
                      )}
                      {/* The two previews: as a hub already set up, and on the
                          first setup, as a new installation opens. */}
                      {!live && r.built && !isPrimary && (
                        <button type="button" className={ghost} disabled={!!busy || opActive} title={t('releases.firstRun.skipHint')}
                          data-testid={`rel-start-${r.id}`}
                          onClick={() => act(`start-${r.id}`, () => startReleasePreview(r.id, 'skip'), t('releases.toast.previewStarted'))}>
                          {busy === `start-${r.id}` ? <Loader className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                          <span className="phone:hidden">{t('releases.actions.startPreview')}</span>
                        </button>
                      )}
                      {!live && r.built && !isPrimary && (
                        <button type="button" className={ghost} disabled={!!busy || opActive} title={t('releases.firstRun.setupHint')}
                          aria-label={t('releases.actions.startPreviewSetup')} data-testid={`rel-start-setup-${r.id}`}
                          onClick={() => act(`start-setup-${r.id}`, () => startReleasePreview(r.id, 'setup'), t('releases.toast.previewStarted'))}>
                          {busy === `start-setup-${r.id}` ? <Loader className="w-3.5 h-3.5 animate-spin" /> : <ListChecks className="w-3.5 h-3.5" />}
                          <span className="phone:hidden">{t('releases.actions.startPreviewSetup')}</span>
                        </button>
                      )}
                      <button type="button" className={ghost} title={t('releases.actions.logs')}
                        onClick={() => setLogsFor(logsFor === r.id ? null : r.id)}>
                        <Terminal className="w-3.5 h-3.5" /> <span className="phone:hidden">{t('releases.actions.logs')}</span>
                      </button>
                      {!isPrimary && r.status !== 'building' && (
                        <button type="button" className={`${ghost} text-red-600`} disabled={!!busy || opActive} title={t('releases.actions.remove')}
                          aria-label={t('releases.actions.remove')} onClick={() => setConfirm({ remove: r })}>
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                  {live && r.preview?.url && (
                    <div className="flex flex-wrap items-center gap-2 text-xs text-gray-600">
                      <span className="font-mono break-all">{r.preview.url}</span>
                      {/* A preview opens by its link alone: the address with
                          a token (docs/releases.md). The token is not written
                          out; the button copies the whole link. */}
                      {r.preview.link && (
                        <button type="button" className="inline-flex items-center gap-1 text-indigo-600 hover:text-indigo-700"
                          title={t('releases.linkHint')} data-testid={`rel-copy-link-${r.id}`}
                          onClick={() => copy(r.preview.link)}>
                          <Copy className="w-3.5 h-3.5" /> {t('releases.actions.copyLink')}
                        </button>
                      )}
                    </div>
                  )}
                  {/* Which of the two previews this one is, and what became
                      of its first setup once it answered. */}
                  {live && FIRST_RUN_MODES.includes(r.preview?.first_run) && (
                    <div className={`text-xs ${r.preview.first_run_result === 'failed' ? 'text-amber-700' : 'text-gray-500'}`}
                      data-testid={`rel-first-run-${r.id}`}>
                      {r.preview.first_run_result === 'failed'
                        ? t(`releases.firstRun.failed.${r.preview.first_run}`, { note: r.preview.first_run_note || '' })
                        : r.preview.first_run_result
                          ? t(`releases.firstRun.opened.${r.preview.first_run}`)
                          : t(`releases.firstRun.pending.${r.preview.first_run}`)}
                    </div>
                  )}
                  {r.error && <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg p-2 whitespace-pre-wrap break-words">{r.error}</div>}
                </div>
              );
            })}
          </div>

          {logsRelease && <LogsPane key={logsRelease.id} release={logsRelease} onClose={() => setLogsFor(null)} t={t} />}

          {/* History */}
          <div className="bg-white rounded-xl border border-gray-200 p-4">
            <div className="flex items-center gap-2 mb-2">
              <History className="w-4 h-4 text-gray-400" />
              <span className="text-sm font-semibold text-gray-900">{t('releases.history.title')}</span>
            </div>
            {(data.history || []).length === 0 ? (
              <p className="text-sm text-gray-500">{t('releases.history.empty')}</p>
            ) : (
              <ul className="space-y-1 text-sm text-gray-700">
                {data.history.map((h) => (
                  <li key={h.op_id} className="flex flex-wrap gap-x-2">
                    <span className="text-xs text-gray-400 w-28 shrink-0">{fmtDate(h.at)}</span>
                    <span>
                      {t(`releases.history.${h.kind === 'rollback' ? 'rollback' : 'promote'}`, { source: nameOf(h.source), target: nameOf(h.target) })}
                      {h.restored_snapshot ? ` (${t('releases.history.restored', { date: fmtDate((data.history.find((x) => x.snapshot === h.restored_snapshot) || {}).at) })})` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}

      {confirm?.target && (
        <ConfirmModal
          title={t(confirm.plan.kind === 'rollback' ? 'releases.confirm.rollbackTitle' : 'releases.confirm.promoteTitle', { name: nameOf(confirm.target) })}
          confirmLabel={t(confirm.plan.kind === 'rollback' ? 'releases.confirm.rollback' : 'releases.confirm.promote')}
          cancelLabel={t('releases.confirm.cancel')}
          icon={confirm.plan.kind === 'rollback' ? Undo2 : Crown}
          danger={!!(confirm.plan.data_loss || confirm.plan.no_snapshot)}
          onConfirm={doSwitch} onCancel={() => setConfirm(null)}>
          <p>{t('releases.confirm.body')}</p>
          {confirm.plan.data_loss && (
            <p className="mt-2 text-red-700 font-medium">{t('releases.confirm.dataLoss', { date: fmtDate(confirm.plan.snapshot_at) })}</p>
          )}
          {confirm.plan.no_snapshot && <p className="mt-2 text-red-700 font-medium">{t('releases.confirm.noSnapshot')}</p>}
        </ConfirmModal>
      )}
      {confirm?.remove && (
        <ConfirmModal
          title={t('releases.removeConfirm.title', { name: confirm.remove.label })}
          confirmLabel={t('releases.removeConfirm.confirm')} cancelLabel={t('releases.confirm.cancel')}
          icon={Trash2} danger onConfirm={doRemove} onCancel={() => setConfirm(null)}>
          <p>{t('releases.removeConfirm.body')}</p>
          {data.previous === confirm.remove.id && <p className="mt-2 text-red-700 font-medium">{t('releases.removeConfirm.previous')}</p>}
        </ConfirmModal>
      )}
    </div>
  );
}
