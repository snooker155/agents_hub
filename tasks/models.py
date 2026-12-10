from __future__ import annotations

import logging
from datetime import datetime, timezone
from enum import Enum
from typing import Any, Literal, Optional, List, Dict, FrozenSet  # noqa: F401 — List/Dict/Any used by SharedMemory
from uuid import UUID, uuid4
from pydantic import BaseModel, Field, field_validator

logger = logging.getLogger(__name__)

class TaskStatus(str, Enum):
    todo = "todo"
    ready = "ready"
    pending = "pending"
    in_progress = "in_progress"
    blocked = "blocked"
    awaiting_input = "awaiting_input"
    awaiting_approval = "awaiting_approval"
    stopped = "stopped"
    resolved = "resolved"
    reviewing = "reviewing"
    reviewed = "reviewed"
    done = "done"


class Actor(str, Enum):
    """Who is asking for a status transition.

    - ``user``: a person acting through the dashboard (routes pass this).
    - ``agent``: an assigned agent acting through the ``update_task`` tool
      (and the dedicated ``stop_task``/``block_task`` tools).
    - ``system``: the run manager, the finalizer, the watchdog, and every
      internal cascade in this module. Unrestricted within ``TRANSITIONS``.
    """
    user = "user"
    agent = "agent"
    system = "system"


# The closed transition table: every (from, to) pair a task is actually seen
# to move through in this codebase (service cascades, the run finalizer, the
# watchdog, container/dependency handling, escalation, manual assignment, and
# the routes). A ``system`` actor (the default — every internal caller not
# touched by this change) may perform any of these. A `user` or `agent` actor
# is additionally filtered against USER_TARGETS / AGENT_TRANSITIONS below.
# Nothing here is speculative: each edge traces back to a real call site or an
# existing test.
#
# One rule cuts across almost every state: manual assignment
# (``tasks.assign.assign_agent_to_task``, used by both the dashboard and the
# terminal client) refuses only a *stopped* task and otherwise re-assigns from
# wherever the task sits, landing it on ``ready`` (node mode), ``in_progress``
# (subprocess mode), or ``reviewing`` (assigning code_reviewer) — this is how
# a blocked, resolved, reviewed or even done task can be picked up again. That
# rule is spelled out once here and then folded into every state below.
# ``pending`` is the same reassignment waiting for a person's approval
# (assignment_mode manual); without it an agent's assignment always failed.
_REASSIGNABLE_TARGETS = frozenset({
    TaskStatus.ready, TaskStatus.in_progress, TaskStatus.reviewing, TaskStatus.pending,
})

