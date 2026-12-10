"""
What a finished run does to the task that owns it.

A run ending is only half an event: the task it was executing has to advance,
block, retry, park for user input or hand off to a reviewer, and any session
continuation waiting on it has to fire. That state machine lives here, apart
from the run store and the run lifecycle, because it is the layer that knows
about tasks, agents and the orchestrator — and because it is the layer most
likely to change when the pipeline does.

Imports run one way only: this module calls the store and the lifecycle,
neither of them calls back into it.
"""
from __future__ import annotations

import logging
from typing import Any, Dict
from uuid import uuid4

from common import db, remote_state

# How many reviews a task may have in a row. The count is kept where the
# reviewer is assigned (tasks/review.py): the finalizer starts no review.
# Imported here for the callers that read it from this module.
from tasks.review import MAX_REVIEW_CYCLES  # noqa: F401

from .lifecycle import get_run_by_id, run_log_path
from .notifications import notification_message
from .store import _upsert_run, _utc_now_iso

log = logging.getLogger(__name__)


def _effective_outcome(task):
    from tasks.outcome import effective_outcome
    return effective_outcome(task)


@remote_state.hub_call(("task:task_id", "run:run_id"))
def finalize_task(
    task_id: str, status: str, exit_code: int, *,
    error: str | None = None, run_id: str | None = None, executor=None,
) -> None:
    """Move a task along after one of its runs finishes, whatever kind produced it.

    The task state machine, generic over every executor kind (tasks.models.
    Executor): on success, resolve — or, in continuous-followup mode, keep it
    in_progress for the orchestrator's next pass — and clear the assignment.
    No review is started here: an orchestrator or a person assigns the reviewer.
    On failure, try the retry policy first (_maybe_retry_failed_run); only
    once that declines does the task actually block. Finally, any session
    continuations waiting on this task are fired.

    ``run_id``/``executor`` are for a caller that has them (an agent run
    does — see finalize_task_from_run, which builds one from the run record);
    a flow/loop/team caller (finalize_flow_task) has neither and passes
    ``executor=None``, so retry falls back to reading the task's own
    ``executor`` field — the only place that information lives once a flow,
    team or loop run has no per-run "agent id" to carry it.

    This is the generic half of the pipeline. finalize_task_from_run layers
    agent-specific status handling on top of it (the orchestrator's own tool
    calls, the code_reviewer's verdict) rather than calling this directly,
    since those cases are not "resolve or block" at all.
    """
    try:
        from tasks import service as _ts
        from uuid import UUID as _UUID
        tid = _UUID(str(task_id))
        relaunched = False

        if status == "completed":
            agent_set_statuses = {
                _ts.TaskStatus.reviewing,
                _ts.TaskStatus.reviewed,
                _ts.TaskStatus.blocked,
                _ts.TaskStatus.done,
            }
            current_task = _ts.get_task(tid)
            # A flow, team, loop or scenario that finished a task with an
            # outcome is graded like an agent run (tasks/outcome.py): another
            # attempt or a block replaces the normal transition. Only on the
            # executor path (no run id): an agent run was graded already by
            # finalize_task_from_run.
            if (current_task and run_id is None and executor is None
                    and current_task.status not in agent_set_statuses
                    and _effective_outcome(current_task)):
                try:
                    from tasks.outcome import on_executor_completed
                    if on_executor_completed(tid):
                        after = _ts.get_task(tid)
                        # Started again: whatever waits on the task waits for
                        # that attempt to finish, not for this one.
                        relaunched = bool(after and after.status == _ts.TaskStatus.in_progress)
                        current_task = None
                except Exception:  # noqa: BLE001 - a failed grading falls back to the normal transition
                    log.warning("outcome grading failed for task %s", tid, exc_info=True)
            if current_task and current_task.status not in agent_set_statuses:
                ws_name = str(getattr(current_task, "workspace", "") or "default")
                try:
                    from workspace import get_workspace_metadata
                    followup_mode = get_workspace_metadata(ws_name).get("orchestrator", {}).get("followup_mode", "single")
                except Exception:  # noqa: BLE001 - an unreadable workspace falls back to the single-followup default
                    log.debug("followup_mode lookup failed for %s", ws_name, exc_info=True)
                    followup_mode = "single"
                if followup_mode == "continuous":
                    _ts.update_task(tid, status=_ts.TaskStatus.in_progress)
                else:
                    _ts.update_task(tid, status=_ts.TaskStatus.resolved)
                _ts.clear_agent(tid)
        else:
            reason = (error or "").strip() or f"run exited with code {exit_code}"
            retry_executor = executor
            if retry_executor is None:
                task_for_retry = _ts.get_task(tid)
                retry_executor = task_for_retry.executor if task_for_retry else None
            if _maybe_retry_failed_run(tid, retry_executor, status, reason):
                return
            _ts.block_task(tid, reason=reason)
            _ts.clear_agent(tid)
            try:
                _ts.append_task_activity_log(tid, "run_failed", f"Run failed: {reason}", run_id=run_id or "")
            except Exception:  # noqa: BLE001 - an activity-log write is best-effort, must not break finalization
                log.debug("append_task_activity_log failed for %s", tid, exc_info=True)

        # Trigger any session continuations waiting for this task. An agent
        # caller passes run_id so only continuations bound to that specific run
        # fire; a flow/loop/team caller has no per-run concept here and fires
        # every continuation waiting on the task, as it always has.
        if relaunched:
            return
        try:
            from common.session_service import pop_continuations_for_task
            continuations = (
                pop_continuations_for_task(str(task_id), run_id=run_id) if run_id
                else pop_continuations_for_task(str(task_id))
            )
            for cont in continuations:
                try:
                    _trigger_session_continuation(cont, status)
                except Exception:  # noqa: BLE001 - one continuation failing must not stop the rest
                    log.debug("session continuation trigger failed for %r", cont, exc_info=True)
        except Exception:  # noqa: BLE001 - best-effort (see docstring): a continuation problem must not block finalize
            log.debug("pop_continuations_for_task failed for task %s", task_id, exc_info=True)
    except Exception:
        log.exception("finalize_task failed for task %s", task_id)


