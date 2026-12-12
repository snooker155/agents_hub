"""A project's test environment (tasks/test_env.py): the image its install
commands are built into, the batches of commands an agent's ``run_commands``
runs there, and what keeps track of both.

The first half needs no docker: the key, the Dockerfile, where a batch goes
and what the sweep does are read with the daemon's answers given by the
test. The second half builds a real image and runs real containers, on a
real repository, and is skipped where no daemon answers or the agents' base
image is not built.
"""
from __future__ import annotations

import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest

BACKEND = str(Path(__file__).resolve().parents[1] / "dashboard" / "backend")
if BACKEND not in sys.path:
    sys.path.insert(0, BACKEND)

from tasks import branch, checks, test_env
from tasks import service as ts
from tasks.models import TaskStatus
from tools import shell


def _git(repo_dir: Path, *args: str) -> str:
    result = subprocess.run(["git", *args], cwd=str(repo_dir), capture_output=True, text=True)
    assert result.returncode == 0, f"git {' '.join(args)} failed: {result.stderr}"
    return result.stdout.strip()


@pytest.fixture(autouse=True)
def agents(monkeypatch):
    import agents.registry as registry
    monkeypatch.setattr(registry, "get_agent",
                        lambda agent_id: SimpleNamespace(id=agent_id, tools=["write_file", "commit_task_work"]))


@pytest.fixture(autouse=True)
def clean():
    yield
    test_env._jobs.clear()
    test_env._envs.clear()


SETUP = ["mkdir -p node_modules/dep && echo installed > node_modules/dep/marker"]


@pytest.fixture
def project():
    """A project with a repository, an install command and two checks:
    ``(project, the project's own repository)``."""
    from common.paths import PROJECTS_FILE
    from projects.models import Project, RepoConfig
    from projects.storage import ProjectStore
    from workspace.storage import WORKSPACES_ROOT

    tag = uuid4().hex[:8]
    ws_name, name = f"env_ws_{tag}", f"shop{tag}"
    repo_dir = WORKSPACES_ROOT / ws_name / name / "repo"
    repo_dir.mkdir(parents=True)
    _git(repo_dir, "init", "-q")
    _git(repo_dir, "config", "user.email", "person@example.com")
    _git(repo_dir, "config", "user.name", "Person")
    (repo_dir / "README.md").write_text("hello\n")
    (repo_dir / "app.py").write_text("print('one')\n")
    (repo_dir / "package.json").write_text('{"name": "shop", "dependencies": {"dep": "1.0.0"}}\n')
    (repo_dir / ".gitignore").write_text("node_modules\n")
    _git(repo_dir, "add", ".")
    _git(repo_dir, "commit", "-q", "-m", "initial")
    _git(repo_dir, "branch", "-M", "main")
    proj = Project(name=name, type="code", workspace=ws_name,
                   repo=RepoConfig(type="local", branch="main", local_path=f"{name}/repo"),
                   checks={"setup": SETUP, "commands": ["cat node_modules/dep/marker", "python app.py"]})
    ProjectStore(path=PROJECTS_FILE).add(proj)
    return proj, repo_dir


def _task(project, title="Add the flag"):
    proj, _ = project
    task = ts.create_task(title, workspace=proj.workspace, project_id=proj.id)
    branch.before_run(ts.get_task(task.id), "swe_agent")
    return ts.get_task(task.id)


def _copy(task) -> Path:
    copy = branch.repo_of(ts.get_task(task.id))
    assert copy is not None
    return copy


@pytest.fixture
def docker_on(monkeypatch):
    """A daemon that answers, as far as :func:`test_env.docker_ready` goes."""
    monkeypatch.setattr(test_env, "docker_ready", lambda: True)


@pytest.fixture
def docker_off(monkeypatch):
    monkeypatch.setattr(test_env, "docker_ready", lambda: False)


# ── what an environment is made of ───────────────────────────────────────────

