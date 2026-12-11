/**
 * "All": what a person has across their workspaces, in one place. The first
 * row of the Workspaces page's list (pages/WorkspaceManager.jsx) and not a
 * workspace itself: it keeps nothing of its own and has no agents,
 * instructions or settings, which belong to each workspace.
 *
 * Four tabs, each gathered from every workspace the person reaches:
 *
 * - Tasks: the task board with no workspace named, and a workspace column.
 * - Projects: every project, a group per workspace.
 * - Files: every workspace's files as the Artifacts page lists them (what
 *   was uploaded, saved by an agent or kept from a chat), a group per
 *   workspace, each a tile with the icon of its kind and its name. A file
 *   opens where it lives: on its workspace's Files tab
 *   when it is in the workspace folder, else in its panel on Artifacts.
 * - Artifacts: the views the agents built (charts, documents, scenes), a
 *   group per workspace; a view opens on its own page.
 *
 * The backend already answers "no workspace named" with the rows of the
 * workspaces the caller may see (common/access.py), so tasks, projects and
 * views are one request each; files are asked per workspace, since that
 * list is a workspace's own.
 */
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Boxes, CheckSquare, FileText, Folder, FolderGit2, Layers } from 'lucide-react';

import { getProjects, listViews } from '../../api';
import { formatBytes, listWorkspaceFiles } from '../../api/files';
import { useI18n, useFormatters } from '../../i18n';
import { PageContainer, PageHeader } from '../PageLayout';
import { TabRow } from '../PageTabs';
import { tabClass } from '../tabClass';
import PageLoader from '../PageLoader';
import TaskBoard from '../TaskBoard';
import ProjectCard from '../projects/ProjectCard';
import { PROJECT_GRID } from '../projects/projectCardConfig';
import { fileKindOf, fileTypeLook } from '../files/fileType';
import { useWorkspace } from '../workspace';
import { PHONE_BLEED, usePhone } from '../../lib/phone';

const TABS = ['tasks', 'projects', 'files', 'artifacts'];
// Tiles as wide as they need and as many to a row as fit.
const FILE_GRID = 'grid gap-3 grid-cols-1 sm:grid-cols-[repeat(auto-fill,minmax(17rem,1fr))]';
// As many files of a workspace as the Artifacts page reads.
const FILES_PER_WORKSPACE = 500;
// A record with no workspace is the default workspace's (common/access.py).
const DEFAULT_WORKSPACE = 'default';

/** Rows gathered under the workspace each is in, in the list's order. */
function byWorkspace(rows, order) {
  const groups = new Map();
  rows.forEach((row) => {
    const name = row.workspace || DEFAULT_WORKSPACE;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(row);
  });
  const rank = (name) => { const at = order.indexOf(name); return at < 0 ? order.length : at; };
  return [...groups.entries()]
    .sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]))
    .map(([workspace, items]) => ({ workspace, items }));
}

/**
 * A workspace's share of a tab. Its name is a band across the whole width of
 * the page (the way to the workspace's own page, and how many rows it has
 * here), with nothing over it: the first band stands right under what is
 * above the list, and the next right under the rows before it.
 */
function Group({ workspace, count, children }) {
  const { t } = useI18n();
  return (
    <section data-testid="all-group" data-workspace={workspace} className="border-t border-gray-200 first:border-t-0">
      {/* Out to the page's edges: the page's side gutter undone, except where
          the tab's content already runs edge to edge (a phone). */}
      {/* It stays at the top of the page while its rows scroll under it, and
          gives way to the next workspace's band. */}
      <div className="sticky top-0 z-10 sm:-mx-6 sm:phone:mx-0 flex items-center gap-2 border-b border-gray-200 bg-gray-100 px-4 sm:px-6 py-2"
        data-testid="all-group-band">
        <Link
          to={`/workspaces/${encodeURIComponent(workspace)}`}
          title={t('workspaceManager.allOpenWorkspace')}
          className="inline-flex min-w-0 items-center gap-1.5 text-sm font-semibold text-gray-800 hover:text-indigo-700"
        >
          <Folder className="w-4 h-4 shrink-0 text-gray-400" />
          <span className="truncate">{workspace}</span>
        </Link>
        <span className="text-xs text-gray-500">{count}</span>
      </div>
      <div className="py-4 max-sm:px-4">{children}</div>
    </section>
  );
}