@remote_state.hub_call("task:task_id")
def finalize_flow_task(task_id: str, status: str, exit_code: int, *, error: str | None = None) -> None:
    """Update a task's status after its flow, loop or team run finishes.

    A thin wrapper around :func:`finalize_task`: none of those three kinds
    has a meta run record in the leaf ``runs`` table the way an agent run
    does, so this resolves the task directly by id and leaves retry (through
    the task's own ``executor``) and the review cycle to the generic state
    machine — both apply here now, the same as for an agent run.
    """
    finalize_task(task_id, status, exit_code, error=error)


@remote_state.hub_call("run:run_id")
def park_task_awaiting_input(run_id: str, question: Dict[str, Any], agent_id: str = "") -> None:
    """Pause a task because its agent called ``ask_user``.

    Sets the owning task to ``awaiting_input`` with the pending question stored on
    it, keeps the agent assignment (so the resume path knows who to re-run), and
    notifies the user. Crucially it does NOT run the normal completion path
    (``finalize_task_from_run``): the task is paused, not resolved, so any session
    continuation waiting on this task stays pending until the user answers and the
    resumed run finishes. Best-effort — failures are swallowed.
    """
    try:
        run = get_run_by_id(run_id)
        task_id_str = (run or {}).get("task_id")
        if not task_id_str:
            return
        from tasks import service as _ts
        from uuid import UUID as _UUID
        tid = _UUID(str(task_id_str))

        q_text = str((question or {}).get("question") or "").strip()
        pending = {
            "question": q_text,
            "choices": list((question or {}).get("choices") or []),
            "agent_id": agent_id or str((run or {}).get("agent_id") or ""),
            "run_id": run_id,
            "asked_at": _utc_now_iso(),
        }
        # An imported agent that suspended keeps its own handle on the question
        # and knows which node it stopped in. Both are its to interpret, and the
        # resume call hands them straight back, so they travel with the question
        # rather than being dropped here.
        for extra in ("key", "node"):
            value = (question or {}).get(extra)
            if value:
                pending[extra] = str(value)
        _ts.update_task(tid, status=_ts.TaskStatus.awaiting_input, pending_question=pending)
        try:
            _ts.append_task_activity_log(tid, "awaiting_input", f"Agent asked: {q_text}", run_id=run_id, agent_id=pending["agent_id"])
        except Exception:  # noqa: BLE001 - best-effort (see docstring), an activity-log write must not break the pause
            log.debug("append_task_activity_log failed for %s", tid, exc_info=True)

        # Surface the question to the user (inbox + dashboard bell).
        try:
            from plans import service as _plan_service
            current_task = _ts.get_task(tid)
            _plan_service.create_notification(
                title="A task needs your input",
                body=q_text or "The agent is waiting for your answer.",
                severity="info",
                source={"origin": "agent", "task_id": str(task_id_str),
                        "message": notification_message(
                            "taskNeedsInput", title=getattr(current_task, "title", None),
                            question=q_text or None)},
                workspace=str(getattr(current_task, "workspace", "") or "") or None,
                channels=["dashboard"],
            )
        except Exception:  # noqa: BLE001 - best-effort (see docstring), a notification must not break the pause
            log.debug("create_notification failed for %s", tid, exc_info=True)
    except Exception:
        log.exception("park_task_awaiting_input failed for run %s", run_id)