def test_the_key_follows_the_packages_and_not_the_code(project):
    _, repo = project
    key = test_env.env_key("sha256:base", SETUP, repo, "repo")
    (repo / "app.py").write_text("print('two')\n")
    (repo / "new_module.py").write_text("x = 1\n")
    assert test_env.env_key("sha256:base", SETUP, repo, "repo") == key
    # A file that names packages, an install command, the base image: each is another image.
    (repo / "package.json").write_text('{"name": "shop", "dependencies": {"dep": "2.0.0"}}\n')
    changed = test_env.env_key("sha256:base", SETUP, repo, "repo")
    assert changed != key
    assert test_env.env_key("sha256:base", [*SETUP, "pip install six"], repo, "repo") != changed
    assert test_env.env_key("sha256:other", SETUP, repo, "repo") != changed
    (repo / "requirements-dev.txt").write_text("pytest\n")
    assert test_env.env_key("sha256:base", SETUP, repo, "repo") != changed


def test_the_build_copies_the_repository_where_a_run_has_it_and_runs_each_install_command(project):
    proj, _ = project
    text = test_env.dockerfile("agents-hub/base:latest", ["npm ci", 'echo "a b" > x'], "repo", proj.id, "abc")
    assert "COPY --chown=agent:agent . /env/work/repo/" in text
    assert 'RUN ["sh", "-c", "npm ci"]' in text
    assert 'RUN ["sh", "-c", "echo \\"a b\\" > x"]' in text
    # The list a batch removes the build's own files by is made before any install.
    assert text.index("/env/snapshot.list") < text.index("npm ci")
    assert text.rstrip().endswith("WORKDIR /env/work")


def test_only_what_git_does_not_ignore_goes_into_the_build(project):
    _, repo = project
    (repo / "node_modules" / "dep").mkdir(parents=True)
    (repo / "node_modules" / "dep" / "index.js").write_text("x")
    (repo / "draft.txt").write_text("new, not ignored\n")
    (repo / "README.md").unlink()                 # tracked, deleted here
    assert test_env.repo_files(repo) == [".gitignore", "app.py", "draft.txt", "package.json"]


# ── where a batch goes ───────────────────────────────────────────────────────

def test_a_project_with_no_install_command_has_no_environment(project, docker_on):
    from common.paths import PROJECTS_FILE
    from projects.storage import ProjectStore
    proj, _ = project
    task = _task(project)
    assert test_env.applies(task) is True
    ProjectStore(path=PROJECTS_FILE).update(proj.id, checks={"setup": [], "commands": ["python app.py"]})
    assert test_env.applies(ts.get_task(task.id)) is False
    assert test_env.start_for_agent(str(task.id), ["python app.py"]) == {"ok": False, "code": "no_env"}


def test_without_docker_the_commands_run_where_the_run_works(project, docker_off, monkeypatch):
    from common.agent_context import current_task_id
    task = _task(project)
    assert test_env.applies(task) is False
    ran = []
    monkeypatch.setattr(shell.run_shell, "func", lambda command, timeout: ran.append(command) or "exit_code: 0")
    token = current_task_id.set(str(task.id))
    try:
        out = shell.run_commands.invoke({"commands": ["python app.py"]})
    finally:
        current_task_id.reset(token)
    assert ran == ["python app.py"] and "test environment" not in out
    # And its instruction still names the install commands.
    section = checks.instruction_section(task)
    assert SETUP[0] in section and "test environment" not in section


def test_the_instruction_says_the_packages_are_there_and_drops_the_install_commands(project, docker_on):
    task = _task(project)
    worker = checks.instruction_section(task)
    assert "test environment" in worker and SETUP[0] not in worker
    assert "do NOT run the install commands" in worker
    reviewer = checks.instruction_section(task, reviewer=True)
    assert "every check, each written exactly as above" in reviewer
    assert "the install commands first" not in reviewer


def _as_task(task):
    from common.agent_context import current_task_id
    return current_task_id.set(str(task.id))


