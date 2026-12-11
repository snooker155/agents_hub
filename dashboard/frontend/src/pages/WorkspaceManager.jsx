import React, { useContext, useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { getWorkspaces, createWorkspace, deleteWorkspace } from '../api';
import { FolderPlus, Folder, Layers, Menu, PanelLeftOpen, Plus, Trash2 } from 'lucide-react';

import { useI18n } from '../i18n';
import { useNarrowScreen } from '../lib/phone';
import { useLiveRefetch } from '../components/stream';
import { PhoneTitleSlot } from '../components/phoneTitleSlot';
import { openAppMenu, usePhoneLead } from '../components/phoneNav';
import PageLoader from '../components/PageLoader';
import WorkspaceDetails from './WorkspaceDetails';
import WorkspaceAll from '../components/workspace/WorkspaceAll';

/**
 * Workspaces: the list on the left, as the Chat page has its chats, and the
 * picked workspace's own page (WorkspaceDetails.jsx) beside it. The address
 * names the open workspace (/workspaces/<name>).
 *
 * First in the list is "All" (components/workspace/WorkspaceAll.jsx), which
 * is not a workspace: one place for the tasks, projects, files and
 * artifacts of every workspace the person reaches. It is what /workspaces
 * shows beside the list when the address names no workspace. Agents,
 * instructions and settings are each workspace's own, on its page. Then the
 * person's own personal workspace, then the others as the backend lists
 * them.
 *
 * On a phone the list is a drawer, as the Chat page's list of chats is: the
 * page is always what is open ("All", or a workspace), the leading button of
 * the app's top bar opens the list (phoneNav.js), and the app's own menu is
 * opened from the list's heading. Picking a row closes the drawer.
 */

// The first few project names of a workspace row; past that, an ellipsis.
const PROJECTS_SHOWN = 3;
function projectNames(ws) {
  const names = ws.projects || [];
  const shown = names.slice(0, PROJECTS_SHOWN).join(', ');
  return names.length > PROJECTS_SHOWN ? `${shown}, …` : shown;
}

// The person's own personal workspace first, then the rest in the order they
// came in.
function inListOrder(items) {
  const rank = (ws) => (ws.own_personal ? 0 : 1);
  return items.map((ws, at) => ({ ws, at }))
    .sort((a, b) => rank(a.ws) - rank(b.ws) || a.at - b.at)
    .map(({ ws }) => ws);
}

const WorkspaceManager = () => {
  const { t } = useI18n();
  const { name: openName } = useParams();
  const navigate = useNavigate();
  // Whether the list is a drawer (a narrow screen), as its classes draw it.
  const drawer = useNarrowScreen();
  const [listOpen, setListOpen] = useState(false);
  // Closed again whenever the address moves to another row (adjusted while
  // rendering, so the open frame is not painted over the new page).
  const [listOpenFor, setListOpenFor] = useState(openName);
  if (openName !== listOpenFor) {
    setListOpenFor(openName);
    setListOpen(false);
  }
  // On a phone the app's leading button opens the list (phoneNav.js).
  const phoneSlot = useContext(PhoneTitleSlot);
  const listLabel = t('workspaceManager.workspaces');
  const listLead = useMemo(
    () => ({ onClick: () => setListOpen(true), label: listLabel, icon: PanelLeftOpen, open: listOpen }),
    [listLabel, listOpen],
  );
  usePhoneLead(phoneSlot ? listLead : null);
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [name, setName] = useState('');

  // A promise chain, because the React Compiler lint treats an async function
  // called from an effect as a synchronous setState.
  const loadItems = () => getWorkspaces()
    .then((resp) => setItems(inListOrder(resp.data || [])))
    .catch((e) => {
      console.error('Error loading workspaces', e);
    })
    .then(() => setLoading(false));

  // Read again whenever the address moves (a workspace made or deleted on its
  // own page lands back here) and when the backend says the set changed.
  useEffect(() => { loadItems(); }, [openName]);
  useLiveRefetch(loadItems, { type: 'workspaces.changed' });

  const open = (ws) => { setListOpen(false); navigate(`/workspaces/${encodeURIComponent(ws.name)}`); };

  const handleDelete = async (ws, e) => {
    e.stopPropagation();
    // A personal workspace is made again at its person's next sign-in, and
    // the confirmation says so (common/personal_workspace.py).
    const question = !ws.personal
      ? t('workspaceManager.confirmDelete', { name: ws.name })
      : ws.own_personal
        ? t('workspaceManager.confirmDeleteOwnPersonal')
        : t('workspaceManager.confirmDeletePersonalOf', { owner: ws.personal_label || ws.personal_of });
    if (!window.confirm(question)) return;
    try {
      await deleteWorkspace(ws.name);
      // The open one is gone: back to the list, with "All" beside it.
      if (ws.name === openName) navigate('/workspaces');
      loadItems();
    } catch {
      alert(t('workspaceManager.deleteFailed'));
    }
  };

  const handleCreate = async (e) => {
    e.preventDefault();
    try {
      const resp = await createWorkspace(name || null);
      const created = resp?.data;
      setName('');
      setShowModal(false);
      if (created?.name) navigate(`/workspaces/${encodeURIComponent(created.name)}`);
      else loadItems();
    } catch {
      alert(t('workspaceManager.createFailed'));
    }
  };

  // Something is always open: the workspace in the address, else "All".
  const allOpen = !openName;
  const openAll = () => { setListOpen(false); navigate('/workspaces'); };

  return (
    <div className="h-full flex overflow-hidden">
      {/* ── The list: a column on a wide screen, a drawer on a phone ── */}
      {listOpen && (
        <div className="sm:hidden fixed inset-0 z-[47] bg-black/40" onClick={() => setListOpen(false)} aria-hidden="true" />
      )}
      {/* As the Chat page's list of chats (ChatSidebar.jsx): always there on a
          phone, sliding in from the left edge and out again; closed, it is
          out of reach of the keyboard and of a screen reader (inert). */}
      <aside
        inert={drawer && !listOpen}
        data-testid="workspace-list" data-open={listOpen ? 'true' : 'false'}
        className={`w-[19.85rem] flex-shrink-0 border-r border-gray-200 flex flex-col ${drawer ? 'bg-gray-50' : ''}
          max-sm:fixed max-sm:inset-y-0 max-sm:left-0 max-sm:z-50 max-sm:w-72 max-sm:max-w-[85vw] max-sm:pt-safe max-sm:pb-safe
          max-sm:transition-transform max-sm:duration-200 ${
          listOpen ? 'max-sm:translate-x-0 max-sm:shadow-xl' : 'max-sm:-translate-x-full'}`}
      >
        {/* On a phone: the heading the page has given up to the drawer.
            First the app's menu, in the corner its button has on every other
            page, then the page's name, and the button that makes a workspace. */}
        <div className="sm:hidden h-12 flex-shrink-0 flex items-center gap-2 px-3" data-testid="workspace-list-heading">
          <button
            type="button"
            onClick={() => openAppMenu()}
            title={t('layout.openMenu')}
            aria-label={t('layout.openMenu')}
            className="p-1.5 -ml-1.5 rounded-lg text-gray-400 hover:bg-gray-100 hover:text-indigo-600 transition-colors shrink-0"
          >
            <Menu className="w-5 h-5" />
          </button>
          <Folder className="h-4 w-4 shrink-0 text-indigo-600" />
          <h1 className="min-w-0 flex-1 truncate text-base font-bold text-gray-900">{t('workspaceManager.workspaces')}</h1>
          <button
            type="button"
            onClick={() => { setListOpen(false); setShowModal(true); }}
            title={t('workspaceManager.newWorkspace')}
            aria-label={t('workspaceManager.newWorkspace')}
            className="h-9 w-9 shrink-0 flex items-center justify-center rounded-xl bg-indigo-600 text-white hover:bg-indigo-700 transition-colors"
          >
            <Plus className="w-4 h-4" />
          </button>
        </div>
        {/* A band as tall as the Chat page's (60px) with the button that
            makes a workspace; on a phone that button is in the heading. */}
        <div className="max-sm:hidden h-[60px] flex-shrink-0 flex items-center gap-2 px-3">
          <button
            type="button"
            onClick={() => setShowModal(true)}
            data-testid="workspace-new"
            className="flex-1 min-w-0 h-9 flex items-center justify-center gap-2 px-3 rounded-xl text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 transition-colors"
          >
            <Plus className="w-4 h-4" />
            {t('workspaceManager.newWorkspace')}
          </button>
        </div>
          <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-3 space-y-0.5">
            {/* "All": not a workspace, so it is there whatever the list holds. */}
            <div
              data-testid="workspace-all-row"
              role="button"
              tabIndex={0}
              aria-current={allOpen ? 'page' : undefined}
              onClick={openAll}
              onKeyDown={(e) => { if (e.key === 'Enter') openAll(); }}
              className={`w-full text-left px-3 py-2 rounded-lg text-sm flex items-start gap-2.5 cursor-pointer transition-colors ${
                allOpen ? 'bg-indigo-50 text-indigo-700' : 'text-gray-700 hover:bg-white hover:shadow-sm'}`}
            >
              <Layers className={`w-4 h-4 mt-0.5 shrink-0 ${allOpen ? 'text-indigo-500' : 'text-gray-400'}`} />
              <div className="min-w-0 flex-1">
                <div className="font-medium truncate">{t('workspaceManager.allTitle')}</div>
                <div className="mt-0.5 text-xs text-gray-500">{t('workspaceManager.allHint')}</div>
              </div>
            </div>
            {loading && !items.length ? (
              <PageLoader size="sm" label={t('workspaceManager.loadingWorkspaces')} />
            ) : items.length === 0 ? (
              <p className="ah-empty text-xs text-gray-400 text-center py-10 px-3">{t('workspaceManager.noWorkspaces')}</p>
            ) : items.map((ws) => {
              const isOpen = ws.name === openName;
              const projects = projectNames(ws);
              return (
                <div
                  key={ws.name}
                  data-testid="workspace-row"
                  data-workspace={ws.name}
                  role="button"
                  tabIndex={0}
                  aria-current={isOpen ? 'page' : undefined}
                  onClick={() => open(ws)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && e.target === e.currentTarget) open(ws); }}
                  className={`group relative w-full text-left px-3 py-2 rounded-lg text-sm flex items-start gap-2.5 cursor-pointer transition-colors ${
                    isOpen ? 'bg-indigo-50 text-indigo-700' : 'text-gray-700 hover:bg-white hover:shadow-sm'}`}
                >
                  <Folder className={`w-4 h-4 mt-0.5 shrink-0 ${isOpen ? 'text-indigo-500' : 'text-gray-400'}`} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="font-medium truncate">{ws.name}</span>
                      {ws.personal && (
                        <span className="shrink-0 text-[10px] font-medium text-indigo-600 bg-indigo-100 px-1.5 py-0.5 rounded">
                          {ws.own_personal
                            ? t('workspaceManager.personal')
                            : t('workspaceManager.personalOf', { name: ws.personal_label || ws.personal_of })}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-xs text-gray-500 truncate">
                      {t('workspaceManager.agents')} {ws.agents_count ?? 0}
                      {' · '}
                      {t('workspaceManager.tasks')} {ws.tasks_count ?? 0}
                    </div>
                    {projects && (
                      <div className="mt-0.5 text-xs text-gray-400 truncate" title={(ws.projects || []).join(', ')}>
                        {projects}
                      </div>
                    )}
                  </div>
                  {/* The backend says who may delete: an admin any but default,
                      an owner their workspace, a person their personal one;
                      readers and editors none. */}
                  {ws.can_delete && (
                    <button
                      type="button"
                      onClick={(e) => handleDelete(ws, e)}
                      className="shrink-0 p-1 rounded text-gray-300 hover:text-red-600 hover:bg-red-50 sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100 transition-opacity"
                      title={t('workspaceManager.deleteWorkspace')}
                      aria-label={t('workspaceManager.deleteWorkspace')}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
      </aside>

      {/* The list is the way from one to another, on a phone too (its
          drawer), so neither page has a back link of its own. */}
      <div className="flex-1 min-w-0 h-full overflow-y-auto" data-testid="workspace-page">
        {openName
          // Keyed: another workspace is another page, read from the start.
          ? <WorkspaceDetails key={openName} name={openName} embedded />
          : <WorkspaceAll workspaces={items} embedded />}
      </div>

      {showModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-lg max-w-md w-full p-6">
            <h3 className="text-xl font-bold mb-4 flex items-center"><FolderPlus className="w-5 h-5 mr-2"/>{t('workspaceManager.createWorkspace')}</h3>
            <form onSubmit={handleCreate}>
              <div className="mb-6">
                <label className="block text-sm font-medium text-gray-700 mb-1">{t('workspaceManager.nameOptional')}</label>
                <input
                  type="text"
                  className="w-full border border-gray-300 rounded-md px-3 py-2"
                  placeholder={t('workspaceManager.eGMyProject')}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className="flex justify-end space-x-3">
                <button type="button" onClick={() => setShowModal(false)} className="px-4 py-2 text-gray-700 hover:text-gray-900">{t('workspaceManager.cancel')}</button>
                <button type="submit" className="bg-indigo-600 text-white px-4 py-2 rounded-md hover:bg-indigo-700">{t('workspaceManager.create')}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default WorkspaceManager;
