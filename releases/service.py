"""Releases, as the hub drives them: build a version from the system
workspace's copy, run it as a preview on a subdomain, ask for it to be made
primary, ask for a rollback, remove it. See docs/releases.md.

The routes (dashboard/backend/routes/releases.py) are the only callers:
there is no agent tool for any of this on purpose. A person presses the
button.

The switch itself is not done here. :func:`request_switch` checks that it
can be done, writes the operation into the registry and starts the switcher
(releases/switcher.py) in a container of its own, because the hub that
answers the request is the first thing the switch stops.
"""
from __future__ import annotations

import json
import logging
import os
import re
import secrets
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from . import docker_ops, edge, registry as reg, topology
from .models import (
    BASE, DatabasePlan, Operation, Registry, Release, ReleaseConfig, now_iso,
)

log = logging.getLogger(__name__)

BUILD_TIMEOUT = int(os.environ.get("AGENTS_HUB_RELEASE_BUILD_TIMEOUT", "1800"))
#: The two ways a preview opens (see "The first setup of a preview" below).
FIRST_RUN_SKIP = "skip"
FIRST_RUN_SETUP = "setup"
FIRST_RUN_MODES = (FIRST_RUN_SKIP, FIRST_RUN_SETUP)

#: How long a started preview is waited for before its first setup is left
#: as it is (the first start of a version migrates an empty database).
FIRST_RUN_WAIT_SECONDS = 300

#: How long a preview gets to answer before it is shown as not responding.
PREVIEW_GRACE_SECONDS = int(os.environ.get("AGENTS_HUB_RELEASE_PREVIEW_GRACE", "300"))
MAX_RELEASES = 20

_REF_RE = re.compile(r"^(?!-)[A-Za-z0-9._/@^~-]{1,200}$")


class ReleaseError(Exception):
    def __init__(self, message: str, status: int = 400, code: str = ""):
        super().__init__(message)
        self.status = status
        self.code = code


# ── who we are ───────────────────────────────────────────────────────────────

def role() -> str:
    """``preview`` for a hub that is itself a preview (it manages nothing),
    else ``controller``."""
    return "preview" if reg.release_role_env() == "preview" else "controller"


def current_version() -> str:
    """The version this process is: a release id, or ``base``."""
    return reg.release_id_env() or BASE


def _require_controller() -> None:
    if role() == "preview":
        raise ReleaseError("This hub is a preview of a version: versions are managed from the "
                           "primary hub.", 409, "preview")


def _copy_dir() -> Path:
    from common import system_workspace as sw
    try:
        return sw.copy_dir()
    except sw.SystemCopyError as exc:
        raise ReleaseError(str(exc), 409, "no_copy") from exc


def _git(args: List[str], repo: Path) -> str:
    from common import system_workspace as sw
    try:
        return sw._git(args, cwd=repo).stdout
    except sw.SystemCopyError as exc:
        raise ReleaseError(str(exc), 400) from exc


# ── the database, as this hub sees it ────────────────────────────────────────

def database_now() -> Dict[str, Any]:
    """Kind, path and the newest applied migration of the live database."""
    from common import db, migrations
    from common.paths import DB_FILE
    dialect = db.dialect()
    applied = migrations.applied_versions(db.get_conn(), dialect)
    return {"kind": "sqlite" if dialect == "sqlite" else dialect, "path": str(DB_FILE),
            "schema_now": max(applied) if applied else 0,
            "schema_latest": migrations.latest_version(dialect)}


def _own_build() -> Dict[str, Any]:
    from common import db, migrations
    from common.version import info
    return {**info(), "schema_latest": migrations.latest_version(db.dialect())}


# ── configuration ────────────────────────────────────────────────────────────

_CONFIG_KEYS = ("enabled", "domain", "tls", "http_port", "https_port", "acme_email", "preview_auth")


def refresh_base(registry: Registry) -> None:
    """Look again at how this hub runs (only the base installation can
    answer that) and note the build it is."""
    if current_version() != BASE:
        return
    base = topology.discover_base()
    try:
        own = _own_build()
        base.version = str(own.get("version") or "")
        base.git_sha = str(own.get("git_sha") or "")
        base.schema_latest = own.get("schema_latest")
    except Exception:  # noqa: BLE001 - the build facts are a nicety here
        log.debug("could not read this build's version", exc_info=True)
    registry.base = base


def configure(patch: Dict[str, Any]) -> Registry:
    _require_controller()
    current = reg.load()
    data = current.config.model_dump(mode="json")
    data.update({k: v for k, v in patch.items() if k in _CONFIG_KEYS and v is not None})
    try:
        updated = ReleaseConfig.model_validate(data)
    except Exception as exc:  # noqa: BLE001 - pydantic's message is the useful part
        raise ReleaseError(_validation_message(exc), 422) from exc
    if updated.enabled and not updated.domain:
        raise ReleaseError("Set the domain the hub answers at before turning versions on", 422)
    if updated.enabled:
        ok, reason = docker_ops.available()
        if not ok:
            raise ReleaseError(f"Docker is not available to the hub: {reason}", 409, "no_docker")

    def apply(r: Registry) -> None:
        r.config = updated
        refresh_base(r)
        for release in r.releases.values():
            _set_preview_address(release, updated)
            # A preview started while previews were open to all has no token:
            # it gets one before the edge starts asking for it.
            if updated.preview_auth and not release.preview.token:
                release.preview.token = new_preview_token()
    registry = reg.mutate(apply)
    if updated.enabled:
        error = edge.apply(registry)
        if error:
            raise ReleaseError(f"The configuration is saved, but the edge was not updated: {error}", 502,
                               "edge")
    return registry


