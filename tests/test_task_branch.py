"""A task's own copy of its project's repository and its branch; commits made
by an agent's tool call and never by the hub; a reviewer that only an
orchestrator or a person starts; and a project's own checks (tasks/branch.py,
tasks/review.py, tasks/checks.py, tools/task_commit.py,
managers/runs/task_finalize.py).

Every test works on a real repository, as tests/test_git_publish.py does:
nothing of git is mocked and nothing leaves the machine. An agent's run is a
run record closed by the test; no model is called.
"""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest

BACKEND = str(Path(__file__).resolve().parents[1] / "dashboard" / "backend")
if BACKEND not in sys.path:
    sys.path.insert(0, BACKEND)

from connectors.git import git_ops
from managers import run_manager as rm
from tasks import branch, checks, review
from tasks import service as ts
from tasks.models import TaskStatus
from workspace import resolve_task_workspace


def _git(repo_dir: Path, *args: str) -> str:
    result = subprocess.run(["git", *args], cwd=str(repo_dir), capture_output=True, text=True)
    assert result.returncode == 0, f"git {' '.join(args)} failed: {result.stderr}"
    return result.stdout.strip()


@pytest.fixture(autouse=True)
def agents(monkeypatch):
    """The agents these tests name, without the bootstrap seed: the coder
    and the reviewer hold the commit tool, the researcher does not."""
    import agents.registry as registry
    tools = {"swe_agent": ["write_file", "commit_task_work"], "code_reviewer": ["read_file", "commit_task_work"],
             "researcher": ["read_file", "write_file"]}
    monkeypatch.setattr(registry, "get_agent",
                        lambda agent_id: SimpleNamespace(id=agent_id, tools=tools.get(agent_id, [])))
    # No docker as far as these tests go, whatever the machine has: a project
    # with install commands would otherwise get a test environment
    # (tasks/test_env.py, tests/test_test_env.py), and the checks read here
    # are the ones of a run without one.
    from tasks import test_env
    monkeypatch.setattr(test_env, "docker_ready", lambda: False)


@pytest.fixture
def project():
    """A project with a repository on ``main``, in ``repo`` inside its
    project folder: ``(project, the project's own repository)``."""
    from common.paths import PROJECTS_FILE
    from projects.models import Project, RepoConfig
    from projects.storage import ProjectStore
    from workspace.storage import WORKSPACES_ROOT

    tag = uuid4().hex[:8]
    ws_name, name = f"branch_ws_{tag}", f"shop{tag}"
    repo_dir = WORKSPACES_ROOT / ws_name / name / "repo"
    repo_dir.mkdir(parents=True)
    _git(repo_dir, "init", "-q")
    _git(repo_dir, "config", "user.email", "person@example.com")
    _git(repo_dir, "config", "user.name", "Person")
    (repo_dir / "README.md").write_text("hello\n")
    (repo_dir / "app.py").write_text("print('one')\n")
    _git(repo_dir, "add", ".")
    _git(repo_dir, "commit", "-q", "-m", "initial")
    _git(repo_dir, "branch", "-M", "main")
    proj = Project(name=name, type="code", workspace=ws_name,
                   repo=RepoConfig(type="local", branch="main", local_path=f"{name}/repo"))
    ProjectStore(path=PROJECTS_FILE).add(proj)
    return proj, repo_dir


def _task(project, title="Add the flag", **kw):
    proj, _ = project
    return ts.create_task(title, workspace=proj.workspace, project_id=proj.id, **kw)


def _copy(task) -> Path:
    """The task's own copy of the repository."""
    copy = branch.repo_of(ts.get_task(task.id))
    assert copy is not None, "the task has no copy of the repository"
    return copy


def _start(task, agent="swe_agent") -> Path:
    """What the launcher does before a run of ``agent`` on the task; the
    folder the run then works in."""
    branch.before_run(ts.get_task(task.id), agent)
    return resolve_task_workspace(ts.get_task(task.id))[1]


def _write(task, files: dict) -> None:
    for name, text in files.items():
        path = _copy(task) / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)


def _commit(task, agent="swe_agent", message="add the flag"):
    """The agent's ``commit_task_work`` call, as the tool makes it."""
    return branch.commit_for_agent(str(task.id), message=message, agent_id=agent, run_id=f"run-{uuid4().hex[:6]}")


def _work(task, files: dict, agent="swe_agent"):
    """One work run on the task: its folder is prepared as the launcher
    prepares it, the files are written in its copy, and the agent commits
    them. Returns the commit tool's answer."""
    _start(task, agent)
    _write(task, files)
    return _commit(task, agent)


# ── git_ops ──────────────────────────────────────────────────────────────────

