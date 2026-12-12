# Changelog

Every release of Agents Hub, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/): while the major version is 0, a
minor release may change the API or the configuration, and says so under
**Changed**; a patch release never does. A release that adds schema
migrations says so under **Upgrade notes**, because it cannot be rolled back
without restoring a backup (docs/deployment.md, "Rolling back").

Work in progress goes under Unreleased; `python scripts/release.py cut minor`
turns that section into the next release.

## [Unreleased]

### Added

- A project's checks run in a test environment: an image with the project's
  packages installed, built once and used by every task. A task's own copy
  of the repository starts without packages, so every worker and reviewer
  ran the install commands again, or skipped them and reported a check that
  "did not start". For a project with install commands the hub now builds
  `agents-hub-testenv:<project>-<key>` from the agents' base image, the
  repository and those commands, at the first `run_commands` call that needs
  it or with **Build now** on the new card **Test environment** of the
  Repository tab, and again when the install commands or a file that names
  packages change. `run_commands` of a task of the project runs there, in
  one container for the list: the task's repository is mounted read-only and
  its files are put over the installed tree, so a check sees the task's code
  as it is with the image's packages, and nothing a command writes is kept
  (`run_shell` still runs in the run's own folder). The worker and the
  reviewer are told so and are not given the install commands to run. A
  build that fails is on the card with its error and the end of its log,
  and the call that needed it says why and runs in the run's folder.
  Every list of commands run there is on record with its task, its agent
  and its container, and can be stopped from the card; a container ends by
  itself when its commands' time is over, is removed when its task is done
  or deleted, and the watchdog removes one whose list is over or stopped
  reporting (`tasks/test_env.py`, docs/projects.md, "The test environment";
  `GET /api/projects/{id}/test-env`, `POST .../test-env/build`,
  `DELETE .../test-env`, `POST .../test-env/jobs/{job_id}/stop`). The tool
  side of this is in the agent image: rebuild the base image on the
  Containers page.

- A comment on a task can name an agent with `@` and start it on the task at
  once. Typing `@` in the comment box of the History tab opens the list of
  the workspace's agents, as the chat's composer does; with an agent named,
  the box has a button that starts it, **Start swe_agent** for one (and
  ⌘/Ctrl+Enter does the same):
  it saves the comment as written and assigns the task to that agent, the
  assignment a person makes with **Assign agent** (`POST
  /api/tasks/{id}/assign` with `comment`). **Comment** still saves it and
  starts nobody. While an agent works on the task or it waits for a
  decision nobody is started, and the line under the box says so
  (docs/tasks.md, "Comments").

- The outcome grader reads what a run did, not only what it said. A coding
  agent edited a component no page imported, its one check ended
  `vite: command not found`, and its answer said the work was done; a grader
  that read the answer would have agreed. For an agent run the grading
  prompt now carries the diff of every file the file tools changed and
  every command with its exit code and the end of its output, for all the
  runs of the attempt since the last grading, and the grader is told that
  this record wins over the answer and that a command which did not exit 0
  verified nothing (`run_evidence` in `evals/graders.py`, docs/outcomes.md).
  A task's agent run keeps those diffs on its record as a chat run does
  (`artifacts`), which it did not before. The same record reaches the
  `rubric` grader of an eval set.

- A reviewer reads the same record. The Code Reviewer took the files to
  review from the worker's summary, so it reviewed what the worker said it
  had changed. Its instruction, and the Verifier's, now carries **WHAT THE
  HUB RECORDED OF THE WORK** for all the work runs of the task; those files
  are its scope, and it reports a change the summary claims that the record
  does not hold, a check that did not exit 0 and a changed file nothing
  imports (docs/tasks.md, "What the reviewer reads").

- The Code Reviewer runs the project's checks, with one approval for all of
  them. The new tool `run_commands` takes a list of shell commands and runs
  them one after another, each with its own exit code; the list is one call,
  so a person reads it on one card and answers once, and the approval covers
  that exact list. The reviewer holds it with the policy `always_ask`: the
  task waits in `awaiting_approval` (a move a task in `reviewing` could not
  make before) and returns to `reviewing` with the answer. The tool is
  classed like `run_shell` (the approval list, the capability guard, the
  system workspace rule), so the seeded reviewer now carries
  `capability_override`, and an agent of your own that reads private data and
  lists the reviewer among its delegates is refused by the guard until it
  gets an override or drops the delegate (docs/hooks.md, "One yes for a list
  of commands").

- A task that writes code works in a copy of the repository of its own, so
  tasks of one project run at the same time. A project has one working copy
  and every agent wrote there, on whatever branch was checked out: two
  tasks' changes lay in the same tree, two tasks running together wrote
  over each other, and a person sorted the files out by hand in the commit
  window. Before the first run of an agent that can commit, the hub now
  makes the task a folder, `<workspace>/.tasks/<project folder>/<task key>/`,
  with a copy of the project's repository in it (`git clone --local`: a
  `.git` of its own, which a run in a container needs, since it sees its
  folder alone). The copy starts from the branch the project's working copy
  is on, or from the branch of a task this one depends on. Every run of the
  task works there, the reviewer's too; a subtask works in the folder of
  the top task of its tree. The project's own working copy is never
  switched or written to by a task. The folder is removed when nothing
  would be lost with it: after a run that changed nothing, when the task is
  done or deleted and everything in it is committed and in the project's
  repository (tasks/branch.py, docs/tasks.md, "The task's branch").

- A coding agent commits its work to a branch of its task, and the hub
  commits nothing. The new tool `commit_task_work` commits what is changed
  in the task's copy to `agent/<task key>-<title>`, made on the first
  commit, and brings the branch into the project's repository under the
  same name, where the Repository tab lists it and can push it
  (tools/task_commit.py). The SWE agent holds it and commits when its
  checks pass and after every fix; the Code Reviewer holds it for work it
  passed that nobody committed. Left out of a commit: installed packages
  (`node_modules`, `.venv`), `.env` and keys, what `.gitignore` excludes.
  It never pushes. A run that ends without committing leaves its changes in
  the task's folder. The task page shows the branch, its commits and
  whether a review has passed them, and the task carries the record as
  `git`. A project switches all of this off on its Repository tab
  (`task_branches` on `PUT /api/projects/{id}`).

- A project's own checks. The Repository tab has a card, **Checks and task
  branches**, with two lists of commands: what installs the things the
  checks need, and the checks themselves, the build, the tests, the linter
  (`checks` on `PUT /api/projects/{id}`: `setup` and `commands`, at most 6
  each). An agent working on a task of the project reads them in its
  instruction and runs them before it reports; the SWE agent now holds
  `run_commands` for that, behind the same approval as `run_shell`. The
  reviewer is given them as the list of its one `run_commands` call, and
  the hub reads the result itself: a `reviewed` verdict counts only when
  every check exited 0 in the reviewer's own run. Over a failed check the
  verdict becomes a block that names the command, its exit code and the end
  of its output, which the orchestrator sends back to the developer like
  any other finding; with no check run at all the block says so and waits
  for a person. Before, an agent guessed the commands, and a project whose checks
  could not start passed its review with none run. The hub still starts no
  command itself (docs/projects.md, "The project's own checks").

- The agents image holds Node.js 22 with `npm`, and `pytest`. In docker
  mode an agent's commands run in that image, and without them a web
  frontend's checks could not run there at all and `system_run_tests` ended
  at "No module named pytest". Rebuild the base image on the Containers page
  to get them.

- Committing a project's changes from its Repository tab. The card that
  showed git's status as text now lists the changed files of the project's
  own repository, a row each with its mark and lines; a row opens the file
  in a window, as its diff and as the file itself. **Commit to a branch** in
  that card opens a window that takes the commit message and the branch and
  goes as far as asked. The window lists the changed files with a tick each:
  the ticked ones go into the commit and the others stay changed (`paths` on
  both routes and on the `git_publish` tool, connectors/git/git_ops.py
  `commit_paths`). **Only
  on this machine** is new (`POST /api/projects/{id}/git/commit`,
  tools/git_publish.py `run_git_commit`): the branch is made or reused and
  nothing is pushed. **Push the branch** and **Open a pull request** are the
  former Publish branch. A branch committed here is pushed later from the
  same window, also with nothing new to commit: `git/publish` and the
  `git_publish` tool now send a branch whose commits no remote has, where
  they refused a clean tree. `GET /api/projects/{id}/changes` marks the
  project's own repository (`primary`) and counts its commits not pushed yet
  (`unpublished`). See docs/projects.md, "The Repository tab: changed files
  and committing them".

- Branches of a project's repository from its Repository tab: **Sync**
  brings the remote's branches up to date in the clone and moves the default
  branch up when it can fast forward and is not checked out
  (`POST /api/projects/{id}/git/sync`; for the system workspace's project it
  is the hub's own sync of its copy, which had its button on the Health page
  alone); **Switch** checks another branch out, a remote one as the local
  branch of its name (`POST .../git/checkout`); **Merge** merges a branch,
  the repository's own or a remote one, into the branch checked out
  (`POST .../git/merge`). A merge is refused while a tracked file is changed
  and not committed, and one that conflicts is undone and names the files
  (409). The window lists the branches with a search
  (`GET .../git/branches`). Nothing is pushed by any of them. See
  docs/projects.md, "Branches: sync, switch, merge".

- Comments on a task, and sending finished work back. The task page's
  **History** tab has a box to write a comment (`POST /api/tasks/{id}/comments`,
  `DELETE /api/tasks/{id}/comments/{comment_id}`); every later run on the task
  reads the comments in its instruction, the ones written after the last
  result marked as new (tasks/context.py `comments_section`). Once somebody
  has worked on the task the box can also send it back to them, comment
  included. The assign window has a comment field too
  (`comment` on `POST /api/tasks/{id}/assign`). See docs/tasks.md, "Comments
  and sending work back".

- A project's Files tab has a **Changes** view when its files are in a git
  repository: the files that differ from the last commit (modified, added,
  new, deleted, renamed), each with the lines it gained and lost, and the
  picked file's diff as a source control view shows it
  (`GET /api/projects/{id}/changes`, `GET /api/projects/{id}/changes/diff`,
  projects/changes.py). Read only; the repository's own hooks and diff
  programs are not run (docs/projects.md, "Changes").

- Auto mode on a task: the **Auto** toggle at the top of the task page
  (`PUT /api/tasks/{id}/auto-approve`, `auto_approve` on the task). While it
  is on, a tool call that would park the task for a person's approval runs
  instead, for the task and its subtasks, recorded as `auto_mode_approved`
  like a chat's auto mode. A coding agent used to end its run and start a new
  one at every shell command. The approval card has **Approve and stop
  asking**, which approves the waiting call and switches it on. Only a person
  sets it; a denied call stays denied, the money cap still pauses the run,
  and a workspace that turned auto mode off refuses it (docs/hooks.md).

- Versions of the hub itself, on the Deploy tab of the system workspace's
  project (`releases/`, docs/releases.md). A version is built from a branch
  of the copy (`git archive | docker build`, backend and web images) and
  starts as a **preview** in containers of its own: its own network, empty
  state on a volume, no published port and no docker socket, at
  `<name>.<domain>` behind a password. **Make primary** puts it in the
  running hub's place: a one-off switcher container stops the primary,
  copies the SQLite database aside, starts the version on the hub's data in
  containers made like the base installation's, and sends the domain to it
  when it answers. A version that does not start is removed, the database is
  put back and the version that was running is started again. **Roll back**
  is the same switch to an earlier version or to the base installation; over
  a schema change it puts back the database that version left and says what
  is lost before it does. An edge (a Caddy container, `agents-hub-edge`)
  routes the domain and the preview subdomains and obtains certificates.
  A person presses the buttons: there is no agent tool, and the writes
  under `/api/system/releases` need an administrator. Other projects deploy
  as before.

- A welcome for an account an administrator made (`multi` mode): on the first
  sign in the hub's mark puts itself together and greets the person by name,
  then shows what is set up for them, read only (workspaces and roles, the
  model and its policy, effort, voice, web search, personal memory, the
  monthly limit), with their own language and look as the only choices.
  Once per person (`common/member_welcome.py`, `/api/first-run/welcome`);
  the first administrator and older accounts are not stopped. A section of its
  own under Docs, Changelog, **Welcome**, brings it back (members do not see
  Settings). "Welcome to" is typed in each language in turn before a blue
  Agents Hub, the name on its own line.
- Accounts have a first name, a last name and a language (migration 0051):
  set on the Users page when the account is made and in its new **Edit**
  window. With a name the display name is the two together. The welcome opens
  in the account's language (English unless set), and the one the person
  picks there is saved back to the account.
- A log for the hub's model runtime, and the reason a model did not load
  (docs/local-models.md, "Logs"). The Local tab of the Models page has a
  **Log** button (administrators): the runtime's own log, which now has a
  line with its time for every start, job, load, unload and failure, and
  through the picker or the icon on a model's row the output of that model's
  server from its last load. A load that fails answers with the reason read
  off that output (`... did not load: llama.cpp b13077 does not know the
  model architecture 'strata-ple'. The file is not a model this engine
  runs`), not with its last 800 characters, and the reason stays on the
  model's row, in the page's language, until the model loads or is deleted.
  `GET /api/models/local/runtime/logs`, the runtime's `GET /logs`,
  `MODELS_LOG_FILE`.
- Chat models in MLX format can be found and downloaded on the Local tab
  (Apple silicon; docs/local-models.md, "Finding a model"). The search
  looked for GGUF repos only, and an MLX model could come only from LM
  Studio. Now it also asks the Hub for `mlx` repos, with a **Format** filter
  (any, GGUF, MLX): each MLX result shows its quantization, size and whether
  it fits, and only repos mlx-lm can be given are kept. A picked repo is one
  package, the model's folder, downloaded as a resumable job and then loaded
  with mlx-lm. Before the download the model's type is checked against the
  mlx-lm installed here, and a warning says when it has no code for it; a
  load that fails for that reason names it too.
- llama.cpp can be updated from the Local tab: the engines row shows the
  installed build and an **Update** button, which runs the install job. It
  fetches the newest release build, or ends at once when the one here is it;
  a build that does not run leaves the engine as it was, and loaded models
  keep theirs until they are loaded again. No button under a pinned
  `LLAMA_SERVER_BIN` (the docker image).

### Changed

- In the process graph a run's steps hang on a line under the run's block,
  a dot per step, and the dot of a tool call says how the call went:
  blinking while it runs, green once it succeeded, red when it failed. A
  step that is no call (the input, a thought, the output) has a hollow dot.
  The dot was inside a tool call's card, and the line with its dots joined
  the runs to each other, where it said nothing about them; the runs now
  have none (`RunStep` in `components/ProcessGraph.jsx`). The message page
  and a flow's log keep the dot in the card.

- A preview of a version opens by a link with a token; it asked for a
  login and a password (HTTP basic authentication). The link is the
  preview's address with `?preview_token=<token>`: the edge keeps the token
  in a cookie of the preview's host and sends the browser on without it, so
  nothing is typed and the token does not stay in the address bar. **Open
  the preview** opens the link and **Copy the link with the token** copies
  it; a request without the cookie is answered 401 with a line that says
  how the preview opens. The setting is now "Open previews by a link with
  a token only". In the API a version's `preview` has `link` in place of
  `user` and `password`. A preview recorded with a password opens by a link
  with that password as its token, and starting a preview no longer runs a
  container to hash anything (docs/releases.md, "The link of a preview").
- An entry of a task's history (a comment, a result, a run of events) has
  no frame of its own: it runs the card's whole width, with a line across
  the card between it and the next and between the events of one run, and
  its bar and text start where the heading "History" does. A comment and a
  result start with a tinted bar. The tabs of a task's page are as far
  from the card over them as from the tab's card under them (16 px; it was
  8 px over them).
