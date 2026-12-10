"""Where a project's repository lives: inside the project folder, in a
folder named after the repository.

An agent given a task of a project works in the project folder. A clone that
landed beside that folder (``<workspace>/repo``: clone-repo with no local
path, the system workspace's copy) was invisible to it, and it wrote new
files into an empty folder instead of changing the code. These tests pin the
rule for new clones (workspace.project_repo_path), the move of a repository
an older version left outside (projects/git_service.py), and the system
workspace's copy following the same rule (common/system_workspace.py).
"""
from __future__ import annotations

import os
import shutil
import subprocess
import uuid
from pathlib import Path

import pytest

from projects import git_service
from projects.models import Project, RepoConfig
from projects.storage import ProjectStore
from workspace import (
    create_workspace_folder, project_repo_path, repo_folder_name, repo_inside_project,
)


def _git(cwd: Path, *args: str) -> str:
    env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
           "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
    return subprocess.run(["git", *args], cwd=str(cwd), check=True, capture_output=True, text=True,
                          env=env).stdout.strip()


def _repository(path: Path) -> Path:
    path.mkdir(parents=True)
    _git(path, "init", "-q", "-b", "main")
    (path / "README.md").write_text("hello\n")
    _git(path, "add", "-A")
    _git(path, "commit", "-q", "-m", "first")
    return path


@pytest.fixture
def ws():
    name = f"rl-{uuid.uuid4().hex[:8]}"
    return name, create_workspace_folder(name)


def _project(ws_name: str, name: str = "Site", **repo) -> Project:
    return Project(name=name, workspace=ws_name, repo=RepoConfig(**repo))


# ── the name ─────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("source, name", [
    ("https://github.com/snooker155/agents_hub.git", "agents_hub"),
    ("https://github.com/acme/site", "site"),
    ("git@github.com:acme/site.git", "site"),
    ("acme/My.Repo", "My.Repo"),
    ("/srv/checkouts/agents_hub/", "agents_hub"),
    ("https://gitlab.com/group/sub/proj.git", "proj"),
])
def test_the_folder_is_named_after_the_repository(source, name):
    assert repo_folder_name(source) == name


@pytest.mark.parametrize("source", ["", None, ".git", "../..", "///"])
def test_repo_only_when_nothing_names_it(source):
    assert repo_folder_name(source) == "repo"
    assert repo_folder_name(source, "acme/site") == "site"


# ── where a clone goes ───────────────────────────────────────────────────────

def test_a_clone_goes_into_the_project_folder_under_the_repository_name(ws):
    name, _folder = ws
    project = _project(name, url="https://github.com/acme/site-app.git")
    assert project_repo_path(project) == "Site/site-app"
    # The name can come from what the caller knows when the record has no URL yet.
    assert project_repo_path(_project(name), "", "acme/site-app") == "Site/site-app"


def test_a_place_inside_the_project_folder_is_kept(ws):
    name, _folder = ws
    # A clone made as <project folder>/repo before the naming rule, and an
    # attached directory (the project folder itself).
    assert project_repo_path(_project(name, url="https://x/y/site.git", local_path="Site/repo")) == "Site/repo"
    assert project_repo_path(_project(name, name="site", local_path="site")) == "site"


def test_a_place_outside_the_project_folder_counts_only_while_it_exists(ws):
    name, folder = ws
    project = _project(name, url="https://github.com/acme/site-app.git", local_path="repo")
    assert not repo_inside_project(project)
    # Nothing there: the next clone goes inside.
    assert project_repo_path(project) == "Site/site-app"
    # A clone not moved in yet is still where the repository is.
    (folder / "repo").mkdir()
    assert project_repo_path(project) == "repo"


def test_clone_repo_clones_inside_the_project_folder(ws, monkeypatch):
    name, folder = ws
    cloned = []

    def fake_clone(url, clone_dir, **kwargs):
        cloned.append(Path(clone_dir))
        Path(clone_dir).mkdir(parents=True)
        return "cloned"
    monkeypatch.setattr(git_service.git_ops, "clone", fake_clone)
    monkeypatch.setattr(git_service, "sync_project_skills", lambda project: {})
    project = _project(name, url="https://github.com/acme/site-app.git", local_path="repo")
    result = git_service.clone_repo(project, folder)
    assert cloned == [folder / "Site" / "site-app"]
    assert result["local_path"] == "Site/site-app" and project.repo.local_path == "Site/site-app"


# ── moving a repository in ───────────────────────────────────────────────────

def test_a_repository_beside_the_project_folder_is_moved_in(ws):
    name, folder = ws
    _repository(folder / "repo")
    _git(folder / "repo", "branch", "feature")
    project = _project(name, url="https://github.com/acme/site-app.git", local_path="repo")

    assert git_service.move_repo_into_project(project, folder) == "Site/site-app"
    moved = folder / "Site" / "site-app"
    assert not (folder / "repo").exists()
    # The checkout came along whole: its files, its history, its branches.
    assert (moved / "README.md").read_text() == "hello\n"
    assert _git(moved, "rev-parse", "--show-toplevel") == str(moved.resolve())
    assert "feature" in _git(moved, "branch", "--format", "%(refname:short)").split()