def test_commit_work_leaves_out_packages_and_secrets(project):
    _, repo = project
    (repo / "app.py").write_text("print('two')\n")
    (repo / ".env").write_text("TOKEN=1\n")
    (repo / "node_modules" / "left-pad").mkdir(parents=True)
    (repo / "node_modules" / "left-pad" / "index.js").write_text("x\n")
    (repo / "web" / "node_modules").mkdir(parents=True)
    (repo / "web" / "node_modules" / "a.js").write_text("x\n")
    (repo / "web" / "page.js").write_text("y\n")

    assert sorted(git_ops.work_paths(repo)) == ["app.py", "web/page.js"]
    sha, files = git_ops.commit_work(repo, "work")

    assert sorted(files) == ["app.py", "web/page.js"]
    assert _git(repo, "show", "--name-only", "--format=", sha).split() == ["app.py", "web/page.js"]
    assert git_ops.work_paths(repo) == []
    assert (repo / ".env").exists() and (repo / "node_modules" / "left-pad" / "index.js").exists()
    with pytest.raises(git_ops.NothingToCommit):
        git_ops.commit_work(repo, "again")


def test_a_local_copy_has_its_own_git_and_gives_its_branch_back(project, tmp_path):
    _, repo = project
    (repo / "app.py").write_text("a person's edit, not committed\n")
    copy = tmp_path / "copy"

    git_ops.clone_local(repo, copy)

    assert (copy / ".git").is_dir()                        # not a link into the source
    assert (copy / "app.py").read_text() == "print('one')\n"   # the committed state
    assert _git(copy, "config", "user.name") == "Person"
    (copy / "new.py").write_text("1\n")
    git_ops.new_branch(copy, "agent/x")
    sha, _files = git_ops.commit_work(copy, "new")
    git_ops.take_branch(repo, copy, "agent/x")

    assert git_ops.branch_sha(repo, "agent/x") == sha
    # The source's working copy is where it was, the person's edit with it.
    assert git_ops.current_branch(repo) == "main" and not (repo / "new.py").exists()
    assert (repo / "app.py").read_text() == "a person's edit, not committed\n"


# ── the task's own copy ──────────────────────────────────────────────────────

def test_a_task_that_writes_code_gets_a_copy_of_the_repository_of_its_own(project):
    proj, repo = project
    (repo / "README.md").write_text("a person's edit, not committed\n")
    t = _task(project)

    folder = _start(t)

    rec = ts.get_task(t.id).git
    assert rec["folder"] == f".tasks/{proj.name}/{t.key}" and rec["repo"] == "repo" and rec["base"] == "main"
    assert folder.name == t.key and (folder / "repo" / ".git").is_dir()
    assert (folder / "repo" / "README.md").read_text() == "hello\n"
    # The project's own copy is not touched: same branch, the person's edit in place.
    assert git_ops.current_branch(repo) == "main"
    assert (repo / "README.md").read_text() == "a person's edit, not committed\n"
    assert any(e.get("type") == "git_folder" for e in ts.get_task_activity_log(t.id))
    # The next run of the task finds the same folder.
    assert _start(t) == folder and ts.get_task(t.id).git["folder"] == rec["folder"]


def test_an_agent_that_does_not_commit_works_in_the_projects_folder(project):
    proj, repo = project
    t = _task(project, "Summarise the README")

    folder = _start(t, "researcher")

    assert folder == repo.parent.resolve() and not (ts.get_task(t.id).git or {}).get("folder")
    # The reviewer makes no folder either, but works in one the task has.
    assert _start(t, "code_reviewer") == repo.parent.resolve()
    made = _start(t, "swe_agent")
    assert _start(t, "code_reviewer") == made and _start(t, "researcher") == made


def test_an_agents_commit_makes_the_branch_and_the_project_gets_it(project):
    _, repo = project
    t = _task(project)
    answer = _work(t, {"app.py": "print('two')\n", "flag.py": "FLAG = True\n"})

    rec = ts.get_task(t.id).git
    name = f"agent/{t.key.lower()}-add-the-flag"
    assert answer["ok"] and answer["committed"] and answer["in_project"]
    assert answer["branch"] == rec["branch"] == name and rec["head"] == answer["sha"]
    assert sorted(answer["files"]) == ["app.py", "flag.py"] and rec["commits"][0]["reviewed"] is False
    copy = _copy(t)
    assert git_ops.current_branch(copy) == name and git_ops.work_paths(copy) == []
    assert _git(copy, "log", "-1", "--format=%s") == f"{t.key}: add the flag"
    assert "swe_agent" in _git(copy, "log", "-1", "--format=%B")
    # The project's repository has the branch; its working copy did not move.
    assert git_ops.branch_sha(repo, name) == answer["sha"]
    assert git_ops.current_branch(repo) == "main" and git_ops.work_paths(repo) == []
    assert _git(repo, "log", "--format=%s", "main") == "initial" and not (repo / "flag.py").exists()
    assert any(e.get("type") == "git_commit" for e in ts.get_task_activity_log(t.id))
    # A second commit moves the branch on in both.
    _write(t, {"flag.py": "FLAG = False\n"})
    again = _commit(t, message="turn it off")
    assert git_ops.branch_sha(repo, name) == again["sha"] and len(ts.get_task(t.id).git["commits"]) == 2


