"""What a task's page shows of the files its runs changed: never version
control's own files or a cache (tasks/context.py ``is_work_file``), and for a
file a file tool wrote, the recorded edits as diffs (tasks/file_changes.py,
``GET /api/tasks/{id}/result`` and ``/file-diff``)."""
from __future__ import annotations

import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

from managers import run_manager as rm
from tasks import file_changes
from tasks import service as ts
from tasks.context import changed_files_under, is_work_file

_PATH = "repo/src/board.jsx"


def _edit(path=_PATH, op="modify", old="old", new="new"):
    return {"op": op, "path": path, "additions": 1, "deletions": 1, "binary": False,
            "diff": f"--- a/{path}\n+++ b/{path}\n@@ -1 +1 @@\n-{old}\n+{new}\n"}


def _client():
    backend = str(Path(__file__).resolve().parents[1] / "dashboard" / "backend")
    if backend not in sys.path:
        sys.path.insert(0, backend)
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from routes import tasks as tasks_routes

    app = FastAPI()
    app.include_router(tasks_routes.router)
    return TestClient(app)


def _run(task_id, artifacts, files, agent_id="swe_agent", text="Done."):
    """A finished run of the task that recorded ``artifacts`` and whose
    result names ``files`` as changed."""
    rid = rm.new_unique_run_id()
    rm.open_run(rid, agent_id, task_id=str(task_id), status="running", link_to_session=False)
    rm.close_run(rid, status="completed", exit_code=0, output=text,
                 process={"tool_calls": [], "artifacts": list(artifacts)})
    ts.set_task_result(task_id, text, files=list(files), run_id=rid, agent_id=agent_id)
    return rid


# ── what is a run's work ─────────────────────────────────────────────────────

def test_version_control_files_and_caches_are_no_run_s_work():
    for work in ("src/board.jsx", "repo/src/board.jsx", "README.md", "docs/git/notes.md", ".github/workflows/ci.yml"):
        assert is_work_file(work), work
    for other in (".git/HEAD", "repo/.git/index", "repo/.git/objects/25/21499061907c", "repo\\.git\\COMMIT_EDITMSG",
                  "repo/pkg/__pycache__/models.cpython-312.pyc", "stray.pyc", "web/node_modules/left-pad/index.js",
                  ".venv/bin/python", ".pytest_cache/v/cache/lastfailed", "tool-outputs/r1/001-x.txt",
                  ".logs/run.log", ".progress.json", "task_files/brief.md", "", None):
        assert not is_work_file(other), other


def test_the_scan_for_changed_files_leaves_them_out_and_does_not_walk_into_them(tmp_path, monkeypatch):
    for rel in ("repo/src/board.jsx", "repo/.git/index", "repo/.git/objects/25/2149", "repo/src/__pycache__/a.pyc",
                "repo/web/node_modules/left-pad/index.js", "notes.md", "old.md"):
        target = tmp_path / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("x")
    long_ago = (datetime.now(timezone.utc) - timedelta(days=2)).timestamp()
    os.utime(tmp_path / "old.md", (long_ago, long_ago))
    started = datetime.now(timezone.utc) - timedelta(hours=1)

    walked = []
    real_walk = os.walk
    monkeypatch.setattr(os, "walk", lambda root: (walked.append(step[0]) or step for step in real_walk(root)))
    assert changed_files_under(tmp_path, started) == ["notes.md", "repo/src/board.jsx"]
    assert not [d for d in walked if ".git" in d or "node_modules" in d or "__pycache__" in d]


# ── the recorded edits ───────────────────────────────────────────────────────

