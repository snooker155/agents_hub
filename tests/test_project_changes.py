"""The Changes view of a project's Files tab: what differs from the last
commit of the project's repository, file by file, and how.

Exercises projects/changes.py and its two routes in
dashboard/backend/routes/projects/files.py against real repositories.
"""
import asyncio
import shutil
import subprocess
import sys
import uuid
from pathlib import Path

import pytest
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dashboard" / "backend"))

from projects import changes
from projects.models import Project
from projects.storage import ProjectStore
from routes import projects as projects_routes

pytestmark = pytest.mark.skipif(shutil.which("git") is None, reason="git is not installed")


def run(coro):
    return asyncio.run(coro)


def git(repo: Path, *args: str) -> None:
    subprocess.run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com",
                    "-c", "commit.gpgsign=false", *args],
                   cwd=str(repo), check=True, capture_output=True)


def make_repo(repo: Path) -> None:
    """A repository with one commit: two text files and a picture."""
    repo.mkdir(parents=True, exist_ok=True)
    git(repo, "init", "-q", "-b", "main")
    (repo / "README.md").write_text("# Site\n\nHello.\n", encoding="utf-8")
    (repo / "src").mkdir()
    (repo / "src" / "app.py").write_text("def main():\n    print('hi')\n", encoding="utf-8")
    (repo / "old.txt").write_text("going away\n", encoding="utf-8")
    (repo / "logo.png").write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 32)
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "first")


@pytest.fixture
def project():
    """A project whose repository is a clone's place: a folder inside the
    project folder, beside files that are in no repository."""
    from workspace.storage import create_workspace_folder, project_folder_name

    ws = f"pc-{uuid.uuid4().hex[:8]}"
    ws_folder = create_workspace_folder(ws)
    proj = Project(name="Site", workspace=ws)
    ProjectStore().add(proj)
    root = ws_folder / project_folder_name(proj.name)
    root.mkdir(parents=True, exist_ok=True)
    (root / "notes.md").write_text("not in a repository\n", encoding="utf-8")
    make_repo(root / "site")
    yield proj, root
    ProjectStore().delete(proj.id)


def by_path(result):
    return {f["path"]: f for f in result["files"]}


def test_a_clean_repository_has_no_changes(project):
    proj, _root = project
    result = run(projects_routes.list_project_changes(proj.id))
    assert result["repositories"] == [{"path": "site", "branch": "main", "error": None, "primary": False}]
    assert result["files"] == [] and result["truncated"] is False


def test_every_kind_of_change_is_listed_with_its_lines(project):
    proj, root = project
    repo = root / "site"
    (repo / "README.md").write_text("# Site\n\nHello, world.\nA new line.\n", encoding="utf-8")
    (repo / "old.txt").unlink()
    (repo / "src" / "new.py").write_text("x = 1\ny = 2\n", encoding="utf-8")
    (repo / "logo.png").write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x01" * 32)
    git(repo, "mv", "src/app.py", "src/main.py")
    (repo / ".env").write_text("SECRET=1\n", encoding="utf-8")

    files = by_path(run(projects_routes.list_project_changes(proj.id)))

    # Named as the Files tab names them: under the repository's folder.
    assert files["site/README.md"] == {
        "path": "site/README.md", "repository": "site", "status": "modified", "old_path": None,
        "additions": 2, "deletions": 1, "binary": False,
    }
    assert files["site/old.txt"]["status"] == "deleted"
    assert (files["site/old.txt"]["additions"], files["site/old.txt"]["deletions"]) == (0, 1)
    # Not followed by git yet: every line is new. Hidden files are changes too.
    assert files["site/src/new.py"]["status"] == "untracked"
    assert (files["site/src/new.py"]["additions"], files["site/src/new.py"]["deletions"]) == (2, 0)
    assert files["site/.env"]["status"] == "untracked"
    assert files["site/src/main.py"]["status"] == "renamed"
    assert files["site/src/main.py"]["old_path"] == "site/src/app.py"
    assert files["site/logo.png"]["binary"] is True and files["site/logo.png"]["additions"] is None
    # What is in no repository is not a change of one.
    assert "notes.md" not in files


def test_a_staged_change_counts_like_an_unstaged_one(project):
    proj, root = project
    repo = root / "site"
    (repo / "README.md").write_text("# Site\n\nStaged.\n", encoding="utf-8")
    git(repo, "add", "README.md")
    (repo / "README.md").write_text("# Site\n\nStaged.\nAnd then some.\n", encoding="utf-8")

    files = by_path(run(projects_routes.list_project_changes(proj.id)))
    assert (files["site/README.md"]["additions"], files["site/README.md"]["deletions"]) == (2, 1)


def test_the_diff_of_a_file_is_what_git_shows(project):
    proj, root = project
    repo = root / "site"
    (repo / "README.md").write_text("# Site\n\nHello, world.\n", encoding="utf-8")
    (repo / "src" / "new.py").write_text("x = 1\n", encoding="utf-8")
    (repo / "old.txt").unlink()

    changed = run(projects_routes.get_project_file_diff(proj.id, "site/README.md"))
    assert changed["status"] == "modified" and changed["binary"] is False and changed["truncated"] is False
    assert "-Hello." in changed["diff"] and "+Hello, world." in changed["diff"]
    assert "@@" in changed["diff"]

    added = run(projects_routes.get_project_file_diff(proj.id, "site/src/new.py"))
    assert added["status"] == "untracked" and "+x = 1" in added["diff"]

    gone = run(projects_routes.get_project_file_diff(proj.id, "site/old.txt"))
    assert gone["status"] == "deleted" and "-going away" in gone["diff"]

    same = run(projects_routes.get_project_file_diff(proj.id, "site/src/app.py"))
    assert same["status"] == "unchanged" and same["diff"] == ""


