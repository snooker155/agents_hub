"""
Remote state (common/remote_state.py): an agent process with no database calls
marked store functions on the hub, inside the workspace its run token was
minted for, and fails loudly on any store access nobody marked.
"""
from __future__ import annotations

import dataclasses
import json
from datetime import date, datetime, timezone
from decimal import Decimal
from pathlib import Path
from typing import Optional
from uuid import UUID

import pytest
from pydantic import BaseModel

from common import db, remote_state, run_tokens
from common.remote_state import ScopeError, hub_call
from tasks.models import TaskStatus


# ── functions the tests mark ─────────────────────────────────────────────────

class Box(BaseModel):
    name: str
    size: int = 0


@dataclasses.dataclass
class Pair:
    left: int
    right: str


@hub_call("workspace")
def ws_echo(workspace: Optional[str] = None, value: int = 0):
    return {"workspace": workspace, "value": value}


@hub_call("workspace")
def hub_saw(workspace: str):
    """What arrived on the hub, as a plain string (not translated back)."""
    return "seen:" + str(workspace)


@hub_call("task:task_id")
def task_title(task_id: str):
    from uuid import UUID
    from tasks.service import get_task
    found = get_task(UUID(task_id))
    return found.title if found else None


@hub_call("global")
def shapes():
    return {"when": datetime(2026, 10, 30, 12, tzinfo=timezone.utc), "day": date(2026, 10, 30),
            "pair": (1, "a"), "tags": {"x"}, "raw": b"\x00\x01", "path": Path("/tmp/x"),
            "box": Box(name="b", size=3), "dc": Pair(2, "z"), 7: "int key",
            "id": UUID("12345678-1234-5678-1234-567812345678"), "money": Decimal("1.50"),
            "status": TaskStatus.resolved}


@hub_call("global")
def fails(kind: str):
    if kind == "value":
        raise ValueError("bad value")
    if kind == "key":
        raise KeyError("missing")
    raise ScopeError("own error type")


@hub_call("global")
def over_budget():
    from common.user_budget import UserBudgetExceededError
    raise UserBudgetExceededError("u-1", 2.5, 1.0, "ann")


@hub_call("global")
def opens_db():
    return db.get_conn().execute("SELECT 1").fetchone()[0]


@hub_call("global")
def returns_object():
    return object()


@hub_call("workspace")
def charged_to(workspace: Optional[str] = None):
    """Who a run opened on the hub by this call would be charged to."""
    from common.attribution import launching_key, launching_user
    return {"user": launching_user(), "key": launching_key()}


@hub_call("global")
def not_listed():  # its module is left out of REMOTE_MODULES in one test
    return 1


@pytest.fixture
def remote(monkeypatch):
    """This test's process as an agent container: no database, store calls go
    through the hub's dispatch (in process, JSON on the wire) with a run token
    of workspace ``acme``."""
    run_tokens._cache.clear()
    top = __name__.split(".", 1)[0]
    monkeypatch.setattr(remote_state, "REMOTE_MODULES", (__name__,))
    monkeypatch.setattr(remote_state, "_OWN_PACKAGES", remote_state._OWN_PACKAGES | {top})
    state = {"token": run_tokens.mint(run_id="run-remote", workspace="acme")}

    def transport(payload):
        from common import identity
        wire = json.loads(json.dumps(payload))
        # The hub's request comes in on the run token, which runs as the
        # service principal: no person, only what the call itself carries.
        user = identity.set_current_user(identity.SERVICE_PRINCIPAL.id)
        try:
            with remote_state.hub_side():
                row = run_tokens.resolve(state["token"])
                try:
                    body = remote_state.dispatch(row, wire)
                except ScopeError as exc:
                    raise ScopeError(str(exc))
        finally:
            identity.reset_current_user(user)
        return json.loads(json.dumps(body))

    monkeypatch.setattr(remote_state, "_transport", transport)
    monkeypatch.setenv(remote_state.ENV, "1")
    yield state
    run_tokens._cache.clear()


# ── the process without a database ───────────────────────────────────────────

