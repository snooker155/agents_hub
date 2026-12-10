"""The whole cycle of a coding task, with real processes: the coding agent
works in the task's own copy of the project's repository and commits its
work to the task's branch; the reviewer, assigned as an orchestrator assigns
it, runs the project's check itself in that copy; the hub reads the verdict
back; after a failed review the developer is assigned again with the
findings, fixes and commits, and the next review passes. A second task of
the same project goes on in between, in a copy of its own (tasks/branch.py,
tasks/review.py, tasks/checks.py, tools/task_commit.py,
managers/runs/task_finalize.py).

Each agent run is ``runtime/agent_run.py`` as a container runs it, with no
database and a scripted model (tests/remote_harness.py); the repositories
and the commands are real. The hub commits nothing and starts no agent by
itself: every commit here is an agent's ``commit_task_work`` call, and every
run starts because the test assigned the agent, as an orchestrator's
``assign_agent_tool`` does.
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List
from uuid import UUID, uuid4

import pytest

from common import run_tokens
from connectors.git import git_ops
from remote_harness import child_env, hub_server, misses
from tasks import branch
from tasks import service as ts
from tasks.models import TaskStatus

CHECK = 'python3 -c "import flag; assert flag.FLAG"'


def _git(repo_dir: Path, *args: str) -> str:
    result = subprocess.run(["git", *args], cwd=str(repo_dir), capture_output=True, text=True)
    assert result.returncode == 0, f"git {' '.join(args)} failed: {result.stderr}"
    return result.stdout.strip()


@pytest.fixture
def shop(tmp_path, reopen_db):
    """Workspace ``acme`` with a project: a repository on ``main`` in
    ``<project folder>/repo`` and one check of its own. ``(project, project folder,
    repository folder)``."""
    (tmp_path / "hubroot").mkdir()
    reopen_db(tmp_path / "hubroot" / "agents_hub.db")
    from common.bootstrap import seed_registry_from_bootstrap
    from common.paths import PROJECTS_FILE
    from projects.models import Project, RepoConfig
    from projects.storage import ProjectStore
    from workspace.storage import create_workspace_folder
    seed_registry_from_bootstrap()
    name = f"shop{uuid4().hex[:6]}"      # the test session shares one workspaces root
    folder = create_workspace_folder("acme") / name
    repo = folder / "repo"
    repo.mkdir(parents=True)
    _git(repo, "init", "-q")
    _git(repo, "config", "user.email", "person@example.com")
    _git(repo, "config", "user.name", "Person")
    (repo / "README.md").write_text("shop\n")
    _git(repo, "add", ".")
    _git(repo, "commit", "-q", "-m", "initial")
    _git(repo, "branch", "-M", "main")
    project = Project(name=name, type="code", workspace="acme",
                      repo=RepoConfig(type="local", branch="main", local_path=f"{name}/repo"),
                      checks={"setup": [], "commands": [CHECK]})
    ProjectStore(path=PROJECTS_FILE).add(project)
    return project, folder, repo


def _run(tmp_path: Path, agent: str, task_id: str, folder: Path, *, run_id: str, script: List[Any],
         desc: str = "") -> List[str]:
    """One run of ``agent`` on the task, in ``folder`` (where the launcher
    starts it), to its end. ``desc`` is what the assignment gave the run to
    read first (the launcher passes it as ``--desc``). Returns what the
    model was sent, a text per request."""
    from workspace.storage import WORKSPACES_ROOT
    with hub_server(script) as hub:
        token = run_tokens.mint(run_id=run_id, workspace="acme")
        root = tmp_path / f"child-{run_id}"
        env = child_env(hub["url"], token, workspace="acme", root=root)
        # As the launcher starts a task's run: in its folder, with the
        # workspaces where the process's own state root has them (a
        # container gets its folder as a mount). A command then starts there too.
        (root / "workspaces").symlink_to(Path(WORKSPACES_ROOT), target_is_directory=True)
        out = subprocess.run(
            [sys.executable, "-m", "runtime.agent_run", agent, "--task-id", task_id,
             "--workspace", str(folder), "--run-id", run_id, "--provider", "openai", "--model", "gpt-4o-mini",
             *(["--desc", desc] if desc else [])],
            cwd=str(folder), env=env, capture_output=True, text=True, timeout=180)
        sent = [json.dumps(s.get("body"), ensure_ascii=False) for s in hub["seen"]
                if s.get("path") == "/v1/chat/completions"]
    text = out.stdout + out.stderr
    assert not misses(text), "\n".join(misses(text)) + "\n" + text[-4000:]
    assert out.returncode == 0, text[-4000:]
    return sent


@pytest.fixture
def launcher(monkeypatch, tmp_path, shop):
    """The hub's launcher, with a scripted model behind every run it
    starts: each launch takes the next script from ``launcher.scripts`` and
    runs that agent's process to its end. ``launcher.launched`` lists the
    launches, ``launcher.sent`` what each run's model was sent."""
    import agents.agent_launcher as real
    _project, folder, _repo = shop

    class Launcher:
        scripts: List[List[Any]] = []
        launched: List[tuple] = []
        sent: List[List[str]] = []
        pending: List[tuple] = []

        def run_pending(self):
            """Run what was launched, after the assignment that launched it
            has been recorded (a real launch returns before the run ends)."""
            while self.pending:
                agent_id, task_id, run_id, script, desc, where = self.pending.pop(0)
                self.sent.append(_run(tmp_path, agent_id, task_id, where, run_id=run_id, script=script,
                                      desc=desc))

    state = Launcher()

    def start_run(task_id, agent_id, params=None, run_id=None):
        from managers.run_manager import new_unique_run_id, open_run
        from workspace import resolve_task_workspace
        # As prepare_run does before any run of a task: the task's own copy
        # of the repository, then the folder the run works in.
        branch.before_run(ts.get_task(UUID(str(task_id))), agent_id)
        where = resolve_task_workspace(ts.get_task(UUID(str(task_id))))[1]
        run_id = run_id or new_unique_run_id()
        open_run(run_id, agent_id, task_id=str(task_id), workspace="acme", status="starting",
                 link_to_session=False)
        state.launched.append((str(task_id), agent_id))
        state.pending.append((agent_id, str(task_id), run_id, state.scripts.pop(0),
                              str((params or {}).get("description") or ""), where))
        return run_id, "session"

    monkeypatch.setattr(real, "start_run", start_run)
    return state


