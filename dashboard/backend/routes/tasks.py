"""
Task-related API routes.
"""
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel
from typing import Any, Dict, List, Optional, Union
from uuid import UUID
import json
import threading
import mimetypes
from uuid import uuid4
from pathlib import Path

from tasks import service as tasks_service
from agents import registry
from flow import launcher as flow_launcher
from managers import run_manager
from agents import agent_launcher
from tasks import Actor, AgentState, CreatedBy, TaskStatus
from tasks.models import REVIEW_AGENTS
from workspace import create_workspace_folder, resolve_project_root, project_folder_name, resolve_task_project_name, task_folder
from workspace import get_workspace_metadata
from routes import task_decompose
from tasks.assign import assign_agent_to_task, assign_executor_to_task, person_takes_over, AssignError
from tasks.serialize import task_to_dict
from models import TaskCreate, TaskWorkspaceUpdate, AgentAssign, DecomposeRequest, TaskUpdate, TaskAnswer, TaskComment, TaskListItem, TaskDetail, TaskPage
from common.session_service import add_event_to_session
from common.paths import PROJECTS_FILE
from common import access, audit, identity
import logging

log = logging.getLogger(__name__)


router = APIRouter(prefix="/api/tasks", tags=["tasks"])


def _resolve_task_ref(ref: str) -> UUID:
    """Resolve a task reference — UUID string or Jira-style key — to a UUID."""
    s = str(ref).strip()
    try:
        return UUID(s)
    except ValueError:
        from tasks.keys import looks_like_key
        if looks_like_key(s):
            t = tasks_service.find_task_by_key(s)
            if t:
                return t.id
        raise HTTPException(status_code=400, detail=f"Unknown task reference: {ref}")




def _visible_tasks(request: Request, tasks: List) -> List:
    """Narrow a task list to the workspaces the caller can see.

    A request naming no workspace is otherwise open to any signed-in account
    (common/auth.py authorize()); this additionally filters to what the
    caller is a member of, a no-op outside ``multi`` mode. ``created_by_user``
    is informational only (docs/identity.md) and is never gated on here — the
    workspace is the unit of visibility, the same as everywhere else in
    common/access.py.
    """
    principal = identity.request_principal(request)
    visible = access.visible_workspaces(principal)
    if visible is None:
        return tasks
    return [t for t in tasks if access.can_see_workspace(principal, t.workspace)]


def _visible_task(task_id: UUID, request: Optional[Request]):
    """The task, 404 when there is none, 403 when the caller may not see its
    workspace (one that names none is default's,
    common/access.py)."""
    t = tasks_service.get_task(task_id)
    if not t:
        raise HTTPException(status_code=404, detail="Task not found")
    access.require_visible(identity.request_principal(request), t.workspace)
    return t


@router.get("", response_model=Union[List[TaskListItem], TaskPage])
async def list_tasks(request: Request, workspace: Optional[str] = None,
                     limit: Optional[int] = None, offset: Optional[int] = None):
    """The task list. With no ``limit``/``offset`` this is the full list, exactly
    as before; with either, it is one page: ``{items, total, limit, offset}``."""
    if limit is None and offset is None:
        all_tasks = tasks_service.list_tasks()
        if workspace:
            tasks = [t for t in all_tasks if (t.workspace or "").strip() == workspace]
        else:
            tasks = all_tasks
        tasks = _visible_tasks(request, tasks)
        return [task_to_dict(t) for t in tasks]

    page, total = tasks_service.list_tasks_page(workspace=workspace, limit=limit, offset=offset)
    # Paged in SQL, so filtering after the fact can only shrink the page, not
    # ``total`` — a caller who is not a member of every workspace in view may
    # see fewer items than ``total`` claims. See common/access.py.
    page = _visible_tasks(request, page)
    return {"items": [task_to_dict(t) for t in page], "total": total,
            "limit": limit, "offset": offset}