def test_a_commit_reaches_a_project_that_has_the_tasks_branch_checked_out(project):
    """A person switched the project's copy to the task's branch to look at
    it. Git moves no branch under a checkout, so the task's next commit
    stayed out of the project's repository; the checkout now moves forward
    with the branch."""
    _, repo = project
    t = _task(project)
    first = _work(t, {"flag.py": "FLAG = True\n"})
    name = first["branch"]
    _git(repo, "checkout", "-q", name)
    (repo / "notes.txt").write_text("a person's own file, not committed\n")

    _write(t, {"flag.py": "FLAG = False\n"})
    second = _commit(t, message="turn it off")

    assert second["in_project"] and git_ops.branch_sha(repo, name) == second["sha"]
    # The checkout shows the new commit, and the person's own file is as it was.
    assert git_ops.current_branch(repo) == name and (repo / "flag.py").read_text() == "FLAG = False\n"
    assert (repo / "notes.txt").read_text() == "a person's own file, not committed\n"
    assert _git(repo, "status", "--porcelain") == "?? notes.txt"


def test_a_commit_the_project_could_not_take_is_said_in_the_tasks_history(project):
    """The file the commit changes was edited in the project's checkout of
    the branch: git refuses to move it, the edit stays, and the task's
    history says the project does not have the commit and why."""
    _, repo = project
    t = _task(project)
    first = _work(t, {"flag.py": "FLAG = True\n"})
    name = first["branch"]
    _git(repo, "checkout", "-q", name)
    (repo / "flag.py").write_text("FLAG = 'a person is trying something'\n")

    _write(t, {"flag.py": "FLAG = False\n"})
    second = _commit(t, message="turn it off")

    assert second["ok"] and second["committed"] and second["in_project"] is False
    assert "checked out in the project's repository" in second["note"]
    assert git_ops.branch_sha(repo, name) == first["sha"]
    assert (repo / "flag.py").read_text() == "FLAG = 'a person is trying something'\n"
    entry = [e for e in ts.get_task_activity_log(t.id) if e.get("type") == "git_commit"][-1]
    assert "does not have this commit yet" in entry["message"] and "checked out" in entry["message"]
    assert entry["in_project"] is False and "checked out" in entry["why"]
    assert "in_project" not in [e for e in ts.get_task_activity_log(t.id) if e.get("type") == "git_commit"][0]
    # The commit is the task's all the same, and the next one brings both once the edit is gone.
    assert ts.get_task(t.id).git["head"] == second["sha"]
    _git(repo, "checkout", "-q", "--", "flag.py")
    _write(t, {"flag.py": "FLAG = None\n"})
    third = _commit(t, message="no flag")
    assert third["in_project"] and git_ops.branch_sha(repo, name) == third["sha"]
    assert (repo / "flag.py").read_text() == "FLAG = None\n"


def test_a_commit_with_nothing_changed_makes_no_branch(project):
    _, repo = project
    t = _task(project)
    answer = _work(t, {})
    assert answer["ok"] and answer["committed"] is False and "Nothing to commit" in answer["message"]
    assert not ts.get_task(t.id).git.get("branch") and not git_ops.branch_exists(repo, branch.branch_name(t))


def test_two_tasks_of_one_project_work_side_by_side(project):
    """What one working copy could not do: both tasks are under way at the
    same time, write the same file, and commit in turn. Each branch holds
    its own task's work alone, and each started from ``main``."""
    _, repo = project
    first, second = _task(project, "First"), _task(project, "Second")
    _start(first)
    _start(second)
    _write(first, {"one.py": "1\n", "app.py": "print('first')\n"})
    _write(second, {"two.py": "2\n", "app.py": "print('second')\n"})

    a = _commit(first, message="one")
    _write(second, {"two.py": "2 and more\n"})
    b = _commit(second, message="two")
    _write(first, {"one.py": "1 and more\n"})
    a2 = _commit(first, message="more of one")

    one, two = ts.get_task(first.id).git, ts.get_task(second.id).git
    assert one["folder"] != two["folder"] and one["base"] == two["base"] == "main"
    assert sorted(a["files"]) == ["app.py", "one.py"] and sorted(b["files"]) == ["app.py", "two.py"]
    assert _git(repo, "ls-tree", "-r", "--name-only", one["branch"]).split() == ["README.md", "app.py", "one.py"]
    assert _git(repo, "ls-tree", "-r", "--name-only", two["branch"]).split() == ["README.md", "app.py", "two.py"]
    assert _git(repo, "show", f"{one['branch']}:app.py") == "print('first')"
    assert _git(repo, "show", f"{two['branch']}:app.py") == "print('second')"
    assert _git(repo, "show", f"{one['branch']}:one.py") == "1 and more" and a2["files"] == ["one.py"]
    # Each is its own commits on top of main, and main has none of it.
    assert _git(repo, "rev-list", "--count", f"main..{one['branch']}") == "2"
    assert _git(repo, "rev-list", "--count", f"main..{two['branch']}") == "1"
    assert _git(repo, "merge-base", one["branch"], two["branch"]) == _git(repo, "rev-parse", "main")
    assert git_ops.current_branch(repo) == "main" and git_ops.work_paths(repo) == []


