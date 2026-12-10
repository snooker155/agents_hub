# Tasks

A task is tracked work: it has a status, an owner, subtasks, dependencies, a
priority, an optional deadline, and a result that outlives the conversation
that produced it.

Use a task when the work matters beyond this turn. Use [chat](chat.md) when it
does not.

## Status

A task moves through twelve statuses: `todo`, `ready`, `pending`,
`in_progress`, `blocked`, `awaiting_input`, `awaiting_approval`, `stopped`,
`resolved`, `reviewing`, `reviewed`, `done`.

- **todo** — not started.
- **ready** — queued for the orchestrator or an instance that takes tasks to pick up.
- **pending** — assigned but waiting on a manual "start" approval.
- **in_progress** — an agent is running.
- **blocked** — work cannot proceed; `blocked_reason` says why.
- **awaiting_input** — paused because the agent asked the user a question.
- **awaiting_approval** — paused in front of a tool call that needs a yes
  (see [hooks](hooks.md)), or in front of its money cap (see below).
- **stopped** — aborted or paused by the user. On the board it has a column
  of its own, shown while a task is in it: a stopped task is not a resolved one.
- **resolved** — a worker finished; nothing has reviewed it yet.
- **reviewing** — a reviewer is running.
- **reviewed** — the reviewer recorded a verdict.
- **done** — finished.

Every status change is checked against a fixed transition table and against
who is asking for it (an **actor**): `user` (the dashboard), `agent` (an
assigned agent, through the `update_task`/`stop_task`/`block_task` tools), or
`system` (the run manager, the finalizer, the watchdog, and every internal
cascade). `system` may perform any transition in the table below; `user` is
further limited to the statuses in the "user" column; `agent` may only do the
small set of moves marked **bold** below. Anything else raises
`IllegalTransition` — a 400 from the API, a JSON error from the tool.

### Transition table

| From | To | Who |
|---|---|---|
| todo | ready | system, user, agent |
| todo | in_progress | system, user, **agent** |
| todo | blocked | system, user |
| todo | awaiting_input | system |
| todo | awaiting_approval | system |
| todo | stopped | system, user |
| todo | resolved | system, user |
| todo | reviewing | system |
| todo | done | system, user |
| ready | todo | system, user |
| ready | in_progress | system, user, **agent** |
| ready | blocked | system, user |
| ready | stopped | system, user |
| ready | resolved | system, user |
| ready | reviewing | system |
| ready | done | system, user |
| pending | todo | system, user |
| pending | ready | system, user |
| pending | in_progress | system, user |
| pending | blocked | system, user |
| pending | stopped | system, user |
| pending | resolved | system, user |
| pending | reviewing | system |
| in_progress | ready | system, user |
| in_progress | blocked | system, user, **agent** |
| in_progress | awaiting_input | system |
| in_progress | awaiting_approval | system |
| in_progress | stopped | system, user |
| in_progress | resolved | system, user, **agent** |
| in_progress | reviewing | system |
| in_progress | done | system, user |
| blocked | todo | system, user |
| blocked | ready | system, user |
| blocked | in_progress | system, user, **agent** |
| blocked | stopped | system, user |
| blocked | reviewing | system |
| awaiting_input | ready | system, user |
| awaiting_input | in_progress | system, user |
| awaiting_input | blocked | system, user |
| awaiting_input | stopped | system, user |
| awaiting_input | resolved | system, user |
| awaiting_input | reviewing | system |
| awaiting_approval | ready | system, user |
| awaiting_approval | in_progress | system, user |
| awaiting_approval | blocked | system, user |
| awaiting_approval | stopped | system, user |
| awaiting_approval | resolved | system, user |
| awaiting_approval | reviewing | system |
| stopped | todo | system, user |
| stopped | ready | system, user |
| stopped | in_progress | system, user |
| resolved | ready | system, user |
| resolved | in_progress | system, user |
| resolved | blocked | system, user |
| resolved | stopped | system, user |
| resolved | reviewing | system, agent (the reviewer) |
| resolved | done | system, user |
| resolved | todo | system, user |
| reviewing | ready | system, user |
| reviewing | in_progress | system, user, agent (the reviewer) |
| reviewing | blocked | system, user |
| reviewing | awaiting_approval | system |
| reviewing | stopped | system, user |
| reviewing | resolved | system, user |
| reviewing | reviewed | system, user, agent (the reviewer) |
| reviewed | ready | system, user |
| reviewed | in_progress | system, user |
| reviewed | blocked | system, user |
| reviewed | stopped | system, user |
| reviewed | reviewing | system |
| reviewed | done | system, user, agent (the orchestrator) |
| reviewed | todo | system, user |
| done | todo | system, user |
| done | ready | system, user |
| done | in_progress | system, user |
| done | reviewing | system |

Most rows read "system, user" because reassigning an executor (`POST /api/tasks/{id}/assign`,
or the terminal client) is allowed from almost any status — including a blocked,
resolved, reviewed or even a done task — and lands it on `ready`, `in_progress`,
or `reviewing`. The assignment is one of four executor kinds:

- **agent** — an agent id
- **flow** — a flow id
- **team** — a team id
- **loop** — a loop id

