"""
A project's own checks, for the tasks that change its code.

A person writes two lists on the project's Repository tab
(``Project.checks``, projects/models.py): the commands that install what the
checks need, and the checks themselves (the build, the tests, the linter).
Three things read them:

* a worker's instruction names them, so the agent runs the project's checks
  and not a command it guessed (:func:`instruction_section`);
* a reviewer's instruction names them as the list to run, install commands
  first, in its one ``run_commands`` call;
* the finalizer reads the reviewer's own runs back (:func:`review_result`):
  a review of a project with checks passes only when every one of them
  exited 0 there. A reviewer that writes "reviewed" over a failed build has
  its verdict turned into a block that names the failed command, which
  the orchestrator sends back to the worker like any other finding.

The hub still starts no command itself: the reviewer runs them, with a
person's yes or the task's auto mode. What the hub adds is that it reads
the result and does not take the reviewer's word for it.
"""
from __future__ import annotations

import logging
import re
from typing import Any, Dict, List, Optional

from common.paths import PROJECTS_FILE

log = logging.getLogger(__name__)


def _project_of(task: Any):
    project_id = getattr(task, "project_id", None)
    if not project_id:
        return None
    from projects.storage import ProjectStore
    return ProjectStore(PROJECTS_FILE).get(str(project_id))


def project_checks(task: Any, work_dir=None) -> Optional[Dict[str, List[str]]]:
    """``{"setup": [...], "commands": [...], "bare": [...]}`` for the task's
    project. ``setup`` and ``commands`` are each command as a run types it:
    a run starts in the project folder, so a command of a repository that is
    a folder inside it is ``cd <folder> && <command>``. ``bare`` are the
    checks as the person wrote them. None when the project names no check."""
    try:
        project = _project_of(task)
        checks = getattr(project, "checks", None) if project else None
        commands = [c for c in (getattr(checks, "commands", None) or []) if str(c).strip()]
        if not commands:
            return None
        from tasks.context import repo_inside
        inside = repo_inside(task, work_dir)
    except Exception:  # noqa: BLE001 - an unreadable project is one without checks
        log.debug("project checks unreadable for task %s", getattr(task, "id", None), exc_info=True)
        return None

    def typed(command: str) -> str:
        command = str(command).strip()
        return f"cd {inside} && {command}" if inside else command

    return {"setup": [typed(c) for c in (getattr(checks, "setup", None) or []) if str(c).strip()],
            "commands": [typed(c) for c in commands],
            "bare": [str(c).strip() for c in commands]}


def instruction_section(task: Any, work_dir=None, *, reviewer: bool = False) -> str:
    """The project's commands as a block of a run's instruction. Empty when
    the project names no check."""
    checks = project_checks(task, work_dir)
    if not checks:
        return ""
    lines = [f"{'=' * 60}", "THE PROJECT'S OWN CHECKS", f"{'=' * 60}",
             "A person wrote these commands for this project. Each starts in your working folder."]
    # With a test environment the install commands are in its image already
    # (tasks/test_env.py): the run is told so, and not to run them.
    try:
        from tasks import test_env
        env_note = test_env.instruction_note(task)
    except Exception:  # noqa: BLE001 - no note: the instruction reads as without an environment
        log.debug("test environment note failed for task %s", getattr(task, "id", None), exc_info=True)
        env_note = ""
    if env_note:
        lines.append(env_note)
    elif checks["setup"]:
        lines.append("They install what the checks need:")
        lines.extend(f"  $ {c}" for c in checks["setup"])
    lines.append("The checks. Each has to exit 0:")
    lines.extend(f"  $ {c}" for c in checks["commands"])
    if reviewer and env_note:
        lines.append(
            "These are the commands of your one `run_commands` call: every check, each written "
            "exactly as above. Add a command of your own only after them. The hub reads the result "
            "of that call itself: unless every check exited 0 in it, a `reviewed` verdict is turned "
            "into a block, so do not pass work whose check failed or did not run.")
    elif reviewer:
        lines.append(
            "These are the commands of your one `run_commands` call: the install commands first, "
            "then every check, each written exactly as above. Add a command of your own only after "
            "them. The hub reads the result of that call itself: unless every check exited 0 in it, "
            "a `reviewed` verdict is turned into a block, so do not pass work whose check failed "
            "or did not run.")
    elif env_note:
        lines.append(
            "Before you finish, run every check in one `run_commands` call (one approval for the "
            "list). A check that does not exit 0 is yours to fix: the reviewer runs the same "
            "commands, and the work is sent back to you while one of them fails. Do not weaken or "
            "remove a check to make it pass.")
    else:
        lines.append(
            "Before you finish, run every check, in one `run_commands` call when you have that tool "
            "(one approval for the list) and with `run_shell` otherwise. When a check cannot start "
            "because packages are missing, run the install commands first. A check that does not "
            "exit 0 is yours to fix: the reviewer runs the same commands, and the work is sent back "
            "to you while one of them fails. Do not weaken or remove a check to make it pass.")
    lines.append("=" * 60)
    return "\n".join(lines)


