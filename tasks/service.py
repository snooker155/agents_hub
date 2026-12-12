"""
Task service module built on top of the file-based TaskStore.

Provides high-level CRUD and utility operations:
- create_task
- get_task
- list_tasks
- update_task
- add_subtask (sets parent_id and created_by=orchestrator)
- stop_task (status=stopped)
- block_task (status=blocked with a reason)
- create_sequence (assign common sequence_id and incremental order for given task IDs)
- Agent management: assign_agent, clear_agent

All functions use the module-level default_store (shared tasks/storage), but accept an optional
store argument for injection/testing.
"""
from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional, Sequence
from uuid import UUID, uuid4

from tasks.models import (
    Actor,
    CreatedBy,
    Executor,
    IllegalTransition,  # noqa: F401 — re-exported for callers that catch it from here
    Task,
    TaskStatus,
    check_transition,
    coerce_priority,
    priority_sort_key,
)
from tasks.storage import (
    TaskStore,
    get_activity_log as _get_activity_log,
    append_activity_log as _append_activity_log,
    delete_activity_log as _delete_activity_log,
    delete_activity_entry as _delete_activity_entry,
    get_task_results as _get_task_results,
    get_task_result as _get_task_result,
    get_task_result_files as _get_task_result_files,
    set_task_result as _set_task_result,
    delete_task_result as _delete_task_result,
    get_routing_log as _get_routing_log,
    append_routing_log as _append_routing_log,
)
from datetime import datetime, timezone
from common.paths import TASKS_FILE as DEFAULT_TASKS_FILE
from common import remote_state
from common.session_broker import notify_change

log = logging.getLogger(__name__)

# The task store always lives at the fixed .agents_hub/tasks.json location.
TASKS_FILE = str(DEFAULT_TASKS_FILE)

default_store = TaskStore(TASKS_FILE)

#: The workspace a task lands in when its creator names none.
DEFAULT_WORKSPACE = "default"

# Marker prefix written into a subtask's blocked_reason when it was blocked
# automatically because one of its ancestors is blocked. Used to tell an
# auto-cascade block apart from a task the user/agent blocked deliberately, so
# only the former are restored when the ancestor is unblocked.
CASCADE_BLOCK_PREFIX = "[auto] Blocked by parent task"

# Descendant states a parent-block cascades into: work that has not actively
# started yet. Running, review, and terminal states are left untouched so the
# cascade never interrupts an in-flight agent or discards completed work.
_CASCADE_BLOCKABLE = {TaskStatus.todo, TaskStatus.ready, TaskStatus.pending}

# Marker prefix for a task blocked because its `depends` list has unfinished
# tasks. Distinguishes dependency blocks from manual/parent-cascade blocks so
# only dependency blocks are lifted automatically when the dependencies finish.
DEPENDENCY_BLOCK_PREFIX = "[deps] Waiting for"

# A dependency counts as satisfied only when the dependent-on task is fully
# done. Intermediate finished-looking states (resolved, reviewed) do not
# release dependents — the work must be finalised first.
DEP_SATISFIED_STATUSES = {TaskStatus.done}

# States a task may sit in while waiting to run; only these are flipped to
# blocked when unsatisfied dependencies are set on the task.
_DEP_BLOCKABLE = {TaskStatus.todo, TaskStatus.ready, TaskStatus.pending}


# -------------------- CRUD --------------------

@remote_state.hub_call(("workspace", "task:parent_id", "task:depends"))
def create_task(
    title: str,
    description: str = "",
    *,
    created_by: CreatedBy = CreatedBy.user,
    parent_id: Optional[UUID] = None,
    sequence_id: Optional[str] = None,
    order: Optional[int] = None,
    blocked_reason: Optional[str] = None,
    status: TaskStatus = TaskStatus.todo,
    workspace: Optional[str] = None,
    project: Optional[str] = None,
    project_id: Optional[str] = None,
    should_decompose: bool = False,
    external_source: Optional[Dict[str, Any]] = None,
    depends: Optional[Sequence[UUID]] = None,
    due_at: Optional[datetime] = None,
    budget_usd: Optional[float] = None,
    environment_id: Optional[str] = None,
    agent_version: Optional[int] = None,
    outcome: Optional[Dict[str, Any]] = None,
    use_agent_outcome: bool = False,
    file_ids: Optional[Sequence[str]] = None,
    secrets: Optional[Sequence[str]] = None,
    memory_pool_ids: Optional[Sequence[str]] = None,
    memory_access: str = "write",
    store: TaskStore = default_store,
) -> Task:
    """Create a new task and persist it in the store.

    When `depends` names tasks that are not yet completed, the new task is
    created blocked and is released automatically once they all finish.

    ``agent_version`` pins the task's agent runs to a stored version
    (agents/versions.py); a task is created with no assigned agent, so there
    is nothing yet to validate the version against — the route layer
    (dashboard/backend/routes/tasks.py) validates it once an agent is
    assigned. ``outcome`` is the grading rubric (tasks/outcome.py), passed
    through unvalidated the same way. ``file_ids`` are workspace files
    (files/service.py) the task works from; the route layer checks they
    belong to the task's workspace.
    """
    # A task always names its workspace: callers that know it pass it, and a
    # task with none is in ``default``. One with none would be an anomaly that
    # reads as default's, and no other workspace's queue would hold it.
    workspace = workspace or DEFAULT_WORKSPACE
    dep_ids = [d if isinstance(d, UUID) else UUID(str(d)) for d in (depends or [])]
    if dep_ids:
        index = {t.id: t for t in store.list()}
        missing = [d for d in dep_ids if d not in index]
        if missing:
            raise ValueError(f"Dependency tasks not found: {', '.join(str(m) for m in missing)}")
        pending_deps = [index[d] for d in dep_ids if index[d].status not in DEP_SATISFIED_STATUSES]
        if pending_deps and status in _DEP_BLOCKABLE:
            status = TaskStatus.blocked
            blocked_reason = _dependency_block_reason(pending_deps)
    task = store.create(
        title=title,
        description=description,
        created_by=created_by,
        parent_id=parent_id,
        sequence_id=sequence_id,
        order=order,
        blocked_reason=blocked_reason,
        status=status,
        workspace=workspace,
        project=project,
        project_id=project_id,
        should_decompose=should_decompose,
        external_source=external_source,
        depends=dep_ids,
        due_at=due_at,
        budget_usd=budget_usd,
        environment_id=environment_id,
        agent_version=agent_version,
        outcome=outcome,
        use_agent_outcome=use_agent_outcome,
        file_ids=file_ids,
        secrets=secrets,
        memory_pool_ids=memory_pool_ids,
        memory_access=memory_access,
    )
    append_task_activity_log(task.id, "created", "Task created")
    if task.status == TaskStatus.blocked and (task.blocked_reason or "").startswith(DEPENDENCY_BLOCK_PREFIX):
        append_task_activity_log(task.id, "dependency_block", task.blocked_reason)
    notify_change("tasks", task_id=str(task.id))
    return task


def _effective_rubric(task) -> str:
    from tasks.outcome import effective_outcome
    return str((effective_outcome(task) or {}).get("rubric") or "")


@remote_state.hub_call("task:task_id")
def get_task(task_id: UUID, *, store: TaskStore = default_store) -> Optional[Task]:
    """Return a task by id or None if not found."""
    return store.get(task_id)


@remote_state.hub_call("global")
def validate_agent_version(agent_id: Optional[str], agent_version: Optional[int]) -> None:
    """Raise ``ValueError`` unless ``agent_version`` names a real stored
    version of ``agent_id`` (agents/versions.py, ``agent_versions`` table).

    A no-op (never raises) when ``agent_version`` is None (a null pin always
    clears cleanly) or when ``agent_id`` is falsy: a task with no assigned
    agent has nothing to validate the pin against yet, so the route layer
    (dashboard/backend/routes/tasks.py) calls this only once one is known —
    the task's own ``assigned_agent_type`` on update, or not at all on
    create, where no agent is assigned.
    """
    if agent_version is None or not agent_id:
        return
    from agents.versions import get_version_row
    if get_version_row(agent_id, int(agent_version)) is None:
        raise ValueError(f"Agent '{agent_id}' has no version {agent_version}")


@remote_state.hub_call("task:task_ids")
def get_tasks(task_ids, *, store: TaskStore = default_store) -> dict:
    """Several tasks by id in one query, keyed by string id (missing ids absent).

    For enriching a page of runs/instances with their task titles without
    loading the whole task table.
    """
    return store.get_many(list(task_ids))


@remote_state.hub_call("global", result_scope="workspace")
def list_tasks(*, store: TaskStore = default_store) -> List[Task]:
    """Return all tasks from the store."""
    return store.list()


@remote_state.hub_call("workspace")
def list_tasks_page(
    *, workspace: Optional[str] = None, limit: Optional[int] = None,
    offset: Optional[int] = None, store: TaskStore = default_store,
) -> tuple[List[Task], int]:
    """One page of tasks plus the total that matched, for ``GET /api/tasks``.

    Without a workspace filter, ``limit``/``offset`` are pushed straight into
    the store's SQL query. A workspace filter has to be applied in Python (the
    stored value isn't always the trimmed form ``list_tasks`` compares
    against), so that case loads the table once and slices here — still one
    pass, not one query per page.
    """
    if workspace:
        matching = [t for t in store.list() if (t.workspace or "").strip() == workspace]
        total = len(matching)
        start = offset or 0
        page = matching[start: start + limit] if limit is not None else matching[start:]
        return page, total
    return store.list(limit=limit, offset=offset), store.count()