A person assigns a flow, team or loop directly; the orchestrator assigns an
agent (`assign_agent_tool`) or, after the user confirms the flow, a saved flow
(`assign_flow_tool`, which starts the flow's run on the task at once). The
task page offers a picker for any kind. `POST /api/tasks/{id}/assign`
accepts `{"executor": {"kind": "agent"|"flow"|"team"|"loop", "id": "..."}, "params": {...}}`
as well as `{"agent_id": "..."}` for compatibility.

The "user" column mirrors what the dashboard's Kanban board already enforces:
dragging a card only ever targets `todo`, `ready`, `in_progress`, `blocked`,
`stopped`, `done`, `reviewed` or `resolved` — the "waiting" and "reviewing"
columns are not drop targets, because those statuses are entered and left by the
system, not by a person picking a status. The bold rows are the only moves an
**agent** may make through its own tools: picking up ready work (`todo` → `ready`),
starting on work it was given (`todo`/`ready` → `in_progress`), finishing
(`in_progress` → `resolved`), blocking itself with a reason (`in_progress` →
`blocked`), and unblocking itself (`blocked` → `in_progress`). An agent's
`update_task` call can never set `done`, `reviewed`, `reviewing`, an
`awaiting_*` status, `stopped`, or `pending` — those are reserved for the
system and the person watching the task.

Retry and review now apply to every executor kind: automatic retry and the
review cycle apply to flow, team and loop results the same way they apply to
agent results. For non-agent executors, the review starts on every resolve when
the code_reviewer agent is available.

### What the reviewer reads

Grading and review are two levels. The [outcome](outcomes.md) grader checks
each attempt against the task's own criteria, and an unmet one sends the work
back to the same agent. The reviewer then looks at the finished work in the
project: whether the change is where the task needs it, whether the code is in
use, whether a check ran.

Neither reads only the worker's summary. A reviewer's instruction (the Code
Reviewer's and the Verifier's) carries a section **WHAT THE HUB RECORDED OF
THE WORK**: every file the task's work runs changed, with the diffs, and every
command they ran, with its exit code and the end of its output, the same
record the outcome grader reads ([outcomes](outcomes.md#what-the-hub-recorded)).
It covers all the work runs of the task, so a review after a fix sees the
first change and the fix. Those files are the Code Reviewer's scope, not the
list in the worker's summary, and it is told to report a change the summary
claims that the record does not hold, a check that did not exit 0 and a
changed file that nothing imports. The section is left out when nothing was
recorded.

The Code Reviewer also runs the project's checks itself, with `run_commands`:
one list of commands (the build, the tests that cover the change, the linter)
in one call, which a person approves once
([hooks](hooks.md#one-yes-for-a-list-of-commands)). While the list waits, the
task is `awaiting_approval`; the answer puts it back in `reviewing`, and what
the reviewer said while it waited is not stored as the task's result. A
command that fails because of the change is an issue in the verdict; one that
could not start (a program that is not installed) is named in the verdict and
does not fail the review alone. The hub starts no command of its own.

Source of truth: `tasks.models.TRANSITIONS`, `USER_TARGETS`,
`AGENT_TRANSITIONS`, and `tasks.service.update_task`'s `actor` parameter.

- **Assign** picks the agent. The orchestrator can do this for you, and its
  reasoning is recorded in the routing log.
- **Start** launches the run. Assignment alone does nothing.
- **Block** records why work cannot proceed, with a reason, rather than failing
  silently.
- **Dependencies** hold a task until the ones it names are done. A sequence is
  just dependencies laid out in a line.
- **Pausing** is not failing. A task waits in `awaiting_input` when its agent
  asked you a question, and in `awaiting_approval` when it stopped in front of a
  tool call that needs your yes (see [hooks](hooks.md)) or reached its money
  cap. All are answered from the task page, and all resume the agent where it
  left off.

## Budget pause

A task with a money cap (its own `budget_usd`, or the workspace's default
per-run limit; see [costs](costs.md)) parks in `awaiting_approval` when its
runs spend that cap, with `pending_approval.kind: "budget"` carrying
`spent_usd` and `limit_usd`. The task page shows a "Paused at its money cap"
card instead of the usual tool-call approval card: **Continue** takes a new,
higher cap and resumes the task from where it stopped, **Stop** blocks the
task with the reason "Stopped at budget cap" and clears its agent
assignment. This only interrupts a run mid-flight for the built-in agent
loop; a CLI, remote or imported agent still has its spend counted against the
cap but is not stopped while it is running (see [costs](costs.md)).

## Priority and deadlines

`priority` is one of `low`, `medium`, `high`, `critical` (default `medium`);
an unrecognized value is coerced to `medium` rather than rejected, since
priority is advisory, not a validation gate. `due_at` is an optional ISO 8601
deadline, timezone aware or assumed UTC; a task past its deadline reports
`overdue: true` in its API/tool representation, unless it has reached a
terminal-for-scheduling status (`done`, `reviewed`, `resolved`, `stopped`).

Both feed `tasks.service.order_for_dispatch`, the one helper the orchestrator
and the task input of resident instances (`runtime/instance_run.py`) use to pick which of several
runnable tasks goes next: priority descending (critical first), then `due_at`
ascending with no-deadline tasks sorted last, then `created_at` ascending as
the final tie-breaker.

## Subtasks and decomposition

The **Decomposer** breaks a complex task into actionable subtasks, optionally in
a fixed order. It only acts on tasks a person created, so an agent cannot spawn
unbounded work by decomposing its own output.

## Results

`get_task_result` returns what the agent produced. That is the handoff point
between agents: a reviewer reads the developer's result rather than re-reading
the conversation.

## Comments and sending work back

A person writes on a task in the box at the top of its **History** tab
(`POST /api/tasks/{id}/comments` with `{"text": ...}`). A comment is how to
say what to change after reading a result, or what to keep in mind before the
work starts, without rewriting the description.

- **The next run reads them.** Every run on the task gets the comments in its
  instruction, oldest first with their author and time, after the previous
  run's output (`tasks.context.comments_section`). The ones written after the
  last saved result are marked as new, so the agent knows which ones to act
  on now. A flow gets them the same way; a team and a loop get them at the
  end of their goal. The latest 20 are passed, each up to 4000 characters.
- **A run going on now does not.** That one is talked to from the Live output
  tab (see [steering](steering.md)); the History tab says so while an agent
  works.
- **Send back.** Once somebody has worked on the task, the box has a second
  button that saves the comment and assigns the task again to whoever did the
  work last (routing, decomposition and review are skipped over). It is not
  offered while an agent works or the task waits for an answer, an approval
  or an assignment decision.
- **With an assignment.** The assign window has a comment field of its own;
  `POST /api/tasks/{id}/assign` takes it as `comment`, saves it before the
  run starts, and removes it again if the assignment is refused.
- **Deleting.** `DELETE /api/tasks/{id}/comments/{comment_id}`: its author or
  an admin. A deleted comment is not read by later runs.
- **After a reset.** A task moved back to `todo` starts over: comments from
  before the reset stay in the history but are not passed to new runs.

Comments are entries of the task's activity log with `type: "comment"`
(`id`, `message`, `author`, `author_id`), so `GET /api/tasks/{id}/activity-log`
returns them in order with the status changes.

## The task page's tabs

- **History**: comments, the agents' results and the task's events (status
  changes, assignments, gradings) in one list, newest first, with a filter
  for each kind. This is where a person reads what was done and answers it.
- **Subtasks**: the parts the task was split into.
- **Runs**: how the work went, for looking into it. **Steps** is the agents'
  process across every run (input, tool calls, tokens); **Log** is one run's
  process log, with a picker when there are several.
- **Files**: what the runs created or changed, and the task's own files.
- **Live output**: shown only while an agent works on the task.

## Files

A task can carry workspace files, `file_ids` (see [workspace files](files.md)).
Each run copies them into its working directory under `task_files/` and lists
them in the prompt; a subtask, including one made by `delegate_task_tool`,
inherits them unless it is given its own. The task page has a Files card and
the create form a picker; `PATCH /api/tasks/{id}` with `file_ids` replaces
the list, and a file from another workspace is refused.

## Outcome

An optional rubric that defines done, with maximum attempts, an optional grader model and an optional pass threshold. After every completed agent run, an independent model grades the result against the rubric and decides whether to retry or pass. See [outcomes](outcomes.md).

## Deleting

A person deletes a task from its page, `ah task delete` or `DELETE /api/tasks/{id}`;
an agent uses the `delete_task` tool, which waits for a person's yes on a card
that names the task and how many subtasks go with it. Either way the subtasks,
results and activity logs go too, and tasks that depended on it stop waiting.
The tool refuses a task of another workspace, the task its own run works on (or
one above it), and a task an agent is working on: `stop_task` comes first.

## Agent version

A task can be pinned to a stored agent version via `agent_version`; `null` means the live definition. The run page shows that version against the agent's current one and offers rollback. The task page has a version picker for live or stored versions. See [agents](agents.md) for details.

## Gotchas

- A task with an agent assigned but never started sits forever. Assignment is
  not a launch.
- Taskless delegation (`run_agent_tool`) is refused inside a task context on
  purpose: tracked work goes through assign and start, or through
  `delegate_task_tool`, which hands one part to another agent as a subtask run
  (optionally on a model picked from the catalog) and returns its output, so
  the delegation stays visible under the parent task. From a run in a
  container the launch is made by the backend, so the delegate gets its own
  container rather than a process inside the parent's (docs/containers.md,
  "Delegation from a container").
- A task's workspace is fixed at creation and decides where its files land.
- An agent's `update_task` call is checked against the transition table above;
  a move the table does not grant to `agent` fails with `IllegalTransition`
  rather than silently changing the status to something else.

A status change also wakes every [proactive agent](proactive.md) of the
workspace whose profile has a `task` trigger listing the new status (or any
status), except for the agent's own tick tasks.

Related: [projects](projects.md), [agents](agents.md), [outcomes](outcomes.md), [hooks](hooks.md), [sessions-and-runs](sessions-and-runs.md), [costs](costs.md), [proactive](proactive.md).