def _task(project):
    task = ts.create_task("Add the flag", "flag.py has to say FLAG = True", workspace="acme",
                          project_id=project.id)
    # The person switched auto mode on: the checks run without a card.
    ts.update_task(task.id, auto_approve=True)
    return task


def _assign(launcher, task, agent_id: str, script: List[Any]) -> List[str]:
    """Assign ``agent_id`` to the task, as an orchestrator's
    ``assign_agent_tool`` does, and let its run go to its end. Returns what
    the run's model was sent."""
    from tasks.assign import assign_agent_to_task
    from tasks.serialize import task_to_dict
    launcher.scripts.append(script)
    assign_agent_to_task(task.id, agent_id, None, task_to_dict=task_to_dict)
    launcher.run_pending()
    return launcher.sent[-1]


TYPED = f"cd repo && {CHECK}"
CHECKS = {"tool": "run_commands", "args": {"commands": [TYPED]}}


def _write(content: str) -> Dict[str, Any]:
    return {"tool": "write_file", "args": {"path": "repo/flag.py", "content": content}}


def _commit(message: str) -> Dict[str, Any]:
    return {"tool": "commit_task_work", "args": {"message": message}}


def _reviewer_script(task) -> List[Any]:
    """A reviewer that runs the project's check and writes "reviewed",
    whatever the check said."""
    tid = str(task.id)
    return [
        {"tool": "update_task", "args": {"id": tid, "status": "reviewing"}},
        CHECKS,
        {"tool": "update_task", "args": {"id": tid, "status": "reviewed"}},
        "The change is in place.",
    ]


def _copy(task) -> Path:
    copy = branch.repo_of(ts.get_task(task.id))
    assert copy is not None
    return copy