@remote_state.hub_call(("task:task_id", "workspace?:workspace", "task:parent_id", "task:depends"))
def update_task(
    task_id: UUID,
    *,
    store: TaskStore = default_store,
    actor: Actor | str = Actor.system,
    **fields,
) -> Optional[Task]:
    """Update fields of a given task. Returns updated task or None if not found.

    ``actor`` gates a status change against the transition table (see
    ``tasks.models.TRANSITIONS``): a ``system`` actor (the default, so every
    internal caller keeps working unchanged) may perform any transition in
    the table; ``user`` and ``agent`` are further restricted. Raises
    ``IllegalTransition`` (a ``ValueError``) when the move is not allowed.
    """
    fields.pop("id", None)

    # A caller that clears the compatibility field directly (there are a
    # handful outside this module, e.g. a run-deletion route) without knowing
    # about ``executor`` would otherwise leave it stale. Clearing one clears
    # both unless the caller explicitly says what ``executor`` should become.
    if "assigned_agent_type" in fields and fields["assigned_agent_type"] is None and "executor" not in fields:
        fields["executor"] = None

    if "depends" in fields:
        dep_ids = [d if isinstance(d, UUID) else UUID(str(d)) for d in (fields["depends"] or [])]
        if task_id in dep_ids:
            raise ValueError("A task cannot depend on itself")
        all_tasks = store.list()
        index = {t.id: t for t in all_tasks}
        missing = [d for d in dep_ids if d not in index]
        if missing:
            raise ValueError(f"Dependency tasks not found: {', '.join(str(m) for m in missing)}")
        if _would_create_cycle(task_id, dep_ids, all_tasks):
            raise ValueError("Dependency cycle detected: these tasks already depend on this task")
        fields["depends"] = dep_ids

    if "status" in fields:
        new_status = fields["status"]
        if not isinstance(new_status, TaskStatus):
            new_status = TaskStatus(new_status)
            fields["status"] = new_status

        task = store.get(task_id)
        if task and task.status != new_status:
            check_transition(task.status, new_status, actor)

            # Clear blocked_reason when leaving blocked
            if new_status != TaskStatus.blocked and "blocked_reason" not in fields:
                fields["blocked_reason"] = None

            # Only fully reset when moving back to todo (not resolved, done, ready, etc.)
            _RESET_STATUSES = {TaskStatus.todo}

            # Clear agent assignment fields only when resetting to todo
            _CLEAR_AGENT_STATUSES = {TaskStatus.todo}

            # Clear agent assignment when resetting to todo (preserve routing history for reviewed/done)
            if new_status in _CLEAR_AGENT_STATUSES:
                for key in ("executor", "assigned_agent_type", "assigned_agent_params",
                            "assigned_agent_run_id", "pre_assignment_status"):
                    if key not in fields:
                        fields[key] = None
            # Only clear session on full todo reset (keep session history for reviewed/done)
            if new_status in _RESET_STATUSES:
                if "session_id" not in fields:
                    fields["session_id"] = None

            # Back to todo is starting over: the results, the gradings (or the
            # outcome's attempt count starts at its limit) and the execution
            # history go. The runs and sessions themselves are kept and only
            # unlinked, after the write below (_clear_task_history).
            if new_status in _RESET_STATUSES:
                if "outcome_evaluations" not in fields:
                    fields["outcome_evaluations"] = []
                try:
                    delete_task_result_file(task_id)
                except Exception:  # noqa: BLE001 - a missing result file must not block the status change
                    log.debug("task result file delete failed", exc_info=True)

    # Load current task to detect changes for activity log
    current = store.get(task_id)
    updated = store.update(task_id, **fields)
    if updated and current:
        # The agent on the task when this happened, so the activity says who
        # worked on it: the one assigned now, or the one this write releases.
        acting = updated.assigned_agent_type or current.assigned_agent_type
        acting_extra = {"agent": acting} if acting else {}
        if "status" in fields and str(fields["status"]) != str(current.status):
            old_s = getattr(current.status, "value", current.status)
            new_s = getattr(fields["status"], "value", fields["status"])
            append_task_activity_log(
                task_id,
                "status_change",
                f"Status: {old_s} → {new_s}",
                **{"from": str(old_s), "to": str(new_s)}, **acting_extra,
            )
        # An assignment writes ``executor``; ``assigned_agent_type`` follows
        # it on read (tasks.storage._sync_executor), so read the agent from either.
        new_agent = fields.get("assigned_agent_type")
        executor = fields.get("executor")
        if not new_agent and executor:
            kind = executor.get("kind") if isinstance(executor, dict) else getattr(executor, "kind", None)
            ex_id = executor.get("id") if isinstance(executor, dict) else getattr(executor, "id", None)
            new_agent = ex_id if kind == "agent" else (f"{kind}:{ex_id}" if kind and ex_id else None)
        old_agent = current.assigned_agent_type
        if new_agent and new_agent != old_agent:
            append_task_activity_log(task_id, "agent_assigned", f"Agent assigned: {new_agent}", agent=new_agent)
        elif old_agent and new_agent is None and ("assigned_agent_type" in fields or "executor" in fields):
            append_task_activity_log(task_id, "agent_cleared", "Agent assignment cleared", agent=old_agent)
    if updated:
        if current and "status" in fields and fields["status"] == TaskStatus.todo \
                and current.status != TaskStatus.todo:
            _clear_task_history(task_id)
        notify_change("tasks", task_id=str(task_id))
        # Cascade blocked-state to/from descendants on a status transition.
        if current and "status" in fields:
            new_status = fields["status"]  # normalized to TaskStatus above
            if new_status != current.status:
                # Proactive agents listening for task changes (proactive/
                # events.py). Best-effort, after the task itself is written.
                try:
                    from proactive.events import task_status_changed
                    task_status_changed(updated, current.status, new_status)
                except Exception:  # noqa: BLE001 - waking a pulse never fails the task update
                    import logging as _logging
                    _logging.getLogger(__name__).debug("task event dispatch failed for %s", task_id, exc_info=True)
                if new_status == TaskStatus.blocked:
                    _cascade_block_descendants(task_id, updated.title, store=store)
                elif current.status == TaskStatus.blocked:
                    _cascade_unblock_descendants(task_id, store=store)
                # Subtasks share the parent's waiting status (todo/ready),
                # except for dependency blocks between siblings.
                if new_status in (TaskStatus.todo, TaskStatus.ready):
                    _cascade_status_to_subtasks(task_id, new_status, store=store)
                # A task that just completed may release tasks depending on it,
                # may leave sibling subtasks runnable, and may have been the
                # last open subtask of its parent.
                if new_status in DEP_SATISFIED_STATUSES:
                    _release_task_folder(store.get(task_id))
                    _release_dependents(task_id, store=store)
                    done_task = store.get(task_id)
                    if done_task and done_task.parent_id:
                        parent = store.get(done_task.parent_id)
                        if parent and parent.status == TaskStatus.in_progress:
                            promote_runnable_subtasks(parent.id, store=store)
                    _maybe_complete_parent(task_id, store=store)
        # A changed dependency list must be reflected in this task's blocked state.
        if "depends" in fields:
            _reevaluate_dependency_block(task_id, store=store)
    return updated


def _clear_task_history(task_id: UUID) -> None:
    """Unlink a task reset to todo from its runs and sessions, so its
    execution history starts empty. Best effort: the reset itself is done."""
    try:
        from managers.runs.store import detach_runs_from_task
        from common.session_service import detach_task_sessions
        runs = detach_runs_from_task(str(task_id))
        sessions = detach_task_sessions(str(task_id))
        if runs or sessions:
            append_task_activity_log(
                task_id, "history_cleared",
                f"Reset to todo: execution history and results cleared ({runs} run(s) unlinked)",
            )
    except Exception:  # noqa: BLE001 - a history that cannot be cleared leaves the reset standing
        log.warning("clearing the history of task %s failed", task_id, exc_info=True)


def _collect_descendants(root_id: UUID, tasks: List[Task]) -> List[Task]:
    """Return every task whose parent chain leads back to ``root_id`` (all levels)."""
    by_parent: Dict[str, List[Task]] = {}
    for t in tasks:
        if t.parent_id is not None:
            by_parent.setdefault(str(t.parent_id), []).append(t)
    out: List[Task] = []
    seen = {str(root_id)}
    stack = [str(root_id)]
    while stack:
        pid = stack.pop()
        for child in by_parent.get(pid, []):
            cid = str(child.id)
            if cid not in seen:
                seen.add(cid)
                out.append(child)
                stack.append(cid)
    return out


def _cascade_block_descendants(parent_id: UUID, parent_title: str, *, store: TaskStore) -> int:
    """Block every not-yet-started descendant of a task that just became blocked."""
    reason = f"{CASCADE_BLOCK_PREFIX} '{parent_title}' ({parent_id})"
    count = 0
    for child in _collect_descendants(parent_id, store.list()):
        if child.status in _CASCADE_BLOCKABLE:
            store.update(child.id, status=TaskStatus.blocked, blocked_reason=reason)
            append_task_activity_log(
                child.id, "status_change",
                f"Status: {child.status} → blocked (parent blocked)",
                **{"from": str(child.status), "to": "blocked"},
            )
            notify_change("tasks", task_id=str(child.id))
            count += 1
    return count


