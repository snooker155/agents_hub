"""
How many reviews a task may have in a row.

**The reviewer never starts by itself.** The hub starts no review: not when
a work run ends, not when a flow resolves a task, not after a failed review.
A review starts because somebody with the right to call the reviewer did:
an orchestrator assigns it to the task (``assign_agent_tool``, the reviewer
among its ``delegates``), or a person assigns it from the task page.

A task gets at most :data:`MAX_REVIEW_CYCLES` reviews in a row, counted
where the reviewer is assigned (:func:`count_start`, from
``tasks.assign.assign_agent_to_task``). One more is refused, the task is
blocked for a person and a notification is sent (:func:`stop_at_limit`). A
passed review ends the count (managers/runs/task_finalize.py), and so does
a person assigning the task (``tasks.assign.person_takes_over``).
"""
from __future__ import annotations

import logging
from typing import Any, Optional

log = logging.getLogger(__name__)

#: How many reviews a task may have in a row before it is left for a person.
MAX_REVIEW_CYCLES = 3


def limit_reason() -> str:
    return (f"Review cycle limit ({MAX_REVIEW_CYCLES}) reached for this task — "
            "it needs your input instead of another automatic fix/review pass.")


def count_start(task: Any) -> Optional[str]:
    """One more review of *task* is about to start: count it. Returns None,
    or the refusal when the task has already had :data:`MAX_REVIEW_CYCLES`."""
    from tasks import service as _ts
    cycles = int(getattr(task, "review_cycles", 0) or 0)
    if cycles >= MAX_REVIEW_CYCLES:
        return limit_reason()
    _ts.update_task(task.id, review_cycles=cycles + 1)
    return None


def stop_at_limit(task: Any) -> str:
    """The task has had its reviews and one more was asked for: block it for
    a person, what the last review found kept above the reason, and tell the
    workspace. Returns the reason."""
    from tasks import service as _ts
    reason = limit_reason()
    found = str(getattr(task, "blocked_reason", "") or "").strip()
    if reason not in found:
        _ts.block_task(task.id, reason=f"{found}\n\n{reason}".strip())
        _ts.append_task_activity_log(task.id, "review_cycle_limit", reason)
        notify_limit(task, reason)
    return reason


def notify_limit(task: Any, reason: str) -> None:
    """Tell the people of the workspace that a task hit the review limit."""
    try:
        from managers.runs.notifications import notification_message
        from plans import service as _plan_service
        _plan_service.create_notification(
            title="A task hit its review cycle limit",
            body=reason,
            severity="warning",
            source={"origin": "agent", "task_id": str(task.id),
                    "message": notification_message(
                        "reviewCycleLimit", title=getattr(task, "title", None), limit=MAX_REVIEW_CYCLES)},
            workspace=str(getattr(task, "workspace", "") or "default"),
            channels=["dashboard"],
        )
    except Exception:  # noqa: BLE001 - best-effort notification, must not break blocking the task
        log.debug("create_notification failed for %s", getattr(task, "id", None), exc_info=True)