function Empty({ icon: Icon, text }) {
  return (
    <div className="ah-empty bg-white rounded-xl border border-gray-200 py-12 text-center text-gray-400">
      <Icon className="w-10 h-10 mx-auto mb-2 opacity-30" />
      <p className="text-sm">{text}</p>
    </div>
  );
}

const Loading = () => <div className="bg-white rounded-xl border border-gray-200"><PageLoader /></div>;

// Where a file opens: beside its neighbours on its workspace's Files tab
// when it is in the workspace folder, else in its panel on Artifacts.
function fileHref(file) {
  return file.meta?.path
    ? `/workspaces/${encodeURIComponent(file.workspace)}?tab=files&file=${encodeURIComponent(file.file_id)}`
    : `/artifacts?file=${encodeURIComponent(file.file_id)}`;
}

// A file as a tile: the icon of its kind, its name (not its path: the folder
// it is in is the tile's tooltip), and under the name where it came from, its
// size and when.
function FileTile({ file }) {
  const { t } = useI18n();
  const { formatDate } = useFormatters();
  const path = file.meta?.path || file.name || '';
  const name = String(path).split('/').pop() || file.name;
  const { icon: Icon, tile } = fileTypeLook({ name, mime_type: file.mime_type });
  return (
    <Link to={fileHref(file)} data-testid="all-file" data-kind={fileKindOf({ name, mime_type: file.mime_type })} title={path}
      className="flex items-center gap-3 rounded-xl border border-gray-200 bg-white p-3 hover:border-indigo-300 hover:shadow-sm transition-colors">
      <span className={`inline-flex w-10 h-10 shrink-0 items-center justify-center rounded-lg ${tile}`}>
        <Icon className="w-5 h-5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-gray-800 truncate" data-testid="all-file-name">{name}</span>
        <span className="block text-xs text-gray-500 mt-0.5 truncate">
          {t(`files.sources.${file.source}`, { defaultValue: file.source })}
          {' · '}{formatBytes(file.size)}
          {' · '}{formatDate(file.created_at, { dateStyle: 'medium' })}
        </span>
      </span>
    </Link>
  );
}

