import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { KeyRound, Loader, Plus, Trash2 } from 'lucide-react';
import {
  deleteWorkspaceSecret, getUsers, getWorkspaceSecrets, setWorkspaceSecret, setWorkspaceSecretHosts,
} from '../../api';
import { MULTI, useAuth } from '../auth';
import { useI18n } from '../../i18n';
import AgentPicker from '../chat/AgentPicker';

const inputCls = 'border border-gray-200 rounded-lg px-2 py-1 text-xs '
  + ' focus:outline-none';
// The add form's fields stand as tall as the agent picker's field beside them.
const fieldCls = 'border border-gray-200 rounded-lg px-3 h-[42px] text-sm focus:outline-none';

// Mirrors common/secrets.NAME_RE: a secret becomes an environment variable.
const NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

const EMPTY_DRAFT = { name: '', value: '', agent_id: '', user_id: '', hosts: '' };

// "a.com, b.org" as the list the backend takes (it normalises the rest).
const splitHosts = (text) => String(text || '').split(/[\s,]+/).map((h) => h.trim()).filter(Boolean);

// The row's hosts box grows with its text (in mono a ch is a character), so a
// long list is read whole rather than scrolled inside a short box.
const hostsWidth = (text, min) => ({ width: `${Math.min(64, Math.max(min, String(text || '').length + 3))}ch` });

/**
 * The workspace's secrets: names, scopes and a hint, never a value.
 *
 * Unlike the members card this renders in every mode, because one operator
 * has keys to keep out of `.env` too. In `multi` mode the backend answers only
 * the workspace's owner or an admin, so a 403 or 404 on the first load hides
 * the card rather than showing an error where a card should be.
 *
 * `agents` is the workspace's allowed agents, for the optional agent scope:
 * records as the agents list returns them, or bare ids. The user scope is
 * offered only in `multi` mode, from the accounts list an admin may read;
 * anyone else can still type an id.
 */