def test_a_remote_process_cannot_open_the_database(remote):
    with pytest.raises(remote_state.RemoteStateError, match="hub_call"):
        db.get_conn()
    with pytest.raises(remote_state.RemoteStateError):
        with db.transaction():
            pass
    # The hub side of a call opens it as usual.
    assert opens_db() == 1


def test_marked_functions_run_locally_outside_a_container():
    assert ws_echo("acme", 2) == {"workspace": "acme", "value": 2}
    assert opens_db() == 1


def test_a_remote_call_is_charged_from_the_hubs_records_not_the_containers(remote):
    """An instance carrier serves many people's turns and has no database. It
    sends the turn's mailbox message id, never a person; the hub reads the
    person the API wrote into that message. A message of another instance,
    and a person bound in the container's own context, count for nothing."""
    import chat.runs  # noqa: F401 - a process that serves chat turns has it loaded
    from chat.runs import reset_turn_context, set_turn_context
    from common import charge, identity
    from instances import inbox
    charge._cache.clear()
    with remote_state.hub_side():
        bob = identity.create_user("bob-charge", "pw-123456789")
        mine = inbox.enqueue("inst_mine", "hi", kind=inbox.KIND_TURN,
                             payload={"kind": "agent", "user_id": bob["id"], "key_id": None})
        other = inbox.enqueue("inst_other", "hi", kind=inbox.KIND_TURN,
                              payload={"kind": "agent", "user_id": bob["id"], "key_id": None})
        remote["token"] = run_tokens.mint(instance_id="inst_mine", workspace="acme")

    def in_turn(msg_id, user=None):
        ctx = set_turn_context({"msg_id": msg_id})
        token = identity.set_current_user(user)
        try:
            return charged_to()
        finally:
            identity.reset_current_user(token)
            reset_turn_context(ctx)

    assert in_turn(mine)["user"] == bob["id"]
    assert in_turn(other)["user"] == identity.SERVICE_PRINCIPAL.id
    # Whatever the container's own context says is not sent at all.
    assert in_turn(None, user=bob["id"])["user"] == identity.SERVICE_PRINCIPAL.id
    charge._cache.clear()


# ── scope ────────────────────────────────────────────────────────────────────

def test_workspace_scope_fills_in_and_refuses_another(remote):
    assert ws_echo(value=1) == {"workspace": "acme", "value": 1}
    assert ws_echo("acme") == {"workspace": "acme", "value": 0}
    with pytest.raises(ScopeError, match="not this run's workspace"):
        ws_echo("other")
    with pytest.raises(ScopeError):
        ws_echo("default")


def test_record_scope_follows_the_record_to_its_workspace(remote, monkeypatch):
    from tasks.service import create_task
    with remote_state.hub_side():
        mine = create_task("mine", workspace="acme")
        theirs = create_task("theirs", workspace="other")
    assert task_title(str(mine.id)) == "mine"
    with pytest.raises(ScopeError, match="not in this run's workspace"):
        task_title(str(theirs.id))
    # A task that does not exist reveals nothing: the function finds nothing.
    assert task_title("00000000-0000-0000-0000-000000000000") is None


def test_default_workspace_token_reaches_only_default_records(remote):
    from tasks.service import create_task
    with remote_state.hub_side():
        remote["token"] = run_tokens.mint(run_id="run-default", workspace=None)
        plain = create_task("plain")
        scoped = create_task("scoped", workspace="acme")
    assert task_title(str(plain.id)) == "plain"
    with pytest.raises(ScopeError):
        task_title(str(scoped.id))
    assert ws_echo() == {"workspace": None, "value": 0}


def test_a_bad_scope_fails_at_import():
    with pytest.raises(ValueError):
        hub_call("task")
    with pytest.raises(ValueError):
        hub_call(":x")


# ── values and errors ────────────────────────────────────────────────────────

def test_values_come_back_as_what_they_were(remote):
    got = shapes()
    assert got["when"] == datetime(2026, 10, 30, 12, tzinfo=timezone.utc)
    assert got["day"] == date(2026, 10, 30)
    assert got["pair"] == (1, "a") and got["tags"] == {"x"} and got["raw"] == b"\x00\x01"
    assert got["path"] == Path("/tmp/x")
    assert got["box"] == Box(name="b", size=3) and got["dc"] == Pair(2, "z")
    assert got[7] == "int key"
    assert got["id"] == UUID("12345678-1234-5678-1234-567812345678")
    assert got["money"] == Decimal("1.50") and got["status"] is TaskStatus.resolved