def _release_unused_folder(tid, run: Dict[str, Any]) -> None:
    try:
        from tasks import branch as _branch, service as _ts
        from tasks.models import REVIEW_AGENTS
        agent_id = str(run.get("agent_id") or "")
        if agent_id in REVIEW_AGENTS or agent_id in ("orchestrator", "decomposer", "outcome_grader"):
            return
        task = _ts.get_task(tid)
        if task is not None and (_branch.record(task).get("folder")):
            _branch.release(task, unused_only=True, but_run=str(run.get("run_id") or ""))
    except Exception:  # noqa: BLE001 - housekeeping; the folder stays
        log.debug("unused folder release failed for %s", tid, exc_info=True)


def _finish_review(tid, task, run_id: str, followup_mode: str) -> None:
    """What a finished code_reviewer run means for the task it reviewed
    (see the caller for the three verdicts). The verdict is read and
    recorded; nothing is started here. What comes next is for whoever
    assigned the reviewer: an orchestrator, or a person."""
    from tasks import service as _ts

    status = task.status
    if status == _ts.TaskStatus.reviewed:
        # "Reviewed" is the reviewer's word. Where the project names its own
        # checks, the hub reads how they ended in the reviewer's runs: a
        # review in which they did not all exit 0 does not count.
        result = None
        try:
            from tasks.checks import block_reason, review_result
            result = review_result(task)
        except Exception:  # noqa: BLE001 - an unreadable record does not undo a verdict
            log.warning("project checks could not be read for task %s", tid, exc_info=True)
        if result is not None and not result["passed"]:
            _ts.block_task(tid, reason=block_reason(result))
            _ts.append_task_activity_log(
                tid, "review_checks_failed",
                "The reviewer passed the work, but the project's checks did not pass in its review"
                if result["ran"] else
                "The reviewer passed the work without running the project's checks",
                run_id=run_id, agent_id="code_reviewer",
            )
            status = _ts.TaskStatus.blocked

    if status == _ts.TaskStatus.reviewed:
        from tasks import branch as _branch
        _branch.review_passed(task)
        _ts.update_task(tid, review_cycles=0)
        if followup_mode == "continuous":
            _ts.update_task(tid, status=_ts.TaskStatus.done)
            _ts.append_task_activity_log(
                tid, "review_passed", "Review passed — task finalized as done",
                run_id=run_id, agent_id="code_reviewer",
            )
        _ts.clear_agent(tid)
    elif status == _ts.TaskStatus.reviewing:
        _ts.update_task(tid, status=_ts.TaskStatus.resolved)
        _ts.append_task_activity_log(
            tid, "review_no_verdict",
            "Reviewer finished without recording a verdict — task returned to resolved",
            run_id=run_id, agent_id="code_reviewer",
        )
        _ts.clear_agent(tid)
    elif status == _ts.TaskStatus.blocked or followup_mode == "continuous":
        _ts.clear_agent(tid)


