"""Repo, attach, git and swagger/api-proxy routes of a project."""
from ._common import (require_project_visible, _project_to_dict, store)
import asyncio
import os
from pathlib import Path
from typing import List, Optional, cast

import httpx
from fastapi import Depends, APIRouter, HTTPException, Query, Request
from pydantic import BaseModel

from workspace import (get_workspace_folder, resolve_project_root, project_folder_name,
                       project_repo_path, repo_folder_name)
from models import ProjectAttach, ProjectApiRequest, ProjectImportFromRepo, ProjectConnectRepo
from projects.models import Project, ProjectType, RepoConfig, RepoType
from common.paths import PROJECT_ROOT, AGENTS_HUB_ROOT
from projects import git_service, proxy_service
from projects.errors import ServiceError
import logging

log = logging.getLogger(__name__)


# Every route naming {project_id} keeps to the projects the caller can see.
router = APIRouter(prefix="/api/projects", tags=["projects"],
                   dependencies=[Depends(require_project_visible)])

# ─────────────────────────── Attach allowlist ────────────────────────────
#
# POST /attach symlinks an arbitrary directory into a workspace. Without a
# check, any directory the backend process can read (/etc, $HOME, ...) could
# be exposed this way, whether the caller is a dashboard user or an agent
# using the api tool.


def _attach_allowed_roots() -> list[Path]:
    """Directories a project may be attached from.

    ``AGENTS_HUB_ATTACH_ROOTS`` (os.pathsep separated absolute directories)
    replaces the default entirely when set. Unset, the default is the user's
    home directory plus this service's own repo and state roots — enough for
    the common "attach my project" case without allowing the whole filesystem.
    """
    raw = (os.environ.get("AGENTS_HUB_ATTACH_ROOTS") or "").strip()
    if raw:
        return [Path(p).expanduser().resolve() for p in raw.split(os.pathsep) if p.strip()]
    return [Path.home().resolve(), PROJECT_ROOT.resolve(), AGENTS_HUB_ROOT.resolve()]


def _check_attach_allowed(target: Path) -> None:
    """Reject an attach target outside the configured allowlist.

    Not a general sandbox: a permissively configured ``AGENTS_HUB_ATTACH_ROOTS``,
    or a root that itself holds sensitive data (e.g. the home directory), still
    lets that data be attached. It only closes the "any readable path" case.
    """
    target = target.resolve()
    for root in _attach_allowed_roots():
        if target == root or root in target.parents:
            return
    raise HTTPException(
        status_code=403,
        detail=(
            f"{target} is outside the allowed attach roots. Set the "
            "AGENTS_HUB_ATTACH_ROOTS environment variable to allow it."
        ),
    )


# POST /{project_id}/api-request proxies an HTTP request to whatever base_url
# it is given. The allowlist (scheme + cloud metadata address) and the
# container host rewrite live in projects/proxy_service.py — see
# proxy_service.validated_api_base_url for what is and isn't checked.


# ─────────────────────────── REPO ────────────────────────────
#
# The git mechanics (clone, status, pull, issue sync, publish) live in
# projects/git_service.py; these handlers resolve the project/workspace and
# map a ServiceError to the matching HTTPException.

