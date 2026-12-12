"""
A task's own copy of its project's repository, and its branch.

A project has one working copy, and every agent working on its tasks wrote
there: two tasks' changes lay in the same tree, and two tasks running at the
same time wrote over each other. So a task that writes code gets a folder of
its own with its own copy of the repository, and its work goes to a branch
of its own. Tasks of one project then run side by side, and the project's
working copy is never switched or written to by a task.

**The folder.** Before a run of an agent that can commit starts
(:func:`before_run`, from the launcher), the task gets
``<workspace>/.tasks/<project folder>/<task key>/`` with the repository in
it, in a folder named as in the project (``git clone --local`` of the
project's repository: a ``.git`` of its own, the history shared on disk,
nothing fetched from a network). A copy and not a ``git worktree``: a run in
a container sees its own folder and nothing else, and a worktree's link to
the project's ``.git`` would point outside it. The copy starts from the
branch the project's working copy is on, or from the branch of a task this
one depends on. Every later run of the task works there, the reviewer's
too; a subtask works in the folder of the top task of its tree.

**The commit.** The hub commits nothing. A commit is an agent's tool call,
``commit_task_work`` (tools/task_commit.py, :func:`commit_for_agent` here).
The first one makes the branch, ``agent/<task key>-<title>`` (the name
``git_publish`` gives a task's branch), and every one brings the branch
into the project's repository under the same name, so that the Repository
tab lists it and can push it. Nothing is pushed by a task.

**The end.** The folder is removed when nothing would be lost with it
(:func:`release`): after a run that changed nothing, when the task is done,
when the task is deleted. A folder with uncommitted work, or with a commit
the project's repository does not have, stays.

The record is ``Task.git`` on the top task (tasks/models.py): the folder,
the base, the branch, its commits and which of them a review has passed
(:func:`review_passed`). The project's switch is ``Project.task_branches``:
off, a task works in the project's own copy and has nothing to commit to.
"""
from __future__ import annotations

import logging
import re
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from common import remote_state
from common.paths import PROJECTS_FILE

log = logging.getLogger(__name__)

#: A task's branch is ``agent/<key>-<title>``, as tools/git_publish.py names
#: the branch of a publish made for a task.
BRANCH_PREFIX = "agent/"

#: Where the tasks' folders are, inside their workspace's folder.
TASKS_DIR = ".tasks"

#: The tool whose holder works in a folder of the task: it is what commits.
COMMIT_TOOL = "commit_task_work"

#: What a flow, a team or a loop is called here: it gets a folder as a
#: committing agent does, since one of its agents may be one.
EXECUTOR = "executor"

#: Agents whose runs do not write the project's code.
_CONTROL_AGENTS = frozenset({"orchestrator", "decomposer", "outcome_grader"})

#: How many commits a task's record keeps, how many file names a commit's
#: entry keeps, and how much of the branch's diff a reviewer's instruction
#: carries.
MAX_COMMITS = 50
MAX_COMMIT_FILES = 100
REVIEW_DIFF_CHARS = 14000


class BranchError(ValueError):
    """The task's copy of the repository could not be made. The run that
    asked is not started: it would write to the project's own copy."""


def _project_of(task: Any):
    project_id = getattr(task, "project_id", None)
    if not project_id:
        return None
    from projects.storage import ProjectStore
    return ProjectStore(PROJECTS_FILE).get(str(project_id))


def tracked(task: Any) -> bool:
    """Whether a task of this project works in a copy of its own: the
    project has a repository and has not switched task branches off."""
    try:
        project = _project_of(task)
    except Exception:  # noqa: BLE001 - an unreadable project is one without a branch
        log.debug("project lookup failed for task %s", getattr(task, "id", None), exc_info=True)
        return False
    if project is None or not getattr(project, "task_branches", True):
        return False
    repo = getattr(project, "repo", None)
    return bool(repo and (getattr(repo, "url", None) or getattr(repo, "local_path", None)))


def project_repo(project: Any) -> Optional[Path]:
    """The project's own repository, None when its clone is not there."""
    from tools.git_publish import _repo_dir
    repo_dir = _repo_dir(project)
    if repo_dir is None or not (repo_dir / ".git").exists():
        return None
    return repo_dir