TRANSITIONS: Dict[TaskStatus, FrozenSet[TaskStatus]] = {
    # Not started. Reassignable; can be blocked by a dependency, aborted, or —
    # in the direct-assign path that skips the in_progress step — resolve, or
    # park on a question or a tool-call approval right away (the approval gate
    # does not require in_progress first).
    TaskStatus.todo: _REASSIGNABLE_TARGETS | frozenset({
        TaskStatus.blocked, TaskStatus.stopped, TaskStatus.done,
        TaskStatus.resolved, TaskStatus.awaiting_input,
        TaskStatus.awaiting_approval,
    }),
    # Queued for the orchestrator/worker poller. Reassignable; same other
    # moves as todo, plus the finalizer's "no verdict yet" fallback.
    TaskStatus.ready: _REASSIGNABLE_TARGETS | frozenset({
        TaskStatus.todo, TaskStatus.blocked, TaskStatus.stopped,
        TaskStatus.done, TaskStatus.resolved,
    }),
    # Assigned but waiting on a manual "start" approval (assignment_mode !=
    # live). Approval moves it on; reassignable, can be blocked, reset, or
    # stopped while it waits.
    TaskStatus.pending: _REASSIGNABLE_TARGETS | frozenset({
        TaskStatus.todo, TaskStatus.blocked, TaskStatus.stopped,
        TaskStatus.resolved,
    }),
    # An agent is running. Reassignable; may finish (resolved), park on a
    # question or an approval, fail (blocked), complete a container (done),
    # or be stopped.
    TaskStatus.in_progress: _REASSIGNABLE_TARGETS | frozenset({
        TaskStatus.resolved, TaskStatus.awaiting_input,
        TaskStatus.awaiting_approval, TaskStatus.blocked,
        TaskStatus.stopped, TaskStatus.done,
    }),
    # Work cannot proceed. Reassigning an agent is how a block gets fixed
    # (explicitly allowed even while blocked); unblocking also restores it to
    # todo/ready under a cascade, or it can be stopped.
    TaskStatus.blocked: _REASSIGNABLE_TARGETS | frozenset({
        TaskStatus.todo, TaskStatus.stopped,
    }),
    # Paused on a question to the user. Reassignable; answering (or an
    # auto-answer) resumes it; the user may also block or stop it instead of
    # answering, and the finalizer's fallback can resolve it directly if the
    # run behind it finished in the meantime.
    TaskStatus.awaiting_input: _REASSIGNABLE_TARGETS | frozenset({
        TaskStatus.blocked, TaskStatus.stopped, TaskStatus.resolved,
    }),
    # Paused on a tool call that needs a yes/no. Reassignable; approving or
    # denying resumes it either way; block/stop remain available, same
    # finalizer fallback as awaiting_input.
    TaskStatus.awaiting_approval: _REASSIGNABLE_TARGETS | frozenset({
        TaskStatus.blocked, TaskStatus.stopped, TaskStatus.resolved,
    }),
    # Aborted or paused by the user. Not reassignable (assign_agent_to_task
    # refuses a stopped task) — only resume brings it back: to todo (a
    # container's subtasks) or in_progress (the container itself).
    TaskStatus.stopped: frozenset({
        TaskStatus.todo, TaskStatus.ready, TaskStatus.in_progress,
    }),
    # The worker finished. Reassignable; otherwise handed to a reviewer,
    # failed post-hoc (blocked), completed without review (done), stopped,
    # reset to todo by a person (as a done task can be), or — the
    # finalizer's own "not yet verdicted" fallback — pushed back to
    # in_progress by a later completed run on the same task.
    TaskStatus.resolved: _REASSIGNABLE_TARGETS | frozenset({
        TaskStatus.blocked, TaskStatus.stopped, TaskStatus.done, TaskStatus.todo,
    }),
    # A reviewer is running. Reassignable; records a verdict (reviewed),
    # falls back to resolved if it never records one, can be blocked/stopped,
    # or kept "ongoing" by a session continuation fired while it runs. It
    # parks on an approval like a worker: the reviewer's list of commands
    # (run_commands, tools/shell.py) waits for a person's yes, and the answer
    # puts the task back in reviewing (routes/tasks.py approve_task_call).
    TaskStatus.reviewing: _REASSIGNABLE_TARGETS | frozenset({
        TaskStatus.reviewed, TaskStatus.resolved, TaskStatus.blocked,
        TaskStatus.stopped, TaskStatus.awaiting_approval,
    }),
    # Reviewed. Reassignable; passed (done), sent back for rework
    # (in_progress, already part of the reassignable set), blocked/stopped,
    # or reset to todo by a person.
    TaskStatus.reviewed: _REASSIGNABLE_TARGETS | frozenset({
        TaskStatus.done, TaskStatus.blocked, TaskStatus.stopped, TaskStatus.todo,
    }),
    # Finished. Reassignable (redoing a done task); not fully terminal
    # either way — an external issue sync can reopen it straight to todo.
    TaskStatus.done: _REASSIGNABLE_TARGETS | frozenset({TaskStatus.todo}),
}

# Statuses a `user` actor may set as the *target* of a transition (the
# dashboard's Kanban board already encodes exactly this: the "waiting" and
# "reviewing" columns are marked non-droppable). A user's move must also be a
# real edge in TRANSITIONS — this only narrows which destinations they reach.
USER_TARGETS: FrozenSet[TaskStatus] = frozenset({
    TaskStatus.todo, TaskStatus.ready, TaskStatus.in_progress,
    TaskStatus.blocked, TaskStatus.stopped, TaskStatus.done,
    TaskStatus.reviewed, TaskStatus.resolved,
})