@router.post("/import-from-repo")
async def import_from_repo(payload: ProjectImportFromRepo):
    """Import a GitHub/GitLab repo as a new project: clone + optional issue import."""
    ws_folder = get_workspace_folder(payload.workspace)
    if ws_folder is None:
        raise HTTPException(status_code=404, detail=f"Workspace '{payload.workspace}' not found")

    try:
        repo_info = await asyncio.to_thread(
            git_service.resolve_repo_info, payload.provider, payload.remote_id, payload.workspace)
    except ServiceError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)

    name = (payload.name or "").strip() or repo_info["name"]
    branch = (payload.branch or "").strip() or repo_info["default_branch"]
    folder = project_folder_name(name)
    # Inside the project folder, in a folder named after the repository.
    local_path = f"{folder}/{repo_folder_name(repo_info['clone_url'], repo_info['remote_id'], repo_info['name'])}"
    clone_dir = ws_folder / local_path

    if clone_dir.exists():
        raise HTTPException(status_code=409, detail=f"Target directory already exists: {clone_dir}")
    if any(p.workspace == payload.workspace and project_folder_name(p.name) == folder for p in store().list()):
        raise HTTPException(status_code=409, detail=f"A project named '{name}' already exists in this workspace")

    resolve_project_root(payload.workspace, folder)
    try:
        await asyncio.to_thread(
            git_service.clone_from_provider, repo_info["clone_url"], clone_dir,
            branch=branch, provider_name=payload.provider, workspace=payload.workspace,
        )
    except ServiceError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)

    project = Project(
        name=name,
        description=repo_info.get("description"),
        type=ProjectType.code,
        workspace=payload.workspace,
        repo=RepoConfig(
            type=cast(RepoType, payload.provider),  # pydantic coerces the string
            url=repo_info["clone_url"],
            branch=branch,
            local_path=local_path,
            remote_id=repo_info["remote_id"],
        ),
    )
    store().add(project)

    issues = None
    if payload.import_issues:
        issues = await asyncio.to_thread(git_service.run_issue_sync, project)

    skills = await asyncio.to_thread(git_service.sync_project_skills, project)

    d = _project_to_dict(project)
    d["folder"] = folder
    return {"project": d, "cloned": True, "issues": issues, "skills": skills}


@router.post("/{project_id}/connect-repo")
async def connect_repo(project_id: str, payload: ProjectConnectRepo):
    """Connect an existing project to a GitHub/GitLab repo: clone + optional issue import."""
    project = store().get(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    ws_folder = get_workspace_folder(project.workspace)
    if ws_folder is None:
        raise HTTPException(status_code=404, detail=f"Workspace '{project.workspace}' not found")

    try:
        repo_info = await asyncio.to_thread(
            git_service.resolve_repo_info, payload.provider, payload.remote_id, project.workspace)
    except ServiceError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)

    branch = (payload.branch or "").strip() or repo_info["default_branch"]
    folder = project_folder_name(project.name)
    local_path = project_repo_path(project, repo_info["clone_url"], repo_info["remote_id"],
                                   ws_folder=ws_folder)
    clone_dir = ws_folder / local_path

    cloned = False
    if clone_dir.exists():
        from connectors.git import git_ops
        existing_remote = git_ops.remote_url(clone_dir)
        if existing_remote not in (repo_info["clone_url"], repo_info["web_url"]):
            raise HTTPException(
                status_code=409,
                detail=f"Directory {clone_dir} already exists and is not a clone of this repo",
            )
    else:
        try:
            await asyncio.to_thread(
                git_service.clone_from_provider, repo_info["clone_url"], clone_dir,
                branch=branch, provider_name=payload.provider, workspace=project.workspace,
            )
            cloned = True
        except ServiceError as e:
            raise HTTPException(status_code=e.status, detail=e.detail)

    project = store().update(project_id, repo={
        "type": payload.provider,
        "url": repo_info["clone_url"],
        "branch": branch,
        "local_path": local_path,
        "remote_id": repo_info["remote_id"],
    })

    issues = None
    if payload.import_issues:
        issues = await asyncio.to_thread(git_service.run_issue_sync, project)

    skills = (await asyncio.to_thread(git_service.sync_project_skills, project)
              if cloned else None)

    d = _project_to_dict(project)
    d["folder"] = folder
    return {"project": d, "cloned": cloned, "issues": issues, "skills": skills}


@router.post("/{project_id}/sync-issues")
async def sync_issues(project_id: str):
    """Import new and refresh previously imported issues as project tasks."""
    project = store().get(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    try:
        return await asyncio.to_thread(git_service.sync_issues, project)
    except ServiceError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)


@router.post("/{project_id}/clone-repo")
async def clone_repo(project_id: str):
    """Clone the project's git repo into the workspace directory."""
    project = store().get(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    ws_folder = get_workspace_folder(project.workspace)
    if ws_folder is None:
        raise HTTPException(status_code=404, detail=f"Workspace '{project.workspace}' not found")

    try:
        result = await asyncio.to_thread(git_service.clone_repo, project, ws_folder)
    except ServiceError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)

    # The path the clone went to, kept so git-status, git-pull and the Files
    # tab find it.
    store().update(project_id, repo={"local_path": result["local_path"]})

    return result