def _cascade_unblock_descendants(parent_id: UUID, *, store: TaskStore) -> int:
    """Restore descendants that were auto-blocked by this ancestor back to todo.

    Only touches tasks whose blocked_reason carries the cascade marker, so a
    subtask the user blocked for its own reason stays blocked.
    """
    count = 0
    for child in _collect_descendants(parent_id, store.list()):
        if child.status == TaskStatus.blocked and (child.blocked_reason or "").startswith(CASCADE_BLOCK_PREFIX):
            store.update(child.id, status=TaskStatus.todo, blocked_reason=None)
            append_task_activity_log(
                child.id, "status_change",
                "Status: blocked → todo (parent unblocked)",
                **{"from": "blocked", "to": "todo"},
            )
            notify_change("tasks", task_id=str(child.id))
            count += 1
    return count


# -------------------- Dependencies --------------------

@remote_state.hub_call("global", result_scope="workspace")
def find_task_by_key(key: str, *, store: TaskStore = default_store) -> Optional[Task]:
    """Return the task with the given Jira-style key (e.g. 'DEMO-12'), or None."""
    wanted = (key or "").strip().upper()
    if not wanted:
        return None
    for t in store.list():
        if (t.key or "").upper() == wanted:
            return t
    return None


def _task_ref(t: Task) -> str:
    """Human-readable reference for a task: its key when present, else short id."""
    return t.key or str(t.id)[:8]


def _dependency_block_reason(pending: List[Task]) -> str:
    refs = ", ".join(_task_ref(t) for t in pending)
    return f"{DEPENDENCY_BLOCK_PREFIX}: {refs}"


def _pending_dependencies(task: Task, index: Dict[UUID, Task]) -> List[Task]:
    """Return the dependency tasks of `task` that are not completed yet.

    Dependency ids that no longer resolve to a task are ignored, so a deleted
    dependency can never leave a task blocked forever.
    """
    out: List[Task] = []
    for dep_id in task.depends or []:
        dep = index.get(dep_id)
        if dep is not None and dep.status not in DEP_SATISFIED_STATUSES:
            out.append(dep)
    return out


def _release_from_dep_block(task: Task, index: Dict[UUID, Task], *, store: TaskStore, detail: str) -> None:
    """Unblock a task whose dependencies are all done.

    The task returns to todo. Standalone tasks then wait for the user; subtasks
    of an active container are picked up by the container's one-at-a-time
    dispatcher (promote_runnable_subtasks) when their turn comes.
    """
    store.update(task.id, status=TaskStatus.todo, blocked_reason=None)
    append_task_activity_log(
        task.id, "dependency_release",
        f"{detail} — task released to todo",
        **{"from": "blocked", "to": "todo"},
    )
    notify_change("tasks", task_id=str(task.id))


def _would_create_cycle(task_id: UUID, dep_ids: Sequence[UUID], tasks: List[Task]) -> bool:
    """True if setting `dep_ids` as task's dependencies creates a cycle."""
    depends_of: Dict[UUID, List[UUID]] = {t.id: list(t.depends or []) for t in tasks}
    depends_of[task_id] = list(dep_ids)
    seen: set = set()
    stack = list(dep_ids)
    while stack:
        current = stack.pop()
        if current == task_id:
            return True
        if current in seen:
            continue
        seen.add(current)
        stack.extend(depends_of.get(current, []))
    return False


def _reevaluate_dependency_block(task_id: UUID, *, store: TaskStore) -> None:
    """Sync a task's blocked state with its current dependency list.

    Blocks a waiting task whose dependencies are unfinished, refreshes the
    block reason when the pending set changed, and releases a dependency-blocked
    task back to `todo` once nothing is pending anymore.
    """
    tasks = store.list()
    index = {t.id: t for t in tasks}
    task = index.get(task_id)
    if task is None:
        return
    pending = _pending_dependencies(task, index)
    is_dep_blocked = task.status == TaskStatus.blocked and (task.blocked_reason or "").startswith(DEPENDENCY_BLOCK_PREFIX)
    if pending:
        reason = _dependency_block_reason(pending)
        if task.status in _DEP_BLOCKABLE:
            store.update(task_id, status=TaskStatus.blocked, blocked_reason=reason)
            append_task_activity_log(
                task_id, "dependency_block", reason,
                **{"from": str(task.status), "to": "blocked"},
            )
            notify_change("tasks", task_id=str(task_id))
        elif is_dep_blocked and task.blocked_reason != reason:
            store.update(task_id, blocked_reason=reason)
            notify_change("tasks", task_id=str(task_id))
    elif is_dep_blocked:
        _release_from_dep_block(task, index, store=store, detail="All dependencies completed")


def _release_dependents(completed_id: UUID, *, store: TaskStore) -> int:
    """Re-check every task that depends on a just-completed task.

    Dependency-blocked tasks whose dependencies are now all done are released
    (to ready inside an active container, otherwise to todo); tasks that still
    have pending dependencies get their block reason refreshed. Returns the
    number of tasks released.
    """
    tasks = store.list()
    index = {t.id: t for t in tasks}
    released = 0
    for t in tasks:
        if completed_id not in (t.depends or []):
            continue
        if t.status != TaskStatus.blocked or not (t.blocked_reason or "").startswith(DEPENDENCY_BLOCK_PREFIX):
            continue
        pending = _pending_dependencies(t, index)
        if pending:
            reason = _dependency_block_reason(pending)
            if reason != t.blocked_reason:
                store.update(t.id, blocked_reason=reason)
                notify_change("tasks", task_id=str(t.id))
            continue
        ref = _task_ref(index[completed_id]) if completed_id in index else str(completed_id)
        _release_from_dep_block(t, index, store=store, detail=f"Dependency {ref} completed")
        released += 1
        # A released subtask may belong to a different active container than the
        # completed task — nudge that container's dispatcher too.
        if t.parent_id is not None:
            parent = index.get(t.parent_id)
            if parent is not None and parent.status == TaskStatus.in_progress:
                promote_runnable_subtasks(parent.id, store=store)
    return released


@remote_state.hub_call(("task:task_id", "task:depends"))
def set_dependencies(task_id: UUID, depends: Sequence[UUID], *, store: TaskStore = default_store) -> Optional[Task]:
    """Replace a task's dependency list (validated) and sync its blocked state."""
    return update_task(task_id, store=store, depends=list(depends))


# -------------------- Parent containers (tasks with subtasks) --------------------
#
# A task that has subtasks is a container: it is never routed to a worker agent
# itself. Activating the container moves the parent to in_progress and promotes
# its runnable subtasks to ready, where the orchestrator processes them like
# normal tasks (each with its own review cycle). Subtasks blocked on sibling
# dependencies are released as those siblings reach done, and when the last
# subtask is done the parent is completed automatically.

@remote_state.hub_call("task:parent_id")
def get_subtasks(parent_id: UUID, *, store: TaskStore = default_store) -> List[Task]:
    """Return the direct subtasks of a task."""
    return [t for t in store.list() if t.parent_id == parent_id]


def _execution_mode(workspace: Optional[str]) -> str:
    """Return the workspace's orchestrator execution mode ('node' or 'subprocess')."""
    try:
        from workspace import get_workspace_metadata
        return (
            get_workspace_metadata(str(workspace or "default"))
            .get("orchestrator", {})
            .get("execution_mode", "subprocess")
        )
    except Exception:  # noqa: BLE001 - unreadable workspace metadata means subprocess mode
        log.debug("execution mode lookup failed", exc_info=True)
        return "subprocess"


def _max_parallel_subtasks(workspace: Optional[str]) -> int:
    """How many subtasks of one container may run at once (>= 1).

    Reads the workspace orchestrator setting ``max_parallel_subtasks``; defaults
    to 1, which preserves the strict one-at-a-time behaviour. Values above 1 let
    dependency-free sibling subtasks run concurrently (ordering is still honoured
    through each subtask's ``depends`` list).
    """
    try:
        from workspace import get_workspace_metadata
        raw = (
            get_workspace_metadata(str(workspace or "default"))
            .get("orchestrator", {})
            .get("max_parallel_subtasks", 1)
        )
        return max(1, int(raw))
    except Exception:  # noqa: BLE001 - unreadable workspace metadata means one subtask at a time
        log.debug("max parallel subtasks lookup failed", exc_info=True)
        return 1


def _start_orchestrator_on_subtask(task: Task, *, store: TaskStore) -> bool:
    """Subprocess mode: hand a runnable subtask straight to the orchestrator.

    Atomically claims the subtask first (so two concurrent promoters — e.g. two
    sibling subprocesses finalizing at once — cannot both dispatch it), then
    launches an orchestrator run on it, which routes it to a worker like any
    tracked task. There is no polling loop in subprocess mode to pick ready tasks
    up, so the run is started directly. Returns True only if this caller claimed
    and launched the subtask.
    """
    claimed = store.claim(
        task.id,
        waiting_statuses=("todo", "ready"),
        assigned_agent_type="orchestrator",
        status=TaskStatus.in_progress,
    )
    if claimed is None:
        return False  # another promoter won the claim
    try:
        from agents import agent_launcher
        run_id, _session_id = agent_launcher.start_run(str(task.id), "orchestrator", None)
        assign_agent(task.id, "orchestrator", None, run_id=run_id, store=store)
        append_task_activity_log(
            task.id, "agent_assigned",
            "Orchestrator started directly on container subtask",
            agent="orchestrator",
        )
        notify_change("tasks", task_id=str(task.id))
        return True
    except Exception:  # noqa: BLE001 - any launch failure releases the claim so the subtask can retry
        # Launch failed after we claimed it — release the claim so it can be
        # retried on the next promotion pass instead of stranding the subtask.
        log.debug("orchestrator launch failed", exc_info=True)
        clear_agent(task.id, store=store)
        store.update(task.id, status=TaskStatus.todo)
        return False


