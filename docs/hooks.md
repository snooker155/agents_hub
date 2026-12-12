# Hooks and tool approval

Two ways to put a human, or the operator's own code, in front of a single tool
call: **hooks** run around every call, and the **approval gate** holds a call
until a person says yes. Hooks can also wrap a whole run (`before_run`,
`after_run`).

Both are off until you configure them. An installation that configures neither
behaves exactly as it did before: the only approval check is the advisory one
some tools have always carried (see the end of this page).

## In the dashboard

**Settings → Tool policy** is where you configure both. The approval gate toggle (`require_tool_approval`) switches the gate on for a workspace; **Wait in chat, seconds** sets how long a call held in a chat turn waits for an answer (`tool_approval_timeout`, see "In chat" below); **Wait in a background flow, loop or team, seconds** does the same for a background flow node or a team member's turn (`tool_approval_background_timeout`, see "In a background flow, loop or team"); the hooks editor below them holds the JSON-formatted hook configuration. Edits reach the agent process immediately, so a change applies to the next run without a restart.

## Hooks

Hooks are configured per workspace, under a `hooks` key in the workspace
metadata, which only the workspace's owner sets (Settings, tool policy, or
`PUT /api/workspaces/{name}/policy`). A `<workspace>/.hooks.json` file is never
run: agents write into the workspace folder, and a hook from there would run a
command on the hub's host or post a call anywhere on an agent's say so. When
such a file is there, the tool policy block says so (`ignored_hooks_file`) and
the owner may import it with `POST /api/workspaces/{name}/policy/import-hooks-file`,
which validates it like a PUT. An [isolated workspace](isolation.md) never runs
an `http` hook either.

```json
{
  "PreToolUse": [
    {"matcher": "run_shell|delete_file", "type": "command",
     "command": "./scripts/check_tool_call.py", "timeout": 10},
    {"matcher": "apply_unified_diff", "type": "http",
     "url": "http://localhost:9000/review", "fail_closed": true}
  ],
  "PostToolUse": [
    {"matcher": ".*", "type": "command", "command": "./scripts/audit.sh"}
  ]
}
```

The events:

| Event | Also spelled | Runs |
| --- | --- | --- |
| `PreToolUse` | `before_tool_call` | before every matching tool call; may allow, deny or ask |
| `PostToolUse` | `after_tool_call` | after every matching tool call; may rewrite the output (HTTP only) |
| `before_run` | | before a run's first model call; may deny the run |
| `after_run` | | after a run ends; may replace the final text (HTTP only) |

Either spelling of a tool event works, and both may be used at once: the
entries run as one list, the `PreToolUse` / `PostToolUse` ones first. The
Settings editor accepts all six names and refuses anything else.

- `matcher` is a regular expression matched against the whole tool id, so
  `run_shell|delete_file` means those two tools and not every tool whose name
  contains them. Leave it out (or use `*`) to match every tool. An invalid
  pattern matches nothing, and is logged. For `before_run` and `after_run`
  the matcher is matched against the agent id instead.
- `type` is `command` (default) or `http`.
- `timeout` is in seconds, 10 by default.
- `fail_closed` decides what happens when the hook itself breaks, see below.

Hooks apply to action tools. The reasoning scratchpad (`think`, `plan`, and
friends) and `ask_user` are never wrapped: they have no effect outside the run,
and gating the question tool would mean needing approval to ask for approval.

The hook configuration is read once per agent build, so a change applies to the
next run, the same as every other agent setting.

### The payload

Every hook receives the same JSON object, on stdin for a command hook and as the
body of a POST for an HTTP one:

```json
{
  "hook": "PreToolUse",
  "agent_id": "swe_agent",
  "run_id": "3f0c…",
  "task_id": "9b21…",
  "workspace": "acme",
  "tool": "run_shell",
  "input": {"command": "rm -rf build"}
}
```

`task_id` is empty in chat, where there is no task. `PostToolUse` adds an
`output` field holding what the tool returned.

## Run hooks

`before_run` and `after_run` see a whole run of an agent, in chat, in a task,
in a delegated run and on a service instance alike. They take the same
`command` and `http` hooks, the same `timeout` and `fail_closed`, and the same
exit codes and answers as the tool events.

`before_run` gets:

```json
{
  "hook": "before_run",
  "agent_id": "swe_agent",
  "run_id": "3f0c…",
  "task_id": "9b21…",
  "workspace": "acme",
  "input": "Deploy the release branch",
  "model": "claude-sonnet-4-5",
  "provider": "anthropic"
}
```

A deny (exit code 2, or `{"decision": "deny"}`) stops the run before its first
model call. The run fails with `A before_run hook stopped the run:` followed by
the hook's reason, and the run record's `loop.hook_denied` names the hook. An
`ask` is read as a deny: there is no call to hold, and a run cannot wait for a
person before it starts.