export default function WorkspaceSecrets({ workspace, agents = [] }) {
  const { t } = useI18n();
  const { mode } = useAuth();
  const multi = mode === MULTI;
  const [rows, setRows] = useState([]);
  const [users, setUsers] = useState([]);
  const [visible, setVisible] = useState(true);
  // The workspace the list was fetched for: loading is derived from it, and a
  // refresh after a save swaps the rows in place.
  const [loadedFor, setLoadedFor] = useState(null);
  const loading = loadedFor !== workspace;
  const [error, setError] = useState('');
  const [noKey, setNoKey] = useState(false);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  // The row whose hosts are being edited: its key and the text in the box.
  const [hostEdit, setHostEdit] = useState(null);
  const agentRecords = useMemo(
    () => agents.map((a) => (typeof a === 'string' ? { id: a } : a)).filter((a) => a?.id),
    [agents],
  );

  // A promise chain rather than an async body, so the effect below may call it
  // without a synchronous setState.
  const load = useCallback(() => {
    if (!workspace) return Promise.resolve();
    return getWorkspaceSecrets(workspace)
      .then(({ data }) => {
        setRows(Array.isArray(data) ? data : []);
        setVisible(true);
        setError('');
      })
      .catch((err) => {
        const status = err?.response?.status;
        if (status === 403 || status === 404) setVisible(false);
        else setError(err?.response?.data?.detail || t('secrets.loadFailed'));
      })
      .finally(() => setLoadedFor(workspace));
  }, [workspace, t]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!multi || !visible) return;
    getUsers().then(({ data }) => setUsers(Array.isArray(data) ? data : []))
      .catch(() => setUsers([]));
  }, [multi, visible]);

  if (!visible) return null;

  const userName = (id) => users.find((u) => u.id === id)?.username || id;

  const scopeLabel = (row) => {
    if (row.agent_id && row.user_id) {
      return t('secrets.scope.agentUser', { agent: row.agent_id, user: userName(row.user_id) });
    }
    if (row.agent_id) return t('secrets.scope.agent', { agent: row.agent_id });
    if (row.user_id) return t('secrets.scope.user', { user: userName(row.user_id) });
    return t('secrets.scope.workspace');
  };

  const save = async (event) => {
    event.preventDefault();
    const body = { value: draft.value };
    if (draft.agent_id) body.agent_id = draft.agent_id;
    if (draft.user_id) body.user_id = draft.user_id;
    if (draft.hosts.trim()) body.allowed_hosts = splitHosts(draft.hosts);
    try {
      await setWorkspaceSecret(workspace, draft.name, body);
      setDraft(EMPTY_DRAFT);
      setError('');
      setNoKey(false);
      await load();
    } catch (err) {
      const detail = err?.response?.data?.detail || '';
      // The backend's refusal when AGENTS_HUB_SECRET_KEY is empty names the
      // variable; show the full explanation instead of a bare error line.
      if (err?.response?.status === 400 && detail.includes('AGENTS_HUB_SECRET_KEY')) {
        setNoKey(true);
        setError('');
      } else {
        setError(detail || t('secrets.saveFailed'));
      }
    }
  };

  const remove = async (row) => {
    if (!window.confirm(t('secrets.confirmDelete', { name: row.name, scope: scopeLabel(row) }))) return;
    const params = {};
    if (row.agent_id) params.agent_id = row.agent_id;
    if (row.user_id) params.user_id = row.user_id;
    try {
      await deleteWorkspaceSecret(workspace, row.name, params);
      setError('');
      await load();
    } catch (err) {
      setError(err?.response?.data?.detail || t('secrets.deleteFailed'));
    }
  };

  const rowKey = (row) => `${row.name}|${row.agent_id}|${row.user_id}`;

  const saveHosts = async (row) => {
    const body = { allowed_hosts: splitHosts(hostEdit?.text) };
    if (row.agent_id) body.agent_id = row.agent_id;
    if (row.user_id) body.user_id = row.user_id;
    try {
      await setWorkspaceSecretHosts(workspace, row.name, body);
      setHostEdit(null);
      setError('');
      await load();
    } catch (err) {
      setError(err?.response?.data?.detail || t('secrets.saveFailed'));
    }
  };

  const nameOk = NAME_RE.test(draft.name);

  return (
    <div className="bg-white p-6 shadow-md rounded-lg mt-6">
      <h3 className="text-lg font-bold mb-1 flex items-center gap-2">
        <KeyRound className="w-5 h-5 text-indigo-600" />
        {t('secrets.title')}
      </h3>
      <p className="text-sm text-gray-500 mb-4">{t('secrets.description')}</p>

      {noKey && (
        <p role="alert" className="mb-3 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          {t('secrets.noKey')}
        </p>
      )}
      {error && <p className="mb-3 text-xs text-red-600">{error}</p>}

      {loading ? (
        <p className="ah-wait text-sm text-gray-500 flex items-center gap-2">
          <Loader className="w-4 h-4 animate-spin" /> {t('common.loading')}
        </p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-gray-500 mb-4">{t('secrets.empty')}</p>
      ) : (
        <div className="overflow-x-auto mb-4">
          <table className="min-w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-gray-500 border-b border-gray-100">
                <th className="py-1.5 pr-3 font-medium">{t('secrets.columns.name')}</th>
                <th className="py-1.5 pr-3 font-medium">{t('secrets.columns.scope')}</th>
                <th className="py-1.5 pr-3 font-medium" title={t('secrets.hostsHint')}>{t('secrets.hostsColumn')}</th>
                <th className="py-1.5 pr-3 font-medium">{t('secrets.columns.hint')}</th>
                <th className="py-1.5 pr-3 font-medium">{t('secrets.columns.updated')}</th>
                <th className="py-1.5" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {rows.map((row) => (
                <tr key={rowKey(row)}>
                  <td className="py-1.5 pr-3 font-mono text-xs text-gray-800">{row.name}</td>
                  <td className="py-1.5 pr-3 text-xs text-gray-600">{scopeLabel(row)}</td>
                  <td className="py-1.5 pr-3 text-xs text-gray-600" data-testid="secret-hosts">
                    {hostEdit?.key === rowKey(row) ? (
                      <span className="flex items-center gap-1">
                        <input value={hostEdit.text} aria-label={t('secrets.editHosts', { name: row.name })}
                          placeholder={t('secrets.hostsField')}
                          onChange={(e) => setHostEdit({ ...hostEdit, text: e.target.value })}
                          style={hostsWidth(hostEdit.text || t('secrets.hostsField'), 24)}
                          className={`${inputCls} font-mono max-w-[60vw]`} />
                        <button type="button" onClick={() => saveHosts(row)}
                          className="text-indigo-600 hover:text-indigo-800">{t('secrets.saveHosts')}</button>
                        <button type="button" onClick={() => setHostEdit(null)}
                          className="text-gray-400 hover:text-gray-600">{t('secrets.cancelHosts')}</button>
                      </span>
                    ) : (
                      <button type="button" title={t('secrets.editHosts', { name: row.name })}
                        aria-label={t('secrets.editHosts', { name: row.name })}
                        onClick={() => setHostEdit({ key: rowKey(row), text: (row.allowed_hosts || []).join(', ') })}
                        className="font-mono text-left hover:text-indigo-700">
                        {(row.allowed_hosts || []).length
                          ? row.allowed_hosts.join(', ')
                          : <span className="italic text-gray-400">{t('secrets.anyHost')}</span>}
                      </button>
                    )}
                  </td>
                  <td className="py-1.5 pr-3 font-mono text-xs text-gray-500">
                    {row.hint && row.hint !== '****' ? `••••${row.hint}` : '••••'}
                  </td>
                  <td className="py-1.5 pr-3 text-xs text-gray-500">
                    {row.updated_at ? String(row.updated_at).slice(0, 16).replace('T', ' ') : ''}
                  </td>
                  <td className="py-1.5 text-right">
                    <button type="button" onClick={() => remove(row)}
                      title={t('secrets.delete')} aria-label={`${t('secrets.delete')} ${row.name}`}
                      className="text-gray-400 hover:text-red-600">
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <form onSubmit={save} className="flex flex-wrap items-center gap-2">
        <input value={draft.name} placeholder={t('secrets.fields.name')}
          aria-label={t('secrets.columns.name')} title={t('secrets.nameHint')}
          onChange={(e) => setDraft({ ...draft, name: e.target.value.toUpperCase() })}
          className={`${fieldCls} font-mono w-48`} />
        <input type="password" autoComplete="new-password" value={draft.value}
          placeholder={t('secrets.fields.value')} aria-label={t('secrets.fields.value')}
          onChange={(e) => setDraft({ ...draft, value: e.target.value })}
          className={`${fieldCls} w-48`} />
        <div className="w-64">
          <AgentPicker
            variant="field"
            details={false}
            agents={agentRecords}
            value={draft.agent_id}
            onChange={(id) => setDraft({ ...draft, agent_id: id })}
            noneOption={{ label: t('secrets.fields.anyAgent') }}
          />
        </div>
        {multi && (users.length > 0 ? (
          <select value={draft.user_id} className={inputCls} aria-label={t('secrets.fields.anyUser')}
            onChange={(e) => setDraft({ ...draft, user_id: e.target.value })}>
            <option value="">{t('secrets.fields.anyUser')}</option>
            {users.map((u) => <option key={u.id} value={u.id}>{u.username}</option>)}
          </select>
        ) : (
          <input value={draft.user_id} placeholder={t('secrets.fields.anyUser')}
            aria-label={t('secrets.fields.anyUser')}
            onChange={(e) => setDraft({ ...draft, user_id: e.target.value })}
            className={inputCls} />
        ))}
        <input value={draft.hosts} placeholder={t('secrets.hostsField')}
          aria-label={t('secrets.hostsField')} title={t('secrets.hostsHint')}
          onChange={(e) => setDraft({ ...draft, hosts: e.target.value })}
          className={`${fieldCls} font-mono flex-1 min-w-[22rem]`} />
        <button type="submit" disabled={!nameOk || !draft.value}
          className="flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-700 text-white px-3 h-[42px] rounded-lg text-sm font-medium disabled:opacity-50">
          <Plus className="w-3.5 h-3.5" /> {t('secrets.add')}
        </button>
      </form>
    </div>
  );
}