def test_a_task_that_depends_on_another_starts_from_its_branch(project):
    _, repo = project
    first = _task(project, "First")
    _work(first, {"one.py": "1\n"})
    second = _task(project, "Second")
    ts.update_task(second.id, depends=[first.id])

    _start(second)

    rec = ts.get_task(second.id).git
    assert rec["base"] == ts.get_task(first.id).git["branch"]
    assert (_copy(second) / "one.py").read_text() == "1\n"


def test_a_subtask_works_in_the_folder_of_its_parent_and_commits_to_its_branch(project):
    proj, repo = project
    parent = _task(project, "Parent")
    child = ts.create_task("Child", workspace=proj.workspace, project_id=proj.id, parent_id=parent.id)

    folder = _start(child)
    _write(child, {"child.py": "1\n"})
    _commit(child)

    rec = ts.get_task(parent.id).git
    assert folder.name == parent.key and ts.get_task(child.id).git is None
    assert rec["branch"].startswith(f"agent/{parent.key.lower()}")
    assert rec["commits"][0]["task_id"] == str(child.id)
    assert branch.unreviewed(ts.get_task(child.id)) and not branch.unreviewed(ts.get_task(parent.id))


def test_a_commit_the_agent_made_itself_is_the_tasks_work(project):
    _, repo = project
    t = _task(project)
    _start(t)
    copy = _copy(t)
    (copy / "own.py").write_text("1\n")
    _git(copy, "add", "own.py")
    _git(copy, "commit", "-q", "-m", "the agent's own commit")

    answer = _commit(t)

    assert answer["committed"] and answer["files"] == [] and answer["sha"] == _git(copy, "rev-parse", "HEAD")
    assert ts.get_task(t.id).git["commits"][0]["own"]
    assert git_ops.branch_sha(repo, ts.get_task(t.id).git["branch"]) == answer["sha"]


def test_a_project_that_switched_task_branches_off_is_left_alone(project):
    from common.paths import PROJECTS_FILE
    from projects.storage import ProjectStore
    proj, repo = project
    ProjectStore(path=PROJECTS_FILE).update(proj.id, task_branches=False)
    t = _task(project)

    assert _start(t) == repo.parent.resolve() and ts.get_task(t.id).git is None
    (repo / "flag.py").write_text("1\n")
    answer = _commit(t)
    assert answer["ok"] is False and answer["code"] == "no_repository"
    assert git_ops.current_branch(repo) == "main" and git_ops.work_paths(repo) == ["flag.py"]


# ── the hub commits nothing, and the folder's end ────────────────────────────

def _finished(task, agent_id, *, process=None, output="done"):
    rid = rm.new_unique_run_id()
    rm.open_run(rid, agent_id, task_id=str(task.id), status="running", link_to_session=False)
    ts.assign_agent(task.id, agent_id, None, run_id=rid)
    rm.close_run(rid, status="completed", exit_code=0, output=output, process=process or {})
    return rid


def test_the_hub_commits_nothing_when_a_run_ends(project):
    """Only an agent's call commits. A finished run that changed its copy
    and did not commit leaves its work there, and the folder stays."""
    _, repo = project
    t = _task(project)
    _start(t)
    _write(t, {"flag.py": "FLAG = True\n"})
    ts.update_task(t.id, status=TaskStatus.in_progress)
    rm.finalize_task_from_run(_finished(t, "swe_agent"), "completed", 0)

    after = ts.get_task(t.id)
    copy = _copy(t)
    assert after.status == TaskStatus.resolved and not after.git.get("commits") and not after.git.get("branch")
    assert git_ops.work_paths(copy) == ["flag.py"] and _git(copy, "log", "--format=%s") == "initial"
    assert _git(repo, "branch", "--format=%(refname:short)") == "main"


def test_a_copy_a_run_changed_nothing_in_is_removed_again(project):
    _, repo = project
    t = _task(project, "Read the code and say what it does")
    folder = _start(t)
    ts.update_task(t.id, status=TaskStatus.in_progress)
    rm.finalize_task_from_run(_finished(t, "swe_agent"), "completed", 0)

    assert not folder.exists() and not ts.get_task(t.id).git.get("folder")
    assert any(e.get("type") == "git_folder_removed" for e in ts.get_task_activity_log(t.id))
    # The task works in the project's folder again until a run makes a new copy.
    assert resolve_task_workspace(ts.get_task(t.id))[1] == repo.parent.resolve()