@router.post("/attach")
async def attach_project(payload: ProjectAttach):
    """Register an existing directory as a project in a workspace, in place.

    The project folder inside the workspace becomes a link to that directory, so
    agents work on the real files and a git checkout keeps its history. If the
    directory is already a git repo, git-status and git-pull work on it right
    away — no clone step.

    `path` is resolved by *this process*: in a container it must be a path inside
    the container, so bind mount the host directory first.
    """
    ws_folder = get_workspace_folder(payload.workspace)
    if ws_folder is None:
        raise HTTPException(status_code=404, detail=f"Workspace '{payload.workspace}' not found")

    target = Path(payload.path).expanduser().resolve()
    if not target.exists():
        raise HTTPException(status_code=400, detail=f"No such directory: {target}")
    if not target.is_dir():
        raise HTTPException(status_code=400, detail=f"Not a directory: {target}")
    _check_attach_allowed(target)

    # The folder name has to survive project_folder_name() unchanged, otherwise
    # the link, the project's derived folder and repo.local_path would disagree.
    folder = project_folder_name(payload.name or target.name)
    link = ws_folder / folder
    # Linking a directory into itself, or into one it already contains, makes a
    # cycle: ws/proj -> ws means ws/proj/proj/proj resolves forever, and any
    # recursive walk of the workspace hangs. Refuse all three overlapping cases.
    ws_real = ws_folder.resolve()
    if target == ws_real:
        raise HTTPException(
            status_code=400,
            detail=f"{target} is the workspace itself — it is already where agents work, "
                   "so it does not also need to be a project inside it",
        )
    if target in ws_real.parents:
        raise HTTPException(
            status_code=400,
            detail=f"{target} contains workspace '{payload.workspace}' — linking it inside "
                   "that workspace would create a loop",
        )
    if ws_real in target.parents:
        raise HTTPException(
            status_code=400,
            detail=f"{target} is already inside workspace '{payload.workspace}' — create the "
                   "project normally instead of attaching it",
        )
    if link.is_symlink():
        if link.resolve() != target:
            raise HTTPException(
                status_code=409,
                detail=f"'{folder}' in this workspace already points at {link.resolve()}",
            )
    elif link.exists():
        raise HTTPException(
            status_code=409,
            detail=f"'{folder}' already exists in workspace '{payload.workspace}' as a real directory",
        )
    else:
        try:
            link.symlink_to(target, target_is_directory=True)
        except OSError as e:
            raise HTTPException(status_code=400, detail=f"Could not link: {e}")

    is_repo = (target / ".git").exists()
    project = Project(
        name=folder,
        description=payload.description,
        type=cast(ProjectType, payload.type or "code"),  # pydantic coerces the string
        workspace=payload.workspace,
        repo=RepoConfig(
            type=RepoType.local if is_repo else RepoType.none,
            local_path=folder,
            branch=None,
        ),
    )
    store().add(project)

    d = _project_to_dict(project)
    d["folder"] = folder
    d["attached"] = True
    d["target"] = str(target)
    d["is_git_repo"] = is_repo
    return d


@router.get("/{project_id}/git-status")
async def git_status(project_id: str):
    """Return git status for the project's local repo."""
    project = store().get(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    ws_folder = get_workspace_folder(project.workspace)
    if ws_folder is None:
        raise HTTPException(status_code=404, detail="Workspace not found")

    try:
        return await asyncio.to_thread(git_service.git_status, project, ws_folder)
    except ServiceError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)


@router.post("/{project_id}/git-pull")
async def git_pull(project_id: str):
    """Pull latest changes from remote."""
    project = store().get(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    ws_folder = get_workspace_folder(project.workspace)
    if ws_folder is None:
        raise HTTPException(status_code=404, detail="Workspace not found")

    try:
        return await asyncio.to_thread(git_service.git_pull, project, ws_folder)
    except ServiceError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)


def _project_and_folder(project_id: str):
    """The project and its workspace folder, or the 404 of the one missing."""
    project = store().get(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    ws_folder = get_workspace_folder(project.workspace)
    if ws_folder is None:
        raise HTTPException(status_code=404, detail="Workspace not found")
    return project, ws_folder


class GitBranchRequest(BaseModel):
    # A branch of the repository's own (``feature/menu``) or one of its
    # remote's (``origin/main``), as ``GET .../git/branches`` names them.
    branch: str


@router.get("/{project_id}/git/branches")
async def git_branches_route(project_id: str):
    """The branches of the project's repository: ``current`` (checked out),
    ``default`` and ``branches``, each ``{name, remote, sha, date, subject,
    upstream}``. The remote's branches are as the last sync left them."""
    project, ws_folder = _project_and_folder(project_id)
    try:
        return await asyncio.to_thread(git_service.branches, project, ws_folder)
    except ServiceError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)


