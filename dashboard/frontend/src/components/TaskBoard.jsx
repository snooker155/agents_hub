import React, { createContext, useContext, useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from 'react-router-dom';
import { useLiveRefetch } from './stream';
import { PHONE_ROW_PAD, usePhone } from '../lib/phone';
import CompactSelect from './CompactSelect';
import {
  Plus, CheckCircle, Clock, AlertCircle, StopCircle, Loader,
  ExternalLink, Trash2, List, Columns, UserPlus, ChevronRight,
  GitBranch, User, X, Github, Gitlab, Workflow, Folder, HelpCircle, ShieldQuestion,
  Users, RotateCw, Search, ListTree, Check, ChevronDown, Layers, CircleSlash, CornerDownRight
} from 'lucide-react';
import { getTasks, deleteTask, approveAssignment, approveTaskCall, rejectAssignment, updateTask, getProjects } from '../api';
import CreateTaskModal from './CreateTaskModal';
import AssignExecutorModal from './task/AssignExecutorModal';
import DependencyChips from './task/DependencyChips';
import { projectTasksBack } from './task/taskBack';
import TaskWaitNote from './task/TaskWaitNote';
import { taskWait } from './task/taskWait';
import { confirmStatusChange } from './task/taskUtils';
import { useI18n, statusLabel } from '../i18n';

// ─── Status configuration ────────────────────────────────────────────────────
const STATUS_CONFIG = {
  todo:        { bg: 'bg-gray-100',   text: 'text-gray-600',   icon: Clock,        },
  ready:       { bg: 'bg-blue-100',   text: 'text-blue-700',   icon: CheckCircle,  },
  pending:     { bg: 'bg-amber-100',  text: 'text-amber-700',  icon: Clock,        },
  awaiting_input: { bg: 'bg-amber-100', text: 'text-amber-700', icon: HelpCircle, },
  awaiting_approval: { bg: 'bg-amber-100', text: 'text-amber-700', icon: ShieldQuestion, },
  in_progress: { bg: 'bg-yellow-100', text: 'text-yellow-700', icon: Loader,       },
  blocked:     { bg: 'bg-red-100',    text: 'text-red-700',    icon: AlertCircle,  },
  stopped:     { bg: 'bg-gray-100',   text: 'text-gray-500',   icon: StopCircle,   },
  resolved:    { bg: 'bg-purple-100', text: 'text-purple-700', icon: CheckCircle,  },
  reviewing:   { bg: 'bg-cyan-100',   text: 'text-cyan-700',   icon: Loader,       },
  reviewed:    { bg: 'bg-teal-100',   text: 'text-teal-700',   icon: CheckCircle,  },
  done:        { bg: 'bg-green-100',  text: 'text-green-700',  icon: CheckCircle,  },
};

// ─── Executor display (agent / flow / team / loop) ──────────────────────────
// task.executor is the source of truth (see tasks.models.Executor); a task
// from before that field existed falls back to the flow_id heuristic this
// used to rely on exclusively, so an older-shaped task still reads correctly.
const EXECUTOR_ICON = { agent: User, flow: Workflow, team: Users, loop: RotateCw };
const EXECUTOR_BADGE = {
  flow: { label: 'flow', cls: 'bg-purple-50 text-purple-600 border-purple-100' },
  team: { label: 'team', cls: 'bg-indigo-50 text-indigo-600 border-indigo-100' },
  loop: { label: 'loop', cls: 'bg-teal-50 text-teal-600 border-teal-100' },
};

// The router state a task opened from this board gets: on a project's board,
// the way back to it (task/taskBack.js).
const BackStateContext = createContext(undefined);

// The answers a person gives from the board to what a task waits for
// (task/TaskWaitNote.jsx): `{ busyById, onCall(taskId, approved),
// onAssignment(taskId, approved) }`.
const WaitAnswersContext = createContext(null);

// What a task waits for, with its yes and no, on a card or a row.
function WaitNote({ task, footer = false, className = '' }) {
  const backState = useContext(BackStateContext);
  const answers = useContext(WaitAnswersContext);
  return (
    <TaskWaitNote
      task={task}
      className={className}
      footer={footer}
      linkState={backState}
      busy={!!answers?.busyById[task.id]}
      onCall={answers && ((approved) => answers.onCall(task.id, approved))}
      onAssignment={answers && ((approved) => answers.onAssignment(task.id, approved))}
    />
  );
}

// The project filter's value for tasks that belong to no project.
const NO_PROJECT = '__none__';

function executorLabel(task) {
  const kind = task.executor?.kind || (task.assigned_agent_params?.flow_id ? 'flow' : 'agent');
  const id = task.executor?.id || task.assigned_agent_type || '';
  return { kind, id, Icon: EXECUTOR_ICON[kind] || User, badge: EXECUTOR_BADGE[kind] };
}

// ─── Kanban columns: each column maps to one or more backend statuses ────────
const KANBAN_COLUMNS = [
  {
    id: 'todo', labelKey: 'taskBoard.columns.todo', targetStatus: 'todo',
    statuses: ['todo'],
    headerBg: 'bg-gray-200', headerText: 'text-gray-800',
    dotColor: 'bg-gray-500', dropBorder: 'border-gray-300',
  },
  {
    id: 'ready', labelKey: 'taskBoard.columns.ready', targetStatus: 'ready',
    statuses: ['ready'],
    headerBg: 'bg-blue-50', headerText: 'text-blue-700',
    dotColor: 'bg-blue-500', dropBorder: 'border-blue-300',
  },
  {
    // Anything needing a human: assignment approval (pending), an answer to the
    // agent's question (awaiting_input), or a yes/no on a tool call it wants to
    // make (awaiting_approval). Not droppable — these are entered/left by the
    // system or via the task's own actions, not by dragging.
    id: 'waiting_approval', labelKey: 'taskBoard.columns.waiting', targetStatus: 'pending',
    statuses: ['pending', 'awaiting_input', 'awaiting_approval'],
    headerBg: 'bg-amber-50', headerText: 'text-amber-700',
    dotColor: 'bg-amber-500', dropBorder: 'border-amber-300',
    droppable: false,
  },
  {
    id: 'in_progress', labelKey: 'taskBoard.columns.in_progress', targetStatus: 'in_progress',
    statuses: ['in_progress'],
    headerBg: 'bg-yellow-50', headerText: 'text-yellow-700',
    dotColor: 'bg-yellow-500', dropBorder: 'border-yellow-300',
  },
  {
    id: 'blocked', labelKey: 'taskBoard.columns.blocked', targetStatus: 'blocked',
    statuses: ['blocked'],
    headerBg: 'bg-red-50', headerText: 'text-red-700',
    dotColor: 'bg-red-500', dropBorder: 'border-red-300',
  },
  {
    // A task a person stopped is not solved: it has a column of its own, not
    // a place among the resolved ones.
    id: 'stopped', labelKey: 'taskBoard.columns.stopped', targetStatus: 'stopped',
    statuses: ['stopped'],
    headerBg: 'bg-gray-100', headerText: 'text-gray-600',
    dotColor: 'bg-gray-400', dropBorder: 'border-gray-300',
    // Shown only while it holds a task, so the board keeps its width.
    hideEmpty: true,
  },
  {
    id: 'resolved', labelKey: 'taskBoard.columns.resolved', targetStatus: 'resolved',
    statuses: ['resolved'],
    headerBg: 'bg-purple-50', headerText: 'text-purple-700',
    dotColor: 'bg-purple-500', dropBorder: 'border-purple-300',
  },
  {
    id: 'reviewing', labelKey: 'taskBoard.columns.reviewing', targetStatus: 'reviewing',
    statuses: ['reviewing'],
    headerBg: 'bg-cyan-50', headerText: 'text-cyan-700',
    dotColor: 'bg-cyan-500', dropBorder: 'border-cyan-300',
    droppable: false,
  },
  {
    id: 'reviewed', labelKey: 'taskBoard.columns.reviewed', targetStatus: 'reviewed',
    statuses: ['reviewed'],
    headerBg: 'bg-teal-50', headerText: 'text-teal-700',
    dotColor: 'bg-teal-500', dropBorder: 'border-teal-300',
  },
  {
    id: 'done', labelKey: 'taskBoard.columns.done', targetStatus: 'done',
    statuses: ['done'],
    headerBg: 'bg-green-50', headerText: 'text-green-700',
    dotColor: 'bg-green-500', dropBorder: 'border-green-300',
  },
];

// ─── Small reusable components ───────────────────────────────────────────────
function StatusBadge({ status }) {
  const { t } = useI18n();
  const s = STATUS_CONFIG[status] || { bg: 'bg-gray-100', text: 'text-gray-500', icon: AlertCircle };
  const Icon = s.icon;
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium ${s.bg} ${s.text}`}>
      <Icon className={`w-3 h-3 ${status === 'in_progress' ? 'animate-spin' : ''}`} />
      {statusLabel(status, t)}
    </span>
  );
}

// Badge linking a task back to its source GitHub/GitLab issue
function IssueSourceBadge({ source }) {
  if (!source?.number) return null;
  const Icon = source.provider === 'gitlab' ? Gitlab : Github;
  const label = `#${source.number}`;
  const cls = "inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-xs bg-gray-50 text-gray-600 border border-gray-200";
  if (!source.url) return <span className={cls}><Icon className="w-3 h-3" /> {label}</span>;
  return (
    <a
      href={source.url}
      target="_blank"
      rel="noreferrer"
      onClick={e => e.stopPropagation()}
      className={`${cls} hover:text-indigo-600 hover:border-indigo-200`}
      title={`Open ${source.provider} issue ${label}`}
    >
      <Icon className="w-3 h-3" /> {label}
    </a>
  );
}

// Badge showing the project a task belongs to
function ProjectBadge({ name }) {
  if (!name) return null;
  return (
    <span
      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-xs bg-indigo-50 text-indigo-700 border border-indigo-100 max-w-[160px]"
      title={`Project: ${name}`}
    >
      <Folder className="w-3 h-3 flex-shrink-0" />
      <span className="truncate">{name}</span>
    </span>
  );
}

function ProgressBar({ total, done }) {
  const { t } = useI18n();
  if (total === 0) return null;
  const pct = Math.round((done / total) * 100);
  return (
    <div className="mt-2">
      <div className="w-full bg-gray-200 rounded-full h-1.5">
        <div className="bg-indigo-500 h-1.5 rounded-full transition-all" style={{ width: `${pct}%` }} />
      </div>
      <span className="text-xs text-gray-400 mt-0.5 block">{pct}% ({t('taskBoard.subtaskCount', { done, total })})</span>
    </div>
  );
}

// The board's tasks by id, built once per fetched list (the cards and rows
// all read the same array) for the dependency chips.
const byIdCache = new WeakMap();
function tasksByIdOf(allTasks) {
  let byId = byIdCache.get(allTasks);
  if (!byId) {
    byId = new Map(allTasks.map((x) => [x.id, x]));
    byIdCache.set(allTasks, byId);
  }
  return byId;
}

// ─── Kanban card ─────────────────────────────────────────────────────────────
function KanbanCard({ task, allTasks, onDelete, onAssign, deletingById, projectName, showWorkspace }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const backState = useContext(BackStateContext);
  const parentTask = task.parent_id ? allTasks.find(t => t.id === task.parent_id) : null;
  const subtasks = allTasks.filter(t => t.parent_id === task.id);
  const doneSubtasks = subtasks.filter(t => t.status === 'done').length;

  const handleDragStart = (e) => {
    e.dataTransfer.setData('taskId', task.id);
    e.dataTransfer.effectAllowed = 'move';
  };

  return (
    <div
      draggable
      onDragStart={handleDragStart}
      className="bg-white rounded-lg border border-gray-200 p-3 shadow-sm hover:shadow-md transition-shadow cursor-grab active:cursor-grabbing group"
    >
      {/* Header: breadcrumb + title on the left, actions on the right */}
      <div className="flex items-start gap-2 mb-1">
        <div className="flex-1 min-w-0">
          {/* Parent task breadcrumb */}
          {parentTask && (
            <div className="flex items-center gap-1 text-xs text-gray-400 mb-1.5">
              <GitBranch className="w-3 h-3 flex-shrink-0" />
              <Link
                to={`/tasks/${parentTask.id}`}
                state={backState}
                className="truncate hover:text-indigo-500 max-w-[180px]"
                onClick={e => e.stopPropagation()}
                title={parentTask.title}
              >
                {parentTask.title}
              </Link>
              <ChevronRight className="w-3 h-3 flex-shrink-0" />
            </div>
          )}

          {/* Title */}
          <div
            className="text-sm font-medium text-gray-800 leading-snug cursor-pointer hover:text-indigo-600"
            onClick={() => navigate(`/tasks/${task.id}`, { state: backState })}
            title={task.title}
          >
            {task.key && <span className="text-xs font-semibold text-gray-400 mr-1.5">{task.key}</span>}
            {task.title}
            {/* A space, not a left margin: when the badge wraps to its own
                line the space goes with the line break, a margin would stay
                as a gap in front of it. */}
            {projectName && <>{' '}<span className="align-middle"><ProjectBadge name={projectName} /></span></>}
          </div>
        </div>

        {/* Actions */}
        <div className="flex items-center gap-0.5 flex-shrink-0 opacity-0 group-hover:opacity-100 transition-opacity">
          <button
            onClick={() => onAssign(task)}
            className="p-1 text-indigo-500 hover:text-indigo-700 hover:bg-indigo-50 rounded"
            title={t('taskBoard.assignAgent')}
          >
            <UserPlus className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => onDelete(task.id, task.title)}
            disabled={!!deletingById[task.id]}
            className="p-1 text-red-400 hover:text-red-600 hover:bg-red-50 rounded disabled:opacity-40"
            title={t('taskBoard.deleteTask')}
          >
            {deletingById[task.id] ? <Loader className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {/* Blocked reason */}
      {task.blocked_reason && (
        <div className="flex items-start gap-1 bg-red-50 border border-red-100 rounded px-2 py-1 mb-2">
          <AlertCircle className="w-3 h-3 text-red-500 mt-0.5 flex-shrink-0" />
          <span className="text-xs text-red-600 line-clamp-2">{task.blocked_reason}</span>
        </div>
      )}

      {/* What it waits for */}
      {task.depends?.length > 0 && (
        <DependencyChips ids={task.depends} byId={tasksByIdOf(allTasks)} linkState={backState} className="mb-2" />
      )}

      {/* Meta row */}
      <div className="flex flex-wrap gap-1.5 mb-2 empty:hidden">
        {task.overdue && (
          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-xs bg-red-50 text-red-600 border border-red-200">
            <AlertCircle className="w-3 h-3" />
            {t('taskBoard.overdue')}
          </span>
        )}
        {showWorkspace && task.workspace && (
          <span className="inline-flex items-center px-1.5 py-0.5 rounded text-xs bg-gray-50 text-gray-500 border border-gray-200">
            {task.workspace}
          </span>
        )}
        {task.external_source ? (
          <IssueSourceBadge source={task.external_source} />
        ) : task.created_by === 'external' && (
          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-xs bg-violet-50 text-violet-600 border border-violet-200">
            {t('taskBoard.external')}
          </span>
        )}
      </div>

      {/* Executor info: agent / flow / team / loop */}
      {task.assigned_agent_type && (
        <div className="flex items-center gap-1 text-xs text-gray-500 mb-1">
          {(() => { const { Icon } = executorLabel(task); return <Icon className="w-3 h-3 text-purple-500" />; })()}
          <span className="truncate">{executorLabel(task).id}</span>
          {executorLabel(task).badge && (
            <span className={`px-1 py-0.5 rounded text-[10px] font-medium border ${executorLabel(task).badge.cls}`}>
              {executorLabel(task).badge.label}
            </span>
          )}
          {/* The state of the agent's run; not while the task waits for a
              person: the run that stopped to ask closed as a completed one,
              and the note under this line says what it waits for. */}
          {task.agent_state && task.agent_state !== 'none' && !taskWait(task) && (
            <span className={`ml-auto px-1.5 py-0.5 rounded text-xs font-medium ${
              task.agent_state === 'running' ? 'bg-green-100 text-green-700' :
              task.agent_state === 'completed' ? 'bg-blue-100 text-blue-700' :
              task.agent_state === 'failed' ? 'bg-red-100 text-red-700' :
              'bg-gray-100 text-gray-600'
            }`}>
              {task.agent_state}
            </span>
          )}
        </div>
      )}

      {/* Subtask progress */}
      <ProgressBar total={subtasks.length} done={doneSubtasks} />

      {/* What it waits for from a person, with the yes and the no: the last
          thing on the card, out to its sides and its bottom edge. */}
      <WaitNote task={task} footer className="mt-2" />
    </div>
  );
}

// ─── Kanban column ────────────────────────────────────────────────────────────
function KanbanColumn({ column, tasks, allTasks, onDrop, onDelete, onAssign, deletingById, onAddTask, isFirst, projectNameForTask, showWorkspace }) {
  const { t } = useI18n();
  const [isDragOver, setIsDragOver] = useState(false);

  const handleDragOver = (e) => {
    if (column.droppable === false) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setIsDragOver(true);
  };

  const handleDragLeave = () => setIsDragOver(false);

  const handleDrop = (e) => {
    if (column.droppable === false) return;
    e.preventDefault();
    setIsDragOver(false);
    const taskId = e.dataTransfer.getData('taskId');
    if (taskId) onDrop(taskId, column.targetStatus);
  };

  return (
    // The outline is what shows the column: in the light theme its fill is
    // all but the page's own grey.
    <div className="w-[280px] shrink-0 flex flex-col rounded-lg border border-gray-200 bg-gray-50">
      {/* Column header */}
      <div className={`flex items-center justify-between px-3 py-2 rounded-t-lg ${column.headerBg}`}>
        <div className="flex items-center gap-2">
          <span className={`w-2 h-2 rounded-full ${column.dotColor}`} />
          <span className={`text-sm font-semibold ${column.headerText}`}>{t(column.labelKey)}</span>
        </div>
        <div className="flex items-center gap-1">
          <span className={`text-xs px-1.5 py-0.5 rounded-full bg-white bg-opacity-70 font-medium ${column.headerText}`}>
            {tasks.length}
          </span>
          {isFirst && (
            <button
              onClick={() => onAddTask(column.targetStatus)}
              className={`p-0.5 rounded hover:bg-white hover:bg-opacity-50 ${column.headerText} opacity-60 hover:opacity-100`}
              title={t('taskBoard.addNewTask')}
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Drop zone */}
      <div
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`flex-1 p-2 pb-4 rounded-b-lg border-2 transition-colors flex flex-col gap-2 ${
          isDragOver && column.droppable !== false
            ? `border-dashed ${column.dropBorder} bg-opacity-20`
            : 'border-transparent'
        }`}
      >
        {tasks.length === 0 && !isDragOver && (
          <div className="text-center text-xs text-gray-400 py-6 select-none">{t('taskBoard.noTasks')}</div>
        )}
        {tasks.map(task => (
          <KanbanCard
            key={task.id}
            task={task}
            allTasks={allTasks}
            onDelete={onDelete}
            onAssign={onAssign}
            deletingById={deletingById}
            projectName={projectNameForTask(task)}
            showWorkspace={showWorkspace}
          />
        ))}
      </div>
    </div>
  );
}

// ─── Reusable Task board (list + kanban) ──────────────────────────────────────
// Renders the full task management UI (drag-and-drop kanban, list view, assign,
// create, approve/reject, delete). Scope it with `workspace` and/or `projectId`.
//
// Props:
//   workspace          – workspace name to fetch tasks for (or undefined for all)
//   projectId          – when set, only tasks of this project are shown / created
//   showWorkspaceColumn – show the workspace column (list) and badge (kanban)
//   selectedWorkspace  – workspace stored on newly created tasks + localStorage key
//   liveUpdates        – subscribe to live "tasks.changed" refetch events
//   title              – optional heading shown on the left of the toolbar
//   toolbarTarget      – DOM node to portal the toolbar into (e.g. a tab row).
//   searchInWindow     – on a phone, the search as a button that opens a small
//                        window with the field, the project select taking the
//                        room that frees, and the whole toolbar on one line
//                        (a workspace's Tasks tab, under its tabs).
//   inPhoneBar         – on a phone the toolbar stands in the app's top bar,
//                        beside the page's title (the Tasks page): every
//                        control is a button with an icon. The search opens
//                        its window, one button switches between the list and
//                        the board, and the project filter is a block as wide
//                        as the board over the tasks, which opens its sheet.
//   phoneEdge          – on a phone the board's box runs from one edge of the
//                        screen to the other (the page undid its side gutter
//                        for it): the list's rows fill it, and the board's
//                        columns keep the gutter.
//   dense              – the toolbar where room is short (beside a page's title,
//                        in a pane with a list next to it): its buttons keep
//                        their icons alone and the search is narrower, until
//                        the screen is 1800 CSS px wide.
//                        When provided, the inline header is not rendered.
//   extraControls      – the page's own buttons, right after the search box
export default function TaskBoard({
  workspace,
  projectId = null,
  showWorkspaceColumn = false,
  selectedWorkspace,
  liveUpdates = false,
  title = null,
  toolbarTarget = undefined,
  dense = false,
  searchInWindow = false,
  inPhoneBar = false,
  phoneEdge = false,
  extraControls = null,
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const backState = projectTasksBack(projectId);

  const [allTasks, setAllTasks] = useState([]);
  const [tasks, setTasks] = useState([]);
  const [projects, setProjects] = useState([]);
  // Loading is derived from which scope the data was fetched for, so a scope
  // change shows the spinner without a synchronous setState in the effect.
  const [loadedKey, setLoadedKey] = useState(null);
  const loadKey = `${workspace}|${projectId}|${liveUpdates}`;
  const loading = loadedKey !== loadKey;

  const [viewMode, setViewMode] = useState('kanban'); // 'list' | 'kanban'
  // Search over key, title and description; the project filter ('' all,
  // NO_PROJECT tasks without one, else a project id) only on a board that is
  // not already one project's. Both are kept for the browser tab's session,
  // per workspace and project, so the board is as it was left when the
  // person comes back from a task or another page.
  const filterKey = `task_board_filter_${selectedWorkspace || 'default'}_${projectId || ''}`;
  const readFilter = () => {
    try { return JSON.parse(sessionStorage.getItem(filterKey)) || {}; } catch { return {}; }
  };
  const [query, setQuery] = useState(() => String(readFilter().query || ''));
  // The search's focus: on a phone it widens to the whole toolbar line.
  const [searchFocused, setSearchFocused] = useState(false);
  const phone = usePhone();
  const [pickedFilter, setProjectFilter] = useState(() => String(readFilter().project || ''));
  // Another workspace or project has a filter of its own (adjusted during
  // render, so the old one never paints).
  const [filterFor, setFilterFor] = useState(filterKey);
  if (filterFor !== filterKey) {
    setFilterFor(filterKey);
    setQuery(String(readFilter().query || ''));
    setProjectFilter(String(readFilter().project || ''));
  }
  useEffect(() => {
    try {
      if (query || pickedFilter) sessionStorage.setItem(filterKey, JSON.stringify({ query, project: pickedFilter }));
      else sessionStorage.removeItem(filterKey);
    } catch { /* storage unavailable */ }
  }, [filterKey, query, pickedFilter]);
  // A kept filter that names a project the workspace no longer has filters
  // nothing.
  const projectFilter = pickedFilter && pickedFilter !== NO_PROJECT && !loading
    && !projects.some((p) => p.id === pickedFilter) ? '' : pickedFilter;

  // Persist showSubtasks per workspace in localStorage
  const _subtasksKey = `task_manager_show_subtasks_${selectedWorkspace || 'default'}`;
  const readShowSubtasks = () => {
    try { return localStorage.getItem(_subtasksKey) === 'true'; } catch { return false; }
  };
  const [showSubtasks, setShowSubtasks] = useState(readShowSubtasks);
  // Reload the preference when the workspace changes (adjusted during render,
  // not in an effect, so the old value never paints).
  const [subtasksFor, setSubtasksFor] = useState(_subtasksKey);
  if (subtasksFor !== _subtasksKey) {
    setSubtasksFor(_subtasksKey);
    setShowSubtasks(readShowSubtasks());
  }

  const [showCreateModal, setShowCreateModal] = useState(false);
  const [createDefaultStatus, setCreateDefaultStatus] = useState('todo');
  const [assignModal, setAssignModal] = useState(null); // task object or null

  const [deletingById, setDeletingById] = useState({});

  // Fetch everything
  const fetchData = async () => {
    try {
      const [tasksResp, projectsResp] = await Promise.all([
        getTasks(workspace),
        getProjects(workspace).catch(() => ({ data: [] })),
      ]);

      let raw = tasksResp.data;
      // Scope to a single project (keep subtasks of matched tasks too)
      if (projectId) {
        const directIds = new Set(raw.filter(t => t.project_id === projectId).map(t => t.id));
        raw = raw.filter(t => t.project_id === projectId || (t.parent_id && directIds.has(t.parent_id)));
      }
      setAllTasks(raw);
      setProjects(projectsResp.data || []);

      // Enhanced top-level tasks with subtask counts
      const topLevel = raw.filter(t => !t.parent_id).map(task => {
        const subs = raw.filter(s => s.parent_id === task.id);
        return { ...task, _subtasks: subs };
      });
      setTasks(topLevel);
    } catch (err) {
      console.error('Error fetching tasks:', err);
    } finally {
      setLoadedKey(loadKey);
    }
  };

  useEffect(() => {
    // fetchData is shared with live refetch and the mutation handlers; it sets
    // state only after its awaits, which the rule cannot see through a call.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- shared loader, state is set after the await
    fetchData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace, projectId, liveUpdates]);
  useLiveRefetch(fetchData, { type: 'tasks.changed', enabled: liveUpdates });

  // Delete
  const handleDelete = async (taskId, taskTitle) => {
    if (!window.confirm(`Delete task "${taskTitle}"? This cannot be undone.`)) return;
    setDeletingById(prev => ({ ...prev, [taskId]: true }));
    try {
      await deleteTask(taskId, { cascade: true });
      fetchData();
    } catch (err) {
      alert(`${t('taskBoard.errors.delete')}: ` + (err.response?.data?.detail || err.message));
    } finally {
      setDeletingById(prev => ({ ...prev, [taskId]: false }));
    }
  };

  // Status change (drag-and-drop or direct)
  const handleStatusChange = async (taskId, newStatus) => {
    if (newStatus === 'pending') return;
    const task = allTasks.find(t => t.id === taskId);
    if (!task || task.status === newStatus) return;
    if (!confirmStatusChange(t, task, newStatus)) return;
    // Optimistic update
    setAllTasks(prev => prev.map(t => t.id === taskId ? { ...t, status: newStatus } : t));
    try {
      await updateTask(taskId, { status: newStatus });
      fetchData();
    } catch (err) {
      console.error('Failed to update status:', err);
      fetchData(); // revert
    }
  };

  // Assign agent modal
  const handleAssign = (task) => setAssignModal(task);
  const handleAssigned = () => { setAssignModal(null); fetchData(); };

  // Approve / reject pending assignments
  const handleApprove = async (taskId) => {
    try { await approveAssignment(taskId); fetchData(); }
    catch (err) { alert(`${t('taskBoard.errors.approve')}: ` + (err.response?.data?.detail || err.message)); }
  };
  const handleReject = async (taskId) => {
    try { await rejectAssignment(taskId); fetchData(); }
    catch (err) { alert(`${t('taskBoard.errors.reject')}: ` + (err.response?.data?.detail || err.message)); }
  };

  // The answer to the tool call a task's agent stopped on: a yes lets that
  // call run once and resumes the agent, a no resumes it with the refusal
  // (the same request the task's page sends, without a note).
  const [answeringById, setAnsweringById] = useState({});
  const handleCallDecision = async (taskId, approved) => {
    setAnsweringById(prev => ({ ...prev, [taskId]: true }));
    try {
      await approveTaskCall(taskId, approved);
    } catch (err) {
      alert(`${t('taskDetails.errors.submitApproval')}: ` + (err.response?.data?.detail || err.message));
    } finally {
      // Read again either way: a call somebody else already answered is no
      // longer waiting, and the board should say so.
      await fetchData();
      setAnsweringById(prev => ({ ...prev, [taskId]: false }));
    }
  };
  const waitAnswers = {
    busyById: answeringById,
    onCall: handleCallDecision,
    onAssignment: (taskId, approved) => (approved ? handleApprove(taskId) : handleReject(taskId)),
  };

  // Add task from column header
  const handleAddTask = (status) => {
    setCreateDefaultStatus(status);
    setShowCreateModal(true);
  };

  // Resolve a human-readable project name for a task (linked Project record by
  // id, falling back to the task's stored project folder name). When the board
  // is already scoped to a single project (project page Tasks tab), the project
  // badge is redundant, so suppress it — it stays on the main/workspace boards.
  const projectsById = React.useMemo(
    () => Object.fromEntries(projects.map(p => [p.id, p.name])),
    [projects]
  );
  const projectNameForTask = (task) =>
    projectId ? null : ((task.project_id && projectsById[task.project_id]) || task.project || null);

  // ── Search and project filter ─────────────────────────────────────────────
  const needle = query.trim().toLowerCase();
  const inProject = (task) => {
    if (projectId || !projectFilter) return true;
    if (projectFilter === NO_PROJECT) return !task.project_id && !task.project;
    return task.project_id === projectFilter;
  };
  const matchesQuery = (task) => !needle || [task.key, task.title, task.description]
    .some((v) => v && String(v).toLowerCase().includes(needle));
  const visibleTasks = allTasks.filter((task) => inProject(task) && matchesQuery(task));
  const filtering = !!needle || (!projectId && !!projectFilter);

  // ── Kanban: which tasks appear in each column ─────────────────────────────
  // A search shows the subtasks it finds even with subtasks hidden.
  const tasksForKanban = showSubtasks || needle ? visibleTasks : visibleTasks.filter(t => !t.parent_id);

  const getColumnTasks = (column) => tasksForKanban.filter((t) => {
    // Human-interaction statuses live only in the Waiting column.
    if (t.status === 'pending' || t.status === 'awaiting_input' || t.status === 'awaiting_approval') return column.id === 'waiting_approval';
    return column.statuses.includes(t.status);
  });

  // ── List view helpers ─────────────────────────────────────────────────────
  // A top-level task stays in the list when it or one of its subtasks matches.
  const visibleIds = new Set(visibleTasks.map((task) => task.id));
  const listedTasks = filtering
    ? tasks.filter((task) => visibleIds.has(task.id)
      || (inProject(task) && allTasks.some((s) => s.parent_id === task.id && visibleIds.has(s.id))))
    : tasks;
  const withProgress = (task) => {
    const subs = allTasks.filter(s => s.parent_id === task.id);
    const done = subs.filter(s => s.status === 'done').length;
    return { ...task, subtasks: subs, doneSubtasks: done, progress: subs.length > 0 ? (done / subs.length) * 100 : (task.status === 'done' ? 100 : 0) };
  };
  // The list's rows: the top-level tasks, and under each its subtasks, a step
  // in for every level, while subtasks show. As on the board, a search shows
  // the subtasks it finds even with subtasks hidden.
  // The list is divided as the board is: a group of rows per column, in the
  // columns' order, under a band with the column's name; a group with no
  // task is left out. A subtask stays under its task, in its task's group,
  // whatever its own status (its row has its own badge).
  const listGroups = [];
  const listed = new Set();
  const addListRow = (rows, task, depth) => {
    if (listed.has(task.id)) return;
    listed.add(task.id);
    const row = withProgress(task);
    rows.push({ ...row, depth });
    if (showSubtasks || needle) row.subtasks.filter(matchesQuery).forEach((sub) => addListRow(rows, sub, depth + 1));
  };
  KANBAN_COLUMNS.forEach((column) => {
    const own = listedTasks.filter((task) => column.statuses.includes(task.status));
    if (own.length === 0) return;
    const rows = [];
    own.forEach((task) => addListRow(rows, task, 0));
    listGroups.push({ id: column.id, column, label: t(column.labelKey), count: own.length, rows });
  });
  // A status no column has: a group of its own at the end, so no task is lost.
  listedTasks.filter((task) => !listed.has(task.id)).forEach((task) => {
    const id = `status:${task.status}`;
    let group = listGroups.find((g) => g.id === id);
    if (!group) {
      group = { id, column: null, label: statusLabel(task.status, t), count: 0, rows: [] };
      listGroups.push(group);
    }
    group.count += 1;
    addListRow(group.rows, task, 0);
  });
  // The band over a group's rows: the column's dot, name and colours, and how
  // many tasks the group has.
  const groupBand = (group) => (
    <span className={`inline-flex items-center gap-2 text-sm font-semibold ${group.column?.headerText || 'text-gray-700'}`}>
      <span className={`w-2 h-2 rounded-full ${group.column?.dotColor || 'bg-gray-400'}`} />
      {group.label}
      <span className="text-xs px-1.5 py-0.5 rounded-full bg-white bg-opacity-70 font-medium">{group.count}</span>
    </span>
  );
  const listColumns = showWorkspaceColumn ? 9 : 8;

  // Toolbar: subtasks toggle + view switch + New Task button.
  // It wraps when a tab row has put it on a line of its own that is still
  // too narrow for it. On a phone it is one line: the buttons keep their icons
  // alone (the name is their tooltip) and the search takes the room left;
  // while it has the focus it takes the whole line and the buttons step
  // aside until it lets go.
  // On a phone, under a workspace's tabs: the search is a button and its
  // field a window over the page.
  // In the top bar there is room for buttons alone.
  const inBar = phone && inPhoneBar;
  const searchAsButton = phone && (searchInWindow || inPhoneBar);
  const [searchOpen, setSearchOpen] = useState(false);
  // And the choice of project a sheet across the screen, in place of the
  // system's own little list.
  const [projectsOpen, setProjectsOpen] = useState(false);
  const searchExpanded = phone && searchFocused && !searchAsButton;
  const projectOptions = [
    { value: '', label: t('taskBoard.allProjects') },
    { value: NO_PROJECT, label: t('taskBoard.withoutProject') },
    ...projects.map((p) => ({ value: p.id, label: p.name })),
  ];
  // A button's name beside its icon: not on a phone; in a dense toolbar from
  // 1800 CSS px up.
  const nameOnPhoneHidden = dense ? 'hidden min-[1800px]:inline' : 'phone:hidden';
  const nameFromSm = dense ? 'hidden min-[1800px]:inline' : 'hidden sm:inline';
  const pickedProject = projectFilter ? projectOptions.find((o) => o.value === projectFilter) : null;
  // A button of the top bar: a square with an icon, tinted while it is on.
  const BAR_SQUARE = 'shrink-0 p-2 rounded-md border transition-colors';
  const barButton = (on) => `${BAR_SQUARE} ${
    on ? 'text-indigo-700 bg-indigo-50 border-indigo-200' : 'text-gray-600 bg-white border-gray-300 hover:bg-gray-50'}`;
  const controls = (
    <div className={`flex ${searchAsButton ? 'flex-nowrap' : 'flex-wrap'} items-center ${
      // On a line of its own under a phone's top bar the buttons start at the
      // left, where the content under them starts.
      searchAsButton && !inBar ? 'justify-start' : 'justify-end'} ${
      inBar ? 'gap-1' : `gap-2 sm:gap-3 ${phone ? 'w-full' : ''}`} ${
      searchExpanded ? '[&>*:not([data-task-search])]:hidden' : ''}`}>
      {searchAsButton && (
        <button
          type="button"
          onClick={() => setSearchOpen(true)}
          title={t('taskBoard.searchPlaceholder')}
          aria-label={t('taskBoard.searchPlaceholder')}
          aria-haspopup="dialog"
          data-testid="task-search-open"
          className={barButton(!!query)}
        >
          <Search className="w-4 h-4" />
        </button>
      )}
      {searchAsButton && searchOpen && createPortal(
        // The field over the page, at the top where the thumb's keyboard
        // leaves it in sight; the list under it filters as the person types.
        <div className="fixed inset-0 z-[70] bg-black/40 pt-safe" onClick={() => setSearchOpen(false)} data-testid="task-search-window">
          <div role="dialog" aria-label={t('taskBoard.searchPlaceholder')} onClick={(e) => e.stopPropagation()}
            className="m-3 rounded-xl bg-white shadow-xl p-3 flex items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <Search className="w-4 h-4 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === 'Escape') setSearchOpen(false); }}
                placeholder={t('taskBoard.searchPlaceholder')}
                aria-label={t('taskBoard.searchPlaceholder')}
                className="w-full border border-gray-300 rounded-md pl-8 pr-2 py-2 text-sm"
              />
            </div>
            {query && (
              <button type="button" onClick={() => setQuery('')}
                className="shrink-0 px-2 py-2 text-sm text-gray-500 hover:text-gray-800">{t('common.clear')}</button>
            )}
            <button type="button" onClick={() => setSearchOpen(false)} title={t('common.close')} aria-label={t('common.close')}
              className="shrink-0 p-2 rounded-md text-gray-500 hover:bg-gray-100">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>,
        document.body,
      )}
      <div className={`relative ${searchAsButton ? 'hidden' : phone ? 'flex-1 basis-32' : ''}`} data-task-search>
        <Search className="w-4 h-4 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onFocus={() => setSearchFocused(true)}
          onBlur={() => setSearchFocused(false)}
          onKeyDown={(e) => { if (e.key === 'Escape') e.currentTarget.blur(); }}
          placeholder={t('taskBoard.searchPlaceholder')}
          aria-label={t('taskBoard.searchPlaceholder')}
          className={`${phone ? 'w-full' : dense ? 'w-32 min-[1400px]:w-44 min-[1800px]:w-56' : 'w-56'} border border-gray-300 rounded-md pl-8 pr-2 py-1.5 text-sm`}
        />
      </div>
      {extraControls}
      {!projectId && !searchAsButton && (
        <CompactSelect
          value={projectFilter}
          onChange={setProjectFilter}
          label={t('taskBoard.projectFilter')}
          className="max-w-[12rem] phone:max-w-[8rem]"
          options={projectOptions}
        />
      )}
      {!projectId && searchAsButton && !inBar && (
        // In the one-line phone toolbar: a button as wide as the buttons
        // beside it leave, which opens the choice as a sheet.
        <button
          type="button"
          onClick={() => setProjectsOpen(true)}
          aria-haspopup="dialog"
          aria-label={t('taskBoard.projectFilter')}
          data-testid="task-project-open"
          className={`flex-1 min-w-0 inline-flex items-center justify-between gap-1.5 rounded-lg border pl-3 pr-2 py-2 text-xs transition-colors ${
            projectFilter ? 'text-indigo-700 bg-indigo-50 border-indigo-200' : 'text-gray-700 bg-white border-gray-300'}`}
        >
          <span className="truncate">{(projectOptions.find((o) => o.value === projectFilter) || projectOptions[0]).label}</span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-gray-400" aria-hidden="true" />
        </button>
      )}
      {/* The sheet with the projects; in the top bar's toolbar it is opened by
          the block over the tasks. */}
      {!projectId && searchAsButton && projectsOpen && createPortal(
        <div className="fixed inset-0 z-[70] bg-black/40 flex items-end" onClick={() => setProjectsOpen(false)} data-testid="task-project-sheet">
          <div role="dialog" aria-label={t('taskBoard.projectFilter')} onClick={(e) => e.stopPropagation()}
            className="w-full max-h-[75vh] flex flex-col rounded-t-2xl bg-white shadow-xl pb-safe">
            <div className="shrink-0 flex items-center justify-between pl-4 pr-2 pt-3 pb-2">
              <h3 className="text-base font-semibold text-gray-900">{t('taskBoard.projectFilter')}</h3>
              <button type="button" onClick={() => setProjectsOpen(false)} title={t('common.close')} aria-label={t('common.close')}
                className="p-2 rounded-md text-gray-500 hover:bg-gray-100">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto pb-2" role="listbox">
              {projectOptions.map((option) => {
                const picked = option.value === projectFilter;
                const Icon = option.value === '' ? Layers : option.value === NO_PROJECT ? CircleSlash : Folder;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="option"
                    aria-selected={picked}
                    onClick={() => { setProjectFilter(option.value); setProjectsOpen(false); }}
                    className={`w-full flex items-center gap-3 px-4 py-3 text-left text-sm ${
                      picked ? 'bg-indigo-50 text-indigo-700 font-medium' : 'text-gray-800 active:bg-gray-50'}`}
                  >
                    <span className={`inline-flex w-9 h-9 shrink-0 items-center justify-center rounded-lg ${
                      picked ? 'bg-indigo-100 text-indigo-600' : 'bg-gray-100 text-gray-500'}`}>
                      <Icon className="w-4 h-4" />
                    </span>
                    <span className="min-w-0 flex-1 truncate">{option.label}</span>
                    {picked && <Check className="w-4 h-4 shrink-0 text-indigo-600" />}
                  </button>
                );
              })}
            </div>
          </div>
        </div>,
        document.body,
      )}
      {/* Subtasks, on the board as cards of their own and in the list as rows
          under their task: a toggle button, pressed while they show; on a
          phone its icon alone. */}
      <button
        type="button"
        aria-pressed={showSubtasks}
        title={t('taskBoard.showSubtasks')}
        onClick={() => {
          const val = !showSubtasks;
          setShowSubtasks(val);
          try { localStorage.setItem(_subtasksKey, String(val)); } catch { /* storage unavailable */ }
        }}
        className={inBar ? barButton(showSubtasks) : `flex items-center gap-1.5 px-3 phone:px-2 py-1.5 rounded-md text-sm font-medium whitespace-nowrap border transition-colors ${
          showSubtasks
            ? 'text-indigo-700 bg-indigo-50 border-indigo-200'
            : 'text-gray-600 bg-white border-gray-300 hover:bg-gray-50'
        }`}
      >
        <ListTree className="w-4 h-4" />
        <span className={nameOnPhoneHidden}>{t('taskBoard.showSubtasks')}</span>
      </button>
      {/* View toggle; in the top bar one button, which shows the view a tap
          switches to. */}
      {inBar ? (
        <button
          type="button"
          onClick={() => setViewMode(viewMode === 'list' ? 'kanban' : 'list')}
          title={viewMode === 'list' ? t('taskBoard.kanban') : t('taskBoard.list')}
          aria-label={viewMode === 'list' ? t('taskBoard.kanban') : t('taskBoard.list')}
          data-testid="task-view-switch"
          className={barButton(false)}
        >
          {viewMode === 'list' ? <Columns className="w-4 h-4" /> : <List className="w-4 h-4" />}
        </button>
      ) : (
      <div className="flex items-center bg-gray-100 rounded-lg p-1">
        <button
          onClick={() => setViewMode('list')}
          title={t('taskBoard.list')}
          className={`flex items-center gap-1.5 px-3 py-1 rounded-md text-sm font-medium transition-colors ${
            viewMode === 'list' ? 'bg-white text-gray-800 shadow-sm' : 'text-gray-500 hover:text-gray-700'
          }`}
        >
          <List className="w-4 h-4" />
          <span className={nameFromSm}>{t('taskBoard.list')}</span>
        </button>
        <button
          onClick={() => setViewMode('kanban')}
          title={t('taskBoard.kanban')}
          className={`flex items-center gap-1.5 px-3 py-1 rounded-md text-sm font-medium transition-colors ${
            viewMode === 'kanban' ? 'bg-white text-gray-800 shadow-sm' : 'text-gray-500 hover:text-gray-700'
          }`}
        >
          <Columns className="w-4 h-4" />
          <span className={nameFromSm}>{t('taskBoard.kanban')}</span>
        </button>
      </div>
      )}

      <button
        onClick={() => { setCreateDefaultStatus('todo'); setShowCreateModal(true); }}
        title={t('taskBoard.newTask')}
        aria-label={t('taskBoard.newTask')}
        className={inBar
          ? `${BAR_SQUARE} border-indigo-600 bg-indigo-600 text-white hover:bg-indigo-700`
          : `bg-indigo-600 text-white px-2.5 ${dense ? 'min-[1800px]:px-4' : 'sm:px-4'} py-2 rounded-md flex items-center gap-2 text-sm hover:bg-indigo-700 transition-colors`}
      >
        <Plus className="w-4 h-4" />
        <span className={nameFromSm}>{t('taskBoard.newTask')}</span>
      </button>
    </div>
  );

  return (
    <BackStateContext.Provider value={backState}>
    <WaitAnswersContext.Provider value={waitAnswers}>
    <div className="flex flex-col min-h-full">
      {/* Header — rendered inline, or portaled into the parent tab row when a
          `toolbarTarget` is provided (embedded in a detail page). */}
      {toolbarTarget === undefined ? (
        <div className="flex items-center justify-between mb-5">
          <div className="flex items-center gap-4">
            {title && <h2 className="text-2xl font-semibold text-gray-800">{title}</h2>}
          </div>
          {controls}
        </div>
      ) : (
        toolbarTarget && createPortal(controls, toolbarTarget)
      )}

      {/* The project filter where the toolbar is in a phone's top bar: a
          block as wide as the board, which names the choice and opens the
          sheet; with a project picked, the way to drop it. Over the list it
          has no line or gap of its own: the list's first line is under it. */}
      {inBar && !projectId && (
        <div
          data-testid="task-project-block"
          className={`flex shrink-0 items-stretch text-sm ${viewMode === 'kanban' ? 'mb-3 border-b' : ''} ${
            pickedProject ? 'bg-indigo-50 text-indigo-700 border-indigo-100' : 'bg-white text-gray-700 border-gray-200'}`}
        >
          <button type="button" onClick={() => setProjectsOpen(true)} aria-haspopup="dialog"
            aria-label={`${t('taskBoard.projectFilter')}: ${(pickedProject || projectOptions[0]).label}`}
            data-testid="task-project-open"
            className={`flex min-w-0 flex-1 items-center gap-2 py-2.5 text-left ${phoneEdge ? PHONE_ROW_PAD : 'px-3'}`}>
            <Folder className={`w-4 h-4 shrink-0 ${pickedProject ? 'text-indigo-500' : 'text-gray-400'}`} />
            <span className="min-w-0 flex-1 truncate">{(pickedProject || projectOptions[0]).label}</span>
            {!pickedProject && <ChevronDown className="w-4 h-4 shrink-0 text-gray-400" aria-hidden="true" />}
          </button>
          {pickedProject && (
            <button type="button" onClick={() => setProjectFilter('')}
              title={t('common.clear')} aria-label={t('common.clear')}
              className="shrink-0 px-4 text-indigo-500 active:bg-indigo-100">
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      )}

      {loading ? (
        <div className="ah-wait flex items-center justify-center py-16 text-gray-400">
          <Loader className="w-6 h-6 animate-spin mr-2" />
          {t('taskBoard.loadingTasks')}
        </div>
      ) : viewMode === 'kanban' ? (
        /* ── KANBAN VIEW ── */
        <div className={`flex gap-3 overflow-x-auto items-stretch flex-1 min-h-0 ${phoneEdge ? PHONE_ROW_PAD : ''}`}>
          {KANBAN_COLUMNS.filter((col) => !col.hideEmpty || getColumnTasks(col).length > 0).map((col, idx) => (
            <KanbanColumn
              key={col.id}
              column={col}
              tasks={getColumnTasks(col)}
              allTasks={allTasks}
              onDrop={handleStatusChange}
              onDelete={handleDelete}
              onAssign={handleAssign}
              deletingById={deletingById}
              onAddTask={handleAddTask}
              isFirst={idx === 0}
              projectNameForTask={projectNameForTask}
              showWorkspace={showWorkspaceColumn}
            />
          ))}
        </div>
      ) : phone ? (
        /* ── LIST VIEW on a phone: a row per task, with what the table has in
           columns folded under the title, so nothing runs past the screen. ── */
        listGroups.length === 0 ? (
          <div className="ah-empty text-sm text-gray-400">{t('taskBoard.noTasksFound')}</div>
        ) : (
          <div className="bg-white border-y border-gray-200" data-testid="task-list-phone">
            {listGroups.map((group) => (
            <section key={group.id} data-testid="task-list-group" data-group={group.id} className="divide-y divide-gray-100 border-t border-gray-200 first:border-t-0">
            <div className={`py-2 ${phoneEdge ? PHONE_ROW_PAD : 'px-4'} ${group.column?.headerBg || 'bg-gray-100'}`} data-testid="task-list-band">
              {groupBand(group)}
            </div>
            {group.rows.map((task) => {
              const executor = task.assigned_agent_type ? executorLabel(task) : null;
              const open = () => navigate(`/tasks/${task.id}`, { state: backState });
              return (
                <div
                  key={task.id}
                  role="button"
                  tabIndex={0}
                  onClick={open}
                  onKeyDown={(e) => { if (e.key === 'Enter' && e.target === e.currentTarget) open(); }}
                  data-subtask={task.depth > 0 || undefined}
                  style={task.depth > 0 ? { paddingLeft: 16 + Math.min(task.depth, 4) * 16 } : undefined}
                  className={`flex items-start gap-2 px-4 py-3 cursor-pointer active:bg-gray-50 ${task.depth > 0 ? 'bg-gray-50/60' : ''}`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 min-w-0">
                      {task.depth > 0 && <CornerDownRight className="w-3.5 h-3.5 shrink-0 text-gray-400" aria-hidden="true" />}
                      <StatusBadge status={task.status} />
                      {task.key && <span className="text-xs font-semibold text-gray-400 shrink-0">{task.key}</span>}
                      {task.status === 'blocked' && (
                        <span className="text-[11px] px-1.5 py-0.5 rounded bg-red-100 text-red-700 shrink-0">{t('taskBoard.blocked')}</span>
                      )}
                    </div>
                    <div className="mt-1 text-sm font-medium text-gray-900 break-words">{task.title}</div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500">
                      <ProjectBadge name={projectNameForTask(task)} />
                      {showWorkspaceColumn && task.workspace && (
                        <span className="bg-gray-100 px-1.5 py-0.5 rounded">{task.workspace}</span>
                      )}
                      {executor && (
                        <span className="inline-flex items-center gap-1 min-w-0">
                          <executor.Icon className="w-3 h-3 shrink-0 text-purple-500" />
                          <span className="truncate">{executor.id}</span>
                        </span>
                      )}
                      {task.subtasks.length > 0 && (
                        <span>{Math.round(task.progress)}% ({task.doneSubtasks}/{task.subtasks.length})</span>
                      )}
                    </div>
                    <WaitNote task={task} className="mt-2" />
                  </div>
                  <div className="flex items-center shrink-0 -mr-1.5">
                    <button
                      onClick={(e) => { e.stopPropagation(); handleAssign(task); }}
                      className="p-2 text-indigo-500 rounded active:bg-indigo-50"
                      title={t('taskBoard.assignAgent')}
                      aria-label={t('taskBoard.assignAgent')}
                    >
                      <UserPlus className="w-4 h-4" />
                    </button>
                    <button
                      onClick={(e) => { e.stopPropagation(); handleDelete(task.id, task.title); }}
                      disabled={!!deletingById[task.id]}
                      className="p-2 text-red-400 rounded active:bg-red-50 disabled:opacity-40"
                      title={t('taskBoard.deleteTask')}
                      aria-label={t('taskBoard.deleteTask')}
                    >
                      {deletingById[task.id] ? <Loader className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
              );
            })}
            </section>
            ))}
          </div>
        )
      ) : (
        /* ── LIST VIEW ── */
        // A table wider than its box scrolls sideways in it: its last
        // columns, the actions among them, were cut off.
        <div className="bg-white shadow-md rounded-lg overflow-x-auto">
          <table className="min-w-full divide-y divide-gray-200">
            <thead className="bg-gray-50">
              <tr>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">{t('taskBoard.status')}</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">{t('taskBoard.title')}</th>
                {showWorkspaceColumn && (
                  <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">{t('taskBoard.workspace')}</th>
                )}
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">{t('taskBoard.agent')}</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">{t('taskBoard.waitingFor')}</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">{t('taskBoard.blocked')}</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">{t('taskBoard.progress')}</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">{t('taskBoard.created')}</th>
                <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider">{t('taskBoard.actions')}</th>
              </tr>
            </thead>
            {listGroups.length === 0 && (
              <tbody className="bg-white">
                <tr>
                  <td colSpan={listColumns} className="ah-empty-cell px-6 py-10 text-center text-gray-400">{t('taskBoard.noTasksFound')}</td>
                </tr>
              </tbody>
            )}
            {listGroups.map((group) => (
              <tbody key={group.id} data-testid="task-list-group" data-group={group.id} className="bg-white divide-y divide-gray-200">
                <tr data-testid="task-list-band">
                  <th scope="rowgroup" colSpan={listColumns} className={`px-6 py-2 text-left ${group.column?.headerBg || 'bg-gray-100'}`}>
                    {groupBand(group)}
                  </th>
                </tr>
                {group.rows.map(task => (
                  <tr
                    key={task.id}
                    data-subtask={task.depth > 0 || undefined}
                    className={`hover:bg-gray-50 cursor-pointer ${task.depth > 0 ? 'bg-gray-50/60' : ''}`}
                    onClick={() => navigate(`/tasks/${task.id}`, { state: backState })}
                    role="button"
                    tabIndex={0}
                    // Enter on the row itself, not on a button inside it.
                    onKeyDown={e => { if (e.key === 'Enter' && e.target === e.currentTarget) navigate(`/tasks/${task.id}`, { state: backState }); }}
                  >
                    <td className="px-6 py-4 whitespace-nowrap">
                      <StatusBadge status={task.status} />
                    </td>
                    {/* A subtask's title stands a step in from its task's. The
                        one cell whose text wraps keeps a width to wrap in. */}
                    <td className="px-6 py-4 min-w-[18rem]" style={task.depth > 0 ? { paddingLeft: 24 + Math.min(task.depth, 4) * 24 } : undefined}>
                      <div className="flex items-center gap-2">
                        {task.depth > 0 && <CornerDownRight className="w-3.5 h-3.5 flex-shrink-0 text-gray-400" aria-hidden="true" />}
                        {task.key && <span className="text-xs font-semibold text-gray-400 flex-shrink-0">{task.key}</span>}
                        <span className="text-sm font-medium text-gray-900">{task.title}</span>
                        <ProjectBadge name={projectNameForTask(task)} />
                        {task.external_source ? (
                          <IssueSourceBadge source={task.external_source} />
                        ) : task.created_by === 'external' && (
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded text-xs bg-violet-50 text-violet-600 border border-violet-200 flex-shrink-0">{t('taskBoard.external')}</span>
                        )}
                      </div>
                      {task.depends?.length > 0 && (
                        <DependencyChips ids={task.depends} byId={tasksByIdOf(allTasks)} linkState={backState} className="mt-1" />
                      )}
                    </td>
                    {showWorkspaceColumn && (
                      <td className="px-6 py-4 whitespace-nowrap text-xs text-gray-600">
                        <span className="bg-gray-100 px-2 py-1 rounded">{task.workspace || '—'}</span>
                      </td>
                    )}
                    <td className="px-6 py-4 whitespace-nowrap text-xs text-gray-600">
                      {task.assigned_agent_type ? (
                        <span className="flex items-center gap-1">
                          {(() => { const { Icon } = executorLabel(task); return <Icon className="w-3 h-3 text-purple-500" />; })()}
                          {executorLabel(task).id}
                          {executorLabel(task).badge && (
                            <span className={`px-1 py-0.5 rounded text-[10px] font-medium border ${executorLabel(task).badge.cls}`}>
                              {executorLabel(task).badge.label}
                            </span>
                          )}
                        </span>
                      ) : '—'}
                    </td>
                    {/* What the task waits for from a person, in a column of
                        its own: the note itself, with its answer. Its width
                        is set, or one long command would set the column's. */}
                    <td className="px-6 py-4 text-xs">
                      {taskWait(task) ? <WaitNote task={task} className="w-80" /> : <span className="text-gray-300">—</span>}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-xs">
                      {task.status === 'blocked' ? (
                        <span className="inline-flex items-center px-2 py-0.5 rounded bg-red-100 text-red-700">{t('taskBoard.yes')}</span>
                      ) : (
                        <span className="text-gray-400">{t('taskBoard.no')}</span>
                      )}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap">
                      {task.subtasks.length > 0 ? (
                        <>
                          <div className="w-full bg-gray-200 rounded-full h-2 max-w-[120px]">
                            <div className="bg-indigo-600 h-2 rounded-full" style={{ width: `${task.progress}%` }} />
                          </div>
                          <span className="text-xs text-gray-400 mt-0.5 block">
                            {Math.round(task.progress)}% ({task.doneSubtasks}/{task.subtasks.length})
                          </span>
                        </>
                      ) : (
                        <span className="text-gray-300">—</span>
                      )}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-xs text-gray-500">
                      {new Date(task.created_at).toLocaleString()}
                    </td>
                    <td className="px-6 py-4 whitespace-nowrap text-right">
                      <div className="flex items-center justify-end gap-1">
                        <button
                          onClick={e => { e.stopPropagation(); handleAssign(task); }}
                          className="p-1.5 text-indigo-500 hover:text-indigo-700 hover:bg-indigo-50 rounded"
                          title={t('taskBoard.assignAgent')}
                        >
                          <UserPlus className="w-4 h-4" />
                        </button>
                        <Link
                          to={`/tasks/${task.id}`}
                          state={backState}
                          className="p-1.5 text-gray-500 hover:text-gray-700 hover:bg-gray-50 rounded"
                          onClick={e => e.stopPropagation()}
                          title={t('taskBoard.openDetails')}
                        >
                          <ExternalLink className="w-4 h-4" />
                        </Link>
                        <button
                          onClick={e => { e.stopPropagation(); handleDelete(task.id, task.title); }}
                          disabled={!!deletingById[task.id]}
                          className="p-1.5 text-red-400 hover:text-red-600 hover:bg-red-50 rounded disabled:opacity-40"
                          title={t('taskBoard.deleteTask')}
                        >
                          {deletingById[task.id] ? <Loader className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </div>
      )}

      {/* Modals */}
      {showCreateModal && (
        <CreateTaskModal
          defaultStatus={createDefaultStatus}
          selectedWorkspace={selectedWorkspace}
          defaultProjectId={projectId}
          lockProject={!!projectId}
          onClose={() => setShowCreateModal(false)}
          onCreated={fetchData}
        />
      )}
      {assignModal && (
        <AssignExecutorModal
          task={assignModal}
          onClose={() => setAssignModal(null)}
          onAssigned={handleAssigned}
        />
      )}
    </div>
    </WaitAnswersContext.Provider>
    </BackStateContext.Provider>
  );
}