- A preview of a version of the hub opens without the first setup. A
  preview starts on empty data, so every one opened on the first setup (the
  language, the look, a model) and a person looking at one change went
  through it for each version. A preview is now started one of two ways:
  **without the first setup**, the default, where it opens as a hub already
  set up, in the language and look of the hub that started it, or **with
  the first setup**, as a new installation opens. The choice is beside
  **Build version** and on a stopped preview's two start buttons, and a
  running preview's row says which it is. The hub asks the started preview
  through its own `/api/first-run`, so this works for versions built from
  older commits too; a preview with no model to call keeps its first setup
  and the row says why. `POST /api/system/releases` and
  `/api/system/releases/{id}/start` take `first_run` (docs/releases.md, "The
  first setup of a preview").
- On a task's page a file a run changed opens its diff: under the run's
  result, where the list of changed files is, a file shows what the run's
  file tools recorded of it, with the lines added and removed on its chip
  and a button that opens it in the Files tab (a click on the file opened
  the tab at once). The Files tab's open file has two views, File and Diff:
  the diff is every recorded edit of the file by the task's runs and its
  subtasks', each under the agent, the time and the run. A file the tools
  removed is listed with its diff. A file a command changed has no recorded
  diff and says so. `GET /api/tasks/{id}/result` gives each run's `changes`,
  and the new `GET /api/tasks/{id}/file-diff?path=` the edits of one file
  (docs/tasks.md, "The files a run changed").
- A task that waits for a person says what it waits for where tasks are
  listed, and a tool call is answered there: the commands of `run_commands`
  (or the call's tool and arguments), **Approve** and **Deny** in the
  note's bottom right corner, and why it was held when that is about this
  call (a hook's or the classifier's reason, not the tool policy's general
  sentence). On a board's card the note is the card's last band, out to its
  sides and its bottom edge; in the list it is the cell of the "Waiting
  for" column, which was "Wait Approval" and said Yes or No (No for such a
  task); on a phone it is under the row's title. It was shown and answered
  on the task's page alone, and on the board such a card had the state of
  its closed run ("completed") beside the agent. A question the agent asked
  and a run at its money cap are shown the same way and lead to the task's
  page for the answer; an assignment that waits for its start has its two
  buttons in the list as well. The task list is divided by status as the board is by column: a
  group of rows under a band with the column's name and the number of its
  tasks, in the columns' order, a subtask staying under its task. The
  list's table scrolls sideways where it is wider than the page; its last
  columns were cut off. Where the reason a call was held is shown in full
  (the task's page, a chat turn's card), the tool policy's and the approval
  list's general sentence is in the reader's language; it was English in
  every one. A card and a row have the task's name without the
  first lines of its description; a search still looks in the description. Task statuses the lists' badges named in English
  alone (`awaiting_input`, `ready`, `resolved`, `reviewing`, `reviewed`)
  have their Russian and German names.
- On a phone the Tasks page's toolbar stands in the app's top bar, beside
  the page's name; it took a line of the page under it. Every control there
  is a button with an icon: the search opens its field in a small window,
  as on a workspace's Tasks tab, and one button switches between the list
  and the board. The project filter is a block as wide as the screen over
  the tasks: it names the choice, opens the list of projects as a sheet,
  and with a project picked has the way to drop it. On a wide screen the
  toolbar is on the line of the page's name too (it wrapped under it below
  about 1600 px): its buttons keep their icons alone until the screen is
  1800 px wide, as on a workspace. On a phone the list's rows there are as
  wide as the screen. A project's Tasks tab has the search as a button on a
  phone as well.
- A task board keeps its search and its project filter while the browser
  tab is open, per workspace and project: coming back from a task or from
  another page no longer shows every task again. A kept filter that names a
  project the workspace no longer has is dropped.
- "Show subtasks" works in the task list too; it was offered on the board
  alone. With it on, a task's subtasks are rows under it, a step in for
  every level, on the Tasks page and on a workspace's and a project's Tasks
  tabs. As on the board, a search shows the subtasks it finds with the
  button off.
- A project's type, status, workspace, repository and tags are shown at the
  top of its Overview tab and nowhere else; they stood beside the project's
  name on every tab (on a phone partly in the top bar). The Edit button is
  on the Overview tab alone. On a phone the form that changes a project
  takes the whole screen, with its buttons on one line (the one that
  deletes keeps its icon alone), a tab's content starts right under the top
  bar, as a workspace's does, and the Tasks tab's buttons start at the left.
- Opening the dashboard shows one loading and then the page, instead of a
  row of states one after another. A start used to draw, in turn: the
  loader of the sign-in check, the loader of the first-run check in another
  place, the menu around a third loader while the page's code arrived, and
  then the page filling in piece by piece; the Chat page opened by a chat's
  address went on through an empty chat with a nameless agent, the same
  with the workspace's default agent, the same with the chat's own agent,
  and only then the chat. `index.html` now draws a start screen with the
  loader before any script runs (in the theme the person uses, so a dark
  page no longer opens on a white one), and it stays until the page that
  was asked for is drawn with its data: the sign-in and first-run checks,
  the menu's workspaces and model, the optional features, the palette, the
  page's code and its first requests all happen under it, and it fades out
  once nothing holds it (`src/lib/boot.js`; a loader of a page or a card
  mounted meanwhile holds it instead of drawing a second one, and it goes
  after ten seconds whatever is held). Inside the open app the Chat page no
  longer draws what it is still reading as empty: the heading and the agent
  picker keep their place blank until it is known who the chat is with, a
  transcript being read shows the loader, and
  "No conversations yet" and "no agents in this workspace" wait for the
  lists. The loader's styles moved from `src/index.css` to `src/loader.css`,
  which `index.html` links.
- A list that is still being read shows the loader, and says it is empty
  only when the answer holds nothing. Several pages drew "no … yet" (or a
  row of zeros) for the moment before their data arrived: the list of chats
  on the Chat page, Memory ("No memory pools yet" and a count of 0), Teams,
  Loops, Containers ("No agents registered", "0 / 0"), an instance's
  Journal, Context and Logs tabs, a service's Events tab, Models → Usage,
  the Browser page and its sessions, the Catalog, a flow run's History, the
  Vault's records, the Assistant's past conversations, an agent's access
  grants and live-quality rules, a project's release branches, the flow log
  panel, the workspace's tool policy overrides and web domain lists. The
  counters that read 0 meanwhile (instances by state, the tabs of the Agent
  Registry and the Marketplace, the totals on Costs and on model usage) show
  nothing or a dash until the first answer.
- A loader is not shown for its first 0.1 second. What answers faster than
  that is drawn with no loader before it at all, where a loader used to
  blink for a frame or two; a longer wait shows it as before. The loader
  takes its room from the start and is hidden until the moment has passed
  (`.ah-wait` in `src/loader.css`), so nothing moves when it appears. Every
  `PageLoader` does this by itself; the "Loading…" lines and the bare
  spinners that stand in for a card's or a panel's content carry the class
  too. A spinner on a button, which answers a press, shows at once as
  before, and so does the start screen.
  The card a page draws its loader in waits with it: with only the loader
  hidden, that card stood empty for the moment and read as an empty list
  before the list (the Agents page did this).
- A page's tabs mark the open one by its background, not by a line under
  it. One look for every row of tabs (`tabClass` in
  `src/components/tabClass.js`), where each page spelled its own; the two
  halves of a column's header (a flow run's Process and History) lost their
  underline too.
- The Workspaces page is a list of workspaces on the left, as the Chat page
  has its chats, with the picked workspace's page beside it; it was a table
  that led to a page of its own. The address still names the open workspace
  (`/workspaces/<name>`). On a phone the list is a drawer, as the Chat
  page's list of chats is: the leading button of the top bar opens it, and
  the app's menu is opened from its heading.
  First in the list is "All", which is not a workspace: one place for what
  a person has across their workspaces, with four tabs. Tasks is the board
  with every workspace's tasks and a workspace column; Projects, Files and
  Artifacts list every project, every workspace's files (as the Artifacts
  page lists them) and every view the agents built, a group per workspace:
  the workspace's name is a band across the whole width of the page, with
  nothing over it, which stays at the top while its rows scroll under it.
  A file is a tile with its name and the icon of its kind (code, document,
  image, data and so on, `components/files/fileType.js`); its path is the
  tile's tooltip.
  A file opens on its workspace's Files tab when it is in the workspace
  folder, else in its panel on Artifacts; a view opens on its own page.
  Agents, instructions and settings stay on each workspace's page. "All" is
  what `/workspaces` shows beside the list when the address names no
  workspace (`components/workspace/WorkspaceAll.jsx`); the `default`
  workspace is a row like the others.
- On a workspace's page and on "All", the task board's toolbar (search,
  project, subtasks, list or board, new task) stands beside the page's
  title. Under the tabs it took a line or two of its own, so the board
  started lower than every other tab's content. Beside the title its
  buttons keep their icons alone until the screen is 1800 CSS px wide
  (`dense` on `TaskBoard`). On a phone, where the title is in the app's top
  bar, it stays under the tabs.
- On a phone an empty list says so in the middle of the screen, with no
  card around the message. The card a wide screen draws where the list
  would stand was, on a phone, a box around one line at the top of a blank
  screen. One rule for the pages' lists (`.ah-empty` in `src/index.css`,
  and `.ah-empty-cell` for a list that is a table, whose head row is not
  drawn over nothing): agents, teams, loops, flows, projects, sessions,
  messages, plans, automations, widgets, connections, environments,
  guardrails, watchers, MCP servers, services, instances, the marketplace,
  skills, artifacts, tools, the registry, the playground, and the lists of
  chats and workspaces.
- On a phone the task board's toolbar on a workspace's Tasks tab (and on
  "All") is one line: the search is a button that opens a small window
  with the field, where the list filters as the person types (the button
  stays marked while a search is on), and the choice of project is a
  button with the room that frees, which opens the projects as a sheet
  across the screen with the picked one marked, in place of the system's
  own list (`searchInWindow` on `TaskBoard`).
- On a phone a page's tabs are one solid block across the foot of the
  screen, from edge to edge, cut into buttons by vertical lines, each with its icon over its
  name, within the thumb's reach; they were a row under the top bar. As
  many as fit in a line are buttons (five); with more tabs the last is
  "More", which opens the rest as a sheet of blocks, and the open tab is
  always among the buttons. The block lies over the page, which scrolls
  on under it and ends with room for its last line to clear it; the button
  of the page chat stands over it (`PAGE_TABS` and `TabStrip` in
  `components/PageTabs.jsx`, `.ah-page-tabs` in `src/index.css`). A card's
  own tabs (a memory pool's, a widget's) stay where they are.
- On a phone a workspace's page (and "All") names the open tab in the top
  bar, beside the workspace ("Files - system"), with the tab's main button
  there too: upload on Files, save on Instructions, the way to all projects
  on Projects. The heading line a tab drew over its content is not drawn,
  and the content starts right under the bar. The task board keeps its
  toolbar where it was, with as much room over it as under it. The Agents
  tab's heading reads "Agents"; it read "Agents in this workspace".
- A workspace's Projects tab shows its projects on the page itself, as the
  Projects page does; they stood on a card of their own, cards in a card.
- On a narrow screen a workspace's Settings tab offers its sections through
  a button across the whole width that names the open one and opens them
  as a sheet across the screen, by group, with the open section marked; it
  was the system's own select.
- On a phone a swipe from the screen's left edge to the right opens a
  drawer: the page's own first, where it has one (the Chat page's list of
  chats, the Workspaces page's list), and the app's menu on the next swipe;
  on a page with no drawer of its own, the menu at once. From the edge
  only, so a sideways scroll of something on the page is not taken for it
  (`useEdgeSwipe` and `nextDrawer` in `components/phoneNav.js`).
- On a phone the form that makes a task is the whole screen, with its
  buttons at the foot; it was a card over the page.
- On a phone the task board's list view is a row per task: status and key,
  the title, then project, workspace, executor, approval and progress under
  it, with assign and delete beside. It was the wide screen's table of nine
  columns, which ran far past the screen's edge.
- A workspace's page opens without waiting for its list of files, and the
  Files tab shows the loader until the list is in. The list is read off the
  server's event loop (`GET /api/workspaces/{name}/files`): for a workspace
  that holds a repository with its dependencies the walk takes seconds, and
  every other request of the hub waited behind it.
- The Chat page's Artifacts column shows the views, snippets and files one
  after another, each with its text, where it showed a list on the left and
  the selected item on the right. A file or snippet longer than 30 lines
  shows its first 30; the line under them, or the button on the item's name
  line, opens it whole in a window over the page, with the editor, the text
  size and the Files / Diff switch it had beside the list. A file clicked in
  a reply is scrolled to and outlined, and "Open in Code panel" opens the
  snippet's workbench in that window. Two icons in the column's header
  switch back to the list beside the open item; the choice is kept in the
  browser. A phone has no room for the list beside a file, so there the
  column is always this one and has no icons. A flow run's Artifacts tab is
  as it was.
- The Code Reviewer no longer starts by itself. The hub started it when a
  flow, a team or a loop resolved a task, and after an orchestrator's
  follow-up that had not chained it. Now the hub starts no review at all:
  the orchestrator assigns the reviewer after a developer's work that
  changed code (its instructions say so), or a person does. A flow that
  needs a review has the reviewer as one of its nodes. The limit on reviews
  of one task is counted where the reviewer is assigned: a fourth assignment
  in a row is refused with a 409 and blocks the task for a person, where the
  next automatic start did. A passed review ends the count, and a person
  assigning the task starts it over. A reviewer that ends without a verdict
  returns the task to `resolved` in every follow-up mode, and a blocked or
  passed review releases the reviewer's assignment in every mode
  (docs/tasks.md, "The review cycle").

- On a task's History tab the filter (all, comments, results, events) stands
  beside the heading; it was at the card's far edge.
- On the Deploy tab of the system workspace's project the branch a version is
  built from is picked in a narrow field with a search: a row is the branch
  with its commit under it, and the picked branch's commit and message are
  written out under the field. It was one select whose every option was the
  branch, the commit and the whole message in a single line. **Build
  version** is as tall as the field.

- A command an agent runs with `run_shell` gets 120 seconds by default and
  up to 600 when it asks (`timeout`); they were 30 and 120, which neither a
  dependency install nor a whole test suite fits in.
  `AGENTS_HUB_SHELL_MAX_TIMEOUT` moves the ceiling (docs/containers.md).

- The Chat page's message box has no line on how to type under it any more:
  the footer holds the auto mode switch and the context meter, and what the
  agent set going in the background between them. While a turn runs, the
  modes stand alone in the middle over the box, each with what it does under
  the pointer, with no sentence beside them. On a phone the box has no
  footer at all: the context reading joined auto mode under **Settings** in
  the plus button's menu, and a dot on the plus says the context is getting
  tight or is nearly used up.

- The Chat page's transcript fades into the page from the message box's
  upper edge down, so nothing is read beside the box or under it.

- The Chat page on a phone. An answer is the text on the page, edge to edge,
  with no bubble; a prompt keeps its bubble. The message box has no
  placeholder. The plus button's menu is a sheet up from the foot of the
  screen, as wide as the screen and over the box, headed **Session** with a
  cross of its own (on a wide screen the plus itself is a cross while its
  menu is open): three buttons across its top attach a file, a file of the
  workspace or a record of the hub. The windows of the last two are the
  whole screen there (the records' kinds in a strip that scrolls sideways),
  drawn over the app's top bar, and leaving one with nothing picked goes
  back to the sheet. Under the buttons is everything the bar gave up: a
  switch across the sheet for agent, flow or team, then rows for the one
  that answers, the project and the view, each named in full with its list
  opening in the sheet's place at its height (the view's says what Chat and
  Build are). Switching to flows or teams takes the first
  there is, and with none the reason nothing attaches is written over the
  three buttons. The app's top bar is the whole heading there: its first
  button opens the list of chats in the menu's place, then the name of who
  answers by the sign of its kind, then the Process and Artifacts buttons,
  whose panels' headings are as tall as that bar. The list slides in from
  the left and has the menu's button in the same corner of its heading; the
  menu slides in over the list, which stays under it, so the menu's cross is
  a step back to the list; the lists of the pickers
  that remain in a bar open edge to edge. The drawer with the chats is
  headed by the page's title, with the search at its right, and **New chat**
  is at its foot, in the middle.

- On a project's Repository tab **Publish branch** became **Commit to a
  branch** in the card of changed files (see Added), the last commits are a
  list in their card, an entry each, where they were one block of text, and
  **Clone** is shown only for a repository that has no local copy yet, under
  the note that says so: connecting a repository already clones it. **Pull**
  shows once there is a clone.
- A publish from a project with no provider no longer takes the checked-out
  branch for the default one when the project names the branch it follows
  or the clone recorded the remote's default: the branch a commit was just
  made on could not be pushed.

- The task page has four tabs where it had six: **History**, **Subtasks**,
  **Runs** and **Files** (and **Live output** while an agent works). History
  is the old Results and Activity in one list, newest first, with the
  comments, and a filter for comments, results and events. Runs is the old
  Execution and Logs as two readings of one card, **Steps** and **Log**.
  The task's outcome (its rubric, attempt limit, grader and threshold) is set
  and edited in a window; the form used to open inside the outcome card and
  push the rest of the page down.

- The Chat page's conversation list is split into **Recent** (the ten newest
  conversations, ten more with each **Show more**), **Projects** (the
  conversations by project, a group per project) and **Connectors** (a group
  per connector); a group is a row with its name, folded until clicked. It
  used to be every conversation in one list, with the connectors in an
  accordion that took the list's place. A row is the conversation's title,
  in larger type, without the agent's and the project's names under it,
  and the column is 15% wider. The delete button on a row gave way to three
  dots with a menu: **Rename** (in the row), **Move to project** and
  **Delete**. `PATCH /api/chats/{id}` (`title`, `project_id`) does the first
  two for a conversation the page has not loaded, changing that field alone;
  a title set this way is not replaced by the model's. The button no longer
  stays on a row after a click once the pointer has left it. A title too
  long for its row moves along to its end under a pointer that rests on it
  (docs/chat.md, "The conversation list").
- The workspace picker under the logo lists the workspaces by name alone;
  the count of tasks under each name is gone.
- A row of tabs has no line under it on any page: the open tab's underline
  is the only rule, and what the tab shows starts a gap below the row. The
  line used to run the page's width with the content flush against it. The
  same goes for the tabs inside a card or a window (a memory pool, a widget,
  the n8n import).
