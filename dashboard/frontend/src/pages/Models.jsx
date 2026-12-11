import { useState, useEffect, useCallback } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Cpu, BarChart3, RefreshCw, Save, Plus, Trash2, Star, Loader,
  CheckCircle, AlertCircle, ChevronDown, ChevronRight, Search, X,
  Brain, HardDrive, Waypoints, Sparkles, Plug, Database,
} from 'lucide-react';
import { useWorkspace } from '../components/workspace';
import { useAuth, canAdminister } from '../components/auth';
import { policyAllows } from '../components/workspace/modelPolicy';
import {
  getModelsCatalog, saveModelsCatalog, discoverProviderModels, getModelsUsage, setGlobalDefaultModel,
  getWorkspaceModel, updateWorkspaceDefaultModel, updateWorkspaceModel,
} from '../api';
import { loadWorkspaceSummary, invalidateAllWorkspaceSummaries } from '../api/workspaceSummary';
import { useLiveRefetch } from '../components/stream';

import { PageContainer, PageHeader } from '../components/PageLayout';
import { useI18n } from '../i18n';
import { EffortSelect } from '../components/EffortSelect';
import { effortLabel } from '../components/effort';
import DateInput from '../components/DateInput';
import LocalTab from '../components/models/LocalTab';
import CacheTab from '../components/models/CacheTab';
import ServingSection from '../components/models/ServingSection';
import WorkspaceSpecialModels from '../components/workspace/WorkspaceSpecialModels';
import PageLoader from '../components/PageLoader';
import ServerStatus from '../components/models/ServerStatus';
import useLocalServers from '../components/models/useLocalServers';
import { PHONE_ROW_BLEED, PHONE_ROW_PAD } from '../lib/phone';
import { PAGE_TABS, TAB_ROW_GAP, TabStrip } from '../components/PageTabs';
import { tabClass } from '../components/tabClass';
const BUILTIN_PROVIDERS = ['openai', 'anthropic', 'google', 'ollama', 'lmstudio'];

const PROVIDER_CONFIG = {
  openai:    { label: 'OpenAI',    color: 'text-green-700 bg-green-50 border-green-200' },
  anthropic: { label: 'Anthropic', color: 'text-orange-700 bg-orange-50 border-orange-200' },
  google:    { label: 'Google',    color: 'text-blue-700 bg-blue-50 border-blue-200' },
  ollama:    { label: 'Ollama',    color: 'text-purple-700 bg-purple-50 border-purple-200' },
  lmstudio:  { label: 'LM Studio', color: 'text-teal-700 bg-teal-50 border-teal-200' },
};

// Custom backends (any provider id not built-in) get a neutral indigo badge and
// their id as the label, so they render without a hardcoded config entry.
const providerConfig = (p) =>
  PROVIDER_CONFIG[p] || { label: p, color: 'text-indigo-700 bg-indigo-50 border-indigo-200' };

// Providers to render, in order: built-ins first, then custom backends (sorted),
// derived from whatever the catalog actually contains.
const orderProviders = (catalog) => {
  const keys = Object.keys(catalog || {});
  const builtins = BUILTIN_PROVIDERS.filter((p) => keys.includes(p));
  const custom = keys.filter((p) => !BUILTIN_PROVIDERS.includes(p)).sort();
  return [...builtins, ...custom];
};

const inputCls = "border border-gray-300 rounded-lg px-2 py-1 text-sm focus:outline-none";

// Providers with more than this many models start collapsed on first load, so a
// long list (e.g. OpenAI) doesn't dominate the page. Per-provider collapse state
// is then remembered across reloads in localStorage.
const AUTO_COLLAPSE_OVER = 8;
const COLLAPSED_STORAGE_KEY = 'agents_hub_models_collapsed';

const fmtInt = (n) => (n || 0).toLocaleString();
const fmtTokens = (n) => {
  n = n || 0;
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + 'M';
  if (n >= 1_000) return (n / 1_000).toFixed(1) + 'k';
  return String(n);
};
const fmtCost = (n) => '$' + (n || 0).toFixed(2);

// ── Catalog tab ───────────────────────────────────────────────────────────────

// A model's own temperature; empty = the global default. Where the model
// rejects a temperature (OpenAI reasoning families) the field is disabled, and
// where it takes one only with thinking off, the hint says so.
function TemperatureInput({ model, globalTemperature, onChange }) {
  const { t } = useI18n();
  const mode = model.reasoning?.temperature || 'always';
  const hint = mode === 'never'
    ? t('models.temperatureNever')
    : [t('models.temperatureHint', { value: globalTemperature }),
      mode === 'when_off' ? t('models.temperatureWhenOff') : ''].filter(Boolean).join(' ');
  return (
    <input
      type="number" min="0" max="2" step="0.1"
      value={model.temperature ?? ''}
      placeholder={String(globalTemperature)}
      disabled={mode === 'never'}
      onChange={(e) => onChange(e.target.value === '' ? null : Math.min(2, Math.max(0, parseFloat(e.target.value) || 0)))}
      className={`${inputCls} w-full min-w-0 disabled:opacity-40`}
      title={hint}
      aria-label={t('models.temperature')}
    />
  );
}