# The only transitions an `agent` actor (the update_task/stop_task/block_task
# tools) may perform. Deliberately a short, explicit allowlist rather than a
# filter over TRANSITIONS: an agent must never set done, awaiting_*, stopped
# or pending, and reaches the review states only as the reviewer (below).
# todo/ready -> in_progress is the agent picking up work it was given (a
# normal, expected move, not a status the system alone should gate).
# The reviewer is the one exception on the verdict states: the code_reviewer
# agent's whole job is to move a resolved task to reviewing and then record its
# verdict (reviewed, or back to in_progress with findings), so those two rows
# exist for it. They still cannot be reached from any other state.
AGENT_TRANSITIONS: Dict[TaskStatus, FrozenSet[TaskStatus]] = {
    TaskStatus.todo: frozenset({TaskStatus.ready, TaskStatus.in_progress}),
    TaskStatus.ready: frozenset({TaskStatus.in_progress}),
    TaskStatus.in_progress: frozenset({TaskStatus.resolved, TaskStatus.blocked}),
    TaskStatus.blocked: frozenset({TaskStatus.in_progress}),
    TaskStatus.resolved: frozenset({TaskStatus.reviewing}),
    TaskStatus.reviewing: frozenset({TaskStatus.reviewed, TaskStatus.in_progress}),
    # The orchestrator closes a task once the reviewer approved it (its
    # instructions say so in Step 5): done is reachable for an agent from
    # reviewed and from nowhere else.
    TaskStatus.reviewed: frozenset({TaskStatus.done}),
}


#: The agents that review a task's finished work rather than do it. Their
#: run on a task reads the hub's record of the work (tasks/context.py), a
#: pause of theirs for an approval resumes into ``reviewing``, and what one
#: says while it waits is not the task's result.
REVIEW_AGENTS: FrozenSet[str] = frozenset({"code_reviewer", "verifier"})


class IllegalTransition(ValueError):
    """Raised when an actor asks for a status change the table forbids."""

    def __init__(self, from_status: "TaskStatus", to_status: "TaskStatus", actor: "Actor | str"):
        actor_name = actor.value if isinstance(actor, Actor) else str(actor)
        self.from_status = from_status
        self.to_status = to_status
        self.actor = actor_name
        super().__init__(
            f"Illegal transition from '{from_status.value}' to '{to_status.value}' "
            f"for actor '{actor_name}'"
        )


def check_transition(from_status: "TaskStatus", to_status: "TaskStatus", actor: "Actor | str" = Actor.system) -> None:
    """Raise IllegalTransition unless ``actor`` may move a task from-to.

    ``system`` may perform anything in TRANSITIONS (every internal caller not
    explicitly given a different actor keeps working exactly as before).
    ``user`` is further filtered to USER_TARGETS; ``agent`` is checked
    against the explicit AGENT_TRANSITIONS allowlist.
    """
    if not isinstance(actor, Actor):
        try:
            actor = Actor(str(actor))
        except ValueError:
            raise IllegalTransition(from_status, to_status, actor)

    allowed = to_status in TRANSITIONS.get(from_status, frozenset())
    if not allowed:
        raise IllegalTransition(from_status, to_status, actor)

    if actor is Actor.system:
        return
    if actor is Actor.user:
        if to_status in USER_TARGETS:
            return
        raise IllegalTransition(from_status, to_status, actor)
    if actor is Actor.agent:
        if to_status in AGENT_TRANSITIONS.get(from_status, frozenset()):
            return
        raise IllegalTransition(from_status, to_status, actor)
    raise IllegalTransition(from_status, to_status, actor)


# Statuses that stop a deadline from counting as overdue: the work is no
# longer moving, one way or another.
OVERDUE_EXCLUDED_STATUSES: FrozenSet[TaskStatus] = frozenset({
    TaskStatus.done, TaskStatus.reviewed, TaskStatus.resolved, TaskStatus.stopped,
})


def is_overdue(due_at: Optional[datetime], status: "TaskStatus") -> bool:
    """True when ``due_at`` is in the past and the task is still active."""
    if due_at is None or status in OVERDUE_EXCLUDED_STATUSES:
        return False
    d = due_at if due_at.tzinfo is not None else due_at.replace(tzinfo=timezone.utc)
    return d < datetime.now(timezone.utc)