def root_of(task: Any) -> Any:
    """The top task of *task*'s tree: the one that holds the folder."""
    from tasks import service as _ts
    seen = set()
    while getattr(task, "parent_id", None) and task.id not in seen:
        seen.add(task.id)
        parent = _ts.get_task(task.parent_id)
        if parent is None:
            break
        task = parent
    return task


def record(task: Any) -> Dict[str, Any]:
    """The record of *task*'s tree (a copy), ``{}`` when it has none."""
    return dict(getattr(root_of(task), "git", None) or {})


def _save(root: Any, rec: Dict[str, Any]) -> None:
    from tasks import service as _ts
    _ts.update_task(root.id, git=rec)


def _workspace_folder(task: Any) -> Optional[Path]:
    from workspace import get_workspace_folder
    return get_workspace_folder(str(getattr(task, "workspace", "") or ""))


def folder_of(task: Any) -> Optional[Path]:
    """The folder a run of *task* works in when its tree has a copy of its
    own, None otherwise (and when the folder is gone)."""
    rec = record(task)
    rel = str(rec.get("folder") or "")
    if not rel:
        return None
    ws = _workspace_folder(task)
    if ws is None:
        return None
    folder = ws / rel
    return folder if folder.is_dir() else None


def repo_of(task: Any) -> Optional[Path]:
    """The task tree's own copy of the repository, None when it has none."""
    folder = folder_of(task)
    name = str(record(task).get("repo") or "")
    if folder is None or not name:
        return None
    repo_dir = folder / name
    return repo_dir if (repo_dir / ".git").exists() else None


def branch_name(task: Any) -> str:
    title = re.sub(r"[^a-zA-Z0-9]+", "-", str(getattr(task, "title", "") or "")).strip("-").lower()[:40].strip("-")
    key = str(getattr(task, "key", "") or "").lower() or str(getattr(task, "id", ""))[:8]
    return f"{BRANCH_PREFIX}{key}-{title}" if title else f"{BRANCH_PREFIX}{key}"


def _free_name(name: str, *repos: Optional[Path]) -> str:
    """*name*, or *name* with a number when one of the repositories has a
    branch of that name already (a task reset and started over, or a branch
    a person made)."""
    from connectors.git import git_ops
    candidate, n = name, 1
    while any(r is not None and git_ops.branch_exists(r, candidate) for r in repos):
        n += 1
        candidate = f"{name}-{n}"
    return candidate


def _head(repo_dir: Path) -> str:
    from connectors.git import git_ops
    try:
        return git_ops.head_sha(repo_dir) or ""
    except git_ops.GitOpsError:
        return ""     # a repository without a commit yet


def _log(task: Any, kind: str, message: str, **extra) -> None:
    try:
        from tasks import service as _ts
        _ts.append_task_activity_log(task.id, kind, message, **extra)
    except Exception:  # noqa: BLE001 - the history line is a courtesy
        log.debug("activity log failed for %s", getattr(task, "id", None), exc_info=True)


def _commits_work(agent_id: str) -> bool:
    """Whether a run of *agent_id* gets the task a folder: the agent holds
    the commit tool, or it is a flow, a team or a loop."""
    if agent_id == EXECUTOR:
        return True
    try:
        from agents.registry import get_agent
        spec = get_agent(agent_id)
        return COMMIT_TOOL in (getattr(spec, "tools", None) or [])
    except Exception:  # noqa: BLE001 - an unreadable agent is one that does not commit
        log.debug("agent lookup failed for %s", agent_id, exc_info=True)
        return False


def _base_branch(root: Any, source: Path) -> str:
    """The branch of the project's repository the task's copy starts from:
    the branch of a task this one depends on, when that one has a branch
    there (its work is what this one builds on), else none, which is the
    branch the project's working copy is on."""
    from connectors.git import git_ops
    from tasks import service as _ts
    for dep_id in getattr(root, "depends", None) or []:
        dep = _ts.get_task(dep_id)
        branch = str((getattr(root_of(dep), "git", None) or {}).get("branch") or "") if dep else ""
        if branch and git_ops.branch_exists(source, branch):
            return branch
    return ""


