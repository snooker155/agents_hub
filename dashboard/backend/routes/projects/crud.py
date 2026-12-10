"""Project registry CRUD: list, create, read, update and delete."""
from ._common import (require_project_visible, _graph_store, _project_to_dict, store)
from typing import Optional, cast

from fastapi import Depends, APIRouter, HTTPException, Query, Request

from common import access, identity

from tasks import service as tasks_service
from workspace import get_workspace_folder, resolve_project_root, project_folder_name
from models import ProjectCreate, ProjectUpdate
from projects.models import Project, ProjectType
import logging

log = logging.getLogger(__name__)


# Every route naming {project_id} keeps to the projects the caller can see.
router = APIRouter(prefix="/api/projects", tags=["projects"],
                   dependencies=[Depends(require_project_visible)])

# ─────────────────────────── CRUD ────────────────────────────

@router.get("")
async def list_projects(request: Request, workspace: Optional[str] = Query(None)):
    projects = store().list()
    if workspace:
        projects = [p for p in projects if p.workspace == workspace]
    # With no workspace named every project would be listed: keep to the
    # ones the caller can see, one that names none being default's.
    principal = identity.request_principal(request)
    projects = [p for p in projects if access.can_see_workspace(principal, p.workspace)]
    result = []
    all_tasks = tasks_service.list_tasks()
    for p in projects:
        d = _project_to_dict(p)
        d["tasks_count"] = sum(1 for t in all_tasks if t.project_id == p.id)
        d["folder"] = project_folder_name(p.name)
        result.append(d)
    return result


@router.post("")
async def create_project(payload: ProjectCreate):
    # Validate workspace exists
    ws_folder = get_workspace_folder(payload.workspace)
    if ws_folder is None:
        raise HTTPException(status_code=404, detail=f"Workspace '{payload.workspace}' not found")

    project = Project(
        name=payload.name,
        description=payload.description,
        type=cast(ProjectType, payload.type or "general"),  # pydantic coerces the string
        workspace=payload.workspace,
        tags=payload.tags or [],
    )
    if payload.repo:
        from projects.models import RepoConfig
        project.repo = RepoConfig(**payload.repo)
    if payload.frontend:
        from projects.models import FrontendConfig
        project.frontend = FrontendConfig(**payload.frontend)
    if payload.backend:
        from projects.models import BackendConfig
        project.backend = BackendConfig(**payload.backend)

    store().add(project)

    # Create the project subfolder inside the workspace so agents have a place to work
    try:
        folder = project_folder_name(project.name)
        resolve_project_root(project.workspace, folder)
    except Exception:  # noqa: BLE001 - best-effort step, the request goes on without it
        log.debug("create_project: best-effort step failed", exc_info=True)

    d = _project_to_dict(project)
    d["folder"] = project_folder_name(project.name)
    return d


@router.get("/{project_id}")
async def get_project(project_id: str):
    project = store().get(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    d = _project_to_dict(project)
    all_tasks = tasks_service.list_tasks()
    d["tasks_count"] = sum(1 for t in all_tasks if t.project_id == project_id)
    d["folder"] = project_folder_name(project.name)
    return d


@router.put("/{project_id}")
async def update_project(project_id: str, payload: ProjectUpdate):
    project = store().get(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    fields = {}
    if payload.name is not None:
        fields["name"] = payload.name
    if payload.description is not None:
        fields["description"] = payload.description
    if payload.status is not None:
        fields["status"] = payload.status
    if payload.type is not None:
        fields["type"] = payload.type
    if payload.tags is not None:
        fields["tags"] = payload.tags
    if payload.repo is not None:
        fields["repo"] = payload.repo
    if payload.frontend is not None:
        fields["frontend"] = payload.frontend
    if payload.backend is not None:
        fields["backend"] = payload.backend
    if payload.checks is not None:
        from projects.models import ChecksConfig
        try:
            fields["checks"] = ChecksConfig.model_validate(payload.checks).model_dump()
        except ValueError as e:
            raise HTTPException(status_code=400, detail=f"checks: {e}")
    if payload.task_branches is not None:
        fields["task_branches"] = bool(payload.task_branches)

    updated = store().update(project_id, **fields)
    if not updated:
        raise HTTPException(status_code=404, detail="Project not found")
    return _project_to_dict(updated)


@router.delete("/{project_id}")
async def delete_project(project_id: str):
    deleted = store().delete(project_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Project not found")
    _graph_store.delete_project(project_id)
    # The planner chat and its history (routes/projects/planner.py).
    from common.entity_chat_store import entity_chat_store
    entity_chat_store().delete("projtasks", project_id)
    for view in ("architecture", "process"):  # the architect chats
        entity_chat_store().delete("project_graph", f"{project_id}:{view}")
    return {"deleted": True}