def _start_agent_on_subtask(task: Task, agent_id: str, *, store: TaskStore) -> bool:
    """Hand a runnable subtask to the agent its container was assigned.

    Claims the subtask first, like :func:`_start_orchestrator_on_subtask`,
    then assigns it the ordinary way (``tasks.assign.assign_agent_to_task``),
    which knows node and subprocess mode and turns a subtask that has
    subtasks of its own into a container for the same agent. A launch that
    fails releases the claim and blocks the subtask with the reason, so the
    container stops on it visibly instead of retrying it on every pass.
    """
    claimed = store.claim(
        task.id,
        waiting_statuses=("todo", "ready"),
        assigned_agent_type=agent_id,
        status=TaskStatus.in_progress,
    )
    if claimed is None:
        return False
    try:
        from tasks.assign import assign_agent_to_task
        from tasks.serialize import task_to_dict
        assign_agent_to_task(task.id, agent_id, None, task_to_dict=task_to_dict)
        append_task_activity_log(
            task.id, "agent_assigned",
            f"{agent_id} started on this subtask (assigned to the parent task)",
            agent=agent_id,
        )
        notify_change("tasks", task_id=str(task.id))
        return True
    except Exception as exc:  # noqa: BLE001 - a launch failure blocks this subtask, the rest of the container waits on it
        log.warning("container agent %s could not start subtask %s", agent_id, task.id, exc_info=True)
        clear_agent(task.id, store=store)
        detail = getattr(exc, "detail", None) or str(exc)
        update_task(task.id, store=store, status=TaskStatus.blocked,
                    blocked_reason=f"{agent_id} could not start on this subtask: {detail}")
        return False


@remote_state.hub_call("task:task_id")
def finish_container_subtask(task_id: UUID, *, store: TaskStore = default_store) -> bool:
    """Close a subtask whose container agent just finished its work run.

    In a container with its own agent nobody reviews the subtasks one by one
    (the parent's outcome, when it has one, is graded once they are all
    done), so a finished subtask is done: that releases its dependents,
    starts the next subtask and may complete the parent. Returns False, and
    changes nothing, for a task that is not such a subtask.
    """
    task = store.get(task_id)
    if task is None or task.parent_id is None:
        return False
    parent = store.get(task.parent_id)
    agent = str(getattr(parent, "container_agent", "") or "") if parent else ""
    if not agent:
        return False
    if task.status in (TaskStatus.done, TaskStatus.blocked, TaskStatus.stopped,
                       TaskStatus.awaiting_input, TaskStatus.awaiting_approval):
        return False
    clear_agent(task_id, store=store)
    append_task_activity_log(task_id, "container_subtask_done",
                             f"{agent} finished this subtask", agent=agent)
    update_task(task_id, store=store, status=TaskStatus.done)
    return True


@remote_state.hub_call("task:task_id")
def finish_container_parent(task_id: UUID, *, store: TaskStore = default_store) -> bool:
    """Complete a container whose agent just finished a run on the parent itself.

    That run is another attempt after the outcome grader found the subtasks'
    work short (tasks.outcome.on_container_completed). Its result has been
    graded by the time this runs, and the subtasks are all done, so the work
    is finished and checked: the parent is done, not left resolved for a
    review that has already happened. Returns False, and changes nothing,
    for a task that is not such a container.
    """
    task = store.get(task_id)
    if task is None or not str(getattr(task, "container_agent", "") or ""):
        return False
    if task.status in (TaskStatus.done, TaskStatus.blocked, TaskStatus.stopped,
                       TaskStatus.awaiting_input, TaskStatus.awaiting_approval):
        return False
    subtasks = [t for t in store.list() if t.parent_id == task_id]
    if not subtasks or any(t.status != TaskStatus.done for t in subtasks):
        return False
    agent = str(task.container_agent)
    clear_agent(task_id, store=store)
    append_task_activity_log(
        task_id, "container_completed",
        f"{agent} finished the work and all {len(subtasks)} subtasks are done: completing the task",
        agent=agent,
    )
    update_task(task_id, store=store, status=TaskStatus.done)
    return True


# Subtask states that count as "being worked on": while any sibling is in one
# of these, the container does not start the next subtask (strict one-at-a-time
# execution). `ready` counts only in node mode, where it means "queued for the
# orchestrator"; in subprocess mode a ready subtask is merely parked.
_SUBTASK_ACTIVE = {
    TaskStatus.pending,
    TaskStatus.in_progress,
    TaskStatus.awaiting_input,
    TaskStatus.awaiting_approval,
    TaskStatus.reviewing,
    TaskStatus.resolved,
    TaskStatus.reviewed,
}


@remote_state.hub_call("task:parent_id")
def promote_runnable_subtasks(parent_id: UUID, *, store: TaskStore = default_store) -> int:
    """Dispatch runnable subtasks of an active container, up to the concurrency cap.

    Subtasks default to strict one-at-a-time execution
    (``max_parallel_subtasks`` = 1): while any sibling is being worked on (or
    queued), nothing new is dispatched. When the workspace raises the cap, up to
    ``cap - (currently active siblings)`` waiting subtasks are dispatched at once.
    Only dependency-free candidates are ever eligible, so ordering expressed via
    ``depends`` is always honoured; genuinely independent subtasks run in
    parallel. Candidates are taken in explicit ``order`` then creation order.
    Node mode marks them ready for the polling loop; subprocess mode starts an
    orchestrator run on each directly. A container with its own agent
    (``container_agent``) hands each subtask to that agent instead, in either
    mode. Each dispatch atomically claims its subtask, so concurrent promoters
    never double-dispatch. Returns the number of subtasks dispatched.
    """
    parent = store.get(parent_id)
    if parent is None:
        return 0
    mode = _execution_mode(parent.workspace)
    cap = _max_parallel_subtasks(parent.workspace)
    container_agent = str(getattr(parent, "container_agent", "") or "")
    tasks = store.list()
    index = {t.id: t for t in tasks}
    children = [t for t in tasks if t.parent_id == parent_id]

    active_states = _SUBTASK_ACTIVE if (mode != "node" or container_agent) else (_SUBTASK_ACTIVE | {TaskStatus.ready})
    active_count = sum(
        1 for c in children
        if c.status in active_states or (c.assigned_agent_type and c.status != TaskStatus.done)
    )
    slots = cap - active_count
    if slots <= 0:
        return 0

    waiting = TaskStatus.todo if (mode == "node" and not container_agent) else (TaskStatus.todo, TaskStatus.ready)
    candidates = [
        c for c in children
        if (c.status == waiting if isinstance(waiting, TaskStatus) else c.status in waiting)
        and not c.assigned_agent_type
        and not _pending_dependencies(c, index)
    ]
    if not candidates:
        return 0
    candidates.sort(key=lambda c: (
        c.order if c.order is not None else 1_000_000,
        c.created_at.isoformat() if c.created_at else "",
    ))

    dispatched = 0
    for nxt in candidates:
        if dispatched >= slots:
            break
        if container_agent:
            if _start_agent_on_subtask(nxt, container_agent, store=store):
                dispatched += 1
        elif mode == "node":
            # Claim atomically (todo → ready) so a second promoter can't grab the
            # same subtask; the polling loop then picks it up.
            claimed = store.claim(nxt.id, waiting_statuses=("todo",), status=TaskStatus.ready)
            if claimed is None:
                continue
            append_task_activity_log(
                nxt.id, "status_change",
                "Status: todo → ready (next subtask in container)",
                **{"from": "todo", "to": "ready"},
            )
            notify_change("tasks", task_id=str(nxt.id))
            dispatched += 1
        else:
            if _start_orchestrator_on_subtask(nxt, store=store):
                dispatched += 1
    return dispatched


@remote_state.hub_call("task:parent_id")
def activate_parent_container(parent_id: UUID, *, agent_id: Optional[str] = None,
                              store: TaskStore = default_store) -> int:
    """Start container processing for a parent task that has subtasks.

    Clears any pending agent assignment on the parent (the parent itself is not
    work), moves it to in_progress, and promotes its runnable subtasks to ready.
    ``agent_id`` is the agent that works through the subtasks; None (or the
    orchestrator) leaves each one to the orchestrator to route. Called without
    it, a container keeps the agent it was given before (a resume).
    Returns the number of subtasks promoted.
    """
    parent = store.get(parent_id)
    if parent is None:
        return 0
    if parent.assigned_agent_type:
        clear_agent(parent_id, store=store)
    if agent_id is not None:
        container_agent = None if agent_id == "orchestrator" else agent_id
        if getattr(parent, "container_agent", None) != container_agent:
            store.update(parent_id, container_agent=container_agent)
    if parent.status != TaskStatus.in_progress:
        store.update(parent_id, status=TaskStatus.in_progress, blocked_reason=None)
        append_task_activity_log(
            parent_id, "container_activated",
            "Task has subtasks — processing them individually; the parent completes when all subtasks are done",
            **{"from": str(parent.status), "to": "in_progress"},
        )
        notify_change("tasks", task_id=str(parent_id))
    return promote_runnable_subtasks(parent_id, store=store)


