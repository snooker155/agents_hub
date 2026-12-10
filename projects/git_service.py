"""Git operations for a project: status, pull, clone, issue sync, publish.

Split out of ``routes/projects.py``: these are the parts of the projects API
that shell out to git or call a provider (GitHub/GitLab) — everything else
(project CRUD, the workspace symlink, the store) stays a route concern. Every
function here is synchronous plain Python; the routes are the ones that know
about ``asyncio.to_thread`` and ``HTTPException``.

Failures are reported as ``ServiceError(status, detail)`` — the same status
codes the routes raised before this split — so a route becomes a lookup, a
call into here, and one ``except ServiceError`` that maps it to
``HTTPException``.
"""
from __future__ import annotations

import logging
import subprocess
from pathlib import Path
from typing import Any, Dict, List, Optional

from connectors.git import git_ops
from connectors.git.git_ops import GitOpsError, MergeConflict
from connectors.git.issue_sync import sync_issues as _sync_project_issues
from connectors.git.providers import GitProviderError, get_provider
from projects.errors import ServiceError
from workspace import project_folder_name, project_repo_path, repo_folder_name, repo_inside_project
from tools.git_publish import run_git_commit, run_git_publish


def sync_project_skills(project) -> Optional[Dict[str, Any]]:
    """Pick up the skills a freshly cloned or pulled repository keeps in its
    ``.claude/skills`` folder (memory/skill_import.py). Best effort: a skill
    that fails to parse is listed in the report, and a sync that fails as a
    whole never fails the clone or pull it follows."""
    try:
        from memory.skill_import import sync_workspace
        report = sync_workspace(project.workspace, project_id=project.id)
    except Exception:  # noqa: BLE001 - the git operation already succeeded; skills are extra
        import logging
        logging.getLogger(__name__).warning(
            "skill sync after git failed for project %s", project.id, exc_info=True)
        return None
    return {k: len(report.get(k) or []) for k in
            ("added", "updated", "unchanged", "missing", "followed", "errors")}


def repo_provider(project) -> Optional[str]:
    """Provider name for git auth injection, when the project's repo type
    is one a provider is registered for."""
    repo_type = str(project.repo.type.value if hasattr(project.repo.type, "value")
                    else project.repo.type)
    return repo_type if repo_type in ("github", "gitlab", "bitbucket", "gitea") else None


def run_issue_sync(project) -> Dict[str, Any]:
    """Run issue sync, mapping failures to a UI-safe error payload rather than
    raising — used where a caller wants ``{error: ...}`` back, not a 4xx."""
    try:
        return _sync_project_issues(project)
    except (GitProviderError, ValueError) as e:
        return {"imported": 0, "updated": 0, "total": 0, "error": str(e)}


def sync_issues(project) -> Dict[str, Any]:
    """``POST /{project_id}/sync-issues``: import/refresh issues as tasks."""
    if repo_provider(project) is None or not project.repo.remote_id:
        raise ServiceError(400, "Project is not connected to a GitHub/GitLab repo")
    try:
        return _sync_project_issues(project)
    except (GitProviderError, ValueError) as e:
        raise ServiceError(400, str(e))


def resolve_repo_info(provider_name: str, remote_id: str,
                      workspace: Optional[str] = None) -> Dict[str, Any]:
    """``get_provider(provider_name).get_repo(remote_id)``, mapped to a 400
    ``ServiceError`` instead of letting ``GitProviderError`` escape. The token
    is the one ``workspace`` uses: its own, or the default workspace's."""
    try:
        return get_provider(provider_name, workspace).get_repo(remote_id)
    except GitProviderError as e:
        raise ServiceError(400, str(e))


def clone_from_provider(clone_url: str, clone_dir: Path, *,
                        branch: Optional[str], provider_name: Optional[str],
                        workspace: Optional[str] = None) -> str:
    """Clone a repo URL into ``clone_dir``. Raises a 500 ``ServiceError`` on
    failure — the shape ``import_from_repo`` / ``connect_repo`` used before
    this split (``clone_repo`` below has its own, slightly different, mapping
    for a timeout, and keeps that distinction)."""
    try:
        return git_ops.clone(clone_url, clone_dir, branch=branch, provider=provider_name,
                             workspace=workspace)
    except GitOpsError as e:
        raise ServiceError(500, f"Clone failed: {e}")


