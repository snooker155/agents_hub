# Versions of the hub

The hub can run a new version of itself next to the one in use, show it on
an address of its own, and then put it in the running one's place. If the
new version does not start, the old one comes back by itself. Going back
later is the same button on an earlier version.

All of it is on the **Deploy** tab of the system workspace's project,
**Agents Hub (copy)** (see [the system workspace](system-workspace.md)).
Every other project's Deploy tab is unchanged
([project deployments](project-deployments.md)).

A person presses the buttons. No agent tool builds a version or switches
one, and a run token cannot reach the routes.

## The pieces

- A **version** is the hub built from one commit of the system workspace's
  copy: two images, `agents-hub/release-<id>-backend` and
  `agents-hub/release-<id>-web`. It is named after its commit, `v-1a2b3c4`.
- The **base installation** is what `docker compose up` started from the
  checkout on the server. It is always in the list, and it is what the hub
  falls back to.
- The **primary** is the version the hub's domain goes to and the only one
  that runs on the hub's data. At the start it is the base installation.
- A **preview** is a version running beside the primary, on empty data of
  its own, at `<name>.<domain>`.
- The **edge** is a Caddy container, `agents-hub-edge`, in front of all of
  them. It sends the domain to the primary and each subdomain to its
  preview. Switching the domain is one validated reload of the edge.

## Setting it up

The hub has to run from `docker-compose.yml`, with the docker socket
mounted as the file ships. A hub started as a process on the host can build
and preview versions, but cannot make one primary; the tab says so.

Open the Deploy tab and fill in **Setup**:

- **Domain**: the name the hub answers at, `hub.example.com`. The DNS has
  to send both `hub.example.com` and `*.hub.example.com` to the server.
- **HTTPS**: *Automatic* has the edge obtain a Let's Encrypt certificate per
  host name (ports 80 and 443 must reach the edge). *Off* serves plain HTTP,
  for a proxy of your own in front that terminates TLS. *Self-signed* uses a
  local certificate authority.
- **Ports**: where the edge listens on the server, 80 and 443 by default.
  The base installation's own ports (8000 and 8080) stay as they are.
- **Open previews by a link with a token only**: on by default, see below.

Saving starts the edge. From then on, reach the hub through the domain and
not through port 8080: the domain is what follows a switch.

## Building a version

