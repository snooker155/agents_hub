"""Branches of a project's repository from its page: the list, a switch, a
merge into the branch checked out and a sync with the remote
(connectors/git/git_ops.py, projects/git_service.py and the routes under
``/api/projects/{id}/git/``).

Every test works on a real repository with a bare "origin" beside it, as
tests/test_git_publish.py does: nothing is mocked and nothing leaves the
machine.
"""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path
from uuid import uuid4

import pytest

BACKEND = str(Path(__file__).resolve().parents[1] / "dashboard" / "backend")
if BACKEND not in sys.path:
    sys.path.insert(0, BACKEND)

from connectors.git import git_ops
from connectors.git.git_ops import GitOpsError, MergeConflict


def _git(repo_dir: Path, *args: str) -> str:
    result = subprocess.run(["git", *args], cwd=str(repo_dir), capture_output=True, text=True)
    assert result.returncode == 0, f"git {' '.join(args)} failed: {result.stderr}"
    return result.stdout


def _commit(repo_dir: Path, name: str, text: str, message: str) -> None:
    (repo_dir / name).write_text(text)
    _git(repo_dir, "add", name)
    _git(repo_dir, "commit", "-q", "-m", message)


def _init(work: Path, origin: Path) -> None:
    subprocess.run(["git", "init", "--bare", "-q", str(origin)], check=True)
    work.mkdir(parents=True)
    _git(work, "init", "-q")
    _git(work, "config", "user.email", "agent@example.com")
    _git(work, "config", "user.name", "Agent")
    _git(work, "remote", "add", "origin", str(origin))
    _commit(work, "README.md", "hello\n", "initial")
    _git(work, "branch", "-M", "main")
    _git(work, "push", "-q", "-u", "origin", "main")


@pytest.fixture
def repo(tmp_path):
    """A work tree on "main", pushed to a bare origin."""
    work = tmp_path / "work"
    _init(work, tmp_path / "origin.git")
    return work


def _push_from_elsewhere(repo: Path, tmp_path: Path, branch: str, name: str, text: str) -> None:
    """Somebody else pushes a commit to *branch* of the same origin."""
    other = tmp_path / f"other-{uuid4().hex[:6]}"
    origin = _git(repo, "remote", "get-url", "origin").strip()
    subprocess.run(["git", "clone", "-q", origin, str(other)], check=True)
    _git(other, "config", "user.email", "other@example.com")
    _git(other, "config", "user.name", "Other")
    _git(other, "checkout", "-q", "-B", branch)
    _commit(other, name, text, f"{branch}: {name}")
    _git(other, "push", "-q", "origin", branch)


# ── git_ops: list_branches ───────────────────────────────────────────────────

def test_list_branches_has_the_local_ones_first_then_the_remote(repo):
    _git(repo, "checkout", "-q", "-b", "feature/menu")
    _commit(repo, "menu.py", "menu\n", "Add the menu")

    listed = git_ops.list_branches(repo)

    assert [(b["name"], b["remote"]) for b in listed] == [
        ("feature/menu", False), ("main", False), ("origin/main", True)]
    menu, main, _ = listed
    assert menu["subject"] == "Add the menu" and menu["sha"] and menu["date"]
    assert main["upstream"] == "origin/main" and menu["upstream"] == ""


# ── git_ops: checkout ────────────────────────────────────────────────────────

def test_checkout_switches_and_carries_uncommitted_changes(repo):
    _git(repo, "branch", "feature/menu")
    (repo / "notes.md").write_text("not committed\n")

    assert git_ops.checkout(repo, "feature/menu") == "feature/menu"

    assert git_ops.current_branch(repo) == "feature/menu"
    assert (repo / "notes.md").read_text() == "not committed\n"