- The button that attaches to a message is a plus, in every box a message is
  written in. On a phone the Chat page's **Auto** switch is a row of its
  menu, under **Settings**, where any further switch of the box will go; it
  used to stand under the box. The plus stays usable there while a turn
  runs, with only what attaches closed.
- The Chat page's microphone is dictation: a click and a second click (or
  the button or Space held), and what was said is put into the message as
  text, to be read over and sent. It used to send what was said the moment
  the button was let go, with little to show that it was listening. While it
  listens the box shows **Recording** with the time, a level meter and
  **Cancel**, and the microphone is a red stop button. A second button, in
  Send's place while the box is empty, opens the voice assistant. On a wide
  screen it opens in the Chat page itself, as a spoken conversation: the
  assistant's live mark stands where the agent's heading is, the examples
  are gone, and it listens from the start. From the first line on the box is
  at the foot and the conversation with the assistant is written out above
  it, the mark at its end. Opened in a conversation already begun it leaves
  that conversation on the page and answers in it: only its mark stands
  over the box, and what is said or written is a turn of that conversation
  with the Assistant as its agent (a handoff by the person, as `@assistant`
  is), written there and read aloud, with no conversation of the
  assistant's own made; the cross gives the chat back to what it talked to
  before, and the wake phrase said over such a conversation calls the
  assistant into it instead of opening its page. `POST /api/assistant/speak`
  reads such a turn to the person who gave it. A conversation with the Assistant has no badge of its
  own in the list of chats any more, and has the row menu of any chat:
  rename (`PATCH /api/chats/{id}` with `title`, kept with the conversation)
  and delete (`DELETE /api/chats/{id}`: a past one is deleted, the live one
  dropped; 409 `busy` while a turn runs), where both were 409 `read_only`. The box writes to the assistant
  meanwhile, with
  the plus button's files and hub records; its microphone is a switch for
  the listening, Stop stands beside it while the assistant works, a cross in
  the button's place goes back to the chat, and what goes wrong is said
  under the box's line. The assistant shows no button or switch of its own
  there, and the wake phrase listener of the other pages stands down
  meanwhile. A phone does the same in the page: in an empty conversation
  the box stays at the foot and the mark stands in the middle above it; in a
  conversation already begun the assistant is called into it, a smaller mark
  over the box, with auto mode and the context meter in the plus button's
  menu. The mark comes in
  softly, and when the assistant is sent away it stops listening and
  speaking at once while the mark goes back to rest and fades. The
  assistant's own buttons stand in the box's line, before the microphone,
  while it is open (on a phone in a line over the box, one at each end with
  the mark between them): auto mode for its own conversation, its settings, and the sound (the
  settings come up from the foot as a sheet with a cross of its own), and
  the box's line has the microphone, Stop
  and the cross (Send once something is written). *Voice only* there takes the box away: that line then
  holds them all, at the foot, the mark still in the middle of it.
  Calling the assistant moves nothing: the mark comes over the foot of the
  conversation, and the transcript has more room to scroll into, so its end
  can be brought clear of the mark and a new answer stops over it. Under the
  box, on a wide screen, the line on how to type is back between the auto
  mode switch and the context meter; the line that says the microphone is
  listening no longer pushes the conversation up. *Push to talk* there (new, kept in the
  browser as `pushToTalk`) closes the open microphone and makes the box's
  microphone a larger button that is pressed to speak; over a begun
  conversation, and before anything was said, it stands in the mark's
  place, and the mark is back there while the assistant works or speaks.
  What goes wrong is said under the mark, not by the box. *No sound* is no
  longer a setting, there or on the Assistant page: it is the sound button
  beside the settings. **Open
  the Assistant** on a conversation with the Assistant (it read
  **Open on the Assistant page**) opens it the same way (docs/chat.md,
  "Voice").
- On the Assistant page the three ways of listening (hold, conversation,
  wake phrase) are chosen in the settings, under **How it listens**, with
  the chosen way's explanation; they used to be a switch under the button.
  On a phone the settings open as a sheet under the top bar, as wide as the
  screen, and the button that listens is at the foot of the page, over the
  text field when there is one, with no line under it on how to use it, and
  the hint names no Space there. The hints ask for anything at all, not for
  something about the workspaces. A note that a voice model is not added
  stays while the page says that nothing was heard (it used to give way to
  it); on a phone it stands under the hint, and what went wrong is hung
  over the button, where it moves nothing. The chosen way's explanation
  keeps the room of the longest, so the settings do not change height with
  the choice.
- On a phone the Session sheet of the Chat page's plus button rises from
  the foot of the screen as it opens.
  Its text field is the Chat page's message box (the same frame, text size
  and round Send button, growing with the text), amber-framed in auto mode.
  It has the same plus button: files and hub records go with a written
  message (`attachments` in the body of `POST /api/assistant`, taken as a
  chat turn takes them), and the transcript names them under the line.
- In the Chat page's list a project's row has a button, shown as the pointer
  comes to the row, that starts a new chat in that project. Every project
  of the workspace has a row there, one with no chats yet too (it used to
  be left out), so its first chat can be started from the list.