`after_run` gets the same ids plus `output` (the final text), `status`, `ok`,
`error`, `usage` (`prompt_tokens`, `completion_tokens`, `total_tokens`,
`cached_tokens`), `cost_usd` at catalog price, `model` and `provider`. The run
is over, so nothing it answers changes the outcome: a deny is logged. An HTTP
hook may return `{"output": "..."}` to replace the final text the caller gets,
the same rule as `PostToolUse`; a command hook's stdout is a log line and never
replaces anything.

### What a command hook's exit code means

| Exit code | Meaning |
| --- | --- |
| `0` | Allow the call. |
| `2` | Deny it. The hook's **stderr** goes back to the agent as the tool's output, so write the reason there. |
| anything else | Logged, and the call is allowed. |

Failing open on an unexpected exit code (or a timeout, or a hook that cannot be
spawned at all) is deliberate: a hook that cannot run is an infrastructure
problem, and an unreachable linter must not silently freeze every agent in the
workspace. Set `"fail_closed": true` on a hook whose failure should stop the
call instead.

A command hook runs through the shell, with the workspace folder as its working
directory, so `./scripts/check.sh` means the same thing to the hook as it does
to the agent.

### What an HTTP hook answers

```json
{"decision": "allow", "reason": "..."}
```

`decision` is `allow`, `deny` or `ask`. `ask` requires approval for this one
call even when the tool is not on the approval list, which is how a hook says
"this particular command looks dangerous" rather than a blanket rule about the
tool. `reason` is what the agent (or the person approving) reads.

A `PostToolUse` HTTP hook may also return `{"output": "..."}` to replace the text
the agent reads, which is how a redaction or summarisation hook earns its place.
Command hooks cannot rewrite output: their stdout is a log line, and treating it
as tool output would make every `echo` in an audit script silently overwrite a
result. A `PostToolUse` hook can never stop the call, because it has already
happened; a deny there is only logged.

### Security

Hook processes run with the same scrubbed environment an agent's shell command
gets: every `*_API_KEY`, `*_SECRET`, `*_TOKEN` and `*_PASSWORD` variable is
removed before the hook starts. A hook is operator code, but it is spawned
inside an agent run, and it gets what anything else spawned inside an agent run
gets. A hook that needs a credential should read it from a file it owns.

Hooks are run by the agent process, so they execute with that process's
permissions. Treat the hook configuration as code: anyone who can write
an imported hook set can run commands as the agent.

## The approval gate

The gate holds a tool call until a person decides. It is opt-in per workspace:

```json
{"settings": {"require_tool_approval": true}}
```

With it off (the default), only a hook's `ask` decision can require approval.
With it on, these tools need a yes every time: `run_shell`, `run_commands`,
`delete_file`, `apply_unified_diff`, the `delete_*` entity tools, `remove_eval_case_tool`,
`stop_run`, `stop_instance`, `restart_instance`, `stop_container` and `prune_run_logs`.
Every one of them ends something, drops something, or writes over something a
person may not get back.

An agent record can adjust the list for itself: `approval_tools` adds tool ids,
`approval_exempt` removes them, and the exemption wins. That lets one agent be
trusted with a gated tool without turning the gate off for everybody.

### In a task

The agent stops. The task moves to `awaiting_approval` with the pending call on
it (tool, arguments, reason, the run and agent it came from), the run closes
normally, and a notification goes to the dashboard. Nothing is finalized: a
session continuation waiting on the task stays pending.

The task page then shows the call, pretty printed, with **Approve** and **Deny**
and a field for a note. Both answers re-run the agent with a resume instruction,
the same way answering a question does. The same call is on the task wherever
tasks are listed (the Tasks page, a workspace's and a project's Tasks tabs),
at the foot of a board's card and in the list's "Waiting for" column: the
commands or the arguments,
**Approve** and **Deny**, and the reason when it is about this call (a hook's,
the classifier's, the tool's own sentence), not the general one of the tool
policy or the approval list. A note, and "approve and stop asking", are on the
task page.

Approving also records the call on the task as a fingerprint of the tool *and
its arguments*. When the resumed agent repeats exactly that call, the gate spends
the entry and lets it through, once. This is why approving is not just a message
in the prompt: told only that it may proceed, the agent would be stopped again;
and an approval that covered the whole tool would let the resumed run do more
than you agreed to. Changing the arguments produces a different fingerprint, so
it is a new call and it is gated again.

Denying resumes the agent with the refusal, your note, and an instruction to
continue another way or explain why it cannot.

### In chat

