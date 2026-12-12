# Projects

A project is one codebase or one effort inside a workspace. It gives work a
folder, a structure graph and a task tree.

## What a project adds over a bare workspace

- **A folder** inside the workspace, so several efforts can share a workspace
  without sharing files.
- **A repository binding**, when the project is backed by git. The
  repository is cloned inside the project folder, in a folder named after
  the repository (`<project folder>/<repository name>`), so an agent working
  in the project folder has the code in front of it.
- **Structure graphs**: a technical architecture view and a business process
  view, built by the Architect Agent from the real source, not from a
  description of it.
- **A task tree**, built by the Task Manager from those graphs plus any
  documentation.

## The usual sequence

1. Create the project and point it at its folder or repository.
2. Let the **Architect Agent** read the source and build the structure graph.
   It uses read-only tools and updates the canvas as it goes, so you can watch
   the shape appear.
3. Let the **Task Manager** (the panel beside the board on the Tasks tab) turn
   the graph and the docs into tasks and subtasks, with ordering and
   dependencies.
4. Work the tasks, through the orchestrator or by hand.

## Preview

The Preview tab shows the project's frontend (`project.frontend.url`, or
`http://localhost:{port}` when only a port is configured). Two ways to look
at it: **Direct**, the original same-origin iframe, and **Through the hub**
(the default when a url or port is set), which loads the page through the
same authenticated ticket proxy containers use, see docs/containers.md,
"Preview through the hub", for how the ticket and the proxy work (a ticket
lives ten minutes and is renewed while the preview is open). Through the
hub is what makes a project preview usable from anywhere the dashboard itself
is reachable, not only from a browser that can also reach the frontend's
host directly.

## Changes

A project whose files are in a git repository has a second view on its Files
tab, **Changes**, beside **Files**: every file that differs from the
repository's last commit, as a source control view lists them. Each has its
mark (**M** modified, **A** added, **U** new and not in the repository yet,
**D** deleted, **R** renamed, **!** a merge conflict) and the lines it gained
and lost; picking one shows its diff, removed lines in red and added ones in
green, with the changed words marked. **Open the file** goes to the file
itself in the Files view.

It is the working tree against the last commit, staged or not, read when the
view opens and again from its refresh button; nothing there commits or
reverts (the Repository tab commits, below). The repository is the project
folder itself (an attached directory) or the ones
directly inside it (a clone), each listed under its branch. A repository
further up that the workspace folder happens to sit in is not the project's
and is not read. The switch is absent for a project with no repository.

### The Repository tab: changed files and committing them

The Repository tab has a card for the project's own repository (the one its
record names, `primary` in the list): the branch checked out and the changed
files, a row each with its mark and its lines. A row opens the file in a
window with two views, **Diff** (against the last commit) and **File** (the
file as it is now; a deleted file has only its diff). Beside it are the last
commits, an entry each.

The card's button, **Commit to a branch**, commits what is listed. The
window lists the changed files with a tick each, all ticked at first; the
box above the list ticks or unticks them all. The ticked files go into one
commit on a branch of its own, and the others stay changed in the working
tree, for a later commit. The window also asks for the commit message, the
branch, and how far the commit goes:

- **Only on this machine**: the branch and the commit stay here, nothing is
  pushed (`POST /api/projects/{id}/git/commit` with `title` and `branch`).
- **Push the branch**: the branch is also sent to the remote
  (`POST /api/projects/{id}/git/publish` with `open_pr: false`). Offered when
  the repository has a remote.
- **Open a pull request**: pushed, and a pull or merge request is opened, a
  draft unless unticked (the same route with `open_pr: true`). Offered when
  the project is connected to GitHub, GitLab, Bitbucket or Gitea.

A branch name that is new makes the branch, and an existing one is reused, so
the next commit lands on the branch the first one made: on a branch of its
own the window starts with that name. Left empty, the name is made from the
message. The repository's default branch is refused in every case: the
branch the project follows, the remote's default as the clone recorded it,
or what the provider says. A few files are never committed (`.env`, `*.pem`,
`id_rsa*`, and what `.gitignore` excludes), ticked or not.

With a file left out, both routes get `paths`: the ticked files, named from
the repository's root as `git status` names them, a renamed file as two
(where it was and where it is). Only those go into the commit; what was
staged before and is not among them stays staged. With every file ticked
the request carries no `paths` and every change is committed, as it is for
a caller that sends none: that includes files past the list's limit of
2000. A path outside the repository is refused. An agent's `git_publish`
tool takes the same `paths`.