def test_run_commands_reads_a_batch_back_in_its_own_form(project, monkeypatch):
    """What the tool sends and what it makes of the answers, the batch
    itself given by the test."""
    from common.agent_context import current_task_id
    task = _task(project)
    asked = {}
    answers = [{"state": "running", "results": ["exit_code: 0\nstdout:\ninstalled"]},
               {"state": "done", "image": "agents-hub-testenv:shop-abc",
                "results": ["exit_code: 0\nstdout:\ninstalled", "exit_code: 1\nstderr:\nboom"]}]

    def start(task_id, commands, timeout, agent_id="", run_id=""):
        asked.update(task_id=task_id, commands=commands, timeout=timeout)
        return {"ok": True, "job_id": "j1"}

    monkeypatch.setattr(test_env, "start_for_agent", start)
    monkeypatch.setattr(test_env, "job_for_agent", lambda task_id, job_id: answers.pop(0))
    monkeypatch.setattr(shell, "_ENV_POLL_SECONDS", 0)
    monkeypatch.setattr(shell.run_shell, "func", lambda *a: pytest.fail("ran in the run's folder"))
    token = _as_task(task)
    try:
        out = shell.run_commands.invoke({"commands": ["cat node_modules/dep/marker", "python app.py"], "timeout": 50})
    finally:
        current_task_id.reset(token)
    assert asked == {"task_id": str(task.id), "commands": ["cat node_modules/dep/marker", "python app.py"],
                     "timeout": 50}
    assert out.startswith("2 command(s) run: 1 exited 0, 1 did not.\nRun in the project's test environment "
                          "(image agents-hub-testenv:shop-abc)")
    assert "exit 0 $ cat node_modules/dep/marker" in out and "exit 1 $ python app.py" in out
    # The record a review is read from sees each command with its exit code.
    from evals.graders import command_results
    rows = command_results({"tool_calls": [{"tool": "run_commands", "input": "{}", "output": out}]})
    assert [(r["command"], r["exit"]) for r in rows] == [("cat node_modules/dep/marker", 0), ("python app.py", 1)]


def test_an_environment_that_could_not_be_built_falls_back_and_says_so(project, monkeypatch):
    from common.agent_context import current_task_id
    task = _task(project)
    monkeypatch.setattr(test_env, "start_for_agent", lambda *a, **k: {"ok": True, "job_id": "j1"})
    monkeypatch.setattr(test_env, "job_for_agent", lambda *a: {
        "state": "failed", "code": "no_image", "results": [], "error": "An install command did not exit 0 (exit 1)."})
    monkeypatch.setattr(shell, "_ENV_POLL_SECONDS", 0)
    monkeypatch.setattr(shell.run_shell, "func", lambda command, timeout: "exit_code: 127\nstderr:\nvitest: not found")
    token = _as_task(task)
    try:
        out = shell.run_commands.invoke({"commands": ["npm test"]})
    finally:
        current_task_id.reset(token)
    assert "could not be used: An install command did not exit 0" in out
    assert "ran in your working folder instead" in out and "exit 127 $ npm test" in out


def test_a_batch_stopped_midway_names_what_did_not_run(project, monkeypatch):
    from common.agent_context import current_task_id
    task = _task(project)
    monkeypatch.setattr(test_env, "start_for_agent", lambda *a, **k: {"ok": True, "job_id": "j1"})
    monkeypatch.setattr(test_env, "job_for_agent", lambda *a: {
        "state": "stopped", "results": ["exit_code: 0"], "error": "A person stopped the batch."})
    monkeypatch.setattr(shell, "_ENV_POLL_SECONDS", 0)
    token = _as_task(task)
    try:
        out = shell.run_commands.invoke({"commands": ["a", "b"]})
    finally:
        current_task_id.reset(token)
    assert "exit 0 $ a" in out and "exit -1 $ b" in out
    assert "not run: A person stopped the batch." in out