def _validation_message(exc: Exception) -> str:
    errors = getattr(exc, "errors", None)
    if callable(errors):
        try:
            parts = []
            for err in errors():
                loc = ".".join(str(p) for p in err.get("loc", ()))
                msg = str(err.get("msg", "")).replace("Value error, ", "")
                parts.append(f"{loc}: {msg}" if loc else msg)
            if parts:
                return "; ".join(parts)
        except Exception:  # noqa: BLE001 - fall through to str(exc)
            log.debug("could not format validation errors", exc_info=True)
    return str(exc)


def new_preview_token() -> str:
    return secrets.token_urlsafe(24)


def preview_link(release: Release, config: ReleaseConfig) -> str:
    """The link a preview opens by: its address with its token, which the
    edge takes once and keeps in the browser (releases/edge.py). Empty when
    previews are open to all, or the preview has no address or no token."""
    if not (config.preview_auth and release.preview.url and release.preview.token):
        return ""
    return f"{release.preview.url}/?{edge.TOKEN_PARAM}={release.preview.token}"


def _set_preview_address(release: Release, config: ReleaseConfig) -> None:
    if config.domain and release.label:
        release.preview.host = f"{release.label}.{config.domain}"
        release.preview.url = config.origin(release.preview.host)
    else:
        release.preview.host = release.preview.url = ""


# ── what can be built ────────────────────────────────────────────────────────

def refs(limit: int = 100) -> List[Dict[str, Any]]:
    """The branches of the copy a version can be built from, newest first:
    the loop's ``system/`` branches, the default branch, and what the copy
    fetched from its origin."""
    repo = _copy_dir()
    out = _git(["for-each-ref", "--sort=-committerdate", f"--count={int(limit) * 2}",
                "--format=%(refname)%09%(objectname)%09%(committerdate:iso-strict)%09%(subject)",
                "refs/heads", "refs/remotes/origin"], repo)
    rows: List[Dict[str, Any]] = []
    seen = set()
    for line in out.splitlines():
        parts = line.split("\t", 3)
        if len(parts) < 4:
            continue
        refname, sha, date, subject = parts
        if refname.endswith("/HEAD"):
            continue
        if refname.startswith("refs/heads/"):
            short, kind = refname[len("refs/heads/"):], "local"
        else:
            short, kind = refname[len("refs/remotes/"):], "remote"
        if short in seen:
            continue
        seen.add(short)
        rows.append({"ref": short, "kind": kind, "commit": sha, "date": date, "subject": subject[:200],
                     "system": short.startswith("system/")})
    return rows[: int(limit)]


def _resolve(repo: Path, ref: str) -> Dict[str, str]:
    ref = (ref or "").strip()
    if not _REF_RE.match(ref):
        raise ReleaseError("That is not a branch, a tag or a commit of the copy", 422)
    from common import system_workspace as sw
    found = sw._git(["rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}"], cwd=repo, check=False)
    sha = (found.stdout or "").strip()
    if found.returncode != 0 or not re.fullmatch(r"[0-9a-f]{40,64}", sha):
        raise ReleaseError(f"The copy has no commit named {ref!r}: sync it first", 404, "no_ref")
    subject = _git(["log", "-1", "--format=%s", sha], repo).strip()
    return {"commit": sha, "subject": subject[:300]}


# ── building ─────────────────────────────────────────────────────────────────

_building: set = set()
_building_lock = threading.Lock()


def _update(release_id: str, **fields: Any) -> Optional[Release]:
    def apply(r: Registry) -> None:
        release = r.release(release_id)
        if release is None:
            return
        for key, value in fields.items():
            setattr(release, key, value)
        release.updated_at = now_iso()
    return reg.mutate(apply).release(release_id)


def _event(release_id: str, kind: str, detail: str = "") -> None:
    def apply(r: Registry) -> None:
        release = r.release(release_id)
        if release is not None:
            release.add_event(kind, detail)
    reg.mutate(apply)