A repository in a workspace is written by agents, and git runs programs a
repository names: its hooks, and the file system monitor of its config. The
hub runs git as itself, on its own host, so none of what it does here (a
commit, a pull, a push, a switch, a merge, a sync, reading the status) runs
them, and git gets none of the hub's secrets in its environment
(`connectors/git/git_ops.py`, `UNTRUSTED_REPO_OPTIONS`). A project's own
hooks, a linter before a commit for one, therefore do not run for a commit
made from this page. An agent's file tools write nothing inside a
repository's `.git` folder for the same reason.

A branch committed here and not pushed can be sent later from the same
window. With nothing changed since, the button reads **Push N commits**
(`unpublished` in the list: the commits of the checked-out branch no remote
has) and the window offers only the push and the pull request. With changes
there and no file ticked, **Push the branch** and **Open a pull request**
commit nothing and send those commits (`paths: []`); **Only on this
machine** waits for a tick.

**Clone** is shown only for a repository that has no local copy yet, under
the note that says so: connecting a repository already clones it. **Sync**
and **Pull** show once there is a clone.

### The project's own checks

The card **Checks and task branches** on the Repository tab holds the
commands that say whether the project's code is sound, written by a person
once instead of guessed by every agent:

- **Install**: what the checks need before they can start (`npm ci`,
  `pip install -r requirements.txt -t .deps`). A task's own copy of the
  repository starts without installed packages, so this is what makes its
  checks run at all.
- **Checks**: the build, the tests, the linter. Each has to exit 0.

One command a line, at most 6 in each list; each starts in the repository's
root. They are saved with the project (`PUT /api/projects/{id}` with
`{"checks": {"setup": [...], "commands": [...]}}`).

Three things read them:

- **The worker.** An agent working on a task of the project gets both lists
  in its instruction, under **THE PROJECT'S OWN CHECKS**, and is told to run
  every check before it reports and to fix what one reports. The SWE agent
  runs them as one `run_commands` call, so a person approves the list once.
- **The reviewer.** The Code Reviewer is given the same lists as the content
  of its one `run_commands` call: the install commands, then every check.