def test_checkout_of_a_remote_branch_makes_the_local_one_that_follows_it(repo, tmp_path):
    _push_from_elsewhere(repo, tmp_path, "feature/remote", "r.py", "r\n")
    git_ops.fetch(repo)

    assert git_ops.checkout(repo, "origin/feature/remote") == "feature/remote"

    assert git_ops.current_branch(repo) == "feature/remote"
    assert _git(repo, "rev-parse", "--abbrev-ref", "feature/remote@{upstream}").strip() == "origin/feature/remote"
    # With the local branch there, the remote name switches to it.
    _git(repo, "checkout", "-q", "main")
    assert git_ops.checkout(repo, "origin/feature/remote") == "feature/remote"


def test_checkout_refuses_an_unknown_branch_and_a_switch_that_would_overwrite(repo):
    with pytest.raises(GitOpsError, match="no branch named"):
        git_ops.checkout(repo, "nowhere")
    with pytest.raises(GitOpsError, match="no branch named"):
        git_ops.checkout(repo, "--orphan")
    _git(repo, "checkout", "-q", "-b", "feature/menu")
    _commit(repo, "README.md", "from the feature\n", "Feature readme")
    _git(repo, "checkout", "-q", "main")
    (repo / "README.md").write_text("changed here, not committed\n")

    with pytest.raises(GitOpsError):
        git_ops.checkout(repo, "feature/menu")

    assert git_ops.current_branch(repo) == "main"
    assert (repo / "README.md").read_text() == "changed here, not committed\n"


# ── git_ops: merge ───────────────────────────────────────────────────────────

def test_merge_fast_forwards_when_the_branch_is_only_behind(repo):
    _git(repo, "checkout", "-q", "-b", "feature/menu")
    _commit(repo, "menu.py", "menu\n", "Add the menu")
    _git(repo, "checkout", "-q", "main")

    result = git_ops.merge(repo, "feature/menu")

    assert result["into"] == "main" and result["merged"] == "feature/menu"
    assert result["updated"] is True and result["fast_forward"] is True
    assert (repo / "menu.py").exists()
    # A second time there is nothing left to take.
    assert git_ops.merge(repo, "feature/menu")["updated"] is False


def test_merge_makes_a_merge_commit_when_both_sides_moved(repo):
    _git(repo, "checkout", "-q", "-b", "feature/menu")
    _commit(repo, "menu.py", "menu\n", "Add the menu")
    _git(repo, "checkout", "-q", "main")
    _commit(repo, "main.py", "main\n", "Main moves on")
    _git(repo, "checkout", "-q", "feature/menu")

    result = git_ops.merge(repo, "main")

    assert result["updated"] is True and result["fast_forward"] is False
    assert (repo / "main.py").exists() and (repo / "menu.py").exists()
    assert len(_git(repo, "rev-list", "--parents", "-n", "1", "HEAD").split()) == 3
    assert git_ops.has_changes(repo) is False


def test_merge_takes_a_remote_branch_after_a_fetch(repo, tmp_path):
    _git(repo, "checkout", "-q", "-b", "feature/menu")
    _push_from_elsewhere(repo, tmp_path, "main", "news.py", "news\n")
    git_ops.fetch(repo)

    result = git_ops.merge(repo, "origin/main")

    assert result["updated"] is True and (repo / "news.py").exists()


def test_a_merge_that_conflicts_is_undone_and_names_the_files(repo):
    _git(repo, "checkout", "-q", "-b", "feature/menu")
    _commit(repo, "README.md", "from the feature\n", "Feature readme")
    _git(repo, "checkout", "-q", "main")
    _commit(repo, "README.md", "from main\n", "Main readme")
    head = git_ops.head_sha(repo)

    with pytest.raises(MergeConflict) as caught:
        git_ops.merge(repo, "feature/menu")

    assert caught.value.files == ["README.md"] and "README.md" in str(caught.value)
    assert git_ops.head_sha(repo) == head
    assert git_ops.has_changes(repo) is False
    assert (repo / "README.md").read_text() == "from main\n"
    assert not (repo / ".git" / "MERGE_HEAD").exists()