def test_a_done_task_gives_up_its_folder_and_takes_it_back_from_its_branch(project):
    _, repo = project
    t = _task(project)
    _work(t, {"flag.py": "FLAG = True\n"})
    folder = _start(t)
    name = ts.get_task(t.id).git["branch"]

    ts.update_task(t.id, status=TaskStatus.done)
    assert not folder.exists() and ts.get_task(t.id).git["branch"] == name
    assert git_ops.branch_exists(repo, name)

    # Sent back later: a new copy, on the task's own branch, which goes on.
    ts.update_task(t.id, status=TaskStatus.in_progress)
    _start(t)
    copy = _copy(t)
    assert git_ops.current_branch(copy) == name and (copy / "flag.py").read_text() == "FLAG = True\n"
    _write(t, {"flag.py": "FLAG = False\n"})
    again = _commit(t, message="off")
    rec = ts.get_task(t.id).git
    assert rec["branch"] == name and rec["base"] == "main" and len(rec["commits"]) == 2
    assert git_ops.branch_sha(repo, name) == again["sha"]


def test_a_folder_with_work_nobody_committed_stays(project):
    _, repo = project
    t = _task(project)
    _work(t, {"flag.py": "FLAG = True\n"})
    folder = _start(t)
    _write(t, {"flag.py": "FLAG = True  # not committed\n"})

    ts.update_task(t.id, status=TaskStatus.done)
    assert folder.exists() and ts.get_task(t.id).git["folder"]
    ts.delete_task(t.id)
    assert folder.exists()          # a deleted task's uncommitted work is not deleted with it


def test_deleting_a_task_removes_a_folder_that_holds_nothing_new(project):
    _, repo = project
    t = _task(project)
    _work(t, {"flag.py": "FLAG = True\n"})
    folder = _start(t)
    name = ts.get_task(t.id).git["branch"]

    ts.delete_task(t.id)
    assert not folder.exists() and git_ops.branch_exists(repo, name)     # the branch is the project's now


# ── what the agents are told, and where the launcher starts them ─────────────

def test_the_worker_is_told_it_is_in_its_own_copy_and_the_reviewer_reads_the_diff(project):
    from tasks.context import build_task_instruction
    _, repo = project
    t = _task(project)
    folder = _start(t)
    worker = build_task_instruction(str(t.id), "", work_dir=folder)
    assert "the task's own copy of the repository" in worker and "commit it with `commit_task_work`" in worker
    assert "repository in the folder `repo/`" in worker

    _write(t, {"flag.py": "FLAG = 1\n"})
    _commit(t)
    _write(t, {"later.py": "x = 1\n"})        # changed after the commit, not committed

    text = build_task_instruction(str(t.id), "", work_dir=folder, worker=False, reviewer=True)
    assert "THE TASK'S BRANCH" in text and ts.get_task(t.id).git["branch"] in text
    assert "not reviewed yet" in text and "no other task writes there" in text
    assert "+FLAG = 1" in text and "flag.py" in text
    assert "NOT committed" in text and "later.py" in text


def test_the_launcher_starts_a_coders_run_in_the_tasks_folder(project):
    import agents.agent_launcher as launcher
    _, repo = project
    t = _task(project)

    spec = launcher.prepare_run(str(t.id), "swe_agent", None)

    rec = ts.get_task(t.id).git
    assert rec["folder"] and Path(spec["ws_path"]).name == t.key
    assert (Path(spec["ws_path"]) / "repo" / ".git").is_dir()
    # The reviewer's run starts in the same folder; a researcher's too, once the task has one.
    assert launcher.prepare_run(str(t.id), "code_reviewer", None)["ws_path"] == spec["ws_path"]


def test_a_copy_that_cannot_be_made_stops_the_launch(project, monkeypatch):
    import agents.agent_launcher as launcher
    from tasks.assign import AssignError, assign_agent_to_task
    from tasks.serialize import task_to_dict
    _, repo = project
    t = _task(project)
    started = []
    monkeypatch.setattr(launcher, "launch_prepared", lambda spec: started.append(spec))

    def refuse(source, dest, branch=None):
        raise git_ops.GitOpsError("no space left on device")
    monkeypatch.setattr(git_ops, "clone_local", refuse)

    with pytest.raises(AssignError) as refused:
        assign_agent_to_task(t.id, "swe_agent", None, task_to_dict=task_to_dict)
    assert refused.value.status == 409 and "could not be made" in refused.value.detail
    assert started == [] and not (ts.get_task(t.id).git or {}).get("folder")


def test_the_tasks_files_are_read_from_its_folder(project):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from routes.tasks import router as tasks_router
    _, repo = project
    t = _task(project)
    _work(t, {"flag.py": "FLAG = True\n"})

    app = FastAPI()
    app.include_router(tasks_router)
    answer = TestClient(app).get(f"/api/tasks/{t.id}/file-content", params={"path": "repo/flag.py"})
    assert answer.status_code == 200 and "FLAG = True" in answer.text


# ── the reviewer starts only when it is assigned ─────────────────────────────