export default function WorkspaceAll({ workspaces = [], embedded = false }) {
  const { t } = useI18n();
  const { formatDate } = useFormatters();
  const { selectedWorkspace, liveUpdates } = useWorkspace();
  const [params, setParams] = useSearchParams();
  const tab = TABS.includes(params.get('tab')) ? params.get('tab') : 'tasks';
  const setTab = (next) => setParams((prev) => {
    const out = new URLSearchParams(prev);
    out.set('tab', next);
    return out;
  }, { replace: true });
  const [taskToolbar, setTaskToolbar] = useState(null);
  const phone = usePhone();

  // Each list is read when its tab is first opened; null until its answer.
  const [projects, setProjects] = useState(null);
  const [files, setFiles] = useState(null);
  const [views, setViews] = useState(null);
  const names = workspaces.map((w) => w.name);
  const namesKey = names.join('\n');

  useEffect(() => {
    if (tab !== 'projects' || projects) return;
    getProjects().then((r) => setProjects(r.data || [])).catch(() => setProjects([]));
  }, [tab, projects]);

  useEffect(() => {
    if (tab !== 'artifacts' || views) return;
    listViews({}).then((r) => setViews(r.data?.views || [])).catch(() => setViews([]));
  }, [tab, views]);

  useEffect(() => {
    if (tab !== 'files' || files || !namesKey) return;
    const list = namesKey.split('\n');
    Promise.allSettled(list.map((name) => listWorkspaceFiles(name, { limit: FILES_PER_WORKSPACE })))
      .then((results) => setFiles(results.flatMap((res, at) => (
        res.status === 'fulfilled'
          ? (res.value.data?.files || []).map((f) => ({ ...f, workspace: f.workspace || list[at] }))
          : []))));
  }, [tab, files, namesKey]);

  const tabs = [
    { id: 'tasks', label: t('workspaceDetails.tabs.tasks'), icon: CheckSquare },
    { id: 'projects', label: t('workspaceDetails.tabs.projects'), icon: FolderGit2 },
    { id: 'files', label: t('workspaceDetails.tabs.files'), icon: FileText },
    { id: 'artifacts', label: t('workspaceManager.allArtifacts'), icon: Boxes },
  ];

  return (
    // On a phone the tab's content starts right under the app's top bar,
    // whose title names the open tab.
    <PageContainer fill={tab === 'tasks'} className="phone:!pt-0">
      <PageHeader
        icon={Layers}
        title={phone ? `${tabs.find((x) => x.id === tab)?.label || ''} - ${t('workspaceManager.allTitle')}` : t('workspaceManager.allTitle')}
        description={t('workspaceManager.allDescription')}
        backTo={embedded ? undefined : '/workspaces'}
        backLabel={t('workspaceDetails.workspaces')}
        // The board's toolbar beside the title, so the tabs and what is under
        // them stand where they do on every other tab; on a phone, where the
        // title is in the app's top bar, under the tabs.
        actions={!phone && tab === 'tasks' ? <div ref={setTaskToolbar} className="flex items-center" /> : undefined}
      />

      <TabRow
        className="shrink-0"
        tabs={tabs.map(({ id, label, icon: Icon }) => (
          <button key={id} type="button" onClick={() => setTab(id)} data-testid={`all-tab-${id}`}
            className={tabClass(tab === id)} aria-current={tab === id ? 'page' : undefined}>
            <Icon className="w-4 h-4" />
            {label}
          </button>
        ))}
        actions={phone && tab === 'tasks' && <div ref={setTaskToolbar} className="flex items-center w-full sm:w-auto phone:pt-2" />}
      />

      <div className={`${tab === 'tasks' ? 'flex-1 min-h-0 flex flex-col' : 'pb-6'} ${PHONE_BLEED}`}>
        {tab === 'tasks' && (
          <div className="flex-1 min-h-0 overflow-y-auto">
            {/* No workspace named: every workspace's tasks. A task made here
                goes to the workspace picked in the menu. */}
            <TaskBoard
              workspace={undefined}
              selectedWorkspace={selectedWorkspace || DEFAULT_WORKSPACE}
              showWorkspaceColumn
              liveUpdates={liveUpdates}
              toolbarTarget={taskToolbar}
              dense={!phone}
              searchInWindow
            />
          </div>
        )}

        {tab === 'projects' && (
          !projects ? <Loading />
            : projects.length === 0 ? <Empty icon={FolderGit2} text={t('workspaceManager.allNoProjects')} />
              : byWorkspace(projects, names).map(({ workspace, items }) => (
                <Group key={workspace} workspace={workspace} count={items.length}>
                  <div className={PROJECT_GRID}>
                    {items.map((project) => <ProjectCard key={project.id} project={project} />)}
                  </div>
                </Group>
              ))
        )}

        {tab === 'files' && (
          !files ? <Loading />
            : files.length === 0 ? <Empty icon={FileText} text={t('workspaceManager.allNoFiles')} />
              : byWorkspace(files, names).map(({ workspace, items }) => (
                <Group key={workspace} workspace={workspace} count={items.length}>
                  <div className={FILE_GRID}>
                    {items.map((file) => <FileTile key={file.file_id} file={file} />)}
                  </div>
                </Group>
              ))
        )}

        {tab === 'artifacts' && (
          !views ? <Loading />
            : views.length === 0 ? <Empty icon={Boxes} text={t('workspaceManager.allNoArtifacts')} />
              : byWorkspace(views, names).map(({ workspace, items }) => (
                <Group key={workspace} workspace={workspace} count={items.length}>
                  <div className="bg-white rounded-xl border border-gray-200 divide-y divide-gray-100 overflow-hidden">
                    {items.map((view) => (
                      <Link key={view.view_id} to={`/views/${encodeURIComponent(view.view_id)}`} data-testid="all-view"
                        className="flex items-center gap-2 px-3 py-2 text-sm text-gray-800 hover:bg-gray-50">
                        <Boxes className="w-4 h-4 text-gray-400 shrink-0" />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{view.title || view.view_id}</span>
                          {view.summary && <span className="block text-xs text-gray-500 truncate">{view.summary}</span>}
                        </span>
                        <span className="w-20 shrink-0 text-xs text-gray-500 truncate">{view.kind}</span>
                        <span className="hidden md:block w-36 shrink-0 text-xs text-gray-400 text-right truncate">{formatDate(view.created_at)}</span>
                      </Link>
                    ))}
                  </div>
                </Group>
              ))
        )}
      </div>
    </PageContainer>
  );
}
