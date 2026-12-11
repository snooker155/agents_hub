import { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useWorkspace } from '../components/workspace';
import { useLiveRefetch } from '../components/stream';
import {
  getSessions,
  stopSession,
  deleteSession,
  getWorkspaces,
} from '../api';
import {
  Square, RefreshCw, X, Clock, Loader, Trash2, Workflow, MessageSquare, PlayCircle,
} from 'lucide-react';

import { PageContainer, PageHeader } from '../components/PageLayout';
import RunStatusBadge from '../components/RunStatusBadge';
import { useI18n, statusLabel } from '../i18n';
import DateInput from '../components/DateInput';
import PageLoader from '../components/PageLoader';
import { ListLoadMore, ListPagingControls } from '../components/ListPaging';
import { useListPaging } from '../components/listPagingState';
// ---- helpers ----------------------------------------------------------------


function duration(started, finished) {
  if (!started) return '—';
  const end = finished ? new Date(finished) : new Date();
  const secs = Math.max(0, Math.round((end - new Date(started)) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m ${rem}s`;
}

// ---- Main page --------------------------------------------------------------

// The default workspace is the overview: it starts on every workspace and
// offers the filter, another workspace locks the page to itself.
const headerScope = ws => (ws && ws !== 'default' ? ws : '');

export default function Sessions() {
  const { t } = useI18n();
  const { selectedWorkspace, liveUpdates } = useWorkspace();
  const navigate = useNavigate();

  const [sessions, setSessions]     = useState([]);
  const [totalSessions, setTotalSessions] = useState(0);
  const [workspaces, setWorkspaces] = useState([]);

  const [filterWorkspace, setFilterWorkspace] = useState(() => headerScope(selectedWorkspace));
  const [filterStatus,    setFilterStatus]    = useState('');
  const [filterFlow,      setFilterFlow]      = useState('');
  const [filterFrom,      setFilterFrom]      = useState('');
  const [filterTo,        setFilterTo]        = useState('');

  // Following the workspace picked in the header: set while rendering when it
  // changes, not mirrored by an effect.
  const [seenSelected, setSeenSelected] = useState(selectedWorkspace);
  if (seenSelected !== selectedWorkspace) {
    setSeenSelected(selectedWorkspace);
    setFilterWorkspace(headerScope(selectedWorkspace));
  }

  const [stopping,     setStopping]     = useState({});
  const [deleting,     setDeleting]     = useState({});
  const [selectedIds,  setSelectedIds]  = useState({});
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const selectAllRef = useRef(null);

  // The workspace filter is only offered in the default workspace. In a specific
  // workspace the page is locked to it and the dropdown is hidden.
  const isDefaultWorkspace = !selectedWorkspace || selectedWorkspace === 'default';
  const effectiveWorkspace = filterWorkspace || '';

  // The Workspace column is only shown in the default workspace. The grid
  // template literals are written out in full so Tailwind's JIT can detect them.
  const mdGridCols = isDefaultWorkspace
    ? 'md:grid-cols-[36px_minmax(0,2.3fr)_1fr_1fr_0.7fr_0.7fr_0.6fr_140px]'
    : 'md:grid-cols-[36px_minmax(0,2.3fr)_1fr_0.7fr_0.7fr_0.6fr_140px]';

  // Sort keys the backend orders by (common/session_service.py); the
  // workspace one only where the Workspace column is shown.
  const sortKeys = isDefaultWorkspace
    ? ['created', 'title', 'messages', 'workspace']
    : ['created', 'title', 'messages'];
  const paging = useListPaging('sessions', {
    sorts: sortKeys,
    defaultSort: 'created',
    resetOn: [effectiveWorkspace, filterStatus, filterFlow, filterFrom, filterTo],
  });
  const pageParams = paging.params;

  // The backend filters, orders and pages in SQL and answers {items, total, ...};
  // the page asks for the one page on screen.
  const [refreshing, setRefreshing] = useState(false);
  // The rows on screen are for this query; a different one shows the loader,
  // derived rather than set inside the effect.
  const queryKey = JSON.stringify([effectiveWorkspace, filterStatus, filterFrom, filterTo, filterFlow, pageParams]);
  const [loadedKey, setLoadedKey] = useState(null);
  const loading = loadedKey !== queryKey;
  // A promise chain, not an async function: the React Compiler lint treats an
  // async function called from an effect as a synchronous setState.
  const fetchSessions = useCallback(() => {
    const params = { ...pageParams };
    if (effectiveWorkspace) params.workspace = effectiveWorkspace;
    if (filterStatus) params.status = filterStatus;
    if (filterFrom)   params.from_date = filterFrom;
    if (filterTo)     params.to_date = filterTo;
    if (filterFlow === 'true')  params.is_flow = true;
    if (filterFlow === 'false') params.is_flow = false;
    return getSessions(params)
      .then((res) => {
        const data = res.data || {};
        const items = Array.isArray(data) ? data : (data.items || []);
        setSessions(items);
        setTotalSessions(Array.isArray(data) ? items.length : (data.total || 0));
      })
      .catch((err) => {
        console.error('Failed to load sessions', err);
      })
      .then(() => setLoadedKey(queryKey));
  }, [effectiveWorkspace, filterStatus, filterFrom, filterTo, filterFlow, pageParams, queryKey]);

  useEffect(() => {
    getWorkspaces().then(r => setWorkspaces(r.data)).catch(() => {});
  }, []);

  useEffect(() => {
    fetchSessions();
  }, [fetchSessions, liveUpdates]);
  useLiveRefetch(() => fetchSessions(), { type: 'sessions.changed', enabled: liveUpdates });

  // Checked rows that left the list are dropped when the list changes (set
  // while rendering, not in an effect).
  const [seenSessions, setSeenSessions] = useState(sessions);
  if (seenSessions !== sessions) {
    setSeenSessions(sessions);
    const visible = new Set(sessions.map(s => s.session_id));
    setSelectedIds(prev => {
      const next = {};
      Object.entries(prev).forEach(([id, checked]) => {
        if (checked && visible.has(id)) next[id] = true;
      });
      return next;
    });
  }

  const handleStop = async (sessionId) => {
    setStopping(s => ({ ...s, [sessionId]: true }));
    try {
      await stopSession(sessionId);
      await fetchSessions();
    } catch (err) {
      console.error('Failed to stop session', err);
    } finally {
      setStopping(s => ({ ...s, [sessionId]: false }));
    }
  };

  const handleDelete = async (session) => {
    if (!session?.session_id) return;
    if (!window.confirm(t('sessions.confirmDelete', { name: session.title || session.session_id }))) return;
    setDeleting(s => ({ ...s, [session.session_id]: true }));
    try {
      await deleteSession(session.session_id);
      setSelectedIds(prev => { const next = { ...prev }; delete next[session.session_id]; return next; });
      await fetchSessions();
    } catch (err) {
      window.alert(err?.response?.data?.detail || t('sessions.deleteFailed'));
    } finally {
      setDeleting(s => ({ ...s, [session.session_id]: false }));
    }
  };

  const checkedIds = sessions.filter(s => selectedIds[s.session_id]).map(s => s.session_id);
  const allSelected = sessions.length > 0 && checkedIds.length === sessions.length;
  const someSelected = checkedIds.length > 0 && !allSelected;

  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someSelected;
  }, [someSelected]);

  const toggleSelectAll = () => {
    if (allSelected) { setSelectedIds({}); return; }
    const next = {};
    sessions.forEach(s => { next[s.session_id] = true; });
    setSelectedIds(next);
  };

  const handleBulkDelete = async () => {
    if (!checkedIds.length) return;
    if (!window.confirm(t('sessions.confirmBulkDelete', { count: checkedIds.length }))) return;
    setBulkDeleting(true);
    try {
      const results = await Promise.all(
        checkedIds.map(async (sid) => {
          try {
            await deleteSession(sid);
            return { sid, ok: true };
          } catch (err) {
            return { sid, ok: false, msg: err?.response?.data?.detail || t('common.failed') };
          }
        })
      );
      const failed = results.filter(r => !r.ok);
      setSelectedIds({});
      await fetchSessions();
      if (failed.length) {
        window.alert(t('sessions.bulkDeletePartial', { count: failed.length, id: failed[0].sid, reason: failed[0].msg }));
      }
    } finally {
      setBulkDeleting(false);
    }
  };

  const allStatuses = ['running', 'completed', 'failed', 'stopped', 'pending', 'awaiting_approval'];
  const hasFilters = filterStatus || filterFrom || filterTo || filterFlow || (isDefaultWorkspace && filterWorkspace);

  return (
    <PageContainer className="space-y-6">
      <PageHeader
        icon={PlayCircle}
        title={t('sessions.sessions')}
        description={t('sessions.processLevelExecutionContextsGrouping')}
        actions={<>
          <button
            onClick={handleBulkDelete}
            disabled={!checkedIds.length || bulkDeleting}
            className="flex items-center gap-2 px-3 py-2 text-sm text-gray-600 bg-white border border-gray-200 rounded-lg hover:bg-red-50 hover:text-red-600 disabled:opacity-40"
          >
            {bulkDeleting ? <Loader className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
            {t('sessions.deleteSelected')}
          </button>
          <button
            onClick={() => { setRefreshing(true); fetchSessions().finally(() => setRefreshing(false)); }}
            disabled={refreshing}
            className="flex items-center gap-2 px-3 py-2 text-sm text-gray-600 bg-white border border-gray-200 rounded-lg hover:bg-gray-50 disabled:opacity-60"
          >
            <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
            {t('sessions.refresh')}
          </button>
        </>}
      />

      {/* Filter bar */}
      <div className="bg-white rounded-xl border border-gray-200 p-4">
        <div className="flex flex-wrap gap-4 items-end">
          {isDefaultWorkspace && (
            <div className="flex-1 min-w-[160px]">
              <label className="block text-xs font-medium text-gray-500 mb-1 uppercase tracking-wider">{t('sessions.workspace')}</label>
              <select
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-700 focus:outline-none"
                value={filterWorkspace}
                onChange={e => setFilterWorkspace(e.target.value)}
              >
                <option value="">{t('sessions.allWorkspaces')}</option>
                {workspaces.map(ws => <option key={ws.name} value={ws.name}>{ws.name}</option>)}
              </select>
            </div>
          )}

          <div className="flex-1 min-w-[140px]">
            <label className="block text-xs font-medium text-gray-500 mb-1 uppercase tracking-wider">{t('sessions.status')}</label>
            <select
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-700 focus:outline-none"
              value={filterStatus}
              onChange={e => setFilterStatus(e.target.value)}
            >
              <option value="">{t('sessions.allStatuses')}</option>
              {allStatuses.map(s => <option key={s} value={s}>{statusLabel(s, t)}</option>)}
            </select>
          </div>

          <div className="flex-1 min-w-[140px]">
            <label className="block text-xs font-medium text-gray-500 mb-1 uppercase tracking-wider">{t('sessions.type')}</label>
            <select
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-700 focus:outline-none"
              value={filterFlow}
              onChange={e => setFilterFlow(e.target.value)}
            >
              <option value="">{t('sessions.allTypes')}</option>
              <option value="true">{t('sessions.flow')}</option>
              <option value="false">{t('sessions.standalone')}</option>
            </select>
          </div>

          <div className="flex-1 min-w-[160px]">
            <label className="block text-xs font-medium text-gray-500 mb-1 uppercase tracking-wider">{t('sessions.from')}</label>
            <DateInput
              mode="datetime"
              valueFormat="iso"
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-700 focus:outline-none"
              value={filterFrom}
              onChange={setFilterFrom}
            />
          </div>

          <div className="flex-1 min-w-[160px]">
            <label className="block text-xs font-medium text-gray-500 mb-1 uppercase tracking-wider">{t('sessions.to')}</label>
            <DateInput
              mode="datetime"
              valueFormat="iso"
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-700 focus:outline-none"
              value={filterTo}
              onChange={setFilterTo}
            />
          </div>

          <ListPagingControls paging={paging} options={sortKeys} />

          {hasFilters && (
            <button
              onClick={() => { setFilterWorkspace(headerScope(selectedWorkspace)); setFilterStatus(''); setFilterFlow(''); setFilterFrom(''); setFilterTo(''); }}
              className="flex items-center gap-1 px-3 py-2 text-sm text-gray-500 hover:text-gray-700 border border-gray-200 rounded-lg hover:bg-gray-50"
            >
              <X className="w-4 h-4" /> {t('sessions.clear')}
            </button>
          )}
        </div>
      </div>

      {/* Sessions list */}
      <div className="space-y-4">
        {loading && !sessions.length ? (
          <div className="bg-white rounded-xl border border-gray-200"><PageLoader /></div>
        ) : sessions.length === 0 ? (
          <div className="ah-empty bg-white rounded-xl border border-gray-200 text-center py-16">
            <Clock className="w-10 h-10 text-gray-300 mx-auto mb-3" />
            <p className="text-gray-500 text-sm">{t('sessions.noSessionsFound')}</p>
            <p className="text-gray-400 text-xs mt-1">{t('sessions.sessionsAreCreatedWhenYou')}</p>
          </div>
        ) : (
          <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
            <div className={`hidden md:grid ${mdGridCols} gap-3 px-4 py-3 text-[11px] font-semibold uppercase tracking-wide text-gray-500 bg-gray-50 border-b border-gray-200`}>
              <div className="flex items-center justify-center">
                <input
                  ref={selectAllRef}
                  type="checkbox"
                  checked={allSelected}
                  onChange={toggleSelectAll}
                  className="h-4 w-4 rounded border-gray-300 text-indigo-600"
                />
              </div>
              <div>{t('sessions.session')}</div>
              <div className="text-center">{t('sessions.status')}</div>
              {isDefaultWorkspace && <div className="text-center">{t('sessions.workspace')}</div>}
              <div className="text-center">{t('sessions.messages')}</div>
              <div className="text-center">{t('sessions.duration')}</div>
              <div className="text-center">{t('sessions.type')}</div>
              <div className="text-right">{t('sessions.actions')}</div>
            </div>
            <div className="divide-y divide-gray-100">
              {sessions.map(session => (
                <div
                  key={session.session_id}
                  role="button"
                  tabIndex={0}
                  onClick={() => navigate(`/sessions/${session.session_id}`)}
                  onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); navigate(`/sessions/${session.session_id}`); } }}
                  className={`grid grid-cols-1 ${mdGridCols} gap-3 px-4 py-3 hover:bg-indigo-50/40 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-inset`}
                >
                  <div className="hidden md:flex items-center justify-center">
                    <input
                      type="checkbox"
                      checked={!!selectedIds[session.session_id]}
                      onChange={() => setSelectedIds(prev => ({ ...prev, [session.session_id]: !prev[session.session_id] }))}
                      onClick={e => e.stopPropagation()}
                      className="h-4 w-4 rounded border-gray-300 text-indigo-600"
                    />
                  </div>

                  <div className="min-w-0">
                    <div className="font-medium text-gray-900 truncate">
                      {session.title || <span className="text-gray-400 italic">{t('sessions.untitled')}</span>}
                    </div>
                    <div className="text-xs text-gray-500 mt-1 truncate">{session.session_id}</div>
                    {(session.agents || []).length > 0 && (
                      <div className="text-xs text-gray-400 mt-0.5 truncate">
                        {session.agents.join(', ')}
                      </div>
                    )}
                  </div>

                  <div className="md:self-center md:flex md:justify-center">
                    <RunStatusBadge status={session.status} />
                  </div>

                  {isDefaultWorkspace && (
                    <div className="text-sm text-gray-700 md:self-center md:text-center">
                      {session.workspace || '—'}
                    </div>
                  )}

                  <div className="text-sm text-gray-700 md:self-center md:text-center">
                    <span className="inline-flex items-center gap-1 text-xs text-gray-600">
                      <MessageSquare className="w-3 h-3" />
                      {session.message_count || 0}
                    </span>
                  </div>

                  <div className="text-sm text-gray-700 md:self-center md:text-center text-xs">
                    {duration(session.created_at, session.finished_at)}
                  </div>

                  <div className="md:self-center md:flex md:justify-center">
                    {session.is_flow ? (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-violet-100 text-violet-700">
                        <Workflow className="w-3 h-3" />
                        {t('sessions.flow')}
                      </span>
                    ) : (
                      <span className="text-xs text-gray-400">—</span>
                    )}
                  </div>

                  <div className="flex md:justify-end md:self-center">
                    <div className="inline-flex items-center gap-2">
                      {session.status === 'running' && (
                        <button
                          onClick={e => { e.stopPropagation(); handleStop(session.session_id); }}
                          disabled={stopping[session.session_id]}
                          title={t('sessions.stopAllRunsInSession')}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs text-gray-600 border border-gray-200 rounded-md hover:bg-red-50 hover:text-red-600 disabled:opacity-40"
                        >
                          {stopping[session.session_id]
                            ? <Loader className="w-3.5 h-3.5 animate-spin" />
                            : <Square className="w-3.5 h-3.5" />}
                          {t('common.stop')}
                        </button>
                      )}
                      <button
                        onClick={e => { e.stopPropagation(); handleDelete(session); }}
                        disabled={deleting[session.session_id] || session.status === 'running'}
                        title={session.status === 'running' ? t('sessions.stopBeforeDeleting') : t('sessions.deleteSession')}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs text-gray-600 border border-gray-200 rounded-md hover:bg-red-50 hover:text-red-600 disabled:opacity-40"
                      >
                        {deleting[session.session_id]
                          ? <Loader className="w-3.5 h-3.5 animate-spin" />
                          : <Trash2 className="w-3.5 h-3.5" />}
                        {t('common.delete')}
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <ListLoadMore paging={paging} shown={sessions.length} total={totalSessions} loading={loading} />
    </PageContainer>
  );
}