@router.post("")
async def create_task(task: TaskCreate):
    # Resolve or create workspace. Workspaces always live under
    # .agents_hub/workspaces/; any supplied value is reduced to its folder name.
    ws_path: Optional[str] = None
    requested_ws = task.workspace_name or task.workspace
    if requested_ws:
        try:
            ws_path = str(create_workspace_folder(Path(requested_ws).name))
        except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
            raise HTTPException(status_code=400, detail=f"Failed to resolve workspace '{requested_ws}': {e}")
    else:
        # Auto-create if none provided
        try:
            ws_path = str(create_workspace_folder())
        except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
            raise HTTPException(status_code=500, detail=f"Failed to auto-create workspace: {e}")

    # Store only the workspace folder name
    ws_name = Path(ws_path).name if ws_path else None

    # Resolve parent_id
    parent_uuid = None
    if task.parent_id:
        try:
            from uuid import UUID as _UUID
            parent_uuid = _UUID(task.parent_id)
        except ValueError:
            raise HTTPException(status_code=400, detail=f"Invalid parent_id: {task.parent_id}")

    # Resolve project folder name:
    # - Use explicit `project` field if provided
    # - Otherwise derive from the linked Project record (via project_id)
    project_name = (task.project or "").strip() or None
    if not project_name and task.project_id:
        try:
            from projects.storage import ProjectStore as _PS
            _pstore = _PS(path=PROJECTS_FILE)
            _proj = _pstore.get(task.project_id)
            if _proj:
                project_name = project_folder_name(_proj.name)
        except Exception:  # noqa: BLE001 - best-effort step, the request goes on without it
            log.debug("create_task: best-effort step failed", exc_info=True)

    # Ensure the project subfolder exists inside the workspace
    if project_name and ws_name:
        try:
            resolve_project_root(ws_name, project_name)
        except Exception:  # noqa: BLE001 - best-effort step, the request goes on without it
            log.debug("create_task: best-effort step failed", exc_info=True)

    # Resolve dependency references (UUIDs or task keys like "DEMO-12")
    depends_uuids = None
    if task.depends:
        depends_uuids = [_resolve_task_ref(d) for d in task.depends]

    # An outcome is validated and given its defaults here, like on its own
    # route (routes/outcomes.py), so a task never stores a rubric the grader
    # cannot use.
    outcome = _normalized_outcome(task.outcome)
    file_ids = _validated_file_ids(task.file_ids, ws_name)

    # Set project_id before creation so the Jira-style key uses the project prefix
    try:
        t = tasks_service.create_task(
            title=task.title,
            description=task.description,
            workspace=ws_name,
            project=project_name,
            project_id=task.project_id or None,
            should_decompose=task.should_decompose,
            parent_id=parent_uuid,
            depends=depends_uuids,
            due_at=task.due_at,
            # No agent is assigned at creation, so there is nothing yet to
            # validate the pin against (tasks_service.validate_agent_version
            # is a no-op without an agent id) — validation happens once an
            # agent is assigned, on the /assign and PATCH routes.
            agent_version=task.agent_version,
            outcome=outcome,
            use_agent_outcome=bool(task.use_agent_outcome),
            file_ids=file_ids,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    # Apply optional fields not in create signature
    extra = {}
    if task.priority:
        extra["priority"] = task.priority
    if extra:
        tasks_service.update_task(t.id, actor=Actor.user, **extra)
        t = tasks_service.get_task(t.id) or t

    # The "decompose" box on the create form starts the decomposer right away,
    # the same run the Decompose button on the task starts. The flag alone was
    # stored and never acted on.
    if task.should_decompose and t.created_by == CreatedBy.user:
        await decompose_task(t.id, DecomposeRequest(client_id=task.client_id,
                                                    channel=task.decompose_channel))
        t = tasks_service.get_task(t.id) or t

    return task_to_dict(t)


def _validated_file_ids(raw, workspace):
    """Workspace file ids for a task, de-duplicated in order; 400 when one is
    unknown, deleted, or belongs to another workspace than the task's."""
    if not raw:
        return []
    from files import service as files_service
    out: List[str] = []
    for fid in raw:
        fid = str(fid or "").strip()
        if not fid or fid in out:
            continue
        record = files_service.get_file(fid)
        if record is None:
            raise HTTPException(status_code=400, detail=f"Workspace file '{fid}' not found")
        if record["workspace"] != (workspace or ""):
            raise HTTPException(
                status_code=400,
                detail=f"Workspace file '{fid}' belongs to workspace '{record['workspace']}', "
                       f"not to this task's workspace")
        out.append(fid)
    return out


def _normalized_outcome(raw):
    """A task outcome in its stored shape (tasks/outcome.py), None to clear,
    400 when the grader could not use it."""
    if raw is None:
        return None
    from tasks.outcome import OutcomeError, normalize_outcome
    try:
        return normalize_outcome(raw)
    except OutcomeError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.get("/{task_id}", response_model=TaskDetail)
async def get_task(task_id: UUID, request: Request):
    t = tasks_service.get_task(task_id)
    if not t:
        raise HTTPException(status_code=404, detail="Task not found")
    access.require_visible(identity.request_principal(request), t.workspace)

    # Also fetch subtasks
    all_tasks = tasks_service.list_tasks()
    subtasks = [task_to_dict(st) for st in _visible_tasks(request, all_tasks)
                if st.parent_id == task_id]

    result = task_to_dict(t)
    result["subtasks"] = subtasks
    return result


@router.patch("/{task_id}")
async def update_task(task_id: UUID, update: TaskUpdate):
    t = tasks_service.get_task(task_id)
    if not t:
        raise HTTPException(status_code=404, detail="Task not found")

    fields = update.model_dump(exclude_unset=True)
    if "status" in fields:
        try:
            fields["status"] = TaskStatus(fields["status"])
        except ValueError:
            raise HTTPException(status_code=400, detail=f"Invalid status: {fields['status']}")
    # null clears the priority (the "No priority" choice).
    if "priority" in fields and fields["priority"] not in (None, "low", "medium", "high", "critical"):
        raise HTTPException(status_code=400, detail=f"Invalid priority: {fields['priority']}")
    if "depends" in fields and fields["depends"] is not None:
        fields["depends"] = [_resolve_task_ref(d) for d in fields["depends"]]
    if "agent_version" in fields:
        try:
            tasks_service.validate_agent_version(t.assigned_agent_type, fields["agent_version"])
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
    if "outcome" in fields:
        fields["outcome"] = _normalized_outcome(fields["outcome"])
    if "use_agent_outcome" in fields:
        fields["use_agent_outcome"] = bool(fields["use_agent_outcome"])
    if "file_ids" in fields:
        fields["file_ids"] = _validated_file_ids(fields["file_ids"], t.workspace)

    # If task is being moved back to an unassigned state, clear the assignment
    # and delete any pre-start run record (awaiting_approval or node-queued assigned).
    new_status = fields.get("status")
    if new_status in (TaskStatus.todo, TaskStatus.ready):
        from tasks import AgentState
        if t.agent_state == AgentState.pending_approval:
            tasks_service.clear_agent(task_id)
            run_manager.delete_awaiting_approval_run(str(task_id))
        elif t.agent_state == AgentState.assigned:
            tasks_service.clear_agent(task_id)
            run_manager.delete_assigned_run(str(task_id))

    try:
        updated = tasks_service.update_task(task_id, actor=Actor.user, **fields)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    if not updated:
        raise HTTPException(status_code=500, detail="Failed to update task")

    # Dependency changes may have re-blocked/released the task after the update
    return task_to_dict(tasks_service.get_task(task_id) or updated)


@router.delete("/{task_id}")
async def delete_task(task_id: UUID, cascade: bool = True):
    deleted = tasks_service.delete_task(task_id, cascade=cascade)
    if deleted == 0:
        raise HTTPException(status_code=404, detail="Task not found")
    return {"task_id": str(task_id), "deleted": deleted, "cascade": cascade}


@router.post("/{task_id}/stop")
async def stop_task(task_id: UUID):
    t = tasks_service.stop_task(task_id)
    if not t:
        raise HTTPException(status_code=404, detail="Task not found")
    return task_to_dict(t)


@router.post("/{task_id}/pause")
async def pause_container(task_id: UUID):
    """Pause a container task: stop the active subtask run and freeze dispatch."""
    t = tasks_service.get_task(task_id)
    if not t:
        raise HTTPException(status_code=404, detail="Task not found")
    if not tasks_service.get_subtasks(task_id):
        raise HTTPException(status_code=400, detail="Task has no subtasks — pause applies to container tasks")
    result = tasks_service.pause_container(task_id)
    return {"task": task_to_dict(tasks_service.get_task(task_id)), **result}


@router.post("/{task_id}/resume")
async def resume_container(task_id: UUID):
    """Resume a paused container: re-queue paused subtasks and restart dispatch."""
    t = tasks_service.get_task(task_id)
    if not t:
        raise HTTPException(status_code=404, detail="Task not found")
    if not tasks_service.get_subtasks(task_id):
        raise HTTPException(status_code=400, detail="Task has no subtasks — resume applies to container tasks")
    result = tasks_service.resume_container(task_id)
    return {"task": task_to_dict(tasks_service.get_task(task_id)), **result}


@router.post("/{task_id}/workspace")
async def set_task_workspace(task_id: UUID, payload: TaskWorkspaceUpdate):
    t = tasks_service.get_task(task_id)
    if not t:
        raise HTTPException(status_code=404, detail="Task not found")

    # Resolve name
    name: Optional[str] = None
    if payload.workspace_name:
        # ensure folder exists
        try:
            p = create_workspace_folder(payload.workspace_name)
            name = p.name
        except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
            raise HTTPException(status_code=400, detail=f"Failed to create workspace '{payload.workspace_name}': {e}")
    elif payload.workspace:
        try:
            name = Path(payload.workspace).name
            # create if missing
            _ = create_workspace_folder(name)
        except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
            raise HTTPException(status_code=400, detail=f"Invalid workspace '{payload.workspace}': {e}")
    else:
        # auto
        try:
            p = create_workspace_folder()
            name = p.name
        except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
            raise HTTPException(status_code=500, detail=f"Failed to auto-create workspace: {e}")

    updated = tasks_service.update_task(task_id, workspace=name)
    if not updated:
        raise HTTPException(status_code=500, detail="Failed to update task")
    return task_to_dict(updated)


@router.get("/{task_id}/workspace-files")
async def list_workspace_files(task_id: UUID, request: Request):
    from datetime import datetime, timezone
    # What is no run's work is never a file of the task: version control's
    # own files, caches, the hub's bookkeeping, saved tool outputs.
    from tasks.context import changed_files_under, is_work_file
    t = _visible_task(task_id, request)
    name = (t.workspace or '').strip()
    if not name:
        return {"files": []}

    run_id = getattr(t, "assigned_agent_run_id", None)
    if not run_id:
        return {"files": []}

    run = run_manager.get_run_by_id(str(run_id))
    run_status = (run or {}).get("status", "")

    # For completed runs, read the file list already stored in the result sidecar
    # (one saved before saved tool outputs were left out may still name them)
    if run_status in ("completed", "failed", "done"):
        stored = tasks_service.get_task_result_files(task_id)
        return {"files": [f for f in stored if is_work_file(f)]}

    # For still-running/pending runs, do a live filesystem scan
    raw_start = (run or {}).get("started_at")
    if not raw_start:
        return {"files": []}
    try:
        run_started_at = datetime.fromisoformat(raw_start)
        if run_started_at.tzinfo is None:
            run_started_at = run_started_at.replace(tzinfo=timezone.utc)
    except Exception:  # noqa: BLE001 - unreadable or unavailable input falls back to the default
        log.debug("list_workspace_files: falling back after a failure", exc_info=True)
        return {"files": []}

    project_name = (getattr(t, "project", None) or "").strip() or None
    root = task_folder(t) or resolve_project_root(name, project_name)
    try:
        return {"files": changed_files_under(root, run_started_at)}
    except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
        raise HTTPException(status_code=500, detail=str(e))


def _resolve_task_file(task_id: UUID, path: str, request: Optional[Request] = None) -> Path:
    """Resolve a workspace-relative file path within a task's project root.

    Task workspace files are listed relative to ``resolve_project_root`` (the
    workspace root, or its ``{project}`` subfolder when the task has a project),
    so file preview/raw access must resolve against the same root.
    """
    t = _visible_task(task_id, request)
    name = (t.workspace or "").strip()
    if not name:
        raise HTTPException(status_code=404, detail="Task has no workspace")

    project_name = resolve_task_project_name(t)
    project_root = resolve_project_root(name, project_name).resolve()

    rel_path = (path or "").strip()
    if not rel_path:
        raise HTTPException(status_code=400, detail="Query parameter 'path' is required")

    # A task with a copy of the repository of its own (tasks/branch.py) has
    # its files there. The copy is laid out as the project folder is, so a
    # file of a task whose copy was removed is looked for in the project's.
    for root in filter(None, (task_folder(t), project_root)):
        candidate = (root / rel_path).resolve()
        try:
            candidate.relative_to(root)
        except ValueError:
            raise HTTPException(status_code=400, detail="Invalid file path")
        if candidate.exists() and candidate.is_file():
            return candidate
    raise HTTPException(status_code=404, detail="File not found")


@router.get("/{task_id}/file-content")
async def get_task_file_content(task_id: UUID, path: str, request: Request):
    """Return a preview of a file produced/modified by a task."""
    from routes.workspaces import _extract_pdf_preview

    candidate = _resolve_task_file(task_id, path, request)
    is_pdf = candidate.suffix.lower() == ".pdf"
    max_bytes = 5_000_000 if is_pdf else 256_000
    try:
        size = candidate.stat().st_size
        if size > max_bytes:
            raise HTTPException(
                status_code=413,
                detail=f"File is too large to preview ({size} bytes). Limit is {max_bytes} bytes.",
            )
        if is_pdf:
            content = _extract_pdf_preview(candidate)
        else:
            content = candidate.read_text(encoding="utf-8", errors="replace")
        return {
            "path": (path or "").strip(),
            "size": size,
            "content": content,
            "is_pdf": is_pdf,
        }
    except HTTPException:
        raise
    except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/{task_id}/file-raw")
async def get_task_file_raw(task_id: UUID, path: str, request: Request):
    """Serve a task file's raw bytes (e.g. for in-browser PDF rendering)."""
    candidate = _resolve_task_file(task_id, path, request)
    media_type = mimetypes.guess_type(candidate.name)[0] or "application/octet-stream"
    return FileResponse(
        str(candidate),
        media_type=media_type,
        headers={"Content-Disposition": f'inline; filename="{candidate.name}"'},
    )


def _comment_author(request: Optional[Request]) -> Dict[str, str]:
    """Who a comment is from: the signed-in account's name and id. The one
    operator of a hub without accounts has no name to show, so none is
    recorded and the page says "you"."""
    principal = identity.request_principal(request)
    if principal is None or getattr(principal, "kind", "") != "user":
        return {"author": "", "author_id": str(getattr(principal, "id", "") or "")}
    name = ""
    try:
        user = identity.get_user(principal.id) or {}
        name = str(user.get("display_name") or "")
    except Exception:  # noqa: BLE001 - the login names the author when the account cannot be read
        log.debug("comment author lookup failed", exc_info=True)
    return {"author": name or principal.username, "author_id": principal.id}


@router.post("/{task_id}/comments")
async def add_task_comment(task_id: UUID, payload: TaskComment, request: Request):
    """Add a person's comment to a task.

    It shows in the task's history, and the next run on the task reads it
    (tasks.context.comments_section). A run going on now does not: that one
    is talked to from its live output (docs/steering.md).
    """
    _visible_task(task_id, request)
    try:
        entry = tasks_service.add_task_comment(task_id, payload.text, **_comment_author(request))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"comment": entry}