def test_a_repository_with_no_known_name_keeps_the_name_of_its_folder(ws):
    name, folder = ws
    (folder / "legacy-code").mkdir()
    project = _project(name, local_path="legacy-code")
    assert git_service.move_repo_into_project(project, folder) == "Site/legacy-code"


def test_nothing_moves_when_it_is_not_needed_or_not_safe(ws):
    name, folder = ws
    move = git_service.move_repo_into_project
    # Already inside, or nothing recorded, or nothing there.
    assert move(_project(name, local_path="Site/site"), folder) is None
    assert move(_project(name), folder) is None
    assert move(_project(name, local_path="repo"), folder) is None
    # The target is taken: the repository stays where it is.
    (folder / "repo").mkdir()
    (folder / "Site" / "site-app").mkdir(parents=True)
    taken = _project(name, url="https://github.com/acme/site-app.git", local_path="repo")
    assert move(taken, folder) is None and (folder / "repo").is_dir()
    # Another project records the same folder.
    assert move(_project(name, name="Other", local_path="repo"), folder, shared=True) is None
    # A path that leaves the workspace, and the workspace itself.
    (folder.parent / "elsewhere").mkdir(exist_ok=True)
    assert move(_project(name, name="Other", local_path="../elsewhere"), folder) is None
    assert move(_project(name, name="Other", local_path="."), folder) is None


def test_every_project_gets_its_repository_moved_in_once(ws):
    name, folder = ws
    _repository(folder / "repo")
    project = _project(name, url="https://github.com/acme/site-app.git", local_path="repo")
    inside = _project(name, name="Docs", local_path="Docs/handbook")
    for p in (project, inside):
        ProjectStore().add(p)
    try:
        moved = git_service.move_repos_into_projects()
        assert {"project_id": project.id, "from": "repo", "to": "Site/site-app"} in moved
        assert all(m["project_id"] != inside.id for m in moved)
        assert ProjectStore().get(project.id).repo.local_path == "Site/site-app"
        assert (folder / "Site" / "site-app" / ".git").is_dir()
        assert all(m["project_id"] != project.id for m in git_service.move_repos_into_projects())
    finally:
        for p in (project, inside):
            ProjectStore().delete(p.id)


# ── what the agent is told ───────────────────────────────────────────────────

def test_a_worker_is_told_where_the_repository_is_in_its_folder(ws):
    """The run works in the project folder and the code is one folder down:
    without the sentence a model lists the top level, finds no source file
    and writes a new README beside the repository."""
    from tasks import service as ts
    from tasks.context import build_task_instruction
    name, folder = ws
    _repository(folder / "Site" / "site-app")
    project = _project(name, url="https://github.com/acme/site-app.git", local_path="Site/site-app")
    ProjectStore().add(project)
    try:
        task = ts.create_task("Add task types", workspace=name, project_id=project.id)
        text = build_task_instruction(str(task.id), "go", work_dir=str(folder / "Site"))
        assert "repository in the folder `site-app/`" in text
        assert "starts with `site-app/`" in text
        # Routing and review get no run note, so no sentence either.
        assert "site-app/" not in build_task_instruction(str(task.id), "go", worker=False)
    finally:
        ProjectStore().delete(project.id)


def test_no_repository_sentence_when_there_is_nothing_to_point_at(ws):
    from types import SimpleNamespace
    from tasks.context import project_repo_note
    name, folder = ws
    (folder / "Site").mkdir()
    attached = _project(name, local_path="Site")                      # the project folder is the repository
    not_cloned = _project(name, name="Shop", url="https://github.com/acme/shop.git")
    plain = _project(name, name="Notes")                              # no repository at all
    for p in (attached, not_cloned, plain):
        ProjectStore().add(p)
    try:
        assert project_repo_note(SimpleNamespace(project_id=None), str(folder)) == ""
        assert project_repo_note(SimpleNamespace(project_id="no-such-project"), str(folder)) == ""
        assert project_repo_note(SimpleNamespace(project_id=attached.id), str(folder / "Site")) == ""
        (folder / "Shop").mkdir()
        assert project_repo_note(SimpleNamespace(project_id=not_cloned.id), str(folder / "Shop")) == ""
        assert project_repo_note(SimpleNamespace(project_id=plain.id), str(folder)) == ""
    finally:
        for p in (attached, not_cloned, plain):
            ProjectStore().delete(p.id)


# ── the system workspace's copy ──────────────────────────────────────────────