def _make_folder(task: Any, root: Any, rec: Dict[str, Any], project: Any, source: Path) -> Dict[str, Any]:
    """Make the folder of *root*'s tree with a copy of the repository
    *source* in it, and return the record with it."""
    from connectors.git import git_ops
    from workspace import project_folder_name

    ws = _workspace_folder(root)
    if ws is None:
        raise BranchError(f"Workspace {getattr(root, 'workspace', '')!r} has no folder")
    key = re.sub(r"[^a-zA-Z0-9._-]+", "-", str(getattr(root, "key", "") or "") or str(root.id)[:8]).strip("-")
    parent = ws / TASKS_DIR / project_folder_name(project.name)
    folder, n = parent / key, 1
    while folder.exists():
        n += 1
        folder = parent / f"{key}-{n}"
    name = source.resolve().name or "repo"

    # A task that had a branch before (its folder was removed when it was
    # done) goes on from that branch; a new one starts from its base.
    own = str(rec.get("branch") or "")
    resumed = bool(own) and git_ops.branch_exists(source, own)
    start = own if resumed else _base_branch(root, source)
    folder.mkdir(parents=True)
    try:
        git_ops.clone_local(source, folder / name, branch=start or None)
    except Exception:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    rec = dict(rec)
    rec.update({"folder": folder.relative_to(ws).as_posix(), "repo": name, "started": True})
    if not resumed:
        rec.update({"base": start or git_ops.current_branch(source), "base_sha": _head(folder / name),
                    "branch": "", "head": ""})
    _log(task, "git_folder",
         f"The task works in a copy of the repository of its own, {rec['folder']}/{name}, "
         f"made from {start or rec.get('base') or 'the commit checked out'}",
         folder=rec["folder"], base=start or rec.get("base") or "")
    return rec


def before_run(task: Any, agent_id: str) -> None:
    """Give a run of *task* by *agent_id* the task's own copy of the
    repository to work in, making it when the task has none yet and the
    agent is one that commits. The project's own working copy is not
    touched, and nothing is committed.

    Raises :class:`BranchError` when the copy cannot be made: the run is not
    started. Anything else that goes wrong is logged and the run starts
    where it would have without this.
    """
    from tasks.models import REVIEW_AGENTS
    if agent_id in _CONTROL_AGENTS or not tracked(task):
        return
    from connectors.git import git_ops
    try:
        root = root_of(task)
        rec = dict(getattr(root, "git", None) or {})
        if folder_of(root) is None:
            if agent_id in REVIEW_AGENTS or not _commits_work(agent_id):
                return          # reads the project's own copy, as before
            project = _project_of(task)
            source = project_repo(project)
            if source is None:
                return          # no clone to copy: nothing to commit to either
            rec = _make_folder(task, root, rec, project, source)
        ws = _workspace_folder(root)
        copy = ws / str(rec["folder"]) / str(rec["repo"]) if ws is not None else None
        # The commit the run starts on: a commit the agent makes with its own
        # git command is told from the tool's by it.
        rec["at_start"] = _head(copy) if copy is not None else ""
        _save(root, rec)
    except BranchError:
        raise
    except (git_ops.GitOpsError, OSError) as e:
        raise BranchError(f"The task's own copy of the repository could not be made: {e}") from e
    except Exception:  # noqa: BLE001 - bookkeeping; the run starts where it would have
        log.warning("folder preparation failed for task %s", getattr(task, "id", None), exc_info=True)


def _message(task: Any, root: Any, said: str, agent_id: str, run_id: str) -> str:
    """The commit message: the task's key and what the agent said it changed
    (the task's title when it said nothing), then who made it."""
    key = str(getattr(task, "key", "") or "") or str(task.id)[:8]
    said = " ".join(str(said or "").split())
    subject = f"{key}: {said or str(getattr(task, 'title', '') or 'task').strip()}"
    if len(subject) > 100:
        subject = subject[:99] + "…"
    lines = [subject, "", f"Task {key}" + (f", part of {root.key or str(root.id)[:8]}" if root.id != task.id else "")]
    if agent_id:
        lines.append(f"Committed by the agent {agent_id}" + (f", run {run_id}" if run_id else ""))
    return "\n".join(lines)


