"""
The commit of a task's work, as an agent's tool.

``commit_task_work`` commits what the task changed in the project's
repository to the task's own branch (tasks/branch.py). The hub commits
nothing by itself: this call is the commit. The coding agent holds it, and
so does the reviewer, for work it passed that nobody committed. It works on
the task of the run that calls it and on no other.
"""
from __future__ import annotations

import logging
import os
from typing import Dict

from langchain_core.tools import tool
from pydantic import BaseModel, Field

from tools._json import json_err as _json_err, json_ok as _json_ok

log = logging.getLogger(__name__)


def _context() -> Dict[str, str]:
    """The task, the agent and the run this tool is called in."""
    from common.agent_context import current_agent_id, current_task_id
    return {"task_id": str(current_task_id.get() or os.environ.get("AGENT_TASK_ID") or ""),
            "agent_id": str(current_agent_id.get() or ""),
            "run_id": str(os.environ.get("AGENT_RUN_ID") or "")}


class CommitTaskWorkInput(BaseModel):
    message: str = Field(
        ..., min_length=1,
        description="What the commit changes, in one line (it follows the task's key in the commit message)")


@tool("commit_task_work", args_schema=CommitTaskWorkInput)
def commit_task_work(message: str) -> str:
    """Commit what this task changed in the project's repository to the task's own branch.

    The first commit of a task makes its branch, `agent/<task key>-<title>`,
    at the commit the repository was on; later ones add to it. Every changed
    file of the task goes in. Left out: files that were already changed when
    the task started and that you did not touch, installed packages
    (`node_modules`, `.venv`), `.env` and key files, and what `.gitignore`
    excludes. Never commits to another branch and never pushes.

    Call it when a piece of the work is done and its checks pass, and again
    after every fix. `committed: false` means there was nothing left to
    commit, which is not an error.
    """
    ctx = _context()
    if not ctx["task_id"]:
        return _json_err("commit_task_work only works inside a task run: there is no task to commit for.",
                         code="no_task")
    try:
        from tasks.branch import commit_for_agent
        result = commit_for_agent(ctx["task_id"], message=message, agent_id=ctx["agent_id"],
                                  run_id=ctx["run_id"])
    except Exception as e:  # noqa: BLE001 - a tool answers with an error envelope, never a traceback
        log.debug("commit_task_work failed", exc_info=True)
        return _json_err(f"Failed to commit: {e}", code="error")
    if not result.get("ok"):
        return _json_err(str(result.get("error") or "The commit was refused"),
                         code=str(result.get("code") or "refused"))
    return _json_ok({k: v for k, v in result.items() if k != "ok"})


TASK_COMMIT_TOOLS = [commit_task_work]

__all__ = ["TASK_COMMIT_TOOLS", "commit_task_work"]