def create(ref: str, *, by: Optional[str] = None, first_run: str = FIRST_RUN_SKIP) -> Release:
    """Register a version for a commit of the copy and start building it in
    the background. Answers at once; the record's status moves on.
    ``first_run`` is how the preview that follows the build opens
    (:func:`start_preview`)."""
    _require_controller()
    first_run = _first_run_mode(first_run)
    ok, reason = docker_ops.available()
    if not ok:
        raise ReleaseError(f"Docker is not available to the hub: {reason}", 409, "no_docker")
    repo = _copy_dir()
    resolved = _resolve(repo, ref)
    registry = reg.load()
    for existing in registry.releases.values():
        if existing.commit == resolved["commit"] and existing.status != "failed":
            raise ReleaseError(f"That commit is already version {existing.label}", 409, "exists")
    if len(registry.releases) >= MAX_RELEASES:
        raise ReleaseError(f"There are already {MAX_RELEASES} versions: remove one first", 409)
    release = Release(ref=ref.strip(), commit=resolved["commit"], subject=resolved["subject"],
                      status="building", created_by=by)
    release.label = f"v-{release.commit[:7]}"
    if any(r.label == release.label for r in registry.releases.values()):
        release.label = f"v-{release.commit[:7]}-{release.id[:4]}"
    release.backend_image = f"agents-hub/release-{release.id}-backend:latest"
    release.web_image = f"agents-hub/release-{release.id}-web:latest"
    _set_preview_address(release, registry.config)
    release.preview.first_run = first_run
    release.add_event("created", f"from {release.ref} at {release.commit[:12]}" + (f" by {by}" if by else ""))

    def add(r: Registry) -> None:
        r.releases[release.id] = release
    reg.mutate(add)
    with _building_lock:
        _building.add(release.id)
    threading.Thread(target=_build_guarded, args=(release.id, repo), name=f"release-build-{release.id}",
                     daemon=True).start()
    return release


def _build_guarded(release_id: str, repo: Path) -> None:
    try:
        build(release_id, repo)
    except Exception as exc:  # noqa: BLE001 - the record must say what happened
        log.exception("release %s: build crashed", release_id)
        _update(release_id, status="failed", error=f"{type(exc).__name__}: {exc}")
        _event(release_id, "build_failed", str(exc))
    finally:
        with _building_lock:
            _building.discard(release_id)


def _with_rag() -> str:
    try:
        from common.dotenv import read_env
        value = (os.environ.get("WITH_RAG") or read_env().get("WITH_RAG") or "false").strip().lower()
    except Exception:  # noqa: BLE001 - the default is the image without the extras
        value = "false"
    return "true" if value in ("1", "true", "yes") else "false"


def build(release_id: str, repo: Path) -> Release:
    """Build the two images of a version from its commit, read what the
    build knows about the schema, then start its preview."""
    release = reg.load().release(release_id)
    if release is None:
        raise ReleaseError("No such version", 404)
    log_file = reg.build_log_path(release_id)
    args = {"AGENTS_HUB_GIT_SHA": release.commit}
    _event(release_id, "build", "building the backend image")
    error = docker_ops.build_from_git(repo, release.commit, tag=release.backend_image, target="backend",
                                      build_args={**args, "WITH_RAG": _with_rag()}, log_file=log_file,
                                      timeout=BUILD_TIMEOUT)
    if error is None:
        _event(release_id, "build", "building the web image")
        error = docker_ops.build_from_git(repo, f"{release.commit}:dashboard/frontend",
                                          tag=release.web_image, target="nginx", build_args=args,
                                          log_file=log_file, timeout=BUILD_TIMEOUT)
    if error:
        _update(release_id, status="failed", error=error[:4000])
        _event(release_id, "build_failed", error)
        return reg.load().release(release_id) or release
    facts = probe_build(release.backend_image)
    _update(release_id, status="built", built_at=now_iso(), error=None,
            schema_latest=facts.get("schema_latest"), version=str(facts.get("version") or ""),
            manageable=facts.get("manageable"))
    _event(release_id, "built", f"schema {facts.get('schema_latest')}, version {facts.get('version') or '?'}")
    registry = reg.load()
    if registry.config.enabled and registry.config.domain:
        try:
            # As the person asked when they started the build.
            asked = (registry.release(release_id) or release).preview.first_run
            return start_preview(release_id, first_run=asked or None)
        except ReleaseError as exc:
            _update(release_id, error=str(exc))
            _event(release_id, "preview_failed", str(exc))
    return reg.load().release(release_id) or release


def probe_build(image: str) -> Dict[str, Any]:
    """Ask a built image which version it is and the newest migration it
    knows, by running its own code once with no state and no network."""
    try:
        from common import db
        dialect = db.dialect()
    except Exception:  # noqa: BLE001 - SQLite is what a default install runs
        dialect = "sqlite"
    code = ("import json, importlib.util; from common import migrations; "
            "from common.version import app_version; "
            f"print(json.dumps({{'schema_latest': migrations.latest_version({dialect!r}), "
            "'version': app_version(), "
            "'manageable': importlib.util.find_spec('releases') is not None}))")
    result = docker_ops.run(["docker", "run", "--rm", "--network", "none", "--entrypoint", "python",
                             image, "-c", code], timeout=120)
    if result.returncode != 0:
        log.warning("could not probe %s: %s", image, (result.stderr or "").strip()[-400:])
        return {}
    for line in reversed((result.stdout or "").splitlines()):
        try:
            data = json.loads(line)
        except ValueError:
            continue
        if isinstance(data, dict):
            return data
    return {}