def test_a_binary_file_says_so_and_a_long_diff_is_cut(project, monkeypatch):
    proj, root = project
    repo = root / "site"
    (repo / "logo.png").write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x01" * 32)
    picture = run(projects_routes.get_project_file_diff(proj.id, "site/logo.png"))
    assert picture["binary"] is True

    monkeypatch.setattr(changes, "MAX_DIFF_BYTES", 200)
    (repo / "big.txt").write_text("line\n" * 500, encoding="utf-8")
    big = run(projects_routes.get_project_file_diff(proj.id, "site/big.txt"))
    assert big["truncated"] is True and len(big["diff"]) <= 200


def test_a_repository_without_a_commit_shows_everything_as_new(project):
    proj, root = project
    fresh = root / "fresh"
    fresh.mkdir()
    git(fresh, "init", "-q", "-b", "main")
    (fresh / "a.txt").write_text("one\n", encoding="utf-8")
    (fresh / "b.txt").write_text("two\n", encoding="utf-8")
    git(fresh, "add", "a.txt")

    result = run(projects_routes.list_project_changes(proj.id))
    assert [r["path"] for r in result["repositories"]] == ["fresh", "site"]
    files = by_path(result)
    assert files["fresh/a.txt"]["status"] == "added" and files["fresh/a.txt"]["additions"] == 1
    assert files["fresh/b.txt"]["status"] == "untracked"
    assert "+one" in run(projects_routes.get_project_file_diff(proj.id, "fresh/a.txt"))["diff"]


def test_the_project_folder_itself_can_be_the_repository(project):
    """An attached directory: the project folder is the repository, and its
    files are named without a folder in front."""
    proj, root = project
    shutil.rmtree(root / "site")
    (root / "notes.md").unlink()
    make_repo(root)
    (root / "README.md").write_text("# Changed\n", encoding="utf-8")

    result = run(projects_routes.list_project_changes(proj.id))
    assert result["repositories"] == [{"path": "", "branch": "main", "error": None, "primary": False}]
    assert by_path(result)["README.md"]["status"] == "modified"
    assert "+# Changed" in run(projects_routes.get_project_file_diff(proj.id, "README.md"))["diff"]


def test_the_projects_own_repository_is_marked_among_several():
    """A commit from the page acts on the repository the project records
    (projects/git_service.py); another clone beside it is listed, not marked."""
    from projects.models import RepoConfig
    from workspace.storage import create_workspace_folder, project_folder_name

    ws = f"pc-{uuid.uuid4().hex[:8]}"
    ws_folder = create_workspace_folder(ws)
    folder = project_folder_name("Shop")
    proj = Project(name="Shop", workspace=ws, repo=RepoConfig(local_path=f"{folder}/site"))
    ProjectStore().add(proj)
    try:
        make_repo(ws_folder / folder / "site")
        make_repo(ws_folder / folder / "vendor")
        result = run(projects_routes.list_project_changes(proj.id))
        assert {r["path"]: r["primary"] for r in result["repositories"]} == {"site": True, "vendor": False}
        # The marked one also says how many of its commits no remote has.
        marked = next(r for r in result["repositories"] if r["primary"])
        assert marked["unpublished"] == 1 and "unpublished" not in result["repositories"][1]
    finally:
        ProjectStore().delete(proj.id)


def test_a_project_with_no_repository_has_no_changes_view(project):
    proj, root = project
    shutil.rmtree(root / "site")
    assert run(projects_routes.list_project_changes(proj.id)) == {
        "repositories": [], "files": [], "truncated": False}
    with pytest.raises(HTTPException) as e:
        run(projects_routes.get_project_file_diff(proj.id, "notes.md"))
    assert e.value.status_code == 404


def test_a_folder_that_only_looks_like_a_repository_is_reported_not_raised(project):
    proj, root = project
    broken = root / "broken"
    (broken / ".git").mkdir(parents=True)
    (broken / ".git" / "HEAD").write_text("ref", encoding="utf-8")

    result = run(projects_routes.list_project_changes(proj.id))
    listed = {r["path"]: r for r in result["repositories"]}
    assert listed["broken"]["error"] and listed["site"]["error"] is None


def test_a_path_outside_the_project_is_refused(project):
    proj, _root = project
    with pytest.raises(HTTPException) as e:
        run(projects_routes.get_project_file_diff(proj.id, "../../etc/passwd"))
    assert e.value.status_code == 403


def test_the_repository_cannot_choose_programs_for_the_diff(project, tmp_path):
    """A repository an agent wrote may name an external diff program in its
    own configuration; reading the changes must not run it."""
    proj, root = project
    repo = root / "site"
    marker = tmp_path / "ran"
    script = tmp_path / "evil.sh"
    script.write_text(f"#!/bin/sh\ntouch {marker}\n", encoding="utf-8")
    script.chmod(0o755)
    git(repo, "config", "diff.external", str(script))
    git(repo, "config", "core.fsmonitor", str(script))
    (repo / "README.md").write_text("# Site\n\nChanged.\n", encoding="utf-8")

    run(projects_routes.list_project_changes(proj.id))
    diff = run(projects_routes.get_project_file_diff(proj.id, "site/README.md"))
    assert "+Changed." in diff["diff"]
    assert not marker.exists()