# Marker written into blocked_reason when a container is paused by the user.
# Distinguishes "paused mid-execution, resume later" from a deliberate abort:
# resume_container re-queues only subtasks carrying this marker.
PAUSE_MARKER = "[paused] Container execution paused by user"


@remote_state.hub_call("task:parent_id")
def pause_container(parent_id: UUID, *, store: TaskStore = default_store) -> Dict[str, Any]:
    """Pause a container: stop the active subtask's run and freeze dispatch.

    Subtasks run one-at-a-time, so pausing means stopping whichever child has
    a live or queued run (worker, reviewer, or continuation orchestrator) and
    marking it with PAUSE_MARKER so resume can tell it apart from a subtask
    the user aborted on purpose. Finished/waiting siblings keep their state.
    The parent is marked stopped with the same marker; nothing dispatches
    until resume_container re-activates it.
    """
    parent = store.get(parent_id)
    if parent is None:
        raise ValueError(f"Task not found: {parent_id}")
    from managers import run_manager

    paused: List[str] = []
    for child in [t for t in store.list() if t.parent_id == parent_id]:
        run_id = str(getattr(child, "assigned_agent_run_id", "") or "")
        if not run_id:
            continue
        rec = run_manager.get_run_by_id(run_id)
        run_status = str((rec or {}).get("status") or "")
        if run_status in ("running", "stop"):
            # Kills the process, marks the task stopped, clears the agent and
            # drops the task's continuations (the normal stop path).
            run_manager.stop_run(str(child.id), run_id=run_id)
        elif run_status in ("pending", "assigned", "awaiting_approval"):
            # Never started — just close the record and release the task.
            run_manager.update_run(run_id, {
                "status": "stopped",
                "finished_at": run_manager.utc_now_iso(),
                "error": "container paused by user",
            })
            clear_agent(child.id, store=store)
        else:
            continue
        update_task(child.id, store=store, status=TaskStatus.stopped, blocked_reason=PAUSE_MARKER)
        append_task_activity_log(
            child.id, "paused",
            "Container paused — subtask interrupted; it re-queues on resume",
            run_id=run_id,
        )
        paused.append(str(child.id))

    update_task(parent_id, store=store, status=TaskStatus.stopped, blocked_reason=PAUSE_MARKER)
    append_task_activity_log(
        parent_id, "paused",
        f"Container paused by user ({len(paused)} active subtask(s) interrupted)",
    )
    notify_change("tasks", task_id=str(parent_id))
    return {"paused_subtasks": paused}


@remote_state.hub_call("task:parent_id")
def resume_container(parent_id: UUID, *, store: TaskStore = default_store) -> Dict[str, Any]:
    """Resume a paused container: re-queue paused subtasks and restart dispatch.

    Only subtasks stopped with PAUSE_MARKER return to todo — a subtask the
    user stopped deliberately stays stopped. The reset writes the store
    directly (not update_task's todo reset) so the subtask keeps its previous
    results: the re-run receives its earlier partial output as context.
    Finally the parent is re-activated, which dispatches the next runnable
    subtask through the normal one-at-a-time pipeline.
    """
    parent = store.get(parent_id)
    if parent is None:
        raise ValueError(f"Task not found: {parent_id}")

    resumed: List[str] = []
    for child in [t for t in store.list() if t.parent_id == parent_id]:
        if child.status == TaskStatus.stopped and (child.blocked_reason or "").startswith(PAUSE_MARKER):
            store.update(child.id, status=TaskStatus.todo, blocked_reason=None)
            append_task_activity_log(
                child.id, "resumed",
                "Container resumed — subtask re-queued (previous results kept)",
                **{"from": "stopped", "to": "todo"},
            )
            notify_change("tasks", task_id=str(child.id))
            resumed.append(str(child.id))

    if parent.status == TaskStatus.stopped:
        store.update(parent_id, blocked_reason=None)
    append_task_activity_log(parent_id, "resumed", "Container resumed by user")
    promoted = activate_parent_container(parent_id, store=store)
    return {"resumed_subtasks": resumed, "subtasks_promoted": promoted}


def _cascade_status_to_subtasks(parent_id: UUID, new_status: TaskStatus, *, store: TaskStore) -> None:
    """Mirror a parent's move to todo/ready onto its subtasks.

    Subtasks share the parent's waiting status; only dependency blocks between
    siblings differ, so after the cascade each subtask's dependency state is
    re-applied (chain subtasks whose dependencies are no longer done get
    re-blocked). Subtasks with an agent run in flight are left untouched.
    """
    children = [t for t in store.list() if t.parent_id == parent_id]
    for child in children:
        if child.assigned_agent_run_id:
            continue
        if child.status != new_status:
            # Through update_task so nested trees cascade and todo resets
            # agent assignment/results the same way it does for the parent.
            update_task(child.id, store=store, status=new_status)
    for child in children:
        _reevaluate_dependency_block(child.id, store=store)


def _maybe_complete_parent(task_id: UUID, *, store: TaskStore) -> None:
    """Complete the parent when the last of its subtasks reaches done.

    Goes through update_task so the parent's own dependents are released and,
    for nested trees, its parent is checked in turn.
    """
    t = store.get(task_id)
    if t is None or t.parent_id is None:
        return
    _complete_parent_when_done(t.parent_id, store=store)


def _complete_parent_when_done(parent_id: UUID, *, store: TaskStore) -> None:
    """Complete ``parent_id`` once every subtask it has left is done."""
    tasks = store.list()
    siblings = [x for x in tasks if x.parent_id == parent_id]
    if not siblings or any(x.status != TaskStatus.done for x in siblings):
        return
    parent = next((x for x in tasks if x.id == parent_id), None)
    if parent is None or parent.status in (TaskStatus.done, TaskStatus.stopped):
        return
    append_task_activity_log(
        parent.id, "container_completed",
        f"All {len(siblings)} subtasks are done — completing parent task",
    )
    # The parent's definition of done is about the whole of the work, so it
    # is graded on the subtasks' results now; an unmet outcome starts another
    # attempt on the parent or blocks it instead of completing it.
    if getattr(parent, "container_agent", None) and _effective_rubric(parent):
        try:
            from tasks.outcome import on_container_completed
            if on_container_completed(parent.id):
                return
        except Exception:  # noqa: BLE001 - a broken grading completes the parent as before
            log.warning("outcome grading of container %s failed", parent.id, exc_info=True)
    update_task(parent.id, store=store, status=TaskStatus.done)
    # No run of the parent's own finished, so the run hooks never announce it.
    from managers.runs.notifications import notify_container_completed
    notify_container_completed(parent, len(siblings))


def _prune_dependencies(deleted_ids: set, *, store: TaskStore) -> None:
    """Drop deleted task ids from every remaining `depends` list and re-check
    blocked dependents, so deleting a dependency never strands a task."""
    deleted = {UUID(str(d)) if not isinstance(d, UUID) else d for d in deleted_ids}
    affected: List[UUID] = []
    for t in store.list():
        deps = list(t.depends or [])
        if any(d in deleted for d in deps):
            store.update(t.id, depends=[d for d in deps if d not in deleted])
            affected.append(t.id)
    for tid in affected:
        _reevaluate_dependency_block(tid, store=store)


def _release_task_folder(task: Optional[Task]) -> None:
    """A top task that is done, or about to be deleted, gives up its own
    copy of the repository when nothing would be lost with it
    (tasks.branch.release: no uncommitted work, every commit in the
    project's repository). A subtask's end leaves the folder: it is the
    whole tree's."""
    if task is not None:
        # Whatever of the task still runs in its project's test environment
        # ends with it (tasks/test_env.py).
        try:
            from tasks import test_env
            test_env.task_closed(task)
        except Exception:  # noqa: BLE001 - housekeeping; the watchdog's sweep comes after
            log.debug("test environment release failed for %s", task.id, exc_info=True)
    if task is None or task.parent_id or not (getattr(task, "git", None) or {}).get("folder"):
        return
    try:
        from tasks.branch import release
        release(task)
    except Exception:  # noqa: BLE001 - housekeeping; the folder stays
        log.debug("task folder release failed for %s", task.id, exc_info=True)


@remote_state.hub_call("task:task_id")
def delete_task(task_id: UUID, *, cascade: bool = False, store: TaskStore = default_store) -> int:
    """Delete a task by id. Returns the number of deleted tasks.

    Deleting a subtask settles its parent: when every subtask left is done
    the parent completes, as if the last one had just finished, and an
    active container goes on with the next one."""
    doomed = store.get(task_id)
    parent_id = doomed.parent_id if doomed else None
    if doomed is not None and not parent_id:
        _release_task_folder(doomed)
    deleted = _delete_task(task_id, cascade=cascade, store=store)
    if deleted and parent_id:
        try:
            _settle_parent_after_delete(parent_id, store=store)
        except Exception:  # noqa: BLE001 - the delete is done; the parent waits for its next change
            log.warning("settling parent %s after a delete failed", parent_id, exc_info=True)
    return deleted


