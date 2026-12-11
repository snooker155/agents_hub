import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  Activity, Box, ChevronDown, ChevronRight, Cpu, Globe, MessageSquare, RefreshCw,
  Search, Server, Square, SquareTerminal,
} from 'lucide-react';

import { getInstances, stopInstance } from '../api';
import { useStreamEvent, useLiveRefetch } from './stream';
import { CARRIER_MODE_ICONS, KIND_ICONS, STATE_STYLES, displayState, formatDuration, relativeTime } from './instanceUtils';
import { useI18n } from '../i18n';
import { ListLoadMore, ListPagingControls } from './ListPaging';
import { useListPaging } from './listPagingState';

/*
 * The list of live agent copies, shared by the Instances page and the per-agent
 * Instances tab.
 *
 * Two things make this list different from Messages. It shows *copies*, not the
 * work they did — a node sitting in standby has no run in flight and still
 * belongs here. And it is built for a thousand rows: the server filters,
 * orders and pages in SQL, updates arrive as per-row deltas that patch one line
 * instead of refetching the list, and identical copies of one agent collapse
 * into a group you expand only when you care.
 */

export function StateBadge({ state, t }) {
  const style = STATE_STYLES[state] || STATE_STYLES.finished;
  return (
    <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium ${style.badge}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${style.dot}`} />
      {t(`instances.states.${state}`, { defaultValue: state })}
    </span>
  );
}

/** Carrier cell: a resident instance shows its process kind and, if published,
 * a small globe marker; a container carrier still points at the Containers page. */
function CarrierCell({ instance, t }) {
  if (instance.resident) {
    const CarrierIcon = CARRIER_MODE_ICONS[instance.carrier_mode] || Server;
    return (
      <span className="inline-flex items-center gap-1.5">
        <span className="text-xs text-gray-600 inline-flex items-center gap-1">
          <CarrierIcon className="w-3 h-3" />
          {instance.carrier_mode === 'docker' ? t('instances.carrier.container') : t('instances.carrier.local')}
        </span>
        {instance.is_exposed && (
          <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded-full" title={t('instances.carrier.published')}>
            <Globe className="w-2.5 h-2.5" />
          </span>
        )}
      </span>
    );
  }
  if (instance.container_name) {
    return (
      <Link to="/containers" onClick={(e) => e.stopPropagation()}
            className="text-xs text-indigo-600 hover:underline inline-flex items-center gap-1">
        <Box className="w-3 h-3" />{instance.container_name}
      </Link>
    );
  }
  return <span className="text-xs text-gray-400">{t('instances.carrier.local')}</span>;
}

function InstanceRow({ instance, showAgent, onStop, onTerminal, busy, t }) {
  const KindIcon = KIND_ICONS[instance.kind] || Activity;
  const navigate = useNavigate();
  const href = `/instances/${instance.instance_id}`;
  // The whole row opens the instance; the links inside it go where they say
  // and the stop button stops, so each of those stops the click here.
  const open = (e) => {
    if (e.defaultPrevented) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey) { window.open(href, '_blank'); return; }
    navigate(href);
  };
  return (
    <tr
      onClick={open}
      onKeyDown={(e) => { if (e.key === 'Enter' && e.target === e.currentTarget) navigate(href); }}
      tabIndex={0}
      role="link"
      aria-label={instance.label || instance.instance_id}
      className="border-b border-gray-100 hover:bg-gray-50 transition-colors cursor-pointer focus:outline-none focus-visible:bg-indigo-50"
    >
      <td className="px-3 py-2">
        <div className="flex items-center gap-2 min-w-0">
          <KindIcon className="w-4 h-4 text-gray-400 shrink-0" />
          <Link to={href} onClick={(e) => e.stopPropagation()}
                className="text-sm font-medium text-gray-900 hover:text-indigo-600 truncate">
            {instance.label || instance.instance_id}
          </Link>
        </div>
        {instance.task_title && (
          <div className="text-[11px] text-gray-400 truncate pl-6">{instance.task_title}</div>
        )}
        {instance.service_id && (
          <div className="text-[11px] text-gray-400 truncate pl-6">
            <Link to={`/services/${instance.service_id}`} onClick={(e) => e.stopPropagation()}
                  className="inline-flex items-center gap-1 hover:text-indigo-600">
              <Cpu className="w-3 h-3" />
              {t('instances.replicaOf', { service: instance.service_name || instance.service_id })}
            </Link>
          </div>
        )}
      </td>
      {showAgent && (
        <td className="px-3 py-2 whitespace-nowrap">
          {instance.agent_id ? (
            <Link to={`/agents/${instance.agent_id}`} onClick={(e) => e.stopPropagation()}
                  className="text-xs text-gray-600 hover:text-indigo-600">{instance.agent_id}</Link>
          ) : (
            <span className="text-xs text-gray-400">{t('instances.kinds.runner')}</span>
          )}
        </td>
      )}
      <td className="px-3 py-2 whitespace-nowrap"><StateBadge state={displayState(instance)} t={t} /></td>
      <td className="px-3 py-2 max-w-[280px]">
        <div className="text-xs text-gray-600 truncate" title={instance.last_activity || ''}>
          {instance.last_activity || <span className="text-gray-300">—</span>}
        </div>
        <div className="text-[11px] text-gray-400">{relativeTime(instance.last_activity_at, t)}</div>
      </td>
      <td className="px-3 py-2 text-xs text-gray-600 whitespace-nowrap text-right">
        {instance.runs_count || 0}
      </td>
      <td className="px-3 py-2 text-xs text-gray-600 whitespace-nowrap text-right">
        {(instance.total_tokens || 0).toLocaleString()}
      </td>
      <td className="px-3 py-2 text-xs text-gray-600 whitespace-nowrap text-right">
        {formatDuration(instance.total_duration_ms)}
      </td>
      <td className="px-3 py-2 whitespace-nowrap"><CarrierCell instance={instance} t={t} /></td>
      <td className="px-3 py-2 whitespace-nowrap text-right">
        <div className="inline-flex items-center gap-1">
          <Link to={href} onClick={(e) => e.stopPropagation()}
                title={t('instances.actions.message')}
                className="p-1.5 rounded hover:bg-indigo-50 text-indigo-600">
            <MessageSquare className="w-3.5 h-3.5" />
          </Link>
          {/* A shell in the replica's container (components/terminal), where the page offers one. */}
          {onTerminal && instance.carrier_mode === 'docker' && instance.container_name && instance.is_live && (
            <button type="button" onClick={(e) => { e.stopPropagation(); onTerminal(instance); }}
                    title={t('terminal.openReplicaHint')} aria-label={t('terminal.open')}
                    className="p-1.5 rounded hover:bg-gray-100 text-gray-600">
              <SquareTerminal className="w-3.5 h-3.5" />
            </button>
          )}
          {['active', 'starting'].includes(displayState(instance)) && (
            <button type="button" onClick={(e) => { e.stopPropagation(); onStop(instance); }} disabled={busy}
                    title={t('instances.actions.stop')}
                    className="p-1.5 rounded hover:bg-red-50 text-red-600 disabled:opacity-40">
              <Square className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </td>
    </tr>
  );
}

const LIVE_STATES = ['starting', 'active', 'standby'];

/** The states the picked chips stand for, comma-separated for the API. */
function chipStates(chips) {
  const states = new Set();
  chips.forEach((c) => (c === 'live' ? LIVE_STATES : [c]).forEach((s) => states.add(s)));
  return [...states].join(',');
}

export default function InstanceList({
  agentId = null,
  serviceId = null,
  workspace = undefined,
  liveUpdates = true,
  showFilters = true,
  showAgentColumn = true,
  defaultLiveOnly = false,
  onTerminal = null,
  // A change asks for the rows again (a Refresh button on the page around it).
  reloadKey = 0,
}) {
  const { t } = useI18n();
  const [items, setItems] = useState([]);
  const [counts, setCounts] = useState({});
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busyIds, setBusyIds] = useState({});
  const [collapsed, setCollapsed] = useState({});

  const [filterKind, setFilterKind] = useState('');
  // The state chips picked; they add up (`live` stands for every working state).
  const [chips, setChips] = useState(defaultLiveOnly ? ['live'] : []);
  const [query, setQuery] = useState('');
  const [grouped, setGrouped] = useState(false);

  const showAgent = showAgentColumn && !agentId;
  // Sort keys the backend orders by (instances/store.py INSTANCE_SORTS);
  // `live` is its default, working copies first.
  const sortKeys = [
    'live', 'activity', 'started', 'label', ...(showAgent ? ['agent'] : []),
    'state', 'runs', 'tokens', 'duration',
  ];
  const paging = useListPaging('instances', {
    sorts: sortKeys,
    defaultSort: 'live',
    resetOn: [workspace, agentId, serviceId, chips.join(','), filterKind, query.trim()],
  });

  const params = useMemo(() => ({
    workspace,
    agent_id: agentId || undefined,
    service_id: serviceId || undefined,
    state: chipStates(chips) || undefined,
    kind: filterKind || undefined,
    q: query.trim() || undefined,
    ...paging.params,
  }), [workspace, agentId, serviceId, chips, filterKind, query, paging.params]);

  const fetchPage = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getInstances(params);
      const data = res.data || {};
      setItems(data.items || []);
      setCounts(data.counts || {});
      setTotal(data.total || 0);
    } catch (e) {
      console.error('Failed to load instances', e);
      setItems([]); setTotal(0);
    } finally {
      setLoading(false);
    }
  }, [params]);

  // Debounce the search box so typing does not fire a query per keystroke.
  const searchTimer = useRef(null);
  useEffect(() => {
    if (searchTimer.current) clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => fetchPage(), query ? 250 : 0);
    return () => { if (searchTimer.current) clearTimeout(searchTimer.current); };
  }, [fetchPage, query]);

  // A refetch asked for by deltas: one per window however many arrive.
  const deltaRefetch = useRef(null);
  useEffect(() => () => { if (deltaRefetch.current) clearTimeout(deltaRefetch.current); }, []);
  const fetchPageRef = useRef(fetchPage);
  useEffect(() => { fetchPageRef.current = fetchPage; }, [fetchPage]);
  const scheduleRefetch = useCallback(() => {
    if (deltaRefetch.current) return;
    deltaRefetch.current = setTimeout(() => {
      deltaRefetch.current = null;
      fetchPageRef.current();
    }, 1000);
  }, []);

  // Per-row deltas: patch the line in place. A delta for a row we do not hold
  // (a copy that was just created, or one that now matches the filter), or one
  // that changes a row's state (the counts, the state filter and the `live`
  // order all depend on it), also asks for a debounced refetch.
  const itemsRef = useRef(items);
  useEffect(() => { itemsRef.current = items; }, [items]);
  useStreamEvent('app', 'instances.delta', useCallback((ev) => {
    if (!liveUpdates || !Array.isArray(ev.items)) return;
    const held = new Map(itemsRef.current.map((i) => [i.instance_id, i]));
    const relevant = ev.items.filter((d) => !(agentId && d.agent_id && d.agent_id !== agentId)
      && !(workspace && d.workspace && d.workspace !== workspace));
    if (!relevant.length) return;
    if (relevant.some((d) => {
      const current = held.get(d.instance_id);
      return !current || (d.state && d.state !== current.state);
    })) scheduleRefetch();
    setItems((prev) => {
      if (!prev.length) return prev;
      const byId = new Map(prev.map((i) => [i.instance_id, i]));
      let touched = false;
      for (const delta of relevant) {
        const current = byId.get(delta.instance_id);
        if (!current) continue;
        byId.set(delta.instance_id, { ...current, ...delta });
        touched = true;
      }
      return touched ? prev.map((i) => byId.get(i.instance_id) || i) : prev;
    });
  }, [liveUpdates, agentId, workspace, scheduleRefetch]));

  useLiveRefetch(() => fetchPage(), {
    type: 'instances.changed', enabled: liveUpdates,
  });

  // The first load is the search effect's; only a later change refetches.
  const shownReloadKey = useRef(reloadKey);
  useEffect(() => {
    if (shownReloadKey.current === reloadKey) return;
    shownReloadKey.current = reloadKey;
    fetchPageRef.current();
  }, [reloadKey]);

  const handleStop = async (instance) => {
    setBusyIds((b) => ({ ...b, [instance.instance_id]: true }));
    // The badge turns at the click; the server's delta confirms it.
    setItems((prev) => prev.map((i) => (i.instance_id === instance.instance_id
      ? { ...i, carrier_status: i.resident ? 'stopping' : i.carrier_status } : i)));
    try {
      await stopInstance(instance.instance_id);
      await fetchPage();
    } catch (e) {
      console.error('Failed to stop instance', e);
    } finally {
      setBusyIds((b) => { const next = { ...b }; delete next[instance.instance_id]; return next; });
    }
  };

  const groups = useMemo(() => {
    if (!grouped) return null;
    const map = new Map();
    for (const item of items) {
      const key = item.agent_id || '—';
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(item);
    }
    return [...map.entries()].sort((a, b) => b[1].length - a[1].length);
  }, [grouped, items]);

  const columns = (
    <tr className="text-[11px] uppercase tracking-wide text-gray-400 border-b border-gray-200">
      <th className="px-3 py-2 text-left font-medium">{t('instances.columns.instance')}</th>
      {showAgent && <th className="px-3 py-2 text-left font-medium">{t('instances.columns.agent')}</th>}
      <th className="px-3 py-2 text-left font-medium">{t('instances.columns.state')}</th>
      <th className="px-3 py-2 text-left font-medium">{t('instances.columns.doing')}</th>
      <th className="px-3 py-2 text-right font-medium">{t('instances.columns.runs')}</th>
      <th className="px-3 py-2 text-right font-medium">{t('instances.columns.tokens')}</th>
      <th className="px-3 py-2 text-right font-medium">{t('instances.columns.duration')}</th>
      <th className="px-3 py-2 text-left font-medium">{t('instances.columns.carrier')}</th>
      <th className="px-3 py-2" />
    </tr>
  );

  return (
    <div className="space-y-3">
      {/* Counts strip — the whole point of the page: what is alive right now. */}
      <div className="flex flex-wrap items-center gap-2">
        {['live', 'active', 'standby', 'finished', 'stopped', 'failed'].map((key) => (
          <button
            key={key}
            type="button"
            aria-pressed={chips.includes(key)}
            onClick={() => setChips((v) => (v.includes(key) ? v.filter((k) => k !== key) : [...v, key]))}
            className={`px-2.5 py-1 rounded-lg border text-xs transition-colors ${
              chips.includes(key)
                ? 'border-indigo-300 bg-indigo-50 text-indigo-700'
                : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'
            }`}
          >
            {/* No "0" before the first answer. */}
            <span className="font-semibold">{loading && !Object.keys(counts).length ? '–' : counts[key] ?? 0}</span>{' '}
            {t(`instances.counts.${key}`)}
          </button>
        ))}
      </div>

      {showFilters && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('instances.filters.searchPlaceholder')}
              className="pl-8 pr-3 py-1.5 text-sm border border-gray-200 rounded-lg w-64 bg-white"
            />
          </div>
          {/* A service's copies are all its own agent's replicas: no kind or agent to pick. */}
          {!serviceId && (
            <>
              <select value={filterKind} onChange={(e) => setFilterKind(e.target.value)}
                      className="px-2 py-1.5 text-sm border border-gray-200 rounded-lg bg-white">
                <option value="">{t('instances.filters.allKinds')}</option>
                {Object.keys(KIND_ICONS).map((k) => (
                  <option key={k} value={k}>{t(`instances.kinds.${k}`)}</option>
                ))}
              </select>
              <label className="inline-flex items-center gap-1.5 text-xs text-gray-600 px-2">
                <input type="checkbox" checked={grouped} onChange={(e) => setGrouped(e.target.checked)} />
                {t('instances.filters.groupByAgent')}
              </label>
            </>
          )}
          <ListPagingControls paging={paging} options={sortKeys} compact />
          <button type="button" onClick={() => fetchPage()}
                  className="p-1.5 rounded-lg border border-gray-200 bg-white text-gray-500 hover:bg-gray-50"
                  title={t('instances.actions.refresh')}>
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      )}

      <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
        {loading && !items.length ? (
          <div className="ah-wait p-8 text-center text-sm text-gray-400">{t('instances.loading')}</div>
        ) : !items.length ? (
          <div className="ah-empty p-8 text-center">
            <Activity className="w-8 h-8 text-gray-300 mx-auto mb-2" />
            {chips.length > 0 && (counts.total ?? 0) > 0 ? (
              <>
                <div className="text-sm text-gray-500">
                  {chips.length === 1 && chips[0] === 'live' ? t('instances.empty.noLive') : t('instances.empty.noMatch')}
                </div>
                <button type="button" onClick={() => setChips([])}
                        className="text-xs text-indigo-600 hover:underline mt-1">
                  {t('instances.empty.showAll', { count: counts.total })}
                </button>
              </>
            ) : (
              <>
                <div className="text-sm text-gray-500">{t('instances.empty.title')}</div>
                <div className="text-xs text-gray-400 mt-1">{t('instances.empty.hint')}</div>
              </>
            )}
          </div>
        ) : grouped ? (
          <div>
            {groups.map(([agent, rows]) => {
              const isCollapsed = collapsed[agent];
              const live = rows.filter((r) => r.is_live).length;
              return (
                <div key={agent} className="border-b border-gray-100 last:border-0">
                  <button
                    type="button"
                    onClick={() => setCollapsed((c) => ({ ...c, [agent]: !c[agent] }))}
                    className="w-full flex items-center gap-2 px-3 py-2 hover:bg-gray-50 text-left"
                  >
                    {isCollapsed ? <ChevronRight className="w-4 h-4 text-gray-400" />
                                 : <ChevronDown className="w-4 h-4 text-gray-400" />}
                    <span className="text-sm font-medium text-gray-800">{agent}</span>
                    <span className="text-xs text-gray-400">
                      {t('instances.groupCount', { live, total: rows.length })}
                    </span>
                  </button>
                  {!isCollapsed && (
                    <div className="overflow-x-auto">
                      <table className="w-full">
                        <thead>{columns}</thead>
                        <tbody>
                          {rows.map((instance) => (
                            <InstanceRow key={instance.instance_id} instance={instance}
                                         showAgent={false} onStop={handleStop} onTerminal={onTerminal}
                                         busy={!!busyIds[instance.instance_id]} t={t} />
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>{columns}</thead>
              <tbody>
                {items.map((instance) => (
                  <InstanceRow key={instance.instance_id} instance={instance}
                               showAgent={showAgent} onStop={handleStop} onTerminal={onTerminal}
                               busy={!!busyIds[instance.instance_id]} t={t} />
                ))}
              </tbody>
            </table>
          </div>
        )}

      </div>
      <ListLoadMore paging={paging} shown={items.length} total={total} loading={loading} />
    </div>
  );
}