def _maybe_retry_failed_run(tid, executor, run_status: str, reason: str) -> bool:
    """Re-dispatch a failed run through its own executor instead of blocking,
    when the workspace's orchestrator ``max_retries`` still allows it.

    Generalized over every executor kind a task can have (tasks.models.
    Executor): ``executor`` says what produced the failing run — for an
    ordinary agent run, finalize_task_from_run builds it from the run
    record's own ``agent_id`` (not the task's stored ``executor``, which the
    tests in tests/test_retry.py deliberately never set — a run can be
    finalized on its own agent id even if the task's assignment bookkeeping
    was never written); for a flow, a team or a loop, finalize_task passes
    the task's current ``executor``, since those have no per-run "agent id"
    field to read it from instead.

    An agent executor is relaunched exactly as before — directly through
    ``agents.agent_launcher.start_run`` and ``tasks.service.assign_agent``,
    not ``tasks.assign.assign_agent_to_task`` — because that entry point
    re-validates the agent against the registry and the workspace's
    ``allowed_agents``, which is right for a fresh manual assignment but not
    for retrying a run that was already valid once. A flow, a team or a loop
    goes through ``tasks.assign.assign_executor_to_task``, which is what
    starts each of those in the first place.

    Opt-in (default ``max_retries=0`` disables it) and deliberately
    conservative: the orchestrator and code_reviewer control agents are never
    retried, nor is a run the user stopped; the failure reason is fed
    forward, and the per-task ``retry_count`` is capped hard so a
    persistently failing task blocks after N attempts rather than looping
    forever. Returns True when a retry was dispatched (caller then skips
    blocking the task).
    """
    try:
        from tasks import service as _ts

        # Never retry a run the user stopped.
        if run_status == "stopped" or "stopped by user" in (reason or "").lower():
            return False

        if executor is None or not getattr(executor, "id", None):
            return False
        if executor.kind == "agent" and executor.id in ("orchestrator", "code_reviewer"):
            return False

        task = _ts.get_task(tid)
        if not task:
            return False

        ws_name = str(getattr(task, "workspace", "") or "default")
        try:
            from workspace import get_workspace_metadata
            max_retries = int(get_workspace_metadata(ws_name).get("orchestrator", {}).get("max_retries", 0) or 0)
        except Exception:  # noqa: BLE001 - an unreadable workspace falls back to retries disabled
            log.debug("max_retries lookup failed for %s", ws_name, exc_info=True)
            max_retries = 0
        if max_retries <= 0:
            return False

        attempts = int(getattr(task, "retry_count", 0) or 0)
        if attempts >= max_retries:
            return False

        # Feed the failure forward so the retry can react to what went wrong.
        # description is what an agent (and a flow, via its params.description)
        # reads; goal is what a team/loop reads — set whichever applies.
        params = dict(getattr(task, "assigned_agent_params", None) or {})
        prev_text = str(params.get("description") or params.get("goal")
                        or getattr(task, "description", "") or "").strip()
        note = (
            f"{prev_text}\n\n[Retry {attempts + 1}/{max_retries}] The previous attempt failed: {reason}"
        ).strip()
        params["description"] = note
        if executor.kind in ("team", "loop"):
            params["goal"] = note

        # Dispatch first — if launching raises (e.g. a budget cap), we fall through
        # to blocking without having mutated the task's retry bookkeeping.
        if executor.kind == "agent":
            from agents import agent_launcher
            new_run_id, _sess = agent_launcher.start_run(str(tid), executor.id, params)
            _ts.assign_agent(tid, executor.id, params, run_id=new_run_id)
            _ts.update_task(tid, status=_ts.TaskStatus.in_progress, retry_count=attempts + 1)
        else:
            from tasks.assign import assign_executor_to_task
            from tasks.serialize import task_to_dict
            assign_executor_to_task(tid, executor, params, task_to_dict=task_to_dict)
            _ts.update_task(tid, retry_count=attempts + 1)

        _ts.append_task_activity_log(
            tid,
            "run_retry",
            f"Retry {attempts + 1}/{max_retries} after failure: {reason}",
            agent_id=(executor.id if executor.kind == "agent" else f"{executor.kind}:{executor.id}"),
        )
        return True
    except Exception:  # noqa: BLE001 - falls back to a normal block on any failure to dispatch a retry
        log.warning("retry dispatch failed for task %s", tid, exc_info=True)
        return False


_LIVE_RUN_STATUSES = frozenset({"pending", "queued", "starting", "running"})


