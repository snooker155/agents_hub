"""
The edits a task's runs made to files, for the task page to show as diffs.

A run's file tools report every write, edit and delete with the file's text
before and after (common/artifact_sink.py), and the run keeps the diffs on
its record (``artifacts`` of its payload, agents/callbacks/chat_stream.py
``ArtifactCollector``). This module reads them back by task:

- :func:`summary` — what one run changed, a line per file, for the list of
  changed files under the run's result;
- :func:`edits` — every recorded edit of one file, in the order the runs made
  them, with the diffs, for the diff of a file.

What a run changed with a command (``sed -i``, a formatter, a code generator)
went past the file tools and has no record here: such a file is in the task's
list of changed files (found by its modification time, tasks/context.py) with
no diff to show.
"""
from __future__ import annotations

import logging
from typing import Any, Dict, Iterable, List, Optional

log = logging.getLogger(__name__)


def _norm(path: Any) -> str:
    return str(path or "").replace("\\", "/").strip("/")


def same_file(a: Any, b: Any) -> bool:
    """Whether two relative paths name one file. A file tool names a file
    from the folder it works in and the task's file list from the task's
    folder; where the two folders differ, one path is the tail of the other."""
    a, b = _norm(a), _norm(b)
    if not a or not b:
        return False
    return a == b or a.endswith("/" + b) or b.endswith("/" + a)


def recorded(run_id: Any) -> List[Dict[str, Any]]:
    """The file changes run ``run_id`` recorded, in order; none of a file
    that is not a run's work (tasks/context.py ``is_work_file``)."""
    if not run_id:
        return []
    from managers import run_manager
    from tasks.context import is_work_file
    try:
        artifacts = run_manager.get_run_artifacts(str(run_id))
    except Exception:  # noqa: BLE001 - a run whose record cannot be read has no changes to show
        log.debug("could not read the artifacts of run %s", run_id, exc_info=True)
        return []
    return [a for a in artifacts if a.get("path") and is_work_file(a["path"])]


def summary(artifacts: Iterable[Dict[str, Any]], known_paths: Iterable[str] = ()) -> List[Dict[str, Any]]:
    """What a run changed, a line per file: ``{path, op, additions,
    deletions, binary}``, the edits of one file added up. A file created and
    then edited is an ``add``; one whose last change removed it a ``delete``.
    A path that names a file of ``known_paths`` (the run's list of changed
    files) is spelled as there, so the two lists can be matched by path."""
    known = [str(p) for p in (known_paths or [])]
    out: Dict[str, Dict[str, Any]] = {}
    for a in artifacts:
        path = next((k for k in known if same_file(k, a.get("path"))), _norm(a.get("path")))
        op = str(a.get("op") or "modify")
        row = out.get(path)
        if row is None:
            row = out[path] = {"path": path, "op": op, "additions": 0, "deletions": 0, "binary": False}
        elif op == "delete" or row["op"] == "delete":
            row["op"] = op
        row["additions"] += int(a.get("additions") or 0)
        row["deletions"] += int(a.get("deletions") or 0)
        row["binary"] = row["binary"] or bool(a.get("binary"))
    return list(out.values())


def edits(task_id: Any, path: str, run_id: Optional[str] = None) -> List[Dict[str, Any]]:
    """Every recorded edit of ``path`` by the runs of the task and of its
    subtasks, oldest first: ``{run_id, agent_id, at, op, diff, additions,
    deletions, binary}`` and ``subtask`` for a subtask's run. ``run_id``
    keeps one run's edits."""
    from tasks import service as tasks_service
    found: List[Dict[str, Any]] = []
    for run in tasks_service.get_task_runs(task_id, include_subtasks=True):
        rid = str(run.get("run_id") or "")
        if not rid or (run_id and rid != str(run_id)):
            continue
        for a in recorded(rid):
            if not same_file(a.get("path"), path):
                continue
            edit = {
                "run_id": rid,
                "agent_id": run.get("agent_id"),
                "at": run.get("started_at") or run.get("finished_at"),
                "op": str(a.get("op") or "modify"),
                "diff": str(a.get("diff") or ""),
                "additions": int(a.get("additions") or 0),
                "deletions": int(a.get("deletions") or 0),
                "binary": bool(a.get("binary")),
            }
            if run.get("subtask"):
                edit["subtask"] = run["subtask"]
            found.append(edit)
    return found


__all__ = ["same_file", "recorded", "summary", "edits"]