@router.delete("/{task_id}/comments/{comment_id}")
async def delete_task_comment(task_id: UUID, comment_id: str, request: Request):
    """Delete a comment: its author, or an admin."""
    _visible_task(task_id, request)
    principal = identity.request_principal(request)
    comment = next((c for c in tasks_service.get_task_comments(task_id)
                    if str(c.get("id") or "") == comment_id), None)
    if comment is None:
        raise HTTPException(status_code=404, detail="Comment not found")
    author_id = str(comment.get("author_id") or "")
    own = not author_id or author_id == str(getattr(principal, "id", "") or "")
    if not own and not getattr(principal, "is_admin", False):
        raise HTTPException(status_code=403, detail="Only its author or an admin deletes a comment")
    tasks_service.delete_task_comment(task_id, comment_id)
    return {"deleted": True}


@router.post("/{task_id}/assign")
async def assign_agent(task_id: UUID, assign: AgentAssign, request: Request):
    """Assign an executor to a task and start it.

    ``comment`` is what the person wants done or changed: it is saved on the
    task first, so the run that starts reads it with the task's other
    comments, and taken back if the assignment is refused.

    The policy and the launch live in :func:`tasks.assign.assign_executor_to_task`
    (an agent's own path, :func:`tasks.assign.assign_agent_to_task`, is
    unchanged), so the terminal client assigns on exactly the same terms;
    this maps its refusals onto HTTP. The body may name an executor
    explicitly (``{"executor": {"kind": ..., "id": ...}, "params": {...}}``,
    any of the four kinds) or, for backward compatibility, just an
    ``agent_id`` as before — the two original callers of this route (the
    dashboard, the terminal client) still send exactly that.
    """
    comment_id = None
    if (assign.comment or "").strip() and tasks_service.get_task(task_id):
        comment_id = tasks_service.add_task_comment(
            task_id, assign.comment, **_comment_author(request))["id"]
    try:
        person_takes_over(task_id)
        if assign.executor is not None:
            return assign_executor_to_task(
                task_id,
                assign.executor.model_dump(),
                assign.params,
                task_to_dict=task_to_dict,
            )
        if not assign.agent_id:
            raise HTTPException(status_code=400, detail="agent_id or executor is required")
        return assign_agent_to_task(
            task_id,
            assign.agent_id,
            assign.params,
            task_to_dict=task_to_dict,
        )
    except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
        # Nothing started, so the comment written for this run is not kept:
        # the person still has it in the form and sends it again.
        if comment_id:
            tasks_service.delete_task_comment(task_id, comment_id)
        if isinstance(e, AssignError):
            raise HTTPException(status_code=e.status, detail=e.detail)
        if isinstance(e, HTTPException):
            raise
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/{task_id}/approve-assignment")
async def approve_assignment(task_id: UUID):
    """Approve a pending assignment and start the agent run."""
    t = tasks_service.get_task(task_id)
    if not t:
        raise HTTPException(status_code=404, detail="Task not found")
    if t.status == TaskStatus.stopped:
        raise HTTPException(status_code=400, detail="Task is stopped and cannot be assigned")
    if t.agent_state != AgentState.pending_approval:
        raise HTTPException(status_code=400, detail="Task is not awaiting assignment approval")
    if not t.assigned_agent_type:
        raise HTTPException(status_code=400, detail="No agent assigned to this task")

    try:
        ws_name = str(getattr(t, "workspace", "") or "default")
        execution_mode = get_workspace_metadata(ws_name).get("orchestrator", {}).get("execution_mode", "subprocess")

        if execution_mode == "node":
            session_id = getattr(t, "session_id", None) or None
            if not session_id:
                try:
                    from common.session_service import get_or_create_task_session
                    session_id = get_or_create_task_session(title=t.title, workspace=t.workspace, task_id=str(task_id))
                    tasks_service.update_task(task_id, session_id=session_id)
                except Exception:  # noqa: BLE001 - unreadable or unavailable input falls back to the default
                    log.debug("approve_assignment: falling back after a failure", exc_info=True)
                    session_id = None
            run_id = str(uuid4())
            run_manager.upsert_run({
                "run_id": run_id,
                "task_id": str(task_id),
                "agent_id": t.assigned_agent_type,
                "status": "assigned",
                "session_type": "task",
                "session_id": session_id,
                "created_at": run_manager.utc_now_iso(),
                "started_at": None,
                "finished_at": None,
                "pid": None,
                "exit_code": None,
                "error": None,
            })
            tasks_service.assign_agent(task_id, t.assigned_agent_type, t.assigned_agent_params, run_id=run_id)
            tasks_service.update_task(task_id, status=TaskStatus.ready)
        else:
            # start_run creates/reuses a session and returns (run_id, session_id)
            run_id, session_id = agent_launcher.start_run(str(task_id), t.assigned_agent_type, t.assigned_agent_params)
            tasks_service.assign_agent(task_id, t.assigned_agent_type, t.assigned_agent_params, run_id=run_id)
            tasks_service.update_task(task_id, status=TaskStatus.in_progress)
        if session_id:
            try:
                add_event_to_session(session_id, {
                    "type": "approved",
                    "agent_id": t.assigned_agent_type,
                    "timestamp": run_manager.utc_now_iso(),
                    "description": f"Assignment of {t.assigned_agent_type} approved by user",
                })
            except Exception:  # noqa: BLE001 - best-effort step, the request goes on without it
                log.debug("approve_assignment: best-effort step failed", exc_info=True)

        # Post-approval orchestrator hooks based on workspace settings.
        try:
            ws_name = str(getattr(t, "workspace", "") or "default")
            orch_settings = get_workspace_metadata(ws_name).get("orchestrator", {})
            wait_for_completion = orch_settings.get("wait_for_completion", False)
            followup_mode = orch_settings.get("followup_mode", "single")

            if wait_for_completion:
                # Spawn a monitor orchestrator that polls until the worker finishes.
                monitor_desc = (
                    f"[MONITOR] Task ID: {task_id}\n"
                    f"Task: {t.title}\n\n"
                    f"Agent '{t.assigned_agent_type}' was approved by the user and is now running. "
                    f"Skip Steps 1-3. Go directly to Step 4: use wait_for_agent_tool with task id {task_id}, "
                    f"then get_agent_status_tool, and repeat until done. Then summarise."
                )
                agent_launcher.start_run(
                    str(task_id),
                    "orchestrator",
                    {"description": monitor_desc},
                )
            elif followup_mode == "continuous" and session_id:
                # Register a continuation so the orchestrator re-fires after the
                # worker finishes — same mechanism used by live+continuous mode.
                from common.session_service import register_continuation
                register_continuation(
                    session_id=session_id,
                    task_id=str(task_id),
                    workspace=ws_name,
                    run_id=run_id,
                )
        except Exception:  # noqa: BLE001 - best-effort step, the request goes on without it
            log.debug("approve_assignment: best-effort step failed", exc_info=True)

        updated = tasks_service.get_task(task_id)
        return {"task": task_to_dict(updated), "run_id": run_id, "pending_approval": False,}
    except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/{task_id}/reject-assignment")
