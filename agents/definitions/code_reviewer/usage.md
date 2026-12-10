Use this agent after a development agent finishes work and before the task is closed. It never starts by itself: the orchestrator assigns it after a coding agent's work, or you do.

Good fits:
- "Review the changes for task X — pass or block"
- "Audit the diff produced by the SWE agent against the task description"

Poor fits:
- Reviewing standalone code with no associated task — there's no task to update
- Asking for fixes alongside the review — the reviewer reports, doesn't repair

How to invoke:
- Provide the Task ID on the first line of your instruction (`Task ID: <uuid>`)
- The agent will retrieve the prior agent's output via `get_task_result`
- It runs the project's checks itself, as one list of commands (`run_commands`); the task waits for your yes to the list unless its auto mode is on
- On block, the reason field carries the actionable feedback for the next iteration: the orchestrator sends the task back to the developer with it, at most three reviews for a task before it waits for you