def _superseded(task_id: Any, run_id: str) -> bool:
    """True when the task is assigned to a different run that is still live.

    Only then: a task whose assignment was cleared, or that points at a run
    that already ended, is finalized as before.
    """
    try:
        from tasks import service as _ts
        task = _ts.get_task(task_id)
        owner = str(getattr(task, "assigned_agent_run_id", "") or "") if task else ""
        if not owner or owner == str(run_id):
            return False
        other = get_run_by_id(owner) or {}
        return str(other.get("status") or "").lower() in _LIVE_RUN_STATUSES
    except Exception:  # noqa: BLE001 - an unreadable owner means "not superseded", the old behaviour
        log.debug("superseded check failed for task %s", task_id, exc_info=True)
        return False


def _block_on_self_report(task_id, run: Dict[str, Any]) -> bool:
    """Block the task when the run's answer ends with ``STATUS: blocked``.

    Returns True when it did. The answer is the run's output, or the result
    the run saved on the task when the record carries none.
    """
    from tasks import service as _ts
    from tasks.context import self_reported_status
    from tasks.outcome import NON_GRADED_AGENTS

    agent_id = str(run.get("agent_id") or "")
    if not agent_id or agent_id in NON_GRADED_AGENTS:
        return False
    output = str(run.get("output") or "")
    if not output.strip():
        run_id = str(run.get("run_id") or "")
        for entry in reversed(_ts.get_task_results(task_id) or []):
            if str(entry.get("run_id") or "") == run_id:
                output = str(entry.get("result") or "")
                break
    state, reason = self_reported_status(output)
    if state != "blocked":
        return False
    why = reason or "no reason given"
    _ts.block_task(task_id, reason=f"{agent_id} could not finish this task: {why}")
    _ts.clear_agent(task_id)
    _ts.append_task_activity_log(task_id, "self_reported_blocked",
                                 f"{agent_id} checked its work and could not finish: {why}",
                                 agent=agent_id, run_id=str(run.get("run_id") or ""), reason=why)
    return True


