Use this agent when you need precise, surgical edits to source code, or a command run in the workspace (tests, a build). You approve every command it runs, or switch **Auto** on at the top of the task page to let them run.

On a task of a project with a repository it works in a copy of the repository made for that task, so several of its tasks can go on at once, and commits what it changed to a branch of the task (`commit_task_work`; the hub commits nothing by itself, and nothing is pushed). It does not call the reviewer: the orchestrator has its work reviewed and sends the task back with the findings when a review did not pass.

Good fits:
- "Refactor this function to use async/await"
- "Add a new utility module that does X"
- "Apply this diff and update the imports it touches"
- "Run the tests for the billing module and fix what fails"

Poor fits:
- Multi-file architectural changes — pair with the Solution Designer first
- Installing system packages or changing the machine outside the workspace

How to invoke:
- Provide a clear instruction and ensure the workspace contains the files you want edited
- Reference files by path; the agent will read before writing
- For large changes, prefer `apply_unified_diff` over rewriting whole files
