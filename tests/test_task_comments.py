"""A person's comments on a task (tasks/service.py add_task_comment): kept in
the task's activity, read by the next run, and written with an assignment."""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

from tasks import service as ts
from tasks.context import build_task_instruction, comments_section
from tasks.models import TaskStatus


def _client(*routers):
    backend = str(Path(__file__).resolve().parents[1] / "dashboard" / "backend")
    if backend not in sys.path:
        sys.path.insert(0, backend)
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    for r in routers:
        app.include_router(r)
    return TestClient(app)


def test_a_comment_is_an_entry_of_the_task_activity():
    task = ts.create_task("Menu page")
    entry = ts.add_task_comment(task.id, "  Make the header sticky  ", author="Ann", author_id="u1")
    assert entry["type"] == "comment" and entry["id"]
    assert entry["message"] == "Make the header sticky"
    assert [c["id"] for c in ts.get_task_comments(task.id)] == [entry["id"]]
    assert entry["id"] in [e.get("id") for e in ts.get_task_activity_log(task.id)]


def test_an_empty_comment_is_refused():
    task = ts.create_task("Menu page")
    with pytest.raises(ValueError):
        ts.add_task_comment(task.id, "   ")


def test_deleting_a_comment_leaves_the_rest_of_the_activity():
    task = ts.create_task("Menu page")
    first = ts.add_task_comment(task.id, "one")
    second = ts.add_task_comment(task.id, "two")
    assert ts.delete_task_comment(task.id, first["id"]) is True
    assert ts.delete_task_comment(task.id, first["id"]) is False
    assert [c["id"] for c in ts.get_task_comments(task.id)] == [second["id"]]
    assert "created" in [e.get("type") for e in ts.get_task_activity_log(task.id)]


def test_a_run_reads_the_comments():
    task = ts.create_task("Menu page", description="Build the menu")
    assert comments_section(task.id) == ""
    ts.add_task_comment(task.id, "Use the brand font", author="Ann")
    text = build_task_instruction(str(task.id), "")
    assert "COMMENTS FROM PEOPLE ON THIS TASK" in text
    assert "Ann:\nUse the brand font" in text
    assert "NEW" not in comments_section(task.id)


def test_a_comment_after_the_last_result_is_marked_new():
    task = ts.create_task("Menu page")
    ts.add_task_comment(task.id, "Use the brand font")
    ts.set_task_result(task.id, "made index.html", run_id="r1", agent_id="swe_agent")
    ts.add_task_comment(task.id, "The header overlaps the logo, fix it")
    block = comments_section(task.id)
    old, new = block.split("The header overlaps")[0], block.split("Use the brand font")[1]
    assert "NEW" not in old.split("Use the brand font")[0]
    assert "(NEW, written after the previous run)" in new
    # The previous output comes before the comment that asks to change it.
    text = build_task_instruction(str(task.id), "")
    assert text.index("OUTPUT FROM PREVIOUS AGENT RUN") < text.index("COMMENTS FROM PEOPLE")


def test_comments_from_before_a_reset_are_not_read():
    task = ts.create_task("Menu page")
    ts.add_task_comment(task.id, "old remark")
    ts.append_task_activity_log(task.id, "history_cleared", "Reset to todo")
    assert comments_section(task.id) == ""
    ts.add_task_comment(task.id, "fresh remark")
    block = comments_section(task.id)
    assert "fresh remark" in block and "old remark" not in block


def test_the_comment_routes_add_and_delete():
    from dashboard.backend.routes.tasks import router as tasks_router

    client = _client(tasks_router)
    task = ts.create_task("Menu page")
    assert client.post(f"/api/tasks/{task.id}/comments", json={"text": " "}).status_code == 400
    resp = client.post(f"/api/tasks/{task.id}/comments", json={"text": "Add a footer"})
    assert resp.status_code == 200
    comment = resp.json()["comment"]
    log = client.get(f"/api/tasks/{task.id}/activity-log").json()["activity_log"]
    assert [e["message"] for e in log if e.get("type") == "comment"] == ["Add a footer"]

    assert client.delete(f"/api/tasks/{task.id}/comments/{comment['id']}").status_code == 200
    assert client.delete(f"/api/tasks/{task.id}/comments/{comment['id']}").status_code == 404
    assert ts.get_task_comments(task.id) == []


def test_an_assignment_saves_its_comment_before_the_run_starts(monkeypatch):
    from dashboard.backend.routes.tasks import router as tasks_router

    seen = []

    def fake_assign_agent_to_task(task_id, agent_id, params, *, task_to_dict):
        # What the run would read as it starts.
        seen.append(comments_section(task_id))
        return {"task": {"id": str(task_id)}, "run_id": "r1", "pending_approval": False}

    monkeypatch.setattr("dashboard.backend.routes.tasks.assign_agent_to_task", fake_assign_agent_to_task)
    task = ts.create_task("Menu page")
    ts.update_task(task.id, status=TaskStatus.done)
    resp = _client(tasks_router).post(
        f"/api/tasks/{task.id}/assign", json={"agent_id": "swe_agent", "comment": "Make the logo bigger"})
    assert resp.status_code == 200
    assert "Make the logo bigger" in seen[0]
    assert [c["message"] for c in ts.get_task_comments(task.id)] == ["Make the logo bigger"]


def test_a_refused_assignment_takes_its_comment_back(monkeypatch):
    from dashboard.backend.routes.tasks import router as tasks_router
    from tasks.assign import AssignError

    def refuse(task_id, agent_id, params, *, task_to_dict):
        raise AssignError("Agent not found", status=404)

    monkeypatch.setattr("dashboard.backend.routes.tasks.assign_agent_to_task", refuse)
    task = ts.create_task("Menu page")
    resp = _client(tasks_router).post(
        f"/api/tasks/{task.id}/assign", json={"agent_id": "nobody", "comment": "Make the logo bigger"})
    assert resp.status_code == 404
    assert ts.get_task_comments(task.id) == []


def test_a_team_and_a_loop_get_the_comments_in_their_goal():
    from tasks.assign import _goal_with_comments

    task = ts.create_task("Menu page")
    assert _goal_with_comments(task.id, "Build it") == "Build it"
    ts.add_task_comment(task.id, "Keep it one page")
    goal = _goal_with_comments(task.id, "Build it")
    assert goal.startswith("Build it\n\n") and "Keep it one page" in goal