@pytest.fixture
def reviewer():
    """The agents an assignment looks up: the ``agents`` fixture has them."""


_finished_run = _finished


def _worked(task, repo_dir: Path, files: dict):
    """A swe_agent run on the task that wrote ``files`` in the task's copy,
    committed them and finished: the task is resolved."""
    _start(task)
    _write(task, files)
    ts.update_task(task.id, status=TaskStatus.in_progress)
    if files:
        assert _commit(task, message="work")["ok"]
    rid = _finished_run(task, "swe_agent")
    ts.set_task_result(task.id, "I changed the files.", run_id=rid, agent_id="swe_agent")
    rm.finalize_task_from_run(rid, "completed", 0)
    return rid


def _assign(task, agent_id):
    """What an orchestrator's ``assign_agent_tool`` and a person's assign
    window both come to."""
    from tasks.assign import assign_agent_to_task
    from tasks.serialize import task_to_dict
    return assign_agent_to_task(task.id, agent_id, None, task_to_dict=task_to_dict)


def _review(task, verdict, *, commands=None, reason="app.py: the flag is never read"):
    """The reviewer's run on a task it was assigned to: it ran ``commands``
    (``[(command, exit code)]`` in one run_commands call), recorded
    ``verdict`` and finished."""
    process = {}
    if commands is not None:
        body = "\n\n".join(f"### {i}. $ {c}\nexit_code: {code}\nstdout:\noutput of {c}"
                           for i, (c, code) in enumerate(commands, 1))
        index = "\n".join(f"exit {code} $ {c}" for c, code in commands)
        process = {"tool_calls": [{"tool": "run_commands", "input": {"commands": [c for c, _ in commands]},
                                   "output": f"{len(commands)} command(s) run\n\n{index}\n\n{body}"}]}
    rid = _finished_run(task, "code_reviewer", process=process)
    if verdict == "reviewed":
        ts.update_task(task.id, status=TaskStatus.reviewed)
    elif verdict == "blocked":
        ts.block_task(task.id, reason=reason)
    rm.finalize_task_from_run(rid, "completed", 0)
    return rid


def test_no_review_starts_by_itself(project, reviewer, no_launch):
    """Not after a coder's work that changed the repository, not after a
    flow's, and nobody is started after a failed review: the hub launches
    no agent on its own."""
    _, repo = project
    t = _task(project)
    _worked(t, repo, {"flag.py": "FLAG = True\n"})
    assert ts.get_task(t.id).status == TaskStatus.resolved and ts.get_task(t.id).review_cycles == 0

    flow_task = _task(project, "By a flow")
    ts.update_task(flow_task.id, status=TaskStatus.in_progress)
    rm.finalize_flow_task(str(flow_task.id), "completed", 0)
    assert ts.get_task(flow_task.id).status == TaskStatus.resolved

    _assign(t, "code_reviewer")
    launched = len(no_launch)
    _review(t, "blocked")
    after = ts.get_task(t.id)
    assert after.status == TaskStatus.blocked and "the flag is never read" in after.blocked_reason
    assert after.assigned_agent_type is None

    assert no_launch == [(str(t.id), "code_reviewer")] and launched == 1


def test_the_reviewer_runs_when_it_is_assigned_and_a_pass_marks_the_commits(project, reviewer, no_launch):
    _, repo = project
    t = _task(project)
    _worked(t, repo, {"flag.py": "FLAG = True\n"})

    _assign(t, "code_reviewer")
    assert ts.get_task(t.id).status == TaskStatus.reviewing and ts.get_task(t.id).review_cycles == 1
    _review(t, "reviewed")

    after = ts.get_task(t.id)
    assert after.status == TaskStatus.reviewed and after.review_cycles == 0
    assert after.assigned_agent_type is None
    assert all(c["reviewed"] for c in after.git["commits"]) and after.git["reviewed"] == after.git["head"]
    assert not branch.unreviewed(after)


def test_a_failed_review_goes_back_when_the_worker_is_assigned_again(project, reviewer, no_launch):
    """The orchestrator's fix cycle: it assigns the developer again, and the
    reviewer's reasons travel in that run's input. The fix is a second
    commit on the same branch, which the next review reads."""
    _, repo = project
    t = _task(project)
    _worked(t, repo, {"flag.py": "FLAG = True\n"})
    _assign(t, "code_reviewer")
    _review(t, "blocked")

    _assign(t, "swe_agent")
    again = ts.get_task(t.id)
    assert again.status == TaskStatus.in_progress
    assert "the flag is never read" in (again.assigned_agent_params or {}).get("description", "")

    _write(t, {"app.py": "print(FLAG)\n"})
    assert _commit(t, message="read the flag")["committed"]
    assert [c["reviewed"] for c in ts.get_task(t.id).git["commits"]] == [False, False]
    assert git_ops.current_branch(_copy(t)) == ts.get_task(t.id).git["branch"]