def test_a_run_in_a_container_has_the_hub_run_its_batch(project, docker_on, monkeypatch):
    """A run container has no docker: its ``run_commands`` starts the batch
    on the hub with its run token and reads it back, and reaches no task of
    another workspace that way."""
    import json
    from common import identity, remote_state, run_tokens
    from common.agent_context import current_task_id
    proj, _ = project
    task = _task(project)
    other = ts.create_task("Elsewhere", workspace="another_ws")
    run_tokens._cache.clear()
    token = run_tokens.mint(run_id="run-env", workspace=proj.workspace)
    started = []

    def transport(payload):
        user = identity.set_current_user(identity.SERVICE_PRINCIPAL.id)
        try:
            with remote_state.hub_side():
                body = remote_state.dispatch(run_tokens.resolve(token), json.loads(json.dumps(payload)))
        finally:
            identity.reset_current_user(user)
        return json.loads(json.dumps(body))

    def batch(job_id):                       # the hub's side of it, without a daemon
        started.append(job_id)
        test_env._save_job(job_id, state="done", image="agents-hub-testenv:shop-abc",
                           results=["exit_code: 0\nstdout:\ninstalled"])

    monkeypatch.setattr(test_env, "_run_job", batch)
    monkeypatch.setattr(test_env, "_spawn", lambda target, *a, **k: target(*a))
    monkeypatch.setattr(shell, "_ENV_POLL_SECONDS", 0)
    monkeypatch.setattr(remote_state, "_transport", transport)
    monkeypatch.setenv(remote_state.ENV, "1")
    in_folder = []
    monkeypatch.setattr(shell.run_shell, "func", lambda command, timeout: in_folder.append(command) or "exit_code: 0")
    try:
        mine = current_task_id.set(str(task.id))
        out = shell.run_commands.invoke({"commands": ["cat node_modules/dep/marker"]})
        current_task_id.reset(mine)
        assert len(started) == 1 and in_folder == []
        assert "Run in the project's test environment" in out and "exit 0 $ cat node_modules/dep/marker" in out

        theirs = current_task_id.set(str(other.id))
        shell.run_commands.invoke({"commands": ["ls"]})
        current_task_id.reset(theirs)
        assert len(started) == 1 and in_folder == ["ls"]     # refused by the hub: run where the run works
    finally:
        monkeypatch.setenv(remote_state.ENV, "")
        run_tokens._cache.clear()


# ── keeping track ────────────────────────────────────────────────────────────

@pytest.fixture
def daemon(monkeypatch, docker_on):
    """A daemon that has the containers the test lists, and records what is
    removed."""
    state = {"containers": [], "removed": []}

    def fake(args, *, timeout=60, input_=None):
        if args[:2] == ["rm", "-f"]:
            state["removed"].append(args[2])
            state["containers"] = [c for c in state["containers"] if c["name"] != args[2]]
            return subprocess.CompletedProcess(args, 0, "", "")
        if args[0] == "ps":
            rows = ["\t".join([c["name"], "running", "now", "img", c["task_id"], c["job_id"], c["project_id"]])
                    for c in state["containers"]]
            return subprocess.CompletedProcess(args, 0, "\n".join(rows), "")
        return subprocess.CompletedProcess(args, 0, "", "")

    monkeypatch.setattr(test_env, "_docker", fake)
    return state


def _job(task, project, job_id, **fields):
    proj, _ = project
    return test_env._save_job(job_id, **{
        "task_id": str(task.id), "project_id": proj.id, "state": "running", "commands": ["x"],
        "results": [], "heartbeat": time.time(), "started_at": test_env._now(), **fields})


def test_a_batch_whose_process_stopped_is_failed_and_its_container_removed(project, daemon):
    proj, _ = project
    task = _task(project)
    _job(task, project, "dead", container="agents-hub-testenv-dead", heartbeat=time.time() - 3600)
    _job(task, project, "alive", container="agents-hub-testenv-alive")
    daemon["containers"] = [
        {"name": "agents-hub-testenv-dead", "task_id": str(task.id), "job_id": "dead", "project_id": proj.id},
        {"name": "agents-hub-testenv-alive", "task_id": str(task.id), "job_id": "alive", "project_id": proj.id},
        # Nothing knows this one: a record that was removed, a hub that was reset.
        {"name": "agents-hub-testenv-lost", "task_id": str(task.id), "job_id": "gone", "project_id": proj.id},
    ]
    out = test_env.sweep()
    assert out["jobs_failed"] == 1
    assert sorted(daemon["removed"]) == ["agents-hub-testenv-dead", "agents-hub-testenv-lost"]
    assert test_env.job_record("dead")["state"] == "failed"
    assert "stopped before it was through" in test_env.job_record("dead")["error"]
    assert test_env.job_record("alive")["state"] == "running"
    # The agent that waits for the dead one reads why.
    assert test_env.job_for_agent(str(task.id), "dead")["state"] == "failed"


def test_a_closed_task_leaves_no_container_behind(project, daemon):
    proj, _ = project
    task = _task(project)
    _job(task, project, "j1", container="agents-hub-testenv-j1")
    daemon["containers"] = [{"name": "agents-hub-testenv-j1", "task_id": str(task.id), "job_id": "j1",
                             "project_id": proj.id}]
    for status in (TaskStatus.in_progress, TaskStatus.resolved, TaskStatus.done):
        ts.update_task(task.id, status=status)
    # The task's end stops the batch at once, without waiting for a sweep.
    assert daemon["removed"] == ["agents-hub-testenv-j1"]
    job = test_env.job_record("j1")
    assert job["state"] == "stopped" and "task was closed" in job["error"] and job["container"] == ""