@router.post("/{project_id}/git/checkout")
async def git_checkout_route(project_id: str, payload: GitBranchRequest):
    """Switch the project's repository to another branch. A remote branch is
    checked out as the local branch of its name, made to follow it when there
    is none. Uncommitted changes come along; 400 when the switch would
    overwrite one, and nothing changes then."""
    project, ws_folder = _project_and_folder(project_id)
    try:
        return await asyncio.to_thread(git_service.checkout_branch, project, ws_folder, payload.branch)
    except ServiceError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)


@router.post("/{project_id}/git/merge")
async def git_merge_route(project_id: str, payload: GitBranchRequest):
    """Merge a branch into the one checked out. 409 when the two conflict:
    the merge is undone and the detail names the files. 400 while changes
    are not committed. Nothing is pushed."""
    project, ws_folder = _project_and_folder(project_id)
    try:
        return await asyncio.to_thread(git_service.merge_branch, project, ws_folder, payload.branch)
    except ServiceError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)


@router.post("/{project_id}/git/sync")
async def git_sync_route(project_id: str, request: Request):
    """Bring the remote's branches up to date in the clone (``git fetch
    origin --prune``), and the default branch with them when it can fast
    forward and is not checked out. For the system workspace's project this
    is the hub's own sync of its copy (``POST /api/system/sync``), and like
    it needs an administrator under ``AUTH_MODE=multi``."""
    project, ws_folder = _project_and_folder(project_id)
    if git_service.is_system_copy(project):
        from common import identity
        identity.require_role(identity.request_principal(request), admin=True)
    try:
        return await asyncio.to_thread(git_service.sync_repo, project, ws_folder)
    except ServiceError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)


class GitPublishRequest(BaseModel):
    branch: Optional[str] = None
    title: str
    body: str = ""
    base: Optional[str] = None
    draft: bool = True
    open_pr: bool = True
    # The files the commit takes, inside the repository (a renamed file is
    # two: where it was and where it is). Absent: every change. Empty: no
    # commit, only the branch's commits no remote has are sent.
    paths: Optional[List[str]] = None


@router.post("/{project_id}/git/publish")
async def git_publish_route(project_id: str, payload: GitPublishRequest):
    """Commit, push a branch and open a PR/MR: the dashboard button for git_publish.

    Delegates to git_service.publish, which itself delegates to
    tools.git_publish.run_git_publish — the same function the git_publish
    agent tool calls, so the branch-protection refusals (never the default
    branch, never a PR/MR from a branch onto itself) apply exactly the same
    way here as they do to an agent's own call.
    """
    try:
        return await asyncio.to_thread(
            git_service.publish, project_id,
            branch=payload.branch, title=payload.title, body=payload.body,
            base=payload.base, draft=payload.draft, open_pr=payload.open_pr,
            paths=payload.paths,
        )
    except ServiceError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)


class GitCommitRequest(BaseModel):
    branch: Optional[str] = None
    title: str
    # The files the commit takes, inside the repository; absent: every change.
    paths: Optional[List[str]] = None


@router.post("/{project_id}/git/commit")
async def git_commit_route(project_id: str, payload: GitCommitRequest):
    """Commit the project's changes to a branch on this machine: nothing is
    pushed and no pull/merge request is opened (the Changes view's "only
    here"). The branch is made when it is new and reused when it exists; the
    repository's default branch is refused, as a publish refuses it.
    ``/git/publish`` sends such a branch later. With ``paths`` only those
    files are committed and the other changes stay in the working tree."""
    try:
        return await asyncio.to_thread(
            git_service.commit_branch, project_id, branch=payload.branch, title=payload.title,
            paths=payload.paths)
    except ServiceError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)


# ─────────────────────────── BACKEND / SWAGGER ────────────────────────────