def _commit(task: Any, repo_dir: Path, *, message: str = "", agent_id: str = "",
            run_id: str = "") -> Optional[Dict[str, Any]]:
    """Commit what is changed in the task's copy to the task's branch,
    making the branch when this is its first commit, and bring the branch
    into the project's repository. Returns the commit's entry, None when
    there was nothing to commit."""
    from connectors.git import git_ops

    root = root_of(task)
    rec = dict(getattr(root, "git", None) or {})
    project = _project_of(task)
    source = project_repo(project) if project is not None else None
    head = _head(repo_dir)
    branch = str(rec.get("branch") or "")
    has_branch = bool(branch) and git_ops.branch_exists(repo_dir, branch)
    # A commit the agent made with its own git command: nothing is left to
    # commit, but the work is there and it is the task's.
    own = bool(head) and bool(rec.get("at_start")) and head != rec.get("at_start") and head != rec.get("head")
    if not git_ops.work_paths(repo_dir) and not own:
        return None

    if not has_branch:
        branch = _free_name(branch_name(root), repo_dir, source)
        git_ops.new_branch(repo_dir, branch)
        rec["branch"] = branch
    elif git_ops.current_branch(repo_dir) != branch:
        git_ops.checkout(repo_dir, branch)      # a command of the run left the task's branch

    files: List[str] = []
    sha = head
    try:
        sha, files = git_ops.commit_work(repo_dir, _message(task, root, message, agent_id, run_id))
    except git_ops.NothingToCommit:
        if not own:
            _save(root, rec)
            return None
    # Into the project's repository, under the same name: its Repository tab
    # lists the branch and can push it. Its working copy is not touched,
    # unless it has this very branch checked out: then the checkout moves
    # forward with the branch (git_ops.take_branch).
    in_project, why = False, ""
    if source is not None:
        try:
            git_ops.take_branch(source, repo_dir, branch)
            in_project = True
        except git_ops.GitOpsError as e:
            why = str(e)
    entry = {
        "sha": sha, "task_id": str(task.id), "run_id": run_id, "agent": agent_id,
        "files": files[:MAX_COMMIT_FILES], "files_count": len(files),
        "at": datetime.now(timezone.utc).isoformat(), "reviewed": False,
    }
    if not files:
        entry["own"] = True      # the agent's own git commit, taken as it is
    rec["head"] = sha
    rec["commits"] = [*(rec.get("commits") or []), entry][-MAX_COMMITS:]
    _save(root, rec)
    what = f"{len(files)} file(s)" if files else "the agent's own commit"
    # A commit the project's repository did not get is said in the task's
    # history, with git's reason: the Repository tab and a version built
    # from the branch would otherwise show the commit before it, silently.
    missing = "" if in_project or source is None else (
        f". The project's repository does not have this commit yet: {why or 'git refused'}")
    _log(task, "git_commit", f"Committed {what} to branch {branch} ({sha[:8]}){missing}",
         branch=branch, sha=sha, files=len(files), run_id=run_id, agent=agent_id,
         **({} if in_project or source is None else {"in_project": False, "why": why or "git refused"}))
    return {**entry, "branch": branch, "base": rec.get("base") or "", "in_project": in_project, "why": why}


