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
system, not by a person picking a status. A task in the "waiting" column says
on its card what it waits for: the tool call with its **Approve** and **Deny**
(see [hooks](hooks.md#in-a-task)), the agent's question, the money cap, or an
assignment that waits for its start. The list view shows the same in its
"Waiting for" column, and is divided as the board is: a group of rows per column, in
the columns' order, a subtask under its task. The bold rows are the only moves an
**agent** may make through its own tools: picking up ready work (`todo` → `ready`),
starting on work it was given (`todo`/`ready` → `in_progress`), finishing
(`in_progress` → `resolved`), blocking itself with a reason (`in_progress` →
`blocked`), and unblocking itself (`blocked` → `in_progress`). An agent's
`update_task` call can never set `done`, `reviewed`, `reviewing`, an
`awaiting_*` status, `stopped`, or `pending` — those are reserved for the
system and the person watching the task.

Retry applies to every executor kind: a failed flow, team or loop run is
retried the same way a failed agent run is. A review is never started by the
hub, whatever did the work: an orchestrator assigns the reviewer, or a person
does (see [the review cycle](#the-review-cycle)).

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

### The review cycle

**The reviewer never starts by itself.** The hub starts no review: not when a
work run ends, not when a flow, a team or a loop resolves a task, not after
a failed review. And the agent that did the work does not call it. The
reviewer is assigned to the task by somebody with the right to:

- **The orchestrator**, which has the reviewer among its delegates and
  chains it after a developer's work that changed code (`assign_agent_tool`,
  then `start_agent_tool`). This is how a coding task is reviewed without a
  person: in a workspace whose orchestrator follows up continuously, it is
  woken when the developer's run ends, when the reviewer's does, and so on.
- **A person**, from the assign window of the task page.

How a coding task goes under the orchestrator:

1. **Work.** The developer (the SWE agent) changes the code in the task's
   own copy of the repository, runs the project's
   [own checks](projects.md#the-projects-own-checks), commits its work to
   the task's branch (below) and finishes. The task is `resolved`.
2. **Review.** The orchestrator assigns the reviewer; the task is
   `reviewing`. The reviewer reads the diff of the task's commits, runs the
   project's checks itself, and passes the work (`reviewed`) or blocks it
   with its findings. Where the project names its own checks, `reviewed`
   counts only when every check exited 0 in the reviewer's own run;
   otherwise the hub turns the verdict into a block that names the failed
   command. The hub reads the verdict; it starts nothing because of it.
3. **Fix.** The orchestrator assigns the developer again; the block's reason
   (the reviewer's findings, or the failed check and the end of its output)
   is at the top of that run's instruction. The developer fixes what it
   names, runs the checks and commits again; the orchestrator has the fix
   reviewed.
4. **Done.** A passed review marks the task's commits reviewed, and the
   orchestrator closes the task.
5. **The limit.** A task gets at most three reviews in a row
   (`MAX_REVIEW_CYCLES`), counted where the reviewer is assigned. A fourth
   assignment is refused with a 409, the task is blocked for a person with
   what the last review found, and a notification is sent. A passed review
   ends the count; a person assigning the task (the assign window, **Send
   back**) starts it over.

Without an orchestrator following the task, each of these steps is a
person's: the task stops at `resolved` after the work, at `reviewed` or
`blocked` after a review, and waits there. A reviewer that ends without a
verdict leaves the task at `resolved` and is not started again.

The task's History tab shows each step: the commit, the review's start, the
checks that did not pass, the review passed.

### The task's branch

In a project with a repository, a task that writes code works in a copy of
the repository of its own and commits to a branch of its own. Tasks of one
project can then run at the same time, and the project's own working copy
is never switched by a task, and written to in one case alone (a checkout
of the task's own branch moves forward with it, see below).

**The folder.** Before the first run of an agent that can commit (one that
holds `commit_task_work`; a flow, a team or a loop too), the hub makes the
task a folder, `<workspace>/.tasks/<project folder>/<task key>/`, with the
repository in it, in a folder named as in the project. It is a copy with a
`.git` of its own (`git clone --local`: the history is shared on disk,
nothing is fetched from a network), not a `git worktree`: a run in a
container sees its own folder and nothing else, and a worktree's link to
the project's `.git` would point outside it.

- It starts from the branch the project's working copy is on, with what is
  committed there. What a person changed and did not commit stays in the
  project's copy and is not in the task's.
- A task that depends on another (`depends`) starts from that task's
  branch, when it has one: its work is what this one builds on.
- Every later run of the task works in the same folder, the reviewer's too,
  so its commands check the task's code. A subtask works in the folder of
  the top task of its tree and commits to its branch.
- An agent that cannot commit (a researcher, a planner) gets the task no
  folder: it reads the project's own copy, as before.
- A fresh copy has no installed packages. The agent installs them with the
  project's [install commands](projects.md#the-projects-own-checks).

**The commit.** The hub commits nothing. A commit is an agent's tool call,
`commit_task_work`, with a line that says what it changes:

- **The coding agent** commits its work when its checks pass, and again
  after every fix. The first commit makes the branch,
  `agent/<task key>-<title>`. A task that committed nothing has no branch.
- **The reviewer** holds the tool too, for work it passed that nobody
  committed: it commits that before it records `reviewed`. It never commits
  on a failed review.
- Every commit brings the branch into the project's repository under the
  same name, so the Repository tab lists it. The project's working copy is
  not touched, with one exception: when a person has switched it to the
  task's own branch, the checkout moves forward with the branch, as a pull
  would (git moves no branch under a checkout, so the commit would
  otherwise stay out of the project's repository). Git refuses that when a
  file the commit changes was edited there; the edit stays, the task's
  history says the project does not have the commit and why, and the next
  commit brings both.
- A run that ends without committing leaves its changes in the task's
  folder. Nobody commits them for it.

Left out of a commit: installed packages and caches (`node_modules`,
`.venv`, `__pycache__`...), also in a repository whose `.gitignore` forgot
them; `.env` and key files; and whatever `.gitignore` excludes. A commit an
agent made with its own git command is taken as the task's work as it is,
but the SWE agent is told to use the tool.

**Nothing is pushed.** The branch is pushed, with or without a pull
request, from the project's Repository tab (**Commit to a branch** sends a
branch that has commits no remote has), or by an agent that holds
`git_publish`. To see a task's work in the project's own copy, switch that
copy to the branch or merge it there (the Repository tab's **Switch** and
**Merge**).

**The end of the folder.** The hub removes it when nothing would be lost
with it: no run of the task is going, nothing in the copy is uncommitted,
and every commit of it is in the project's repository.

- After a run that changed nothing: the copy made for it goes at once.
- When the task is `done`. Sent back later, it gets a new copy on its own
  branch and goes on from there.
- When the task is deleted.

A folder with uncommitted work, or with a commit the project's repository
does not have, stays, also after its task was deleted: remove it by hand
once you have what you need from it.

The task page shows the branch beside the task's key, with its commits and
whether they are reviewed; the History tab says where the copy is and when
it was removed. The API gives the record as `git` on the task (`folder`,
`repo`, `base`, `branch`, `head`, `commits`). The task's Files tab reads
from the folder, and from the project's copy once the folder is gone.

### The files a run changed

A run's result lists the files it changed: those under the task's folder
written since the run started. Never version control's own files (a run that
commits rewrites `.git/index` and writes objects), caches and installed
packages (`__pycache__`, `node_modules`, `.venv`, compiled Python), the
hub's bookkeeping or a saved tool output: they change while a run works and
are none of its work.

A file in that list opens its diff under the list: what the run's file tools
recorded of it, an edit after another, with a button that opens the file in
the Files tab. There the open file has two views, **File** and **Diff**; the
diff is every recorded edit of the file by the task's runs and its
subtasks', oldest first, each under the agent, the time and the run it
belongs to. A file the tools removed is in a result's list with its diff
and is not in the Files tab.

The diffs are the ones a run keeps on its record
([outcomes](outcomes.md#what-the-hub-recorded)). A file a command changed
(`sed -i`, a formatter, a generator) went past the file tools: it is in the
list by its modification time and has no diff. API:
`GET /api/tasks/{id}/result` gives each run's `files` and `changes`
(`path`, `op`, `additions`, `deletions`, `binary`), and
`GET /api/tasks/{id}/file-diff?path=` the edits of one file with their
diffs (`&run_id=` for one run's).

When the copy cannot be made (no room on the disk, a repository git cannot
read), the run is not started and the assignment answers 409 with the
reason: it would otherwise write to the project's own copy.

Limits. Subtasks of one task that run at the same time share the task's
folder: they are parts of one change, and one of them committing takes what
the others have written so far. The branch and the folder are this
machine's: they are not part of what [hub sync](hub-sync.md) sends to
another hub. And each copy takes the room of the repository's files, and of
the packages installed in it.

A project switches this off with **A copy and a branch for every task** on
its Repository tab (`task_branches` on `PUT /api/projects/{id}`): tasks then
write to the project's own working copy, as they did before, and the commit
tool answers that the task has nothing to commit to.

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
- **To an agent, with `@`.** Typing `@` in the box opens the list of the
  workspace's agents. With an agent named, the box has a button that starts
  it, **Start swe_agent** for one (⌘/Ctrl+Enter does the same): the comment
  is saved as written, the mention in it, and the task is assigned to that
  agent, which starts on it with the comment in its instruction. It is the assignment below,
  made from the box. **Comment** saves the same text and starts nobody, and
  an `@word` that is no agent's id is plain text. Nobody is started while an
  agent works or the task waits for an answer, an approval or an assignment
  decision.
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
- A task that came back `blocked` with "Review cycle limit" has had three
  reviews that did not pass. Read the reviewer's reasons above that line,
  then send it back with a comment or take it over: either starts the count
  again.
- A coding task that ended `resolved` with changes still uncommitted in its
  folder had an agent that did not commit (its run ended before it called
  `commit_task_work`). The hub does not commit for it.
- Looking for a task's changes in the project's own files and not finding
  them: they are in the task's folder and on its branch. Switch the
  project's copy to the branch, or merge it, on the Repository tab.
- A coding task nobody reviewed had nobody to assign the reviewer: it does
  not start by itself, and the developer does not call it. Let the
  workspace's orchestrator follow the task, or assign the reviewer.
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