def test_exceptions_come_back_as_themselves(remote):
    with pytest.raises(ValueError, match="bad value"):
        fails("value")
    with pytest.raises(KeyError):
        fails("key")
    with pytest.raises(ScopeError, match="own error type"):
        fails("scope")
    with pytest.raises(TypeError, match="cannot send"):
        returns_object()


def test_an_exception_that_wants_more_than_a_message_comes_back_whole(remote):
    """A budget refusal raised on the hub reaches the container as itself,
    with its numbers, so the chat's refusal card can say them."""
    from common.budget import BudgetExceededError
    from common.user_budget import UserBudgetExceededError
    with pytest.raises(UserBudgetExceededError) as caught:
        over_budget()
    exc = caught.value
    assert isinstance(exc, BudgetExceededError)
    assert (exc.user_id, exc.spend, exc.limit, exc.period) == ("u-1", 2.5, 1.0, "monthly")
    assert "ann" in str(exc)


def test_only_listed_modules_and_marked_functions_run(remote, monkeypatch):
    monkeypatch.setattr(remote_state, "REMOTE_MODULES", ())
    with pytest.raises(LookupError):
        not_listed()


def test_classes_outside_the_codebase_are_never_rebuilt():
    with pytest.raises(ValueError, match="refusing"):
        remote_state.decode({"__rs": "model", "c": "subprocess:Popen", "v": {}})
    with pytest.raises(ValueError, match="refusing"):
        remote_state.decode({"__rs": "dataclass", "c": "os:stat_result", "v": {}})
    # An exception type from outside comes back as a plain RemoteCallError.
    err = remote_state._rebuild_error({"type": "subprocess:CalledProcessError", "message": "x"})
    assert isinstance(err, remote_state.RemoteCallError)


# ── through the app ──────────────────────────────────────────────────────────

@pytest.fixture
def client(monkeypatch):
    from fastapi.testclient import TestClient
    from dashboard.backend.main import app
    top = __name__.split(".", 1)[0]
    monkeypatch.setattr(remote_state, "REMOTE_MODULES", (__name__,))
    monkeypatch.setattr(remote_state, "_OWN_PACKAGES", remote_state._OWN_PACKAGES | {top})
    run_tokens._cache.clear()
    return TestClient(app)


@pytest.mark.parametrize("mode", ["single", "multi"])
def test_the_route_needs_a_run_token_and_checks_scope(monkeypatch, client, mode):
    from common.config import settings
    monkeypatch.setattr(settings, "auth_mode", mode, raising=False)
    monkeypatch.setattr(settings, "api_token", "", raising=False)
    token = run_tokens.mint(run_id="run-route", workspace="acme")
    headers = {"Authorization": f"Bearer {token}"}
    key = f"{__name__}:ws_echo"

    ok = client.post("/api/run-state/call", json={"fn": key, "kwargs": {"value": 3}}, headers=headers)
    assert ok.status_code == 200, ok.text
    assert ok.json() == {"ok": True, "result": {"workspace": "acme", "value": 3}}

    other = client.post("/api/run-state/call", json={"fn": key, "args": ["other"]}, headers=headers)
    assert other.status_code == 403
    missing = client.post("/api/run-state/call", json={"fn": "os:system", "args": ["true"]},
                          headers=headers)
    assert missing.status_code == 404
    bad = client.post("/api/run-state/call", json={"fn": key, "kwargs": {"nope": 1}}, headers=headers)
    assert bad.status_code == 400
    # No run token, no call: not even the single-mode operator.
    assert client.post("/api/run-state/call", json={"fn": key}).status_code in (401, 403)