@remote_state.hub_call("task:task_id")
def commit_for_agent(task_id: str, message: str = "", agent_id: str = "", run_id: str = "") -> Dict[str, Any]:
    """An agent's commit of the task's work (the tool ``commit_task_work``).

    ``{"ok": True, "committed": True, "branch", "base", "sha", "files",
    "files_count", "in_project"}``, ``{"ok": True, "committed": False,
    "message"}`` when nothing is uncommitted, or ``{"ok": False, "error",
    "code"}``. Where the run has no database (a container) the call is made
    on the hub, which is where the project's repository is.
    """
    from uuid import UUID
    from connectors.git import git_ops
    from tasks import service as _ts

    try:
        task = _ts.get_task(UUID(str(task_id)))
    except ValueError:
        task = None
    if task is None:
        return {"ok": False, "code": "not_found", "error": f"Task {task_id!r} not found"}
    repo_dir = repo_of(task)
    if repo_dir is None:
        return {"ok": False, "code": "no_repository", "error": (
            "This task has no copy of a repository to commit in: its project has no repository, "
            "the clone is not there, or the project switched task branches off. Finish without a "
            "commit and say so.")}
    try:
        entry = _commit(task, repo_dir, message=message, agent_id=agent_id, run_id=run_id)
    except git_ops.GitOpsError as e:
        _log(task, "git_commit_failed", f"The work could not be committed to the task's branch: {e}",
             agent=agent_id, run_id=run_id)
        return {"ok": False, "code": "git_error", "error": f"git refused the commit: {e}"}
    if entry is None:
        rec = record(task)
        return {"ok": True, "committed": False, "branch": rec.get("branch") or "", "message": (
            "Nothing to commit: every change of this task in the repository is already committed"
            + (f" on the branch {rec['branch']}." if rec.get("branch") else ", or it changed nothing there."))}
    out = {"ok": True, "committed": True, "branch": entry["branch"], "base": entry["base"],
           "sha": entry["sha"], "files": entry["files"], "files_count": entry["files_count"],
           "in_project": entry["in_project"]}
    if not entry["in_project"]:
        out["note"] = ("The commit is in the task's copy. The branch could not be brought into the "
                       f"project's repository ({entry['why'] or 'the clone is not there'}): say so in your report.")
    return out


@remote_state.hub_call("task:task_id")
def review_material(task_id: str) -> str:
    """For a reviewer's instruction: the task's branch, its commits, what
    they changed since the copy was made (the diff, cut to a size a prompt
    carries) and what of the work is not committed. Read from the task's
    copy, on the hub. Empty for a task without one, or with nothing
    committed and nothing changed."""
    from uuid import UUID
    from connectors.git import git_ops
    from tasks import service as _ts

    try:
        task = _ts.get_task(UUID(str(task_id)))
    except ValueError:
        return ""
    if task is None:
        return ""
    try:
        repo_dir = repo_of(task)
        if repo_dir is None:
            return ""
        rec = record(task)
        branch = str(rec.get("branch") or "")
        commits = [c for c in rec.get("commits") or [] if c.get("task_id") == str(task.id)]
        loose = git_ops.work_paths(repo_dir)
        if not commits and not loose:
            return ""
        lines: List[str] = [
            f"The task works in a copy of the repository of its own, the folder `{rec.get('repo')}/` of "
            "your working folder: the commands you run check this code, and no other task writes there."]
        if branch and commits:
            lines.append(f"The work is committed on the branch `{branch}`"
                         + (f", which started from `{rec['base']}`." if rec.get("base") else "."))
            lines.append("The commits of this task:")
            for c in commits:
                state = "passed by an earlier review" if c.get("reviewed") else "not reviewed yet"
                made = "the agent's own git commit" if c.get("own") else f"{int(c.get('files_count') or 0)} file(s)"
                lines.append(f"- {str(c.get('sha') or '')[:8]} by {c.get('agent') or 'an agent'}: {made}, {state}")
            base = str(rec.get("base_sha") or "")
            diff = git_ops.diff_since(repo_dir, base, limit=REVIEW_DIFF_CHARS) if base else ""
            if diff:
                lines.append("What the branch changed since it started. This diff is your review scope:")
                lines.append("```diff\n" + diff + "\n```")
        else:
            lines.append("Nothing of this task is committed yet.")
        if loose:
            lines.append(
                "Changed in the working tree and NOT committed (" + str(len(loose)) + " file(s)): "
                + ", ".join(loose[:30]) + (" ..." if len(loose) > 30 else "")
                + ". They are in your scope too: read them. When you pass the work, commit them "
                "with `commit_task_work` before you record the verdict.")
        return "\n".join(lines)
    except Exception:  # noqa: BLE001 - a section of a prompt; the review goes on without it
        log.debug("review material failed for task %s", task_id, exc_info=True)
        return ""