# ── previews ─────────────────────────────────────────────────────────────────

def _settings_for_preview() -> Dict[str, str]:
    """The hub's ``.env`` as a dict, for the preview's providers to answer."""
    try:
        from common.dotenv import env_path, read_env
        path = env_path()
        return dict(read_env(path)) if path.is_file() else {}
    except Exception:  # noqa: BLE001 - a preview without the settings still starts
        log.debug("could not read the settings file for a preview", exc_info=True)
        return {}


# The first setup of a preview. A preview starts on empty data, so it opens
# on the first setup (common/first_run.py), as a new installation does: the
# language, the look, a model. Somebody who wants to look at one change goes
# through it for every version. So a start says which of two it is: ``skip``,
# the preview opens as a hub already set up, or ``setup``, it opens on the
# first setup. The hub does not write into the preview's data, whose shape
# is the version's own: once the preview answers it is asked, through its
# own ``/api/first-run``, to finish the first setup or to start it again.
# That works for a version built from any commit that has the first setup,
# with nothing added to it.

#: Run inside the preview's backend container (``python - <mode> <seconds>
#: <language> <theme>``), standard library only: any version has it. Waits
#: for the hub to answer, reads where its first setup is and changes it only
#: when it is not already as asked. Its last line is the outcome, as JSON.
_FIRST_RUN_SCRIPT = r"""
import json, os, sys, time, urllib.error, urllib.request

mode, wait = sys.argv[1], float(sys.argv[2])
language, theme = (sys.argv[3:5] + ["", ""])[:2]
URL = os.environ.get("AGENTS_HUB_FIRST_RUN_URL") or "http://127.0.0.1:8000/api/first-run"
HEADERS = {"Content-Type": "application/json"}
if os.environ.get("AGENTS_HUB_API_TOKEN"):
    # A hub that asks every caller for its token asks this one too.
    HEADERS["Authorization"] = "Bearer " + os.environ["AGENTS_HUB_API_TOKEN"]


def call(body=None):
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(URL, data=data, headers=HEADERS,
                                     method="POST" if body is not None else "GET")
    with urllib.request.urlopen(request, timeout=15) as response:
        return json.loads(response.read().decode() or "{}")


def said(error):
    try:
        return str(json.loads(error.read().decode()).get("detail") or "") or f"HTTP {error.code}"
    except Exception:
        return f"HTTP {error.code}"


def end(result, note=""):
    print(json.dumps({"result": result, "note": note}))
    sys.exit(0)


deadline = time.time() + wait
while True:
    try:
        status = call()
        break
    except urllib.error.HTTPError as error:
        end("failed", f"the preview does not answer about its first setup ({said(error)})")
    except Exception as error:
        if time.time() > deadline:
            end("failed", f"the preview did not answer in time ({error})")
        time.sleep(1)
if not status.get("applies"):
    end("kept", "this preview has no first setup (it signs people in)")
finished = not status.get("required")
if (mode == "skip") == finished:
    end("kept")
body = {"action": "finish" if mode == "skip" else "restart"}
if mode == "skip":
    body.update({k: v for k, v in (("language", language), ("theme", theme)) if v})
try:
    call(body)
except urllib.error.HTTPError as error:
    end("failed", said(error))
except Exception as error:
    end("failed", str(error))
end("done")
"""


def _first_run_mode(value: Optional[str]) -> str:
    mode = str(value or "").strip().lower()
    if mode not in FIRST_RUN_MODES:
        raise ReleaseError(f"first_run is one of {', '.join(FIRST_RUN_MODES)}", 400, "first_run")
    return mode


def _own_language_and_theme() -> Tuple[str, str]:
    """What this hub's own first setup chose, for a preview that skips its
    own to open in the same language and look."""
    try:
        from common import first_run
        doc = first_run.load()
        language = doc.get("language") if doc.get("language") in first_run.LANGUAGES else ""
        theme = doc.get("theme") if doc.get("theme") in first_run.THEMES else ""
        return str(language or ""), str(theme or "")
    except Exception:  # noqa: BLE001 - a preview without them starts in the defaults
        log.debug("could not read this hub's language and theme for a preview", exc_info=True)
        return "", ""