async def reject_assignment(task_id: UUID):
    """Reject a pending assignment, clearing the agent assignment."""
    t = tasks_service.get_task(task_id)
    if not t:
        raise HTTPException(status_code=404, detail="Task not found")
    if t.agent_state != AgentState.pending_approval:
        raise HTTPException(status_code=400, detail="Task is not awaiting assignment approval")

    # Record rejection event in session if one exists
    session_id = getattr(t, "session_id", None)
    if session_id:
        try:
            add_event_to_session(session_id, {
                "type": "rejected",
                "agent_id": t.assigned_agent_type,
                "timestamp": run_manager.utc_now_iso(),
                "description": f"Assignment of {t.assigned_agent_type} rejected by user",
            })
        except Exception:  # noqa: BLE001 - best-effort step, the request goes on without it
            log.debug("reject_assignment: best-effort step failed", exc_info=True)

    # Determine the status to restore: go back to the pre-assignment status if
    # it was a finished state, otherwise fall back to todo.
    _FINISHED_STATUSES = {TaskStatus.resolved, TaskStatus.reviewing, TaskStatus.reviewed, TaskStatus.done}
    restore_status = t.pre_assignment_status if t.pre_assignment_status in _FINISHED_STATUSES else TaskStatus.todo

    # Clear pending assignment, delete the awaiting_approval run record, and restore status.
    tasks_service.clear_agent(task_id)
    run_manager.delete_awaiting_approval_run(str(task_id))
    latest = tasks_service.get_task(task_id)
    if latest and latest.status != TaskStatus.stopped:
        tasks_service.update_task(task_id, status=restore_status)
    updated = tasks_service.get_task(task_id)
    return {"task": task_to_dict(updated)}