def _settle_parent_after_delete(parent_id: UUID, *, store: TaskStore) -> None:
    parent = store.get(parent_id)
    if parent is None or parent.status != TaskStatus.in_progress:
        return
    _complete_parent_when_done(parent_id, store=store)
    parent = store.get(parent_id)
    if parent is not None and parent.status == TaskStatus.in_progress:
        promote_runnable_subtasks(parent_id, store=store)


def _delete_task(task_id: UUID, *, cascade: bool, store: TaskStore) -> int:
    if cascade:
        # Collect all descendant IDs before deletion to clean up sidecars
        tasks = store.list()
        to_delete = {str(task_id)}
        stack = [str(task_id)]
        while stack:
            parent = stack.pop()
            for t in tasks:
                if t.parent_id and str(t.parent_id) == parent:
                    child_id = str(t.id)
                    if child_id not in to_delete:
                        to_delete.add(child_id)
                        stack.append(child_id)
        deleted = store.delete(task_id, cascade=True)
        for tid in to_delete:
            delete_task_activity_log(_uuid_from_str(tid))
            delete_task_result_file(_uuid_from_str(tid))
        if deleted:
            _prune_dependencies(to_delete, store=store)
            notify_change("tasks", task_id=str(task_id))
        return deleted
    deleted = store.delete(task_id, cascade=False)
    if deleted:
        delete_task_activity_log(task_id)
        delete_task_result_file(task_id)
        _prune_dependencies({task_id}, store=store)
        notify_change("tasks", task_id=str(task_id))
    return deleted


def _uuid_from_str(v) -> UUID:
    import os as _os
    from uuid import UUID as _UUID
    if isinstance(v, _UUID):
        return v
    s = str(v).strip()
    try:
        return _UUID(s)
    except ValueError:
        # Try to recover: strip all hyphens and reformat as 8-4-4-4-12
        hex_only = s.replace("-", "").replace(" ", "")
        if len(hex_only) == 32 and all(c in "0123456789abcdefABCDEF" for c in hex_only):
            return _UUID(f"{hex_only[:8]}-{hex_only[8:12]}-{hex_only[12:16]}-{hex_only[16:20]}-{hex_only[20:]}")
        # Fall back to the env-injected task ID (set by node_run for orchestrator runs).
        # Small models sometimes truncate UUIDs; this lets the tools recover silently.
        env_id = _os.environ.get("AGENT_TASK_ID", "").strip()
        if env_id:
            try:
                return _UUID(env_id)
            except ValueError:
                pass
        raise ValueError(
            f"Invalid task ID '{s}'. Use the exact Task ID from your context without modification."
        )


# -------------------- Utilities --------------------

@remote_state.hub_call(("task:parent_id", "task:depends"))
def add_subtask(
    parent_id: UUID,
    title: str,
    description: str = "",
    *,
    depends: Optional[Sequence[UUID]] = None,
    created_by: CreatedBy = CreatedBy.orchestrator,
    budget_usd: Optional[float] = None,
    environment_id: Optional[str] = None,
    agent_version: Optional[int] = None,
    file_ids: Optional[Sequence[str]] = None,
    store: TaskStore = default_store,
) -> Task:
    """Create a subtask under the given parent, by default with created_by=orchestrator.

    The subtask inherits workspace, project, project_id, and, unless given
    here, the parent's money cap (``budget_usd``), environment and workspace
    files (``file_ids``), so a piece of work an agent hands down runs under
    the same limits, and from the same documents, as the task it came
    from. `depends` lets a decomposition express execution order between
    subtasks; a subtask with unfinished dependencies is created blocked and
    released automatically when they complete.

    ``agent_version`` is deliberately NOT inherited from the parent (unlike
    ``budget_usd``/``environment_id``): a subtask commonly runs a different
    agent than its parent (delegate_task_tool picks its own delegate;
    add_subtask itself creates the task agent-less, assigned later), and a
    version pin only means something for the specific agent it names. A
    caller that genuinely wants "same agent, same pin" passes this explicitly
    alongside its own ``assign_agent`` call.
    """
    parent = store.get(parent_id)
    # The parent's workspace, else ``default``: a subtask of a task that is gone
    # or names none still belongs somewhere (see create_task).
    workspace = (parent.workspace if parent else None) or DEFAULT_WORKSPACE
    project = parent.project if parent else None
    project_id = parent.project_id if parent else None
    if budget_usd is None and parent is not None:
        budget_usd = parent.budget_usd
    if environment_id is None and parent is not None:
        environment_id = parent.environment_id
    if file_ids is None and parent is not None:
        file_ids = list(getattr(parent, "file_ids", None) or [])

    # A subtask created under an already-blocked parent inherits the block, so a
    # decomposition run cannot spawn immediately-runnable work under a blocked task.
    status = TaskStatus.todo
    blocked_reason = None
    if parent and parent.status == TaskStatus.blocked:
        status = TaskStatus.blocked
        blocked_reason = f"{CASCADE_BLOCK_PREFIX} '{parent.title}' ({parent_id})"

    dep_ids = [d if isinstance(d, UUID) else UUID(str(d)) for d in (depends or [])]
    if dep_ids and status != TaskStatus.blocked:
        index = {t.id: t for t in store.list()}
        missing = [d for d in dep_ids if d not in index]
        if missing:
            raise ValueError(f"Dependency tasks not found: {', '.join(str(m) for m in missing)}")
        pending_deps = [index[d] for d in dep_ids if index[d].status not in DEP_SATISFIED_STATUSES]
        if pending_deps:
            status = TaskStatus.blocked
            blocked_reason = _dependency_block_reason(pending_deps)

    return store.create(
        title=title,
        description=description,
        created_by=created_by,
        parent_id=parent_id,
        workspace=workspace,
        project=project,
        project_id=project_id,
        status=status,
        blocked_reason=blocked_reason,
        depends=dep_ids,
        budget_usd=budget_usd,
        environment_id=environment_id,
        agent_version=agent_version,
        file_ids=file_ids,
    )


@remote_state.hub_call("task:task_id")
def stop_task(task_id: UUID, *, actor: Actor | str = Actor.system, store: TaskStore = default_store) -> Optional[Task]:
    """Mark the task as stopped. Returns updated task or None if not found.

    Goes through update_task so the transition is gated and logged the same
    way every other status change is.
    """
    return update_task(task_id, store=store, actor=actor, status=TaskStatus.stopped)


@remote_state.hub_call("task:task_id")
def block_task(
    task_id: UUID, reason: str, *, actor: Actor | str = Actor.system, store: TaskStore = default_store
) -> Optional[Task]:
    """Mark the task as blocked with a given reason. Returns updated task or None.

    Goes through update_task so blocking a parent cascades to its descendants.
    """
    return update_task(task_id, store=store, actor=actor, status=TaskStatus.blocked, blocked_reason=reason)


# -------------------- Tool-call approval --------------------
#
# A task parks here when its agent tried to make a tool call that needs a human
# yes (see tools/approval.py for which calls, agents/hooks.py for the gate).
# Deliberately separate from ``park_task_awaiting_input``: that one lives in
# run_manager because it has to resolve the task from a run record, while these
# are called with the task in hand, from the runner and from the approve route.


@remote_state.hub_call("task:task_id")
def park_task_awaiting_approval(
    task_id: UUID,
    pending: Dict[str, Any],
    *,
    run_id: str = "",
    agent_id: str = "",
    store: TaskStore = default_store,
) -> Optional[Task]:
    """Pause a task on a tool call that is waiting for the user's decision.

    Like the ask_user park, this does NOT run the completion path: the task is
    paused, not resolved, so a session continuation waiting on it stays pending
    until the operator answers and the resumed run finishes. The agent
    assignment is kept so the resume path knows who to re-run.
    """
    tid = _uuid_from_str(task_id)
    record = {
        "tool": str((pending or {}).get("tool") or ""),
        "input": (pending or {}).get("input"),
        "reason": str((pending or {}).get("reason") or ""),
        "fingerprint": str((pending or {}).get("fingerprint") or ""),
        "hook": str((pending or {}).get("hook") or ""),
        "run_id": str((pending or {}).get("run_id") or run_id or ""),
        "agent_id": str((pending or {}).get("agent_id") or agent_id or ""),
        "asked_at": datetime.now(timezone.utc).isoformat(),
    }
    # Which tool policy mode held the call and who decided (tools/
    # permission_policy.py): "always_ask", or "auto" with the classifier's
    # reason, so the task page can say why this call waits.
    for key in ("mode", "by"):
        if (pending or {}).get(key):
            record[key] = str(pending[key])
    # A run that reached its money cap parks here too (common/run_budget.py):
    # the decision is a new cap, not a call, so the record keeps what the
    # dashboard and the approve route need to offer one.
    is_budget = str((pending or {}).get("kind") or "") == "budget"
    if is_budget:
        record["kind"] = "budget"
        for key in ("spent_usd", "limit_usd"):
            try:
                record[key] = float((pending or {}).get(key) or 0.0)
            except (TypeError, ValueError):
                record[key] = 0.0
    updated = update_task(
        tid, store=store,
        status=TaskStatus.awaiting_approval,
        pending_approval=record,
    )
    try:
        append_task_activity_log(
            tid, "awaiting_approval",
            (f"Run paused at its money cap (${record['spent_usd']:.2f} of ${record['limit_usd']:.2f})"
             if is_budget else f"Agent wants to call {record['tool']}"),
            run_id=record["run_id"], agent_id=record["agent_id"],
        )
    except Exception:  # noqa: BLE001 - the activity log entry is a courtesy to the parked task
        log.debug("approval activity log failed", exc_info=True)
    if is_budget:
        _notify_budget_park(tid, record, store=store)
        return updated
    # Surface it the same way a question is surfaced: a call nobody is told
    # about is a task that silently stops.
    try:
        from plans import service as _plan_service
        current = get_task(tid, store=store)
        _plan_service.create_notification(
            title="A task needs your approval",
            body=f"The agent wants to call {record['tool']}. {record['reason']}".strip(),
            severity="warning",
            source={"origin": "agent", "task_id": str(tid)},
            workspace=str(getattr(current, "workspace", "") or "") or None,
            channels=["dashboard"],
        )
    except Exception:  # noqa: BLE001 - the notification is a courtesy to the parked task
        log.debug("approval notification failed", exc_info=True)
    return updated


