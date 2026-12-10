# Outcomes

A task can have an outcome: a markdown rubric that defines done, with max attempts, an optional grader model and an optional pass threshold. After every completed agent run on the task, an independent model grades the result and decides whether to retry or pass.

## The rubric format

A markdown rubric is a list of criteria, each a bullet point:

```markdown
* **Accuracy**: factual claims cite evidence
* **Completeness**: covers the four requested areas
* **Clarity**: jargon-free for the target audience
```

Each top-level bullet is one criterion. If the rubric has no bullets, its headings are used as criteria. A rubric with neither becomes one criterion named "Overall" (at most 30 criteria total).

## Grading

After every completed run of the task, whether an agent, a flow, a team, a loop or a scenario worked it, an independent model grades the result criterion by criterion (orchestrator, code_reviewer and decomposer runs are skipped). For an agent run the result is the run's final answer and the grader also sees a short list of its tool calls; for the other executors it is the result they stored on the task. The grader never sees the agent's conversation. Each criterion gets passed or not, a score from 0 to 1, and feedback.

### What the hub recorded

The final answer is the agent's own account of its work, so for an agent run the grader also reads the record the hub kept of that work:

- **The files it changed**: every edit the file tools made (`write_file`, `create_file`, `apply_unified_diff`, `delete_file`), in order, as a line per change and its diff. A file changed by a shell command is not among them; the command is.
- **The commands it ran**: each `run_shell` call with its exit code and the end of its output. In the list of tool calls such a call reads `exit 0` or `exit 127`, not `ok`: a command that failed is not a tool that failed, and `ok` there once read as "the build passed" for a build that never started.

The grader is told that the record wins where it disagrees with the answer, that a command which exited with anything but 0, timed out or was not found verified nothing, and that a criterion about code is met by the recorded changes and never by the answer saying so. A run that changed no file and ran no command adds nothing, so a research or writing task is graded as before.

When the attempt took several runs (a task that parked for an approval or a question starts a new run with the answer), the record covers all of them since the last grading, not the last run alone. The diffs are cut to about 14,000 characters and the commands to the latest 12; what was left out is said. The grading's run record shows the record the grader read, under "RECORDED BY THE HUB" in its input.

The outcome passes when every criterion passes, or when the mean score reaches the `threshold` if one is set (0 to 1). If it passes, the task resolves as usual. If not and attempts remain, the same agent or executor starts again. An agent and a flow read a "Definition of done" section plus "Outcome review of your previous attempt" with the grader's feedback per criterion in their instruction; a team or a loop gets the same text in the goal it starts from. Whatever waits on the task (an orchestrator continuation) waits for the last attempt.

Once attempts are used up, the task is blocked with the unmet criteria and a dashboard notification is sent.

## Attempts

`max_iterations` is between 1 and 10, default 3. Every grading after a completed run uses one attempt; a Grade now grading does not. An unreadable grade counts as a failed attempt, and two grader failures in a row block the task.

## Choosing a grader model

The grader model is the outcome's `grader`, else `AGENTS_HUB_OUTCOME_GRADER_MODEL`, else the workspace's default model, else the global default. The same model grades every criterion on every iteration.

## Grade now

`POST /api/tasks/{id}/outcome/grade` grades the latest completed run without relaunching or changing the status, and does not use up an attempt. Use this to experiment with a rubric or grader without retriggering work.

## What the agent is told

When a retry happens, the agent's new instruction includes its prior attempts' feedback, structured under "Outcome review of your previous attempt" with criterion names and the grader's feedback. The agent adjusts its approach and tries again.

## Blocking

When attempts run out with unmet criteria, the task is blocked with a reason that lists each unmet criterion and its feedback, an `outcome_limit` entry goes to the task's activity log, and a dashboard notification is sent. To try again, raise the attempts or edit the rubric and restart the task: editing keeps the gradings, so attempts already used still count. Removing the outcome clears its gradings.

## API and audit

`GET/PUT/DELETE /api/tasks/{id}/outcome` manage the rubric and settings. `GET /api/tasks/{id}/outcome/evaluations` lists all grading results with iteration, score, per-criterion feedback, grader model, tokens and cost. The task create and update routes accept `outcome` with the same validation.

Writes are audited as `task.outcome.set`, `task.outcome.delete`, `task.outcome.grade`.

The same grader is available in [eval sets](evals.md) as the grader kind `rubric`; it calls a model, so it costs tokens.

## In loops

Loops take an optional `rubric` and `grader` (UI on the Loops page, and the Loop Creator's `create_loop_tool` / `modify_loop_tool`). With a rubric, each pass is graded per criterion instead of by the loop's evaluator. The loop stops when the rubric passes, the loop's `target_score` divided by 100 is the pass threshold on the mean score, and the unmet criteria with their feedback are what the next pass is told to fix.

## Cost

Every grading is one model call about a whole attempt, and it is recorded as a run of its own: agent `outcome_grader`, channel `outcome`, with the grader's model and tokens. It never adds to the runs it graded, which each keep their own cost. The grading run is tied to the task, so the [Costs](costs.md) page and the task's money cap count it once, and to the work it graded through `parent_run_id`: the agent run, or the flow, team, loop or scenario run. A scenario's grading also carries its `sim_run_id` and a flow's its `flow_run_id`, the link the runs of that scenario or flow share, so summing those runs includes it. For a team, a loop or a scenario, whose run keeps a total cost, the grading's cost is added to that total, so the attempt's total says what it cost including its grading. The evaluation records the grading run's id as `grading_run_id`.

## An agent's default outcome

An agent can carry its own outcome, the same shape as a task's, instead of every task that uses it repeating the rubric. `GET/PUT /api/agents/{id}/default-outcome` read and write it (an empty body clears it); the agent page's Behavior tab shows a card to view and edit it. A task never gets the agent's default outcome by itself. Its outcome card has a "Use the agent's criterion" box, off by default (`Task.use_agent_outcome`, `PUT /api/tasks/{id}/outcome/use-agent` with `{"enabled": true}`): when it is ticked and the task has no rubric of its own, the default outcome of the agent working on the task grades its runs (`effective_outcome`, `tasks/outcome.py`). The task's own rubric always takes priority. A scheduled agent task job carries the same switch (`use_agent_outcome`) and copies it onto every task it creates. Tasks created before this change that held a copy of their agent's rubric were switched to the box, ticked, by migration 0047. The `outcome:` field on an agent's declarative file ([apply](apply.md)) manages it the same way.

Related: [loops](loops.md), [evals](evals.md), [tasks](tasks.md).
