"""A project's graph view holds only what a person drew or the Architect Agent
built. The hub derives no sketch of its own from the project's folder: not on
the canvas, not in the tool agents read the graph with, not in the Architect's
prompt, and not in place of a generation that failed."""
from __future__ import annotations

import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient


@pytest.fixture
def client(tmp_path, monkeypatch):
    from routes import projects as project_routes
    from routes import workspaces
    from projects.storage import ProjectStore
    monkeypatch.setattr(project_routes, "_store", ProjectStore(path=tmp_path / "projects.json"))
    app = FastAPI()
    for r in (workspaces.router, project_routes.router):
        app.include_router(r)
    c = TestClient(app)
    assert c.post("/api/workspaces", json={"name": "sketch-ws"}).status_code == 200
    return c


def _project_with_code(client, name="sketch-proj"):
    """A project whose folder holds what the old scan turned into nodes: a
    React frontend, a FastAPI backend, a Postgres dependency and a module."""
    from workspace import get_workspace_folder, project_folder_name
    resp = client.post("/api/projects", json={"name": name, "workspace": "sketch-ws"})
    assert resp.status_code == 200, resp.text
    root = get_workspace_folder("sketch-ws") / project_folder_name(name)
    (root / "billing").mkdir(parents=True, exist_ok=True)
    (root / "package.json").write_text(json.dumps({"dependencies": {"react": "18"}}))
    (root / "requirements.txt").write_text("fastapi\npsycopg\n")
    (root / "billing" / "api.py").write_text("from fastapi import FastAPI\n")
    return resp.json()["id"], root


@pytest.mark.parametrize("view", ["architecture", "process"])
def test_a_view_nobody_built_is_empty(client, view):
    pid, _root = _project_with_code(client)
    graph = client.get(f"/api/projects/{pid}/graph", params={"view": view}).json()
    assert graph == {"view": view, "nodes": [], "edges": [], "source": "auto"}


def test_reset_leaves_the_view_empty(client):
    from routes.projects._common import _graph_store
    pid, _root = _project_with_code(client)
    _graph_store.save(pid, "architecture", [{"id": "a", "data": {"label": "A"}}], [], source="manual")
    assert client.get(f"/api/projects/{pid}/graph").json()["nodes"]
    assert client.delete(f"/api/projects/{pid}/graph").json() == {"reset": True}
    assert client.get(f"/api/projects/{pid}/graph").json()["nodes"] == []


def test_the_tool_agents_read_the_graph_with_reports_none_built(client):
    from common.workspace_context import _project_ctx
    from tools.project_graph import get_project_graph
    pid, _root = _project_with_code(client)
    token = _project_ctx.set(pid)
    try:
        out = json.loads(get_project_graph.invoke({"view": "architecture"}))
    finally:
        _project_ctx.reset(token)
    assert out["ok"] is True and out["empty"] is True
    assert out["nodes"] == [] and out["edges"] == []
    assert "No architecture graph has been built" in out["note"]


def test_a_sketch_kept_by_an_earlier_failed_generation_reads_as_empty(client):
    """Before, a generation that returned no graph saved the sketch with the
    source "auto". Such a record is not somebody's graph."""
    from routes.projects._common import _graph_store
    pid, _root = _project_with_code(client)
    sketch = [{"id": "frontend", "data": {"label": "sketch-proj UI", "kind": "frontend"}}]
    _graph_store.save(pid, "architecture", sketch, [], source="auto")
    assert _graph_store.get(pid, "architecture")["nodes"] == []
    assert client.get(f"/api/projects/{pid}/graph").json()["nodes"] == []

    _graph_store.save(pid, "architecture", [{"id": "mine", "data": {"label": "Mine"}}], [], source="manual")
    assert [n["id"] for n in client.get(f"/api/projects/{pid}/graph").json()["nodes"]] == ["mine"]


def test_the_architects_prompt_carries_the_files_and_no_guessed_components(client):
    from projects.graph import build_generation_prompt
    from routes import projects as project_routes
    pid, root = _project_with_code(client)
    prompt = build_generation_prompt(project_routes._store.get(pid), "architecture", root)
    assert "Detected components" not in prompt and "Top-level modules" not in prompt
    assert "PostgreSQL" not in prompt and "sketch-proj UI" not in prompt
    assert "billing/" in prompt and "requirements.txt" in prompt  # the project map, as the files are


def test_output_with_no_graph_is_no_graph():
    from projects.graph import finalize_generated_output
    assert finalize_generated_output(None, "architecture") is None
    assert finalize_generated_output("I could not read the project.", "architecture") is None
    assert finalize_generated_output('{"nodes": [], "edges": []}', "architecture") is None
    built = finalize_generated_output(
        '{"nodes": [{"id": "api", "label": "API", "kind": "backend"}], "edges": []}', "architecture")
    assert built["source"] == "generated" and [n["id"] for n in built["nodes"]] == ["api"]


def test_a_failed_generation_answers_502_and_keeps_what_was_saved(client, monkeypatch):
    import projects.graph as graph_mod
    from routes.projects._common import _graph_store
    pid, _root = _project_with_code(client)
    monkeypatch.setattr(graph_mod, "generate_graph_via_llm", lambda project, view, root: None)

    resp = client.post(f"/api/projects/{pid}/graph/generate")
    assert resp.status_code == 502 and "returned no graph" in resp.json()["detail"]
    assert _graph_store.get(pid, "architecture") is None

    _graph_store.save(pid, "architecture", [{"id": "mine", "data": {"label": "Mine"}}], [], source="manual")
    assert client.post(f"/api/projects/{pid}/graph/generate").status_code == 502
    kept = _graph_store.get(pid, "architecture")
    assert kept["source"] == "manual" and [n["id"] for n in kept["nodes"]] == ["mine"]


def test_a_failed_streamed_generation_reports_it_and_keeps_what_was_saved(client, monkeypatch):
    import projects.graph as graph_mod
    from routes.projects._common import _graph_store
    pid, _root = _project_with_code(client)
    monkeypatch.setattr(graph_mod, "_ensure_architect_agent", lambda: False)
    _graph_store.save(pid, "architecture", [{"id": "mine", "data": {"label": "Mine"}}], [], source="manual")

    body = client.get(f"/api/projects/{pid}/graph/generate/stream").text
    events = [json.loads(line[len("data: "):]) for line in body.splitlines() if line.startswith("data: ")]
    assert any(e["type"] == "error" for e in events)
    graph = next(e for e in events if e["type"] == "graph")
    assert graph["source"] == "manual" and [n["id"] for n in graph["nodes"]] == ["mine"]
    assert events[-1] == {"type": "done", "source": "manual"}
    assert _graph_store.get(pid, "architecture")["source"] == "manual"