def clone_repo(project, ws_folder: Path) -> Dict[str, Any]:
    """``POST /{project_id}/clone-repo``: clone the project's configured repo
    URL into its workspace folder."""
    repo = project.repo
    if not repo.url:
        raise ServiceError(400, "No repo URL configured")

    # Inside the project folder, in a folder named after the repository:
    # where connect-repo and import-from-repo put theirs, where the Files tab
    # looks and where an agent working in the project folder finds the code.
    local_path = project_repo_path(project, ws_folder=ws_folder)
    clone_dir = ws_folder / local_path
    if clone_dir.exists():
        raise ServiceError(409, f"Target directory already exists: {clone_dir}")

    try:
        output = git_ops.clone(repo.url, clone_dir, branch=repo.branch or None,
                               provider=repo_provider(project), workspace=project.workspace)
    except GitOpsError as e:
        status = 504 if "timed out" in str(e) else 500
        raise ServiceError(status, str(e))

    # The skill sync below finds the clone by the project's local path, which
    # the route stores only after this returns.
    repo.local_path = local_path
    return {"cloned": True, "path": str(clone_dir), "local_path": local_path, "output": output,
            "skills": sync_project_skills(project)}


def move_repo_into_project(project, ws_folder: Path, *, name: Optional[str] = None,
                           shared: bool = False) -> Optional[str]:
    """Put a project's repository where it belongs: inside the project
    folder, in a folder named after the repository.

    A clone used to be able to land beside the project folder
    (``<workspace>/repo``: clone-repo with no local path, the system
    workspace's copy). An agent working in the project folder never saw it.
    This moves such a checkout to ``<project folder>/<repository name>`` and
    returns the new ``repo.local_path`` for the caller to store; ``name``
    replaces the name read from the repository's URL.

    None, and nothing moved, when there is nothing to do or it is not safe:
    no recorded path, one already inside the project folder, a path that is
    not a real folder inside the workspace (missing, a link, the workspace
    itself), a target that already exists, or ``shared`` (another project
    records the same folder).
    """
    recorded = str(getattr(project.repo, "local_path", None) or "").strip().strip("/")
    if not recorded or repo_inside_project(project, recorded) or shared:
        return None
    source = ws_folder / recorded
    try:
        ws_real = ws_folder.resolve()
        if source.is_symlink() or not source.is_dir() or ws_real not in source.resolve().parents:
            return None
    except OSError:
        return None
    folder = project_folder_name(project.name)
    wanted = name or repo_folder_name(getattr(project.repo, "url", None),
                                      getattr(project.repo, "remote_id", None), recorded)
    local_path = f"{folder}/{repo_folder_name(wanted)}"
    target = ws_folder / local_path
    if target.exists() or target.is_symlink():
        return None
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        if (ws_folder / folder).is_symlink():
            return None  # an attached project: its folder is someone else's directory
        try:
            source.rename(target)
        except OSError:
            import shutil
            shutil.move(str(source), str(target))
    except OSError as exc:
        logging.getLogger(__name__).warning(
            "could not move the repository of project %s from %s to %s: %s",
            getattr(project, "id", "?"), source, target, exc)
        return None
    return local_path


def move_repos_into_projects() -> List[Dict[str, str]]:
    """Every project whose repository lies outside its project folder gets it
    moved in (:func:`move_repo_into_project`), and its record updated. Run at
    startup; a second run finds nothing. Returns what moved."""
    from projects.storage import ProjectStore
    from workspace import get_workspace_folder
    store = ProjectStore()
    projects = store.list()
    used: Dict[tuple, int] = {}
    for p in projects:
        rel = str(getattr(p.repo, "local_path", None) or "").strip().strip("/")
        if rel:
            used[(p.workspace, rel)] = used.get((p.workspace, rel), 0) + 1
    moved: List[Dict[str, str]] = []
    for p in projects:
        rel = str(getattr(p.repo, "local_path", None) or "").strip().strip("/")
        if not rel or repo_inside_project(p, rel):
            continue
        ws_folder = get_workspace_folder(p.workspace)
        if ws_folder is None:
            continue
        try:
            local_path = move_repo_into_project(p, ws_folder, shared=used.get((p.workspace, rel), 0) > 1)
            if local_path:
                store.update(p.id, repo={"local_path": local_path})
                moved.append({"project_id": p.id, "from": rel, "to": local_path})
        except Exception:  # noqa: BLE001 - one project must not stop the others
            logging.getLogger(__name__).warning("could not move the repository of project %s", p.id,
                                                exc_info=True)
    return moved