def test_merge_refuses_uncommitted_changes_itself_and_an_unknown_branch(repo):
    _git(repo, "checkout", "-q", "-b", "feature/menu")
    _commit(repo, "menu.py", "menu\n", "Add the menu")
    _git(repo, "checkout", "-q", "main")
    with pytest.raises(GitOpsError, match="nothing to merge it into"):
        git_ops.merge(repo, "main")
    with pytest.raises(GitOpsError, match="no branch named"):
        git_ops.merge(repo, "nowhere")
    (repo / "README.md").write_text("changed, not committed\n")
    head = git_ops.head_sha(repo)

    with pytest.raises(GitOpsError, match="not committed"):
        git_ops.merge(repo, "feature/menu")

    assert git_ops.head_sha(repo) == head and not (repo / "menu.py").exists()
    # A file git does not follow yet is no obstacle.
    _git(repo, "checkout", "-q", "--", "README.md")
    (repo / "notes.md").write_text("new\n")
    assert git_ops.merge(repo, "feature/menu")["updated"] is True


# ── git_ops: fetch, fast_forward ─────────────────────────────────────────────

def test_fetch_brings_new_remote_branches_and_fast_forward_moves_the_default(repo, tmp_path):
    _git(repo, "checkout", "-q", "-b", "feature/menu")
    _push_from_elsewhere(repo, tmp_path, "main", "news.py", "news\n")
    _push_from_elsewhere(repo, tmp_path, "feature/other", "o.py", "o\n")
    before = _git(repo, "rev-parse", "main").strip()

    git_ops.fetch(repo)

    assert "origin/feature/other" in [b["name"] for b in git_ops.list_branches(repo)]
    assert _git(repo, "rev-parse", "main").strip() == before          # a fetch moves no local branch
    assert git_ops.fast_forward(repo, "main") is True
    assert _git(repo, "rev-parse", "main").strip() == _git(repo, "rev-parse", "origin/main").strip()
    assert git_ops.fast_forward(repo, "main") is False                 # already there


def test_fast_forward_leaves_the_branch_checked_out_and_one_that_diverged(repo, tmp_path):
    _push_from_elsewhere(repo, tmp_path, "main", "news.py", "news\n")
    git_ops.fetch(repo)
    # main is checked out: its files are not touched from here.
    assert git_ops.fast_forward(repo, "main") is False and not (repo / "news.py").exists()
    _commit(repo, "local.py", "local\n", "A commit only here")
    _git(repo, "checkout", "-q", "-b", "feature/menu")
    here = _git(repo, "rev-parse", "main").strip()

    assert git_ops.fast_forward(repo, "main") is False

    assert _git(repo, "rev-parse", "main").strip() == here


# ── the routes ───────────────────────────────────────────────────────────────

def _make_project(tmp_path_factory):
    """A project whose repository is in a workspace folder of the test's
    state, with a bare origin beside it."""
    from common.paths import PROJECTS_FILE
    from projects.models import Project, RepoConfig
    from projects.storage import ProjectStore
    from workspace.storage import WORKSPACES_ROOT

    tag = uuid4().hex[:8]
    ws_name = f"branches_ws_{tag}"
    ws_dir = WORKSPACES_ROOT / ws_name
    repo_dir = ws_dir / "proj" / "repo"
    origin = ws_dir / "origin.git"
    ws_dir.mkdir(parents=True)
    _init(repo_dir, origin)
    project = Project(
        name=f"branches-project-{tag}", type="code", workspace=ws_name,
        repo=RepoConfig(type="local", url=str(origin), branch="main", local_path="proj/repo"),
    )
    ProjectStore(path=PROJECTS_FILE).add(project)
    return project, repo_dir


@pytest.fixture
def client():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from routes.projects import router as projects_router

    app = FastAPI()
    app.include_router(projects_router)
    return TestClient(app)


def test_the_branches_route_lists_them_with_the_current_and_the_default(tmp_path_factory, client):
    project, repo_dir = _make_project(tmp_path_factory)
    _git(repo_dir, "checkout", "-q", "-b", "feature/menu")

    body = client.get(f"/api/projects/{project.id}/git/branches").json()

    assert body["current"] == "feature/menu" and body["default"] == "main"
    assert [b["name"] for b in body["branches"]] == ["feature/menu", "main", "origin/main"]
    assert client.get("/api/projects/nope/git/branches").status_code == 404