def reviewer_section(task: Any) -> str:
    """For a reviewer's instruction: :func:`review_material` of the task."""
    return review_material(str(task.id))


def unreviewed(task: Any) -> bool:
    """Whether *task* has commits no review has passed yet."""
    return any(c.get("task_id") == str(task.id) and not c.get("reviewed")
               for c in record(task).get("commits") or [])


def review_passed(task: Any) -> None:
    """Mark the commits of *task* as reviewed. Never raises."""
    try:
        root = root_of(task)
        rec = dict(getattr(root, "git", None) or {})
        mine = [c for c in rec.get("commits") or [] if c.get("task_id") == str(task.id) and not c.get("reviewed")]
        if not mine:
            return
        for c in mine:
            c["reviewed"] = True
        rec["reviewed"] = rec.get("head")
        _save(root, rec)
        _log(task, "git_reviewed",
             f"Review passed for {len(mine)} commit(s) on branch {rec.get('branch')} "
             f"(up to {str(rec.get('head') or '')[:8]}). Nothing was pushed.",
             branch=rec.get("branch"), sha=rec.get("head"))
    except Exception:  # noqa: BLE001 - a mark on the record; the verdict stands without it
        log.debug("review mark failed for task %s", getattr(task, "id", None), exc_info=True)


_LIVE = frozenset({"pending", "queued", "leased", "assigned", "starting", "running", "stop",
                   "awaiting_approval", "awaiting_input"})


def _live_runs(root: Any, but: str = "") -> bool:
    """Whether a run of the tree of *root* other than ``but`` is going, or
    waits for a person's answer."""
    from tasks import service as _ts
    try:
        return any(str(r.get("status") or "") in _LIVE and str(r.get("run_id") or "") != str(but)
                   for r in _ts.get_task_runs(root.id, include_subtasks=True))
    except Exception:  # noqa: BLE001 - unreadable runs: the folder stays
        log.debug("run list failed for %s", getattr(root, "id", None), exc_info=True)
        return True


def release(task: Any, *, unused_only: bool = False, but_run: str = "") -> bool:
    """Remove the folder of *task*'s tree when nothing would be lost with
    it: no run of the tree is going, nothing in the copy is uncommitted, and
    every commit of it is in the project's repository. ``unused_only``
    removes only a copy the task committed nothing in (after a run that
    changed nothing). Returns True when the folder was removed. Never raises.
    """
    try:
        root = root_of(task)
        rec = dict(getattr(root, "git", None) or {})
        folder = folder_of(root)
        if folder is None:
            return False
        if _live_runs(root, but=but_run):
            return False
        from connectors.git import git_ops
        repo_dir = folder / str(rec.get("repo") or "")
        if (repo_dir / ".git").exists():
            head = _head(repo_dir)
            moved = bool(rec.get("branch")) or head != str(rec.get("base_sha") or head)
            if git_ops.work_paths(repo_dir):
                return False                    # work nobody committed
            if unused_only and (rec.get("commits") or moved):
                return False
            if moved:
                project = _project_of(root)
                source = project_repo(project) if project is not None else None
                if source is None or git_ops.branch_sha(source, str(rec.get("branch") or "")) != head:
                    return False                # a commit the project's repository does not have
        ws = _workspace_folder(root)
        if ws is None or (ws / TASKS_DIR).resolve() not in folder.resolve().parents:
            return False                        # never a folder outside the tasks' own
        shutil.rmtree(folder)
        rec.pop("folder", None)
        _save(root, rec)
        _log(root, "git_folder_removed",
             "The task's copy of the repository was removed: nothing in it was left uncommitted"
             + (f", and its branch {rec['branch']} is in the project's repository" if rec.get("branch") else ""))
        return True
    except Exception:  # noqa: BLE001 - housekeeping; a folder that stays loses nothing
        log.debug("folder release failed for task %s", getattr(task, "id", None), exc_info=True)
        return False