class TaskPriority(str, Enum):
    low = "low"
    medium = "medium"
    high = "high"
    critical = "critical"


# Lower number sorts first — used to put higher priority ahead in dispatch order.
_PRIORITY_ORDER: Dict["TaskPriority", int] = {
    TaskPriority.critical: 0,
    TaskPriority.high: 1,
    TaskPriority.medium: 2,
    TaskPriority.low: 3,
}


def priority_sort_key(priority: "TaskPriority") -> int:
    """Numeric key for dispatch ordering: lower sorts first (higher priority)."""
    return _PRIORITY_ORDER.get(priority, _PRIORITY_ORDER[TaskPriority.medium])


def coerce_priority(value: Any) -> TaskPriority:
    """Coerce a raw priority value to TaskPriority, defaulting to medium.

    Accepts a TaskPriority, a matching string (any case), or None. Any other
    value logs a warning and falls back to medium rather than rejecting the
    write outright — priority is advisory, not a validation gate.
    """
    if value is None:
        return TaskPriority.medium
    if isinstance(value, TaskPriority):
        return value
    try:
        return TaskPriority(str(value).strip().lower())
    except ValueError:
        logger.warning("Unknown task priority %r; defaulting to medium", value)
        return TaskPriority.medium


def coerce_stored_priority(value: Any) -> Optional[TaskPriority]:
    """A task's own priority: None (or "") when nobody set one, else as
    :func:`coerce_priority`. A task without a priority is ordered like a
    medium one (``order_for_dispatch``), but is not shown as one.
    """
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    return coerce_priority(value)


class CreatedBy(str, Enum):
    user = "user"
    orchestrator = "orchestrator"
    external = "external"

class AgentState(str, Enum):
    none = "none"
    assigned = "assigned"
    pending = "pending"
    pending_approval = "pending_approval"
    running = "running"
    stopped = "stopped"
    completed = "completed"
    failed = "failed"


class Executor(BaseModel):
    """What is doing the work on a task: an agent, a flow, a team, a loop or
    a scenario.

    Before this (September 2026 stage-0 "unified run envelope"), a task could
    only be handed to an agent (``assigned_agent_type``). A flow, a team or a
    loop that claimed a task did so by writing its own name into that same
    string field, which read fine in the UI but meant "the assigned agent"
    was sometimes not an agent at all. ``Executor`` names the kind
    explicitly, and is what ``tasks.assign.assign_executor_to_task`` dispatches
    on: ``kind`` picks the launcher (an agent run, ``flow.launcher``,
    ``teams.launcher``, ``loops.runner`` or ``playground.launcher``), ``id``
    is that kind's own id (an agent id, a flow id, a team id, a loop id or a
    scenario id). A scenario run passes its executor to
    ``managers.runs.task_finalize.finalize_task`` when it finishes
    (``playground.runner._finalize_task``), the same way every other kind
    does.
    """

    kind: Literal["agent", "flow", "team", "loop", "scenario"]
    id: str