@router.post("/{task_id}/stop-agent")
async def stop_agent(task_id: UUID):
    stopped = run_manager.stop_run(str(task_id))
    # If there is no active run (e.g. pending manual assignment), treat stop as
    # task-level stop to prevent further orchestrator assignment attempts.
    if not stopped:
        tasks_service.clear_agent(task_id)
        tasks_service.stop_task(task_id)
    return {"stopped": True}


@router.post("/{task_id}/answer")
async def answer_task(task_id: UUID, payload: TaskAnswer):
    """Answer a task that is paused in the awaiting_input state and resume it.

    The agent that asked is re-run with a resume instruction that carries the
    question and the user's answer; ``build_task_instruction`` additionally folds
    in the prior run output (the question), so the agent continues with full
    context. Clears the pending question and moves the task back to in_progress.
    """
    t = tasks_service.get_task(task_id)
    if not t:
        raise HTTPException(status_code=404, detail="Task not found")
    if t.status != TaskStatus.awaiting_input:
        raise HTTPException(status_code=400, detail="Task is not awaiting input")

    pending = getattr(t, "pending_question", None) or {}

    # A flow parked on a human_interrupt node is *resumed*, not re-run: the flow
    # process comes back at its checkpoint with the answer written into flow
    # state. There is no agent to re-run here, because no agent asked — the
    # graph did. Everything below is the agent path and is untouched.
    if (pending.get("agent_id") or "") == flow_launcher.INTERRUPT_AGENT_ID:
        answer = (payload.answer or "").strip()
        if not answer:
            raise HTTPException(status_code=400, detail="Answer must not be empty")
        node_run = run_manager.get_run_by_id(str(pending.get("run_id") or "")) or {}
        flow_run_id = str(node_run.get("flow_run_id") or "")
        try:
            resumed = flow_launcher.resume_flow_run(flow_run_id, answer)
        except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
            raise HTTPException(status_code=400, detail=str(e))
        return {"task": task_to_dict(tasks_service.get_task(task_id)), **resumed}

    agent_id = pending.get("agent_id") or t.assigned_agent_type
    if not agent_id:
        raise HTTPException(status_code=400, detail="No agent recorded for this task to resume")
    if not registry.get_agent(agent_id):
        raise HTTPException(status_code=404, detail=f"Agent '{agent_id}' not found")

    question = str(pending.get("question") or "").strip()
    answer = (payload.answer or "").strip()
    if not answer:
        raise HTTPException(status_code=400, detail="Answer must not be empty")

    resume_desc = (
        f'You previously paused this task to ask the user:\n"{question}"\n\n'
        f'The user answered:\n"{answer}"\n\n'
        "Continue the task using this answer. Do not ask the same question again."
    )
    params = {"description": resume_desc}

    # An imported agent that declares a resume endpoint is *continued* rather
    # than re-run. The difference matters for anything holding state between the
    # question and the answer — a graph suspended on a checkpointer comes back
    # to where it stopped, while a fresh run with the answer in its prompt is a
    # different execution that merely reads the same way. Every other agent
    # keeps nothing between runs, so replaying the conversation is the resume,
    # and that path is untouched.
    spec = registry.get_agent(agent_id)
    paused_run = str(pending.get("run_id") or "")
    if spec is not None and spec.is_remote() and (spec.remote or {}).get("resume_path") and paused_run:
        params = {
            "description": f'The user answered: "{answer}"',
            "resume": {
                "run_id": paused_run,
                "value": answer,
                "key": str(pending.get("key") or ""),
            },
        }

    try:
        run_id, session_id = agent_launcher.start_run(str(task_id), agent_id, params)
        tasks_service.assign_agent(task_id, agent_id, params, run_id=run_id)
        tasks_service.update_task(task_id, status=TaskStatus.in_progress, pending_question=None)
        # The task resumes under a fresh run; re-point any run-bound session
        # continuation at it so it still fires when the resumed run finishes.
        try:
            from common.session_service import rebind_continuations_to_run
            rebind_continuations_to_run(str(task_id), run_id)
        except Exception:  # noqa: BLE001 - best-effort step, the request goes on without it
            log.debug("answer_task: best-effort step failed", exc_info=True)
        if session_id:
            try:
                add_event_to_session(session_id, {
                    "type": "user_answer",
                    "agent_id": agent_id,
                    "timestamp": run_manager.utc_now_iso(),
                    "description": f"User answered: {answer}",
                })
            except Exception:  # noqa: BLE001 - best-effort step, the request goes on without it
                log.debug("answer_task: best-effort step failed", exc_info=True)
        updated = tasks_service.get_task(task_id)
        return {"task": task_to_dict(updated), "run_id": run_id}
    except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
        raise HTTPException(status_code=500, detail=str(e))


class TaskApproval(BaseModel):
    """The operator's decision on a tool call a task is parked on.

    Lives here rather than in dashboard/backend/models.py because it is the only
    route that speaks it, and a request body of two fields does not earn a place
    in the shared model module.
    """
    approved: bool = True
    note: str = ""
    # Only for a run parked at its money cap (pending kind "budget"): the new
    # cap in USD, which must exceed what the task has already spent.
    budget_usd: Optional[float] = None
    # With an approval: also switch the task's auto mode on, so the rest of
    # its calls run without stopping here again ("approve and stop asking").
    auto_approve: bool = False


class TaskAutoApprove(BaseModel):
    """The task's auto mode switch (common/auto_mode.py)."""
    on: bool = True