def test_the_reviewer_may_commit_what_it_passed(project, reviewer, no_launch):
    _, repo = project
    t = _task(project)
    _worked(t, repo, {"flag.py": "FLAG = True\n"})
    _write(t, {"flag.py": "FLAG = True  # and a line the worker did not commit\n"})
    _assign(t, "code_reviewer")

    answer = branch.commit_for_agent(str(t.id), message="the rest of the flag", agent_id="code_reviewer",
                                     run_id="run-review")
    _review(t, "reviewed")

    after = ts.get_task(t.id)
    assert answer["committed"] and [c["agent"] for c in after.git["commits"]] == ["swe_agent", "code_reviewer"]
    assert all(c["reviewed"] for c in after.git["commits"]) and git_ops.work_paths(_copy(t)) == []


def test_a_fourth_review_in_a_row_is_refused_and_the_task_waits_for_a_person(project, reviewer, no_launch):
    from tasks.assign import AssignError, person_takes_over
    _, repo = project
    t = _task(project)
    _worked(t, repo, {"flag.py": "FLAG = True\n"})
    for _ in range(review.MAX_REVIEW_CYCLES):
        _assign(t, "code_reviewer")
        _review(t, "blocked")
    launched = len(no_launch)

    with pytest.raises(AssignError) as refused:
        _assign(t, "code_reviewer")

    after = ts.get_task(t.id)
    assert refused.value.status == 409 and "Review cycle limit" in refused.value.detail
    assert after.status == TaskStatus.blocked and len(no_launch) == launched
    # What the last review found is kept above the limit's own line.
    assert "the flag is never read" in after.blocked_reason and "Review cycle limit" in after.blocked_reason
    assert any(e.get("type") == "review_cycle_limit" for e in ts.get_task_activity_log(t.id))
    # A person assigning the task starts the count over.
    person_takes_over(t.id)
    assert ts.get_task(t.id).review_cycles == 0


def test_a_reviewer_that_recorded_no_verdict_leaves_the_task_resolved(project, reviewer, no_launch):
    _, repo = project
    t = _task(project)
    _worked(t, repo, {"flag.py": "FLAG = True\n"})
    _assign(t, "code_reviewer")
    launched = len(no_launch)
    _review(t, None)
    assert ts.get_task(t.id).status == TaskStatus.resolved and len(no_launch) == launched


# ── the project's own checks ─────────────────────────────────────────────────

@pytest.fixture
def with_checks(project):
    from common.paths import PROJECTS_FILE
    from projects.storage import ProjectStore
    proj, repo = project
    ProjectStore(path=PROJECTS_FILE).update(
        proj.id, checks={"setup": ["npm ci"], "commands": ["npm run build", "npm test"]})
    return project


def test_the_checks_are_typed_from_the_runs_folder_and_reach_both_instructions(with_checks):
    from tasks.context import build_task_instruction
    proj, repo = with_checks
    t = _task(with_checks)
    # A run works in the project folder; the repository is a folder inside it.
    from workspace import project_repo_path
    assert checks.project_checks(t)["commands"][0].endswith("npm run build")

    worker = build_task_instruction(str(t.id), "")
    assert "THE PROJECT'S OWN CHECKS" in worker and "npm ci" in worker and "npm test" in worker
    assert "is yours to fix" in worker
    reviewer_text = build_task_instruction(str(t.id), "", worker=False, reviewer=True)
    assert "turned into a block" in reviewer_text and "npm run build" in reviewer_text
    assert project_repo_path(proj)        # the project has a repository to run them in


def test_a_project_without_checks_adds_nothing(project):
    from tasks.context import build_task_instruction
    t = _task(project)
    assert checks.project_checks(t) is None and checks.review_result(t) is None
    assert "THE PROJECT'S OWN CHECKS" not in build_task_instruction(str(t.id), "")


def test_a_review_passes_only_when_every_check_exited_0_in_it(with_checks, reviewer, no_launch):
    _, repo = with_checks
    t = _task(with_checks)
    _worked(t, repo, {"flag.py": "FLAG = True\n"})
    _assign(t, "code_reviewer")
    typed = checks.project_checks(ts.get_task(t.id))["commands"]
    _review(t, "reviewed", commands=[("npm ci", 0), (typed[0], 0), (typed[1], 0)])

    after = ts.get_task(t.id)
    assert after.status == TaskStatus.reviewed and all(c["reviewed"] for c in after.git["commits"])


