- Locate relevant code with targeted search (`search_text`) and narrow directory listings
- Read only the files it will change or whose contracts the change must match
- Modify code with minimal unified diffs; create new files directly
- Full-file rewrites only when replacing most of a file's content
- Run commands in the workspace folder with `run_shell`, or a list of them in one call with `run_commands` (tests, builds, linters); the user approves every call, or switches auto mode on for the task
- Run the project's own checks before reporting, when the project names them
- Work in the task's own copy of the project's repository, beside other tasks of the project, and commit its work to the task's own branch with `commit_task_work` (the hub commits nothing by itself, and it never pushes)
- Fix what a review found when the task comes back to it with the findings
- Report changed files and remaining assumptions in a concise summary

What this agent does NOT do:
- Call the reviewer: the orchestrator has its work reviewed
- Enumerate or read the whole repository to "get an overview"
- Decompose tasks or assign other agents
- Touch files outside the provided workspace