def _norm(command: str) -> str:
    return re.sub(r"\s+", " ", str(command or "")).strip()


def _is(recorded: str, check: str) -> bool:
    """Whether a recorded command line is the check: the same line, or the
    check at the end of a ``cd ... &&`` chain."""
    recorded, check = _norm(recorded), _norm(check)
    return recorded == check or recorded.endswith("&& " + check)


def _review_runs(task: Any) -> List[str]:
    """The runs of the review that just ended: the reviewers' runs after the
    last work run, oldest first (a review that waited for an approval is
    more than one run)."""
    from tasks import service as _ts
    from tasks.models import REVIEW_AGENTS
    from tasks.outcome import NON_GRADED_AGENTS

    ids: List[str] = []
    for run in _ts.get_task_runs(task.id) or []:
        agent = str(run.get("agent_id") or "")
        if agent in REVIEW_AGENTS:
            ids.append(str(run.get("run_id") or ""))
        elif agent not in NON_GRADED_AGENTS:
            ids = []          # a work run: what came before is an earlier review
    return [i for i in ids if i]


def review_result(task: Any) -> Optional[Dict[str, Any]]:
    """How the project's checks ended in the review that just finished.

    None when the project names no check (nothing is required of the
    review). Otherwise ``{"passed": bool, "ran": bool, "checks": [{"command",
    "state": "passed" | "failed" | "not_run", "exit", "end"}]}``: a check
    counts by its last run in the review, and ``ran`` says whether any of
    them ran at all.
    """
    checks = project_checks(task)
    if not checks:
        return None
    from evals.graders import _load_run_payload, command_results

    recorded: List[Dict[str, Any]] = []
    for run_id in _review_runs(task):
        recorded.extend(command_results(_load_run_payload(run_id)))
    rows: List[Dict[str, Any]] = []
    for check, bare in zip(checks["commands"], checks["bare"]):
        last = next((r for r in reversed(recorded) if _is(r["command"], bare)), None)
        if last is None:
            rows.append({"command": check, "state": "not_run", "exit": None, "end": ""})
        else:
            rows.append({"command": check, "state": "passed" if last["exit"] == 0 else "failed",
                         "exit": last["exit"], "end": last["end"]})
    return {"passed": all(r["state"] == "passed" for r in rows),
            "ran": any(r["state"] != "not_run" for r in rows), "checks": rows}


def block_reason(result: Dict[str, Any]) -> str:
    """Why a review whose checks did not all pass does not count, for the
    task's block: each check that failed with its exit code and the end of
    its output, and each that did not run."""
    failed = [r for r in result["checks"] if r["state"] == "failed"]
    missing = [r for r in result["checks"] if r["state"] == "not_run"]
    if not result["ran"]:
        head = ("The reviewer passed the work, but none of the project's checks ran in its review, "
                "so the review does not count. This is not the worker's to fix: a person allows the "
                "reviewer's commands (or switches the task's auto mode on) and the review is "
                "started again.")
    else:
        head = ("The reviewer passed the work, but the project's checks did not all exit 0 in its "
                "review, so the review does not count. Fix what makes them fail.")
    lines = [head]
    for r in failed:
        lines.append(f"\n$ {r['command']}\nexit {r['exit']}" + (f"\n{r['end']}" if r["end"] else ""))
    if missing and result["ran"]:
        lines.append("\nNot run: " + "; ".join(r["command"] for r in missing))
    return "\n".join(lines)
