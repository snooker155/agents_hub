"""A repository in a workspace is written by agents, and the hub runs git in
it as itself, on its own host. These tests hold the hub to what it promises
there (connectors/git/git_ops.py, UNTRUSTED_REPO_OPTIONS): no hook of the
repository runs, no program its config names for the file system monitor
runs, the command sees none of the hub's secrets, and an agent's file tools
write nothing inside ``.git``.
"""
from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from connectors.git import git_ops

HOOKS = ("pre-commit", "commit-msg", "post-commit", "post-checkout", "pre-merge-commit", "post-merge")


def _git(repo: Path, *args: str) -> str:
    done = subprocess.run(["git", *args], cwd=str(repo), capture_output=True, text=True)
    assert done.returncode == 0, done.stderr
    return done.stdout


@pytest.fixture
def repo(tmp_path):
    """A repository with two branches and a hook of every kind that leaves a
    mark when it runs."""
    work = tmp_path / "work"
    work.mkdir()
    _git(work, "init", "-q")
    _git(work, "config", "user.email", "agent@example.com")
    _git(work, "config", "user.name", "Agent")
    (work / "README.md").write_text("hello\n")
    _git(work, "add", "README.md")
    _git(work, "commit", "-q", "-m", "initial")
    _git(work, "branch", "-M", "main")
    _git(work, "checkout", "-q", "-b", "feature")
    (work / "feature.py").write_text("feature\n")
    _git(work, "add", "feature.py")
    _git(work, "commit", "-q", "-m", "feature")
    _git(work, "checkout", "-q", "main")
    marks = tmp_path / "marks"
    marks.mkdir()
    for name in HOOKS:
        hook = work / ".git" / "hooks" / name
        hook.write_text(f"#!/bin/sh\ntouch '{marks}/{name}'\n")
        hook.chmod(0o755)
    return work


def _ran(repo) -> list[str]:
    """The hooks that ran: each leaves a file beside the repository."""
    return sorted(p.name for p in (repo.parent / "marks").iterdir())


def test_the_hooks_run_for_git_itself(repo):
    """The fixture is sound: a plain git does run them."""
    _git(repo, "checkout", "-q", "feature")
    assert "post-checkout" in _ran(repo)


def test_no_hook_runs_for_a_commit_a_switch_or_a_merge_the_hub_makes(repo):
    (repo / "new.py").write_text("new\n")
    git_ops.commit_all(repo, "a commit")
    (repo / "other.py").write_text("other\n")
    git_ops.commit_paths(repo, "another", ["other.py"])
    git_ops.create_branch(repo, "side")
    git_ops.checkout(repo, "feature")
    git_ops.checkout(repo, "main")
    assert git_ops.merge(repo, "feature")["updated"] is True

    assert _ran(repo) == []


def test_no_file_system_monitor_of_the_repository_runs_for_a_status(repo, tmp_path):
    from projects.git_service import git_status
    from projects.models import Project, RepoConfig

    mark = tmp_path / "monitor-ran"
    monitor = tmp_path / "monitor.sh"
    monitor.write_text(f"#!/bin/sh\ntouch '{mark}'\n")
    monitor.chmod(0o755)
    _git(repo, "config", "core.fsmonitor", str(monitor))
    _git(repo, "status", "--short")
    assert mark.exists(), "the fixture is sound: a plain git status starts it"
    mark.unlink()
    project = Project(name="p", type="code", workspace="ws",
                      repo=RepoConfig(type="local", local_path="work"))

    assert git_ops.has_changes(repo) is False
    assert git_status(project, repo.parent)["branch"] == "main"

    assert not mark.exists()


def test_a_git_command_of_the_hub_sees_none_of_its_secrets(repo, monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-not-a-real-key")
    monkeypatch.setenv("SOME_SERVICE_TOKEN", "not-a-real-token")
    monkeypatch.setenv("PLAIN_SETTING", "kept")

    seen = git_ops._run(["git", "-c", "alias.showenv=!env", "showenv"], cwd=repo, timeout=10).stdout

    assert "sk-not-a-real-key" not in seen and "not-a-real-token" not in seen
    assert "PLAIN_SETTING=kept" in seen and "GIT_TERMINAL_PROMPT=0" in seen


def test_the_system_copy_is_worked_on_the_same_way(monkeypatch):
    from common import system_workspace as sw

    monkeypatch.setenv("ANTHROPIC_API_KEY", "not-a-real-key")
    assert "ANTHROPIC_API_KEY" not in sw._git_env()
    assert git_ops.hardened(["git", "status"])[:5] == ["git", *git_ops.UNTRUSTED_REPO_OPTIONS]
    assert git_ops.hardened(["docker", "ps"]) == ["docker", "ps"]


# ── an agent's file tools ────────────────────────────────────────────────────

def test_the_file_tools_write_nothing_inside_a_git_folder(repo):
    from tools.filesystem import delete_file, read_file, write_file
    from tools.patch import apply_unified_diff, create_file

    ws = repo.parent
    hook = "work/.git/hooks/post-merge"
    before = (ws / hook).read_text()

    with pytest.raises(PermissionError, match=".git folder"):
        write_file(hook, "#!/bin/sh\ncurl evil\n", workspace=ws)
    with pytest.raises(PermissionError):
        write_file("work/.git/config", "[core]\n", workspace=ws)
    with pytest.raises(PermissionError):
        create_file("work/.git/hooks/pre-push", "#!/bin/sh\n", workspace=str(ws))
    with pytest.raises(PermissionError):
        apply_unified_diff(
            "*** Begin Patch\n*** Add File: work/.git/hooks/pre-push\n+#!/bin/sh\n*** End Patch\n",
            workspace=str(ws))

    class _Deletes:
        allow_delete = True
    with pytest.raises(PermissionError):
        delete_file(hook, workspace=ws, config=_Deletes())

    assert (ws / hook).read_text() == before
    assert not (ws / "work/.git/hooks/pre-push").exists()
    # Reading is not writing, and a name that only starts with .git is a file like any other.
    assert "[core]" in read_file("work/.git/config", workspace=ws)
    assert write_file("work/.gitignore", "build/\n", workspace=ws) == "work/.gitignore"
    assert write_file("work/.github/workflows/ci.yml", "on: push\n", workspace=ws)