def test_the_coder_commits_in_its_own_copy_and_the_assigned_reviewer_passes_the_work(shop, tmp_path, launcher):
    project, folder, repo = shop
    task = _task(project)

    sent = _assign(launcher, task, "swe_agent", [
        _write("FLAG = True\n"), CHECKS, _commit("say FLAG = True"),
        "I wrote repo/flag.py and committed it.\nSTATUS: done",
    ])

    # The worker was told the project's check, that it is in its own copy and that the commit is its own to make.
    assert "THE PROJECT'S OWN CHECKS" in sent[0] and "cd repo && python3 -c" in sent[0]
    assert "the task's own copy of the repository" in sent[0] and "commit it with `commit_task_work`" in sent[0]
    # Its commit is on the task's branch, in its copy and in the project's repository.
    after = ts.get_task(task.id)
    name = after.git["branch"]
    copy = _copy(task)
    assert name == f"agent/{after.key.lower()}-add-the-flag" and git_ops.current_branch(copy) == name
    assert [c["agent"] for c in after.git["commits"]] == ["swe_agent"]
    assert _git(copy, "log", "-1", "--format=%s") == f"{after.key}: say FLAG = True"
    assert git_ops.branch_sha(repo, name) == after.git["head"] and git_ops.work_paths(copy) == []
    # The project's own working copy was not touched.
    assert git_ops.current_branch(repo) == "main" and not (repo / "flag.py").exists()
    assert _git(repo, "log", "--format=%s", "main") == "initial" and git_ops.work_paths(repo) == []
    # The work is resolved and nobody started a review of it.
    assert after.status == TaskStatus.resolved and launcher.launched == [(str(task.id), "swe_agent")]

    reviewer_saw = _assign(launcher, task, "code_reviewer", _reviewer_script(task))[0]

    assert "THE TASK'S BRANCH" in reviewer_saw and name in reviewer_saw and "+FLAG = True" in reviewer_saw
    assert "turned into a block" in reviewer_saw
    done = ts.get_task(task.id)
    assert done.status == TaskStatus.reviewed and done.review_cycles == 0
    assert all(c["reviewed"] for c in done.git["commits"])
    kinds = [e.get("type") for e in ts.get_task_activity_log(task.id)]
    assert "git_folder" in kinds and "git_commit" in kinds and "git_reviewed" in kinds and "auto_review" not in kinds
    assert launcher.launched == [(str(task.id), "swe_agent"), (str(task.id), "code_reviewer")]


def test_a_failed_check_blocks_the_review_and_the_reassigned_coder_fixes_it(shop, tmp_path, launcher):
    project, folder, repo = shop
    task = _task(project)
    _assign(launcher, task, "swe_agent", [
        _write("FLAG = False\n"), _commit("add the flag"), "Done.\nSTATUS: done"])

    # The reviewer writes "reviewed" although the check it ran exited 1.
    _assign(launcher, task, "code_reviewer", _reviewer_script(task))

    blocked = ts.get_task(task.id)
    assert blocked.status == TaskStatus.blocked and len(launcher.launched) == 2      # nobody was started for it
    assert "did not all exit 0" in blocked.blocked_reason and "exit 1" in blocked.blocked_reason
    assert "AssertionError" in blocked.blocked_reason
    assert not any(c["reviewed"] for c in blocked.git["commits"])

    # Meanwhile another task of the same project is worked on, in a copy of its own.
    other = ts.create_task("Add a note", "notes.py", workspace="acme", project_id=project.id)
    ts.update_task(other.id, auto_approve=True)
    _assign(launcher, other, "swe_agent", [
        {"tool": "write_file", "args": {"path": "repo/notes.py", "content": "NOTE = 1\n"}},
        _commit("add a note"), "Done.\nSTATUS: done"])

    # The orchestrator sends the first task back to the developer: the findings are its instruction.
    sent = _assign(launcher, task, "swe_agent", [
        _write("FLAG = True\n"), CHECKS, _commit("the flag is True"), "Fixed.\nSTATUS: done"])
    assert "did not all exit 0" in sent[0] and "exit 1" in sent[0]
    fixed = ts.get_task(task.id)
    assert fixed.status == TaskStatus.resolved
    assert [c["agent"] for c in fixed.git["commits"]] == ["swe_agent", "swe_agent"]

    _assign(launcher, task, "code_reviewer", _reviewer_script(task))
    done = ts.get_task(task.id)
    assert done.status == TaskStatus.reviewed and done.review_cycles == 0
    assert all(c["reviewed"] for c in done.git["commits"])
    # Two branches in the project's repository, each with its own task's files alone.
    mine, theirs = done.git["branch"], ts.get_task(other.id).git["branch"]
    assert _git(repo, "show", f"{mine}:flag.py") == "FLAG = True"
    assert _git(repo, "ls-tree", "-r", "--name-only", mine).split() == ["README.md", "flag.py"]
    assert _git(repo, "ls-tree", "-r", "--name-only", theirs).split() == ["README.md", "notes.py"]
    assert git_ops.current_branch(repo) == "main" and git_ops.work_paths(repo) == []


def test_a_run_that_did_not_commit_leaves_its_work_in_the_tasks_copy(shop, tmp_path, launcher):
    project, folder, repo = shop
    task = _task(project)

    _assign(launcher, task, "swe_agent", [_write("FLAG = True\n"), "I wrote repo/flag.py.\nSTATUS: done"])

    done = ts.get_task(task.id)
    copy = _copy(task)
    assert done.status == TaskStatus.resolved and not done.git.get("commits")
    assert git_ops.work_paths(copy) == ["flag.py"] and _git(copy, "log", "--format=%s") == "initial"
    assert git_ops.work_paths(repo) == [] and _git(repo, "branch", "--format=%(refname:short)") == "main"