@remote_state.hub_call("run:run_id")
def finalize_task_from_run(run_id: str, status: str, exit_code: int) -> None:
    """Update the owning task's status after a run completes or fails."""
    try:
        run = get_run_by_id(run_id)
        task_id_str = (run or {}).get("task_id")
        if not task_id_str:
            return
        from tasks import service as _ts
        from uuid import UUID as _UUID
        tid = _UUID(str(task_id_str))

        # Final status / tokens are already persisted on the run record itself
        # (status, finished_at, process.token_usage); no separate sidecar update.

        # Record a 'task' episode for agents with shared memory (best-effort).
        try:
            agent_id_for_run = str((run or {}).get("agent_id") or "")
            if agent_id_for_run:
                from agents import registry as _registry
                spec = _registry.get_agent(agent_id_for_run)
                from memory.binding import effective_memory_pools
                _mem_pools = effective_memory_pools(spec, (run or {}).get("workspace")) if spec else []
                if _mem_pools:
                    from memory.tool import silent_task_episode
                    silent_task_episode(
                        _mem_pools[0],
                        agent_id_for_run,
                        task_id=str(task_id_str),
                        run_id=run_id,
                        status=status,
                        exit_code=exit_code,
                        error=str((run or {}).get("error") or "") or None,
                        workspace=str((run or {}).get("workspace") or "") or None,
                    )
        except Exception:  # noqa: BLE001 - best-effort memory episode (see comment), must not break finalization
            log.debug("silent_task_episode failed for run %s", run_id, exc_info=True)

        # A copy of the repository made for this run that it changed nothing
        # in is removed again (tasks/branch.py): a task that wrote no code
        # keeps no folder. Work that was not committed stays where it is.
        _release_unused_folder(tid, run or {})

        if status == "completed" and _superseded(tid, run_id):
            # The task has moved on to another live run (a steering interrupt
            # relaunched it, routes/steering.py): a remote or container run
            # that reports completion afterwards must not resolve the task
            # over the run that now owns it.
            log.info("run %s finished after task %s moved to another run; not moving the task",
                     run_id, tid)
        elif status == "completed":
            # Only advance to 'resolved' if the agent didn't already set a
            # terminal status itself (e.g. code_reviewer sets 'reviewed' or 'blocked').
            # Orchestrator and code_reviewer are not workers — they must not set 'resolved'.
            agent_id_for_run = str((run or {}).get("agent_id") or "")
            non_resolving_agents = {"orchestrator", "code_reviewer"}
            agent_set_statuses = {
                _ts.TaskStatus.reviewing,
                _ts.TaskStatus.reviewed,
                _ts.TaskStatus.blocked,
                _ts.TaskStatus.done,
            }
            if agent_id_for_run not in non_resolving_agents:
                current_task = _ts.get_task(tid)
                # A task with an outcome is graded before it may resolve: an
                # unmet outcome starts another attempt or blocks the task for
                # a person (tasks/outcome.py), and either way the normal
                # transition below is skipped. The session continuation at the
                # end still runs; a relaunch has moved run-bound continuations
                # onto the new run, so they wait for the last attempt.
                outcome_handled = False
                # The worker checked its own work and said it could not finish
                # (STATUS: blocked, tasks/context.py): the task waits for a
                # person, nothing grades it and a container does not go on.
                if current_task and current_task.status not in agent_set_statuses \
                        and _block_on_self_report(tid, run or {}):
                    current_task = None
                    outcome_handled = True
                if current_task and current_task.status not in agent_set_statuses \
                        and _effective_outcome(current_task):
                    try:
                        from tasks.outcome import on_run_completed
                        outcome_handled = on_run_completed(tid, run or {})
                    except Exception:  # noqa: BLE001 - a broken outcome check must not stall the task, the normal path runs
                        log.warning("outcome check failed for run %s", run_id, exc_info=True)
                        outcome_handled = False
                if outcome_handled:
                    current_task = None
                # A subtask done by its container's agent is closed here,
                # which starts the next one (tasks.service.finish_container_subtask).
                if current_task and current_task.status not in agent_set_statuses \
                        and _ts.finish_container_subtask(tid):
                    current_task = None
                # A container's own agent finishing another attempt on the
                # parent, its subtasks all done and the outcome met: done.
                if current_task and current_task.status not in agent_set_statuses \
                        and _ts.finish_container_parent(tid):
                    current_task = None
                if current_task and current_task.status not in agent_set_statuses:
                    ws_name = str(getattr(current_task, "workspace", "") or "default")
                    try:
                        from workspace import get_workspace_metadata
                        followup_mode = get_workspace_metadata(ws_name).get("orchestrator", {}).get("followup_mode", "single")
                    except Exception:  # noqa: BLE001 - an unreadable workspace falls back to the single-followup default
                        log.debug("followup_mode lookup failed for %s", ws_name, exc_info=True)
                        followup_mode = "single"
                    if followup_mode == "continuous":
                        # Keep in_progress so the UI shows work is ongoing, but clear
                        # the agent assignment (agent_state=none) so the orchestrator's
                        # _followup filter picks it up to decide the next step.
                        _ts.update_task(tid, status=_ts.TaskStatus.in_progress)
                        _ts.clear_agent(tid)
                    else:
                        _ts.update_task(tid, status=_ts.TaskStatus.resolved)
                        _ts.clear_agent(tid)
            elif agent_id_for_run == "orchestrator":
                # Orchestrator is a non-resolving agent: it must set the task
                # status itself via update_task when the work is complete. But a
                # continuation ([MONITOR]) orchestrator run is the *last* actor on
                # the task — if it ends without acting (small models sometimes
                # narrate "marking as resolved" without calling the tool), nothing
                # else will ever move the task. Deterministic fallback: a completed
                # continuation run that still owns the assignment resolves an
                # in_progress task and always releases the stale assignment.
                if str((run or {}).get("channel") or "") == "continuation":
                    current_task = _ts.get_task(tid)
                    if current_task and str(getattr(current_task, "assigned_agent_run_id", "") or "") == str(run_id):
                        if current_task.status == _ts.TaskStatus.in_progress:
                            _ts.update_task(tid, status=_ts.TaskStatus.resolved)
                            _ts.append_task_activity_log(
                                tid,
                                "continuation_fallback",
                                "Continuation orchestrator finished without setting a task status — auto-resolved",
                                run_id=run_id,
                            )
                        _ts.clear_agent(tid)
            elif agent_id_for_run == "code_reviewer":
                # Deterministic review outcome handling. The reviewer records its
                # verdict itself via tools (reviewed / blocked); finalize turns
                # that verdict into pipeline progress instead of relying on yet
                # another orchestrator turn (_finish_review):
                #   reviewed  → checked against the project's own checks, which
                #               have to have passed in the review; then done in
                #               continuous followup mode (releases dependents,
                #               dispatches the next container subtask, may
                #               complete the parent). In single mode the task
                #               stays reviewed for the person to accept;
                #   reviewing → the reviewer never recorded a verdict — park the
                #               task back at resolved for the user (no auto-retry,
                #               so a silent reviewer cannot cause a review loop);
                #   blocked   → the block stays, with the reviewer's reasons.
                # Nothing is started here: the orchestrator that assigned the
                # reviewer decides what comes next, or a person does.
                current_task = _ts.get_task(tid)
                ws_name = str(getattr(current_task, "workspace", "") or "default") if current_task else "default"
                try:
                    from workspace import get_workspace_metadata
                    followup_mode = get_workspace_metadata(ws_name).get("orchestrator", {}).get("followup_mode", "single")
                except Exception:  # noqa: BLE001 - an unreadable workspace falls back to the single-followup default
                    log.debug("followup_mode lookup failed for %s", ws_name, exc_info=True)
                    followup_mode = "single"
                if current_task and str(getattr(current_task, "assigned_agent_run_id", "") or "") == str(run_id):
                    _finish_review(tid, current_task, run_id, followup_mode)
        else:
            error_msg = str((run or {}).get("error") or "").strip()
            reason = error_msg or f"process exited with code {exit_code}"
            # Retry policy: re-dispatch instead of blocking when the workspace
            # allows it and this task hasn't exhausted its retries. A dispatched
            # retry leaves the task in_progress, so skip blocking + continuations.
            # The executor comes from this specific run's own agent id (not the
            # task's stored executor — see _maybe_retry_failed_run's docstring).
            from tasks.models import Executor as _Executor
            _run_agent_id = str((run or {}).get("agent_id") or "")
            _retry_executor = _Executor(kind="agent", id=_run_agent_id) if _run_agent_id else None
            _run_status = str((run or {}).get("status") or "").lower()
            if _maybe_retry_failed_run(tid, _retry_executor, _run_status, reason):
                return
            _ts.block_task(tid, reason=reason)
            _ts.clear_agent(tid)
            # Surface the error in the activity log so the task page shows it
            try:
                agent_id_str = str((run or {}).get("agent_id") or "")
                _ts.append_task_activity_log(
                    tid,
                    "run_failed",
                    f"Run failed: {reason}",
                    run_id=run_id,
                    agent_id=agent_id_str,
                    exit_code=exit_code,
                )
            except Exception:  # noqa: BLE001 - an activity-log write is best-effort, must not break finalization
                log.debug("append_task_activity_log failed for %s", tid, exc_info=True)

        # A proactive tick (proactive/service.py): read the structured outcome
        # off the task result, price the run, write both onto the scheduler's
        # journal row, notify when the agent acted. A no-op for every other
        # task, after one activity-log read.
        try:
            from proactive.service import on_task_run_finished
            on_task_run_finished(str(task_id_str), run or {}, status)
        except Exception:  # noqa: BLE001 - the tick's bookkeeping must never fail the run it describes
            log.debug("heartbeat finalize failed for run %s", run_id, exc_info=True)

        # Trigger session continuations bound to this run (run-bound entries
        # ignore other runs on the task, e.g. the orchestrator's own run).
        try:
            from common.session_service import pop_continuations_for_task
            continuations = pop_continuations_for_task(str(task_id_str), run_id=run_id)
            for cont in continuations:
                try:
                    _trigger_session_continuation(cont, status)
                except Exception:  # noqa: BLE001 - one continuation failing must not stop the rest
                    log.debug("session continuation trigger failed for %r", cont, exc_info=True)
        except Exception:  # noqa: BLE001 - best-effort, a continuation problem must not block finalize
            log.debug("pop_continuations_for_task failed for run %s", run_id, exc_info=True)
    except Exception:
        log.exception("finalize_task_from_run failed for run %s", run_id)