In the dashboard's Chat, a call that needs a person waits inside the same
turn. The chat shows a card under the agent's bubble with the tool, its
arguments, why it was held, a field for a note, **Approve** and **Deny**; the
bubble says it is waiting for your approval, and the run's status reads
"awaiting approval" in the Messages list (the run stays `running`, so **Stop**
and steering work as usual).

- **Approve** runs the call in the same turn. Nothing is added to the
  conversation: no new user message, no new turn.
- **Deny** hands the refusal back as the tool's output, with your note, and
  tells the agent not to retry that call.
- Nobody answering within the timeout refuses the call with a reason that says
  so (`approval_timeout`), and the agent is told to ask in the conversation.
  The timeout is 600 seconds, or `settings.tool_approval_timeout` in the
  workspace, or `AGENTS_HUB_TOOL_APPROVAL_TIMEOUT`.
- **Stop** ends the wait; the call does not run.

Who may answer: the run's owner (the conversation's owner) or an admin; outside
`multi` mode, the operator. An agent's own credential never can. Every answer
is an audit row (`tool.approval`), and the call's policy trail and its
`tool.policy` audit row carry `human_approved` or `human_denied`. A chat
reopened while its turn waits shows the card again.

The same happens for an agent the turn delegates to, and when the turn runs on
a service instance: the instance records and reads the waiting call through the
run state transport, the way it takes steering messages.

In the [assistant](assistant.md#voice)'s thread a card can also be answered
by voice: a short spoken yes or no while the card waits settles it, and its
audit row carries `"via": "voice"`. A connection card never is: its secret is
typed into the card.

Telegram, the widget, channels and `/v1` have nobody in front of a card, so
there the gate refuses the call and tells the agent to say exactly what it
wanted to run and wait. That is advisory: it stops the call, but the
conversation, not the system, carries the decision.

API: `GET /api/runs/{run_id}/tool-approvals` (`?status=pending`),
`GET /api/tool-approvals/{id}`, and `POST /api/tool-approvals/{id}` with
`{"decision": "approve" | "deny", "note": "..."}` (409 once the call no longer
waits).

### In a background flow, loop or team

A flow that runs in the background (on a task, started from a chat or by a
schedule), every pass of a loop and every member's turn in a team have nobody
in a chat to show a card to, and most of them have no task to park. A call
that needs a person waits where it was made instead: the agent stops at that
call, and the rest of the flow goes on only as far as it does not depend on
that node (in a team, the other members of the round go on).

- The flow run's page, the loop's page (its running pass), the team's page
  and the chat that started the run show the card with **Approve** and
  **Deny**, read from the server, so a page opened hours later still has it.
- A notification lands in the bell (and on the Plan page's Notifications
  tab) with **Approve**, **Deny** and a link to the run. It is marked read
  once the call no longer waits.
- **Approve** runs the call, and the node or the turn carries on from there.
- **Deny** hands the refusal back as the tool's output; the agent finishes the
  node or the turn without the call and says so in its output.
- Nobody answering within the timeout refuses the call the same way. The
  timeout is a day, or `settings.tool_approval_background_timeout` in the
  workspace, or `AGENTS_HUB_BACKGROUND_TOOL_APPROVAL_TIMEOUT`. A node's own
  `timeout_seconds` still applies and counts the wait. A team's turn timeout
  and its wall clock leave the wait out: the turn's clock starts again once
  the person answered.
- Stopping the flow, the loop or the team ends the wait; the call does not run.

A loop's judge waits the same way when it is an agent (the flow's last
agent, or the one the loop names) and calls a tool that needs a person, say
`run_shell` to run the tests before it scores: the card is on the loop's page
under the pass being judged, and the judge scores once the call ran or was
refused. An agent judge's run is a run record of its own (the node `judge`
of the pass's flow run): it is on the Messages list with its steps, can be
stopped there, and its cost counts in the pass's run group. A model or
rubric judge has no tools.