- **The hub.** When the reviewer finishes with `reviewed`, the hub reads how
  each check ended in the reviewer's own runs. The verdict counts only when
  every one exited 0. A check that failed turns the verdict into a block
  that names the command, its exit code and the end of its output; the
  orchestrator sends the task back to the developer with it, like any other
  finding ([tasks](tasks.md#the-review-cycle)). When no check ran at all
  (the list was refused, the reviewer skipped it), the block says so and
  that it is not the worker's to fix: a person allows the reviewer's
  commands, or switches the task's auto mode on, and the review is started
  again.

### The test environment

A task's own copy of the repository has no installed packages, and
installing them in every task takes minutes and is skipped often enough that
a check "does not start". So a project with install commands has a test
environment: an image that holds what those commands install, in which the
checks of every task run. A project with no install command has none, and
neither has a hub without docker; its checks then run in each run's own
folder, as before.

- **The image** is the agents' base image, the repository (everything git
  does not ignore) and the install commands, run in the repository's root.
  It is built at the first `run_commands` call that needs it, which then
  takes as long as the install does, or ahead of time with **Build now** on
  the card **Test environment** of the Repository tab. It is built again
  when the install commands change, when a file that names packages changes
  (`package.json` and its lock files, `requirements*.txt`, `pyproject.toml`,
  `go.mod`, `Cargo.toml` and the like), in the task that changed it, and
  when the base image is rebuilt. The project keeps its two newest images.
- **A batch.** `run_commands` of a run on a task of the project runs there:
  one container for the list, removed when the list is through. The task's
  repository is mounted read-only and its files are copied over the
  installed tree first, the files the task deleted taken out, so a check
  sees the task's code as it is at that moment with the image's packages.
  The result says that it ran in the test environment. Nothing a command
  writes there is kept, and the task's folder gets no `node_modules`.
  `run_shell` still runs in the run's own folder, without the packages: it
  is where a formatter or a code generator goes.
- **The instruction.** A worker and a reviewer are told that the packages
  are there and that the install commands are not theirs to run; the
  reviewer's one `run_commands` call is the checks alone.
- **When it cannot be used.** A build that fails (an install command that
  does not exit 0) is on the card with its error and the end of its log,
  and the `run_commands` call that needed it says why and runs in the run's
  folder instead.

Every batch is on record: the card lists the ones going and the last ones
that ended, each with its task, its agent, how many commands are through,
its container and, when it failed, why; **Stop** ends one. A container of
the environment carries its task and its batch as labels and is listed on
the Containers page like every other. None outlives its use: it ends by
itself when the time its commands may take is over, it is removed the moment
its task is done or deleted, and every minute the hub removes a container
whose batch is over, stopped reporting or is unknown to it
(`tasks/test_env.py` `sweep`). **Remove** deletes the images; the
environment of a project that is deleted, or that names no install command
any more, is removed by the hub.

The API: `GET /api/projects/{id}/test-env` (the state, `none`, `building`,
`ready` or `failed`, the image, the log, the batches and the containers),
`POST .../test-env/build` with `{"rebuild": false}`, `DELETE .../test-env`
and `POST .../test-env/jobs/{job_id}/stop`.

The hub starts none of these commands itself, and it starts no reviewer:
the agents run the commands, behind the approval of `run_shell` and
`run_commands` ([hooks](hooks.md#the-approval-gate)), and the reviewer runs
when the orchestrator or a person assigns it.
A project that names no check keeps the earlier behaviour: the reviewer
picks the commands, and a check that could not start does not fail the
review alone.

The same card has the switch **A copy and a branch for every task**, on by
default: a task that writes code works in a copy of the repository of its
own, so tasks of the project run side by side and the working copy this
page shows is not touched; the task's branch appears in the branch list
when its agent commits ([tasks](tasks.md#the-tasks-branch)).

### Branches: sync, switch, merge

Three things work on the repository's branches, all on this machine: none of
them pushes.

- **Sync**, in the tab's first card, brings the remote's branches up to date
  in the clone (`POST /api/projects/{id}/git/sync`, a `git fetch origin
  --prune`). The default branch is moved up with them when that is a fast
  forward and it is not the branch checked out. Nothing of the branch
  checked out changes, and no file does: **Pull** updates the branch checked
  out from the branch it follows, and a merge takes another branch's
  commits. For the system workspace's project this is the hub's own sync of
  its copy, the Sync button of the Health page
  ([the system workspace](system-workspace.md)), and needs an administrator
  under `AUTH_MODE=multi`.
- **Switch**, beside the branch's name, checks another branch out
  (`POST /api/projects/{id}/git/checkout` with `branch`). A remote branch
  (`origin/feature`) is checked out as the local branch of its name, made to
  follow it when there is none. Changes that are not committed come along;
  when the switch would overwrite one of them git refuses, and nothing
  changes.
- **Merge**, next to it, merges a branch into the one checked out
  (`POST /api/projects/{id}/git/merge` with `branch`), one of the
  repository's own or a remote one: `origin/main` after a Sync is how a
  branch takes what the default branch gained. The window says how it went:
  merged, fast forward, or nothing to take. A merge is refused while a file
  git follows is changed and not committed (400; files git does not follow
  yet are no obstacle). When the two branches change the same lines the
  merge is undone, nothing is left half merged, and the answer names the
  files (409): such a merge is made by hand or by an agent, in the
  repository. Merging into the default branch is allowed and stays on this
  machine, since the default branch is never pushed from here.

The window that switches and merges lists the branches with a search
(`GET /api/projects/{id}/git/branches`: `current`, `default` and
`branches`, each with `name`, `remote`, `sha`, `date`, `subject` and
`upstream`): the repository's own first, then the remote's as the last Sync
left them.

The view reads `GET /api/projects/{id}/changes` (the files, with
`additions` and `deletions`) and `GET /api/projects/{id}/changes/diff?path=`
(one file's unified diff). Both ask git with the repository's hooks, file
system monitor, external diff programs and text conversion filters switched
off, since an agent can write the repository's configuration.

## Deploy

The Deploy tab runs the project's frontend and backend from inside the hub:
services proposed from the folder, one button to deploy, logs, a journal, a
supervisor that restarts what dies, the app shown inside the hub, a share
link that works from outside, and the same address for the agent's own
browser. See [project deployments](project-deployments.md).

## Gotchas

- The architect reads what is there. A project pointed at an empty folder
  produces an empty graph, which is correct and unhelpful.
- The Task Manager creates tasks; it does not do them. Nothing starts until a task is
  assigned and started.
- Deleting a project does not delete its folder.
- A repository an older version cloned beside the project folder
  (`<workspace>/repo`) is moved into it at the next start. One cloned as
  `<project folder>/repo` stays where it is: only new clones take the
  repository's name.
- The Files tab deletes files and folders of the repository, but not the
  checkout as a whole.

Related: [workspaces](workspaces.md), [tasks](tasks.md), [agents](agents.md),
[project deployments](project-deployments.md).