def test_a_container_path_reaches_the_hub_as_the_hubs_path(remote, monkeypatch):
    """The workspace folder is mounted at /workspace; the hub knows it by its
    own path, and finds the workspace from where that path sits (a project
    folder inside it included). A path the hub sends back is the container's
    again."""
    from common.paths import WORKSPACES_ROOT
    host = WORKSPACES_ROOT / "acme"
    monkeypatch.setenv(remote_state.HOST_WORKSPACE_ENV, str(host))
    monkeypatch.setenv("AGENT_WORKSPACE", "acme")
    assert hub_saw("/workspace/projects/site") == "seen:" + str(host / "projects" / "site")
    assert ws_echo("/workspace/projects/site")["workspace"] == str(host / "projects" / "site")
    with pytest.raises(ScopeError):
        ws_echo(str(WORKSPACES_ROOT / "other" / "x"))
    # A path that is not under /workspace is sent as it is.
    with pytest.raises(ScopeError):
        ws_echo("/workspaces-elsewhere")


def test_the_graph_tool_of_a_projects_run_reads_the_graph_through_the_hub(remote, monkeypatch):
    """get_project_graph is given to an agent only in a run scoped to a
    project, so it is not in the catalog the tool sweep walks, and its store
    opened the database in the container: the run ended with RemoteStateError
    at the tool's first call."""
    import json as _json
    from common.workspace_context import _project_ctx
    from projects.graph_store import ProjectGraphStore
    from projects.models import Project
    from projects.storage import ProjectStore
    from tools.project_graph import get_project_graph
    monkeypatch.setattr(remote_state, "REMOTE_MODULES", remote_state.REMOTE_MODULES + (
        "projects.storage", "projects.graph_store"))
    with remote_state.hub_side():
        mine = ProjectStore().add(Project(name="mine", workspace="acme"))
        theirs = ProjectStore().add(Project(name="theirs", workspace="other"))
        for project in (mine, theirs):
            ProjectGraphStore().save(project.id, "process", [
                {"id": "a", "data": {"label": "Order placed"}}], [], source="manual")

    def read(project_id):
        token = _project_ctx.set(project_id)
        try:
            return _json.loads(get_project_graph.invoke({"view": "process"}))
        finally:
            _project_ctx.reset(token)

    assert read(mine.id)["nodes"] == [{"id": "a", "label": "Order placed"}]
    # Another workspace's project stays out of reach from this run's token.
    with pytest.raises(ScopeError):
        read(theirs.id)

    # A project an agent deletes takes its graphs with it, also from a container.
    with remote_state.hub_side():
        ProjectStore().delete(mine.id)
    assert ProjectGraphStore().delete_project(mine.id) == 1
    with remote_state.hub_side():
        assert ProjectGraphStore().get(mine.id, "process") is None


def test_a_command_in_a_container_runs_in_the_mounted_folder(remote, monkeypatch, tmp_path):
    """A task's run in a container has the task's own folder at /workspace
    (a project's run its project folder), not the workspace's. run_shell
    asked the hub for the workspace's folder by name and got the hub's path,
    which the container does not have: every command ended "[Errno 2] No
    such file or directory" before it started."""
    from common.paths import WORKSPACES_ROOT
    from tools import shell
    mount = tmp_path / "workspace"
    mount.mkdir()
    monkeypatch.setattr(remote_state, "CONTAINER_WORKSPACE", str(mount))
    monkeypatch.setenv(remote_state.HOST_WORKSPACE_ENV,
                       str(WORKSPACES_ROOT / "acme" / ".tasks" / "site" / "S-1"))
    monkeypatch.setenv("AGENT_WORKSPACE", "acme")
    monkeypatch.chdir(tmp_path)  # a run container starts in /app, outside every workspace

    assert remote_state.run_folder() == str(mount)
    assert shell._resolve_shell_cwd() == str(mount)
    monkeypatch.setattr(shell, "_shell_in_container", lambda: False)
    (mount / "here.txt").write_text("x")
    out = shell.run_shell.invoke({"command": "ls"})
    assert "exit_code: 0" in out and "here.txt" in out

    # Not a container, or one with no folder mounted: nothing to name.
    monkeypatch.delenv(remote_state.HOST_WORKSPACE_ENV)
    assert remote_state.run_folder() is None
    monkeypatch.setenv(remote_state.HOST_WORKSPACE_ENV, "/somewhere")
    monkeypatch.setenv(remote_state.ENV, "")
    assert remote_state.run_folder() is None