def test_a_run_s_changes_are_a_line_per_file_spelled_as_its_list_of_files():
    artifacts = [
        {**_edit("src/new.py", op="add"), "additions": 10, "deletions": 0},
        {**_edit("src/new.py"), "additions": 2, "deletions": 1},
        _edit("src/board.jsx"),
        {**_edit("src/gone.py", op="delete"), "additions": 0, "deletions": 7},
        {"op": "add", "path": "img/logo.png", "diff": "", "additions": 0, "deletions": 0, "binary": True},
    ]
    rows = {r["path"]: r for r in file_changes.summary(artifacts, ["repo/src/board.jsx", "repo/src/new.py"])}
    assert rows["repo/src/new.py"] == {"path": "repo/src/new.py", "op": "add", "additions": 12,
                                       "deletions": 1, "binary": False}
    assert rows["repo/src/board.jsx"]["op"] == "modify"
    assert rows["src/gone.py"]["op"] == "delete" and rows["src/gone.py"]["deletions"] == 7
    assert rows["img/logo.png"]["binary"] is True


def test_two_paths_name_one_file_when_one_is_the_tail_of_the_other():
    assert file_changes.same_file("repo/src/a.py", "repo/src/a.py")
    assert file_changes.same_file("src/a.py", "repo/src/a.py") and file_changes.same_file("repo/src/a.py", "src/a.py")
    assert not file_changes.same_file("src/aa.py", "a.py")
    assert not file_changes.same_file("src/a.py", "lib/a.py")
    assert not file_changes.same_file("", "a.py")


def test_the_result_lists_no_git_file_and_says_what_each_run_changed():
    task = ts.create_task("Brighter button")
    git_files = ["repo/.git/COMMIT_EDITMSG", "repo/.git/index", "repo/.git/objects/25/2149",
                 "repo/src/__pycache__/board.cpython-312.pyc"]
    first = _run(task.id, [_edit(new="mid")], [_PATH])
    second = _run(task.id, [_edit(old="mid"), _edit("repo/.git/config")], [*git_files, _PATH, "repo/notes.md"])

    data = _client().get(f"/api/tasks/{task.id}/result").json()
    assert data["files"] == [_PATH, "repo/notes.md"]
    by_run = {e["run_id"]: e for e in data["results"]}
    assert by_run[first]["files"] == [_PATH]
    assert by_run[second]["files"] == [_PATH, "repo/notes.md"]
    # What the file tools recorded, without the diff: a file a command wrote
    # (notes.md) is in the list of files and has no line here.
    assert by_run[second]["changes"] == [
        {"path": _PATH, "op": "modify", "additions": 1, "deletions": 1, "binary": False}]
    assert "diff" not in by_run[first]["changes"][0]

    # The Files tab's own list of a finished run's files leaves them out too.
    ts.assign_agent(task.id, "swe_agent", None, run_id=second)
    assert _client().get(f"/api/tasks/{task.id}/workspace-files").json()["files"] == [_PATH, "repo/notes.md"]


def test_a_file_s_diff_is_every_recorded_edit_of_it_in_order():
    parent = ts.create_task("Login page")
    child = ts.create_task("The form", parent_id=parent.id)
    first = _run(parent.id, [_edit(new="mid"), _edit("repo/other.py")], [_PATH])
    second = _run(child.id, [_edit(old="mid")], [_PATH])
    client = _client()

    data = client.get(f"/api/tasks/{parent.id}/file-diff", params={"path": _PATH}).json()
    assert data["path"] == _PATH
    assert [c["run_id"] for c in data["changes"]] == [first, second]
    assert "+mid" in data["changes"][0]["diff"] and "-mid" in data["changes"][1]["diff"]
    assert data["changes"][0]["agent_id"] == "swe_agent" and data["changes"][0]["at"]
    # The subtask's run says whose it is.
    assert "subtask" not in data["changes"][0]
    assert data["changes"][1]["subtask"]["id"] == str(child.id)

    one = client.get(f"/api/tasks/{parent.id}/file-diff", params={"path": _PATH, "run_id": second}).json()
    assert [c["run_id"] for c in one["changes"]] == [second]
    # A file no file tool wrote has no recorded edit.
    assert client.get(f"/api/tasks/{parent.id}/file-diff", params={"path": "repo/notes.md"}).json()["changes"] == []
    assert client.get(f"/api/tasks/{parent.id}/file-diff", params={"path": " "}).status_code == 400