Choose a branch of the copy, which of the two previews follows the build
(see [the first setup of a preview](#the-first-setup-of-a-preview)), and
press **Build version**. The list holds the
`system/` branches the maintenance loop left, the copy's default branch and
what the copy fetched from its origin. Sync the copy on the Health page to
see new commits.

The build is `git archive <commit> | docker build -`, once for the backend
and once for the frontend, so the image holds exactly what git tracks at
that commit. It takes a few minutes the first time and less after, since
the dependency layers are cached. The build log is under **Logs**.

Building runs the version's code with the hub's own settings, and the
preview gets the provider keys. Read what the branch changes first: the
`[system]` task of a branch carries its diff.

## The preview

When the build is done the version starts as a preview and the tab shows
its address, `https://v-1a2b3c4.hub.example.com`, and **Open the preview**
opens it by its link (see [the link](#the-link-of-a-preview)).

A preview shares the settings of the `.env` file with the primary, so its
models answer, and nothing else:

- its own network, and no published port;
- its own empty state on a docker volume, its own SQLite database, whatever
  database the primary uses;
- no docker socket: agents run as processes inside it, and a project cannot
  be deployed from it;
- connectors, schedules and users of the primary do not exist in it.

It starts like a fresh installation, which is why it opens by its link
alone: without that, whoever finds the address is its administrator.

**Stop the preview** takes its containers down and keeps its data;
**Remove** deletes the preview, its data and the images.

### The link of a preview

A preview has a token, made when it first starts and kept from one start to
the next, and its link is its address with the token:
`https://v-1a2b3c4.hub.example.com/?preview_token=<token>`. **Open the
preview** opens the link, and **Copy the link with the token** copies it,
to send to somebody who should look at the version. There is no login and
no password to type.

The edge answers the link by keeping the token in a cookie of the preview's
own host (`ah_preview`, thirty days, not readable by scripts, sent over
HTTPS alone where the edge has TLS) and sending the browser on to the same
page without the token, so the token does not stay in the address bar or
the history. Every request that carries the cookie is let through; any
other is answered 401 with a line that says the preview opens by its link.
Whoever has the link can open the preview, so it is given only to somebody
who may manage versions: the page of anybody else shows the address
without it. To take a link back, remove the version (its next build has a
new token).

With **Open previews by a link with a token only** off, a preview answers
at its address to anyone.

A registry written when previews asked for a login and a password keeps
working: the password that was recorded is the preview's token.

### The first setup of a preview

A fresh installation opens on the first setup: the language, the look, a
model ([installation](installation.md)). On empty data every preview would,
and somebody who builds a version to look at one change would go through it
for each. So a preview is started one of two ways:

- **Without the first setup** (the default). The preview opens as a hub
  already set up: its first setup is finished for it, in the language and
  the look of the hub that started it. Its models answer as the primary's
  do, since the two share the `.env` settings.
- **With the first setup.** The preview opens on the first setup, as a new
  installation does. This is the one to pick for a version that changes the
  first setup itself. On a preview whose data already has it finished, it
  starts again.

The choice is beside **Build version**, for the preview that follows the
build, and the page offers the last one chosen. A stopped preview has two
buttons, **Start the preview** and **With the first setup**. The row of a
running preview says which it is.

The hub writes nothing into a preview's data, whose shape is the version's
own. Once the preview answers, it is asked through its own
`/api/first-run`, from inside its container, to finish the first setup or
to start it again, and only when it is not already as asked. So this works
for a version built from any commit that has the first setup. What the
preview answered is on its row: a preview with no model to call refuses to
finish ("connect a model first") and opens on the first setup, and the row
says why. A preview that signs people in (`multi` mode in the shared
settings) has no first setup and is left alone.

In the API a version's `preview` has `link` (empty for a caller who may
not manage versions, or when previews are open to all) and no `user`,
`password` or token of its own.

API: `POST /api/system/releases` takes `first_run` (`skip` by default, or
`setup`) beside `ref`; `POST /api/system/releases/{id}/start` takes it in
its body, and without it leaves the preview's first setup as its data has
it. A version's `preview` carries `first_run`, `first_run_result` (`done`,
`kept`, `failed`, empty while the preview is asked) and `first_run_note`.

A preview shows that the version starts and lets you try it. It does not
show how the version copes with your data: that first happens when it is
made primary, which is why that step undoes itself on failure.

## Making a version primary

**Make primary** asks once and then answers at once. The hub you are
looking at is replaced a moment later, so the switch is carried out by a
separate container that outlives it (`agents-hub-switch-<id>`,
`releases/switcher.py`). The tab keeps polling and shows each step:

1. the domain shows a page that says the hub is switching and reloads
   itself;
2. the version's preview is taken down;
3. the primary is stopped;
4. the SQLite database is copied aside, as the stopped primary left it;
5. the version starts on the hub's data;
6. when it answers, it is the primary and the domain goes to it.

The hub is unavailable for well under a minute when the version starts
normally.

The version's containers are made like the base installation's: the same
variables, mounts, published ports, networks and network aliases. Two
things differ. The image is the version's own, and the checkout is not
mounted over `/app`; the state directory and the folder with `.env` are
mounted on their own instead. So the version sees the same data, settings
and docker socket, and anything that reached the hub on port 8000 or 8080
still does.

Only one version runs on the data at any moment. Two hubs on one database
would run every schedule twice and could not both migrate it.

## When a version does not start

A version has five minutes to answer (`AGENTS_HUB_RELEASE_START_TIMEOUT`),
and one that exits is noticed at once. Then the switch is undone: the
version's containers are removed, the database copied in step 4 is put
back, the version that was stopped is started again and the domain returns
to it. The tab shows that the switch was undone, the reason and the end of
the version's log; the version is marked **Failed**. Nothing it wrote
stays.

## Rolling back

Every version that was primary before, and the base installation, has
**Roll back to this**. It is the same switch in the other direction, with
the same undo if the older version does not start.

What happens to the database depends on the schema:

- **The schema has not changed.** The older version starts on the data as
  it is. Nothing is lost.
- **The newer version migrated the schema.** The older build cannot open
  that database (see [deployment](deployment.md), "Rolling back"). The hub
  puts back the copy made when the older version was last stopped, so
  everything written to the database since then is lost. The tab says so,
  with the date of that copy, and asks again before it goes on. What the
  newer version had written is kept as a copy of its own.

Files under the state directory (workspaces, uploads) are not rolled back
in either case.

The copies are in `.agents_hub/releases/snapshots/`; the ten that the
newest switches point at are kept.

On Postgres the hub copies nothing. A version that migrates the schema can
still be made primary after a second confirmation, but a failed start is
then not undone for you, and a rollback over a schema change is refused:
restore your own backup as [deployment](deployment.md) describes.

## Reboots and docker compose

- A version that is primary restarts with the docker daemon
  (`unless-stopped`), as the edge does.
- While a version is primary the base installation's two containers are
  stopped, not removed. `docker compose up` on the server would start them
  again and collide with the version on ports 8000 and 8080. To go back to
  the checkout, roll back to the base installation on the tab.
- If the base installation is started by hand while the version that
  should be primary is not running (the way out when a version's hub is
  beyond reach), the hub notices at its start, names the base installation
  the primary again and points the domain at it.
- `git pull` in the checkout changes the base installation only. A version
  is its commit.
- A version built from a commit that does not contain this feature could
  not switch back from its own page, so the tab does not offer to make it
  primary.

## API

Under `/api/system/releases`; every write needs an administrator under
`AUTH_MODE=multi`, and all of it answers 404 when `SYSTEM_WORKSPACE` is off.

- `GET ""`: the setup, the versions, the primary, the switch in progress
  and the history
- `PUT /config`: `{enabled, domain, tls, http_port, https_port, acme_email,
  preview_auth}`
- `GET /refs`: the branches a version can be built from
- `POST ""`: `{ref}`, build a version (202)
- `POST /{id}/start`, `POST /{id}/stop`: the preview
- `DELETE /{id}`: remove a version
- `GET /{id}/logs?source=build|backend|web&tail=`
- `GET /plan?target=`: what a switch to `target` would do, including
  whether a copy of the database would be put back
- `POST /switch`: `{target, confirm_data_loss}`, where `target` is a
  version id or `base` (202). A refusal carries its reason as the detail
  and a code in the `X-Release-Error` header.

The registry is a file, `.agents_hub/releases/registry.json`, and not a
database table: a rollback that puts an older database back must not take
the list of versions back with it.

## Settings

- `AGENTS_HUB_EDGE_IMAGE`: the edge's image, `caddy:2-alpine` by default.
- `AGENTS_HUB_RELEASE_BUILD_TIMEOUT`: seconds for one image build (1800).
- `AGENTS_HUB_RELEASE_START_TIMEOUT`: seconds a version gets to answer
  during a switch before it is undone (300).
- `AGENTS_HUB_RELEASE_STOP_TIMEOUT`: seconds the primary gets to stop (60).
- `AGENTS_HUB_RELEASE_PREVIEW_GRACE`: seconds a preview gets to answer
  before it is shown as not responding (300).

Related: [system-workspace](system-workspace.md), [deployment](deployment.md),
[project-deployments](project-deployments.md), [backup](backup.md),
[containers](containers.md).