def _set_task_auto_approve(request: Request, task: Any, on: bool) -> None:
    """Switch a task's auto mode, as the person of ``request``. Refused with
    403 where the workspace's admin turned auto mode off. Audited."""
    if on:
        try:
            from workspace import get_workspace_metadata
            ws = str(getattr(task, "workspace", "") or "")
            settings = (get_workspace_metadata(ws).get("settings") or {}) if ws else {}
        except Exception:  # noqa: BLE001 - unreadable settings refuse auto mode, they never grant it
            log.debug("auto mode: workspace settings unreadable", exc_info=True)
            settings = {"allow_auto_approve": False}
        if settings.get("allow_auto_approve") is False:
            raise HTTPException(status_code=403, detail="Auto mode is turned off in this workspace")
    if bool(getattr(task, "auto_approve", False)) == bool(on):
        return
    tasks_service.update_task(task.id, auto_approve=bool(on))
    try:
        tasks_service.append_task_activity_log(
            task.id, "auto_mode_on" if on else "auto_mode_off",
            "Auto mode on: tool calls run without asking" if on else "Auto mode off")
    except Exception:  # noqa: BLE001 - the activity entry is a courtesy
        log.debug("auto mode: activity log failed", exc_info=True)
    audit.record(
        "task.auto_approve", principal=identity.request_principal(request), object_type="task",
        object_id=str(task.id), ip=identity.client_ip(request),
        workspace=getattr(task, "workspace", None), details={"on": bool(on)},
    )


@router.put("/{task_id}/auto-approve")
async def set_task_auto_approve(request: Request, task_id: UUID, payload: TaskAutoApprove):
    """Switch a task's auto mode on or off.

    While it is on, a tool call that would park the task for a person's
    approval runs instead (agents/hooks.py), for this task and its subtasks.
    A call a rule denies stays denied, and a run at its money cap still
    pauses. A run already going reads the switch at its next gated call.
    """
    t = tasks_service.get_task(task_id)
    if not t:
        raise HTTPException(status_code=404, detail="Task not found")
    access.require_visible(identity.request_principal(request), t.workspace)
    _set_task_auto_approve(request, t, payload.on)
    return {"task": task_to_dict(tasks_service.get_task(task_id))}


@router.post("/{task_id}/approve")
async def approve_task_call(request: Request, task_id: UUID, payload: TaskApproval):
    """Approve or deny the tool call a task is parked on, and resume it.

    Mirrors ``/answer``: the agent that stopped is re-run with a resume
    instruction, the session continuation is re-pointed at the new run, and the
    decision is recorded on the session. The difference is what approval *does*
    to the next run: the approved call is recorded on the task by fingerprint
    (tool + arguments), and the gate spends that entry when the agent repeats
    exactly that call. Telling the agent it may proceed is not enough on its
    own — the gate would stop it again — and an approval that covered the whole
    tool would let the resumed run do more than the operator agreed to.
    """
    t = tasks_service.get_task(task_id)
    if not t:
        raise HTTPException(status_code=404, detail="Task not found")
    if t.status != TaskStatus.awaiting_approval:
        raise HTTPException(status_code=400, detail="Task is not awaiting approval")

    pending = getattr(t, "pending_approval", None) or {}
    agent_id = pending.get("agent_id") or t.assigned_agent_type
    # A run parked at its money cap: stopping it needs no agent, so this is
    # answered before the agent checks below (the approving branch makes them).
    if str(pending.get("kind") or "") == "budget":
        return _answer_budget_pause(request, task_id, t, pending, agent_id or "", payload)
    if not agent_id:
        raise HTTPException(status_code=400, detail="No agent recorded for this task to resume")
    if not registry.get_agent(agent_id):
        raise HTTPException(status_code=404, detail=f"Agent '{agent_id}' not found")

    tool = str(pending.get("tool") or "")
    note = (payload.note or "").strip()
    call_text = json.dumps(pending.get("input"), ensure_ascii=False, default=str)

    fingerprint = ""
    if payload.approved:
        from tools.approval import call_fingerprint
        fingerprint = str(pending.get("fingerprint") or "") or call_fingerprint(tool, pending.get("input"))
        resume_desc = (
            f"You stopped this task to ask for approval to call `{tool}` with:\n{call_text}\n\n"
            "The user approved it. Make that exact call now, with the same "
            "arguments, then continue the task."
            + (f'\nThe user added: "{note}"' if note else "")
        )
    else:
        resume_desc = (
            f"You stopped this task to ask for approval to call `{tool}` with:\n{call_text}\n\n"
            "The user refused it"
            + (f' and said: "{note}"' if note else "")
            + ". Do not make that call. Continue the task another way, or explain "
            "why it cannot be finished without it and stop."
        )

    # "Approve and stop asking": the switch goes on before the resumed run
    # starts, so its next gated call already finds it.
    if payload.approved and payload.auto_approve:
        _set_task_auto_approve(request, t, True)

    params = {"description": resume_desc}
    try:
        run_id, session_id = agent_launcher.start_run(str(task_id), agent_id, params)
        # Only once the resumed run exists: an approval recorded for a launch
        # that failed would sit on the task waiting to be spent by some later run.
        if payload.approved:
            tasks_service.approve_tool_call(task_id, tool, fingerprint, note=note)
        tasks_service.assign_agent(task_id, agent_id, params, run_id=run_id)
        # A reviewer that parked on its list of commands goes back to
        # reviewing, as assigning it does (tasks/assign.py): its verdict is a
        # move out of reviewing, which an agent cannot make from in_progress.
        resumed = TaskStatus.reviewing if agent_id in REVIEW_AGENTS else TaskStatus.in_progress
        tasks_service.update_task(task_id, status=resumed, pending_approval=None)
        # Audit trail (common/audit.py): the operator's decision on the call,
        # by fingerprint when it was approved (that is what the gate spends),
        # by tool name alone when it was refused (there is nothing to spend).
        audit.record(
            "tool.approve" if payload.approved else "tool.reject",
            principal=identity.request_principal(request), object_type="task",
            object_id=str(task_id), ip=identity.client_ip(request),
            details={"tool": tool, "fingerprint": fingerprint, "note": note},
        )
        # The task resumes under a fresh run; re-point any run-bound session
        # continuation at it so it still fires when the resumed run finishes.
        try:
            from common.session_service import rebind_continuations_to_run
            rebind_continuations_to_run(str(task_id), run_id)
        except Exception:  # noqa: BLE001 - best-effort step, the request goes on without it
            log.debug("approve_task_call: best-effort step failed", exc_info=True)
        if session_id:
            try:
                add_event_to_session(session_id, {
                    "type": "tool_approval",
                    "agent_id": agent_id,
                    "timestamp": run_manager.utc_now_iso(),
                    "description": (
                        f"User {'approved' if payload.approved else 'denied'} the call to {tool}"
                        + (f": {note}" if note else "")
                    ),
                })
            except Exception:  # noqa: BLE001 - best-effort step, the request goes on without it
                log.debug("approve_task_call: best-effort step failed", exc_info=True)
        updated = tasks_service.get_task(task_id)
        return {"task": task_to_dict(updated), "run_id": run_id, "approved": payload.approved}
    except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
        raise HTTPException(status_code=500, detail=str(e))