// The model's own reasoning effort; empty = the provider's default, named in
// the empty choice. The choices are the efforts this model accepts.
function ModelEffortSelect({ model, onChange }) {
  const { t } = useI18n();
  const profile = model.reasoning;
  if (!profile) return <span className="text-xs text-gray-300" title={t('effort.unsupported')}>—</span>;
  const off = profile.off ? effortLabel(t, profile.off) : t('effort.offNothing');
  return (
    <span className="block" title={t('effort.modelHint', { off })}>
      <EffortSelect
        efforts={profile.efforts || []}
        value={model.effort || null}
        onChange={onChange}
        inheritLabel={t('effort.modelDefault', { value: effortLabel(t, profile.default) })}
        className="text-xs w-full min-w-0"
        ariaLabel={t('models.reasoning')}
      />
    </span>
  );
}

function CatalogTab() {
  const { t } = useI18n();
  // Members read the catalog; only an administrator changes it.
  const admin = canAdminister(useAuth());
  const { selectedWorkspace } = useWorkspace();
  const [catalog, setCatalog] = useState(null);
  // Whether Ollama, LM Studio and the hub runtime answer, for a marker by their names.
  const servers = useLocalServers();
  // Global default (provider + model in .env): the fallback for workspaces set to inherit.
  const [globalDefault, setGlobalDefault] = useState({ provider: '', model: '' });
  const [globalForm, setGlobalForm] = useState({ provider: '', model: '' });
  const [globalSaving, setGlobalSaving] = useState(false);
  const [globalError, setGlobalError] = useState('');
  // Global temperature (LLM_TEMPERATURE), shown where a model has none of its own.
  const [globalTemperature, setGlobalTemperature] = useState(0);
  // Per-workspace default model (model_override on the active workspace). '' provider = inherit global.
  const [wsModel, setWsModel] = useState(null);     // raw GET /model response
  const [wsForm, setWsForm] = useState({ provider: '', model: '' });
  const [wsSaving, setWsSaving] = useState(false);
  const [wsError, setWsError] = useState('');
  // The workspace's model policy (workspace/model_policy.py), when it has one.
  const policy = wsModel?.policy?.models?.length ? wsModel.policy : null;
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [discovering, setDiscovering] = useState({});
  const [probeResult, setProbeResult] = useState({});
  const [newModel, setNewModel] = useState({});
  // Per-provider UI state for taming long lists
  const [collapsed, setCollapsed] = useState(() => {   // provider -> bool (collapsed)
    try { return JSON.parse(localStorage.getItem(COLLAPSED_STORAGE_KEY)) || {}; }
    catch { return {}; }
  });
  const [filter, setFilter] = useState({});            // provider -> search text
  const [onlyEnabled, setOnlyEnabled] = useState({});  // provider -> show enabled only

  // Remember collapse choices across reloads.
  useEffect(() => {
    try { localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify(collapsed)); } catch { /* storage unavailable */ }
  }, [collapsed]);

  // The header picker reads the workspace summary: after a save here it is
  // read again, so the header shows the new model without waiting for the
  // models.changed event. A global change makes every workspace's stale.
  const refreshHeader = useCallback(() => {
    invalidateAllWorkspaceSummaries();
    if (selectedWorkspace) loadWorkspaceSummary(selectedWorkspace, { force: true }).catch(() => {});
  }, [selectedWorkspace]);

  // Load the active workspace's default model whenever the workspace changes.
  const loadWsModel = useCallback(() => {
    if (!selectedWorkspace) return;
    getWorkspaceModel(selectedWorkspace)
      .then(({ data }) => {
        setWsModel(data);
        const wd = data.workspace_default || {};
        const ov = data.override || {};
        const pol = data.policy?.models?.length ? data.policy : null;
        // Under a policy the choice is the header's (model_override), kept to
        // the policy's models; else the workspace default.
        const cur = pol && ov.provider && policyAllows(pol, ov.provider, ov.model) ? ov : wd;
        const p = cur.provider || '';
        setWsForm({ provider: p, model: p ? (cur.model || '') : '' });
      })
      .catch(() => { setWsModel(null); setWsForm({ provider: '', model: '' }); });
  }, [selectedWorkspace]);

  useEffect(() => { loadWsModel(); }, [loadWsModel]);

  const saveWsModel = () => {
    if (!selectedWorkspace) return;
    setWsSaving(true);
    setWsError('');
    const payload = wsForm.provider ? { provider: wsForm.provider, model: wsForm.model } : { provider: '', model: '' };
    // A policy sets the default itself, so the choice goes to the header's override.
    (policy ? updateWorkspaceModel : updateWorkspaceDefaultModel)(selectedWorkspace, payload)
      .then(() => { loadWsModel(); refreshHeader(); })
      .catch((e) => {
        console.error('Error saving workspace default model:', e);
        setWsError(e?.response?.data?.detail || e?.message || '');
      })
      .finally(() => setWsSaving(false));
  };

  const saveGlobalDefault = () => {
    setGlobalSaving(true);
    setGlobalError('');
    setGlobalDefaultModel(globalForm)
      .then(({ data }) => {
        setGlobalDefault(data);
        setGlobalForm(data);
        // A workspace that inherits shows the new value in its card and the header.
        loadWsModel();
        refreshHeader();
      })
      .catch((e) => setGlobalError(e?.response?.data?.detail || e?.message || ''))
      .finally(() => setGlobalSaving(false));
  };

  const load = useCallback(() => {
    getModelsCatalog()
      .then(({ data }) => {
        const providers = data.providers || {};
        setCatalog(providers);
        const gd = data.global_default || { provider: '', model: '' };
        setGlobalDefault(gd);
        setGlobalForm(gd);
        setGlobalTemperature(data.global_temperature ?? 0);
        setDirty(false);
        // First time we see a provider, default long lists to collapsed. Providers
        // already remembered in localStorage keep the user's last choice.
        setCollapsed((prev) => {
          const next = { ...prev };
          let changed = false;
          for (const p of Object.keys(providers)) {
            if (!(p in next)) {
              next[p] = (providers[p]?.models || []).length > AUTO_COLLAPSE_OVER;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      })
      .catch((e) => console.error('Error loading catalog:', e));
  }, []);

  useEffect(() => { load(); }, [load]);

  // A model choice saved elsewhere (the header picker, another tab): read the
  // workspace card again, and the catalog with the global default unless
  // there are unsaved edits here, which a reload would throw away.
  useLiveRefetch(() => {
    loadWsModel();
    if (!dirty) load();
  }, { type: 'models.changed' });

  const updateModel = (provider, id, patch) => {
    setCatalog((c) => {
      const models = c[provider].models.map((m) => (m.id === id ? { ...m, ...patch } : m));
      return { ...c, [provider]: { ...c[provider], models } };
    });
    setDirty(true);
  };

  const removeModel = (provider, id) => {
    setCatalog((c) => {
      const models = c[provider].models.filter((m) => m.id !== id);
      const def = c[provider].default === id ? '' : c[provider].default;
      return { ...c, [provider]: { default: def, models } };
    });
    setDirty(true);
  };

  // Enable/disable every model currently visible under a provider's filter
  const setAllVisible = (provider, ids, enabled) => {
    const idSet = new Set(ids);
    setCatalog((c) => ({
      ...c,
      [provider]: {
        ...c[provider],
        models: c[provider].models.map((m) => (idSet.has(m.id) ? { ...m, enabled } : m)),
      },
    }));
    setDirty(true);
  };

  const setDefault = (provider, id) => {
    setCatalog((c) => ({ ...c, [provider]: { ...c[provider], default: c[provider].default === id ? '' : id } }));
    setDirty(true);
  };

  const addModel = (provider) => {
    const id = (newModel[provider] || '').trim();
    if (!id) return;
    if (catalog[provider].models.some((m) => m.id === id)) return;
    setCatalog((c) => ({
      ...c,
      [provider]: {
        ...c[provider],
        models: [...c[provider].models, { id, enabled: true, input_price: 0, cached_input_price: 0, output_price: 0, context_window: 0, price_source: 'auto', temperature: null, effort: null }],
      },
    }));
    setNewModel((s) => ({ ...s, [provider]: '' }));
    setDirty(true);
  };

  const discover = (provider) => {
    setDiscovering((s) => ({ ...s, [provider]: true }));
    setProbeResult((s) => ({ ...s, [provider]: null }));
    discoverProviderModels(provider)
      .then(({ data }) => {
        setProbeResult((s) => ({ ...s, [provider]: data }));
        if (data.ok) load(); // server merged + persisted new models
      })
      .catch((e) => setProbeResult((s) => ({ ...s, [provider]: { ok: false, error: e.message } })))
      .finally(() => setDiscovering((s) => ({ ...s, [provider]: false })));
  };

  const save = () => {
    setSaving(true);
    saveModelsCatalog(catalog)
      .then(({ data }) => {
        setCatalog(data.providers || {});
        setGlobalDefault(data.global_default || globalDefault);
        setGlobalTemperature(data.global_temperature ?? globalTemperature);
        setDirty(false);
      })
      .catch((e) => console.error('Error saving catalog:', e))
      .finally(() => setSaving(false));
  };

  if (!catalog) {
    return <PageLoader size="lg" label={t('models.loadingCatalog')} />;
  }

  return (
    <div className="space-y-4">
      {!admin && (
        <div className="rounded-lg px-4 py-2 text-sm bg-gray-50 text-gray-600 border border-gray-200" data-testid="models-read-only">
          {t('modelPolicy.models.readOnly')}
        </div>
      )}
      <div className="flex items-center justify-between gap-4">
        <p className="text-sm text-gray-500">
          {t('models.catalogHint')}
        </p>
        <button
          onClick={save}
          disabled={!dirty || saving || !admin}
          className={`flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium transition-colors shrink-0 ${
            dirty ? 'bg-indigo-600 text-white hover:bg-indigo-700' : 'bg-gray-100 text-gray-400 cursor-not-allowed'
          }`}
        >
          {saving ? <Loader className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
          {dirty ? t('models.saveChanges') : t('common.saved')}
        </button>
      </div>

      {/* Per-workspace default model (the model this workspace actually uses) */}
      {(() => {
        const allowedHere = (p, m) => policyAllows(policy, p, m.id);
        const enabledProviders = orderProviders(catalog).filter((p) => (catalog[p]?.models || []).some((m) => m.enabled && allowedHere(p, m)));
        const wsEnabledModels = wsForm.provider ? (catalog[wsForm.provider]?.models || []).filter((m) => m.enabled && allowedHere(wsForm.provider, m)) : [];
        const gd = wsModel?.global_default || {};
        const wd = wsModel?.workspace_default || {};
        // Under a policy the saved choice is the header's override when it is
        // allowed, else the policy default.
        const ov = wsModel?.override || {};
        const saved = policy && ov.provider && policyAllows(policy, ov.provider, ov.model) ? ov : wd;
        const savedProvider = saved.provider || '';
        const wsDirty = (wsForm.provider || '') !== savedProvider
          || (wsForm.provider && (wsForm.model || '') !== (saved.model || ''));
        const inheriting = !wsForm.provider && !policy;
        return (
          <div className="bg-indigo-50/40 border border-indigo-200 rounded-xl px-4 py-3">
            <div className="flex items-center flex-wrap gap-3">
              <span className="text-sm font-semibold text-gray-800">
                {t('models.modelForWorkspace')} <span className="text-indigo-600">{selectedWorkspace || '—'}</span>
              </span>
              <select
                value={wsForm.provider}
                onChange={(e) => {
                  const p = e.target.value;
                  const enabled = p ? (catalog[p]?.models || []).filter((m) => m.enabled) : [];
                  const def = catalog[p]?.default;
                  const pick = enabled.find((m) => m.id === def)?.id || enabled[0]?.id || '';
                  setWsForm({ provider: p, model: p ? pick : '' });
                }}
                className={`${inputCls} py-1.5`}
              >
                {!policy && <option value="">{t('models.inheritGlobalDefault')}</option>}
                {enabledProviders.map((p) => (
                  <option key={p} value={p}>{providerConfig(p).label}</option>
                ))}
              </select>
              {!inheriting && (
                <select
                  value={wsForm.model}
                  onChange={(e) => setWsForm((f) => ({ ...f, model: e.target.value }))}
                  className={`${inputCls} py-1.5 max-w-xs`}
                >
                  {wsEnabledModels.length === 0 && <option value="">{t('models.noEnabledModels')}</option>}
                  {wsEnabledModels.map((m) => <option key={m.id} value={m.id}>{m.id}</option>)}
                </select>
              )}
              <button
                onClick={saveWsModel}
                disabled={!wsDirty || wsSaving || (!inheriting && !wsForm.model)}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium transition-colors ${
                  wsDirty && (inheriting || wsForm.model) ? 'bg-indigo-600 text-white hover:bg-indigo-700' : 'bg-gray-100 text-gray-400 cursor-not-allowed'
                }`}
              >
                {wsSaving ? <Loader className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                {t('models.apply')}
              </button>
            </div>
            {policy && <p className="text-xs text-gray-500 mt-2">{t('modelPolicy.models.policyNote')}</p>}
            {wsError && <p className="text-xs text-red-600 mt-2" data-testid="ws-model-error">{wsError}</p>}
            <p className="text-xs text-gray-500 mt-2">
              {inheriting
                ? <>{t('models.inheritingGlobal')} <span className="font-medium text-gray-600">{providerConfig(gd.provider).label || gd.provider || '—'}{gd.model ? ` · ${gd.model}` : ''}</span>{t('models.pickAModelToSet')}</>
                : <>{t('models.workspaceDefaultIs')} <span className="font-medium text-gray-600">{providerConfig(wsForm.provider).label} · {wsForm.model || '—'}</span>{t('models.itAppearsAsWorkspaceDefault')}</>}
            </p>
          </div>
        );
      })()}

      {/* The catalog itself is the administrator's: members read it, disabled. */}
      <fieldset disabled={!admin} className="min-w-0 border-0 p-0 m-0 space-y-4">
      {/* Global default: DEFAULT_PROVIDER + its model in .env, the inherit fallback */}
      {(() => {
        const enabledProviders = orderProviders(catalog).filter((p) => (catalog[p]?.models || []).some((m) => m.enabled));
        const models = globalForm.provider ? (catalog[globalForm.provider]?.models || []).filter((m) => m.enabled) : [];
        const globalDirty = globalForm.provider !== globalDefault.provider || globalForm.model !== globalDefault.model;
        // The server checks the saved catalog, so unsaved edits come first.
        const canApply = globalDirty && !!globalForm.model && !dirty && !globalSaving;
        return (
          <div className="bg-white border border-gray-200 rounded-xl px-4 py-3" data-testid="global-default">
            <div className="flex items-center flex-wrap gap-3">
              <span className="text-sm font-medium text-gray-700">{t('models.globalDefault')}</span>
              <select
                value={globalForm.provider}
                onChange={(e) => {
                  const p = e.target.value;
                  const enabled = (catalog[p]?.models || []).filter((m) => m.enabled);
                  const def = catalog[p]?.default;
                  const pick = enabled.find((m) => m.id === def)?.id || enabled[0]?.id || '';
                  setGlobalForm({ provider: p, model: pick });
                }}
                className={`${inputCls} py-1.5`}
                aria-label={t('models.globalDefault')}
              >
                {!enabledProviders.includes(globalForm.provider) && (
                  <option value={globalForm.provider}>{providerConfig(globalForm.provider).label || globalForm.provider || '—'}</option>
                )}
                {enabledProviders.map((p) => (
                  <option key={p} value={p}>{providerConfig(p).label}</option>
                ))}
              </select>
              <select
                value={globalForm.model}
                onChange={(e) => setGlobalForm((f) => ({ ...f, model: e.target.value }))}
                className={`${inputCls} py-1.5 max-w-xs font-mono`}
                aria-label={t('models.model')}
              >
                {!models.some((m) => m.id === globalForm.model) && (
                  <option value={globalForm.model}>{globalForm.model || t('models.noEnabledModels')}</option>
                )}
                {models.map((m) => <option key={m.id} value={m.id}>{m.id}</option>)}
              </select>
              <button
                onClick={saveGlobalDefault}
                disabled={!canApply}
                title={globalDirty && dirty ? t('models.saveCatalogFirst') : undefined}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium transition-colors ${
                  canApply ? 'bg-indigo-600 text-white hover:bg-indigo-700' : 'bg-gray-100 text-gray-400 cursor-not-allowed'
                }`}
              >
                {globalSaving ? <Loader className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                {t('models.apply')}
              </button>
            </div>
            {globalError && <p className="text-xs text-red-600 mt-2" data-testid="global-default-error">{globalError}</p>}
            <p className="text-xs text-gray-500 mt-2">
              {globalDirty && dirty ? t('models.saveCatalogFirst') : t('models.globalDefaultHint')}
            </p>
          </div>
        );
      })()}

      {orderProviders(catalog).map((provider) => {
        const entry = catalog[provider] || { default: '', models: [] };
        const cfg = providerConfig(provider);
        const probe = probeResult[provider];
        const isCollapsed = !!collapsed[provider];
        const q = (filter[provider] || '').trim().toLowerCase();
        const enabledOnly = !!onlyEnabled[provider];
        const enabledCount = entry.models.filter((m) => m.enabled).length;
        const visible = entry.models.filter((m) =>
          (!enabledOnly || m.enabled) && (!q || m.id.toLowerCase().includes(q))
        );
        const visibleIds = visible.map((m) => m.id);
        const Chevron = isCollapsed ? ChevronRight : ChevronDown;
        return (
          <div key={provider} className="bg-white border border-gray-200 rounded-xl overflow-hidden">
            <div
              onClick={() => setCollapsed((s) => ({ ...s, [provider]: !s[provider] }))}
              className={`flex items-center justify-between gap-2 px-4 py-3 bg-gray-50 cursor-pointer select-none hover:bg-gray-100 ${isCollapsed ? '' : 'border-b border-gray-100'}`}
            >
              <button
                aria-expanded={!isCollapsed}
                className="flex items-center gap-2 min-w-0 flex-1 text-left"
              >
                <Chevron className="w-4 h-4 text-gray-400 shrink-0" />
                <span className={`px-2 py-0.5 rounded border text-xs font-semibold ${cfg.color}`}>{cfg.label}</span>
                <ServerStatus status={servers[provider]} />
                <span className="text-xs text-gray-400 shrink-0">{t('models.enabledOfTotal', { enabled: enabledCount, total: entry.models.length })}</span>
                {entry.default && (
                  <span className="text-xs text-gray-400 truncate hidden sm:inline">{t('models.default')} <span className="font-mono text-gray-500">{entry.default}</span></span>
                )}
              </button>
              <div className="flex items-center gap-2 shrink-0">
                {probe && (
                  <span className={`text-xs flex items-center gap-1 ${probe.ok ? 'text-green-600' : 'text-red-500'}`}>
                    {probe.ok
                      ? <><CheckCircle className="w-3.5 h-3.5" /> {
                          [probe.added > 0 ? t('models.probe.added', { count: probe.added }) : null,
                           probe.priced > 0 ? t('models.probe.priced', { count: probe.priced }) : null,
                           probe.repriced > 0 ? t('models.probe.repriced', { count: probe.repriced }) : null,
                           probe.kept_manual > 0 ? t('models.probe.keptManual', { count: probe.kept_manual }) : null]
                            .filter(Boolean).join(', ') || t('models.probe.upToDate')
                        }</>
                      : <><AlertCircle className="w-3.5 h-3.5" /> {probe.error}</>}
                  </span>
                )}
                <button
                  onClick={(e) => { e.stopPropagation(); discover(provider); }}
                  disabled={discovering[provider]}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-100 text-xs font-medium transition-colors"
                >
                  {discovering[provider] ? <Loader className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                  {t('models.discover')}
                </button>
              </div>
            </div>

            {!isCollapsed && (
              <div className="p-3">
                {entry.models.length === 0 ? (
                  <p className="text-sm text-gray-400 px-1 py-2">{t('models.noModelsUseDiscoverTo')}</p>
                ) : (
                  <>
                    {/* Toolbar: search + filters + bulk actions (shown once the list is non-trivial) */}
                    {entry.models.length > 5 && (
                      <div className="flex items-center flex-wrap gap-2 mb-2 px-1">
                        <div className="relative flex-1 min-w-44 max-w-xs">
                          <Search className="w-3.5 h-3.5 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                          <input
                            type="text"
                            placeholder={t('models.filterModels')}
                            value={filter[provider] || ''}
                            onChange={(e) => setFilter((s) => ({ ...s, [provider]: e.target.value }))}
                            className={`${inputCls} w-full pl-8 pr-7`}
                          />
                          {q && (
                            <button
                              onClick={() => setFilter((s) => ({ ...s, [provider]: '' }))}
                              className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                        <label className="flex items-center gap-1.5 text-xs text-gray-500">
                          <input
                            type="checkbox"
                            checked={enabledOnly}
                            onChange={(e) => setOnlyEnabled((s) => ({ ...s, [provider]: e.target.checked }))}
                            className="w-3.5 h-3.5 accent-indigo-600"
                          />
                          {t('models.enabledOnly')}
                        </label>
                        <span className="text-xs text-gray-300">|</span>
                        <button onClick={() => setAllVisible(provider, visibleIds, true)} className="text-xs text-indigo-600 hover:underline">{q || enabledOnly ? t('models.enableShown') : t('models.enableAll')}</button>
                        <button onClick={() => setAllVisible(provider, visibleIds, false)} className="text-xs text-gray-500 hover:underline">{q || enabledOnly ? t('models.disableShown') : t('models.disableAll')}</button>
                        <span className="text-xs text-gray-400 ml-auto">{t('models.visibleOfTotal', { visible: visible.length, total: entry.models.length })}</span>
                      </div>
                    )}

                    <div className="max-h-80 overflow-y-auto border border-gray-100 rounded-lg">
                      <table className="w-full min-w-[60rem] text-sm table-fixed">
                        <thead className="sticky top-0 bg-white z-10">
                          <tr className="text-left text-xs text-gray-400 uppercase tracking-wider border-b border-gray-100">
                            <th className="px-3 py-1.5 font-medium w-[4%]">{t('models.on')}</th>
                            <th className="px-3 py-1.5 font-medium w-[22%]">{t('models.model')}</th>
                            <th className="px-3 py-1.5 font-medium w-[5%]">{t('models.default2')}</th>
                            <th className="px-3 py-1.5 font-medium w-[10%]">{t('models.input1m')}</th>
                            <th className="px-3 py-1.5 font-medium w-[10%]" title={t('models.cached1mHint')}>{t('models.cached1m')}</th>
                            <th className="px-3 py-1.5 font-medium w-[10%]">{t('models.output1m')}</th>
                            <th className="px-3 py-1.5 font-medium w-[10%]" title={t('models.contextWindowMaxInputTokens')}>{t('models.context')}</th>
                            <th className="px-3 py-1.5 font-medium w-[8%]" title={t('models.temperatureHint', { value: globalTemperature })}>{t('models.temperature')}</th>
                            <th className="px-3 py-1.5 font-medium w-[15%]" title={t('models.reasoningHint')}>{t('models.reasoning')}</th>
                            <th className="px-3 py-1.5 font-medium w-[6%]"></th>
                          </tr>
                        </thead>
                        <tbody>
                          {visible.length === 0 ? (
                            <tr><td colSpan={10} className="px-2 py-4 text-center text-gray-400 text-xs">{t('models.noModelsMatch', { query: q })}</td></tr>
                          ) : visible.map((m) => (
                            <tr key={m.id} className="border-t border-gray-50 hover:bg-gray-50">
                              <td className="px-3 py-1.5">
                                <input
                                  type="checkbox"
                                  checked={m.enabled}
                                  onChange={(e) => updateModel(provider, m.id, { enabled: e.target.checked })}
                                  className="w-4 h-4 accent-indigo-600"
                                />
                              </td>
                              <td className="px-3 py-1.5 font-mono text-gray-700 break-all">
                                {m.id}
                                {provider === globalDefault.provider && m.id === globalDefault.model && (
                                  <span className="ml-2 align-middle px-1.5 py-0.5 rounded border border-gray-300 bg-gray-50 text-gray-500 text-[10px] font-sans uppercase tracking-wider" title={t('models.systemWideDefault')}>{t('models.global')}</span>
                                )}
                              </td>
                              <td className="px-3 py-1.5">
                                <button onClick={() => setDefault(provider, m.id)} title={t('models.setAsProviderDefault')}>
                                  <Star className={`w-4 h-4 ${entry.default === m.id ? 'fill-amber-400 text-amber-400' : 'text-gray-300 hover:text-amber-400'}`} />
                                </button>
                              </td>
                              <td className="px-3 py-1.5">
                                <div className="flex items-center gap-1">
                                  <input
                                    type="number" min="0" step="0.01" value={m.input_price}
                                    onChange={(e) => updateModel(provider, m.id, { input_price: parseFloat(e.target.value) || 0 })}
                                    className={`${inputCls} w-full min-w-0`}
                                  />
                                  {m.price_source === 'manual' && (
                                    <span className="text-[10px] text-amber-600 font-medium" title={t('models.manualPriceHint')}>
                                      {t('models.manualPrice')}
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="px-3 py-1.5">
                                {/* Cache reads are billed apart from fresh input, and an
                                    agent loop re-sends its prompt every step, so this is
                                    most of a long run's input bill. */}
                                <input
                                  type="number" min="0" step="0.01" value={m.cached_input_price ?? 0}
                                  onChange={(e) => updateModel(provider, m.id, { cached_input_price: parseFloat(e.target.value) || 0 })}
                                  className={`${inputCls} w-full min-w-0`}
                                  title={t('models.cached1mHint')}
                                />
                              </td>
                              <td className="px-3 py-1.5">
                                <input
                                  type="number" min="0" step="0.01" value={m.output_price}
                                  onChange={(e) => updateModel(provider, m.id, { output_price: parseFloat(e.target.value) || 0 })}
                                  className={`${inputCls} w-full min-w-0`}
                                />
                              </td>
                              <td className="px-3 py-1.5">
                                <input
                                  type="number" min="0" step="1000" value={m.context_window || 0}
                                  onChange={(e) => updateModel(provider, m.id, { context_window: parseInt(e.target.value, 10) || 0 })}
                                  className={`${inputCls} w-full min-w-0`}
                                  title={t('models.contextWindowInTokensMax')}
                                />
                              </td>
                              <td className="px-3 py-1.5">
                                <TemperatureInput
                                  model={m}
                                  globalTemperature={globalTemperature}
                                  onChange={(temperature) => updateModel(provider, m.id, { temperature })}
                                />
                              </td>
                              <td className="px-3 py-1.5">
                                <ModelEffortSelect
                                  model={m}
                                  onChange={(effort) => updateModel(provider, m.id, { effort })}
                                />
                              </td>
                              <td className="px-3 py-1.5">
                                <div className="flex items-center gap-2">
                                  <Link
                                    to={`/models/${provider}/${encodeURIComponent(m.id)}`}
                                    title={t('localModels.structure')}
                                    className="text-gray-300 hover:text-indigo-500"
                                  >
                                    <Waypoints className="w-4 h-4" />
                                  </Link>
                                  <button onClick={() => removeModel(provider, m.id)} className="text-gray-300 hover:text-red-500">
                                    <Trash2 className="w-4 h-4" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}

                <div className="flex items-center gap-2 mt-3 px-1">
                  <input
                    type="text"
                    placeholder={t('models.addModelIdManually')}
                    value={newModel[provider] || ''}
                    onChange={(e) => setNewModel((s) => ({ ...s, [provider]: e.target.value }))}
                    onKeyDown={(e) => { if (e.key === 'Enter') addModel(provider); }}
                    className={`${inputCls} flex-1 max-w-xs`}
                  />
                  <button
                    onClick={() => addModel(provider)}
                    className="flex items-center gap-1 px-3 py-1 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-100 text-xs font-medium"
                  >
                    <Plus className="w-3.5 h-3.5" /> {t('models.add')}
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
      </fieldset>
    </div>
  );
}

// ── Usage tab ─────────────────────────────────────────────────────────────────

function UsageTab() {
  const { t } = useI18n();
  const { selectedWorkspace } = useWorkspace();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);   // the first load starts immediately
  const [scopeWorkspace, setScopeWorkspace] = useState(true);
  const [since, setSince] = useState('');
  const [until, setUntil] = useState('');

  const load = useCallback(() => {
    const params = {};
    if (scopeWorkspace && selectedWorkspace && selectedWorkspace !== 'default') params.workspace = selectedWorkspace;
    if (since) params.since = since;
    if (until) params.until = until + 'T23:59:59';
    getModelsUsage(params)
      .then(({ data }) => setData(data))
      .catch((e) => console.error('Error loading usage:', e))
      .finally(() => setLoading(false));
  }, [scopeWorkspace, selectedWorkspace, since, until]);

  useEffect(() => { load(); }, [load]);

  const rows = data?.rows || [];
  const totals = data?.totals || { runs: 0, inbound_tokens: 0, cached_tokens: 0, outbound_tokens: 0, total_tokens: 0, cost: 0 };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-4 bg-white border border-gray-200 rounded-xl p-4">
        <label className="flex items-center gap-2 text-sm text-gray-600">
          <input type="checkbox" checked={scopeWorkspace} onChange={(e) => setScopeWorkspace(e.target.checked)} className="w-4 h-4 accent-indigo-600" />
          {t('models.limitToWorkspace', { scope: selectedWorkspace && selectedWorkspace !== 'default' ? selectedWorkspace : t('models.allWorkspaces') })}
        </label>
        <div className="flex flex-col">
          <span className="text-xs text-gray-400 mb-1">{t('models.from')}</span>
          <DateInput value={since} onChange={setSince} className={inputCls} />
        </div>
        <div className="flex flex-col">
          <span className="text-xs text-gray-400 mb-1">{t('models.to')}</span>
          <DateInput value={until} onChange={setUntil} className={inputCls} />
        </div>
        <button
          onClick={load}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-100 text-sm font-medium"
        >
          {loading ? <Loader className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />} {t('models.refresh')}
        </button>
      </div>

      {/* Summary cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          { label: t('models.totals.runs'), value: fmtInt(totals.runs) },
          { label: t('models.totals.inputTokens'), value: fmtTokens(totals.inbound_tokens) },
          { label: t('models.totals.outputTokens'), value: fmtTokens(totals.outbound_tokens) },
          { label: t('models.totals.estCost'), value: fmtCost(totals.cost) },
        ].map((c) => (
          <div key={c.label} className="bg-white border border-gray-200 rounded-xl p-4">
            <p className="text-xs text-gray-400 uppercase tracking-wider">{c.label}</p>
            {/* No zeros before the first answer. */}
            <p className="text-2xl font-bold text-gray-800 mt-1">{!data && loading ? '–' : c.value}</p>
          </div>
        ))}
      </div>

      <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-gray-400 uppercase tracking-wider bg-gray-50">
              <th className="px-4 py-2 font-medium">{t('models.provider')}</th>
              <th className="px-4 py-2 font-medium">{t('models.model')}</th>
              <th className="px-4 py-2 font-medium text-right">{t('models.runs')}</th>
              <th className="px-4 py-2 font-medium text-right">{t('models.input')}</th>
              <th className="px-4 py-2 font-medium text-right" title={t('models.cachedHint')}>{t('models.cached')}</th>
              <th className="px-4 py-2 font-medium text-right">{t('models.output')}</th>
              <th className="px-4 py-2 font-medium text-right">{t('models.total')}</th>
              <th className="px-4 py-2 font-medium text-right">{t('models.avgMs')}</th>
              <th className="px-4 py-2 font-medium text-right">{t('models.estCost')}</th>
            </tr>
          </thead>
          <tbody>
            {!data && loading ? (
              <tr><td colSpan={9}><PageLoader size="sm" /></td></tr>
            ) : rows.length === 0 ? (
              <tr><td colSpan={9} className="ah-empty-cell px-4 py-8 text-center text-gray-400">{t('models.noUsageRecordedForThis')}</td></tr>
            ) : rows.map((r) => {
              const cfg = providerConfig(r.provider);
              return (
                <tr key={`${r.provider}:${r.model}`} className="border-t border-gray-100 hover:bg-gray-50">
                  <td className="px-4 py-2">
                    <span className={`px-2 py-0.5 rounded border text-xs font-medium ${cfg.color}`}>{cfg.label}</span>
                  </td>
                  <td className="px-4 py-2 font-mono text-gray-700">{r.model}</td>
                  <td className="px-4 py-2 text-right">{fmtInt(r.runs)}</td>
                  <td className="px-4 py-2 text-right">{fmtTokens(r.inbound_tokens)}</td>
                  <td className="px-4 py-2 text-right text-gray-500" title={t('models.cachedHint')}>
                    {r.cached_tokens > 0 ? fmtTokens(r.cached_tokens) : <span className="text-gray-300">—</span>}
                  </td>
                  <td className="px-4 py-2 text-right">{fmtTokens(r.outbound_tokens)}</td>
                  <td className="px-4 py-2 text-right font-medium">{fmtTokens(r.total_tokens)}</td>
                  <td className="px-4 py-2 text-right text-gray-500">{fmtInt(r.avg_duration_ms)}</td>
                  <td className="px-4 py-2 text-right">{r.cost > 0 ? fmtCost(r.cost) : <span className="text-gray-300">—</span>}</td>
                </tr>
              );
            })}
          </tbody>
          {rows.length > 0 && (
            <tfoot>
              <tr className="border-t-2 border-gray-200 font-semibold text-gray-700 bg-gray-50">
                <td className="px-4 py-2" colSpan={2}>{t('models.total')}</td>
                <td className="px-4 py-2 text-right">{fmtInt(totals.runs)}</td>
                <td className="px-4 py-2 text-right">{fmtTokens(totals.inbound_tokens)}</td>
                <td className="px-4 py-2 text-right">{fmtTokens(totals.cached_tokens)}</td>
                <td className="px-4 py-2 text-right">{fmtTokens(totals.outbound_tokens)}</td>
                <td className="px-4 py-2 text-right">{fmtTokens(totals.total_tokens)}</td>
                <td className="px-4 py-2"></td>
                <td className="px-4 py-2 text-right">{fmtCost(totals.cost)}</td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      <p className="text-xs text-gray-400">
        {t('models.usageFootnote')}
      </p>
    </div>
  );
}

// ── Special models tab ────────────────────────────────────────────────────────

/**
 * The special models (providers/special.py) of the workspace picked in the
 * header: the same form as the workspace settings' Special models section,
 * so the two never drift.
 */
function SpecialModelsTab() {
  const { selectedWorkspace } = useWorkspace();
  const workspace = selectedWorkspace || 'default';
  return (
    <div className="max-w-3xl space-y-4 pt-2">
      <WorkspaceSpecialModels key={workspace} workspace={workspace} />
    </div>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────────

export default function Models() {
  const { t } = useI18n();
  const admin = canAdminister(useAuth());
  // The tab lives in the address (?tab=local), so other pages can link to it.
  const [params, setParams] = useSearchParams();
  const TABS = [
    { id: 'catalog', label: t('models.tabs.catalog'), icon: Cpu },
    { id: 'local', label: t('localModels.tab'), icon: HardDrive },
    { id: 'special', label: t('models.tabs.special'), icon: Sparkles },
    { id: 'cache', label: t('models.tabs.cache'), icon: Database },
    { id: 'endpoint', label: t('models.tabs.endpoint'), icon: Plug },
    { id: 'usage', label: t('models.tabs.usage'), icon: BarChart3 },
  ];
  const tab = TABS.some((d) => d.id === params.get('tab')) ? params.get('tab') : 'catalog';
  const setTab = (id) => setParams(id === 'catalog' ? {} : { tab: id }, { replace: true });
  return (
    <PageContainer>
      <PageHeader
        icon={Brain}
        title={t('models.models')}
        description={t('models.theCatalogOfProvidersAnd')}
      />
      <div className={`${TAB_ROW_GAP} ${PHONE_ROW_BLEED}`}>
      <TabStrip className={`${PAGE_TABS} gap-1 ${PHONE_ROW_PAD}`} wrap={false}>
        {TABS.map((tabDef) => {
          const Icon = tabDef.icon;
          const active = tab === tabDef.id;
          return (
            <button
              key={tabDef.id}
              onClick={() => setTab(tabDef.id)}
              aria-current={active ? 'page' : undefined}
              className={tabClass(active)}
            >
              <Icon className="w-4 h-4" /> {tabDef.label}
            </button>
          );
        })}
      </TabStrip>
      </div>
      {tab === 'catalog' && <CatalogTab />}
      {tab === 'local' && (
        <fieldset disabled={!admin} className="min-w-0 border-0 p-0 m-0">
          {!admin && <p className="mb-3 rounded-lg px-4 py-2 text-sm bg-gray-50 text-gray-600 border border-gray-200">{t('modelPolicy.models.readOnly')}</p>}
          <LocalTab />
        </fieldset>
      )}
      {tab === 'special' && <SpecialModelsTab />}
      {tab === 'cache' && (
        <fieldset disabled={!admin} className="min-w-0 border-0 p-0 m-0">
          {!admin && <p className="mb-3 rounded-lg px-4 py-2 text-sm bg-gray-50 text-gray-600 border border-gray-200">{t('modelPolicy.models.readOnly')}</p>}
          <CacheTab />
        </fieldset>
      )}
      {tab === 'endpoint' && <ServingSection />}
      {tab === 'usage' && <UsageTab />}
    </PageContainer>
  );
}