@pytest.fixture
def system(tmp_path, monkeypatch):
    """A clean system workspace and a small repository standing in for the
    one the service runs from."""
    from common import system_workspace as sw
    from common.bootstrap import seed_registry_from_bootstrap
    seed_registry_from_bootstrap()
    origin = _repository(tmp_path / "hub-service")
    monkeypatch.setattr(sw, "PROJECT_ROOT", origin)
    monkeypatch.delenv("HOST_PROJECT_ROOT", raising=False)
    ProjectStore().delete(sw.PROJECT_ID)
    shutil.rmtree(sw.workspace_dir(), ignore_errors=True)
    yield sw, origin
    ProjectStore().delete(sw.PROJECT_ID)
    shutil.rmtree(sw.workspace_dir(), ignore_errors=True)


def test_the_copy_lives_in_the_project_folder_under_the_repository_name(system):
    sw, origin = system
    sw.ensure_system_workspace()
    # No origin URL in the stand-in repository: named after the checkout's folder.
    assert sw.repo_rel() == "Agents_Hub_copy/hub-service"
    assert ProjectStore().get(sw.PROJECT_ID).repo.local_path == "Agents_Hub_copy/hub-service"

    synced = sw.ensure_clone()
    assert synced["error"] is None and synced["workspace_path"] == "Agents_Hub_copy/hub-service"
    copy = sw.copy_dir()
    assert copy == sw.workspace_dir() / "Agents_Hub_copy" / "hub-service"
    assert (copy / "README.md").read_text() == "hello\n"
    # An agent working in the project folder has the code in front of it.
    from workspace import resolve_project_root
    project_folder = resolve_project_root(sw.WORKSPACE, sw.project_folder())
    assert (project_folder / "hub-service" / "README.md").is_file()


def test_the_copy_is_named_after_the_origin_of_the_running_repository(system):
    sw, origin = system
    _git(origin, "remote", "add", "origin", "https://github.com/snooker155/agents_hub.git")
    sw.ensure_system_workspace()
    assert sw.repo_rel() == "Agents_Hub_copy/agents_hub"


def test_a_copy_left_beside_the_project_folder_is_moved_in_at_startup(system):
    """What an install made before this rule holds: the copy at system/repo,
    the record saying ``repo``, and a project folder an agent already wrote
    into."""
    sw, origin = system
    sw.ensure_system_workspace()
    ws = sw.workspace_dir()
    old = ws / "repo"
    _git(ws, "clone", "-q", "--no-hardlinks", str(origin), str(old))
    _git(old, "branch", "system/2026-12-08-fix")
    (ws / "Agents_Hub_copy").mkdir(exist_ok=True)
    (ws / "Agents_Hub_copy" / "README.md").write_text("written by an agent that saw no code\n")
    ProjectStore().update(sw.PROJECT_ID, repo={"local_path": "repo"})

    assert sw.ensure_system_workspace() is True
    copy = ws / "Agents_Hub_copy" / "hub-service"
    assert not old.exists() and sw.copy_dir() == copy
    assert ProjectStore().get(sw.PROJECT_ID).repo.local_path == "Agents_Hub_copy/hub-service"
    # The branches the loop left came along, and what was in the project folder stayed.
    assert [b["name"] for b in sw.list_branches()] == ["system/2026-12-08-fix"]
    assert (ws / "Agents_Hub_copy" / "README.md").is_file()
    # A second start finds nothing to do.
    assert sw.ensure_system_workspace() is False


def test_a_project_pointed_at_a_remote_names_the_copy_after_that_repository(system):
    """The operator connected the project to the repository's home: the copy
    cloned from there at system/repo moves under that repository's name."""
    sw, origin = system
    sw.ensure_system_workspace()
    ws = sw.workspace_dir()
    _git(ws, "clone", "-q", "--no-hardlinks", str(origin), str(ws / "repo"))
    ProjectStore().update(sw.PROJECT_ID, repo={
        "type": "github", "url": "https://github.com/snooker155/agents_hub.git",
        "local_path": "repo", "remote_id": "snooker155/agents_hub"})
    sw.ensure_system_workspace()
    assert sw.repo_rel() == "Agents_Hub_copy/agents_hub"
    assert sw.copy_dir() == ws / "Agents_Hub_copy" / "agents_hub"
    # The Clone button and the sync agree on the place.
    assert project_repo_path(ProjectStore().get(sw.PROJECT_ID)) == "Agents_Hub_copy/agents_hub"


def test_the_copy_is_never_anywhere_but_its_own_folder(system):
    sw, origin = system
    sw.ensure_system_workspace()
    sw.ensure_clone()
    ws = sw.workspace_dir()
    for elsewhere in (ws / "repo", ws / "Agents_Hub_copy", ws, origin, origin.parent,
                      ws / "Agents_Hub_copy" / "other"):
        with pytest.raises(sw.SystemCopyError):
            sw._check_location(elsewhere)
    assert sw._check_location(sw.repo_dir()) == sw.repo_dir()
    # A record that names a place outside the project folder is not followed.
    ProjectStore().update(sw.PROJECT_ID, repo={"local_path": "../../elsewhere"})
    assert sw.repo_rel() == "Agents_Hub_copy/hub-service"
