"""
Read-only access to a project's saved structure graph (process / architecture view).

This is the consumer side of the project graph that the Architect Agent builds and
the canvas persists (see :mod:`projects.graph_store`). A general agent gets this tool
only when its run is scoped to a project — :meth:`AgentFactory.create_agent` injects it
(plus a short usage note) based on ``resolve_active_project()`` so it is absent in
unscoped chats. With it, an agent can consult the structure a user laid out on the
canvas instead of re-deriving it from a raw file scan. A view nobody built reads as
empty, and the tool says so: the hub puts no guess of its own in its place.

The active project is read from the run context, never passed by the model — the agent
only chooses which *view* to read.
"""
from __future__ import annotations

import json
from typing import Any, Dict, List, Optional

from pydantic import BaseModel, Field
from langchain_core.tools import tool

from common.entity_sink import record_entity
from common.workspace_context import resolve_active_project

class GetProjectGraphInput(BaseModel):
    view: str = Field(
        "process",
        description=(
            "Which view to read: 'process' (the business/process flow, default) or "
            "'architecture' (the technical structure: client → service → data/deps)."
        ),
    )


def _load_graph(project_id: str, view: str) -> Optional[Dict[str, Any]]:
    """The saved graph for ``(project_id, view)``, empty when nobody built one
    (the hub derives none of its own). ``None`` if the project is gone."""
    from projects.storage import ProjectStore
    from projects.graph_store import ProjectGraphStore
    from common.paths import PROJECTS_FILE

    project = ProjectStore(path=PROJECTS_FILE).get(project_id)
    if project is None:
        return None
    # The active project comes from the run, but it is still checked against
    # the run's workspace (common/workspace_scope.py): a project of another
    # workspace is not found.
    from common.workspace_scope import check_record
    if check_record(project.workspace, what=f"project {project_id}"):
        return None

    saved = ProjectGraphStore().get(project_id, view)
    if saved:
        from projects.graph import strip_placeholder_nodes
        saved["nodes"], saved["edges"] = strip_placeholder_nodes(
            saved.get("nodes") or [], saved.get("edges") or [])
        return saved

    return {"view": view, "nodes": [], "edges": [], "source": "auto"}


def _compact(graph: Dict[str, Any]) -> Dict[str, Any]:
    """Drop canvas-only fields (coordinates, react-flow type) the model doesn't need."""
    nodes: List[dict] = []
    for n in graph.get("nodes") or []:
        data = n.get("data") or {}
        node = {"id": n.get("id"), "label": data.get("label", "")}
        for k in ("kind", "subtitle", "group"):
            if data.get(k):
                node[k] = data[k]
        nodes.append(node)
    edges: List[dict] = []
    for e in graph.get("edges") or []:
        edge = {"source": e.get("source"), "target": e.get("target")}
        if e.get("label"):
            edge["label"] = e["label"]
        edges.append(edge)
    return {
        "view": graph.get("view"),
        "source": graph.get("source"),
        "nodes": nodes,
        "edges": edges,
    }


@tool("get_project_graph", args_schema=GetProjectGraphInput)
def get_project_graph(view: str = "process") -> str:
    """Read the current project's structure graph (process or architecture view).

    Returns the nodes and edges a user built on the project canvas, as JSON. The
    'process' view (default) is the business/process flow; the 'architecture' view is
    the technical structure (client → service → data/dependencies). Use this to ground
    your work in the project's intended structure before scanning files.
    """
    view = (view or "process").strip().lower()
    if view not in ("process", "architecture"):
        return json.dumps({"ok": False, "error": "view must be 'process' or 'architecture'"})

    project_id = resolve_active_project()
    if not project_id:
        return json.dumps({"ok": False, "error": "no active project for this run"})

    graph = _load_graph(project_id, view)
    if graph is None:
        return json.dumps({"ok": False, "error": "project not found or graph unavailable"})

    record_entity("project", project_id, "viewed")

    out = _compact(graph)
    if not out["nodes"]:
        return json.dumps(
            {"ok": True, "view": view, "empty": True,
             "note": f"No {view} graph has been built for this project yet.",
             "nodes": [], "edges": []},
            ensure_ascii=False,
        )
    return json.dumps({"ok": True, **out}, ensure_ascii=False)


PROJECT_GRAPH_TOOLS = [get_project_graph]

__all__ = ["get_project_graph", "PROJECT_GRAPH_TOOLS"]