A flow or a team on a task waits the same way: before this, the call parked
the task and the flow took the parked node for a finished one (a team posted
"waiting for your approval" to its board as the member's reply).

API: `GET /api/flow-runs/{flow_run_id}/tool-approvals` and
`GET /api/team-runs/{team_run_id}/tool-approvals` (`?status=pending`) list
the calls of a flow run's nodes and of a team run's members; they are
answered with the same `POST /api/tool-approvals/{id}`.

## Auto mode

A person can accept every confirmation of a conversation in advance: the
**Auto** toggle under the chat's input box (or Shift+Tab in the box), and the
same button in the [assistant](assistant.md)'s header. While it is on, an amber
banner above the conversation says so, with **Turn off**, and every turn of the
conversation carries `auto_approve`:

- A call the gate would hold for a card is approved at once. The card is still
  recorded and shown, already resolved, marked "approved automatically"; its
  row is decided by `auto mode`, and the policy trail and the `tool.policy`
  audit row carry `auto_mode_approved`.
- A tool gated by its own `user_approved` argument (`run_flow_tool`,
  `run_new_flow_tool`, `run_team_tool`, `run_loop_tool`, `run_scenario_tool`,
  `run_eval_tool`, `stop_run`, `stop_instance`, `restart_instance`,
  `stop_container`, `prune_run_logs`, `system_prune_branches`) runs as approved,
  and leaves the same resolved card.
- The agent is told auto mode is on, so it does not stop to ask whether to go
  ahead.

What it does not change: a call a rule refuses (a hook that denies, a
guardrail, the capability guard, a budget) is still refused, since a refusal is
not a confirmation; and a connection card still waits, because its secret is
yours to type.

It is honoured only from the Chat page and the assistant's thread. Telegram,
the widget, channels and `/v1` ignore it. An admin can turn it off for a
workspace (Settings, Tool policy, **Allow auto mode in chat**, or
`PUT /api/workspaces/{name}/policy` with `{"allow_auto_approve": false}`); the
toggle is then disabled and the server drops the flag. The flag is checked per
turn on the server, and written on the run record (`auto_approve`) so a run on
a service instance or a run container reads the same answer.

### On a task

A task has the same switch: the **Auto** toggle at the top of the task page, or
`PUT /api/tasks/{id}/auto-approve` with `{"on": true}`. Without it a task parks
at every gated call: the run ends, a person answers, and a new run starts with
the approval. A coding agent that runs its tests, reads a diff and commits
stops three times. While the switch is on (`auto_approve` on the task), a call
that would park the task runs instead, with the same record a chat's auto mode
leaves (`auto_mode_approved` on the trail and in the audit log), for the task
and its subtasks. The approval card offers it too: **Approve and stop asking**
approves the waiting call and switches the task's auto mode on
(`POST /api/tasks/{id}/approve` with `"auto_approve": true`).

Only a person sets it: no agent tool takes the field. A denied call stays
denied, a run at its money cap still pauses, and `ask_user` still waits for an
answer. A workspace that turned auto mode off refuses the switch with 403, and
a task that already had it parks again. A run that is going reads the switch
at its next gated call, so turning it off takes effect at once.

For a standing rule instead of a per-task one, give the agent a
[tool policy](tool-policy.md): `always_allow` or `auto` for `run_shell`.

### One yes for a list of commands

`run_commands` takes a list of shell commands (at most 12) and runs them one
after another in the workspace folder, as `run_shell` runs one: every command
runs, also after one that failed, and each comes back with its own exit code
and output. The list is one tool call, so it is one card: the person reads
every command (the task's card shows them a line each) and answers once for
all of them. The approval is for that exact list. A resumed agent that adds,
drops or changes a command makes a different call, and waits again. The
result opens with every command's exit code, a line each, before any output:
a result too long to keep whole is cut in the middle, and that list is what
still says how each command ended.

The Code Reviewer holds it with the policy `always_ask`: it decides which of
the project's own checks the change needs (the build, the tests, the linter),
sends them as one list and the task waits in `awaiting_approval` for the yes,
then goes back to `reviewing`. With the task's auto mode on, the list runs
without the wait. The hub itself starts no command for a task: what runs is
what an agent asked for and a person, or the task's auto mode, let through.

Where the project names [its own checks](projects.md#the-projects-own-checks),
that list is the one the reviewer sends, and the hub reads how each check
ended before the verdict counts. The SWE agent holds `run_commands` too, with
the same policy, and runs the same checks in one call before it reports.

`commit_task_work` is not gated: it is a commit to the task's own branch of
this machine's clone, and it never pushes ([tasks](tasks.md#the-tasks-branch)).

## What stays advisory

`tools/service_ops.py` and the entity run tools have always refused destructive
calls with an `approval_required` error that names what would be destroyed, and
let the agent proceed once it calls again with `user_approved=True`. That
convention is unchanged and is what agents are prompted for; the gate reuses the
same message shape rather than inventing a second one. The difference is that
the gate enforces, and that convention asks.

Run *assignment* approval (a task waiting for you to approve which agent should
work it) is a different thing with a similar name: it is about who runs, not
about what a running agent may call.

## Tool policy

A tool policy sets a mode per tool, for one agent or a whole workspace:
`always_allow`, `always_ask`, or `auto`, where a small model decides run, deny
or ask for each call. It applies after the hooks, so a hook that denies or asks
still wins, and when nothing sets a mode the approval gate above decides as
before. See [tool-policy](tool-policy.md).

Related: [tools-and-capabilities](tools-and-capabilities.md),
[tool-policy](tool-policy.md), [tasks](tasks.md), [workspaces](workspaces.md), [settings](settings.md).