def settle_first_run(release_id: str, container: str, mode: str) -> Dict[str, str]:
    """Ask the started preview to finish its first setup (``skip``) or to
    start it again (``setup``), and record what became of it on the version.
    Blocks until the preview answers or :data:`FIRST_RUN_WAIT_SECONDS` pass."""
    language, theme = _own_language_and_theme() if mode == FIRST_RUN_SKIP else ("", "")
    outcome = {"result": "failed", "note": ""}
    try:
        done = docker_ops.exec_in(
            container, ["python", "-", mode, str(FIRST_RUN_WAIT_SECONDS), language, theme],
            input=_FIRST_RUN_SCRIPT, timeout=FIRST_RUN_WAIT_SECONDS + 60)
        lines = [line for line in (done.stdout or "").strip().splitlines() if line.strip()]
        try:
            said = json.loads(lines[-1]) if lines else {}
        except ValueError:
            said = {}
        if isinstance(said, dict) and said.get("result") in ("done", "kept", "failed"):
            outcome = {"result": str(said["result"]), "note": str(said.get("note") or "")[:500]}
        else:
            outcome["note"] = ((done.stderr or done.stdout or "").strip()[-500:]
                               or "the preview's container gave no answer")
    except Exception as exc:  # noqa: BLE001 - the preview runs either way; the record says what happened
        log.debug("release %s: the first setup of its preview was not settled", release_id, exc_info=True)
        outcome["note"] = str(exc)[:500]

    def apply(r: Registry) -> None:
        rel = r.release(release_id)
        # A preview stopped or started again meanwhile is not this start's to describe.
        if rel is None or rel.preview.backend_container != container or rel.preview.first_run != mode:
            return
        rel.preview.first_run_result = outcome["result"]
        rel.preview.first_run_note = outcome["note"]
        rel.add_event("first_run", f"{mode}: {outcome['result']}"
                      + (f" ({outcome['note']})" if outcome["note"] else ""))
    reg.mutate(apply)
    return outcome


def _settle_first_run_later(release_id: str, container: str, mode: str) -> None:
    """In a thread of its own: the start answers at once, and the preview
    takes its time to come up."""
    threading.Thread(target=settle_first_run, args=(release_id, container, mode),
                     name=f"release-first-run-{release_id}", daemon=True).start()


def start_preview(release_id: str, first_run: Optional[str] = None) -> Release:
    """Run a built version on its own network, its own empty state and its
    own subdomain. Nothing of the primary is shared but the settings.

    ``first_run`` is which of the two previews it is: ``skip``, it opens as
    a hub already set up; ``setup``, it opens on the first setup. Without it
    the preview's first setup is left as its data has it."""
    _require_controller()
    mode = _first_run_mode(first_run) if first_run else ""
    registry = reg.load()
    release = registry.release(release_id)
    if release is None:
        raise ReleaseError("No such version", 404)
    if not release.built:
        raise ReleaseError("The version is not built yet", 409)
    if release.status == "primary":
        raise ReleaseError("The version is the primary: it has no preview", 409)
    if registry.operation is not None and registry.operation.active:
        raise ReleaseError("A switch is in progress", 409, "busy")
    config = registry.config
    if not (config.enabled and config.domain):
        raise ReleaseError("Set the domain and turn versions on first", 409, "not_configured")
    for image in (release.backend_image, release.web_image):
        if not docker_ops.image_exists(image):
            raise ReleaseError(f"The image {image} is gone: build the version again", 409)

    # Kept from one start to the next: a link somebody was given stays good.
    token = release.preview.token or new_preview_token()

    def prepare(r: Registry) -> None:
        rel = r.release(release_id)
        if rel is None:
            return
        _set_preview_address(rel, r.config)
        rel.preview.token = token
        rel.preview.network = topology.preview_network(rel.id)
        rel.preview.volume = topology.preview_volume(rel.id)
        rel.preview.first_run, rel.preview.first_run_result, rel.preview.first_run_note = mode, "", ""
    release = reg.mutate(prepare).release(release_id) or release

    backend, web = topology.preview_specs(release, config, _settings_for_preview())
    try:
        docker_ops.network_ensure(release.preview.network)
        docker_ops.create(backend)
        docker_ops.start(backend.name)
        docker_ops.create(web)
        docker_ops.start(web.name)
    except docker_ops.DockerError as exc:
        docker_ops.remove(web.name)
        docker_ops.remove(backend.name)
        _update(release_id, status="failed", error=str(exc)[:4000])
        _event(release_id, "preview_failed", str(exc))
        raise ReleaseError(str(exc), 502) from exc

    def started(r: Registry) -> None:
        rel = r.release(release_id)
        if rel is None:
            return
        rel.status = "starting"
        rel.error = None
        rel.preview.backend_container, rel.preview.web_container = backend.name, web.name
        rel.preview.started_at = now_iso()
        rel.add_event("preview_started", rel.preview.url)
    registry = reg.mutate(started)
    error = edge.apply(registry)
    if error:
        _event(release_id, "edge_failed", error)
        _update(release_id, error=f"The preview runs, but the edge was not updated: {error}")
    if mode:
        _settle_first_run_later(release_id, backend.name, mode)
    return reg.load().release(release_id) or release


def stop_preview(release_id: str) -> Release:
    _require_controller()
    registry = reg.load()
    release = registry.release(release_id)
    if release is None:
        raise ReleaseError("No such version", 404)
    if release.status == "primary":
        raise ReleaseError("The version is the primary: roll back to stop it", 409)
    if release.status == "building":
        raise ReleaseError("The version is still building", 409)
    _take_preview_down(release)

    def stopped(r: Registry) -> None:
        rel = r.release(release_id)
        if rel is None:
            return
        rel.preview.backend_container = rel.preview.web_container = ""
        rel.preview.started_at = None
        if rel.status != "failed":
            rel.status = "stopped" if rel.built else rel.status
        rel.add_event("preview_stopped")
    registry = reg.mutate(stopped)
    edge.apply(registry)
    return registry.release(release_id) or release