- A message that hands the chat to an agent with `@agent` (or addresses a
  team's member) is sent as it was written, the mention in it; the mention
  used to be cut out of the message.
- An empty conversation on the Chat page has the message box in the middle
  of the page, who the message goes to above it and the example requests
  under it; it used to stand at the foot under them. A phone keeps it at
  the foot.
- On the Assistant page a note that a voice model is not added is in the
  warning's colour, not the pale gray of a remark.
- On a task's Live output tab the box that talks to the running agent is a
  strip across the foot of the card, under a line: it runs to the card's
  sides and bottom edge. It used to be a framed box inside the card's
  padding.
- Code in the Files tab of a workspace, a project and a task is shown the
  same way: a highlighted code block with numbered lines that fills the
  preview with nothing around it. A workspace's and a task's Files tab
  showed code as plain text, and a project's coloured only the languages the
  chat needed first; Go, Rust, Java, Kotlin, C, C++, C#, Scala, Dart, Ruby,
  Swift, Lua, R, Perl, PowerShell, XML, TOML, INI, Dockerfile and diffs have
  grammars now (docs/workspaces.md, "Reading a file"). A `Dockerfile` is
  read as one, not as shell.
- A code file open in the chat's Artifacts panel fills the panel the same
  way, with nothing around the block. It used to sit in the panel's padding
  with rounded corners.
- Deleting a workspace moved from a button in the page's header to the last
  section of its Settings tab, **Delete**.
- The agent roles of a workspace's Settings tab run to their card's sides
  and its bottom edge, with no frame of their own inside it.
- A task's Results and Files tabs fill their card: the results and the file
  browser run to the card's sides and its bottom edge under one line, with no
  frame of their own inside it; the heading above keeps the card's padding.
- An agent writes to more than one pool: an additional pool whose description
  says what to save there takes writes, with `pool` (its name) on `remember`,
  `forget`, `record_episode` and `link`, and the prompt names it with that
  description. A pool without a description stays read only, and a binding
  marked read only stays read only whatever the description says. The
  description is editable on the Memory page (`PATCH /api/shared-memory/{id}`),
  and the read only checkbox is in the Memory page's assign window too, which
  used to drop the mark on save.
- The agent's "Write memory" switch (Memory tab) turns every memory write off,
  for every pool and personal memory too (`memory_write` on the agent record,
  `POST /api/agents/{id}/memory-write`). It used to remove only the legacy
  `write_memory` tool, so an agent with a pool kept `remember` and the other
  write tools. The tab shows it whenever the agent has a pool to write to,
  personal memory alone included.
- The "local" memory type is removed: it never reached the prompt or the
  tools. A record that holds it reads as none.
- On the agent's Memory tab the memory type and the primary pool sit side by
  side with compact selectors and their hints behind an info icon, Save and
  Erase are small buttons on the right, and the three memory switches share
  one row. The pool shown under them has a tab for every kind of memory
  (blocks, slots, notes, journal, episodes, graph, files), read only; it used
  to list a `files` field the pool route never sends, so it always looked
  empty.
- The test suite reads its own empty `.env` (`AGENTS_HUB_ENV_FILE` in
  tests/conftest.py), so a developer `.env` on multi mode or with a blob URL
  no longer turns route tests into 403s or sends blobs to S3.
- Personal memory is set on the Memory page, on a Personal memory tab of its
  own, for the workspace picked in the header: the workspace switch and one
  switch per agent, as before. It is no longer a section of the workspace's
  Settings tab. The agent card's "off in this workspace" link and the note in
  the Settings menu open the tab (`/memory?tab=personal&workspace=<name>`).
- An agent container's state calls, model calls and wait for mail go to the
  worker that started it (the hub where no worker runs); the API backend only
  gets its live events. An idle carrier makes a heartbeat every 15 seconds
  (which also brings back its settings and a stop asked of it) and one 25
  second wait for mail, instead of reading its row and its mailbox every few
  seconds; mail of a conversation it is still answering no longer wakes it
  in a loop.
- Connector tools of an agent container (trackers, Google, Microsoft, Notion,
  Confluence, databases, channels) run on the worker that started it (the
  backend where no worker runs), which can read the connectors' secrets; the
  container sees them masked (runtime/tool_host.py).
- An agent container holds no provider key, browser token or tracing key:
  model calls, web searches (Brave, Exa, Tavily, or a model provider's
  search) and the browser service (its own workspace's sessions only, with a
  policy no looser than the workspace's) go through the hub
  (common/llm_gateway.py), which puts the agent's, the custom provider's,
  the workspace's or the hub's key in and streams the answer back. The
  drivers are unchanged; their requests to provider hosts are redirected in
  the container. Every tool's store calls go to the hub as well, the
  connectors', evals', views', projects', memory's and skills' included, and
  an operator's own agents build in a container. The service's own agents
  always run locally. The agents image no longer carries `.env` backups.
- In docker mode an agent runs entirely in its own container with no
  database: task runs, every instance (one instance, one container), and team,
  flow, loop and scenario runs. Its store calls go to the hub with its run
  token (`POST /api/run-state/call`, common/remote_state.py), each checked
  against the token's workspace; the container gets no database or broker
  URL, no database password, no secrets key and no state mount (its log
  folders only). Docker mode therefore works on Postgres and on Docker Desktop
  too, where every run used to stay local. Containers reach the API at
  `http://agents-hub-api:8000` in the compose stack (each backend replica joins
  the `agents-hub` network under that alias), at the host gateway from a hub
  on the host, or at `AGENTS_HUB_CONTAINER_HUB_URL`. Instances get the
  hardened profile runs had (limits, read-only root, no capabilities), and a
  restart starts a new container instead of `docker restart`. Local mode is
  unchanged: a process next to the hub or on a worker that opens the database
  itself (docs/containers.md, "No database in a container").
- A runner the hub made for a personal workspace, or for an environment that
  is not its workspace's default, is kept only for when it is used: its
  minimum counts as 0, its instances stop once idle (`idle_stop_seconds`,
  600 by default) and, with none left and no use for that long, the runner
  itself is removed; the next chat turn there makes it again. In `multi`
  mode every user who had chatted in their personal workspace used to keep a
  process of about 150 MB for good. The workspace's own runner keeps its
  minimum (docs/services.md).
- The dashboard and the docs call an instance a service started an
  instance, not a replica: `instance of <service>`, "Min instances", "Max
  instances", "Parallel per instance". A copy of the backend process is a
  "backend copy" (Cluster page, health checks). The API keeps its names
  (`replicas_min`, `replicas_max`, `/api/services/{id}/replicas`).

- With workers (the backend in the `api` role) no agent runs on the backend:
  resident instances and service replicas, the runners chat turns go to, are
  launches of kind `instance` on the run queue, spawned by a worker on its
  own host (carrier `queued` until then). A worker starts them before its
  one-shot runs and outside their concurrency slots; a stop or restart
  reaches a carrier on another host through the instance row, and a restart
  waits for the old carrier to go (docs/workers.md, "Instances on workers").
  Carriers that ran on the backend move to the workers on its next restart.

- In a chat the agent's avatar shows the thinking mark while it is just
  working, instead of the orbits.
- The first run's voice screen lets an OpenAI voice pick its speech model:
  `gpt-4o-mini-tts` (default), `tts-1` (fastest) or `tts-1-hd`; the voices
  offered follow the model (`setup_step voice_cloud` takes `model` too).
- The assistant opened from the first run, or from the welcome window by
  voice, starts in the Hold mode, not Conversation.
- A first-run screen answered "not now" (the voice, web search, the demo) is
  skipped in the guided setup that follows, so the assistant does not offer
  it again. The Setup tab's restart button is now **Bring back skipped
  steps**, shown only when something is skipped or marked, with a hint.
- The guided setup can be closed with steps still open: **Close setup** on
  the Setup tab and a cross on the header's pill. Closing (and finishing)
  waits for the required steps, a model and the default model;
  `setup_guide` refuses `finish` and `dismiss` before that, and the guide
  reports it as `can_close`.
- The first run's assistant field swaps its buttons as the chat does: the
  microphone while the field is empty, Send once something is typed.

### Removed

- An agent's direct HTTP port. A published instance is reached through the
  hub's public address only (`/api/external/{token}/messages`): the port
  answered into the same mailbox with less (no stream, rate limit or
  connection history), an unpublished instance's port had no authentication
  at all, and it could not follow a carrier onto a worker. Gone: the
  carrier's own server (`runtime/http_server.py`), `direct_port` on
  `POST /api/instances`, the instance's `http_port`, `http_host_port` and
  `http_url`, the `-p` and `EXPOSE` of agent containers, and the agent's
  `http_expose`, `http_port`, `http_host_port` and `node_type` (a definition
  that still has them loads and ignores them). With it the Containers page's
  Preview of an agent container and the preview ticket kind `container`;
  projects and deployments keep theirs.
- The sketch a project's Architecture view showed before anyone built it.
  The hub put it together on every read from the project's settings and a
  look at its folder (a framework found by a word in a file, a data store by
  a word in `requirements.txt`, the top-level folders as modules), nobody
  had asked for it, and it read as the project's architecture to the person
  and to every agent: `get_project_graph` returned it as the structure "the
  user laid out", the Task Manager planned from it, and the Architect Agent
  got it as "detected components" to keep. A view nobody built is now empty
  everywhere: on the canvas (no `Auto` badge, Reset leaves it empty), in
  `GET /api/projects/{id}/graph` (`nodes: []`, `source: "auto"`), in
  `get_project_graph` ("No architecture graph has been built for this
  project yet") and in the Architect's prompt, which keeps the directory
  tree and the heads of the key files. A generation that returns no graph no
  longer saves the sketch over what was there: `POST .../graph/generate`
  answers 502, the stream sends an `error` event, and the saved graph stays
  as it was. A sketch such a failure saved earlier (`source: "auto"`) reads
  as empty.

### Fixed

- The Model tab of an agent said "saved" in red in every language but
  English: the message was colored by whether its text held the word
  "saved". It is green for what went through and red for what was refused.
  **Save** there is offered only when the form differs from what is saved,
  with "Unsaved changes" beside it, and its label is translated (it read
  "Save" in every language). Removing a stored key said nothing: the tab
  called a setter the page did not give it.

- A command of a run in an agent container starts in the folder the run
  works in. Every `run_shell` and `run_commands` call of a project's or a
  coding task's run in docker mode ended `[Errno 2] No such file or
  directory: '<the hub's path of the workspace>'` before the command
  started, so a developer's checks did not run and a reviewer blocked the
  task for a check that "did not start". The tool asked the hub for the
  workspace's folder by name and got the hub's path, which the container
  has only when the workspace folder itself is its mount; a project's run
  has the project folder at `/workspace` and a coding task its own copy of
  the repository. The command now runs in the mount, where the run's file
  tools work (`common.remote_state.run_folder`). The agent image holds a
  copy of the code: rebuild the base image on the Containers page for runs
  to get the fix.

- A task's commit did not reach the project's repository while that
  repository had the task's branch checked out: git moves no branch under a
  checkout, so the commit stayed in the task's own copy, the Repository tab
  and the list of branches a version is built from showed the commit before
  it, and nothing said so. The checkout now moves forward with the branch
  (`merge --ff-only`). When git refuses, because a file the commit changes
  was edited there, the task's history says that the project does not have
  the commit and gives git's reason, and the next commit brings both.
- A task's changed files listed git's own files and caches: after a run
  that committed, the result and the Files tab had `.git/index`,
  `.git/HEAD`, `.git/objects/…` beside the one file the agent edited, and
  after one that started Python, `__pycache__/*.pyc`. The list is of files
  written since the run started, and those are written too. Version
  control's folders, caches, installed packages and compiled Python are no
  longer listed, at any depth, and results saved before this leave them out
  when read. The scan no longer walks into those folders (a `node_modules`
  was read file by file).
- An agent in a container could not read a project's graph: a chat or a task
  scoped to a project ended at the first `get_project_graph` call with "the
  database opened in an agent process that has no database". The graph store
  read the database itself; its read and the removal of a deleted project's
  graphs now go to the hub (projects/graph_store.py). The tool is given only
  in a project's run, so the sweep that calls every catalog tool from such a
  process never reached it. The agents image holds the code, so it has to be
  rebuilt for containers to get this.
- A task in auto mode whose run is in a container left no record of the
  commands auto mode let through. The run has no database, the approval row
  was written straight into it, and each such command ended as a warning
  with a stack in the run's log and no row on the task (the command itself
  ran). The row is now written by the hub (`record_approved` in
  common/auto_mode.py).

- A check in a long `run_commands` result is no longer lost to the record.
  A result past the size a run keeps whole is replaced by its start and its
  end, and a command whose section fell into the cut had no exit code left
  for the grader or the reviewer to read. The result now opens with every
  command's exit code, a line each, and the record is read from that list
  where a section is gone.

- On the Deploy tab of the system workspace's project the reason no version
  can be made primary is said in the page's language. The server's English
  sentence stood after the translated opening ("...но сделать основной
  нельзя: The hub runs as a process on the host..."). The status now names
  the reason by a word too (`switch_blocked_code`, `switch_blocked_params`),
  and the page has a sentence for each; one it has no sentence for still
  comes as the server wrote it.

- The hub no longer runs a repository's hooks or the file system monitor of
  its config when it works on a project's repository, and git gets none of
  the hub's secrets in its environment. A repository in a workspace is
  written by agents, and the hub runs git there as itself, on its host and
  outside any approval: a hook an agent left in `.git/hooks` ran with the
  hub's environment at the next commit, pull, switch or merge made from the
  page, in docker mode too, where the agent's own commands are fenced in.
  Every such git call now carries `core.hooksPath=/dev/null` and
  `core.fsmonitor=false` (connectors/git/git_ops.py; the system copy's and a
  version build's too), so a project's own hooks do not run for what the hub
  does. An agent's file tools refuse to write, move or delete inside a
  repository's `.git` folder. What remains: an agent with a shell in `local`
  mode can still edit `.git/config`, and other settings there name programs
  as well (filters, a credential helper, an ssh command); docker mode for
  such a workspace is the fence (docs/containers.md).

- A file changed by an agent in a chat that belongs to a project opens in
  the chat's Artifacts panel again (its text, its card in Files mode, its
  editor). The turn names the file from the project's folder, where the
  agent works, and the panel asked the workspace for that path, which the
  workspace does not have: every such file read "File not found". The panel
  now asks for the file as its own link names it, by its id in the
  workspace's files (chat/artifactFile.js), so the turns already in a
  conversation open too.
- A project's repository is inside the project folder, in a folder named
  after the repository: `<project folder>/<repository name>`
  (`workspace.project_repo_path`). An agent works in the project folder, and
  a repository beside it was out of its sight: the system workspace kept its
  copy at `system/repo`, so a task of **Agents Hub (copy)** ran in an empty
  folder and wrote new files there instead of changing the code; clone-repo
  with no local path did the same in any workspace. The copy now lives at
  `system/Agents_Hub_copy/<repository name>`, connect, import and clone all
  name the folder after the repository instead of `repo`, and at startup a
  repository found outside its project folder is moved in with its history
  and branches, the system copy included. The Files tab shows the project
  folder and nothing beside it; it deletes files of the repository but not
  the checkout as a whole. `system_repo_sync` and `GET /api/system` report
  the copy's folder as `workspace_path`.
- An agent no longer takes a project folder that holds a repository for an
  empty one. With the repository one folder down, a coding agent's first two
  calls both came back empty and it wrote a README beside the code:
  `search_text` over `**/*.{py,js,ts,md}` matched no file, because braces in
  a glob were read as plain characters, and `list_files('*')` dropped
  folders. Braces are alternatives now; a listing without `**` also returns
  the folders it matches (`dirs`, each ending in `/`); `search_text` reports
  `files_searched`; and a glob that matches nothing answers with what the
  working folder holds. The note a worker's task run starts with names the
  repository's folder inside the working folder
  (`tasks.context.project_repo_note`).
- On a project's Repository tab the result of a pull, a clone or a connect
  stays in the card: the reload that follows used to clear it at once, so a
  pull that went through said nothing. A failure there is red whatever its
  wording; it used to be red only when the text held "fail" or "error".
- `apply_unified_diff` reads the `*** Begin Patch` format (`*** Update File:`,
  `*** Add File:`, `*** Delete File:`, `*** Move to:`, `@@` anchors). The
  OpenAI models write it by habit, and every such edit came back "No file
  patches found in diff", so a coding agent fell back to rewriting files
  through the shell. A unified diff whose line numbers are wrong is now
  placed by its content, trailing whitespace in a context line is not a
  mismatch, a rename is applied, and a patch that does not fit says which
  hunk and which line it could not find. A patch that changes nothing is
  refused instead of reported as applied.
- A task that parks for a tool approval is no longer announced as completed.
  The parked run's record closes like a finished one, and "Task completed"
  went to the bell at every stop; the record now carries `parked`
  (`awaiting_approval` or `awaiting_input`) and the notification is skipped.
- A stopped task is not in the board's **Resolved** column: it has a
  **Stopped** column, shown while a task is in it.
- An instance in docker mode on Postgres started and went out again and
  again. Its container gets no database URL and is not on the database's
  network, so its process opened an SQLite file in the state mount: the ready
  mark and heartbeat never reached the hub, which took the carrier for dead
  and restarted it. On Postgres the processes that open the database
  (instances, task runs, teams, flows, loops) now run on the hub, as on
  Docker Desktop; shell and code still go into containers
  (`managers.container_manager.db_shared_with_containers`).
- The instance page: a runner's agent is picked with the Chat page's picker,
  in the message box's own line (its panel opens upward), instead of a plain
  select beside the box; the view switch sits in the tab row, so the
  conversation starts right under the tabs.

- The agents base image on a server. The Containers page, and Settings,
  called `http://localhost:8000` directly, which on a server is the visitor's
  own machine, so every request there failed with "Network Error"; they use
  the dashboard's own address now (the agent creator's stream too). The
  base image is made in the background (`GET /api/containers/build-base`
  follows it, the page shows the log as it comes): a hub running from the
  release images pulls the published `agents-hub-agents` image of its version
  and tags it `agents-hub/base:latest` (`AGENTS_HUB_AGENTS_IMAGE` names a
  mirror), a checkout builds it. The backend image carries buildx, so that
  build skips the stages it does not need instead of going through the legacy
  builder past its time limit. A runner or instance that finds no
  `agents-hub/base` says how to get it instead of Docker Hub's "pull access
  denied".

- The first assistant turn on a fresh runner replica no longer pays 15 to 35
  seconds of imports (the agent stack, litellm's model map): the replica
  imports them once it is ready.
- A cloud speech model that hangs gives up after 15 seconds
  (`AGENTS_HUB_SPEAK_TIMEOUT`) and the page reads with the browser's voice,
  instead of every later sentence waiting behind it.

## [0.12.0] - 2026-10-14

### Added

- **Hub link** (docs/hub-link.md): a hub attaches to another one, usually a
  shared hub in multi-user mode, with a personal key (Settings → System →
  Remote hub, `ah hub link`). The remote's models become the custom backend
  `hub-remote` and its agents MCP tools (`hub-remote` in the default
  workspace); finished runs, conversations and personal notes are mirrored
  there one way through an outbox, and never read back. Mirrored chats are
  read-only copies badged with the node's name.
- **Nodes** (docs/hub-link.md, "Nodes"): a linked hub can serve the remote
  one as a node, lending its local models (the custom backend `node-<slug>`
  there) and its sandbox (the provider `node:<id>`, pickable per
  environment). The node dials out and long-polls for work; nothing listens
  on it. Nodes page under Integrations, `ah hub nodes`.
- **Node pool** (docs/hub-link.md, "The pool"): every node's models are also
  one backend, `nodes`, and their sandboxes one provider, `nodes`; each
  request goes to the least busy node that may take it, a node runs no more
  at once than its capacity, and a node that does not pick a request up
  loses it to the next. Parallel flow branches, delegated subtasks and eval
  cases spread over the nodes on their own; the tool `map_on_nodes` runs one
  instruction over up to 200 items in parallel. `ah hub nodes pool`.
- **Node trust and data classes** (docs/hub-link.md, "Trust and data
  classes"): an administrator marks a node `untrusted` or `trusted`
  (`attested` is reserved for remote attestation); a workspace is `public`,
  `internal` (default) or `confidential`, and an agent may be stricter.
  Internal work goes only to trusted nodes, confidential work to no node.
  `ah hub nodes set`.
- **Seven more industry kits**, ten in all (docs/kits.md): `sales`
  (Prospector, Outreach), `marketing` (Strategist, Writer, Editor),
  `engineering` (Triager, Issue keeper, Release notes), `legal` (contract
  review: Reviewer, Drafter, Obligations), `helpdesk` (internal IT and HR:
  Librarian, Desk), `meetings` (Notetaker, Follow-up) and `intel`
  (competitive intelligence: Scout, Analyst). Each has outcome rubrics, a
  shared memory pool and one paused scheduled job. Jobs that read untrusted
  text and jobs that send are split across two agents, so no kit agent forms
  the lethal trifecta.
- **Agent templates** (docs/agent-templates.md): the create wizard starts
  from one of twelve ready agents (SRE agent, AI teammate, GitHub issue
  agent, data agent, invoice agent, contract review and more), each with a
  prompt, a safe tool set and a default outcome rubric, adjustable before
  creating. `GET /api/agent-templates`, `POST /api/agent-templates/{id}/create`.
- **Flow templates** (docs/flow-templates.md): Create flow offers a blank
  canvas or one of twelve ready flows of system agents, each step with its
  task written. `GET /api/flow-templates`, `POST /api/flow-templates/{id}/create`.
- **Example requests in empty chats**: an agent's `examples.yaml` (en, ru,
  de), else its parent's along `extends`, else the "Good fits" bullets of
  its usage text, shown under the agent as buttons that fill the message
  box. A flow shows its own examples (a template's, or set in Flow
  settings), else its first agent's. `GET /api/agents/{id}/examples`,
  `GET /api/flows/{id}/examples`.
- **n8n** (docs/connectors.md, docs/flows.md, "n8n workflows"): a connector
  with the base URL of your n8n, an API key to list workflows and webhook
  Header Auth. The flow node `run_n8n` starts a workflow through its Webhook
  or Chat trigger, by workflow id or trigger path (never a URL), waits and
  writes the answer into its output key. **Import from n8n** on the Flows
  page takes a workflow from your n8n or pasted JSON and either runs it as
  one `run_n8n` node or converts every step into an Agent node with its task
  written, a two way IF becoming a `state_branch` condition; a report lists
  what did not carry over, and credentials never travel.
  `GET /api/flows/n8n/workflows`, `POST /api/flows/import/n8n`.
- **Chat continues Assistant conversations**: one opens with the Assistant
  picked, and a message sent there goes through `/api/assistant`, a past
  conversation becoming the live one; replies carry their run and context
  fill. **Voice messages**: while the box is empty a microphone holds the
  Send button's place. `GET /api/assistant/voice` names the voice models
  without moving the live conversation.
- **Costs, Runs tab** (docs/costs.md, "Runs"): every run the totals count,
  with its agent, model, tokens and estimated cost, under the same scope and
  dates, sortable, loaded in batches; the run page shows the same estimate.
  `GET /api/costs/runs`.
- Settings → System → **Isolation** shows the workspace selected in the
  header with the perimeter switch and the data class, as on its own
  Isolation tab.
- The Runs page has a sortable model column; Web logs sort by any column and
  load more, up to 2000 at a time; the Marketplace searches kits.

### Changed

- **Flows: the run page apart from the editor.** `/flows/:id` runs a flow
  and shows its runs, `/flows/:id/edit` is the editor. The palette has one
  abstract Agent node, the agent picked in the inspector; a node with no
  agent chosen saves and loads but fails the preflight.
- The ready local set uses a chat model already on the runtime before
  downloading one, and downloads a voice for the interface language (Kokoro
  for English, Piper for Russian or German); its card names what each step
  found and what it lacks.
- One project card on the Projects page and the workspace page; toasts sit
  top right above every layer; deleting a loop asks first.

### Fixed

- OpenAI's chat completions get `max_completion_tokens`, which its reasoning
  models require instead of `max_tokens`; local servers and gateways keep
  `max_tokens`.
- Speech recognition no longer writes what Whisper makes up for silence: the
  worker runs Whisper with its voice activity filter, subtitle credits and
  sign-offs are dropped from transcripts, and a recording whose level never
  rose to a voice is not sent.
- A Costs "to" date includes that whole day, and a run whose model has no
  catalog price shows "no price" instead of $0.
- Installing a kit into a workspace other than the default one now renames
  a `+item` / `-item` list delta that names one of the kit's own agents
  (`handoffs: [-@verifier, +marketing_editor]`), keeping its sign; before,
  the added sibling kept its bare id and pointed at an agent that did not
  exist in that workspace.

### Upgrade notes

- Migration 0042 adds the tables `node_jobs` and `node_job_chunks` (the
  mailbox between a hub and its nodes). Applied on start, as usual.

## [0.11.0] - 2026-10-10

### Added

- **`tests_pass` grader**: the first eval grader that reads the files a run
  left behind rather than its text or its tool trail. It runs a test command
  (`python -m pytest -q` by default; `command`, `timeout` and `image` are
  its parameters) in a copy of the case's working directory through the
  sandbox provider with no network, and scores the share of tests that
  passed (pytest, jest and TAP summaries are read; otherwise the exit code
  decides), keeping the output's tail on the result. It is what makes two
  coding agents, an imported Claude Code and the hub's own, comparable on
  one eval set. `grade`/`grade_all` take `work_dir`; a batch run finds the
  folder again with `evals.snapshot.locate_isolation_dir`.
- **Docker mode for imported agents.** An imported agent whose manifest ships
  a Dockerfile (Claude Code, Codex, the bundled examples) can be run by the
  hub itself instead of behind a URL you start by hand: the hub builds the
  image from the clone and starts one container per workspace, mounting that
  workspace's folder at its own host path (never the root of all workspaces),
  plus the workspace's eval folder when `AGENTS_HUB_EVAL_ROOT` keeps those
  elsewhere, so the path the hub sends with every run, chat or eval case
  alike, is a directory the agent can edit. Only the manifest's declared
  environment crosses into the container; the port is published on
  `127.0.0.1` and read back from the daemon. The choice, the image and the
  containers are on the agent's page under *Where it runs*; the readiness
  report follows the mode. New: `agents/importer/docker_runtime.py`,
  `GET|POST /api/agent-import/{id}/docker[/mode|/build|/start|/stop]`,
  `AGENTS_HUB_EVAL_ROOT` (`evals.snapshot.eval_root`), and the Claude Code
  and Codex adapters default their working directory to
  `AGENTS_HUB_WORKSPACE` when the hub started them.
- **First run in the browser** for a single operator: a new install opens on
  a setup screen of its own instead of the app, one decision per screen (the
  language, light or dark, a model, the default model, the assistant's
  voice, web search, personal memory, the demo), then a summary with the way
  in. Only the model is required and the whole of it cannot be skipped; the
  step is kept on the hub, so a reload goes on where it stopped, and once
  finished it does not come back (Settings, First setup, runs it again). An
  install already in use is never stopped by it; `multi` mode keeps the
  login screen and the welcome window. `GET/POST /api/first-run`,
  `/api/first-run/context`, `/options`, `/op` (docs/installation.md, "The
  first run in the browser").
- The first run's voice screen sets up the voice and **meets the assistant**:
  it says hello out loud (a real turn, so the model, the speech model and
  the transcription model are checked together), the person answers by
  voice and hears the reply. From there every screen carries the assistant
  (`first_run_screen` on the turn puts the screen in its prompt), and the
  last screen hands over to it, by voice when it was heard.
- **A voice per language**: the speech model takes `languages`, a model and
  voice per language code; an answer is read with the voice of the language
  it is in, told from its text, and keeps that one voice to its end, a quote
  in another language included (`/speak`, voice samples,
  `synthesize_speech`, the browser's own voice). A cloud voice gets a voice
  per page language in the first run; the local voice and the ready local set
  add a Piper voice for each language their voice does not speak. The Models
  page, Special tab, edits the rows and keeps them on save; a change of
  provider drops them (docs/assistant.md, "A voice per language").
- Qwen3-TTS as a voice cloning engine of the model runtime (Apple silicon,
  through mlx-audio): a `mlx-community/Qwen3-TTS-*-Base` checkpoint reads
  text in a recorded voice from the sample alone, ten languages, Russian
  among them; two presets on the Local tab, the search finds the rest.
- The workspace's speech model takes a **temperature** for the runtime's
  cloning models (Chatterbox, Chatterbox MLX, Qwen3-TTS): lower reads
  steadier. The field shows only for a model that takes it; the runtime's
  `/models` lists each model's `options`, and `/v1/audio/speech` passes
  `temperature` through to the engine.

### Changed

- **The model layer and the agent loop are the hub's own.** `langchain-openai`
  and `langchain-anthropic` are replaced by `providers/openai_driver.py` and
  `providers/anthropic_driver.py`, two `langchain_core` chat models on the
  official SDKs; LangChain's `AgentExecutor` is replaced by
  `agents/loop_executor.py` with the same contract and the same callback
  events. What changes for a run: a local server's separate
  `reasoning_content` shows in the chat on full answers and in the stream
  alike; gpt-5.x at reasoning level off gets its temperature; usage on
  streamed OpenAI calls is asked for by the address the request goes to, so
  an empty `OPENAI_BASE_URL` in the environment no longer prices them as
  free; Anthropic's context editing reports what it cleared on streamed calls
  too. The `langchain` monolith, `langchain-community` and `tiktoken` leave
  the requirements; `langchain-core` moves to the 1.x line (with
  `langchain-google-genai` 4, `langchain-ollama` 1 and
  `langchain-mcp-adapters` 0.3), which closes the last two accepted
  advisories in `scripts/ci/audit_ignore.txt`. The code runs on
  `langchain-core` 0.3 as well, so an environment not yet reinstalled from
  `requirements.lock` keeps working.
- Chatterbox and Qwen3-TTS read a paragraph in one go (up to 400 and 600
  characters) instead of a few sentences at a time, so the pace and the
  intonation hold through it; a blank line still starts a new piece.
- The Recorded voices card names the model on a Try button when an engine
  has several models (chatterbox-4bit-mlx and chatterbox-8bit-mlx).
- The prompt cache moved from a card on the Local tab to a tab of its own
  on the Models page (`/models?tab=cache`).

- `web_search` can run through the model providers' own search: `anthropic`
  and `openai` are search providers that use the Messages API and Responses
  API server-side search tools on the key the Models page holds, so no
  separate search service or key is needed. With no provider set the hub picks
  a model provider whose key is configured (the default provider first); the
  Settings card, `ah setup`, the setup guide and the assistant's settings
  lookup say which one a search uses. `WEB_SEARCH_MODEL` names the small model
  that drives such a search.
- Image models in the hub runtime, on Apple silicon: Qwen-Image through
  mflux (engine `mflux`, kind `image`), served on `POST /v1/images/generations`
  and `/v1/images/edits` in OpenAI's shape and picked for a workspace's
  Images purpose as provider "Hub runtime", so `generate_image` draws
  locally. A Qwen-Image folder is detected from its four folders, downloaded
  as a package from the Images preset (`mlx-community/Qwen-Image-2512-8bit`,
  34 GB, or the 4-bit one) or hard-linked in from LM Studio, loaded in a pool
  of its own (`MODELS_MAX_IMAGE_LOADED`, `MODELS_IMAGE_LOAD_TIMEOUT`) and
  counted under kind `image` on the Runtime load card. The engine runs
  under an interpreter that already has mflux when the machine has one (the
  one `mflux-generate` runs under, a uv tool, pipx or a conda environment;
  Install then only adds the worker's web packages there), else installs
  from the engines row into an environment of its own
  (`MODELS_MFLUX_PYTHON` pins one). `AGENTS_HUB_IMAGE_TIMEOUT` (default
  1800 s) is how long the hub's image tool waits for a picture
  (docs/local-models.md, "Image models").

## [0.10.0] - 2026-10-08

### Added

- The hub as an MCP server (docs/hub-as-mcp-server.md): `POST /v1/mcp`,
  Streamable HTTP, the same for every MCP client. Tools for agents
  (`list_workspaces`, `list_agents`, `ask_agent` with `file_ids`), files
  (`list_files`, `read_file`, `upload_file`), knowledge (`list_knowledge`,
  `search_knowledge`), workflows (`list_workflows`, `run_workflow` for teams,
  flows and loops) and runs (`list_runs`, `get_run`, `stop_run`). Closed like
  `/v1` (personal API keys, `X-Agents-Hub-Workspace`, editor role for
  anything that writes or spends), conversations carried by a signed handle,
  slow work picked up with `get_run`, tokens per day and key budget checked,
  runs marked `message_origin="mcp"` and treated as untrusted input by the
  capability guard; nothing over MCP changes agents, connectors or settings.
  `ah mcp connect <client>` prints or writes the setup for Claude Code,
  Cursor, VS Code, Windsurf, Claude Desktop, Codex CLI, Gemini CLI or any
  other client.
- Distribution (docs/distribution.md): a Distribution page with the MCP
  address and a snippet for each MCP client, an Obsidian plugin
  (`clients/obsidian-agents-hub`, downloadable as a zip), a Slack app that
  other Slack workspaces install over OAuth with a manifest, a public Direct
  install URL and per team tokens, and a Teams app
  package for an organisation's catalog or the Teams store. Organisations
  that install wait as pending until an owner approves them with a workspace
  and an agent; the allowlist and operator bindings keep working as before.
- Simple and full menu (docs/overview.md "The menu"): the sidebar is five
  groups along the object tree (Conversation, Work, Agents and library,
  Integrations, Records and admin). The simple menu keeps fifteen pages,
  workspaces among them and the Dashboard not, and is the default of a single operator and of every
  non-administrator; the full menu is the default of a multi-user
  administrator. A toggle at the foot of the menu switches; the simple menu
  never changes shape, a page outside it lights up the row it belongs to
  (Deployments lights up Plan, the Dashboard lights up Settings), the agent
  registry moved to the administration, and
  Cluster appears only when the hub runs as separate api and worker processes
  (`features.cluster` on `/api/health`).
- The agent registry follows the selected workspace (docs/registry.md "The
  page"): outside `default` it lists only that workspace's agents, flows,
  skills and MCP servers, without the workspace filter or the hub toggles;
  `default` keeps the hub-wide view, which in multi mode now answers only an
  administrator or a member of `default` (any other account got every
  workspace's items by leaving the workspace out).
- A default model switches on with a provider key (docs/models.md): saving an
  OpenAI, Anthropic or Google key when that provider has no enabled model
  enables one (`gpt-5.4-mini`, `claude-sonnet-5-5`, `gemini-2.5-flash`) with
  its catalog price, and makes the provider the global default when there is
  none. Settings says what was switched on. Current Claude models (Opus 4.6
  to 5.5, Sonnet 5 and 5.5, Haiku 4.5, Fable) have their own price rows, and
  models that reject a temperature (Opus 4.7 and later, Sonnet 5 and later,
  Fable) are called without one.
- Refusals as a card (docs/tools-and-capabilities.md, docs/costs.md): a turn
  stopped by the capability guard or a spending limit shows the reason in
  plain words with the action in place: "Allow for this agent" for editors,
  raising a workspace limit right on the card for administrators, a link to
  the person's or the service's limit, and "Try again". The structured
  `refusal` rides on the chat `done` event, the blocking send and the
  assistant's 402. `POST /api/agents/{id}/capability-override` now needs an
  editor of the agent's workspace.
- Ready local set (docs/local-models.md "Ready local set"): one button on the
  Local tab, and a guided setup step, starts the runtime, installs llama.cpp,
  downloads one Qwen3 chat model sized to the machine's memory, installs
  Whisper and Kokoro and assigns them as the workspace speech models. A
  background job with progress per step, safe to press again, cancelable.
- Telegram voice messages (docs/telegram.md "Voice messages"): voice notes,
  audio files and round videos are transcribed with the workspace's
  transcription model and answered; the prompt says the message was spoken.
- A pulse from a phrase (docs/proactive.md "From a phrase"): the assistant's
  `schedule_pulse` turns "every morning at 8 send me a summary" (English,
  Russian, German phrases parsed by the hub, cron from the model otherwise)
  into a proactive profile behind a card that states the schedule in plain
  words, in the person's browser timezone.
- Observability (docs/observability.md): child spans per model call and tool
  call on the OTLP run export, OTLP metrics export, the standard
  `OTEL_EXPORTER_OTLP_*` variables, new Prometheus metrics (runs finished by
  agent and status, tokens and cost by model, run duration histogram, tool
  calls), a Grafana dashboard in `deploy/grafana/` and six new alert rules.
- First hour documentation in Russian and German: installation, overview,
  models, chat and assistant in `docs/ru/` and `docs/de/`, served by
  `read_doc` and `GET /api/docs/{id}?lang=` in the interface language, with
  English as the fallback. The Docs page gained an Assistant section and full
  references under Installation, Overview, Chat and Models.

- `SECURITY.md`: how to report a vulnerability privately, response times,
  supported versions, what counts and what is a documented choice, and a
  hardening list. `docs/threat-model.md`: what the hub protects, from whom,
  the boundaries and what holds each, threats with their answers and what is
  left, and what it does not defend against.
- `ah doctor` has a `security` check (docs/service-health.md "Check:
  security"): a capability guard not on `block`, secrets stored without
  `AGENTS_HUB_SECRET_KEY`, and `token` or `multi` mode with local runs.

- Guided setup by the assistant (docs/assistant.md "Guided setup",
  docs/installation.md "After the install"): after an account and one model,
  the assistant leads the rest of the setup and the first steps of using the
  hub, by voice or text, one step at a time: the default model, its voice,
  web search, the demo, the team, the health check, a first chat, channel,
  accounts, agent, task and automation. The welcome window asks for the first
  model when there is none (`POST /api/setup-guide/model`, the key checked
  with the provider first) and then hands over to the assistant; the
  Assistant page has a Setup tab and the header a Setup pill. New assistant
  tools: `setup_guide`, `setup_step` (behind a card on every call, audited as
  `setup.<operation>`) and `show_on_screen`; `propose_connection` gained the
  kind `provider` for a model or web search key. `GET/POST /api/setup-guide`.

- Workspace roles (docs/workspace-roles.md): coder, reviewer, planner,
  visualizer, web search, verifier, researcher, analyst and writer. A
  workspace gives each role to one of its agents (workspace settings, Agent
  roles; `GET /api/workspaces/{name}/roles`, `PUT .../roles/{role}`), and
  `@coder` and the like work as a target in `delegates`, `handoffs`,
  `run_agent_tool`, `delegate_task_tool`, `assign_agent_tool` and
  `handoff_to_agent`. Swapping the built-in coder for Claude Code, Codex or
  Aider is one setting. A binding that would let a caller reach a blocked
  capability combination is refused.
- Special models (docs/special-models.md): a model per workspace for images,
  video, speech and transcription, plus models of the workspace's own (a chat
  model of any provider or an HTTP endpoint), each workspace using only the
  models it added (Models page, Special models tab, and workspace settings;
  `GET`/`PUT /api/workspaces/{name}/special-models`). Agents call
  `generate_image`, `generate_video`, `synthesize_speech`, `transcribe_audio`
  and `ask_special_model`; the prompt lists what each one runs, and a call
  whose purpose has no model answers `model_not_added`. Results are saved
  as workspace files; each call is priced, shown on the Costs page and
  charged to the run's money cap.
- Workspace management from the chat (docs/workspaces.md "Managing
  workspaces from the chat"): `list_workspaces`, `get_workspace`,
  `create_workspace`, `update_workspace` (description, instructions, default
  model only), `delete_workspace`, `add_workspace_agent` and
  `remove_workspace_agent`, held by the main agent and working only in a run
  of the `default` workspace, with the dashboard's rules and roles.
  `delete_workspace` waits for a person's yes on every call
  (`tools.approval.ALWAYS_GATED`), whatever the gate or a policy say.
- Isolated workspaces (docs/isolation.md): a workspace switched to isolated
  runs `run_shell` and `run_code` in a sandbox container with no network and
  only its folder mounted, keeps only an allowlist of tools that stay inside
  (a tool taking a `workspace` argument may name only this one), reads the
  internet only from its own list of sites (GET only, no cookies, a read only
  browser that refuses clicks, typing, posts and WebSockets, a per run
  budget), and closes the hub's ways out for it: MCP servers, chat and
  Telegram bindings, widgets, outbound webhooks, the personal memory pool,
  hook files and `http` hooks, imported agents. Inside, the capability guard
  does not refuse combinations. `GET/PUT /api/workspaces/{name}/isolation`
  with readiness checks; an Isolation section in the workspace settings.
- Connections set up from the chat (docs/connectors.md "Setting up from the
  chat"): the agent tools `connection_options`, `propose_connection` and
  `connection_proposal_status`, on the main agent by default. The agent fills
  the non-secret fields of a connector, chat channel, MCP server, read-only
  database, watcher or workspace secret; the person edits them, types the
  secrets into a card in the chat (they never reach the model) and presses
  Connect. The hub applies it as that person, runs the connection test and
  the agent's turn reads the outcome. Proposals made outside the chat wait on
  the Connectors page.
- Agent version pins on every launch path (docs/agents.md "Versions and
  pinning"): chat turns, `/v1` agent completions (`agent_version` in the
  body), widgets (a version picker, migration 0032), plain messages to a
  pinned service, tasks taken by a resident worker in node mode, and the CLI
  (`ah agent run --agent-version`, `ah task assign --agent-version`,
  `ah task create --agent-version`). The run record says
  `agent_version_pinned` and the run page shows the run as pinned.
- Optimistic concurrency on agent edits (docs/agents.md "Editing an agent
  that changed meanwhile"): reads and writes of an agent carry its
  definition hash as `ETag`; a write with a stale `If-Match` or
  `expected_version` is a 409 and writes nothing. The agent page asks to
  reload or overwrite.
- Per-run `overrides` (docs/agents.md "Per-run overrides"): `model`,
  `provider`, `system`, `system_append`, `tools`, `skills`, `mcp`,
  `tool_policy`, `output_schema` in one object, for task launches, chat
  requests, `/v1` and the CLI (`--overrides`, `--overrides-file`). The
  capability guard checks the overridden tool set, the build cache keys on
  it, and the run page lists it. `--tool-policy` and `--output-schema` stay
  as aliases.

- Advisor model (`tools/advisor.py`, docs/agent-loop.md "Advisor"): an agent
  can name an `advisor_model` from the Models page catalog (Loop settings card
  on the Model tab, or `PUT /api/agents/{id}/loop-settings`) and then calls
  `consult_advisor(question, context)` on a hard step. The advisor sees only
  what the agent writes into the call. Each call is priced at the advisor's
  own model in the run's cost and counted against the run's money cap; the
  workspace loop settings `advisor_max_calls` (5) and
  `advisor_max_answer_chars` (4000) bound it.
- Steering mode `system` (docs/steering.md "System message"): the run's owner
  or an admin can add to a running agent's instructions; the text is appended
  to the system prompt for the rest of the run, for every provider, and kept
  across a checkpoint resume. Agents and delegated runs cannot send one. The
  chat composer and the run page offer it as Instruction.
- Long tool results go to a workspace file (`agents/tool_spill.py`,
  docs/agent-loop.md "Long tool results"): past the workspace loop setting
  `tool_output_spill_chars` (20000) the full output is saved under
  `tool-outputs/<run_id>/` as a registered file, and the model sees its start,
  its end and the path. `read_file` takes `offset` and `limit` to read a part.
  The run page links each saved output.
- The tool gate's decision on every call (docs/tool-policy.md "The per-call
  trail"): each tool call of a run, flow or team carries
  `evaluated_permission` (allow, deny, ask) and a stable `reason_code`
  (`default_allow`, `policy_always_allow`, `policy_always_ask`,
  `approval_list`, `auto_run`, `auto_deny`, `auto_ask`, `auto_unclear`,
  `hook_deny`, `hook_ask`, `human_approved`, `think_required`,
  `never_gated`) in the run payload's `tool_calls`, on the live `tool_end`
  event and in the run log. The process graph shows it as a badge on the
  tool node and in the call's detail. Deny, ask and auto decisions and a
  spent approval write a `tool.policy` audit row; a plain allow does not.
- Secrets bound to hosts (docs/secrets.md "Secrets bound to hosts"): a
  secret can name `allowed_hosts` (the Secrets card, `ah secrets set --host`,
  `PUT /api/workspaces/{name}/secrets/{secret}/hosts`). A run then holds a
  placeholder, and the egress proxy terminates TLS for those hosts with a
  hub CA, swaps the real value into headers and the request target only on
  the way to them, and refuses and audits (`egress.secret_refused`) a
  placeholder headed anywhere else. With the proxy off such a launch is
  refused unless `AGENTS_HUB_SECRET_PLAINTEXT_FALLBACK=1`.
- Per-agent `allowed_domains` and `blocked_domains` for `web_search`,
  `fetch_url` and the browser (docs/tools-and-capabilities.md "Domain lists
  per agent"): the Web domains card on the agent's Behavior tab, or
  `PUT /api/agents/{id}/web-domains`. Blocked hosts join the workspace deny
  list, allowed hosts narrow the agent within what the workspace allows, a
  blocked host wins. `web_search` passes the merged lists to Tavily and Exa
  as domain filters and to Brave as `site:` operators, and filters the
  results by host as before.
- Memory consolidation (`memory/consolidation.py`, the Memory page's pool
  detail "Memory consolidation" panel): folds a pool and up to N of its
  recent sessions into a NEW pool, merging duplicate notes, replacing
  outdated facts and pulling out insights, while the source pool is never
  touched. The model call goes through the provider layer the other memory
  extractors use and its cost is recorded as auxiliary usage. Runs in a
  background thread with a queued, running, done or failed status the panel
  polls; the done result shows a diff against the source by block, note and
  slot, and a person switches an agent's binding to it or discards it.
  `POST /api/memory/{id}/consolidate`, `GET /api/memory/{id}/consolidations`,
  `GET /api/memory/consolidations/{job_id}`,
  `POST /api/memory/consolidations/{job_id}/apply`,
  `POST /api/memory/consolidations/{job_id}/discard`. A scheduled job kind
  `memory_consolidate` (`consolidate_pool_id`, `consolidate_session_limit`,
  a pool picker and a session count on the Plan page's job form) runs it on
  a schedule or with the plan's run-now. Session gathering checks every
  workspace an agent's binding could reach, its home record and any
  per-workspace override alike, not only the home one.
- Read only at the binding level (`agents/registry.py`
  `memory_pool_read_only_ids`, `memory/binding.py`
  `effective_read_only_pools`): a pool an agent's own memory settings bind
  (not only a deployment's whole-run `Task.memory_access`) can carry
  `{"id", "read_only": true}` instead of a plain id. Recall and the rest of
  an agent's pools keep working; `remember`, `forget`, `record_episode`,
  `link` and the two core memory block tools refuse with a clear message on
  that one pool instead. A block edit landing on an attached pool other than
  the primary (already documented as read only) now refuses the same way
  too, closing a gap where it silently went through. Settable from the
  agent's Memory tab, a checkbox next to the primary pool and each
  additional one.
- Sequence guardrails (docs/guardrails.md "Sequence guardrails"): a new
  guardrail kind on a run's tool calls, with rules `after`, `sum_max` and
  `same_as` and the action `block` or `ask`, an editor and a calls Test box
  on the Guardrails page, reason codes `guardrail_deny` and `guardrail_ask`.
- Model switch mid-run (docs/steering.md "Model switch"): steering mode
  `switch_model` moves a running run to another enabled catalog model from
  its next model call, with the same tools and the whole trail; the calls
  the new model answers are priced at its rates, and the run page shows the
  switch. A Model picker in the run's steer box.
- Terminal into a container (docs/terminal.md): a shell in a Docker run's
  container from the run page, or in a service replica's container from its
  row, over a WebSocket opened with a one-time ticket bound to that target.
  The hub keeps the shell through a dropped socket for a grace period and
  replays recent output on reconnect; resize, an idle timeout and a per-user
  session limit; owner or admin only, `terminal.open`, `terminal.resume` and
  `terminal.close` in the audit log. xterm.js in the dashboard; nginx and the
  Vite dev proxy now forward WebSocket upgrades under `/api`.
- Tool approval in the dashboard chat (docs/hooks.md "In chat"): a call the
  gate, a hook, the tool policy or a guardrail holds now waits inside the same
  chat turn, with a card under the bubble (Approve, Deny, a note) for the run's
  owner or an admin. Approve runs the call in that turn, Deny hands the note
  back as the tool's output, the wait ends on Stop or after 600 seconds
  (`tool_approval_timeout`, `AGENTS_HUB_TOOL_APPROVAL_TIMEOUT`); the run reads
  "awaiting approval" meanwhile. Audited as `tool.approval`, with
  `human_approved` or `human_denied` on the policy trail. Telegram, the widget,
  channels and `/v1` keep the advisory refusal.
- Run hooks (docs/hooks.md "Run hooks"): `before_run` sees the agent, input and
  model and may deny the run before its first model call; `after_run` sees the
  final text, status, usage and cost and may replace the text. `before_tool_call`
  and `after_tool_call` are accepted as names for `PreToolUse` and `PostToolUse`.
- Delegate concurrency limit (docs/agents.md "Delegation"): `max_concurrent_delegates`
  (1..32, default 6) on an agent or as a per-run `overrides` key; `delegate_task_tool`
  refuses a launch past the number of the run's own delegated subtasks still
  running, naming the count and the limit. The value travels to a container
  run as an environment variable, like the delegation depth.
- Sandbox size presets on an environment (docs/environments.md "Sandbox
  size"): `small`/`medium`/`large` set `cpus`, `memory` and `pids_limit`
  together; an explicit limit still overrides its matching preset value.
  Picked from the Environments page.
- Container hours in a run's cost (docs/costs.md "Container hours"): a
  docker-mode run's container time, priced per hour against its sandbox size
  or, with no size, per vCPU-hour, as its own line alongside the run's other
  model calls.
- Consent portal (docs/consent.md): a widget visitor or a chat channel user
  grants an agent their own Google or Microsoft account through a public page
  the agent links to (`request_account_access`), in English, Russian or
  German. The refresh token is kept as their personal secret, the agent's
  Google and Outlook tools act only as them in their own turns (an agent set
  to "act as the end user" never falls back to the hub's account), and the
  person (`revoke_account_access`) or the operator (Account access card on
  the agent page) revokes it. Register `<hub>/consent/callback` with both
  providers.
- `ah apply` (docs/apply.md): agents, environments, scheduled deployments
  and memory pools declared in files in a repository (an agent is a markdown
  file with frontmatter, the rest YAML) and made real in the hub, in process
  or over `AGENTS_HUB_URL`. A lock file (`ah.lock`) records what each file
  became, so the next apply updates instead of creating again; the plan shows
  create, update, unchanged, drift and blocked rows, `--prune` deletes only
  what the lock owns, `--force` overwrites drift, `--export` writes files
  from what the hub already has. Example bundle in `examples/apply/`.
- TypeScript SDK `@agents-hub/sdk` (`clients/agents-hub-ts`, docs/sdk.md):
  types generated from the hub's OpenAPI schema by `scripts/gen_ts_sdk.py`,
  a typed `request()` for every route, and `agents`, `tasks`, `chat` (with
  streaming) and the `/v1` OpenAI compatible surface on top. No runtime
  dependencies; a widget page and a Node example. A test fails when the
  committed types fall behind the routes.
- Industry kits (docs/kits.md): ready agent sets for customer support,
  finance operations and recruiting, each with real prompts, the connectors
  it needs, a memory pool, a paused scheduled job and an outcome rubric per
  agent. Installed from the Kits tab on the Marketplace page, `ah kit install`
  or `POST /api/kits/{id}/install`, as the caller and through the same engine
  as `ah apply`; a second workspace gets its own copies.
- An agent's default outcome (docs/outcomes.md): a rubric on the agent
  (Behavior tab, `GET/PUT /api/agents/{id}/default-outcome`, `outcome:` in an
  apply file) that a task assigned to it inherits when the task has none.
- Next fire times under every schedule field (docs/scheduling.md): the
  Deployments and Plan job forms and the heartbeat card show the next runs,
  or the parse error, while you type, from `GET /api/plan/cron/preview`,
  which runs the scheduler's own next run logic for cron, hourly, daily and
  weekly schedules.
- `PUT /api/agents/{id}/identity` renames an agent or changes its domain or
  capacity; `ah apply` uses it, so those fields update in place.
- Comparison page on the site (`site/compare.md`): the hub against Anthropic
  Managed Agents, the OpenAI Agents API and AWS AgentCore, row by row.
- Five new system agents (docs/system-agents.md): Verifier checks non code
  work (figures, facts, reports) against sources and the task's rubric and
  passes or returns it, the counterpart of Code Reviewer; Analyst answers from
  connected databases and workspace files, shows the query behind every
  figure and hands charts to Visualizer; Writer turns notes and research into
  documents in the workspace; Sourcer finds openings, candidates, vendors or
  sources on the web through the Web Search Agent and hands the shortlist to
  Screener; Screener scores CVs, postings, applications or proposals against
  criteria with evidence.
- Help in the header (docs/help.md): a button on every page opens the
  Support agent, one conversation per person, that knows the docs and what
  this install has set up and what it lacks (providers, models, agents,
  chats, tasks, channels, accounts, MCP servers, skills, watchers), answers
  in the user's language and ends with next steps that open dashboard pages
  or start the welcome tour. It changes nothing itself.

### Changed

- Agent prompts the hub writes leave the repository: a new agent's
  `instructions.md`, `capabilities.md` and `usage.md`, and any edit to a
  system agent's prompt, go to `.agents_hub/definitions/<id>/`, where a file
  shadows the shipped one of the same name. `agents/definitions/` holds only
  the system agents' text as git tracks it and is never written. The Config
  tab marks a system agent's edited files and offers **Restore shipped text**
  (`DELETE /api/agents/<id>/definition/edits`), which keeps the edited text in
  Versions. The demo agents' copies under `agents/definitions/` are gone (the
  seed writes them).
- Single sign-on and SCIM live in `ee/oidc.py`, `ee/scim.py` and
  `ee/routes/`; the signed round-trip cookie they share with the GitHub
  connection is core (`common/signed_state.py`). Without `ee/` the backend
  does not mount their routes and the login screen does not offer them
  (`common/edition.py`).

- `ah setup` QuickStart asks only for the install, the database, access and
  a model; the assistant's voice, the demo and web search are left to the
  assistant (an answers file that names them still applies them).
- A model key or model saved on the Settings page applies without a restart:
  the backend's environment is updated and runner replicas started with other
  keys are replaced once idle (`common/provider_env.py`).
- The shipped system agents delegate by role: main-agent, orchestrator,
  universal_agent and the creators name `@coder`, `@reviewer`, `@planner` and
  `@visualizer`; researcher, verifier and sourcer `@web_search`; analyst
  `@visualizer`; writer hands off to `@verifier`. Until a workspace binds a
  role, it reaches the same agent as before. main-agent and universal_agent
  also hold the five special model tools; writer, visualizer and
  web_view_builder hold `generate_image`.
- Agent ids cannot start with `@`.
- Connectors live in the workspace that defines them; the default
  workspace's live everywhere (docs/connectors.md "Connectors per
  workspace"). Credential connectors, Google and Microsoft sign in, git tokens
  and the GitHub App, trackers, Notion and Confluence resolve per workspace;
  a chat bot (Slack, Discord, Teams, mail, Telegram) defined in a workspace is
  its own bot with its own loop and serves only that workspace; database
  connections of the default workspace are usable everywhere. Every connector
  route takes `?workspace=`, and the Connectors page edits the selected
  workspace's connectors.
- Slack's events and interactions and Teams' messages webhooks are reachable
  in token and multi mode: they authenticate the platform by its own
  signature, and the hub's credential, which the platforms never send, kept
  them out.

- An agent works in its own workspace (docs/workspaces.md "One workspace per
  run"): a tool's `workspace` argument may name only the run's workspace (so
  no task, team run or flow lands in another one, and no workspace is created
  by naming it), records named by id and listings stay within the workspace,
  and the tools that see the whole service (every run, session, container,
  instance, cost and log, and the system workspace's repository) are held only
  by `service_agent`, `system_doctor` and `system_engineer`. Any other agent
  is refused them at save time and loses them at build time. A tool that
  creates or manages workspaces would work only for `main-agent` in `default`;
  there is none today.
- A `.hooks.json` file in a workspace folder is never run any more: agents
  write into that folder, so a hook from it ran a command on the hub's host on
  an agent's say so. Hooks come only from the workspace's stored settings; the
  tool policy block reports a file it ignores and the owner may import it
  (`POST /api/workspaces/{name}/policy/import-hooks-file`).

- A run's process no longer holds a hub-wide credential (docs/identity.md
  "Run tokens and the service credential"). Each launch of an agent run,
  flow, loop, team, scenario or instance carrier gets its own run token
  (`AGENTS_HUB_RUN_TOKEN`, migration 0040) that reaches only the relay routes
  (run state, live events, stream relays, inbox push), slides while it is
  used and is retired when the run closes. The shared `AGENTS_HUB_API_TOKEN`,
  the admin service credential and a personal API key are stripped from a
  run's environment. An agent with a shell could read them out of its own
  process and act as an administrator.
- The relay routes (`/api/run-state/...`, `POST /api/sessions/{id}/events`,
  `POST /api/instances/{id}/events`, `POST /api/stream/notify|publish`,
  `POST /api/plan/notifications/publish`) refuse people, administrators
  included, in `token` and `multi` mode. A member could write any run's
  record, delegate as another user through `launched_by`, or push events into
  somebody else's chat.

- The Researcher Agent is now `researcher` (was `researcher_agent`). An
  existing install renames it at startup, with a backup written first, in
  the registry, workspaces, other agents' delegates and handoffs, flows,
  teams, loops, scenarios, eval sets, widgets, services, scheduled jobs and
  version history; runs, chats and logs keep the old id. The old id still
  resolves everywhere (runs, delegation, `/v1` `agent:researcher_agent`,
  `/api/agents/researcher_agent/...`). The `ah apply` example's agents are
  now `team_researcher` and `team_writer`.

- The frontend's vega, vega-lite and vega-embed moved a major each (6, 6, 7)
  and katex to 0.19, with the audit fixes for axios, react-router, mermaid
  and dompurify: `npm audit --omit=dev` reports nothing. Chart views render
  the same specs as before.
- The five largest backend modules are packages or module sets now:
  `routes/projects/`, `routes/agents/`, `deploy/models/app_*.py`,
  `playground/runner_*.py`, `memory/tool_*.py`. Import paths, route paths
  and behaviour are unchanged; a contributor opens a 300 to 700 line file
  instead of a 2000 to 4600 line one. The frontend's `src/api/index.js`,
  `TaskDetails` and `Docs` pages are split the same way.
- Every Python package enforces ruff's blind-except rules (BLE001, S110)
  now, not only `common/` and five others: 1251 broad `except Exception`
  blocks were reviewed, about 200 narrowed to the exceptions the block can
  raise, the rest carry a reason and log what they swallow instead of a
  silent `pass`. `scripts/ci/ruff_baseline.txt` is empty and the
  per-file-ignores list is gone (CONTRIBUTING.md "Blind excepts").
- CI type-checks `common/` with pyright in basic mode (`pyrightconfig.json`,
  CONTRIBUTING.md "Types"); its 44 findings were fixed, among them a
  four-tuple stored in a ContextVar typed for three, Optional turn ids
  handed to functions that need a str, and two dead helpers in
  `common/utils.py`.

### Fixed

- The proactive routes (`/api/agents/{id}/proactive` and its pause, resume
  and wake, `/api/proactive/summary`) and every eval route checked no role in
  `multi` mode: any signed-in account could read, change and run them. Now a
  viewer of the workspace reads and an editor changes; the summary and the
  eval set list show only what the caller can see.
- Three browser tests read the developer's own browser service state file;
  the suite now gives every test its own.
- An environment's sandbox `size` picked on the Environments page was
  dropped by the create and update routes and never saved.

- The preview, app and view proxies no longer register duplicate OpenAPI
  operation ids (one handler serves several methods; they are hidden from
  the schema now, so the app starts without the FastAPI warnings).

### Upgrade notes

- On the first start in a git checkout, prompt files under
  `agents/definitions/` that git does not track and that belong to a custom
  agent, or to a system agent edited in the hub, move to
  `.agents_hub/definitions/`. Edits made in the hub to tracked system files
  stay where they are; move them by hand if they should survive a checkout.
- On the first start, a system agent you edited by hand (so no longer synced
  from the seed) has, once, each `delegates` or `handoffs` id that the seed
  now names by role rewritten to the role (`swe_agent` becomes `@coder`).
  Nothing changes in what it reaches until a workspace binds the role.
- Migration 0032 adds `widgets.agent_version` (the widget's version pin).
- Migration 0033 adds the `memory_consolidations` table.
- Migration 0034 adds `secrets.allowed_hosts` (the hosts a secret may be sent to).
- Migration 0035 adds the `tool_approvals` table (tool calls waiting for a person in a chat turn).
- Migration 0039 adds the `consent_requests` and `consent_settings` tables (the consent portal).

## [0.9.0] - 2026-10-03

### Added

- Mail provider presets in the IMAP watcher form and the mail channel
  (`connectors/mail/presets.py`): pick Gmail, Outlook.com or Microsoft 365,
  Yahoo, iCloud, Yandex, Mail.ru, Fastmail, Zoho, GMX or WEB.DE and the IMAP
  and SMTP hosts, ports and TLS fill themselves; a typed address with a known
  domain fills them too. Under the list the form says whether the provider
  wants an app password (with a link to where it is made), the account
  password, or has retired password sign-in altogether.
- Gmail through the connected Google account (`connectors/mail/oauth.py`,
  docs/integrations.md "Gmail"): Connect with Gmail on the Google tab asks
  for the Gmail scope, and the IMAP watcher (`use_google`, administrators
  only) and the mail channel (`auth_mode: google`) then sign in over XOAUTH2
  with no app password, Gmail's hosts and the account's address filled in.
  The Google OAuth consent now also asks for `openid` and `userinfo.email`,
  and the callback lands on the Google tab (`/connectors?tab=google`).
- `ah setup` (also `ah onboard`), a guided install and configuration in the
  terminal (`cli/onboard/`, docs/installation.md "Guided setup"): how the hub
  runs (this checkout, Docker from the published images, Compose from the
  checkout, or a hub elsewhere), the database (SQLite, Postgres started in
  Docker or in the stack, or an existing one, with the SQLite state copied
  across), who signs in (the first administrator and further accounts, a
  generated token, single sign-on), providers checked against their model
  lists with balanced, strongest and fastest presets for the default model,
  and features. Nothing is written before a review; the chosen models land
  in the Models catalog, accounts are created in the database or through the
  API of a freshly started stack, and `ah` can be pointed at that stack with
  a personal key. `--answers FILE` runs it unattended, `--dry-run` stops at
  the review. `install.sh` runs it on a first install from a terminal
  (`--setup`, `--no-setup`). The quickstart compose file gained an optional
  `postgres` profile, and the backend in both compose files waits for the
  bundled Postgres when that profile is on.

- Skill sources and a safety review (`memory/skill_sources.py`,
  `memory/skill_review.py`, docs/skills.md). **Sources** on the Skills page
  lists public repositories of Agent Skills whose license was checked
  (Anthropic, Sentry, Hugging Face, Microsoft, Trail of Bits, Expo,
  Cloudflare, one community collection); **Connect** clones one into the
  workspace's hidden `.skills/sources` folder (not a project) and syncs its
  skills, **Update** pulls and syncs again, **Disconnect** removes it, and
  any https repository on github.com, gitlab.com or bitbucket.org can be
  connected by URL (`/api/skills/sources`). Sources an earlier build made as
  projects are moved there on first use. The skill sync now walks a repository
  for every folder holding a SKILL.md (`.claude/skills`, `skills/`,
  `plugins/`, `.github/plugins/*/skills/`, a skill at the repository root)
  instead of one fixed path. Every skill synced from a repository or
  imported as text is reviewed: flags for injection phrasing, data sent out,
  installers piped to a shell, disabled permissions, base64 that gets
  executed, credential paths, agent configuration writes, downloads and
  unpinned dependencies; the files an agent could run, with opaque binaries
  as a high flag; and the `license` field (or a LICENSE file) classified as
  open or not. The card shows the flags, the scripts and the license, the
  sync report lists `flagged`, a skill whose license is not open cannot be
  published (409 on **Publish** and on the registry's submit), and the
  doctor's new `skills` check warns while an attached skill carries a high
  flag. Skills carry `license`, `publishable` and `safety` in the API.
- Proactive agents (`proactive/`, docs/proactive.md): an agent record carries
  a `proactive` profile (schedule as an interval or cron with a timezone,
  quiet hours, a daily budget and a tick limit, a brief, delivery channels),
  edited on the **Pulse** card of the agent page's Config tab or through
  `GET/PUT /api/agents/{id}/proactive`. Switching it on creates one scheduled
  job of the new kind `heartbeat`, owned by the profile. A tick checks the
  quiet hours, the day's budget and tick count and whether the previous tick
  is still running, then runs as an ordinary task of the agent with a
  structured answer (`acted`, `quiet`, `blocked`, plus a summary and the next
  check) that is written back onto the firing journal row with the tick's
  cost. An acted tick is delivered to the inbox and the profile's channels, a
  blocked one once per reason, a quiet one never. The agent's primary memory
  pool gets a `heartbeat` core block rewritten after every tick, failed runs
  feed the scheduler's auto pause, and acted ticks are audited. The Pulse card
  shows the state, today's usage, pause, resume and wake now, and the tick
  feed with quiet ticks folded into one row.
- Watchers (`watchers/`, docs/watchers.md): observers of outside state that
  wake a proactive agent when something changes, without running a model. Two
  kinds, a mailbox over IMAP (new messages, with sender and subject filters,
  the password in a workspace secret) and an HTTP resource (the body or one
  JSON field, public hosts only). Each polls on its own interval from a leased
  runner next to the plan scheduler, takes a baseline on its first look,
  pauses itself after repeated failures, and hands its events to the agents
  whose pulse lists it as a `watch` trigger. A **Watchers** page under Connect
  with create, edit, pause, a dry-run test and a poll ahead of schedule
  (`/api/watchers`), and an indicator in the header listing the active
  watchers, their last check and the agents they wake.
- Triggers besides the clock for a proactive agent (`proactive/events.py`,
  docs/proactive.md "Triggers"): a signed `POST /api/webhooks/agents/{id}/wake`,
  a workspace file added or rewritten, a task status change, an eval run with
  failures, an unanswered Telegram message, and the new `wake_agent` tool for
  other agents. Events join the heartbeat job's `pending_events` and pull its
  next tick to within a batching window (`AGENTS_HUB_HEARTBEAT_EVENT_WINDOW_SECONDS`,
  30 s), so several events become one tick that lists them all; the gates,
  quiet hours and pauses apply as for a scheduled tick. The Pulse card edits
  the triggers and shows the waiting events.
- A proactive profile with an untrusted trigger (webhook, Telegram, file) is
  checked by the capability guard like a tool list, and its ticks run with
  the agent's outbound tools on `always_ask` through a per-run tool policy
  (`--tool-policy`, folded into the spec for that build alone).
- A **Pulse** card on the Dashboard (`GET /api/proactive/summary`), the
  journal compaction of quiet ticks older than `AGENTS_HUB_HEARTBEAT_COMPACT_DAYS`
  (7) into counted rows in the daily maintenance sweep, audit rows for every
  profile change and acted tick, and a pulse on the demo's `demo_support`
  with a seeded tick history.
- A per-run answer schema: `agent_launcher.start_run` takes
  `output_schema` in its params and the task runner's `--output-schema` folds
  it into the agent's spec for that build alone.

- View focus in the agent loop (`agents/loop_ext/view_focus.py`): a view
  agent sees the tools of the view kind it is on and not the other kinds',
  so a visualizer with fifty tools binds the slide tools while it builds a
  deck and the mesh tools while it models. Off with the loop setting
  `view_focus` (docs/agent-loop.md, "View focus").
- One guide per view kind (`views/guides/<kind>.md`), handed to the agent
  when a view of that kind becomes its target (`create_view`, the first
  `view_get`, the Studio's active-view note), once per run. The visualizer's
  instructions are the general part only (docs/views.md, "Kind guides and
  specialists").
- Two system agents: the **3D Modeler** (`modeler_3d`), which owns `scene3d`
  views and the geometry tools, and the **Web View Builder**
  (`web_view_builder`), which owns `html` and `code` views and can write a
  page's files and serve a backend behind it. The Studio and a view's own chat
  open those kinds with the specialist (`routes/views.py: view_agent_for`).
- An **Artifacts** page (`/artifacts`) in place of the Views and Files menu
  items: what the agents produced and work with, in one browser. The views
  sit in a virtual Views folder next to the workspace's folders, and the
  same list shows as cards (folder, file and live view cards with a
  breadcrumb, the open folder in `?folder=`), as a tree or as a flat list.
  `/views` and `/files` redirect into it with their query, so
  `/files?file=<id>` links keep working. A view opens in a panel like a file
  does (`?view=<id>`): the live card as a column, what made it, Studio, its
  page, delete. The list is the drop target: files and folders dropped on it
  land in the open folder of the workspace with their structure
  (`POST /api/files` takes a `path`); the Views folder refuses the drop.
  The Studio lost its menu item: it opens from this page. Memory stays its
  own page.

- Chat channels (Slack, Discord, Microsoft Teams, mail) running agents on
  inbound messages: each has config fields (write-only secrets), an Enabled
  switch, an allowlist of chat keys, bindings from chats to a workspace plus
  agent or flow, and a status card. Each runs as one singleton supervised job
  under a database lease. A message runs through the chat pipeline with
  `source` set to the channel name (untrusted by the capability guard).
  Commands in the chat (`/agent`, `/workspace`, `/help`) are built in. Tools:
  `channel_send` to post to one chat or every chat bound to a workspace, and
  each channel wakes proactive agents on an unanswered message. Generic API:
  `GET /api/channels`, `GET|PUT /api/channels/<name>/config`,
  `POST .../test`, `GET .../status`, `GET|POST|DELETE /api/channels/<name>/bindings`,
  `POST .../send`. See docs/channels.md.

- Jira and Linear issue trackers linked to a project's repository (docs/trackers.md):
  a sync imports issues as tasks. An issue closes a task only while it is todo or
  ready; a reopened issue reopens a done task. Tools: `tracker_list_issues`,
  `tracker_get_issue`, `tracker_sync` (reading), `tracker_comment`,
  `tracker_transition`, `tracker_create_issue` (writing). Issue bodies are wrapped
  as untrusted text. API: `GET|PUT /api/trackers/projects/{id}` and
  `POST /api/trackers/projects/{id}/sync`.

- Google Workspace (Drive, Docs, Sheets, Calendar) and Microsoft Graph
  (Outlook Calendar) connectors (docs/integrations.md): authenticate via service
  account or OAuth for Google, or Entra app registration for Microsoft. Tools for
  search, import, read, append, create on documents, spreadsheets and calendars.
  The same Microsoft app registration backs the Teams chat channel.

- Notion and Confluence connectors (docs/integrations.md): search, read a
  page as markdown, import it into the workspace's files, create a page or
  append to one. Read-only database connections per workspace (postgres,
  mysql, clickhouse, sqlite) with a single-statement guard and a read-only
  session, `db_list_connections`, `db_schema` and `db_query`, and
  `/api/databases/connections`. The drivers (PyMySQL, clickhouse-connect, msal,
  google-auth) are a new `connectors` extra, `requirements-connectors.txt`,
  installed by the backend image and CI.
- Bitbucket Cloud (username plus app password) and Gitea (base URL plus token)
  git providers on the Connectors page alongside GitHub and GitLab. Repos, issue
  import and publish work for them like for GitHub.

### Changed

- The Files tab of a project previews files the way the Artifacts page does
  (`components/files/FileViewer.jsx`, shared by both): images, PDFs in the
  browser's viewer or as extracted text, HTML in a sandboxed frame, Markdown
  rendered, code highlighted, with a rendered/source switch and a download
  button. `GET /api/projects/{id}/file-content` now returns `kind`,
  `mime_type` and `truncated` (a long file is cut, not refused), the new
  `GET /api/projects/{id}/file-raw` serves the bytes, and the file list skips
  dependency and build folders such as `node_modules`.
- The agent page's Config tab holds the prompt files alone. The version
  history, the guardrails card, the pulse and the experiment card moved to
  tabs of their own: **Versions**, **Guardrails**, **Pulse**, **Experiments**.
- The visualizer no longer holds the mesh, scene and `view_serve` tools; it
  hands 3D and web requests to the specialists (conversation handoff when the
  user talks to it, `run_agent_tool` or `delegate_task_tool` when another agent
  does). An install that already has the visualizer keeps its old tools (the
  seed merges, never revokes) and receives the handoff and delegate lists on
  its next start: `handoffs` is now a seed-owned field of system agents.
- A file is named by its id in an address, not by its name or path. The Files
  tab of a workspace and of a project keeps the open file as `?file=<id>`, a
  chat link to a file an agent wrote carries the id, and the routes take
  `file_id`: `GET /api/workspaces/{name}/file-content` and `file-raw`,
  `DELETE /api/workspaces/{name}/files`, `GET /api/projects/{id}/file-content`
  and `file-raw`, and `/api/shared-memory/{pool}/files/{file}` (index,
  de-index, delete), which now take the id in the place of the file name. The
  folder listings return `ids` (path to id) and the new `file-id` routes
  register a file nothing wrote through the registry. A link or a client with
  a path or a file name still works.

### Fixed

- Deleting a file or a folder on a workspace's Files tab, or a knowledge file
  of a memory pool, now tombstones its workspace file records, so a link to
  it answers 404 instead of a record whose content is gone.

- A chart view follows the theme: it is drawn on its card with no slab of its
  own (a spec that names a background is overridden), the dark vega theme
  recolours axes, labels and legend, and a theme toggle re-embeds every view
  instead of leaving it in the palette it mounted with
  (`lib/themeColors.js: useAppliedMode`).
- A chart fills its card. The renderer put `width: 'container'` and the
  measured height on vega-embed's options, which hands them to the Vega view
  as numbers, so a chart with a category axis fell back to Vega-Lite's 20px
  band step: a sliver at the corner of the card. Both now go on the spec,
  where Vega-Lite sizes the bands to them. The demo's sales chart is a sorted
  horizontal bar chart with a titled axis and tooltips.

## [0.8.0] - 2026-09-30

### Added

- Delegation from a run in a container is launched by the backend
  (`POST /api/run-state/tasks/<id>/delegate`, `tasks/delegate.py`), so the
  delegate gets its own container, or a place on the run queue in the `api`
  role, instead of running as a subprocess inside the parent's container; it
  also works under `AGENT_RUN_STATE_TRANSPORT=http`, where the container
  could not create the subtask before. A container without network answers
  `code: unreachable` instead of nesting a process (docs/containers.md,
  "Delegation from a container").

### Changed

- The backend and agents images leave out the RAG stack (torch,
  sentence-transformers, chromadb, the remote vector stores) unless built
  with `WITH_RAG=true`; a release publishes both flavours, `X.Y.Z` and
  `X.Y.Z-rag` (docs/deployment.md "Releases"). A deployment whose
  `RAG_VECTOR_DB` is not `none` needs the `-rag` tag, or `WITH_RAG=true` in
  `.env` for a local compose build.
- The agents base image is the `agents` target of the one `Dockerfile`
  (`docker build --target agents -t agents-hub/base:latest .`);
  `Dockerfile.agents` is gone. Both images share the dependency stages, and
  the agents image now installs the pinned `requirements.lock` like the
  backend instead of the unpinned requirement files.
- The release workflow builds each platform natively on a runner of that
  architecture and joins the results into one manifest, instead of emulating
  arm64 under QEMU.

## [0.7.0] - 2026-09-30

### Added

- Slide decks with layouts, themes and PowerPoint export (docs/views.md,
  "Slides"). A slide has a `layout`: `title`, `section`, `content`,
  `two_column`, `stats`, `cards`, `timeline`, `quote`, `image_left`,
  `image_right` or `image_full`, with `subtitle`, an emoji `icon`, `image`
  (a view asset or a URL), `columns`, `items` (value, title, text, icon),
  a per-slide `accent` and speaker `notes`. A deck has a `theme` (`light`,
  `dark`, `corporate`, `ocean`, `sunset`, `forest`, `mono`), an `accent`,
  a `footer` and slide numbers. The viewer draws a 16:9 stage scaled to the
  frame, shrinks text that does not fit, and has thumbnails, speaker notes, a
  full-screen presentation mode and keys (arrows, Home/End, F, N). PDF prints
  one 16:9 page per slide; PPTX downloads `GET /api/views/{id}/export/pptx`,
  built by `views/slides_pptx.py` with the same layouts and palette
  (`views/slide_themes.json`). New agent tools: `slides_style` sets the look,
  `slides_add` takes the layout fields and replaces a slide by id, and
  `slides_export` writes the deck into the workspace as .pptx. New dependency
  `python-pptx` (with Pillow and lxml).

### Fixed

- A slides view accepted slides in any shape and the renderer, which draws a
  title and a markdown `body` and nothing else, showed a deck written with
  `bullets` or a structured `body` as bare titles. A slide is now a closed
  schema checked on `create_view` and on every op batch, with an error that
  names the slide and says how to write it; `create_view` and the visualizer's instructions say to build a
  deck with `slides_add`, one slide per call, and to put the caller's material
  on the slides rather than generic phrasing. The main agent collects the
  material for a presentation, overview or "what's new" about the service
  itself with `search_docs` / `read_doc` before delegating, and CHANGELOG.md
  is in the documentation corpus as `changelog` (an index entry may name a
  `path` from the repository root). The corpus is reread when a file changes,
  so a long-lived runner replica sees an edited CHANGELOG.md, and `read_doc`
  on a listed document whose file cannot be read returns an `unreadable` error
  instead of empty content, which the agent used to report as an empty page.
  The documentation site publishes it too, as Changelog in the top navigation
  and under Start here; its build, which failed on the new entry and on a link
  to the removed nodes page, passes again. The dashboard's Docs page has a Changelog
  section under Start here that shows the same file through
  `GET /api/docs/{id}`, so it needs no copy of its own.
- The dashboard's Docs page covers the features it had fallen behind on, in
  English, Russian and German: project deployments, workspace files, the agent
  registry, the agent loop with tool policy and guardrails, steering and
  handoffs, MCP servers, the browser, outcomes and experiments, sessions and
  runs, services, deployments with environments and sandboxes, local models
  and the hub as a provider, health, production, users and access, the chat
  widget and integrations. Each section is written as data in the `docsGuide`
  locale namespace and ends with a "Full reference" that opens the corpus
  documents it summarises (English), with their cross links pointing at the
  page's own sections.

## [0.6.0] - 2026-09-30

### Added

- Project deployments (docs/project-deployments.md): a project's frontend
  and backend run from inside the hub. The Deploy tab of a project proposes
  the services from the folder (compose file, Dockerfiles, package.json,
  Python entrypoints), deploys them as containers, a compose project or
  local processes, shows logs and a journal, keeps them alive through a
  supervisor with a crash-loop pause, shows the running app inside the hub
  through the ticket proxy (ticket kind `deployment`), publishes it under
  `/apps/<slug>/` behind a share key or publicly, and opens it in the agent's
  own browser (the hub's app pages are exempt from the private-network block,
  narrowly: `common/hub_urls.py`, `deploy/browser/policy.py`). New tools
  `deploy_project`, `project_deployment_status`, `project_deployment_logs`,
  `stop_project_deployment`; new settings `AGENTS_HUB_BROWSER_HUB_URL`,
  `AGENTS_HUB_INTERNAL_ORIGINS`; the Deployments page lists the deployed apps;
  the Browser page opens `?url=` on load.
- Settings gains a Browser section (`/api/browser/service/*`,
  common/browser_service.py): the service's address and token (generated),
  local or container mode, start and stop, and a Chromium install job; the
  browser tools read these settings live.
- A project page loses its frontend and backend blocks and its API and
  Preview tabs, which the Deploy tab replaces; deleting a project moved into
  its edit form.

## [0.5.0] - 2026-09-30

### Added

- Files agents write into the workspace folder are workspace files. The
  filesystem tools (`write_file`, `create_file`, `apply_unified_diff`) register
  the path they wrote (`files.service.register_path`): the record's content is
  the file in the folder, its source is `agent`, `meta.path` is the path and
  rewriting the file updates the same record. `delete_file` tombstones it.
  "Sync from folder" on the Files page, `POST /api/files/index` and `ah files
  index [workspace|--all]` register the rest of a folder (files from before
  the registry, or written by Claude Code or a shell) with a source by folder
  (`knowledge/` memory, `chat_uploads/` chat, `task_files/` task) and drop the
  records of files that are gone. Hidden entries and version control, cache
  and build folders are skipped. Audit row `file.index`.
- The Files page shows the files as a tree by their workspace paths, folders
  closed until opened, with a switch to the flat table that is remembered per
  browser. A row opens the file's panel; the preview button opens the file
  rendered (markdown, image, PDF, HTML, text) in a dialog; a code file is shown
  as the chat shows code, with the language over it, Copy and highlighting.
  The list and the panel take the height left on the screen and scroll on
  their own, the panel a third of the width.

### Changed

- Deployments carry resources (docs/deployments.md, "Resources"): a project,
  workspace files, extra secret names and memory pools on an agent task job,
  validated on save (the guard checks the secrets like the agent's own),
  copied onto every task the job creates and reaching only that task's runs.
  A task carries `secrets`, `memory_pool_ids` and `memory_access`; the run
  gets the pools as a build override, read only (the default, no memory
  write tools) or read and write, and the names through its environment or
  secret scope. Files can be uploaded from the deployment form.
- Deployments: the "show cancelled and failed" switch sits with the buttons
  in the page header, and the environment, budget and auto-pause fields of
  the form stay on one line.

## [0.4.0] - 2026-09-30

### Added

- Chat replies are rendered as markdown with GitHub tables, task lists and
  line breaks as people type them, and formulas in any of the usual LaTeX
  delimiters through KaTeX, loaded the first time a reply has one. A reply
  still arriving is rendered from its first token with its unfinished markup
  closed, so it never flashes raw syntax. Code blocks everywhere share one
  header with the language, Copy and synchronous highlighting.
- The chat's trail: the Build view draws a turn's thoughts, tool calls,
  intermediate text and delegated runs in the order they happened; the Chat
  view shows only the delegated runs and, while the turn is live, the one
  step each worker is on. The transcript sticks to the bottom while a reply
  is written and lets go when scrolled up.
- The process graph draws each step of a run as a card that opens its full
  content in a dialog, with a tool call's arguments and result parsed into a
  foldable tree, and follows a delegated run live.
- Chat side panels. The top bar's right side is Process (chat view only),
  Chat or Build, then Artifacts and Code, one of which is the column beside
  the transcript (opening one closes the other), with how many the
  conversation produced on their buttons. The Artifacts column's header switches between Files (the default:
  each file as it is now, deleted files left out) and Diff (what the runs
  changed, deletions included); a view is drawn whole in either. The Process is a column of its own, to the right of the
  open panel. Code snippets are listed by the page (`useConversationCode`) so
  the count is there before the panel opens.

### Changed

- The Code panel lists the replies' fenced code blocks under "From replies",
  read off the transcript and stored nowhere; "Open in Code panel" on a block
  now selects it there instead of creating a view, and "Save as view" is the
  one action that makes a code view of it. The Code button counts the blocks
  not yet saved.
- A code view's card draws one header line over the code: language and
  version on the left, Download and Copy on the right, like every other code
  block; the row that repeated the view's name is gone.
- A view card whose kind fills a frame (html, a 3D scene, a chart, a graph)
  gives the frame the whole body of the card, so a row stretched by a taller
  neighbour leaves no blank strip under the scene.
- The chat's Artifacts column reads at 13px for diffs and file content and
  14px for its lists, one step up from before.
- A page's own chat column (memory pools, agent definition, evals) has a
  hide button in its header; the page's header button brings it back.
- The chat composer grows with its text up to ten lines, then scrolls, and
  follows text put there by Discuss, Edit or a run report from the Code panel.
- The Views page sets how many cards a row holds, remembered per browser.
- The agent's Docker tab says why the images could not be read when Docker
  is missing or not answering, instead of calling every image "not built".
- A snippet run in the docker sandbox finds the workspace at `$WORK`, as it
  does under the local provider.
- The Models page: the Catalog and Usage tabs, the Apply, Discover and
  Refresh buttons and the "Model for workspace" label are translated, and the
  Ollama card's hint links straight to Settings, Local models and names the
  "Ollama server address" field.
- The dark theme leaves a control with `bg-transparent` transparent, so a
  search box drawn as an icon plus an input in one border, and a composer's
  textarea, no longer show a second box inside the first.

## [0.3.0] - 2026-09-30

### Added

- Personal memory (memory/personal.py): what the agents learn about the
  person they work with, in one private pool per user and workspace that
  every agent with it on shares. It is set per workspace: a switch for the
  whole workspace (Workspace settings, "Personal memory"; off hides and
  refuses the chat's "save formula" and locks the agents' switches) and a
  switch per agent on its Memory tab. The workspace's main agent starts on,
  every other agent off, and a new main agent is switched on when it takes
  over. An agent with a memory pool of its own uses both: its own pool stays
  the primary one, `recall` searches both, writes go to its own pool, and
  `remember`/`forget` take `personal=true` to write about the user into the
  personal pool. The build override is `personal_pool`; a pinned
  `memory_pool` (the Memory page, a deployment's task pools) still replaces
  both. The agent card, the overview and the Memory page's agent list show
  the two pools together. Personal pools are visible to their owner only.
- Services: an agent kept running as replicas (the Services page, `Deploy`
  on an agent's page, `/api/services`, `ah service`). A service is the
  desired state, replicas min and max, concurrency, take tasks, idle stop, a
  money cap per turn and a version pin, that a supervisor keeps; its
  replicas are resident instances, a service conversation keeps one history
  across them, and a service can be published on a public address any
  replica answers. A service with no agent is a runner (docs/services.md).
- Chat turns run on service replicas, not in the backend. Every turn of the
  Chat page, `/v1` agent models, the widget and Telegram goes to the agent's
  service in the workspace or to the workspace's runner, a process kept
  warm (`AGENTS_HUB_RUNNER_MIN`), and streams back through the backend;
  `AGENTS_HUB_CHAT_EXECUTION=inprocess` (Settings, "Chat execution") keeps
  the old in-process behaviour. The cluster map lists services.
- Every other agent execution the backend did itself goes to a runner too:
  eval cases, replays, task decomposition, project graphs, playground worlds
  and scenarios, and the agent part of every entity chat, as jobs in a
  runner's mailbox (docs/services.md, "Jobs").
- A service's `budget_usd` is a money cap enforced per turn: a chat turn or
  job that reaches it ends as a failure that names the cap. A runner answers
  on its page and on its public address for the agent the message names
  (`agent_id`).
- The agent page gains Runs and Sessions tabs: the agent's runs from the
  same paged query as the Messages list, with a run started by a resident
  instance linking to that instance, and the sessions the agent took part in
  (`GET /api/sessions?agent_id=`). The agents list reads every agent's
  workspace capacity overrides in one request.
- The instance page reads like a chat: the instance's conversations, a
  message box fixed to the bottom of the screen with the page scrolling
  behind it, and Process and Access tabs for the carrier with its journal and
  for the inputs, the public address and its inbound secret.
- Capability guard switches. A per-agent checkbox on the Tools tab, "Lift the
  block for this agent: warn only" (`POST /api/agents/{id}/capability-override`),
  saves a blocked tool combination, own or reached through a delegate, as a
  warning; Settings, "Agent execution", gains the guard mode (block, warn,
  off; `CAPABILITY_GUARD`, read live) and the container requirement for a
  per-agent exemption (`CAPABILITY_OVERRIDE_REQUIRES_CONTAINER`). The agent
  page says when an exemption counts at save time only.
- The workspace page gains a Settings tab with what is configured per
  workspace, drawn by the same sections as the Settings page: agent
  execution, the tool policy, web access (the workspace's own domain lists,
  `/api/workspaces/{name}/web-policy`, which replace the global ones for its
  runs), personal memory, task assignment, secrets and the palette.

### Changed

- The memory section is called Memory instead of Shared Memory (Память,
  Speicher) in the navigation, the page, the dashboard card and the agent's
  memory tab, in all three languages.
- The two seeded memory blocks, persona and user, show their captions in the
  person's language; a block someone added keeps the caption it was given.
- The memory page's pool list and pool card end on the same line as the chat
  column beside them (one measurement, `useColumnHeight`), and the graph's
  visual view fills the card instead of growing past the screen.
- Every process keeps langchain_core from importing transformers and torch
  when it only needs a tokenizer check (common/import_guards.py), which cut
  the backend's and every runner's start time.
- Nodes are folded into instances. Run on an agent's page starts a resident
  instance (`POST /api/instances`, `ah instance start`): a process or
  container of its own that answers its mailbox in several conversations at
  once, wakes the moment a message is written, can take the agent's tasks, and
  can be published at a public address through the hub
  (`POST /api/external/{token}/messages`, answering in one call, with a poll
  URL or as a stream). `/api/nodes`, `ah node` and the Nodes page are removed;
  the deployment map is the Cluster page (`/api/cluster`, `/api/deployment`
  still answers). The service agent's node tools are now `list_instances`,
  `instance_logs`, `stop_instance` and `restart_instance`.
- The orchestrator page lost its cluster status card (the Cluster page holds
  that) and the routing history scrolls inside its card.
- The Tools tab of an agent: each tool is a compact card that toggles on
  click and turns green when on, up to six to a row; the tool's permission
  policy is picked inside its card and the default for other tools sits in
  the card header, saved with the tool list by the one button. The separate
  Tool policy card is gone; the recent decisions are a fold under the tools.
- The agent page gains a Behavior tab: the reasoning, clarification gate and
  self-delegation card, the response format card and the Secrets card moved
  there from the Tools tab, which now holds the tools, their policy, the
  delegation allowlist and the handoff card.
- The Tools tab also lists the tools the factory adds at build time on top
  of the record (`GET /api/agents/{id}/auto-tools`): the handoff tool once
  targets are set, think and the plan store, skills tools, `ask_user` behind
  the clarification gate, the shared memory pool tools, each as a read-only
  card naming the setting that brings it.
- Settings gains a Web search page: the provider behind
  the `web_search` tool (Brave, Tavily or Exa), its key and the results per
  call, plus the `fetch_url` limits and the global domain policy (deny list,
  opt-in allow list), written to `.env` and read live by the backend and
  every runner (docs/tools-and-capabilities.md, "Web search provider"). The
  workspace page's Settings tab gains "Web access": the workspace's own
  domain lists (`/api/workspaces/{name}/web-policy`), which replace the
  global ones for runs in that workspace.
- A model call that never reached its provider now says which provider, model
  and address were tried (`Cannot reach the model provider lmstudio (...) at
  http://localhost:1234: Connection error.`) in the chat's error events and
  the reply that closes the turn, instead of the client library's bare
  "Connection error."

### Fixed

- The memory card of an agent's overview says whether personal memory is in
  use: on and remembering the user, on but replaced by the agent's own pool,
  off, or off for the whole workspace. Before, an agent with personal memory
  and no pool of its own read "No memory". Switching it on the Memory tab
  updates the overview at once.
- Agent Connections on the Memory page counted nobody on the personal pool,
  since it only counted pools assigned to agents. It now counts the agents
  that reach the personal pool through the workspace's personal memory switch
  (on, with no pool of their own) and shows them as connected (personal).
  Pool usage reads "1 agent", not "1 agents".
- An entity chat that knows only its workspace's name (an agent's definition
  chat, the page chat) ran its agent on the global default model, skipping the
  model picked for the workspace in the header. The agent is now built in the
  workspace's folder (`workspace_operating_path`), so the workspace's model
  applies when one is set and the global default otherwise, in this process
  and on a runner replica alike.
- Saving a delegation that closes the lethal trifecta through a delegate
  answered with a 500 and the page showed nothing. It is now a 409 with the
  structured violation, and the Delegation card names the delegate and the
  tools it brings, as the Tools card already did for a tool.
- The agent, workspace and marketplace agent pages show the loading
  animation with their loading text under it, instead of the text alone.

### Upgrade notes

- Migration 0029 moves every node into the instance it carried and drops
  the `nodes` table; a node process that is running keeps running and is
  stopped from its instance page. Take `ah db backup` first on Postgres; a
  SQLite database is archived automatically before it migrates.
- Migrations 0030 and 0031 add the `services` and `service_events` tables, `service_id` on `instances` and `runs`, and `kind`, `payload`, `result` and `finished_at` on `instance_inbox`.

## [0.2.0] - 2026-09-30

### Added

- A spend report by API key, user, project, workspace, agent or model with
  CSV export (`GET /api/accounting/report`, the Costs page, `ah costs
  report`). Every new run records who launched it, the API key and the
  project, and runs created inside a launched run inherit both.
- Prices on the hub's own `/v1` answers, and a monthly money quota per API
  key, enforced on `/v1` and on every run launch with a 429.
- A registry of agents, flows, skills and MCP servers with an owner and a
  review status (the Agent registry page, `ah agent review`). With
  `AGENTS_HUB_REGISTRY_REQUIRE_REVIEW` on, publishing waits for an
  administrator and an edit reopens the review; with
  `AGENTS_HUB_MCP_ALLOWLIST_ONLY` on, only MCP servers from the approved
  catalog attach and load tools (`ah mcp catalog`).
- `ah support-bundle` and a Health page button: version, doctor, health,
  migrations, masked config, recent errors, log tails and SLO status in one
  zip with secrets scrubbed. A runbook of twelve typical failures.
- Service level objectives for run start time (p95) and error rate: the
  Health page card, `/metrics`, Prometheus alert rules and an optional Helm
  PrometheusRule, and notification rules that fire once on a breach and once
  on recovery.
- "To eval case" on any run (agent, chat, flow, team, loop, scenario), with a
  dialog that asks what should have happened for a failed run, and
  `ah eval add-case --from-run`.
- A proposed prompt fix from an eval run's failed cases: a diff with a
  rationale, applied as a new agent version and rerun on the same columns,
  on request or by itself when a set turns it on.
- Releases: one semver version across the backend, the dashboard and the Helm
  chart, `scripts/release.py`, a release workflow that publishes versioned
  images to GHCR, `ah version` and `GET /api/system/version`.
- An automatic database archive before a SQLite database takes new schema
  migrations, kept in `.agents_hub/backups/` for a rollback.
- Conversations and integrations: an embeddable chat widget, agents as models
  on `/v1`, conversation handoff with history filters, workspace files by id
  with cited RAG answers, batch eval runs at half price, versioned skills
  synced from `.claude/skills`, and sandbox providers (docker, local, e2b,
  modal) with an enforced docker network fence.
- The agent loop's policies: a per-call tool permission policy, task outcomes
  graded against a rubric, agent version pins, steering a running turn,
  in-loop compaction and tool search, schema-validated structured output,
  fallback models, memory versions and guardrails.
- Environments, deployments, a per-run money cap and a firing journal with
  automatic pause.
- Delegation inside a task on a chosen model.

### Changed

- Every outcome grading is a run of its own, with its own cost, instead of
  being added to the run it graded.
- Model calls made beside the agent loop (policy classifier, guardrail judge,
  schema repair) are priced and count against the run's money cap.

### Security

- Stream tickets instead of tokens in WebSocket and SSE URLs, API rate limits,
  credentials only with an explicit CORS origin list, a budget that can fail
  closed, and fencing tokens on leases.

### Upgrade notes

- Schema migrations 0017 to 0026 and 0028 are added. Take `ah db backup` first on
  Postgres; a SQLite database is archived automatically before it migrates.
- The frontend's `package.json` and the Helm chart now carry the same version
  as `pyproject.toml`; the chart's image tags default to its `appVersion`.

## [0.1.0] - 2026-09-24

The first versioned state of the hub, everything up to commit `c655dde`:
agents, tasks, projects and workspaces from the terminal or the dashboard;
flows, teams, loops and scenarios; memory with RAG; evals and online evals;
identity with OIDC, SCIM, audit and API keys; Postgres, workers, leases and
the high availability deployment; local models and the hub as an
OpenAI-compatible provider; the browser service and the lab.

[Unreleased]: https://github.com/snooker155/agents_hub/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/snooker155/agents_hub/releases/tag/v0.1.0
