import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useParams, Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  getProject, updateProject, deleteProject, getProjectTasks,
  cloneProjectRepo, getProjectGitStatus, pullProjectRepo, syncProjectRepo,
  getProjectFiles, getProjectChanges, getProjectFileContent, getProjectFileBlob, getProjectFileId, uploadProjectFile, deleteProjectFile,
  syncProjectIssues,
} from '../api';
import ImportRepoModal from '../components/ImportRepoModal';
import DeployPanel from '../components/projects/DeployPanel';
import ReleasesPanel from '../components/projects/ReleasesPanel';
import TrackerCard from '../components/projects/TrackerCard';
import ChecksCard from '../components/projects/ChecksCard';
import TestEnvCard from '../components/projects/TestEnvCard';
import ChangedFileModal from '../components/projects/ChangedFileModal';
import BranchModal from '../components/projects/BranchModal';
import CommitChangesModal from '../components/projects/CommitChangesModal';
import ProjectChanges from '../components/projects/ProjectChanges';
import RecentCommits from '../components/projects/RecentCommits';
import RepoChanges from '../components/projects/RepoChanges';
import ProjectGraph from '../components/flow/ProjectGraph';
import PlannerChat from '../components/flow/PlannerChat';
import TaskBoard from '../components/TaskBoard';
import FileViewer from '../components/files/FileViewer';
import { frameType, hasSourceView, isHtmlFile, isPdfFile, needsBytes, objectUrl } from '../lib/fileKind';
import { saveBlobAs } from '../api/files';
import { useWorkspace } from '../components/workspace';
import {
  FolderGit2, Globe, Server, GitBranch, Github, Gitlab, ChevronLeft,
  RefreshCw, Play, Download, ExternalLink, CheckSquare, AlertCircle,
  Edit3, Save, X, Code2, BookOpen, FileText, Tag, Clock,
  ArrowUpDown, CloudDownload, Terminal, Folder, FolderOpen, ChevronRight, ChevronDown,
  Search, ChevronUp, Zap, Link2, PanelRightOpen, PanelRightClose, Trash2, Eye,
  Smartphone, Upload, Loader2,
} from 'lucide-react';

import { ActivityText } from '../components/task/ActivityEntry';
import { StatusBadge } from '../components/task/TaskFields';
import { ALL_STATUSES, entryAgent, statusCfg } from '../components/task/taskUtils';
import { PageContainer, PageHeader } from '../components/PageLayout';
import { TabRow } from '../components/PageTabs';
import { tabClass } from '../components/tabClass';
import { usePageChatHost } from '../components/pageChat/pageChat';
import { useI18n } from '../i18n';
import { useToast, errorDetail } from '../components/toast';
import PageLoader from '../components/PageLoader';
import { PHONE_BLEED, PHONE_ROW_PAD, SOURCE_EDGE, usePhone } from '../lib/phone';
import { FULL_SCREEN_CLS, useFullScreen } from '../lib/fullScreen';
import FullScreenButton from '../components/FullScreenButton';
import ConfirmModal from '../components/ConfirmModal';
const TABS = ['Overview', 'Tasks', 'Architecture', 'Files'];
// The project the system workspace seeds: a copy of the hub's own repository
// (common/system_workspace.py PROJECT_ID).
const SYSTEM_PROJECT_ID = 'system-agents-hub-copy';

// ── File tree helpers ──────────────────────────────────────────
const buildFileTree = (paths) => {
  const root = { type: 'dir', children: {} };
  (paths || []).forEach((rawPath) => {
    const parts = String(rawPath || '').trim().split('/').filter(Boolean);
    let node = root;
    parts.forEach((part, idx) => {
      if (!node.children[part]) {
        node.children[part] = idx === parts.length - 1
          ? { type: 'file', name: part, path: parts.join('/') }
          : { type: 'dir', name: part, children: {} };
      }
      node = node.children[part];
    });
  });
  const toArray = (node, parentPath = '') =>
    Object.keys(node.children || {})
      .sort((a, b) => {
        const aT = node.children[a].type; const bT = node.children[b].type;
        if (aT !== bT) return aT === 'dir' ? -1 : 1;
        return a.localeCompare(b);
      })
      .map((name) => {
        const child = node.children[name];
        const fullPath = parentPath ? `${parentPath}/${name}` : name;
        return child.type === 'dir'
          ? { type: 'dir', name, path: fullPath, children: toArray(child, fullPath) }
          : { type: 'file', name, path: child.path || fullPath };
      });
  return toArray(root);
};

const STATUS_COLORS = {
  todo: 'bg-gray-100 text-gray-600',
  ready: 'bg-blue-100 text-blue-700',
  in_progress: 'bg-yellow-100 text-yellow-700',
  blocked: 'bg-red-100 text-red-700',
  done: 'bg-green-100 text-green-700',
  stopped: 'bg-gray-100 text-gray-500',
};

const METHOD_COLORS = {
  GET: 'bg-blue-100 text-blue-700',
  POST: 'bg-green-100 text-green-700',
  PUT: 'bg-yellow-100 text-yellow-700',
  PATCH: 'bg-orange-100 text-orange-700',
  DELETE: 'bg-red-100 text-red-700',
};