def _take_preview_down(release: Release) -> None:
    docker_ops.remove(release.preview.web_container or topology.preview_web_name(release.id))
    docker_ops.remove(release.preview.backend_container or topology.preview_backend_name(release.id))


def remove(release_id: str) -> None:
    """Take a version off this machine: its preview, the preview's state,
    its images and its record. Refused for the primary and during a switch."""
    _require_controller()
    registry = reg.load()
    release = registry.release(release_id)
    if release is None:
        raise ReleaseError("No such version", 404)
    if registry.primary == release_id or release.status == "primary":
        raise ReleaseError("The version is the primary: make another one primary first", 409)
    if registry.operation is not None and registry.operation.active:
        raise ReleaseError("A switch is in progress", 409, "busy")
    with _building_lock:
        if release_id in _building:
            raise ReleaseError("The version is still building", 409)
    _take_preview_down(release)
    network = release.preview.network or topology.preview_network(release.id)
    edge.leave(network)
    docker_ops.network_remove(network)
    docker_ops.volume_remove(release.preview.volume or topology.preview_volume(release.id))
    for image in (release.backend_image, release.web_image):
        if image:
            docker_ops.image_remove(image)
    try:
        reg.build_log_path(release_id).unlink()
    except OSError:
        pass

    def drop(r: Registry) -> None:
        r.releases.pop(release_id, None)
        if r.previous == release_id:
            r.previous = None
    registry = reg.mutate(drop)
    edge.apply(registry)


def _grace_over(started_at: Optional[str]) -> bool:
    if not started_at:
        return True
    try:
        started = datetime.fromisoformat(started_at)
    except ValueError:
        return True
    if started.tzinfo is None:
        started = started.replace(tzinfo=timezone.utc)
    return datetime.now(timezone.utc) - started > timedelta(seconds=PREVIEW_GRACE_SECONDS)


def refresh() -> Registry:
    """Ask docker how every preview is doing and settle its status."""
    registry = reg.load()
    changes: Dict[str, str] = {}
    for release in registry.releases.values():
        if release.status not in ("starting", "preview", "unhealthy"):
            continue
        backend, backend_health = docker_ops.state(release.preview.backend_container)
        web, web_health = docker_ops.state(release.preview.web_container)
        up = (backend == "running" and backend_health in ("healthy", "")
              and web == "running" and web_health in ("healthy", ""))
        if up:
            status = "preview"
        elif backend == "running" and web == "running" and not _grace_over(release.preview.started_at):
            status = "starting"
        else:
            status = "unhealthy"
        if status != release.status:
            changes[release.id] = status
    if not changes:
        return registry

    def apply(r: Registry) -> None:
        for release_id, status in changes.items():
            rel = r.release(release_id)
            if rel is not None and rel.status in ("starting", "preview", "unhealthy"):
                rel.status = status  # type: ignore[assignment]
                rel.add_event("status", status)
    return reg.mutate(apply)


# ── switching ────────────────────────────────────────────────────────────────

def switch_plan(target: str, registry: Optional[Registry] = None) -> Dict[str, Any]:
    """What making ``target`` the primary would do, before anyone agrees to
    it: whether it can be done at all, and what happens to the database."""
    registry = registry or reg.load()
    plan: Dict[str, Any] = {"target": target, "source": registry.primary, "allowed": True,
                            "reason": "", "data_loss": False, "no_snapshot": False,
                            "restore_snapshot": None, "snapshot_at": None,
                            "kind": "promote"}
    def block(reason: str, code: str = "") -> Dict[str, Any]:
        plan.update(allowed=False, reason=reason, code=code)
        return plan

    if role() == "preview":
        return block("This hub is a preview: versions are managed from the primary hub.", "preview")
    if not registry.config.enabled:
        return block("Versions are not turned on.", "not_configured")
    if registry.base.kind != "compose":
        return block(registry.base.reason or "The hub does not run from docker compose.", "topology")
    if registry.operation is not None and registry.operation.active:
        return block("A switch is already in progress.", "busy")
    if target == registry.primary:
        return block("That version is already the primary.", "same")
    if target == BASE:
        target_schema = registry.base.schema_latest
    else:
        release = registry.release(target)
        if release is None:
            return block("No such version.", "missing")
        if not release.built:
            return block("The version is not built.", "not_built")
        if release.manageable is False:
            return block("This version was built from a commit without the version controls: once "
                         "primary, it could not switch back from its own page.", "not_manageable")
        for image in (release.backend_image, release.web_image):
            if not docker_ops.image_exists(image):
                return block(f"The image {image} is gone: build the version again.", "no_image")
        target_schema = release.schema_latest
    was_primary = target == BASE or any(rec.target == target for rec in registry.history)
    plan["kind"] = "rollback" if was_primary else "promote"

    try:
        database = database_now()
    except Exception as exc:  # noqa: BLE001 - without the ledger nothing can be promised
        return block(f"The database could not be read: {exc}", "database")
    plan["database"] = database
    plan["target_schema"] = target_schema
    schema_now = database["schema_now"]
    if target_schema is None:
        return block("The schema this version knows could not be read from its image: build it again.",
                     "schema_unknown")
    if target_schema < schema_now:
        # The target cannot open the database as it is now.
        if database["kind"] != "sqlite":
            return block(f"The database is at schema {schema_now} and this version knows {target_schema}. "
                         "On Postgres the hub does not restore a backup itself: see docs/deployment.md, "
                         "Rolling back.", "postgres_downgrade")
        record = registry.snapshot_left_by(target)
        if record is None or not (reg.snapshots_dir() / str(record.snapshot)).is_dir():
            return block(f"The database is at schema {schema_now}, this version knows {target_schema}, "
                         "and there is no copy of the database as this version left it.", "no_snapshot")
        plan.update(data_loss=True, restore_snapshot=record.snapshot, snapshot_at=record.at)
    elif target_schema > schema_now and database["kind"] != "sqlite":
        # It will migrate a database the hub cannot copy aside first.
        plan["no_snapshot"] = True
    return plan


