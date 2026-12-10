# Flows

A flow is a graph of agents run as one pipeline: nodes do work, edges define
order, and the whole thing streams as it goes.

## Building one

A flow has two pages. The **editor** (`/flows/<id>/edit`) changes the graph
and nothing else: palette on the left, canvas in the middle, the selected
node or the graph settings on the right, Save and Export at the top. The
**run page** (`/flows/<id>`) runs it: chat with the flow (a task, files or
other records go in as attachments), follow the nodes live on a read only
canvas, run one node on its own, and go through the history under New chat. A new, imported or generated flow opens in the editor;
links to a run (`?run=<id>`) open the run page. The editor's Run button saves
first, the run page's Edit button leads back.

Drag from the palette onto the canvas: the **Agent** node, processors,
conditions, transforms, nested runs. Connect them to define the order of work.
The palette does not list every agent: there is one Agent node, and which
agent runs in it is picked in the node panel. The label follows the agent
until you rename the node.

An Agent node with no agent yet is drawn dashed and saves like any node, but a
run refuses the flow until every such node has one, naming them. The run page
says so above the canvas and keeps Run off until then.

The **Flow Creator** has its own chat on the page and can design, validate
and create a flow from a description of what you want.

Validation is separate from creation on purpose: a design can be checked before
it costs anything to run.

## Templates and examples

**Create flow** offers a blank canvas or one of twelve ready flows of the
hub's system agents (research report, competitor brief, fact check, pull
request review, candidate screening and more), each step with its task
written; a flow made from one opens on its run page, ready to run. Every flow
can also carry example requests that its empty chat shows as buttons: a
template's own, ones written in the editor's Flow settings, or else those of
the agent its first step runs. See [Flow templates](flow-templates.md).

## n8n workflows

With the n8n connector set up (Connectors, n8n tab: the base URL, plus an API
key to list workflows), **Import from n8n** on the Flows page takes a
workflow from your n8n, or an exported workflow pasted as JSON, in one of two
ways:

- **Run in n8n**: one `run_n8n` node. The workflow keeps running in n8n; the
  node starts it through its Webhook or Chat trigger, waits, and writes the
  answer into its output key (`result`). Put agents before and after it like
  any node. The workflow has to have one of those triggers and be active.
- **Convert to hub nodes**: every step becomes an Agent node whose task says
  what the step did (an AI step's system message and prompt, any other step's
  operation and settings, the model and tools wired into it, the credential
  names it used). Triggers and sticky notes are dropped, No Op steps are wired
  through, a two way IF becomes a `state_branch` condition on a state key
  named after it. You then pick an agent for each node in the editor.

Either way a report lists what became what and what did not carry over.
Credentials never travel: an n8n export only names them.

The `run_n8n` node never takes a URL. It takes a workflow id (its trigger is
read through the API at run time, so renaming the webhook in n8n does not
break the flow) or a trigger path, joined to the connector's base URL. A
Webhook trigger gets `{goal, state, flow_run_id}` as JSON, `state` holding the
keys listed in `send_keys`; a Chat trigger gets the goal as `chatInput` with
the flow run as its session. An n8n AI Agent's `output` is unwrapped.

## Node kinds

- **Agent**: runs the agent picked for it with the input it receives.
- **Condition** — routes down one branch or another.
- **Transform** — reshapes data between nodes without a model call.
- **Processor** — non-agent work in the middle of a pipeline.
- **Container**: runs a whole team, loop or flow as a nested run (see below),
  or an n8n workflow (see above).
- **Map**: runs one agent per item of a list, several at once (see Branching).

## Branching

A flow is a graph fixed before the run, but three kinds of node decide while it
runs which way it goes.

**A switch** (`state_switch`) has a list of routes: a next step and the
conditions that lead there. Every condition names its own state key, an
operator and a value: `equals`, `not_equals`, `contains`, `not_contains`,
`matches` (a regular expression), `gt`, `gte`, `lt`, `lte`, `empty`,
`not_empty`, `count_gt`, `count_lt`. A route's `match` is `all` (every
condition holds) or `any` (one does). Routes are checked in order and the
first that holds is followed; with `all_matches` every route that holds runs.
`default` is taken when none holds, and a switch with no conditions goes
there straight away.

```yaml
config:
  routes:
  - target: visualizer
    match: all
    conditions:
    - {key: post, op: contains, value: cold}
    - {key: tone, op: not_empty}
  default: writer#2
```

A condition with `enabled: false` is switched off: it is not checked, and a
route whose conditions are all off never holds. A condition that is on with no
key, or with no value for an operator that compares, is refused before the run. A switch saved with the earlier shape (one `key` and
`cases` of `op`, `value`, `target`) still runs, and the editor saves it in the
new shape on the first change. `state_branch` is the
two-way version for a truthy key.

**An agent that picks the next step.** Set **Next step** on an agent node with
two or more next steps (`route: one` or `route: many`). The agent is shown its
next steps and ends its answer with `ROUTE: <step id>`; the steps it did not
pick are skipped and the line is removed from what the next step reads.
`route_default` is taken when the agent names nothing valid; without it the
step fails, and its retry asks again. `route_hint` says how to choose.