def _trigger_session_continuation(cont: dict, finished_status: str) -> None:
    """Spawn the orchestrator as a background subprocess to continue the session."""
    import subprocess
    import sys
    from pathlib import Path as _Path

    task_id = cont.get("task_id")
    session_id = cont.get("session_id")
    workspace = cont.get("workspace") or ""
    agent_id = cont.get("agent_id", "orchestrator")
    if not task_id or not session_id:
        return

    project_root = _Path(__file__).resolve().parents[2]
    env = dict(__import__("os").environ)
    env["AGENT_SESSION_ID"] = session_id
    if workspace:
        env["AGENT_WORKSPACE"] = workspace

    # Pre-register the orchestrator run and assign it to the task so it is
    # visible in the UI as the active agent during continuation processing.
    run_id = str(uuid4())
    log_file = run_log_path(run_id)
    _upsert_run({
        "run_id": run_id,
        "task_id": str(task_id),
        "agent_id": agent_id,
        "status": "pending",
        "session_type": "task",
        "channel": "continuation",
        "workspace": workspace or "default",
        "session_id": session_id,
        "log_file": str(log_file),
        "created_at": _utc_now_iso(),
        "started_at": None,
        "finished_at": None,
        "pid": None,
        "exit_code": None,
        "error": None,
    })
    try:
        from tasks import service as _ts
        from uuid import UUID as _UUID
        _ts.assign_agent(_UUID(task_id), agent_id, run_id=run_id)
        # Keep the UI showing ongoing work, but never overwrite a verdict the
        # finishing run already set — the continuation orchestrator needs to see
        # 'reviewed'/'blocked' to decide between done, fix and resolve.
        _verdict_statuses = {
            _ts.TaskStatus.reviewed,
            _ts.TaskStatus.blocked,
            _ts.TaskStatus.done,
            _ts.TaskStatus.stopped,
        }
        _current = _ts.get_task(_UUID(task_id))
        if _current and _current.status not in _verdict_statuses:
            _ts.update_task(_UUID(task_id), status=_ts.TaskStatus.in_progress)
    except Exception:  # noqa: BLE001 - best-effort UI status; the run itself is already registered above
        log.debug("continuation agent assignment failed for task %s", task_id, exc_info=True)

    env["AGENT_LOG_FILE"] = str(log_file)  # reuse the unified run_logs/ file
    env["AGENT_RUN_CHANNEL"] = "continuation"

    # Build a minimal instruction file so the agent gets context.
    # [MONITOR] prefix tells the orchestrator to skip Steps 1-3 and go directly
    # to Step 4 (get_agent_status_tool) so it does not re-assign the same task.
    instruction = (
        f"[MONITOR] Task ID: {task_id}\n\n"
        "A previously started agent has finished. "
        "Skip Steps 1-3. Go directly to Step 4 of your instructions."
    )
    args = [
        sys.executable, str(project_root / "runtime" / "agent_run.py"),
        agent_id,       # positional: agent
        instruction,    # positional: action
        "--task-id", task_id,
        "--run-id", run_id,
    ]
    if workspace:
        args += ["--workspace", workspace]

    with open(log_file, "w", encoding="utf-8") as lf:
        lf.write(f"[continuation] task={task_id} session={session_id} trigger_status={finished_status}\n\n")
        subprocess.Popen(
            args,
            cwd=str(project_root),
            env=env,
            stdout=lf,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )


def _delete_runs_by_task_status(task_id: str, status: str) -> bool:
    with db.transaction() as conn:
        rows = conn.execute(
            "SELECT run_id FROM runs WHERE task_id = ? AND status = ?",
            (str(task_id), status)).fetchall()
        if not rows:
            return False
        for r in rows:
            conn.execute("DELETE FROM run_payloads WHERE run_id = ?", (r["run_id"],))
            conn.execute("DELETE FROM runs WHERE run_id = ?", (r["run_id"],))
    return True


@remote_state.hub_call("task:task_id")
def delete_awaiting_approval_run(task_id: str) -> bool:
    """Delete the awaiting_approval run record for a task. Returns True if one was removed."""
    return _delete_runs_by_task_status(task_id, "awaiting_approval")


@remote_state.hub_call("task:task_id")
def delete_assigned_run(task_id: str) -> bool:
    """Delete the assigned (node-queued) run record for a task. Returns True if one was removed."""
    return _delete_runs_by_task_status(task_id, "assigned")