def request_switch(target: str, *, by: Optional[str] = None,
                   confirm_data_loss: bool = False) -> Operation:
    """Start making ``target`` (a version id, or ``base``) the primary."""
    _require_controller()

    def see_base(r: Registry) -> None:
        refresh_base(r)
    registry = reg.mutate(see_base) if current_version() == BASE else reg.load()
    plan = switch_plan(target, registry)
    if not plan["allowed"]:
        raise ReleaseError(plan["reason"], 409, plan.get("code", ""))
    if (plan["data_loss"] or plan["no_snapshot"]) and not confirm_data_loss:
        raise ReleaseError(
            "This switch puts an older copy of the database back: everything written since "
            f"{plan['snapshot_at']} is lost. Confirm it to go on." if plan["data_loss"] else
            "This version migrates a database the hub cannot copy aside first, so a failed start "
            "cannot be undone automatically. Confirm it to go on.", 409, "confirm_data_loss")
    self_info = topology.self_container()
    if self_info is None:
        raise ReleaseError("The hub cannot inspect its own container, so it cannot start the switcher.",
                           409, "topology")
    database = plan["database"]
    op = Operation(kind=plan["kind"], source=registry.primary, target=target, by=by,
                   database=DatabasePlan(kind=database["kind"], path=database["path"],
                                         schema_now=database["schema_now"],
                                         restore_snapshot=plan["restore_snapshot"]))
    op.switcher_container = topology.switcher_name(op.id)
    op.step("switch requested" + (f" by {by}" if by else ""))

    def claim(r: Registry) -> None:
        if r.operation is not None and r.operation.active:
            raise ReleaseError("A switch is already in progress.", 409, "busy")
        r.operation = op
    reg.mutate(claim)

    for stale in _old_switchers():
        docker_ops.remove(stale)
    spec = topology.switcher_spec(self_info, op)
    try:
        docker_ops.create(spec)
        docker_ops.start(spec.name)
    except docker_ops.DockerError as exc:
        def failed(r: Registry) -> None:
            if r.operation is not None and r.operation.id == op.id:
                r.operation.state = "failed"
                r.operation.error = f"the switcher did not start: {exc}"
                r.operation.finished_at = now_iso()
        reg.mutate(failed)
        raise ReleaseError(f"The switcher did not start: {exc}", 502, "switcher") from exc
    return op


def _old_switchers() -> List[str]:
    result = docker_ops.run(["docker", "ps", "-a", "--filter", "label=agents-hub.release-switch",
                             "--filter", "status=exited", "--format", "{{.Names}}"], timeout=30)
    if result.returncode != 0:
        return []
    return [line.strip() for line in (result.stdout or "").splitlines() if line.strip()]


# ── reading ──────────────────────────────────────────────────────────────────

def logs(release_id: str, source: str = "build", tail: int = 200) -> Dict[str, Any]:
    release = reg.load().release(release_id)
    if release is None:
        raise ReleaseError("No such version", 404)
    tail = max(1, min(int(tail), 2000))
    if source == "build":
        return {"source": "build", "text": reg.read_tail(reg.build_log_path(release_id), tail)}
    if source not in ("backend", "web"):
        raise ReleaseError("source is build, backend or web", 422)
    if release.status == "primary":
        name = release.backend_container if source == "backend" else release.web_container
    else:
        name = release.preview.backend_container if source == "backend" else release.preview.web_container
    return {"source": source, "container": name, "text": docker_ops.logs(name, tail) if name else ""}


def public_release(release: Release, config: ReleaseConfig, *, secrets_visible: bool) -> Dict[str, Any]:
    """A version as the page gets it: never the preview's token by itself,
    and its link (the address with the token) only for a caller who may
    manage versions."""
    data = release.model_dump(mode="json")
    data["preview"].pop("token", None)
    data["preview"]["link"] = preview_link(release, config) if secrets_visible else ""
    data["built"] = release.built
    return data