def _answer_budget_pause(request: Request, task_id: UUID, t: Any, pending: Dict[str, Any],
                         agent_id: str, payload: TaskApproval) -> Dict[str, Any]:
    """The approve route's answer for a run parked at its money cap.

    There is no call to approve here, so nothing goes through
    ``approve_tool_call``: approving means a new, higher cap stored on the task
    (the launcher hands it to the resumed run, which also starts from the
    task's spend so far, see common/run_budget.py); refusing ends the task
    blocked with "stopped at budget cap" instead of resuming it.
    """
    spent = float(pending.get("spent_usd") or 0.0)
    note = (payload.note or "").strip()
    principal = identity.request_principal(request)
    ip = identity.client_ip(request)

    if not payload.approved:
        tasks_service.resolve_budget_pause(task_id, approved=False)
        audit.record("budget.stop", principal=principal, object_type="task",
                     object_id=str(task_id), ip=ip, workspace=getattr(t, "workspace", None),
                     details={"spent_usd": spent, "limit_usd": pending.get("limit_usd"), "note": note})
        return {"task": task_to_dict(tasks_service.get_task(task_id)), "run_id": None, "approved": False}

    new_cap = payload.budget_usd
    if new_cap is None or float(new_cap) <= spent:
        raise HTTPException(
            status_code=400,
            detail=f"budget_usd must be greater than what the task already spent (${spent:.2f})",
        )
    if not agent_id:
        raise HTTPException(status_code=400, detail="No agent recorded for this task to resume")
    if not registry.get_agent(agent_id):
        raise HTTPException(status_code=404, detail=f"Agent '{agent_id}' not found")
    new_cap = float(new_cap)
    tasks_service.resolve_budget_pause(task_id, approved=True, budget_usd=new_cap)
    resume_desc = (
        "Your task was paused because it reached its money cap; the operator raised it "
        f"to ${new_cap:.2f}. Continue the task from where you stopped."
        + (f'\nThe operator added: "{note}"' if note else "")
    )
    params = {"description": resume_desc}
    try:
        run_id, session_id = agent_launcher.start_run(str(task_id), agent_id, params)
    except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
        raise HTTPException(status_code=500, detail=str(e))
    tasks_service.assign_agent(task_id, agent_id, params, run_id=run_id)
    tasks_service.update_task(task_id, status=TaskStatus.in_progress, pending_approval=None)
    audit.record("budget.raise", principal=principal, object_type="task",
                 object_id=str(task_id), ip=ip, workspace=getattr(t, "workspace", None),
                 details={"spent_usd": spent, "limit_usd": pending.get("limit_usd"),
                          "budget_usd": new_cap, "note": note})
    try:
        from common.session_service import rebind_continuations_to_run
        rebind_continuations_to_run(str(task_id), run_id)
    except Exception:  # noqa: BLE001 - best-effort step, the request goes on without it
        log.debug("_answer_budget_pause: best-effort step failed", exc_info=True)
    if session_id:
        try:
            add_event_to_session(session_id, {
                "type": "budget_raise",
                "agent_id": agent_id,
                "timestamp": run_manager.utc_now_iso(),
                "description": f"Money cap raised to ${new_cap:.2f}" + (f": {note}" if note else ""),
            })
        except Exception:  # noqa: BLE001 - best-effort step, the request goes on without it
            log.debug("_answer_budget_pause: best-effort step failed", exc_info=True)
    return {"task": task_to_dict(tasks_service.get_task(task_id)), "run_id": run_id, "approved": True}


@router.get("/{task_id}/agent-status")
async def get_agent_status(task_id: UUID, request: Request):
    task = tasks_service.get_task(task_id)
    if task:
        access.require_visible(identity.request_principal(request), task.workspace)
    run_id = str(getattr(task, "assigned_agent_run_id", None) or "") if task else ""
    status = run_manager.get_status(str(task_id), run_id=run_id or None)
    # print(f"Fetched status for task {task_id}: {status}, current agent state: {task.agent_state if task else 'N/A'}")
    
    # Synchronize task status with agent state
    if task and status:
        run_status = status.get("status")
        if run_status in ("completed", "done", "finished"):
            if task.status != TaskStatus.done:
                tasks_service.update_task(task_id, status=TaskStatus.done)
        elif run_status in ("stopped", "stop"):
            pass
        elif run_status in ("failed", "error"):
            if task.status not in (TaskStatus.blocked, TaskStatus.stopped):
                tasks_service.update_task(task_id, status=TaskStatus.blocked, blocked_reason=f"Agent execution {run_status}")
    
    return status


@router.get("/{task_id}/execution-log")
async def get_task_execution_log(task_id: UUID, request: Request):
    _visible_task(task_id, request)
    # Every run of the task and of its subtasks (tasks.service.get_task_runs),
    # oldest first: the decomposer, the work, the grader, and for a parent
    # whose agent works through its subtasks, the work done there.
    runs = tasks_service.get_task_runs(task_id, include_subtasks=True)
    entries = []
    for r in runs:
        tokens = (r.get("process") or {}).get("token_usage") or {}
        entries.append({
            "subtask": r.get("subtask"),
            "run_id": r.get("run_id"),
            "agent_id": r.get("agent_id"),
            "status": r.get("status"),
            "channel": r.get("channel"),
            "started_at": r.get("started_at"),
            "finished_at": r.get("finished_at"),
            "model": r.get("model"),
            "error": r.get("error"),
            "inbound_tokens": int(tokens.get("inbound_tokens") or 0),
            "outbound_tokens": int(tokens.get("outbound_tokens") or 0),
            "total_tokens": int(tokens.get("total_tokens") or 0),
        })
    return {"entries": entries}


@router.get("/{task_id}/activity-log")
async def get_task_activity_log(task_id: UUID, request: Request):
    _visible_task(task_id, request)
    log = tasks_service.get_task_activity_log(task_id)
    return {"activity_log": log}