export default function ProjectDetails() {
  const { t } = useI18n();
  const toast = useToast();
  const { id } = useParams();
  const navigate = useNavigate();
  const { liveUpdates, selectedWorkspace } = useWorkspace();
  // The project's workspace is redundant when a specific workspace is selected in
  // the header — only surface it in the default (all-workspaces) view.
  const onDefaultWorkspace = !selectedWorkspace || selectedWorkspace === 'default';
  const [project, setProject] = useState(null);
  const [loading, setLoading] = useState(true);
  // ?file=<file id> opens that file on the Files tab; the address names a
  // file by its registry id, a path from an old link still opens.
  const [searchParams, setSearchParams] = useSearchParams();
  const linkedFile = searchParams.get('file') || '';

  // On a phone the Files tab is the list alone, and a picked file opens on a
  // screen of its own: ?file= in the address, pushed, so the phone's back
  // gesture returns to the list as the file's back arrow does.
  const phone = usePhone();
  const pushedFileRef = useRef(false);
  // The open file over the whole screen (its bar's button, Escape back).
  const [fileFull, toggleFileFull] = useFullScreen();
  const closeFile = () => {
    if (pushedFileRef.current) {
      pushedFileRef.current = false;
      navigate(-1);
      return;
    }
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('file');
      return next;
    }, { replace: true });
  };
  // ?tab=<name> opens that tab: a task opened from the Tasks tab links back
  // with ?tab=Tasks (task/taskBack.js).
  const [activeTab, setActiveTab] = useState(linkedFile ? 'Files' : (searchParams.get('tab') || 'Overview'));
  const [taskToolbar, setTaskToolbar] = useState(null);
  // On the Tasks tab the task manager is the page chat: its button and the
  // corner launcher open the same floating panel. The Architecture tab's
  // architect registers the same way from inside ProjectGraph.
  const planner = usePageChatHost(activeTab === 'Tasks' ? { title: t('flowPlannerChat.taskPlanner') } : null);
  // "Generate from architecture" opens the planner and asks it for a plan;
  // the panel clears this once the run starts (PlannerChat).
  const [editing, setEditing] = useState(false);
  const [editForm, setEditForm] = useState({});
  const [saving, setSaving] = useState(false);

  // Tasks tab
  const [tasks, setTasks] = useState([]);
  const [tasksLoading, setTasksLoading] = useState(false);

  // Files tab
  const [files, setFiles] = useState([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState('');
  // The Files tab's second view, for a project whose files are in a git
  // repository: what differs from its last commit (ProjectChanges.jsx).
  // `changes` is null until read; the switch shows once a repository is found.
  const [filesView, setFilesView] = useState('files');
  const [changes, setChanges] = useState(null);
  const [changesLoading, setChangesLoading] = useState(false);
  const [changesError, setChangesError] = useState('');
  const [expandedFolders, setExpandedFolders] = useState(new Set());
  const [selectedFilePath, setSelectedFilePath] = useState('');
  // { text, kind, mimeType, truncated } from file-content, and for an image,
  // a PDF or an HTML page an object URL of its bytes (components/files/FileViewer).
  const [selectedFile, setSelectedFile] = useState(null);
  const [selectedFileUrl, setSelectedFileUrl] = useState('');
  const [selectedFileSize, setSelectedFileSize] = useState(0);
  const [fileSourceView, setFileSourceView] = useState(false);
  const fileUrlRef = useRef('');
  const fileRequest = useRef(0);
  // Project-relative path to registry id (GET /projects/{id}/files).
  const fileIdsRef = useRef({});
  const [fileContentLoading, setFileContentLoading] = useState(false);
  const [fileContentError, setFileContentError] = useState('');

  // Repo tab
  const [gitStatus, setGitStatus] = useState(null);
  const [gitLoading, setGitLoading] = useState(false);
  const [cloning, setCloning] = useState(false);
  const [pulling, setPulling] = useState(false);
  // What the Repository tab's card says after an action, and whether it is
  // a failure (drawn in red). Set together through sayGit.
  const [gitMsg, setGitMsg] = useState('');
  const [gitMsgBad, setGitMsgBad] = useState(false);
  const sayGit = (message, bad = false) => { setGitMsg(message); setGitMsgBad(bad); };
  // The commit window, opened from the Repository tab (CommitChangesModal):
  // the repository it was opened for. Its changed files are read from
  // `changes` as they are now, so the window follows a commit it made.
  const [commitFor, setCommitFor] = useState(null);
  // The branch window there (BranchModal): which of its two uses is open,
  // `switch` or `merge`, and how many files were changed when it opened.
  const [branchFor, setBranchFor] = useState(null);
  const [syncingRepo, setSyncingRepo] = useState(false);
  // The changed file open in a window there (ChangedFileModal).
  const [changedFile, setChangedFile] = useState(null);
  const [showConnect, setShowConnect] = useState(false);
  const [syncingIssues, setSyncingIssues] = useState(false);


  // The edit modal starts from the project as saved, each time it opens.
  const openEdit = () => {
    setEditForm({
      name: project.name,
      description: project.description || '',
      status: project.status,
      type: project.type,
      tags: (project.tags || []).join(', '),
      repo_url: project.repo?.url || '',
      repo_branch: project.repo?.branch || 'main',
    });
    setEditing(true);
  };
  useEffect(() => {
    if (!editing) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') setEditing(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [editing]);

  const fetchProject = useCallback(async () => {
    try {
      const resp = await getProject(id);
      setProject(resp.data);
    } catch {
      navigate('/projects');
    } finally {
      setLoading(false);
    }
  }, [id, navigate]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the loader is shared with edit and repo handlers; it sets state after its await
    fetchProject();
  }, [fetchProject, id]);

  const replaceFileUrl = useCallback((next) => {
    if (fileUrlRef.current) URL.revokeObjectURL?.(fileUrlRef.current);
    fileUrlRef.current = next;
    setSelectedFileUrl(next);
  }, []);
  useEffect(() => () => { if (fileUrlRef.current) URL.revokeObjectURL?.(fileUrlRef.current); }, []);

  // The registry id of a project file, asked for once when the list had none.
  const fileIdOf = useCallback(async (path) => {
    if (fileIdsRef.current[path]) return fileIdsRef.current[path];
    try {
      const { data } = await getProjectFileId(id, path);
      if (!data?.file_id) return null;
      fileIdsRef.current = { ...fileIdsRef.current, [path]: data.file_id };
      return data.file_id;
    } catch {
      return null;
    }
  }, [id]);
  const fileRef = (path) => (fileIdsRef.current[path] ? { fileId: fileIdsRef.current[path] } : path);

  // Opens a file; ``link`` puts its id in the address, for a file the user
  // picked or a link opened, not for the first one shown.
  const loadFileContent = useCallback(async (path, { link = false, push = false } = {}) => {
    if (!path) return;
    // A click on another file while this one loads wins: older answers are dropped.
    const request = ++fileRequest.current;
    setSelectedFilePath(path);
    setFileContentLoading(true);
    setFileContentError('');
    setSelectedFile(null);
    setSelectedFileSize(0);
    setFileSourceView(false);
    replaceFileUrl('');
    const fileId = await fileIdOf(path);
    if (request !== fileRequest.current) return;
    if (link) {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        if (fileId) next.set('file', fileId);
        else next.delete('file');
        return next;
      }, { replace: !push });
      if (push) pushedFileRef.current = true;
    }
    const ref = fileId ? { fileId } : path;
    try {
      const { data } = await getProjectFileContent(id, ref);
      if (request !== fileRequest.current) return;
      const viewed = { name: path, mimeType: data.mime_type };
      setSelectedFile({
        text: data.content ?? null, kind: data.kind || 'text',
        mimeType: data.mime_type || '', truncated: Boolean(data.truncated),
      });
      setSelectedFileSize(data.size || 0);
      if (needsBytes(viewed)) {
        const { data: blob } = await getProjectFileBlob(id, ref);
        if (request !== fileRequest.current) return;
        replaceFileUrl(objectUrl(blob, frameType(viewed)));
      }
    } catch (e) {
      if (request !== fileRequest.current) return;
      setFileContentError(e.response?.data?.detail || t('projectDetails.errors.loadFile'));
    } finally {
      if (request === fileRequest.current) setFileContentLoading(false);
    }
  }, [id, t, replaceFileUrl, fileIdOf, setSearchParams]);

  const downloadSelectedFile = async () => {
    try {
      const { data } = await getProjectFileBlob(id, fileRef(selectedFilePath));
      saveBlobAs(data, selectedFilePath.split('/').pop());
    } catch (e) {
      toast.error(t('projectDetails.errors.downloadFile'), errorDetail(e));
    }
  };

  const loadFiles = useCallback(async () => {
    setFilesLoading(true);
    setFilesError('');
    try {
      const resp = await getProjectFiles(id);
      const list = resp.data.files || [];
      const ids = resp.data.ids || {};
      fileIdsRef.current = ids;
      setFiles(list);
      if (list.length) {
        const byId = Object.keys(ids).find((p) => ids[p] === linkedFile);
        const linked = byId || (list.includes(linkedFile) ? linkedFile : '');
        const first = linked || list[0];
        const top = new Set();
        list.forEach((p) => { if (p.includes('/')) top.add(p.split('/')[0]); });
        first.split('/').slice(0, -1).forEach((_, i, parts) => top.add(parts.slice(0, i + 1).join('/')));
        setExpandedFolders(top);
        // A link with a path is rewritten to the file's id.
        loadFileContent(first, { link: Boolean(linked) && !byId });
      }
    } catch (e) {
      setFilesError(e.response?.data?.detail || e.message || t('projectDetails.errors.loadFiles'));
    } finally {
      setFilesLoading(false);
    }
  }, [id, loadFileContent, t, linkedFile]);

  const loadChanges = useCallback(async () => {
    setChangesLoading(true);
    setChangesError('');
    try {
      const { data } = await getProjectChanges(id);
      setChanges(data);
    } catch (e) {
      setChangesError(e.response?.data?.detail || e.message || t('projectDetails.changes.errors.list'));
    } finally {
      setChangesLoading(false);
    }
  }, [id, t]);
  const hasRepository = (changes?.repositories?.length || 0) > 0;
  const showChanges = filesView === 'changes' && hasRepository;

  // Files put into the project's folder from here, and one taken out of it:
  // the open one (its bar's button) or, on a wide screen, any in the list (a
  // row's button on hover); asked for again in a modal. An upload opens what
  // it put.
  const fileInputRef = useRef(null);
  const [uploading, setUploading] = useState(false);
  // What the delete modal asks about, { path, folder }, null while it is
  // closed. A folder goes with everything in it.
  const [confirmDelete, setConfirmDelete] = useState(null);
  const uploadFiles = async (list) => {
    const picked = Array.from(list || []);
    if (!picked.length) return;
    setUploading(true);
    let last = '';
    try {
      for (const f of picked) {
        const { data } = await uploadProjectFile(id, f);
        last = data?.path || last;
      }
    } catch (e) {
      toast.error(t('projectDetails.errors.uploadFile'), errorDetail(e));
    } finally {
      setUploading(false);
    }
    await loadFiles();
    loadChanges();
    if (last) loadFileContent(last, { link: true, push: phone && !linkedFile });
  };
  const deleteFile = async ({ path, folder }) => {
    setConfirmDelete(null);
    try {
      // A folder goes by its path; a file by its id when it has one.
      await deleteProjectFile(id, folder ? path : fileRef(path));
    } catch (e) {
      toast.error(t('projectDetails.errors.deleteFile'), errorDetail(e));
      return;
    }
    toast.success(t(folder ? 'projectDetails.folderDeleted' : 'projectDetails.fileDeleted'));
    if (folder ? selectedFilePath.startsWith(`${path}/`) : path === selectedFilePath) {
      setSelectedFilePath('');
      setSelectedFile(null);
      setSelectedFileSize(0);
      // The address no longer names it (on a phone, back to the list); the
      // first file of the list read again opens on a wide screen.
      if (linkedFile) closeFile();
    }
    loadFiles();
    loadChanges();
  };

  const loadTasks = async () => {
    setTasksLoading(true);
    try {
      const resp = await getProjectTasks(id);
      setTasks(resp.data);
    } catch (e) {
      toast.error(t('projectDetails.errors.loadTasks'), errorDetail(e));
    }
    finally { setTasksLoading(false); }
  };

  // `keepMessage` leaves what the card says in place: the reload after an
  // action that just wrote its result there.
  const loadGitStatus = async ({ keepMessage = false } = {}) => {
    setGitLoading(true);
    if (!keepMessage) sayGit('');
    try {
      const resp = await getProjectGitStatus(id);
      setGitStatus(resp.data);
    } catch (e) {
      setGitStatus(null);
      sayGit(e.response?.data?.detail || t('projectDetails.errors.gitStatus'), true);
    } finally { setGitLoading(false); }
  };

  // The loaders are plain functions that change every render, so the effect is
  // keyed on the tab alone: a tab opening is what loads its data.
  useEffect(() => {
    /* eslint-disable react-hooks/set-state-in-effect -- shared loaders, state is set after their awaits */
    if (activeTab === 'Tasks' || activeTab === 'Overview') loadTasks();
    if (activeTab === 'Files') { loadFiles(); loadChanges(); }
    if (activeTab === 'Repository') { loadGitStatus(); loadChanges(); }
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [activeTab]); // eslint-disable-line react-hooks/exhaustive-deps -- only a tab change reloads; the loaders are recreated every render

  const handleClone = async () => {
    setCloning(true);
    sayGit('');
    try {
      const resp = await cloneProjectRepo(id);
      sayGit(`Cloned successfully to ${resp.data.path}`);
      loadGitStatus({ keepMessage: true });
    } catch (e) {
      sayGit(e.response?.data?.detail || t('projectDetails.errors.clone'), true);
    } finally { setCloning(false); }
  };

  const handlePull = async () => {
    setPulling(true);
    sayGit('');
    try {
      const resp = await pullProjectRepo(id);
      sayGit(resp.data.output || t('projectDetails.pulled'));
      loadGitStatus({ keepMessage: true });
      loadChanges();
    } catch (e) {
      sayGit(e.response?.data?.detail || t('projectDetails.errors.pull'), true);
    } finally { setPulling(false); }
  };

  // Sync: the remote's branches as they are now, and the default branch
  // with them when it can fast forward. Nothing of the branch checked out
  // moves, so the message says what did.
  const handleSyncRepo = async () => {
    setSyncingRepo(true);
    sayGit('');
    try {
      const { data: r } = await syncProjectRepo(id);
      const said = r?.warning
        ? t('projectDetails.branches.syncedWarning', { warning: r.warning })
        : r?.default_updated
          ? t('projectDetails.branches.syncedUpdated', { branch: r.default_branch })
          : t('projectDetails.branches.synced');
      sayGit(said, Boolean(r?.warning));
      loadGitStatus({ keepMessage: true });
      loadChanges();
    } catch (e) {
      sayGit(e.response?.data?.detail || t('projectDetails.errors.sync'), true);
    } finally { setSyncingRepo(false); }
  };

  // After a switch or a merge the card says what happened and reads the
  // repository again: other files, other commits.
  const handleBranchDone = (message) => {
    sayGit(message);
    loadGitStatus({ keepMessage: true });
    loadChanges();
  };

  const handleSyncIssues = async () => {
    setSyncingIssues(true);
    sayGit('');
    try {
      const resp = await syncProjectIssues(id);
      const r = resp.data || {};
      sayGit(`Issues synced: ${r.imported || 0} new, ${r.updated || 0} updated (of ${r.total || 0})`);
      loadTasks();
    } catch (e) {
      sayGit(e.response?.data?.detail || t('projectDetails.errors.issueSync'), true);
    } finally { setSyncingIssues(false); }
  };

  const handleConnected = (result) => {
    setShowConnect(false);
    const issues = result?.issues;
    let msg = result?.cloned ? t('projectDetails.repoConnectedCloned') : t('projectDetails.repoConnected');
    if (issues?.error) msg += ` — issue import failed: ${issues.error}`;
    else if (issues) msg += ` — ${issues.imported} issue${issues.imported === 1 ? '' : 's'} imported as tasks`;
    sayGit(msg, Boolean(issues?.error));
    fetchProject();
    loadGitStatus({ keepMessage: true });
  };

  const isConnectedRepo = ['github', 'gitlab', 'bitbucket', 'gitea'].includes(project?.repo?.type) && project?.repo?.remote_id;
  // A repo attached with a remote but no GitHub/GitLab provider still has
  // somewhere to push; it just cannot open a pull/merge request, so the
  // commit window offers it a push and no request.
  const hasRepoRemote = !!project?.repo?.url;

  const [deleting, setDeleting] = useState(false);
  const handleDelete = async () => {
    if (!window.confirm(t('projectDetails.deleteConfirm', { name: project?.name || '' }))) return;
    setDeleting(true);
    try {
      await deleteProject(id);
      toast.success(t('projectDetails.deleted'));
      navigate('/projects');
    } catch (e) {
      toast.error(t('projectDetails.deleteFailed'), errorDetail(e));
    } finally {
      setDeleting(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await updateProject(id, {
        name: editForm.name,
        description: editForm.description,
        status: editForm.status,
        type: editForm.type,
        tags: editForm.tags ? editForm.tags.split(',').map(t => t.trim()).filter(Boolean) : [],
        repo: {
          url: editForm.repo_url || null,
          branch: editForm.repo_branch || 'main',
        },
      });
      setEditing(false);
      fetchProject();
    } catch (e) {
      console.error(e);
    } finally { setSaving(false); }
  };


  const fileTree = useMemo(() => buildFileTree(files), [files]);
  const viewedFile = { name: selectedFilePath, mimeType: selectedFile?.mimeType };
  // A PDF or an HTML page fills the panel edge to edge in its frame.
  const framed = Boolean(selectedFileUrl) && !fileSourceView && (isPdfFile(viewedFile) || isHtmlFile(viewedFile));

  const toggleFolder = (path) => setExpandedFolders((prev) => {
    const next = new Set(prev);
    next.has(path) ? next.delete(path) : next.add(path);
    return next;
  });

  const renderFileNodes = (nodes, depth = 0) => nodes.map((node) => {
    if (node.type === 'dir') {
      const open = expandedFolders.has(node.path);
      // A folder's row, with the same delete button on hover as a file's.
      return (
        <div key={node.path}>
          <div className="group flex items-center rounded hover:bg-gray-50">
            <button
              type="button"
              onClick={() => toggleFolder(node.path)}
              className="flex min-w-0 flex-1 items-center gap-1 text-left px-2 py-1 text-sm text-gray-700"
              style={{ paddingLeft: `${depth * 12 + 8}px` }}
              title={node.path}
            >
              {open ? <ChevronDown className="w-3 h-3 text-gray-400 shrink-0" /> : <ChevronRight className="w-3 h-3 text-gray-400 shrink-0" />}
              {open ? <FolderOpen className="w-4 h-4 text-indigo-400 shrink-0" /> : <Folder className="w-4 h-4 text-indigo-300 shrink-0" />}
              <span className="truncate">{node.name}</span>
            </button>
            {!phone && (
              <button
                type="button"
                onClick={() => setConfirmDelete({ path: node.path, folder: true })}
                title={t('projectDetails.deleteFolder')}
                aria-label={`${t('projectDetails.deleteFolder')}: ${node.name}`}
                className="mr-1 shrink-0 p-1 rounded text-gray-300 hover:text-red-600 hover:bg-red-50 opacity-0 group-hover:opacity-100 focus:opacity-100"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          {open && renderFileNodes(node.children, depth + 1)}
        </div>
      );
    }
    // A file's row; on a wide screen a delete button shows on hover (on a
    // phone the open file's bar has it).
    return (
      <div
        key={node.path}
        className={`group flex items-center rounded ${selectedFilePath === node.path ? 'bg-indigo-50 text-indigo-700 font-medium' : 'text-gray-600 hover:bg-gray-50'}`}
      >
        <button
          type="button"
          onClick={() => loadFileContent(node.path, { link: true, push: phone && !linkedFile })}
          className="flex min-w-0 flex-1 items-center gap-1 text-left px-2 py-1 text-sm"
          style={{ paddingLeft: `${depth * 12 + 20}px` }}
          title={node.path}
        >
          <FileText className="w-3.5 h-3.5 shrink-0 text-gray-400" />
          <span className="truncate">{node.name}</span>
        </button>
        {!phone && (
          <button
            type="button"
            onClick={() => setConfirmDelete({ path: node.path })}
            title={t('projectDetails.deleteFile')}
            aria-label={`${t('projectDetails.deleteFile')}: ${node.name}`}
            className="mr-1 shrink-0 p-1 rounded text-gray-300 hover:text-red-600 hover:bg-red-50 opacity-0 group-hover:opacity-100 focus:opacity-100"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    );
  });

  if (loading) {
    return <PageLoader size="lg" label={t('projectDetails.loading')} />;
  }
  if (!project) return null;

  return (
    // On a phone a tab's content starts right under the app's top bar, as a
    // workspace's does; the Tasks tab keeps the gap over its toolbar.
    <PageContainer fill={activeTab === 'Tasks' || activeTab === 'Files'} className={activeTab === 'Tasks' ? '' : 'phone:!pt-0'}>
      <PageHeader
        icon={FolderGit2}
        title={project.name}
        description={project.description}
        backTo="/projects"
        backLabel={t('projectDetails.projects')}
        // Changing the project belongs to the Overview, where what it
        // changes is shown; the other tabs' heading is the name alone.
        actions={activeTab === 'Overview' ? (
          <button onClick={openEdit}
            title={t('projectDetails.edit')} aria-label={t('projectDetails.edit')}
            className="flex items-center gap-1.5 px-3 phone:px-2.5 py-2 border border-gray-200 rounded-lg text-sm text-gray-600 hover:bg-gray-50">
            <Edit3 className="w-4 h-4" /> <span className="phone:hidden">{t('projectDetails.edit')}</span>
          </button>
        ) : undefined}
      />

      {/* Changing the project: a modal over the page, its tabs left as they
          were. Escape or the backdrop closes it without saving. On a phone
          the form takes the whole screen, the app's top bar included. */}
      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 phone:p-0"
          onMouseDown={(e) => { if (e.target === e.currentTarget) setEditing(false); }}>
          <div role="dialog" aria-modal="true" aria-labelledby="project-edit-title"
            data-testid="project-edit"
            className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-xl phone:h-full phone:max-h-none phone:max-w-none phone:rounded-none pt-safe pb-safe">
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-gray-100 px-6 py-4 phone:px-4 phone:py-3">
              <h2 id="project-edit-title" className="text-lg font-bold text-gray-900">{t('projectDetails.editProject')}</h2>
              <button type="button" onClick={() => setEditing(false)} aria-label={t('projectDetails.cancel')}
                className="text-gray-400 hover:text-gray-600"><X className="h-5 w-5" /></button>
            </div>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-6 phone:p-4">
            <div className="grid grid-cols-2 gap-4">
              <div className="col-span-2">
                <label className="block text-xs font-medium text-gray-500 mb-1">{t('projectDetails.name')}</label>
                <input
                  className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                  value={editForm.name}
                  onChange={e => setEditForm(f => ({ ...f, name: e.target.value }))}
                />
              </div>
              <div className="col-span-2">
                <label className="block text-xs font-medium text-gray-500 mb-1">{t('projectDetails.description')}</label>
                <textarea
                  className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm resize-none"
                  rows={2}
                  value={editForm.description}
                  onChange={e => setEditForm(f => ({ ...f, description: e.target.value }))}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-500 mb-1">{t('projectDetails.status')}</label>
                <select className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                  value={editForm.status} onChange={e => setEditForm(f => ({ ...f, status: e.target.value }))}>
                  <option value="active">{t('projectDetails.active')}</option>
                  <option value="archived">{t('projectDetails.archived')}</option>
                  <option value="completed">{t('projectDetails.completed')}</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-500 mb-1">{t('projectDetails.type')}</label>
                <select className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                  value={editForm.type} onChange={e => setEditForm(f => ({ ...f, type: e.target.value }))}>
                  <option value="general">{t('projectDetails.general')}</option>
                  <option value="code">{t('projectDetails.code')}</option>
                  <option value="research">{t('projectDetails.research')}</option>
                  <option value="documentation">{t('projectDetails.documentation')}</option>
                </select>
              </div>
              <div className="col-span-2">
                <label className="block text-xs font-medium text-gray-500 mb-1">{t('projectDetails.tagsCommaSeparated')}</label>
                <input className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                  value={editForm.tags} onChange={e => setEditForm(f => ({ ...f, tags: e.target.value }))} />
              </div>
            </div>
            {/* Repo */}
            <div className="border border-gray-100 rounded-xl p-4 space-y-2">
              <h4 className="text-xs font-semibold text-gray-600 flex items-center gap-1"><GitBranch className="w-3.5 h-3.5" /> {t('projectDetails.repository')}</h4>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-gray-500 mb-1">URL</label>
                  <input className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                    value={editForm.repo_url} onChange={e => setEditForm(f => ({ ...f, repo_url: e.target.value }))} placeholder="https://github.com/org/repo.git" />
                </div>
                <div>
                  <label className="block text-xs text-gray-500 mb-1">{t('projectDetails.branch')}</label>
                  <input className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm"
                    value={editForm.repo_branch} onChange={e => setEditForm(f => ({ ...f, repo_branch: e.target.value }))} />
                </div>
              </div>
            </div>
          </div>
            {/* One line on any screen: on a phone the button that deletes
                keeps its icon alone. */}
            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-gray-100 px-6 py-4 phone:px-4 phone:py-3">
              <div className="flex min-w-0 gap-2 [&>button]:whitespace-nowrap">
                <button onClick={handleSave} disabled={saving}
                  className="flex items-center gap-1.5 px-4 py-2 bg-indigo-600 text-white text-sm rounded-lg hover:bg-indigo-700 disabled:opacity-50 font-medium">
                  <Save className="w-3.5 h-3.5" /> {saving ? t('common.saving') : t('common.save')}
                </button>
                <button onClick={() => setEditing(false)}
                  className="px-4 py-2 text-sm border border-gray-200 rounded-lg hover:bg-gray-50">
                  {t('projectDetails.cancel')}
                </button>
              </div>
              {/* Deleting a project lives here, in its settings, not on the card list. */}
              <button onClick={handleDelete} disabled={deleting}
                title={t('projectDetails.deleteProject')} aria-label={t('projectDetails.deleteProject')}
                className="flex shrink-0 items-center gap-1.5 px-3 phone:px-2.5 py-2 text-sm text-red-600 border border-red-200 rounded-lg hover:bg-red-50 disabled:opacity-50 whitespace-nowrap">
                <Trash2 className="w-3.5 h-3.5 phone:w-4 phone:h-4" /> <span className="phone:hidden">{t('projectDetails.deleteProject')}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Tabs */}
      <TabRow
        className="shrink-0"
        tabs={[
            ...TABS,
            ...(project.type === 'code' || (project.repo?.type && project.repo.type !== 'none') ? ['Repository'] : []),
            'Deploy',
          ].map(tab => (
            <button
              key={tab}
              type="button"
              onClick={() => setActiveTab(tab)}
              className={tabClass(activeTab === tab)}
              aria-current={activeTab === tab ? 'page' : undefined}
            >
              {t(`projectDetails.tabs.${tab.toLowerCase()}`)}
            </button>
          ))}
        actions={activeTab === 'Tasks' && <div ref={setTaskToolbar} className="flex items-center w-full sm:w-auto" />}
      />

      {/* The open tab's content; on a phone it runs edge to edge. */}
      <div className={`${activeTab === 'Tasks' || activeTab === 'Files' ? 'flex-1 min-h-0 flex flex-col' : ''} ${PHONE_BLEED}`}>
        {/* Tab Content */}
        {/* What the project is and where it stands (its type, its status, its
            repository, its tags): the first thing on the Overview, and on no
            other tab, where the page's heading is its name alone. */}
        {activeTab === 'Overview' && (
          <div className={`mb-4 phone:mb-0 phone:py-2.5 flex flex-wrap items-center gap-2 ${PHONE_ROW_PAD}`} data-testid="project-badges">
            <span className="shrink-0 text-xs px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-700 font-medium">{project.type}</span>
            <span className={`shrink-0 text-xs px-2 py-0.5 rounded-full font-medium ${
              project.status === 'active' ? 'bg-green-100 text-green-700' :
              project.status === 'completed' ? 'bg-blue-100 text-blue-700' : 'bg-gray-100 text-gray-500'
            }`}>{project.status}</span>
            {onDefaultWorkspace && (
              <span className="shrink-0 text-xs text-gray-400">{t('projectDetails.workspace')} <strong>{project.workspace}</strong></span>
            )}
            {project.repo?.type && project.repo.type !== 'none' && (
              <span className="flex shrink-0 items-center gap-1 text-xs bg-gray-100 text-gray-600 px-2 py-0.5 rounded-full">
                <GitBranch className="w-3 h-3" /> {project.repo.type}
                {project.repo.url && <a href={project.repo.url} target="_blank" rel="noreferrer" className="ml-1 underline">{t('projectDetails.repo')}</a>}
              </span>
            )}
            {project.tags?.map(tag => (
              <span key={tag} className="shrink-0 text-xs text-gray-500 bg-gray-50 border border-gray-200 px-1.5 py-0.5 rounded">
                {tag}
              </span>
            ))}
          </div>
        )}
        {activeTab === 'Overview' && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="bg-white rounded-xl border border-gray-200 p-5">
              <h3 className="text-sm font-semibold text-gray-700 mb-3 flex items-center gap-2">
                <CheckSquare className="w-4 h-4 text-indigo-500" /> {t('projectDetails.tasks')}
              </h3>
              <div className="text-3xl font-bold text-gray-900">{project.tasks_count ?? 0}</div>
              <Link to={`/tasks?project=${project.id}`} className="text-xs text-indigo-600 hover:underline mt-1 block">
                {t('projectDetails.viewAllTasks')}
              </Link>
            </div>
            <div className="bg-white rounded-xl border border-gray-200 p-5">
              <h3 className="text-sm font-semibold text-gray-700 mb-3 flex items-center gap-2">
                <GitBranch className="w-4 h-4 text-gray-500" /> {t('projectDetails.repository')}
              </h3>
              {project.repo?.type !== 'none' ? (
                <>
                  <p className="text-sm text-gray-600 font-medium capitalize">{project.repo?.type}</p>
                  {project.repo?.url && <p className="text-xs text-gray-400 truncate">{project.repo.url}</p>}
                  <p className="text-xs text-gray-400">{t('projectDetails.branch')}: {project.repo?.branch}</p>
                </>
              ) : (
                <p className="text-sm text-gray-400 italic">{t('projectDetails.noRepoConfigured')}</p>
              )}
            </div>
            <div className="bg-white rounded-xl border border-gray-200 p-5">
              <h3 className="text-sm font-semibold text-gray-700 mb-3 flex items-center gap-2">
                <Clock className="w-4 h-4 text-gray-400" /> {t('projectDetails.info')}
              </h3>
              <p className="text-xs text-gray-500">{t('projectDetails.created')}</p>
              <p className="text-sm text-gray-700">{new Date(project.created_at).toLocaleDateString()}</p>
              <p className="text-xs text-gray-500 mt-2">{t('projectDetails.updated')}</p>
              <p className="text-sm text-gray-700">{new Date(project.updated_at).toLocaleDateString()}</p>
            </div>
          </div>
        )}

        {activeTab === 'Tasks' && (
          <div className="flex-1 min-h-0 flex gap-3">
            <div className="flex-1 min-w-0 min-h-0 overflow-y-auto">
              <TaskBoard
                workspace={project.workspace}
                projectId={project.id}
                selectedWorkspace={project.workspace}
                showWorkspaceColumn={false}
                liveUpdates={liveUpdates}
                toolbarTarget={taskToolbar}
                // On a phone the search is a button, as on a workspace's Tasks tab.
                searchInWindow
                // After the board's search box, before its List/Kanban and New task.
                extraControls={<>
                  {/* On a phone the corner chat button is the one way in. */}
                  <button onClick={planner.toggle} aria-pressed={planner.open}
                    className={`flex phone:hidden items-center gap-1.5 px-2 sm:px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
                      planner.open ? 'text-emerald-700 bg-emerald-50' : 'text-emerald-600 hover:bg-emerald-50'}`}
                    title={planner.open ? t('flowPlannerChat.hidePlanner') : t('projectDetails.showTheTaskPlanner')}>
                    {planner.open ? <PanelRightClose className="w-4 h-4" /> : <PanelRightOpen className="w-4 h-4" />} <span className="hidden sm:inline">{t('projectDetails.planner')}</span>
                  </button>
                </>}
              />
            </div>
            {planner.slot && createPortal(
              <PlannerChat projectId={project.id} onGenerated={loadTasks}
                tools={planner.tools} />,
              planner.slot,
            )}
          </div>
        )}

        {activeTab === 'Overview' && (() => {
          // Every task status, with the colours and names the task pages use
          // (task/taskUtils.js), done first; a resolved or reviewed task is
          // shown as what it is, not as an unknown grey word.
          const statusOrder = ['done', ...ALL_STATUSES.map((s) => s.value).filter((v) => v !== 'done')];
          const statusLabel = (s) => t(`taskStatus.${statusCfg(s).value}`);
          const total = tasks.length;
          const doneCnt = tasks.filter(t => t.status === 'done').length;
          const pct = total > 0 ? Math.round((doneCnt / total) * 100) : 0;
          const byCounts = {};
          tasks.forEach(t => { byCounts[t.status] = (byCounts[t.status] || 0) + 1; });

          return (
            <div className="space-y-6 mt-6">
              <div className="bg-white rounded-xl border border-gray-200 p-6">
                <h3 className="text-base font-semibold text-gray-800 mb-4 flex items-center gap-2">
                  {t('projectDetails.projectProgress')}
                </h3>
                {tasksLoading ? (
                  <PageLoader size="sm" label={t('projectDetails.loading')} />
                ) : total === 0 ? (
                  <div className="text-center py-8 text-gray-400">
                    <CheckSquare className="w-10 h-10 mx-auto mb-2 opacity-30" />
                    <p className="text-sm">{t('projectDetails.noTasksInThisProject')}</p>
                  </div>
                ) : (
                  <>
                    <div className="flex items-end justify-between mb-2">
                      <span className="text-3xl font-bold text-gray-900">{pct}%</span>
                      <span className="text-sm text-gray-500">{t('projectDetails.tasksDone', { done: doneCnt, total })}</span>
                    </div>
                    <div className="w-full bg-gray-100 rounded-full h-3 mb-6">
                      <div className="bg-green-500 h-3 rounded-full transition-all" style={{ width: `${pct}%` }} />
                    </div>
                    <div className="flex flex-wrap items-center gap-2 mb-6">
                      {statusOrder.map(s => {
                        const cnt = byCounts[s] || 0;
                        if (!cnt) return null;
                        return (
                          <div key={s} className="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg border border-gray-100 bg-gray-50">
                            <StatusBadge status={s} size="xs" />
                            <span className="text-sm font-bold text-gray-700">{cnt}</span>
                          </div>
                        );
                      })}
                    </div>

                    {/* Task list */}
                    <div className="border-t border-gray-100 pt-4 mb-6">
                      <h4 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-3">{t('projectDetails.tasks')}</h4>
                      {/* Small cards: a task here is its name and where it stands. */}
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2">
                        {tasks.map(task => {
                          const cfg = statusCfg(task.status);
                          return (
                            <Link
                              key={task.id}
                              to={`/tasks/${task.id}`}
                              className="flex items-center gap-2 px-3 py-2 rounded-lg border border-gray-200 bg-white hover:border-indigo-300 hover:shadow-sm transition-all min-w-0"
                            >
                              <span className={`w-1 self-stretch rounded-full shrink-0 ${cfg.dot}`} />
                              <span className="text-sm text-gray-800 truncate flex-1" title={task.title}>{task.title}</span>
                              <span className={`text-[11px] px-2 py-0.5 rounded-full font-medium shrink-0 ${cfg.bg} ${cfg.text}`} title={statusLabel(task.status)}>
                                {statusLabel(task.status)}
                              </span>
                            </Link>
                          );
                        })}
                      </div>
                    </div>

                    {/* Activity log */}
                    {(() => {
                      const logEntries = tasks.flatMap(t =>
                        (t.activity_log || []).map(e => ({ ...e, taskTitle: t.title, taskId: t.id }))
                      ).sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
                      if (!logEntries.length) return null;
                      const typeStyle = {
                        created: { dot: 'bg-indigo-400', text: 'text-indigo-600' },
                        status_change: { dot: 'bg-yellow-400', text: 'text-yellow-700' },
                        agent_assigned: { dot: 'bg-blue-400', text: 'text-blue-700' },
                        agent_state: { dot: 'bg-purple-400', text: 'text-purple-700' },
                        agent_cleared: { dot: 'bg-gray-400', text: 'text-gray-500' },
                      };
                      return (
                        <div className="border-t border-gray-100 pt-4">
                          <h4 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-3">{t('projectDetails.activityLog')}</h4>
                          <div className="space-y-0 max-h-80 overflow-y-auto">
                            {logEntries.map((e, i) => {
                              const style = typeStyle[e.type] || { dot: 'bg-gray-300' };
                              const ts = new Date(e.timestamp);
                              return (
                                <div key={i} className="flex gap-3 pb-3">
                                  <div className="flex flex-col items-center">
                                    <span className={`w-2 h-2 rounded-full mt-1.5 shrink-0 ${style.dot}`} />
                                    {i < logEntries.length - 1 && <span className="w-px flex-1 bg-gray-100 mt-1" />}
                                  </div>
                                  <div className="pb-1 min-w-0">
                                    <div className="flex items-baseline gap-2 flex-wrap">
                                      <span className="text-xs text-gray-700"><ActivityText entry={e} agent={entryAgent(e)} /></span>
                                      <Link to={`/tasks/${e.taskId}`} className="text-xs text-gray-400 hover:text-indigo-500 truncate max-w-xs">{e.taskTitle}</Link>
                                    </div>
                                    <span className="text-[10px] text-gray-400">{ts.toLocaleString()}</span>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })()}
                  </>
                )}
              </div>
            </div>
          );
        })()}

        {/* On a phone the diagram runs edge to edge (the page's gutter undone,
            the card's side borders and corners dropped); held upright, a line
            asks for the phone on its side. */}
        {activeTab === 'Architecture' && (
          <div className="phone:[&>div]:rounded-none phone:[&>div]:border-x-0">
            {/* No gap and no lines of its own: the top bar's line is over
                it and the graph's under it. */}
            <p className="hidden phone:portrait:flex items-center gap-2 px-4 py-2 text-sm text-indigo-700 bg-indigo-50">
              <Smartphone className="w-4 h-4 shrink-0 rotate-90" /> {t('projectDetails.rotateForArchitecture')}
            </p>
            <ProjectGraph projectId={project.id} />
          </div>
        )}

        {activeTab === 'Files' && (
          /* The whole height of the page: the tree and the file each scroll
             on their own inside it, and run to the card's edges (padding on
             top only). */
          <div className="bg-white shadow-sm border border-gray-200 rounded-xl overflow-hidden pt-6 phone:pt-3 flex-1 min-h-0 flex flex-col">
            <div className="mb-4 px-6 phone:mb-3 phone:px-4 flex items-center gap-2 shrink-0">
              <h3 className="min-w-0 flex-1 text-base font-semibold text-gray-800 flex items-center gap-2">
                <FileText className="w-5 h-5 text-indigo-500" /> {t('projectDetails.projectFiles')}
              </h3>
              {/* The files as they are, or what changed in them since the
                  repository's last commit; only a project with a repository
                  has the second. */}
              {hasRepository && (
                <div className="flex shrink-0 rounded-lg border border-gray-200 overflow-hidden text-xs font-semibold" role="group" data-testid="project-files-view">
                  {[
                    ['files', FileText, t('projectDetails.changes.viewFiles')],
                    ['changes', GitBranch, t('projectDetails.changes.viewChanges')],
                  ].map(([view, Icon, label], i) => (
                    <button
                      key={view}
                      type="button"
                      onClick={() => { setFilesView(view); if (view === 'changes') loadChanges(); }}
                      aria-pressed={(showChanges ? 'changes' : 'files') === view}
                      title={label}
                      className={`inline-flex items-center gap-1 px-2.5 py-1.5 transition-colors ${i ? 'border-l border-gray-200' : ''} ${
                        (showChanges ? 'changes' : 'files') === view ? 'bg-indigo-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}
                    >
                      <Icon className="w-3.5 h-3.5" />
                      <span className="phone:hidden">{label}</span>
                      {view === 'changes' && changes.files.length > 0 && (
                        <span className="tabular-nums">{changes.files.length}{changes.truncated ? '+' : ''}</span>
                      )}
                    </button>
                  ))}
                </div>
              )}
              <input ref={fileInputRef} type="file" multiple className="hidden" data-testid="project-file-input"
                onChange={(e) => { uploadFiles(e.target.files); e.target.value = ''; }} />
              <button type="button" onClick={() => fileInputRef.current?.click()} disabled={uploading}
                title={t('projectDetails.uploadFile')} aria-label={t('projectDetails.uploadFile')}
                className="inline-flex shrink-0 items-center gap-1.5 bg-indigo-600 text-white px-3 phone:px-2 py-1.5 rounded-lg text-sm font-semibold hover:bg-indigo-700 transition-colors disabled:opacity-50">
                {uploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
                <span className="phone:hidden">{uploading ? t('projectDetails.uploading') : t('projectDetails.uploadFile')}</span>
              </button>
            </div>
            {confirmDelete && (
              <ConfirmModal
                title={t(confirmDelete.folder ? 'projectDetails.deleteFolderConfirmTitle' : 'projectDetails.deleteFileConfirmTitle',
                  { name: confirmDelete.path.split('/').pop() })}
                confirmLabel={t('projectDetails.deleteFile')}
                cancelLabel={t('projectDetails.cancel')}
                icon={Trash2}
                danger
                onConfirm={() => deleteFile(confirmDelete)}
                onCancel={() => setConfirmDelete(null)}
              >
                {confirmDelete.folder
                  ? t('projectDetails.deleteFolderConfirmBody', {
                    path: confirmDelete.path,
                    count: files.filter((f) => f.startsWith(`${confirmDelete.path}/`)).length,
                  })
                  : t('projectDetails.deleteFileConfirmBody', { path: confirmDelete.path })}
              </ConfirmModal>
            )}
            {showChanges ? (
              <ProjectChanges
                projectId={id}
                changes={changes}
                loading={changesLoading}
                error={changesError}
                onRefresh={loadChanges}
                phone={phone}
                onOpenFile={(path) => {
                  setFilesView('files');
                  loadFileContent(path, { link: true, push: phone && !linkedFile });
                }}
              />
            ) : filesLoading ? (
              <p className="ah-wait text-sm text-gray-400 px-6 pb-6">{t('projectDetails.loadingFiles')}</p>
            ) : filesError ? (
              <p className="text-sm text-red-500 px-6 pb-6">{filesError}</p>
            ) : files.length ? (
              // One block: the list, a divider, the file.
              <div className="grid grid-cols-1 lg:grid-cols-[minmax(18rem,1fr)_minmax(0,5fr)] flex-1 min-h-0 border-t border-gray-200 overflow-hidden">
                <div className={`p-2 min-h-0 overflow-y-auto border-b lg:border-b-0 lg:border-r border-gray-200 ${phone && linkedFile ? 'hidden' : ''}`}>
                  {renderFileNodes(fileTree)}
                </div>
                <div className={fileFull ? FULL_SCREEN_CLS : `min-w-0 min-h-0 flex flex-col ${phone && !linkedFile ? 'hidden' : ''}`}>
                  <div className="px-4 py-2 border-b border-gray-200 bg-gray-50 shrink-0 flex flex-wrap items-center justify-between gap-2">
                    {phone && (
                      <button type="button" onClick={closeFile} title={t('common.back')} aria-label={t('common.back')}
                        className="-ml-2 p-1.5 rounded-lg text-gray-500 hover:bg-white shrink-0">
                        <ChevronLeft className="w-5 h-5" />
                      </button>
                    )}
                    <div className="min-w-[8rem] flex-1">
                      <div className="hidden sm:block text-xs text-gray-500">{t('projectDetails.selectedFile')}</div>
                      <div className="text-sm text-gray-700 truncate">{selectedFilePath || '-'}</div>
                      {selectedFileSize > 0 && (
                        <div className="text-xs text-gray-400 mt-0.5">{t('projectDetails.bytes', { count: selectedFileSize })}</div>
                      )}
                    </div>
                    {selectedFilePath && selectedFile && (
                      <div className="flex items-center gap-2 shrink-0">
                        {hasSourceView(viewedFile) && (
                          <div className="flex rounded-lg border border-gray-200 overflow-hidden text-xs font-semibold">
                            <button
                              type="button"
                              onClick={() => setFileSourceView(false)}
                              title={t('projectDetails.fileView.rendered')}
                              className={`inline-flex items-center gap-1 px-2.5 py-1 transition-colors ${!fileSourceView ? 'bg-indigo-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}
                            >
                              <Eye className="w-3.5 h-3.5" /> <span className="phone:hidden">{t('projectDetails.fileView.rendered')}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setFileSourceView(true)}
                              title={t(isPdfFile(viewedFile) ? 'projectDetails.fileView.text' : 'projectDetails.fileView.source')}
                              className={`inline-flex items-center gap-1 px-2.5 py-1 transition-colors border-l border-gray-200 ${fileSourceView ? 'bg-indigo-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}
                            >
                              <Code2 className="w-3.5 h-3.5" /> <span className="phone:hidden">{t(isPdfFile(viewedFile) ? 'projectDetails.fileView.text' : 'projectDetails.fileView.source')}</span>
                            </button>
                          </div>
                        )}
                        <FullScreenButton on={fileFull} onToggle={toggleFileFull} />
                        <button
                          type="button"
                          onClick={downloadSelectedFile}
                          title={t('projectDetails.fileView.download')}
                          aria-label={t('projectDetails.fileView.download')}
                          className="inline-flex items-center p-1.5 text-gray-600 border border-gray-200 rounded-lg hover:bg-white"
                        >
                          <Download className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDelete({ path: selectedFilePath })}
                          title={t('projectDetails.deleteFile')}
                          aria-label={t('projectDetails.deleteFile')}
                          className="inline-flex items-center gap-1.5 px-2.5 phone:px-1.5 py-1 text-xs font-semibold text-red-600 border border-red-200 rounded-lg hover:bg-red-50"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span className="phone:hidden">{t('projectDetails.deleteFile')}</span>
                        </button>
                      </div>
                    )}
                  </div>
                  <div className={`${framed ? '' : `p-4 ${SOURCE_EDGE}`} flex-1 min-h-0 overflow-auto`}>
                    {fileContentLoading ? (
                      <p className="ah-wait text-sm text-gray-500 p-4">{t('projectDetails.loading')}</p>
                    ) : fileContentError ? (
                      <p className="text-sm text-red-600 p-4">{fileContentError}</p>
                    ) : selectedFilePath && selectedFile ? (
                      <FileViewer
                        name={selectedFilePath} mimeType={selectedFile.mimeType} url={selectedFileUrl}
                        text={selectedFile.text} kind={selectedFile.kind} truncated={selectedFile.truncated}
                        source={fileSourceView} frameClassName="w-full h-full border-0 bg-white"
                        codeClassName=""
                      />
                    ) : (
                      <p className="text-sm text-gray-500">{t('projectDetails.selectAFileToPreview')}</p>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <p className="text-sm text-gray-400 px-6 pb-6">{t('projectDetails.noFilesFoundInThis')}</p>
            )}
          </div>
        )}

        {activeTab === 'Repository' && (
          <div className="space-y-4">
            {/* Actions */}
            <div className="bg-white rounded-xl border border-gray-200 p-5">
              <div className="flex items-center gap-3 flex-wrap">
                <h3 className="text-sm font-semibold text-gray-700 flex-1">
                  <GitBranch className="w-4 h-4 inline mr-1.5 text-gray-500" />
                  {project.repo?.type !== 'none' ? `${project.repo?.type} — ${project.repo?.url || t('projectDetails.noUrl')}` : t('projectDetails.noRepoConfigured')}
                </h3>
                {!isConnectedRepo && (
                  <button title={t('projectDetails.connectRepository')}
                    onClick={() => setShowConnect(true)}
                    className="flex items-center gap-1.5 px-3 py-1.5 border border-indigo-200 text-indigo-700 text-xs font-medium rounded-lg hover:bg-indigo-50"
                  >
                    <Link2 className="w-3.5 h-3.5" /> <span className="phone:hidden">{t('projectDetails.connectRepository')}</span>
                  </button>
                )}
                {isConnectedRepo && (
                  <button title={t('projectDetails.syncIssues')}
                    onClick={handleSyncIssues} disabled={syncingIssues}
                    className="flex items-center gap-1.5 px-3 py-1.5 border border-indigo-200 text-indigo-700 text-xs font-medium rounded-lg hover:bg-indigo-50 disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${syncingIssues ? 'animate-spin' : ''}`} /> <span className="phone:hidden">{syncingIssues ? t('projectDetails.syncing') : t('projectDetails.syncIssues')}</span>
                  </button>
                )}
                {/* Sync and Pull need a clone to work on. Connecting a repository
                    clones it, so Clone is offered only where there is none
                    (the note under this card). Sync brings the remote's
                    branches; Pull moves the branch checked out. */}
                {project.repo?.url && gitStatus && (
                  <button title={t('projectDetails.branches.syncTitle')} data-testid="repo-sync"
                    onClick={handleSyncRepo} disabled={syncingRepo}
                    className="flex items-center gap-1.5 px-3 py-1.5 border border-gray-200 text-xs font-medium rounded-lg hover:bg-gray-50 disabled:opacity-50"
                  >
                    <CloudDownload className={`w-3.5 h-3.5 ${syncingRepo ? 'animate-pulse' : ''}`} /> <span className="phone:hidden">{syncingRepo ? t('projectDetails.syncing') : t('projectDetails.branches.sync')}</span>
                  </button>
                )}
                {project.repo?.url && gitStatus && (
                  <button title={'Pull'}
                    onClick={handlePull} disabled={pulling}
                    className="flex items-center gap-1.5 px-3 py-1.5 border border-gray-200 text-xs font-medium rounded-lg hover:bg-gray-50 disabled:opacity-50"
                  >
                    <ArrowUpDown className="w-3.5 h-3.5" /> <span className="phone:hidden">{pulling ? 'Pulling…' : 'Pull'}</span>
                  </button>
                )}
                <button onClick={() => { loadGitStatus(); loadChanges(); }} title={t('common.refresh')} aria-label={t('common.refresh')} className="p-1.5 text-gray-400 hover:text-gray-600 rounded">
                  <RefreshCw className="w-4 h-4" />
                </button>
              </div>
              {gitMsg && (
                <div data-testid="repo-message" className={`mt-3 p-3 rounded-lg text-xs whitespace-pre-wrap ${
                  gitMsgBad ? 'bg-red-50 text-red-700' : 'bg-green-50 text-green-700'
                }`}>{gitMsg}</div>
              )}
            </div>

            <ChecksCard key={project.id} project={project} onSaved={(saved) => saved && setProject((p) => ({ ...p, ...saved }))} />
            {/* Read again when the install commands change: they decide whether there is one. */}
            <TestEnvCard key={`${project.id}:${(project.checks?.setup || []).join('\n')}`} project={project} />

            <TrackerCard projectId={project.id} workspace={project.workspace} />

            {gitLoading ? (
              <PageLoader size="sm" label={t('projectDetails.loadingGitStatus')} />
            ) : gitStatus ? (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* What is changed in the repository, and the commit of it. */}
                <RepoChanges
                  branch={gitStatus.branch}
                  statusText={gitStatus.status}
                  changes={changes}
                  canPush={hasRepoRemote}
                  defaultBranch={project.repo?.branch || 'main'}
                  onCommit={(repo) => setCommitFor({
                    path: repo.path || '', branch: repo.branch || '', unpublished: repo.unpublished || 0,
                  })}
                  onOpenFile={setChangedFile}
                  onBranch={(mode, changedCount) => setBranchFor({ mode, changedCount })}
                />
                {/* No padding under the list: the commits fill the card down
                    to its bottom edge, however tall the row makes it, and
                    scroll under that edge. */}
                <div className="flex flex-col bg-white rounded-xl border border-gray-200 p-5 pb-0 overflow-hidden">
                  <h4 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">{t('projectDetails.recentCommits')}</h4>
                  <RecentCommits log={gitStatus.recent_commits} emptyText={t('projectDetails.noCommits')} />
                </div>
              </div>
            ) : (
              <div className="text-center py-8 text-gray-400">
                <Terminal className="w-10 h-10 mx-auto mb-2 opacity-30" />
                <p className="text-sm">{t('projectDetails.noLocalRepoFoundClone')}</p>
                {project.repo?.url && (
                  <button onClick={handleClone} disabled={cloning} data-testid="project-clone"
                    className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 text-white text-xs font-medium rounded-lg hover:bg-indigo-700 disabled:opacity-50"
                  >
                    <Download className="w-3.5 h-3.5" /> {cloning ? t('projectDetails.cloning') : t('projectDetails.clone')}
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {activeTab === 'Deploy' && (
          // The system workspace's project is the hub itself: its Deploy tab
          // builds versions of the hub and switches between them
          // (docs/releases.md). Every other project deploys as before.
          project.id === SYSTEM_PROJECT_ID ? <ReleasesPanel /> : <DeployPanel project={project} />
        )}

        {/* A changed file, opened from the Repository tab's list */}
        {changedFile && (
          <ChangedFileModal projectId={id} file={changedFile} onClose={() => setChangedFile(null)} />
        )}

        {/* Commit window, from the Repository tab */}
        {commitFor && (
          <CommitChangesModal
            project={project}
            branch={commitFor.branch}
            files={(changes?.files || []).filter((f) => f.repository === commitFor.path)}
            truncated={Boolean(changes?.truncated)}
            unpublished={commitFor.unpublished}
            hasRemote={hasRepoRemote}
            connected={Boolean(isConnectedRepo)}
            onClose={() => setCommitFor(null)}
            onDone={() => { loadChanges(); loadGitStatus(); }}
          />
        )}

        {/* Switch the branch or merge one into it, from the Repository tab */}
        {branchFor && (
          <BranchModal
            projectId={id}
            mode={branchFor.mode}
            current={gitStatus?.branch || ''}
            changedCount={branchFor.changedCount}
            hasRemote={hasRepoRemote}
            onDone={handleBranchDone}
            onClose={() => setBranchFor(null)}
          />
        )}

        {/* Connect repository modal */}
        {showConnect && (
          <ImportRepoModal
            mode="connect"
            project={project}
            onClose={() => setShowConnect(false)}
            onDone={handleConnected}
          />
        )}
      </div>
    </PageContainer>
  );
}
