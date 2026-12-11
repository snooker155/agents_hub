import { useState, useEffect, useCallback } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { DollarSign, Loader, Save, RefreshCw, AlertTriangle, ShieldCheck, Download, PieChart, ListOrdered } from 'lucide-react';
import { useWorkspace } from '../components/workspace';
import { getCosts, getBudget, setBudget } from '../api';
import { getAccountingReport, getAccountingReportCsv } from '../api/accounting';
import { saveBlobAs } from '../api/files';

import { PageContainer, PageHeader } from '../components/PageLayout';
import { useI18n } from '../i18n';
import DateInput from '../components/DateInput';
import { usePageChatSubject } from '../components/pageChat/pageChat';
import PageLoader from '../components/PageLoader';
import CostRunsTab from '../components/costs/CostRunsTab';
import { PHONE_ROW_BLEED, PHONE_ROW_PAD } from '../lib/phone';
import { PAGE_TABS, TAB_ROW_GAP, TabStrip } from '../components/PageTabs';
import { tabClass } from '../components/tabClass';
const card = 'bg-white p-6 rounded-xl shadow-sm border border-gray-100';
const inputCls = 'border border-gray-300 rounded-lg px-2 py-1 text-sm focus:outline-none';

const fmtInt = (n) => (n || 0).toLocaleString();
const fmtUsd = (n) => `$${(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// The spend report shows cents' fractions: one person's chat turns cost well under a cent.
const fmtUsd4 = (n) => `$${(n || 0).toLocaleString(undefined, { minimumFractionDigits: 4, maximumFractionDigits: 4 })}`;

// A project row's page. The label falls back to the id for a project deleted
// since (common/costs_report.py), and "(none)" is spend outside any project:
// neither has a page to open.
const projectHref = (r) => (r.key && r.label !== r.key ? `/projects/${encodeURIComponent(r.key)}` : null);

// A row's name cell, a link when the row has a page.
function NameCell({ row, href }) {
  const to = href?.(row);
  return (
    <td className="py-1.5 text-gray-800 truncate max-w-[16rem]" title={row.label}>
      {to ? <Link to={to} className="text-indigo-600 hover:underline">{row.label}</Link> : row.label}
    </td>
  );
}

// One breakdown table (by workspace / agent / model / project). ``href``
// turns a row into a link to its page.
function Breakdown({ title, rows, href }) {
  const { t } = useI18n();
  return (
    <div className={card}>
      <h3 className="text-sm font-semibold text-gray-700 mb-3">{title}</h3>
      {(!rows || rows.length === 0) ? (
        <p className="text-sm text-gray-400">{t('costs.noRecordedSpend')}</p>
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-gray-500 border-b border-gray-100">
              <th className="py-1.5 font-medium">{t('costs.name')}</th>
              <th className="py-1.5 font-medium text-right">{t('costs.runs')}</th>
              <th className="py-1.5 font-medium text-right">{t('costs.tokens')}</th>
              <th className="py-1.5 font-medium text-right" title={t('costs.cachedHint')}>{t('costs.cached')}</th>
              <th className="py-1.5 font-medium text-right">{t('costs.cost')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className="border-b border-gray-50 last:border-0">
                <NameCell row={r} href={href} />
                <td className="py-1.5 text-right text-gray-600">{fmtInt(r.runs)}</td>
                <td className="py-1.5 text-right text-gray-600">{fmtInt(r.total_tokens)}</td>
                {/* Cache reads are a slice of the input tokens already counted
                    in the column to the left, billed at the cheaper rate. */}
                <td className="py-1.5 text-right text-gray-400" title={t('costs.cachedHint')}>
                  {r.cached_tokens > 0 ? fmtInt(r.cached_tokens) : '—'}
                </td>
                <td className="py-1.5 text-right font-medium text-gray-800">{fmtUsd(r.cost)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

const REPORT_GROUP_BY = ['key', 'user', 'project', 'workspace', 'agent', 'model'];

// The report section on the Costs page: spend by key, user, project,
// workspace, agent or model (GET /api/accounting/report, docs/costs.md
// "Report"). Its own date range, independent of the breakdowns above, since
// a report is usually pulled for a specific period (last month's key spend,
// say) rather than the page's default window.
function ReportSection({ t, workspace }) {
  const [groupBy, setGroupBy] = useState('user');
  const [since, setSince] = useState('');
  const [until, setUntil] = useState('');
  const [data, setData] = useState(null);
  // Loading is derived from the filters the report was fetched for.
  const [loadedKey, setLoadedKey] = useState(null);
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState(false);

  const params = { group_by: groupBy, since: since || undefined, until: until || undefined,
    workspace: workspace || undefined };

  const reportKey = `${groupBy}|${since}|${until}|${workspace}`;
  const loading = loadedKey !== reportKey;

  useEffect(() => {
    let ignore = false;
    getAccountingReport({ group_by: groupBy, since: since || undefined, until: until || undefined,
      workspace: workspace || undefined })
      .then(({ data }) => { if (!ignore) { setData(data); setError(''); } })
      .catch((e) => { if (!ignore) setError(e?.response?.data?.detail || t('costs.report.loadFailed')); })
      .finally(() => { if (!ignore) setLoadedKey(reportKey); });
    return () => { ignore = true; };
  }, [groupBy, since, until, workspace, reportKey, t]);

  const exportCsv = async () => {
    setExporting(true);
    try {
      const { data: blob } = await getAccountingReportCsv(params);
      saveBlobAs(blob, `accounting-report-${groupBy}.csv`);
    } catch (e) {
      setError(e?.response?.data?.detail || t('costs.report.exportFailed'));
    } finally {
      setExporting(false);
    }
  };

  const rows = data?.rows || [];
  const totals = data?.totals || { runs: 0, calls: 0, total_tokens: 0, cost: 0 };

  return (
    <div className={card}>
      <div className="flex items-center justify-between flex-wrap gap-3 mb-3">
        <h3 className="text-sm font-semibold text-gray-700">{t('costs.report.title')}</h3>
        <div className="flex items-center gap-2 flex-wrap">
          <select value={groupBy} onChange={(e) => setGroupBy(e.target.value)} className={inputCls}>
            {REPORT_GROUP_BY.map((g) => (
              <option key={g} value={g}>{t(`costs.report.groupBy.${g}`)}</option>
            ))}
          </select>
          <label className="text-xs text-gray-500">{t('costs.from')}</label>
          <DateInput value={since} onChange={setSince} className={inputCls} />
          <label className="text-xs text-gray-500">{t('costs.to')}</label>
          <DateInput value={until} onChange={setUntil} className={inputCls} />
          <button onClick={exportCsv} disabled={exporting || loading}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium bg-gray-100 hover:bg-gray-200 text-gray-700 disabled:opacity-60">
            {exporting ? <Loader className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
            {t('costs.report.exportCsv')}
          </button>
        </div>
      </div>
      {error && (
        <p className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-lg px-3 py-2 mb-3">{error}</p>
      )}
      {loading ? (
        <PageLoader size="sm" label={t('costs.loadingCosts')} />
      ) : rows.length === 0 ? (
        <p className="text-sm text-gray-400">{t('costs.noRecordedSpend')}</p>
      ) : (
        <>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-gray-500 border-b border-gray-100">
                <th className="py-1.5 font-medium">{t('costs.name')}</th>
                <th className="py-1.5 font-medium text-right">{t('costs.report.runs')}</th>
                <th className="py-1.5 font-medium text-right">{t('costs.report.calls')}</th>
                <th className="py-1.5 font-medium text-right">{t('costs.tokens')}</th>
                <th className="py-1.5 font-medium text-right">{t('costs.cost')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key} className="border-b border-gray-50 last:border-0">
                  <NameCell row={r} href={groupBy === 'project' ? projectHref : null} />
                  <td className="py-1.5 text-right text-gray-600">{fmtInt(r.runs)}</td>
                  <td className="py-1.5 text-right text-gray-600">{fmtInt(r.calls)}</td>
                  <td className="py-1.5 text-right text-gray-600">{fmtInt(r.total_tokens)}</td>
                  <td className="py-1.5 text-right font-medium text-gray-800">{fmtUsd4(r.cost)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-gray-200 font-medium text-gray-800">
                <td className="py-1.5">{t('costs.report.total')}</td>
                <td className="py-1.5 text-right">{fmtInt(totals.runs)}</td>
                <td className="py-1.5 text-right">{fmtInt(totals.calls)}</td>
                <td className="py-1.5 text-right">{fmtInt(totals.total_tokens)}</td>
                <td className="py-1.5 text-right">{fmtUsd4(totals.cost)}</td>
              </tr>
            </tfoot>
          </table>
        </>
      )}
    </div>
  );
}

export default function Costs() {
  const { t } = useI18n();
  const { selectedWorkspace } = useWorkspace();
  const [scopeChoice, setScope] = useState('workspace'); // 'workspace' | 'all'
  // Only the default workspace may look across all workspaces; anywhere else
  // the page shows the current workspace and the picker is hidden.
  const isDefaultWorkspace = selectedWorkspace === 'default';
  const scope = isDefaultWorkspace ? scopeChoice : 'workspace';
  const [since, setSince] = useState('');
  const [until, setUntil] = useState('');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);

  // The tab lives in the address (?tab=runs), so a link can open the run list.
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'runs' ? 'runs' : 'overview';
  const setTab = (id) => setParams(id === 'overview' ? {} : { tab: id }, { replace: true });
  // Bumped by Refresh, so the run list refetches along with the breakdowns.
  const [refreshTick, setRefreshTick] = useState(0);

  const [budgetRaw, setBudgetState] = useState(null);
  const [savingBudget, setSavingBudget] = useState(false);

  const wsParam = scope === 'workspace' ? (selectedWorkspace || undefined) : undefined;

  const loadCosts = useCallback(() => {
    setLoading(true);
    getCosts({ workspace: wsParam, since: since || undefined, until: until || undefined })
      .then(({ data }) => setData(data))
      .catch((e) => console.error('Error fetching costs:', e))
      .finally(() => setLoading(false));
  }, [wsParam, since, until]);

  // No workspace means no budget; derived instead of reset in the effect.
  const budget = selectedWorkspace ? budgetRaw : null;

  useEffect(() => {
    // loadCosts is shared with the Refresh button and owns the loading flag.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- shared loader
    loadCosts();
  }, [loadCosts]);
  useEffect(() => {
    if (!selectedWorkspace) return undefined;
    let ignore = false;
    getBudget(selectedWorkspace)
      .then(({ data }) => { if (!ignore) setBudgetState(data); })
      .catch((e) => console.error('Error fetching budget:', e));
    return () => { ignore = true; };
  }, [selectedWorkspace]);

  const saveBudget = async () => {
    if (!selectedWorkspace || !budget) return;
    setSavingBudget(true);
    try {
      const { data } = await setBudget(selectedWorkspace, {
        hard_limit_usd: Number(budget.hard_limit_usd) || 0,
        soft_limit_usd: Number(budget.soft_limit_usd) || 0,
        period: budget.period || 'monthly',
        run_limit_usd: Number(budget.run_limit_usd) || 0,
        fail_closed: !!budget.fail_closed,
      });
      setBudgetState(data);
    } catch (e) {
      console.error('Error saving budget:', e);
    } finally {
      setSavingBudget(false);
    }
  };

  const totals = data?.totals || { runs: 0, total_tokens: 0, cached_tokens: 0, cost: 0 };
  // No zeros in the summary before the first answer.
  const firstLoad = loading && !data;

  // What the page chat is looking at. The costs page has no records to hand
  // over — its subject is a window over runs, and which window is the whole
  // question, so it is described rather than pointed at.
  usePageChatSubject({
    title: t('costs.costsBudgets'),
    hints: [
      `Scope: ${scope === 'workspace' ? (selectedWorkspace || 'the current workspace') : 'all workspaces'}`,
      `Period: ${since || 'the beginning'} to ${until || 'now'}`,
      `Totals on screen: ${totals.runs} runs, ${totals.total_tokens} tokens, $${(totals.cost || 0).toFixed(2)}`,
      budget ? `Budget: soft $${budget.soft_limit_usd}, hard $${budget.hard_limit_usd}, ${budget.period}`
             : 'No budget set for this workspace',
    ].join('\n'),
  });

  return (
    <PageContainer className="space-y-6">
      <PageHeader
        icon={DollarSign}
        title={t('costs.costsBudgets')}
        description={t('costs.estimatedTokenSpendFromRecorded')}
        actions={<>
          {/* The Runs tab draws these in its own filter bar. */}
          {tab === 'overview' && isDefaultWorkspace && (
            <select value={scope} onChange={(e) => setScope(e.target.value)} className={inputCls}>
              <option value="workspace">{t('costs.thisWorkspace')}{selectedWorkspace ? ` (${selectedWorkspace})` : ''}</option>
              <option value="all">{t('costs.allWorkspaces')}</option>
            </select>
          )}
          {tab === 'overview' && <>
            <label className="text-xs text-gray-500">{t('costs.from')}</label>
            <DateInput value={since} onChange={setSince} className={inputCls} />
            <label className="text-xs text-gray-500">{t('costs.to')}</label>
            <DateInput value={until} onChange={setUntil} className={inputCls} />
          </>}
          <button onClick={() => { loadCosts(); setRefreshTick((n) => n + 1); }} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium bg-gray-100 hover:bg-gray-200 text-gray-700">
            <RefreshCw className="w-4 h-4" /> {t('costs.refresh')}
          </button>
        </>}
      />

      {/* The tabs and their content are one block of the page: its space-y
          gap applies to the block as a whole, the tab row keeps its own gap
          (TAB_ROW_GAP) and the blocks inside a tab theirs. */}
      <div>
      <div className={`${TAB_ROW_GAP} ${PHONE_ROW_BLEED}`}>
      <TabStrip className={`${PAGE_TABS} gap-1 ${PHONE_ROW_PAD}`} wrap={false}>
        {[
          { id: 'overview', label: t('costs.tabs.overview'), icon: PieChart },
          { id: 'runs', label: t('costs.tabs.runs'), icon: ListOrdered },
        ].map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            aria-current={tab === id ? 'page' : undefined}
            className={tabClass(tab === id)}
          >
            <Icon className="w-4 h-4" /> {label}
          </button>
        ))}
      </TabStrip>
      </div>

      {tab === 'runs' && (
        <CostRunsTab
          workspace={wsParam} since={since} until={until} setSince={setSince} setUntil={setUntil}
          scope={scope} setScope={setScope} canPickScope={isDefaultWorkspace}
          selectedWorkspace={selectedWorkspace} refreshTick={refreshTick}
        />
      )}

      {tab === 'overview' && <div className="space-y-6">
      {/* Totals */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className={card}>
          <div className="text-xs text-gray-500 uppercase tracking-wide">{t('costs.totalCost')}</div>
          <div className="text-3xl font-bold text-gray-800 mt-1">{firstLoad ? '–' : fmtUsd(totals.cost)}</div>
          {totals.container_cost > 0 && (
            <div className="text-xs text-gray-400 mt-1" title={t('costs.containerHint')}>
              {t('costs.ofWhichContainers', { amount: fmtUsd(totals.container_cost) })}
            </div>
          )}
        </div>
        <div className={card}>
          <div className="text-xs text-gray-500 uppercase tracking-wide">{t('costs.runs')}</div>
          <div className="text-3xl font-bold text-gray-800 mt-1">{firstLoad ? '–' : fmtInt(totals.runs)}</div>
        </div>
        <div className={card}>
          <div className="text-xs text-gray-500 uppercase tracking-wide">{t('costs.totalTokens')}</div>
          <div className="text-3xl font-bold text-gray-800 mt-1">{firstLoad ? '–' : fmtInt(totals.total_tokens)}</div>
          {totals.cached_tokens > 0 && (
            <div className="text-xs text-gray-400 mt-1" title={t('costs.cachedHint')}>
              {t('costs.ofWhichCached', { count: fmtInt(totals.cached_tokens) })}
            </div>
          )}
        </div>
      </div>

      {/* Budget for the selected workspace */}
      {budget && (
        <div className={card}>
          <div className="flex items-center justify-between flex-wrap gap-3 mb-3">
            <h3 className="text-sm font-semibold text-gray-700 flex items-center gap-2">
              {budget.hard_exceeded ? <AlertTriangle className="w-4 h-4 text-red-500" /> : <ShieldCheck className="w-4 h-4 text-emerald-500" />}
              Budget for <span className="text-indigo-600">{selectedWorkspace}</span>
            </h3>
            {budget.enforced && (
              <span className={`text-xs px-2 py-0.5 rounded-full ${budget.hard_exceeded ? 'bg-red-100 text-red-700' : budget.soft_exceeded ? 'bg-amber-100 text-amber-700' : 'bg-emerald-100 text-emerald-700'}`}>
                {fmtUsd(budget.spend)} spent this {budget.period}
                {budget.hard_limit_usd ? ` of ${fmtUsd(budget.hard_limit_usd)}` : ''}
              </span>
            )}
          </div>
          <div className="flex items-end gap-4 flex-wrap">
            <div>
              <label className="block text-xs text-gray-500 mb-1">{t('costs.period')}</label>
              <select value={budget.period} onChange={(e) => setBudgetState({ ...budget, period: e.target.value })} className={inputCls}>
                <option value="monthly">{t('costs.monthly')}</option>
                <option value="daily">{t('costs.daily')}</option>
                <option value="total">{t('costs.allTime')}</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-gray-500 mb-1">{t('costs.softCapUsd')}</label>
              <input type="number" min="0" step="0.01" value={budget.soft_limit_usd}
                onChange={(e) => setBudgetState({ ...budget, soft_limit_usd: e.target.value })} className={`${inputCls} w-28`} />
            </div>
            <div>
              <label className="block text-xs text-gray-500 mb-1">{t('costs.hardCapUsd')}</label>
              <input type="number" min="0" step="0.01" value={budget.hard_limit_usd}
                onChange={(e) => setBudgetState({ ...budget, hard_limit_usd: e.target.value })} className={`${inputCls} w-28`} />
            </div>
            <div>
              <label className="block text-xs text-gray-500 mb-1" title={t('costs.runLimitHint')}>{t('costs.runLimitUsd')}</label>
              <input type="number" min="0" step="0.01" value={budget.run_limit_usd ?? 0}
                onChange={(e) => setBudgetState({ ...budget, run_limit_usd: e.target.value })} className={`${inputCls} w-28`} />
            </div>
            <div className="flex items-center gap-1.5 pb-1.5">
              <input id="budget-fail-closed" type="checkbox" checked={!!budget.fail_closed}
                onChange={(e) => setBudgetState({ ...budget, fail_closed: e.target.checked })}
                title={t('costs.failClosedHint')} className="rounded border-gray-300" />
              <label htmlFor="budget-fail-closed" className="text-xs text-gray-500" title={t('costs.failClosedHint')}>
                {t('costs.failClosed')}
              </label>
            </div>
            <button onClick={saveBudget} disabled={savingBudget}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium bg-indigo-600 hover:bg-indigo-700 text-white disabled:opacity-60">
              {savingBudget ? <Loader className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />} Save
            </button>
          </div>
          <p className="text-xs text-gray-500 mt-3">
            {t('costs.enforcementExplanation')}
          </p>
        </div>
      )}

      {loading ? (
        <PageLoader label={t('costs.loadingCosts')} />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <Breakdown title={t('costs.byModel')} rows={data?.by_model} />
          <Breakdown title={t('costs.byAgent')} rows={data?.by_agent} />
          {scope === 'all' && <Breakdown title={t('costs.byWorkspace')} rows={data?.by_workspace} />}
          <Breakdown title={t('costs.byProject')} rows={data?.by_project} href={projectHref} />
        </div>
      )}

      <ReportSection t={t} workspace={wsParam} />
      </div>}
      </div>
    </PageContainer>
  );
}