@router.get("/{task_id}/result")
async def get_task_result(task_id: UUID, request: Request):
    from tasks import file_changes
    from tasks.context import is_work_file
    _visible_task(task_id, request)
    # What is no run's work is not a file of a result: version control's own
    # files (a run that commits rewrites .git), caches, saved tool outputs.
    # A result saved before they were left out may name them.
    results = [{**e, "files": [f for f in (e.get("files") or []) if is_work_file(f)]}
               for e in tasks_service.get_task_results(task_id)]
    # Backward-compat: expose the latest result at top level
    latest = results[-1] if results else {}
    # Every file any run changed, not the latest run's alone: a retry that
    # changed nothing must not hide what the first attempt made.
    files: list = []
    for e in results:
        for f in (e.get("files") or []):
            if f not in files:
                files.append(f)
    subtasks = sorted(tasks_service.get_subtasks(task_id), key=lambda s: (
        s.order if s.order is not None else 1_000_000, str(s.created_at or "")))
    # Saved results by run, the task's and its subtasks'; a subtask's files
    # join the list, since a parent's work may have happened there.
    stored: dict = {}
    for owner, mark in [(task_id, None)] + [
            (s.id, {"id": str(s.id), "key": s.key, "title": s.title}) for s in subtasks]:
        entries = [{**e, "files": [f for f in (e.get("files") or []) if is_work_file(f)]}
                   for e in tasks_service.get_task_results(owner)]
        for e in entries:
            stored[str(e.get("run_id") or id(e))] = {**e, "subtask": mark} if mark else dict(e)
        if mark:
            for e in entries:
                for f in (e.get("files") or []):
                    if f not in files:
                        files.append(f)
    # One entry per run of the task and of its subtasks, so every agent that
    # worked on it is listed: the run's saved result, or its own answer when
    # it saved none (the decomposer's passes, the outcome grader). Saved
    # results whose run is gone follow.
    listed = []
    for r in tasks_service.get_task_runs(task_id, include_subtasks=True):
        rid = str(r.get("run_id") or "")
        entry = stored.pop(rid, None)
        if entry is None:
            text = str(r.get("output") or "").strip()
            if not text:
                continue
            entry = {"task_id": str(task_id), "run_id": rid, "agent_id": r.get("agent_id"),
                     "result": text, "files": [],
                     "updated_at": r.get("finished_at") or r.get("started_at")}
            if r.get("subtask"):
                entry["subtask"] = r["subtask"]
        entry["status"] = r.get("status")
        entry["started_at"] = r.get("started_at")
        # What the run's file tools recorded of each file it changed (lines
        # added and removed; the diffs are read by file, /file-diff). A file
        # they removed is here alone: the list of files is of those on disk.
        entry["changes"] = file_changes.summary(file_changes.recorded(rid), entry.get("files") or [])
        listed.append(entry)
    listed.extend(stored.values())
    return {
        "results": sorted(listed, key=lambda e: str(e.get("started_at") or e.get("updated_at") or "")),
        "result": latest.get("result"),
        "files": files,
    }


@router.get("/{task_id}/file-diff")
async def get_task_file_diff(task_id: UUID, request: Request, path: str, run_id: Optional[str] = None):
    """The recorded edits of one file by the task's runs (and its subtasks'),
    oldest first, each with its diff; ``run_id`` keeps one run's. Empty for a
    file no file tool wrote: one a command changed has no record
    (tasks/file_changes.py)."""
    from tasks import file_changes
    _visible_task(task_id, request)
    if not (path or "").strip():
        raise HTTPException(status_code=400, detail="path is required")
    return {"path": path, "changes": file_changes.edits(task_id, path, run_id=run_id)}


@router.put("/{task_id}/result")
async def set_task_result(task_id: UUID, payload: dict):
    t = tasks_service.get_task(task_id)
    if not t:
        raise HTTPException(status_code=404, detail="Task not found")
    result_text = payload.get("result", "")
    tasks_service.set_task_result(task_id, str(result_text))
    return {"result": result_text}


@router.post("/{task_id}/decompose")
async def decompose_task(task_id: UUID, payload: DecomposeRequest | None = None):
    """Split the task into subtasks, then go over the tree once more
    (routes/task_decompose.py). Returns the first pass's run id at once."""
    t = tasks_service.get_task(task_id)
    if not t:
        raise HTTPException(status_code=404, detail="Task not found")

    # Only user-created tasks can be decomposed via GUI
    if getattr(t, "created_by", None) != CreatedBy.user:
        raise HTTPException(status_code=400, detail="Decomposer can only run on user-created tasks")

    channel = ((payload.channel if payload else None) or "").strip() or None
    if channel and not channel.startswith("decompose:"):
        raise HTTPException(status_code=400, detail="channel must start with 'decompose:'")
    if channel and payload and payload.client_id:
        from common.session_broker import broker
        broker.add_channel(payload.client_id, channel)

    try:
        root = create_workspace_folder(t.workspace or None)
    except Exception:  # noqa: BLE001 - unreadable or unavailable input falls back to the default
        log.debug("decompose_task: falling back after a failure", exc_info=True)
        root = create_workspace_folder()

    build_overrides = {k: v for k, v in (
        ("model", payload.model if payload and payload.model else None),
        ("temperature", payload.temperature if payload and payload.temperature is not None else None),
        ("max_tokens", payload.max_tokens if payload and payload.max_tokens else None),
        ("verbose", payload.verbose if payload and payload.verbose is not None else True),
    ) if v is not None}

    # The decomposer runs on a runner replica (docs/services.md): the split
    # pass as an ``invoke`` job, not waited for, writing its log where the
    # thread below would have. The review pass needs the backend thread
    # (routes/task_decompose.py) and does not run there.
    from services import jobs as _jobs
    if _jobs.enabled():
        run_id = str(uuid4())
        log_dir = root / ".logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        log_file = log_dir / f"agent_run_{run_id}.log"
        try:
            tasks_service.assign_agent(task_id, "decomposer", None, run_id=run_id)
        except Exception:  # noqa: BLE001 - best-effort step, the request goes on without it
            log.debug("decompose_task: best-effort step failed", exc_info=True)
        try:
            with log_file.open("w", encoding="utf-8") as fh:
                fh.write("[decomposer] start\n")
            _jobs.submit(t.workspace or "default", "invoke", {
                "agent_id": "decomposer", "workspace": str(root),
                "workspace_name": t.workspace or "default", "overrides": build_overrides,
                "prompt": task_decompose.split_prompt(t), "run_id": run_id, "log_file": str(log_file),
            }, label=f"decompose {task_id}")
        except _jobs.JobError as e:
            raise HTTPException(status_code=e.status, detail=str(e))
        return {"run_id": run_id}

    try:
        return task_decompose.start(t, root=root, channel=channel, overrides=build_overrides,
                                    thread_factory=threading.Thread)
    except task_decompose.DecomposeBusy as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.get("/{task_id}/decompose")
async def decompose_status(task_id: UUID, request: Request):
    """Where the task's latest decomposition stands and the tree under it
    (key and title of each task, depth first)."""
    _visible_task(task_id, request)
    return {"status": task_decompose.status(task_id),
            "tree": [{k: n[k] for k in ("id", "key", "title", "status", "parent_id", "depth")}
                     for n in task_decompose.subtree(task_id)]}