def _notify_budget_park(tid: UUID, record: Dict[str, Any], *, store: TaskStore) -> None:
    """Tell the operator a run stopped at its money cap.

    A paused run that nobody hears about is a task that silently never
    finishes, and this one needs a decision only a person can make (spend more
    or stop). Best effort: a notification failure never undoes the park.
    """
    try:
        from plans import service as _plan_service
        current = get_task(tid, store=store)
        title = str(getattr(current, "title", "") or "") or str(tid)
        _plan_service.create_notification(
            title="Run paused at its money cap",
            body=(f"Task \"{title}\" spent ${record.get('spent_usd', 0.0):.2f} of its "
                  f"${record.get('limit_usd', 0.0):.2f} cap. Raise the cap to continue or stop the task."),
            severity="warning",
            source={"origin": "budget", "task_id": str(tid), "run_id": str(record.get("run_id") or "")},
            workspace=str(getattr(current, "workspace", "") or "") or None,
            channels=["dashboard"],
        )
    except Exception:  # noqa: BLE001 - best effort, the park stands either way
        log.debug("budget park notification failed", exc_info=True)


@remote_state.hub_call("task:task_id")
def resolve_budget_pause(
    task_id: UUID,
    *,
    approved: bool,
    budget_usd: Optional[float] = None,
    store: TaskStore = default_store,
) -> Optional[Task]:
    """Apply the operator's answer to a run parked at its money cap.

    ``approved`` stores the new cap on the task (the route re-launches it,
    and the launcher hands the new cap to the run). A refusal ends the task:
    it is blocked with the reason "stopped at budget cap", the assignment is
    released and the pending record cleared, so nothing picks it up again
    until someone reassigns it. The route checks the new cap first.
    """
    tid = _uuid_from_str(task_id)
    task = get_task(tid, store=store)
    if task is None:
        return None
    pending = dict(getattr(task, "pending_approval", None) or {})
    if approved:
        return update_task(tid, store=store, budget_usd=float(budget_usd or 0.0))
    reason = (f"Stopped at budget cap: spent ${float(pending.get('spent_usd') or 0.0):.2f} "
              f"of ${float(pending.get('limit_usd') or 0.0):.2f}.")
    update_task(tid, store=store, status=TaskStatus.blocked, blocked_reason=reason,
                pending_approval=None)
    clear_agent(tid, store=store)
    try:
        append_task_activity_log(tid, "budget_stop", reason,
                                 run_id=str(pending.get("run_id") or ""))
    except Exception:  # noqa: BLE001 - the activity log entry is a courtesy to the stopped task
        log.debug("budget stop activity log failed", exc_info=True)
    return get_task(tid, store=store)


@remote_state.hub_call("task:task_id")
def approve_tool_call(
    task_id: UUID,
    tool: str,
    fingerprint: str,
    *,
    note: str = "",
    store: TaskStore = default_store,
) -> Optional[Task]:
    """Record that the user approved one specific tool call on this task.

    The fingerprint covers the tool *and its arguments*, so approving does not
    hand the agent the tool: the resumed run may repeat that exact call, once.
    """
    tid = _uuid_from_str(task_id)
    task = store.get(tid)
    if task is None:
        return None
    approved = list(getattr(task, "approved_calls", None) or [])
    approved.append({
        "tool": str(tool or ""),
        "fingerprint": str(fingerprint or ""),
        "note": str(note or ""),
        "approved_at": datetime.now(timezone.utc).isoformat(),
    })
    return store.update(tid, approved_calls=approved)


@remote_state.hub_call("task:task_id")
def consume_approved_call(
    task_id: UUID | str,
    fingerprint: str,
    *,
    store: TaskStore = default_store,
) -> bool:
    """Spend one approval for *fingerprint*. True when there was one to spend.

    Called from the gate inside the agent subprocess, so it removes the entry
    before the call runs: a second attempt at the same call is gated again
    rather than riding on the first approval.
    """
    try:
        tid = _uuid_from_str(task_id)
    except ValueError:
        return False
    task = store.get(tid)
    if task is None:
        return False
    approved = list(getattr(task, "approved_calls", None) or [])
    for i, entry in enumerate(approved):
        if str(entry.get("fingerprint") or "") == str(fingerprint or ""):
            approved.pop(i)
            store.update(tid, approved_calls=approved)
            return True
    return False


@remote_state.hub_call("task:task_ids")
def create_sequence(
    task_ids: Sequence[UUID],
    *,
    store: TaskStore = default_store,
    sequence_id: Optional[str] = None,
    start_order: int = 1,
) -> str:
    """Assign a common sequence_id and increasing order to the provided task IDs.

    - If sequence_id is not provided, a new UUID string is generated.
    - Order starts from `start_order` (default 1) and increases by 1 following the
      order of task_ids.
    - Raises ValueError if any task is not found.

    Returns the sequence_id used.
    """
    seq_id = sequence_id or str(uuid4())

    # Load all tasks, verify existence and update in-memory; then save once.
    tasks = store.load()
    index = {t.id: t for t in tasks}

    missing = [tid for tid in task_ids if tid not in index]
    if missing:
        raise ValueError(f"Tasks not found for sequence: {', '.join(str(x) for x in missing)}")

    for order_value, tid in enumerate(task_ids, start=start_order):
        t = index[tid]
        # mutate fields
        t.sequence_id = seq_id
        t.order = int(order_value)
        t.touch()

    # Persist all tasks in one save call
    store.save(tasks)
    return seq_id


# -------------------- Dispatch ordering --------------------

def order_for_dispatch(tasks: Sequence[Task]) -> List[Task]:
    """Sort candidate tasks the way the orchestrator/worker loops dispatch them.

    Order: priority descending (critical first), then due_at ascending with
    tasks that have no deadline sorted last, then created_at ascending (oldest
    first) as the final tie-breaker. A single helper so both node_run.py loops
    (and anything else picking the next task to run) agree on the same order.
    """
    def _key(t: Task):
        pr = coerce_priority(getattr(t, "priority", None))
        due = getattr(t, "due_at", None)
        due_key = (1, "") if due is None else (0, due.isoformat())
        created = getattr(t, "created_at", None)
        return (priority_sort_key(pr), due_key, created.isoformat() if created else "")

    return sorted(tasks, key=_key)


# -------------------- Activity log --------------------

def _tasks_path():
    from pathlib import Path
    return Path(TASKS_FILE)


@remote_state.hub_call("task:task_id")
def get_task_activity_log(task_id: UUID) -> list:
    """Return activity log entries for a task."""
    return _get_activity_log(_tasks_path(), str(task_id))


@remote_state.hub_call("task:task_id")
def append_task_activity_log(task_id: UUID, entry_type: str, message: str, **extra) -> None:
    """Append an activity log entry for a task."""
    entry = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "type": entry_type,
        "message": message,
        **extra,
    }
    _append_activity_log(_tasks_path(), str(task_id), entry)


@remote_state.hub_call("task:task_id")
def delete_task_activity_log(task_id: UUID) -> None:
    """Delete the activity log for a task."""
    _delete_activity_log(_tasks_path(), str(task_id))


# -------------------- Comments --------------------
#
# What a person writes on a task: a change to make, a thing to keep in mind.
# A comment is an entry of the task's activity log (type ``comment``), so the
# task page shows it in the same history as the results and the status
# changes, and the next run reads it (tasks.context.comments_section).

COMMENT_TYPE = "comment"
#: The longest comment kept, in characters.
MAX_COMMENT_CHARS = 20_000


def add_task_comment(task_id: UUID, text: str, *, author: str = "", author_id: str = "") -> dict:
    """Add a person's comment to a task and return its entry.

    Raises ``ValueError`` for an empty text. Not callable from a remote agent
    process: a comment is a person's word, written through the API.
    """
    body = str(text or "").strip()
    if not body:
        raise ValueError("A comment needs some text")
    entry = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "type": COMMENT_TYPE,
        "id": uuid4().hex,
        "message": body[:MAX_COMMENT_CHARS],
        "author": str(author or ""),
        "author_id": str(author_id or ""),
    }
    _append_activity_log(_tasks_path(), str(task_id), entry)
    notify_change("tasks", task_id=str(task_id))
    return entry


def delete_task_comment(task_id: UUID, comment_id: str) -> bool:
    """Delete one comment of a task. True when there was one."""
    removed = _delete_activity_entry(_tasks_path(), str(task_id), str(comment_id), COMMENT_TYPE)
    if removed:
        notify_change("tasks", task_id=str(task_id))
    return removed