def test_the_sweep_removes_what_a_deleted_task_left(project, daemon):
    proj, _ = project
    gone = str(uuid4())
    daemon["containers"] = [{"name": "agents-hub-testenv-x", "task_id": gone, "job_id": "x", "project_id": proj.id}]
    test_env._save_job("x", task_id=gone, project_id=proj.id, state="running", commands=["x"], results=[],
                       heartbeat=time.time(), container="agents-hub-testenv-x")
    out = test_env.sweep()
    assert daemon["removed"].count("agents-hub-testenv-x") >= 1 and out["jobs_failed"] == 1
    assert test_env.job_record("x")["state"] == "stopped"


def test_a_build_whose_process_stopped_reads_as_failed(project, daemon):
    proj, _ = project
    test_env._save_env(proj.id, state="building", heartbeat=time.time() - 3600, image="img", key="k")
    assert test_env.status(proj)["state"] == "failed"
    assert test_env.sweep()["builds_failed"] == 1
    assert "stopped before it was through" in test_env.env_record(proj.id)["error"]


def test_the_environment_of_a_project_without_install_commands_is_removed(project, daemon):
    from common.paths import PROJECTS_FILE
    from projects.storage import ProjectStore
    proj, _ = project
    test_env._save_env(proj.id, state="ready", image="agents-hub-testenv:x", key="x",
                       images=[{"key": "x", "image": "agents-hub-testenv:x"}], heartbeat=time.time())
    assert test_env.sweep()["envs_removed"] == 0
    ProjectStore(path=PROJECTS_FILE).update(proj.id, checks={"setup": [], "commands": ["python app.py"]})
    assert test_env.sweep()["envs_removed"] == 1
    assert test_env.env_record(proj.id) == {}


def test_the_routes_show_the_environment_and_stop_a_batch(project, daemon):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from dashboard.backend.routes.projects.repo import router
    proj, _ = project
    task = _task(project)
    app = FastAPI()
    app.include_router(router)
    client = TestClient(app)
    _job(task, project, "j1", container="agents-hub-testenv-j1", task_key="SHOP-1")
    body = client.get(f"/api/projects/{proj.id}/test-env").json()
    assert body["has_setup"] is True and body["state"] == "none"
    assert [(j["id"], j["state"], j["task_key"]) for j in body["jobs"]] == [("j1", "running", "SHOP-1")]
    assert client.post(f"/api/projects/{proj.id}/test-env/jobs/nope/stop").status_code == 404
    assert client.post(f"/api/projects/{proj.id}/test-env/jobs/j1/stop").json() == {"stopped": True}
    assert daemon["removed"] == ["agents-hub-testenv-j1"]
    assert test_env.job_record("j1")["error"] == "A person stopped the batch."
    assert client.get("/api/projects/nope/test-env").status_code == 404


# ── with a real daemon ───────────────────────────────────────────────────────

def _real_docker() -> bool:
    try:
        from sandbox.docker import docker_available
        return bool(docker_available()) and bool(test_env.base_image()[1])
    except Exception:  # noqa: BLE001
        return False


real = pytest.mark.skipif(not _real_docker(), reason="no docker daemon, or the agents' base image is not built")


def _wait(task, job_id, seconds=300):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        state = test_env.job_for_agent(str(task.id), job_id)
        if state["state"] in ("done", "failed", "stopped"):
            return state
        time.sleep(0.5)
    raise AssertionError("the batch did not end")


@pytest.fixture
def cleanup_images(project):
    proj, _ = project
    yield
    for job in test_env.jobs(project_id=proj.id):
        test_env.stop_job(job["id"], "test over")
    for entry in test_env.env_record(proj.id).get("images") or []:
        subprocess.run(["docker", "image", "rm", "-f", entry["image"]], capture_output=True)