def test_the_checkout_route_switches_and_reports_a_refusal(tmp_path_factory, client):
    project, repo_dir = _make_project(tmp_path_factory)
    _git(repo_dir, "branch", "feature/menu")

    resp = client.post(f"/api/projects/{project.id}/git/checkout", json={"branch": "feature/menu"})

    assert resp.status_code == 200 and resp.json()["branch"] == "feature/menu"
    assert git_ops.current_branch(repo_dir) == "feature/menu"
    refused = client.post(f"/api/projects/{project.id}/git/checkout", json={"branch": "nowhere"})
    assert refused.status_code == 400 and "no branch named" in refused.json()["detail"]


def test_the_merge_route_merges_and_answers_409_on_a_conflict(tmp_path_factory, client):
    project, repo_dir = _make_project(tmp_path_factory)
    _git(repo_dir, "checkout", "-q", "-b", "feature/menu")
    _commit(repo_dir, "menu.py", "menu\n", "Add the menu")
    _commit(repo_dir, "README.md", "from the feature\n", "Feature readme")
    _git(repo_dir, "checkout", "-q", "-b", "feature/other", "main")
    _commit(repo_dir, "other.py", "other\n", "Add the other")

    merged = client.post(f"/api/projects/{project.id}/git/merge", json={"branch": "feature/menu"})

    assert merged.status_code == 200
    assert merged.json()["into"] == "feature/other" and merged.json()["updated"] is True
    assert (repo_dir / "menu.py").exists()

    _git(repo_dir, "checkout", "-q", "main")
    _commit(repo_dir, "README.md", "from main\n", "Main readme")
    conflict = client.post(f"/api/projects/{project.id}/git/merge", json={"branch": "feature/menu"})
    assert conflict.status_code == 409 and "README.md" in conflict.json()["detail"]
    assert git_ops.has_changes(repo_dir) is False

    (repo_dir / "README.md").write_text("not committed\n")
    dirty = client.post(f"/api/projects/{project.id}/git/merge", json={"branch": "feature/other"})
    assert dirty.status_code == 400 and "not committed" in dirty.json()["detail"]


def test_the_sync_route_fetches_and_moves_the_default_branch_when_it_is_not_checked_out(
        tmp_path_factory, client, tmp_path):
    project, repo_dir = _make_project(tmp_path_factory)
    _git(repo_dir, "checkout", "-q", "-b", "feature/menu")
    _push_from_elsewhere(repo_dir, tmp_path, "main", "news.py", "news\n")
    _push_from_elsewhere(repo_dir, tmp_path, "feature/other", "o.py", "o\n")

    body = client.post(f"/api/projects/{project.id}/git/sync").json()

    assert body == {"default_branch": "main", "default_updated": True, "warning": None}
    assert _git(repo_dir, "rev-parse", "main") == _git(repo_dir, "rev-parse", "origin/main")
    names = [b["name"] for b in client.get(f"/api/projects/{project.id}/git/branches").json()["branches"]]
    assert "origin/feature/other" in names
    # Nothing of the branch checked out moved; a merge takes the news.
    assert not (repo_dir / "news.py").exists()
    assert client.post(f"/api/projects/{project.id}/git/merge", json={"branch": "main"}).json()["updated"] is True
    assert (repo_dir / "news.py").exists()
    again = client.post(f"/api/projects/{project.id}/git/sync").json()
    assert again["default_updated"] is False


def test_the_sync_route_refuses_a_repository_with_no_remote(tmp_path_factory, client):
    project, repo_dir = _make_project(tmp_path_factory)
    _git(repo_dir, "remote", "remove", "origin")

    resp = client.post(f"/api/projects/{project.id}/git/sync")

    assert resp.status_code == 400 and "no remote" in resp.json()["detail"]