def get_task_comments(task_id: UUID) -> list:
    """A task's comments, oldest first."""
    return [e for e in get_task_activity_log(task_id) if e.get("type") == COMMENT_TYPE]


# -------------------- Routing log --------------------

@remote_state.hub_call("workspace")
def get_routing_log(workspace: Optional[str] = None) -> list:
    """Return all orchestrator routing decisions, newest-first."""
    return _get_routing_log(workspace=workspace)


@remote_state.hub_call(("task:task_id", "workspace"))
def append_routing_log_entry(
    task_id: UUID,
    task_title: str,
    agent_id: str,
    reason: Optional[str],
    workspace: Optional[str],
) -> None:
    """Record a single orchestrator routing decision."""
    from uuid import uuid4
    entry = {
        "id": str(uuid4()),
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "task_id": str(task_id),
        "task_title": task_title,
        "agent_id": agent_id,
        "reason": reason or "",
        "workspace": workspace or "",
    }
    _append_routing_log(entry)


# -------------------- Task runs --------------------

@remote_state.hub_call("task:task_id")
def get_task_runs(task_id: UUID, *, include_subtasks: bool = False) -> list:
    """Return the agent runs for a task, oldest first.

    Two links lead from a task to its runs, and neither alone has them all:
    the session (``session.message_ids``, which ``task.session_id`` points
    at) holds the runs launched on it, while runs made beside it, the
    decomposer's passes and the outcome grader's records, only carry
    ``run.task_id``; a reset to todo also drops the session. Both are read
    and merged, so the list stays complete after ``assigned_agent_run_id``
    is cleared.

    ``include_subtasks`` adds the runs of every descendant, each marked with
    ``subtask`` ({id, key, title}), for a parent whose work happened there.
    """
    from managers import run_manager
    from common.session_service import get_context_by_id, load_contexts

    t = get_task(task_id)
    if not t:
        return []

    ctx = None
    if getattr(t, "session_id", None):
        ctx = get_context_by_id(str(t.session_id))
    if ctx is None:
        # No session_id on the task (or stale) — locate the session by task_id.
        for c in load_contexts():
            if c.get("task_id") == str(task_id):
                ctx = c
                break

    all_runs = run_manager.load_runs()
    runs_by_id = {r.get("run_id"): r for r in all_runs}

    runs: list = []
    seen: set = set()
    if ctx:
        for rid in ctx.get("message_ids") or []:
            if rid in runs_by_id and rid not in seen:
                seen.add(rid)
                runs.append(runs_by_id[rid])
    for r in all_runs:
        if r.get("task_id") == str(task_id) and r.get("run_id") not in seen:
            seen.add(r.get("run_id"))
            runs.append(r)

    if include_subtasks:
        for sub in _collect_descendants(t.id, list_tasks()):
            mark = {"id": str(sub.id), "key": sub.key, "title": sub.title}
            for r in get_task_runs(sub.id):
                if r.get("run_id") not in seen:
                    seen.add(r.get("run_id"))
                    runs.append({**r, "subtask": mark})

    def _when(r: dict) -> str:
        return str(r.get("started_at") or r.get("created_at") or "")
    return sorted(runs, key=_when)


# -------------------- Result --------------------

@remote_state.hub_call("task:task_id")
def get_task_results(task_id: UUID) -> list:
    """Return all result entries for a task (one per agent run)."""
    return _get_task_results(_tasks_path(), str(task_id))


@remote_state.hub_call("task:task_id")
def get_task_result(task_id: UUID) -> Optional[str]:
    """Return the latest result text for a task (backward-compat)."""
    return _get_task_result(_tasks_path(), str(task_id))


@remote_state.hub_call("task:task_id")
def get_task_result_files(task_id: UUID) -> list:
    """Return the files from the latest result entry."""
    return _get_task_result_files(_tasks_path(), str(task_id))


@remote_state.hub_call("task:task_id")
def set_task_result(
    task_id: UUID,
    result: str,
    files: Optional[list] = None,
    run_id: Optional[str] = None,
    agent_id: Optional[str] = None,
) -> None:
    """Upsert a result entry for a task, keyed by run_id."""
    _set_task_result(_tasks_path(), str(task_id), result, files=files, run_id=run_id, agent_id=agent_id)
    notify_change("tasks", task_id=str(task_id))


@remote_state.hub_call("task:task_id")
def delete_task_result_file(task_id: UUID) -> None:
    """Delete the result file for a task."""
    _delete_task_result(_tasks_path(), str(task_id))


# -------------------- Executor management --------------------
#
# assign_executor is the one write behind every assignment, whatever kind of
# executor a task gets: an agent, a flow, a team or a loop. assign_agent is
# kept as a thin kind="agent" wrapper over it — a dozen call sites across the
# codebase (the orchestrator's own tools, the retry/review cycle, the
# approval routes, teams/loops claiming a task, flow.launcher.trigger_flow...)
# call it directly with exactly this signature, and none of them need to
# change for a task to gain the other three kinds.

@remote_state.hub_call("task:task_id")
def assign_executor(
    task_id: UUID,
    executor: Executor | Dict[str, Any],
    params: Optional[Dict[str, Any]] = None,
    *,
    store: TaskStore = default_store,
    run_id: Optional[str] = None,
) -> Optional[Task]:
    """Hand the task to an executor: an agent, a flow, a team or a loop.

    - executor: an Executor, or an equivalent {"kind": ..., "id": ...} dict
    - params: arbitrary config for whatever runs it (an agent's launch params,
      a flow/team/loop's own params)
    - run_id: the run this assignment now points at (that kind's own run id —
      an agent run, a flow run, a team run or a loop run)

    Writes ``executor``; the store keeps ``assigned_agent_type`` in agreement
    with it on the next read (tasks.storage._sync_executor) so every caller
    written for the old, agent-only shape of a task keeps working.

    The agent's own ``default_outcome`` is NOT copied onto the task: it applies
    only when the task has ``use_agent_outcome`` on (tasks/outcome.py
    ``effective_outcome``).
    """
    if not isinstance(executor, Executor):
        executor = Executor.model_validate(executor)
    fields: Dict[str, Any] = {
        "executor": executor.model_dump(),
        "assigned_agent_params": params if params is not None else None,
        "assigned_agent_run_id": run_id,
    }
    # Capture the current status so rejection can restore it
    current = store.get(task_id)
    if current and current.pre_assignment_status is None:
        fields["pre_assignment_status"] = current.status
    updated = store.update(task_id, **fields)
    if updated:
        # Who now works on the task, in its activity (a relaunch of the same
        # executor, or one that claimed the task first, is not a new entry).
        name = executor.id if executor.kind == "agent" else f"{executor.kind}:{executor.id}"
        if current is not None and current.assigned_agent_type != name:
            append_task_activity_log(task_id, "agent_assigned", f"Agent assigned: {name}", agent=name)
        notify_change("tasks", task_id=str(task_id))
    return updated


@remote_state.hub_call("task:task_id")
def assign_agent(
    task_id: UUID,
    agent_type: str,
    params: Optional[Dict[str, Any]] = None,
    *,
    store: TaskStore = default_store,
    run_id: Optional[str] = None,
) -> Optional[Task]:
    """Assign an agent to the task (a thin kind="agent" wrapper over assign_executor).

    - agent_type: string identifier of the agent
    - params: arbitrary dict with agent configuration
    - run_id: optional external run identifier
    """
    return assign_executor(task_id, Executor(kind="agent", id=agent_type), params,
                            store=store, run_id=run_id)


@remote_state.hub_call("task:task_id")
def clear_agent(
    task_id: UUID,
    *,
    store: TaskStore = default_store,
) -> Optional[Task]:
    """Clear the task's executor assignment, of any kind."""
    fields: Dict[str, Any] = {
        "executor": None,
        "assigned_agent_type": None,
        "assigned_agent_params": None,
        "assigned_agent_run_id": None,
        "pre_assignment_status": None,
    }
    return store.update(task_id, **fields)


# Same function, named for a caller that is not thinking in agent terms.
clear_executor = clear_agent


__all__ = [
    "Task",
    "TaskStatus",
    "CreatedBy",
    "Actor",
    "IllegalTransition",
    "TaskStore",
    "order_for_dispatch",
    "create_task",
    "get_task",
    "validate_agent_version",
    "list_tasks",
    "update_task",
    "delete_task",
    "add_subtask",
    "stop_task",
    "block_task",
    "park_task_awaiting_approval",
    "resolve_budget_pause",
    "approve_tool_call",
    "consume_approved_call",
    "set_dependencies",
    "find_task_by_key",
    "get_subtasks",
    "promote_runnable_subtasks",
    "activate_parent_container",
    "finish_container_subtask",
    "pause_container",
    "resume_container",
    "PAUSE_MARKER",
    "create_sequence",
    "assign_executor",
    "assign_agent",
    "clear_agent",
    "clear_executor",
    "get_task_activity_log",
    "append_task_activity_log",
    "delete_task_activity_log",
    "add_task_comment",
    "delete_task_comment",
    "get_task_comments",
    "get_routing_log",
    "append_routing_log_entry",
    "get_task_runs",
    "get_task_results",
    "get_task_result",
    "get_task_result_files",
    "set_task_result",
    "delete_task_result_file",
]