class Task(BaseModel):
    id: UUID = Field(default_factory=uuid4, description="Unique task identifier")
    # Short human-readable key like "DEMO-12" (Jira-style: project prefix + number).
    # Assigned by the store on creation; the UUID stays the canonical id.
    key: Optional[str] = Field(default=None, description="Short Jira-style task key, e.g. DEMO-12")
    title: str
    description: str = ""

    # Tasks that must be completed before this one can be executed. A task with
    # unsatisfied dependencies is kept blocked and is released automatically
    # when the last dependency completes.
    depends: List[UUID] = Field(
        default_factory=list,
        description="IDs of tasks that must be completed before this task can run",
    )

    status: TaskStatus = Field(default=TaskStatus.todo)
    created_by: CreatedBy = Field(default=CreatedBy.user)
    # *Which* user filed it, as opposed to ``created_by``, which says what kind
    # of actor did (a person, the orchestrator, an external system). Stamped by
    # the store from the request in flight; ``local`` outside AUTH_MODE=multi,
    # where there is exactly one operator. See common/identity.py.
    created_by_user: str = Field(
        default="local",
        description="Id of the user who created the task ('local' in single-operator modes)",
    )

    parent_id: Optional[UUID] = None
    sequence_id: Optional[str] = None
    order: Optional[int] = None
    blocked_reason: Optional[str] = None
    # Set when the assigned agent paused the task to ask the user a question
    # (status == awaiting_input). Shape: {question, choices, agent_id, run_id,
    # asked_at}. Cleared when the user answers and the task resumes.
    pending_question: Optional[Dict[str, Any]] = None
    # Set when the assigned agent stopped on a tool call that needs a human's
    # approval (status == awaiting_approval). Shape: {tool, input, reason,
    # run_id, agent_id, hook, fingerprint, asked_at}. Cleared when the operator
    # approves or denies and the task resumes. See agents/hooks.py.
    pending_approval: Optional[Dict[str, Any]] = None
    # Tool calls the user approved but that have not been made yet: one entry
    # per approval, {tool, fingerprint, note, approved_at}. The resumed run
    # consumes the matching entry when it repeats the call, so an approval is
    # good for exactly that call, once, and not for the tool in general.
    approved_calls: List[Dict[str, Any]] = Field(default_factory=list)
    # Auto mode (common/auto_mode.py): a person said yes in advance to every
    # tool call this task's runs would stop to ask about, so they run without
    # parking the task. Switched on the task page; covers the task's subtasks.
    # A denied call stays denied, and the money cap still pauses the run.
    auto_approve: bool = False
    should_decompose: bool = Field(default=False, description="Whether to automatically decompose this task")

    # Number of automatic retries already spent on this task after run failures.
    # Compared against the workspace's orchestrator ``max_retries`` before
    # re-dispatching a failed run instead of blocking it (see run_manager).
    retry_count: int = Field(default=0, description="Automatic retries spent after failed runs")

    # Number of fix->review cycles already started for this task. Incremented
    # each time a review run starts and compared against
    # managers.runs.task_finalize.MAX_REVIEW_CYCLES; the task is blocked for
    # the user instead of starting another review once it is reached.
    review_cycles: int = Field(default=0, description="Review cycles already started for this task")

    priority: Optional[TaskPriority] = Field(default=None, description="Task priority: low, medium, high, critical; None when nobody set one")

    # Optional deadline. Naive values are assumed UTC (see the validator below).
    due_at: Optional[datetime] = Field(default=None, description="Optional deadline for the task")

    # Money cap for this task's runs in USD, summed across every run the task
    # makes (a resume after a pause counts against the same cap). None means
    # the workspace's per-run limit applies (common/run_budget.py); 0 means
    # no cap at all for this task. Set by a scheduled job (its ``budget_usd``
    # is copied here at fire time) or by the operator, and raised when a run
    # is continued after pausing at the cap.
    budget_usd: Optional[float] = Field(default=None, description="Money cap in USD for this task's runs, None = workspace default, 0 = uncapped")

    # The environment (environments/) the task's runs execute in. None means
    # the workspace's default environment, or the plain workspace execution
    # mode when it has none.
    environment_id: Optional[str] = Field(default=None, description="Environment the task's runs execute in")

    # The stored agent version (agents/versions.py, ``agent_versions``) this
    # task's agent runs are built from. None means the live definition. Set
    # by the operator or copied from a scheduled job at fire time; a run
    # records the version it actually ran as ``agent_version`` on its record.
    agent_version: Optional[int] = Field(default=None, description="Agent version the task's runs are pinned to, None = live definition")

    # What "done" means for this task, checked by an independent grader after
    # every completed agent run (tasks/outcome.py). Shape:
    # {"rubric": markdown, "max_iterations": int, "grader": {"provider",
    # "model"} | None, "threshold": float | None}. None means no outcome check.
    outcome: Optional[Dict[str, Any]] = Field(default=None, description="Outcome rubric and grading settings, None = no outcome check")
    # Off by default: the assigned agent's own default criterion (``AgentSpec.
    # default_outcome``) applies to this task only when this is on and the task
    # has no rubric of its own (tasks/outcome.py ``effective_outcome``).
    use_agent_outcome: bool = Field(default=False, description="Apply the assigned agent's default outcome when the task has none of its own")
    # One entry per grading: {"iteration", "run_id", "passed", "score",
    # "criteria": [{"name", "passed", "score", "feedback"}], "feedback",
    # "grader": {"provider", "model"}, "cost_usd", "graded_at"}.
    outcome_evaluations: List[Dict[str, Any]] = Field(default_factory=list)

    # Workspace files (files/service.py) the task works from, by id. Copied
    # into the run's working directory (``task_files/``) when a run starts and
    # named in its prompt (tasks.context.build_task_instruction); a subtask
    # inherits them like it inherits the money cap.
    file_ids: List[str] = Field(default_factory=list, description="Workspace file ids attached to the task")

    # The task's own copy of its project's repository and its branch
    # (tasks/branch.py), kept on the top task of a tree: its subtasks work in
    # the same folder and commit to the same branch. Shape: {"folder" (inside
    # the workspace's folder; absent once it was removed), "repo" (the copy's
    # folder name in it), "base" (the branch the copy started from),
    # "base_sha", "branch", "head", "commits": [{"sha", "task_id", "run_id",
    # "agent", "files", "files_count", "at", "reviewed"}], "at_start" (the
    # commit a run started on)}. None until a run that commits starts.
    git: Optional[Dict[str, Any]] = Field(default=None, description="The task's own copy of its project's repository, its branch and commits")

    # Resources a deployment (plans/) attaches to the runs of this task only:
    # secret names handed to the run on top of the agent's own allowlist, and
    # shared memory pools bound for these runs instead of the agent's own
    # binding. Neither changes the agent record; a chat or another task of
    # the same agent sees neither (docs/deployments.md, "Resources").
    secrets: List[str] = Field(default_factory=list, description="Extra secret names for this task's runs")
    memory_pool_ids: List[str] = Field(default_factory=list, description="Memory pools bound for this task's runs only")
    memory_access: str = Field(default="write", description="'read' builds the runs without the memory write tools; 'write' keeps them")

    @field_validator("priority", mode="before")
    @classmethod
    def _coerce_priority(cls, v):
        return coerce_stored_priority(v)

    @field_validator("due_at")
    @classmethod
    def _assume_utc(cls, v):
        if v is not None and v.tzinfo is None:
            return v.replace(tzinfo=timezone.utc)
        return v

    # Project association
    project_id: Optional[str] = Field(
        default=None, description="ID of the project this task belongs to"
    )

    # Workspace path for this task (where swe-agent should work)
    workspace: Optional[str] = Field(
        default=None, description="Absolute or relative path to the workspace for this task"
    )

    # Project subfolder within the workspace (agents are sandboxed here)
    project: Optional[str] = Field(
        default=None, description="Project subfolder name within the workspace (agents read/write here)"
    )

    # Origin issue when imported from a git provider (GitHub/GitLab):
    # {provider, remote_id, number, url, state, labels, synced_at}
    external_source: Optional[Dict[str, Any]] = Field(
        default=None, description="Source issue metadata when imported from a git provider"
    )

    # What is executing this task: an agent, a flow, a team or a loop. The
    # source of truth for assignment; ``assigned_agent_type`` below is kept in
    # sync with it by the store (tasks.storage._sync_executor) purely for the
    # readers written before this field existed — see that function's
    # docstring for exactly how the two are kept in agreement.
    executor: Optional[Executor] = Field(
        default=None, description="What is executing this task: an agent, a flow, a team or a loop"
    )

    # Agent assignment and execution control
    #
    # Kept as a *stored* (not computed) field, deliberately: readers across the
    # codebase (task_finalize's retry path, the node worker's poller, the
    # langchain tools, the chat reference renderer, the frontend...) read this
    # directly with plain attribute/dict access, and a computed property would
    # need every one of those call sites touched to keep working the moment
    # ``executor`` became the source of truth. Instead the store recomputes it
    # from ``executor`` on every write (and backfills ``executor`` from it on
    # read, for a task written before this field existed), so the two can never
    # drift apart: the agent id for kind "agent", ``"{kind}:{id}"`` otherwise.
    assigned_agent_type: Optional[str] = Field(
        default=None, description="Type/name of the agent assigned to this task (kept in sync with executor)"
    )
    assigned_agent_params: Optional[dict[str, Any]] = Field(
        default=None, description="Arbitrary parameters for the assigned agent"
    )
    assigned_agent_run_id: Optional[str] = Field(
        default=None, description="External run identifier for the agent execution"
    )
    routing_reason: Optional[str] = Field(
        default=None, description="Orchestrator's reasoning for choosing this agent"
    )
    # A parent with subtasks is a container: the agent assigned to it works
    # through the subtasks one by one (tasks.service.promote_runnable_subtasks)
    # instead of running on the parent. None means the orchestrator routes
    # each subtask, the original container behaviour.
    container_agent: Optional[str] = Field(
        default=None, description="Agent that runs this container task's subtasks"
    )

    # Session context ID grouping all agent runs for this task
    session_id: Optional[str] = Field(default=None, description="Session context ID for all agent runs on this task")

    # Status before a pending agent assignment — used to restore on rejection
    pre_assignment_status: Optional[TaskStatus] = Field(
        default=None, description="Task status captured just before an agent was assigned (pending approval)"
    )

    created_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    updated_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))

    def touch(self) -> None:
        """Update the updated_at timestamp to now (UTC)."""
        try:
            object.__setattr__(self, "updated_at", datetime.now(timezone.utc))
        except Exception:  # noqa: BLE001 - frozen or validated models fall back to plain setattr
            logger.debug("touch via object setattr failed", exc_info=True)
            setattr(self, "updated_at", datetime.now(timezone.utc))

    @property
    def overdue(self) -> bool:
        """True when due_at is past and the task is still active (not persisted)."""
        return is_overdue(self.due_at, self.status)

    @property
    def agent_state(self) -> AgentState:
        """Backward-compatible runtime state derived from assignment/run, not persisted.

        An agent executor reads its run from the leaf ``runs`` table (via
        ``run_manager``), exactly as before. Any other kind — a flow, a team or
        a loop — has its run recorded in ``entity_runs`` instead (see
        common.entity_runs), so it is read from there and its shared
        ``RunStatus`` vocabulary (common.run_status) is mapped onto this same
        enum, so the UI's assignment badge means the same thing whichever kind
        of executor produced it. ``awaiting_input`` (a flow parked on a
        human_interrupt node) reads as ``running``: it is neither finished nor
        idle, and this enum has no state of its own for "parked on a person"
        the way the task's own ``status`` does.
        """
        kind = self.executor.kind if self.executor else "agent"
        if kind != "agent":
            if not self.assigned_agent_run_id:
                return AgentState.assigned if self.executor else AgentState.none
            try:
                from common.entity_runs import get as _get_entity_run
                rec = _get_entity_run(str(self.assigned_agent_run_id))
                if rec:
                    st = str(rec.get("status") or "")
                    if st == "pending":
                        return AgentState.pending
                    if st in ("running", "stopping", "awaiting_input"):
                        return AgentState.running
                    if st == "completed":
                        return AgentState.completed
                    if st == "stopped":
                        return AgentState.stopped
                    if st == "failed":
                        return AgentState.failed
            except Exception:  # noqa: BLE001 - an unreadable run record reads as no agent state
                logger.debug("entity run state read failed", exc_info=True)
            return AgentState.none
        if self.assigned_agent_type and not self.assigned_agent_run_id:
            return AgentState.pending_approval
        if self.assigned_agent_run_id:
            try:
                from managers import run_manager
                run = run_manager.get_run_by_id(str(self.assigned_agent_run_id))
                if run:
                    st = str(run.get("status") or "")
                    if st in ("awaiting_approval",):
                        return AgentState.pending_approval
                    if st in ("assigned",):
                        return AgentState.assigned
                    if st in ("pending",):
                        return AgentState.pending
                    if st in ("running",):
                        return AgentState.running
                    if st in ("completed", "done", "finished"):
                        return AgentState.completed
                    if st in ("stopped", "stop"):
                        return AgentState.stopped
                    if st in ("failed", "error"):
                        return AgentState.failed
            except Exception:  # noqa: BLE001 - an unreadable run record reads as no agent state
                logger.debug("run state read failed", exc_info=True)
        return AgentState.none

from memory.models import SharedMemory  # noqa: F401 — re-exported for backward compatibility