def describe(*, secrets_visible: bool = False, refresh_status: bool = True) -> Dict[str, Any]:
    """Everything the page shows. The previews' links, which carry their
    tokens, only for a caller who may manage versions."""
    if role() == "preview":
        return {"role": "preview", "current": current_version(), "enabled": False,
                "config": ReleaseConfig().model_dump(mode="json"), "releases": [], "primary": None,
                "previous": None, "operation": None, "history": [], "base": None, "can_switch": False,
                "switch_blocked": "This hub is a preview of a version.",
                "switch_blocked_code": "preview", "switch_blocked_params": {}}
    registry = reg.load()
    if refresh_status and registry.config.enabled:
        try:
            registry = refresh()
        except Exception:  # noqa: BLE001 - a daemon that does not answer must not blank the page
            log.debug("could not refresh the previews", exc_info=True)
    config = registry.config
    releases = sorted(registry.releases.values(), key=lambda r: r.created_at, reverse=True)
    # Why no version can be made primary here: the sentence in English, and
    # the word for it the page says in its own language (BaseInfo.reason_code).
    blocked = ""
    blocked_code = ""
    blocked_params: Dict[str, str] = {}
    if not config.enabled:
        blocked, blocked_code = "Versions are not turned on.", "off"
    elif registry.base.kind != "compose":
        base = registry.base
        blocked = base.reason or "The hub does not run from docker compose."
        # A registry written before the codes existed has the sentence alone:
        # the kind still says which it is for a hub on the host.
        blocked_code = base.reason_code or ("host" if base.kind == "host" else "not_compose" if not base.reason else "")
        blocked_params = dict(base.reason_params)
    with _building_lock:
        building = sorted(_building)
    return {
        "role": "controller",
        "current": current_version(),
        "enabled": config.enabled,
        "config": config.model_dump(mode="json"),
        "primary": registry.primary,
        "previous": registry.previous,
        "primary_url": config.origin(config.domain) if config.domain else "",
        "base": registry.base.model_dump(mode="json"),
        "releases": [public_release(r, config, secrets_visible=secrets_visible) for r in releases],
        "operation": registry.operation.model_dump(mode="json") if registry.operation else None,
        "history": [h.model_dump(mode="json") for h in reversed(registry.history)][:20],
        "can_switch": not blocked,
        "switch_blocked": blocked,
        "switch_blocked_code": blocked_code,
        "switch_blocked_params": blocked_params,
        "building": building,
    }


# ── at the hub's start ───────────────────────────────────────────────────────

def on_startup() -> Dict[str, Any]:
    """Square the registry with what is true now that this hub has started.

    * A build cannot outlive the hub that ran it: one still marked building
      is marked failed.
    * A switch whose switcher is no longer running did not finish: it is
      marked failed, so the page does not wait for it forever.
    * The base installation started while the registry names a release the
      primary, and that release is not running: someone brought the base
      back by hand (``docker compose up`` after a reboot). The registry
      follows what runs.

    Never raises; returns what it changed, for the log.
    """
    changed: Dict[str, Any] = {}
    if role() == "preview" or not reg.exists():
        return changed
    try:
        registry = reg.load()
        op = registry.operation
        op_dead = False
        if op is not None and op.active:
            status, _ = docker_ops.state(op.switcher_container or topology.switcher_name(op.id))
            op_dead = status != "running"
        adopt = False
        me = current_version()
        if me == BASE and registry.primary != BASE and not (op is not None and op.active and not op_dead):
            status, _ = docker_ops.state(topology.backend_name(registry.primary))
            adopt = status != "running"

        def apply(r: Registry) -> None:
            for release in r.releases.values():
                if release.status == "building":
                    release.status = "failed"
                    release.error = "The hub restarted while this version was building."
                    release.add_event("build_failed", "interrupted by a restart of the hub")
                    changed.setdefault("builds_failed", []).append(release.id)
            if op_dead and r.operation is not None and r.operation.active:
                r.operation.state = "failed"
                r.operation.error = "The switcher stopped before the switch finished."
                r.operation.finished_at = now_iso()
                changed["operation_failed"] = r.operation.id
            if adopt:
                old = r.release(r.primary)
                if old is not None:
                    old.status = "stopped"
                    old.backend_container = old.web_container = ""
                    old.add_event("replaced", "the base installation was started by hand")
                changed["adopted_base_over"] = r.primary
                r.previous, r.primary = r.primary, BASE
            if me == BASE:
                refresh_base(r)
        registry = reg.mutate(apply)
        if registry.config.enabled:
            error = edge.apply(registry)
            if error:
                changed["edge_error"] = error
    except Exception:  # noqa: BLE001 - the hub starts without this
        log.warning("could not reconcile the release registry at startup", exc_info=True)
    return changed


__all__ = [
    "ReleaseError", "build", "configure", "create", "current_version", "database_now", "describe",
    "logs", "new_preview_token", "on_startup", "preview_link", "probe_build", "public_release", "refresh",
    "refresh_base", "refs", "remove",
    "request_switch", "role", "start_preview", "stop_preview", "switch_plan",
]