def git_status(project, ws_folder: Path) -> Dict[str, Any]:
    """``GET /{project_id}/git-status``: branch, short status and recent log
    for the project's local repo."""
    repo_path = ws_folder / project_repo_path(project, ws_folder=ws_folder)
    if not repo_path.exists():
        raise ServiceError(404, "Repo directory not found. Clone first.")

    # As every git command the hub runs in a workspace's repository: no hook,
    # no file system monitor, no secret in its environment (git_ops.hardened).
    def git(*args: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            git_ops.hardened(["git", *args]), cwd=str(repo_path),
            capture_output=True, text=True, timeout=10, env=git_ops.git_env(),
        )

    try:
        status = git("status", "--short")
        log = git("log", "--oneline", "-10")
        branch = git("branch", "--show-current")
    except Exception as e:  # noqa: BLE001
        raise ServiceError(500, str(e))

    return {
        "branch": branch.stdout.strip(),
        # Only the end is trimmed: the first two characters of a short status
        # line are its status columns, and a file changed but not staged
        # starts with a space (" M path"). Stripping both ends took that
        # space off the first line alone, so it stood one column to the left
        # of the lines under it.
        "status": status.stdout.rstrip(),
        "recent_commits": log.stdout.strip(),
    }


def git_pull(project, ws_folder: Path) -> Dict[str, Any]:
    """``POST /{project_id}/git-pull``: pull the project's local repo."""
    repo_path = ws_folder / project_repo_path(project, ws_folder=ws_folder)
    if not repo_path.exists():
        raise ServiceError(404, "Repo directory not found")

    try:
        output = git_ops.pull(repo_path, provider=repo_provider(project), workspace=project.workspace)
    except GitOpsError as e:
        status = 504 if "timed out" in str(e) else 500
        raise ServiceError(status, str(e))

    return {"output": output, "returncode": 0, "skills": sync_project_skills(project)}


def _local_repo(project, ws_folder: Path) -> Path:
    """The project's own repository on disk, or a 404."""
    repo_path = ws_folder / project_repo_path(project, ws_folder=ws_folder)
    if not repo_path.exists():
        raise ServiceError(404, "Repo directory not found. Clone first.")
    return repo_path


def _default_branch(project, repo_path: Path) -> str:
    """The branch the project follows, else the remote's default as the
    clone recorded it; '' when neither is known."""
    return (str(getattr(project.repo, "branch", "") or "").strip()
            or git_ops.remote_default_branch(repo_path) or "")


def branches(project, ws_folder: Path) -> Dict[str, Any]:
    """``GET /{project_id}/git/branches``: the branch checked out, the
    default one and every branch of the repository, its own and the remote's
    as the last fetch left them (``git_ops.list_branches``)."""
    repo_path = _local_repo(project, ws_folder)
    try:
        return {
            "current": git_ops.current_branch(repo_path),
            "default": _default_branch(project, repo_path),
            "branches": git_ops.list_branches(repo_path),
        }
    except GitOpsError as e:
        raise ServiceError(500, str(e))


def checkout_branch(project, ws_folder: Path, branch: str) -> Dict[str, Any]:
    """``POST /{project_id}/git/checkout``: switch the repository to another
    branch. Uncommitted changes come along, and git refuses the switch when
    it would overwrite one (400, nothing changed)."""
    repo_path = _local_repo(project, ws_folder)
    try:
        now = git_ops.checkout(repo_path, branch)
    except GitOpsError as e:
        raise ServiceError(504 if "timed out" in str(e) else 400, str(e))
    # Another branch is other files: its skills are picked up as after a pull.
    return {"branch": now, "skills": sync_project_skills(project)}