# ───────────────────────── The test environment ──────────────────────────
#
# Where the project's checks run (tasks/test_env.py): an image with what the
# install commands install, and the batches of commands the agents ran in it.

class TestEnvBuildRequest(BaseModel):
    # Build every layer again, also the ones docker has cached.
    rebuild: bool = False


def _project_or_404(project_id: str):
    project = store().get(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    return project


@router.get("/{project_id}/test-env")
async def test_env_status(project_id: str):
    """The project's test environment: whether it has one, the image and how
    its build went (``state`` is none, building, ready or failed, with the
    end of the build's log), the batches of commands run in it and the
    containers the daemon has for it."""
    from tasks import test_env
    project = _project_or_404(project_id)
    return await asyncio.to_thread(test_env.status, project)


@router.post("/{project_id}/test-env/build", status_code=202)
async def test_env_build(project_id: str, payload: TestEnvBuildRequest):
    """Build the image now, from the project's own copy of the repository,
    instead of at the first ``run_commands`` call that needs it. Answers at
    once; GET the environment for progress."""
    from tasks import test_env
    project = _project_or_404(project_id)
    started, why = await asyncio.to_thread(test_env.build_for_project, project, rebuild=payload.rebuild)
    if not started:
        raise HTTPException(status_code=409, detail=why)
    return await asyncio.to_thread(test_env.status, project)


@router.delete("/{project_id}/test-env")
async def test_env_remove(project_id: str):
    """Remove the environment: its running batches are stopped, its images
    and its record removed. The next ``run_commands`` call builds it again."""
    from tasks import test_env
    _project_or_404(project_id)
    return await asyncio.to_thread(test_env.remove, project_id)


@router.post("/{project_id}/test-env/jobs/{job_id}/stop")
async def test_env_stop_job(project_id: str, job_id: str):
    """Stop one batch: its container is removed, and the agent that waits
    for it reads that a person stopped it."""
    from tasks import test_env
    _project_or_404(project_id)
    job = test_env.job_record(job_id)
    if not job or str(job.get("project_id")) != str(project_id):
        raise HTTPException(status_code=404, detail="No such batch")
    await asyncio.to_thread(test_env.stop_job, job_id, "A person stopped the batch.")
    return {"stopped": True}


@router.get("/{project_id}/swagger-spec")
async def get_swagger_spec(project_id: str, base_url: Optional[str] = Query(None)):
    """Fetch the OpenAPI JSON spec from the project's backend."""
    project = store().get(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    backend = project.backend
    if not backend.enabled:
        raise HTTPException(status_code=400, detail="Backend is not enabled for this project")

    base = base_url or backend.base_url or (f"http://localhost:{backend.port}" if backend.port else None)
    if not base:
        raise HTTPException(status_code=400, detail="No backend URL configured. Provide base_url parameter.")
    # Try common OpenAPI spec paths
    for spec_path in ["/openapi.json", "/swagger.json", "/api-docs"]:
        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                resp = await client.get(f"{base}{spec_path}")
                if resp.status_code == 200:
                    return resp.json()
        except Exception:  # noqa: BLE001 - one unreadable entry must not stop the rest of the listing
            log.debug("get_swagger_spec: falling back after a failure", exc_info=True)
            continue

    raise HTTPException(status_code=502, detail="Could not fetch OpenAPI spec from backend")


@router.post("/{project_id}/api-request")
async def proxy_api_request(project_id: str, payload: ProjectApiRequest):
    """Proxy an HTTP request to the project's backend."""
    project = store().get(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    backend = project.backend
    if not backend.enabled:
        raise HTTPException(status_code=400, detail="Backend is not enabled for this project")

    base = payload.base_url or backend.base_url or (f"http://localhost:{backend.port}" if backend.port else None)
    if not base:
        raise HTTPException(status_code=400, detail="No backend URL configured. Set base_url in the API tab.")

    try:
        return await proxy_service.proxy_api_request(
            base, payload.method, payload.path, payload.headers, payload.body)
    except ServiceError as e:
        raise HTTPException(status_code=e.status, detail=e.detail)


# ── The project registry chat ────────────────────────────────────────────────
#
# The other two project chats are about ONE project: the architect builds its
# graph, the planner turns that into tasks. This one is about the registry — it
# creates projects, renames them, retires them — so it hangs off the list page