**One step per item** (`map`). The node reads a list, from the previous step's
output (a JSON list, a JSON list in a code block, or one item per line) or from
the state key in `config.over`, and runs `config.agent_id` once per item with
`config.task`, up to `config.max_parallel` at once (the flow's limit when 0).
Each item is its own node run, `<node>#<n>`: its own run record, its own bubble
in flow chat, its own line in the run log. The results land in the node's output
key as a list, in item order. A failed item fails the node unless
`allow_failures` is on (then only all items failing does), and `retry` and
`timeout_seconds` apply per item. More items than `max_items` (50, at most 500)
is an error, not a silent cut. This is the step whose width is only known at
run time: "check each claim the researcher found".

The editor's inspector edits all three, and validation refuses a target that is
not a step the node leads to (the engine would otherwise skip every branch).

## A flow an agent builds for one request

`run_new_flow_tool` lets an agent plan a flow for the request in front of it and
run it in one call: steps in parallel, map steps, switches and routing agents.
The graph is checked before anything happens: unknown agents, cycles, branch
targets, and every agent against the caller's delegation allowlist and
workspace (an agent with an allowlist may not put a team, loop or flow node in
it, since their members are out of its sight). The first call returns the plan
and the cost estimate without saving or starting anything; the agent shows them
and calls again with `user_approved=true` once you agree (in
[auto mode](hooks.md#auto-mode) it runs at once).

The flow is stored as a **temporary** flow (`ephemeral: true`): the run loads it
by id and its run page shows it, but no list does (the Flows page, pickers,
`list_flows_tool`, MCP, references). The run page has **Keep flow**, and
`save=true` or `modify_flow_tool(keep=true)` does the same; a kept flow is an
ordinary flow. A temporary flow is deleted a week after its last change
(`AGENTS_HUB_EPHEMERAL_FLOW_DAYS`) unless it is running. `orchestrator`,
`main-agent` and `universal_agent` have the tool; `flow_creator` knows the node
shapes for flows it saves.

## Running

`run_flow_tool` starts it, and refuses until you have approved (or
[auto mode](hooks.md#auto-mode) is on in the chat): a flow is as
many model calls as it has agent nodes. It returns a run id immediately and
streams per-node progress; it does not block the conversation. In the default
(all-in-one) role the flow starts at once in-process; in the `api` role the
launch is queued and a worker spawns it on its own host.

**A run is not a task.** A flow started by an agent, a schedule, a trigger,
another flow or the API makes no task: it is a run, listed in the flow's
History as a background run. A run works on a task only when it is given one
(a person assigned the flow to a task, or `run_flow_tool` with `create_task`
because the user asked to track it); then it records its result on that task
and closes it.

**Two surfaces, one record.** The flow chat runs a turn inside the server and
streams it to the page; every other run (on a task, a loop's pass, a nested
flow, a scheduled or agent-started run) is a background process
(flow/task_driver.py). Both watch each agent node with the same chat callback
(agents.callbacks.ChatStreamCallback) and write its log with flow/node_log.py,
so a node's input, thoughts, tool calls, changed files, touched records and
cited sources are recorded, and read back in the History and the Logs, the
same way wherever it ran.

Nodes that do not depend on each other run at the same time. A node starts as
soon as every node feeding it has finished, up to `max_parallel` (4 unless the
flow says otherwise), so two branches of a fan-out are two branches in fact and
not only on the canvas.

Retry applies to flow results: the workspace's orchestrator retries a failed
flow run up to `orchestrator.max_retries` times. A flow that finishes resolves
its task and no review starts by itself: the reviewer runs when a node of the
flow is the reviewer, or when the orchestrator or a person assigns it
([tasks](tasks.md#the-review-cycle)).

## What a run costs before it runs

`GET /api/flows/{id}/estimate` prices one pass: one call per agent node, at the
model each agent resolves to, from the prices on the Models page. The same
figure comes back as `estimated_cost` when you start a run. It is an estimate,
not a quote: a node that uses tools takes several steps and costs more, and a
branch that is not taken costs nothing.

## When a node fails

`on_error` on the flow decides what a failure does to everything else:

- **fail_fast** (default) — nodes already running finish, nothing new starts.
- **continue** — a node still runs when at least one of its inputs succeeded, so
  a join tolerates one failed branch. The run is still reported as failed.
- **isolate_branch** — everything downstream of the failure is skipped, and the
  branches beside it run to the end.

Per node, `retry: {max, backoff_seconds}` repeats a failed attempt and
`timeout_seconds` bounds each attempt. A timed-out agent node counts as failed:
the model call itself cannot be interrupted, so what stops is the record of it,
and the flow moves on according to `on_error`.

## Asking a person mid-flow

A **human interrupt** node stops the flow and asks. A run on a task puts the
task in `awaiting_input` with the question on it, exactly as an agent's
`ask_user` does; a run without one sends the question to the bell, and it is
answered in the run's History record on the flow page. Either way the run
writes a checkpoint and ends. Answering resumes the flow from that
checkpoint with the answer in flow state under the node's output key, so the
node after it reads what the person actually said. In flow chat, where there is
no task to park, the node simply answers with its question.

An agent node never asks on its own. Its reply is the next node's input, so it
is built as a flow step: the clarification gate is off, `ask_user` is taken
away even when the agent lists it, the buttons and views formats fall back to
plain text, and the prompt tells the agent to make reasonable assumptions,
state them and do the work. Put a human interrupt node before it when a person
has to decide something.

## Checkpoint and resume

After every node, the run records what is done, what was skipped and the whole
flow state. If the process dies, the run is not lost: `POST
/api/flows/runs/{run_id}/resume` replays the finished nodes and runs only what
is left. The watchdog does this by itself, twice at most, for a run whose
heartbeat has gone quiet; a run with no checkpoint, or one that has used up its
attempts, is failed as before.

## Nested runs: team, loop and flow nodes

Three container nodes run a whole entity as one step of a flow: **Run Team**
(`run_team`, config `team_id` and `goal`), **Run Loop** (`run_loop`, config
`loop_id`, `goal` and `seed_keys`) and **Run Flow** (`run_flow`, config
`flow_id`, `goal`, `params` and `seed_keys`). The goal may reference state keys
in braces, `"Review {draft}"`, filled from the live flow state the same way a
human interrupt question is. `seed_keys` copies those state keys into the
child's initial state; `params` are fixed values laid under them.

**Launching.** The node starts the child through that kind's own launcher
(teams/launcher.py, loops/launcher.py, flow/launcher.py) with the flow run as
`parent_run_id`, in the flow's workspace. The child gets no task, neither its
own nor the parent's: a team, loop or flow handed a task closes it when it
ends, which would close the parent's task while the parent is still running.

**Waiting.** The node polls the child's entity run every 2 seconds until it is
completed, stopped or failed. It writes the child's result into its output key
(the team's final answer, the loop's accepted output, the child flow's last node
output or, when that is empty, its final state) and reports `child_run_id` and
`child_kind` beside it, so the flow log names the run the node started. A child
that ends stopped or failed fails the node, and `on_error` decides the rest.
The node's `timeout_seconds` stops the child when it runs out, and a stop
request on the parent run stops the child at the next poll.

**Checkpoint and resume.** Right after the launch, before any waiting, the child
record gets `flow_node_id` and the parent flow run gets `children: {node_id:
child_run_id}`. A flow resume re-runs every node that was not done, and a
container node first looks for the child it launched before: a live one is
waited for, a stopped or failed one is resumed through its launcher, a completed
one gives its result straight away. Only when there is no child, or the old one
has nothing to resume from, is a new one launched. A resumed parent therefore
never pays for the same team or loop twice.

**Cycles.** Validation walks every flow reachable through `run_flow` nodes and
through the flow each `run_loop` node's loop repeats, and refuses a flow that
reaches itself, naming the chain (`a -> flow b -> loop l (flow a)`). A container
node with no id, or one naming a flow or loop that does not exist, is refused
the same way.

**Depth.** `MAX_NESTING_DEPTH` in flow/validate.py is 4. Validation refuses a
chain of nested flows deeper than that, and at run time every container node
checks again: its depth is the larger of `AGENTS_HUB_RUN_DEPTH` in its own
environment and the length of the `parent_run_id` chain above its run. The
child gets one more in `AGENTS_HUB_RUN_DEPTH` (runtime/entity_launch.child_env,
which the launch spec carries to a worker as well), and a node whose child
would pass the limit fails with a clear error instead of launching.

**Cost.** A child is an ordinary entity run hanging off the flow run through
`parent_run_id`. Its agent runs belong to the child, not to the container node,
so each call is priced once, in the child's own run group; the parent flow's
total then adds the nested groups on top of its own node runs, so the run
groups page shows the whole tree's spend on the parent. A stop of the parent
group reaches the child through the same tree (`stop_tree`).

### Why not LangGraph for flows

Checkpoint and resume here are built on the hub's own `FlowState` and DAG rather
than on LangGraph's checkpointer. A flow is the hub's own graph: its nodes are
agents and entities from this registry, its state is `FlowState` with the
mutability rule, and its runs are flow-run records the dashboard already reads.
A LangGraph checkpointer saves a LangGraph graph, which is not what a flow is,
so adopting it would mean translating the DAG both ways and keeping two
sources of truth about where a run had got to. The agent loop itself runs on the
hub's own executor (`agents/loop_executor.py`), likewise independent of LangGraph.

## Gotchas

- A flow can only reference agents available in its workspace. One built
  elsewhere may not be runnable here.
- The terminal node's agent is the default judge when the flow is wrapped in a
  [loop](loops.md), so the node order is also a decision about who evaluates.
- A flow that fails mid-graph leaves the completed nodes' output behind. Read it
  before re-running the whole thing, or resume the run instead of starting one.
- Parallel nodes write to one shared state. With `mutability: false`, two
  branches writing the same key is a failure in whichever branch arrives second,
  which is the point of the setting.

Related: [loops](loops.md), [teams](teams.md), [agents](agents.md).