def merge_branch(project, ws_folder: Path, branch: str) -> Dict[str, Any]:
    """``POST /{project_id}/git/merge``: merge a branch into the one checked
    out. 409 with the files when the two conflict (the merge is undone), 400
    for anything else git refuses, uncommitted changes among them."""
    repo_path = _local_repo(project, ws_folder)
    try:
        result = git_ops.merge(repo_path, branch)
    except MergeConflict as e:
        raise ServiceError(409, str(e))
    except GitOpsError as e:
        raise ServiceError(504 if "timed out" in str(e) else 400, str(e))
    return {**result, "skills": sync_project_skills(project)}


def sync_repo(project, ws_folder: Path) -> Dict[str, Any]:
    """``POST /{project_id}/git/sync``: bring the remote's branches up to
    date in the clone, and the default branch with them when that is a fast
    forward and it is not the branch checked out. The working tree is not
    touched: a branch checked out is updated by a pull or a merge.

    For the system workspace's project this is the hub's own sync of its
    copy (``common.system_workspace.ensure_clone``, the Sync button of the
    Health page), which also fast forwards a default branch that is checked
    out and records when it ran.

    ``{"default_branch", "default_updated", "warning"}``; ``default_updated``
    is None when it is not known.
    """
    repo_path = _local_repo(project, ws_folder)
    if is_system_copy(project):
        from common.system_workspace import ensure_clone
        result = ensure_clone()
        if result.get("error") and not result.get("exists"):
            raise ServiceError(400, str(result["error"]))
        return {"default_branch": _default_branch(project, repo_path), "default_updated": None,
                "warning": result.get("error")}
    if not git_ops.remote_url(repo_path):
        raise ServiceError(400, "The repository has no remote to synchronise with")
    try:
        git_ops.fetch(repo_path, provider=repo_provider(project), workspace=project.workspace)
        default = _default_branch(project, repo_path)
        updated = git_ops.fast_forward(repo_path, default) if default else False
    except GitOpsError as e:
        raise ServiceError(504 if "timed out" in str(e) else 500, str(e))
    return {"default_branch": default, "default_updated": updated, "warning": None}


def is_system_copy(project) -> bool:
    """The system workspace's project: the hub's copy of its own repository."""
    try:
        from common import system_workspace as sw
        return sw.enabled() and str(project.id) == sw.PROJECT_ID
    except Exception:  # noqa: BLE001 - without the module there is no such project
        return False


def publish(
    project_id: str, *, branch: Optional[str], title: str, body: str = "",
    base: Optional[str] = None, draft: bool = True, open_pr: bool = True,
    paths: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """``POST /{project_id}/git/publish``: commit, push a branch and open a
    PR/MR, via ``tools.git_publish.run_git_publish`` — the same function the
    ``git_publish`` agent tool calls, so the branch-protection refusals apply
    identically here. ``paths`` names the files the commit takes (None:
    every change)."""
    result = run_git_publish(
        project_id, branch=branch, title=title, body=body,
        base=base, draft=draft, open_pr=open_pr, paths=paths,
    )
    if not result.get("ok"):
        status = 404 if result.get("code") in ("not_found", "unresolved_remote", "no_remote") else 400
        raise ServiceError(status, result.get("error"))
    return result


def commit_branch(project_id: str, *, branch: Optional[str], title: str,
                  paths: Optional[List[str]] = None) -> Dict[str, Any]:
    """``POST /{project_id}/git/commit``: commit the project's changes to a
    branch on this machine, pushing nothing
    (``tools.git_publish.run_git_commit``). ``paths`` names the files the
    commit takes (None: every change)."""
    result = run_git_commit(project_id, branch=branch, title=title, paths=paths)
    if not result.get("ok"):
        raise ServiceError(404 if result.get("code") == "not_found" else 400, result.get("error"))
    return result


__all__ = [
    "repo_provider", "run_issue_sync", "sync_issues", "resolve_repo_info",
    "clone_from_provider", "clone_repo", "git_status", "git_pull", "publish", "commit_branch",
    "branches", "checkout_branch", "merge_branch", "sync_repo", "is_system_copy",
]