@real
def test_a_batch_runs_the_tasks_code_with_the_images_packages(project, cleanup_images):
    proj, _ = project
    task = _task(project)
    copy = _copy(task)
    # The task's work since its copy was made: an edit, a new file, a deleted one.
    (copy / "app.py").write_text("print('two')\n")
    (copy / "extra.py").write_text("print('extra')\n")
    (copy / "README.md").unlink()

    started = test_env.start_for_agent(str(task.id), [
        "cd repo && cat node_modules/dep/marker",       # what the install command made
        "cd repo && python app.py && python extra.py",  # the task's files as they are now
        "cd repo && test ! -e README.md",               # a file the task deleted is not there
        "cd repo && git status --short",                # git works on the copy
        "cd repo && echo scratch > written.txt && exit 3",
    ], timeout=60, agent_id="code_reviewer", run_id="run-1")
    assert started["ok"] is True
    state = _wait(task, started["job_id"])
    assert state["state"] == "done", state
    first, second, third, fourth, fifth = state["results"]
    assert first.startswith("exit_code: 0") and "installed" in first
    assert second.startswith("exit_code: 0") and "two" in second and "extra" in second
    assert third.startswith("exit_code: 0")
    assert fourth.startswith("exit_code: 0") and "app.py" in fourth and "README.md" in fourth
    assert fifth.startswith("exit_code: 3")
    # Nothing a command wrote reached the task's folder, and no package did.
    assert not (copy / "written.txt").exists() and not (copy / "node_modules").exists()

    # The container is gone, the record says what happened, the image is the project's.
    assert [c for c in test_env.containers() if c["job_id"] == started["job_id"]] == []
    shown = test_env.status(proj)
    assert shown["state"] == "ready" and shown["image"].startswith("agents-hub-testenv:")
    assert shown["jobs"][0]["state"] == "done" and shown["jobs"][0]["done"] == 5

    # A second batch reuses the image: no build, the same tag.
    built_at = test_env.env_record(proj.id)["built_at"]
    again = test_env.start_for_agent(str(task.id), ["cd repo && cat node_modules/dep/marker"], timeout=60)
    assert _wait(task, again["job_id"])["results"][0].startswith("exit_code: 0")
    assert test_env.env_record(proj.id)["built_at"] == built_at


@real
def test_a_command_that_runs_too_long_ends_and_the_next_one_still_runs(project, cleanup_images):
    task = _task(project)
    started = test_env.start_for_agent(str(task.id), ["sleep 30", "cd repo && cat node_modules/dep/marker"], timeout=3)
    state = _wait(task, started["job_id"])
    assert state["state"] == "done"
    assert "timed out after 3s" in state["results"][0]
    assert state["results"][1].startswith("exit_code: 0") and "installed" in state["results"][1]
    assert [c for c in test_env.containers() if c["job_id"] == started["job_id"]] == []


@real
def test_a_failed_install_is_on_the_record_and_the_batch_says_why(project, cleanup_images):
    from common.paths import PROJECTS_FILE
    from projects.storage import ProjectStore
    proj, _ = project
    ProjectStore(path=PROJECTS_FILE).update(
        proj.id, checks={"setup": ["echo before-it-fails && exit 7"], "commands": ["python app.py"]})
    task = _task(project)
    started = test_env.start_for_agent(str(task.id), ["cd repo && python app.py"], timeout=30)
    state = _wait(task, started["job_id"])
    assert state["state"] == "failed" and state["code"] == "no_image"
    assert "did not exit 0 (exit 7)" in state["error"]
    shown = test_env.status(ProjectStore(path=PROJECTS_FILE).get(proj.id))
    assert shown["state"] == "failed" and "before-it-fails" in shown["log"]


@real
def test_closing_the_task_removes_its_running_container(project, cleanup_images):
    task = _task(project)
    started = test_env.start_for_agent(str(task.id), ["sleep 120"], timeout=200)
    deadline = time.monotonic() + 240
    while time.monotonic() < deadline and not test_env.job_record(started["job_id"]).get("container"):
        time.sleep(0.5)
    name = test_env.job_record(started["job_id"])["container"]
    assert name and [c for c in test_env.containers() if c["name"] == name]
    for status in (TaskStatus.in_progress, TaskStatus.resolved, TaskStatus.done):
        ts.update_task(task.id, status=status)
    assert [c for c in test_env.containers() if c["name"] == name] == []
    assert _wait(task, started["job_id"], seconds=30)["state"] == "stopped"