def test_a_reviewed_verdict_over_a_failed_check_is_a_block_with_the_failed_command(with_checks, reviewer, no_launch):
    _, repo = with_checks
    t = _task(with_checks)
    _worked(t, repo, {"flag.py": "FLAG = True\n"})
    _assign(t, "code_reviewer")
    _review(t, "reviewed", commands=[("cd repo && npm run build", 0), ("cd repo && npm test", 1)])

    # The hub read the result and did not take the reviewer's word. It started nobody.
    after = ts.get_task(t.id)
    assert after.status == TaskStatus.blocked and len(no_launch) == 1
    assert "npm test" in after.blocked_reason and "exit 1" in after.blocked_reason
    assert not any(c["reviewed"] for c in after.git["commits"])
    assert any(e.get("type") == "review_checks_failed" for e in ts.get_task_activity_log(t.id))
    # The orchestrator sends it back: the failed command is the worker's instruction.
    _assign(t, "swe_agent")
    description = (ts.get_task(t.id).assigned_agent_params or {}).get("description", "")
    assert "npm test" in description and "exit 1" in description


def test_a_reviewed_verdict_with_no_check_run_waits_for_a_person(with_checks, reviewer, no_launch):
    _, repo = with_checks
    t = _task(with_checks)
    _worked(t, repo, {"flag.py": "FLAG = True\n"})
    _assign(t, "code_reviewer")
    _review(t, "reviewed")

    after = ts.get_task(t.id)
    assert after.status == TaskStatus.blocked and len(no_launch) == 1
    assert "none of the project's checks ran" in after.blocked_reason
    assert "not the worker's to fix" in after.blocked_reason


def test_a_check_counts_by_its_exit_code_when_the_long_result_was_cut(with_checks, reviewer, no_launch):
    """A result past the size a run keeps whole is replaced by its start and
    its end (agents/tool_spill.py). The list of exit codes it opens with is
    in the start, so a check whose own section fell into the cut still
    counts as run."""
    from agents.tool_spill import preview
    _, repo = with_checks
    t = _task(with_checks)
    _worked(t, repo, {"flag.py": "FLAG = True\n"})
    _assign(t, "code_reviewer")
    result = "\n\n".join([
        "3 command(s) run: 3 exited 0, 0 did not.",
        "exit 0 $ npm ci\nexit 0 $ npm run build\nexit 0 $ npm test",
        "### 1. $ npm ci\nexit_code: 0\nstdout:\n" + "added a package\n" * 3000,
        "### 2. $ npm run build\nexit_code: 0\nstdout:\nbuilt",
        "### 3. $ npm test\nexit_code: 0\nstdout:\n" + "test_x passed\n" * 3000 + "3000 passed",
    ])
    cut = preview(result, threshold=20000, path="tool-outputs/r/001-run_commands.txt", file_id=None)
    assert "### 2. $ npm run build" not in cut
    rid = _finished_run(t, "code_reviewer", process={"tool_calls": [
        {"tool": "run_commands", "input": {"commands": ["npm ci", "npm run build", "npm test"]}, "output": cut}]})
    ts.update_task(t.id, status=TaskStatus.reviewed)
    rm.finalize_task_from_run(rid, "completed", 0)

    assert ts.get_task(t.id).status == TaskStatus.reviewed


def test_only_the_last_review_counts(with_checks, reviewer, no_launch):
    _, repo = with_checks
    t = _task(with_checks)
    _worked(t, repo, {"flag.py": "FLAG = True\n"})
    _assign(t, "code_reviewer")
    _review(t, "reviewed", commands=[("npm run build", 0), ("npm test", 1)])
    # The fix, then a review in which the checks did not run at all.
    ts.update_task(t.id, status=TaskStatus.in_progress)
    rid = _finished_run(t, "swe_agent")
    rm.finalize_task_from_run(rid, "completed", 0)
    _assign(t, "code_reviewer")
    result = checks.review_result(ts.get_task(t.id))
    assert result["ran"] is False and result["passed"] is False


def test_the_checks_are_lines_without_blanks_and_capped():
    from projects.models import ChecksConfig, MAX_CHECK_COMMANDS
    cfg = ChecksConfig.model_validate({"setup": "npm ci\n\n", "commands": [" npm test ", ""] + ["x"] * 20})
    assert cfg.setup == ["npm ci"] and cfg.commands[0] == "npm test"
    assert len(cfg.commands) == MAX_CHECK_COMMANDS


def test_the_project_route_takes_the_checks_and_the_switch(project):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from routes.projects import router as projects_router

    proj, _ = project
    app = FastAPI()
    app.include_router(projects_router)
    client = TestClient(app)

    fresh = client.get(f"/api/projects/{proj.id}").json()
    assert fresh["checks"] == {"setup": [], "commands": []} and fresh["task_branches"] is True

    saved = client.put(f"/api/projects/{proj.id}", json={
        "checks": {"setup": ["npm ci"], "commands": ["npm run build", " npm test "]},
        "task_branches": False}).json()
    assert saved["checks"] == {"setup": ["npm ci"], "commands": ["npm run build", "npm test"]}
    assert saved["task_branches"] is False
    # Another field saved later leaves both as they are.
    assert client.put(f"/api/projects/{proj.id}", json={"description": "x"}).json()["checks"]["setup"] == ["npm ci"]
    assert client.put(f"/api/projects/{proj.id}", json={"checks": {"commands": 5}}).status_code == 400
