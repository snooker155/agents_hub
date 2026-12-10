"""The switch: one version of the hub takes the place of another.

    python -m releases.switcher <operation id>

A hub cannot carry its own replacement through: the first thing a switch
does is stop it. So the hub that was asked writes the operation into the
registry and starts this module in a one-off container of its own image
(releases/topology.py ``switcher_spec``), which outlives it.

Exactly one version runs on the real state at any time. The order:

1. the edge answers the hub's domain with a page that reloads itself;
2. the target's preview, if it has one running, is taken down;
3. the current primary is stopped;
4. the SQLite database is copied aside, as the current primary left it;
5. when the target's build is older than the schema, the database that
   version itself last left is put back (the hub that asked has checked
   that one exists and that the operator agreed to what is lost);
6. the target starts on the state, in containers made like the base's;
7. it is given time to answer. When it does, the registry names it primary
   and the edge sends the domain to it. When it does not, its containers
   are removed, the database of step 4 is put back, the version that was
   stopped is started again and the edge returns to it.

So a version that fails to start never becomes primary, and the one that
was running comes back on its own. Every step is written to the operation
record, which the page shows while it polls.

Nothing here opens the hub's database: it is copied as files, with no hub
running.
"""
from __future__ import annotations

import logging
import os
import shutil
import sys
import time
from pathlib import Path
from typing import List, Optional, Tuple

from . import docker_ops, edge, registry as reg, topology
from .models import BASE, ContainerSpec, Operation, Registry, SwitchRecord, now_iso

log = logging.getLogger(__name__)

#: How long the target gets to answer before the switch is undone.
START_TIMEOUT = int(os.environ.get("AGENTS_HUB_RELEASE_START_TIMEOUT", "300"))
STOP_TIMEOUT = int(os.environ.get("AGENTS_HUB_RELEASE_STOP_TIMEOUT", "60"))
POLL_SECONDS = 2.0
SNAPSHOTS_KEEP = 10
_DB_SUFFIXES = ("", "-wal", "-shm")


class SwitchError(RuntimeError):
    pass


# ── the operation record ─────────────────────────────────────────────────────

def _step(text: str) -> None:
    log.info("switch: %s", text)

    def apply(r: Registry) -> None:
        if r.operation is not None:
            r.operation.step(text)
    reg.mutate(apply)


def _containers(registry: Registry, version: str) -> Tuple[str, str]:
    """``(backend, web)`` container names of a version as the primary."""
    if version == BASE:
        return registry.base.backend_container, registry.base.web_container
    return topology.backend_name(version), topology.web_name(version)


# ── the database files ───────────────────────────────────────────────────────

def snapshot_database(op: Operation) -> Optional[str]:
    """Copy the SQLite files aside. Called with nothing running, so the copy
    is the database exactly as the stopped version left it. Returns the
    snapshot's name, or None when there is nothing to copy."""
    if op.database.kind != "sqlite" or not op.database.path:
        return None
    source = Path(op.database.path)
    if not source.is_file():
        return None
    target = reg.snapshots_dir() / op.id
    target.mkdir(parents=True, exist_ok=True)
    for suffix in _DB_SUFFIXES:
        part = source.with_name(source.name + suffix)
        if part.is_file():
            shutil.copy2(part, target / part.name)
    return op.id


def restore_database(op: Operation, snapshot: str) -> None:
    """Put a snapshot's files where the database is. The journal files that
    are there go first: a write-ahead log beside a database it does not
    belong to is how SQLite corrupts one."""
    source_dir = reg.snapshots_dir() / snapshot
    database = Path(op.database.path)
    if not (source_dir / database.name).is_file():
        raise SwitchError(f"the snapshot {snapshot} holds no database")
    for suffix in _DB_SUFFIXES:
        part = database.with_name(database.name + suffix)
        if part.exists():
            part.unlink()
    for suffix in _DB_SUFFIXES:
        part = source_dir / (database.name + suffix)
        if part.is_file():
            shutil.copy2(part, database.with_name(part.name))


def prune_snapshots(registry: Registry) -> List[str]:
    """Keep the snapshots the newest switches point at; delete the rest."""
    keep = [r.snapshot for r in registry.history if r.snapshot][-SNAPSHOTS_KEEP:]
    removed: List[str] = []
    folder = reg.snapshots_dir()
    if not folder.is_dir():
        return removed
    for entry in folder.iterdir():
        if entry.is_dir() and entry.name not in keep:
            shutil.rmtree(entry, ignore_errors=True)
            removed.append(entry.name)
    return removed


# ── stopping and starting a version ──────────────────────────────────────────

def templates(registry: Registry) -> Tuple[ContainerSpec, ContainerSpec]:
    """The specs a release's containers are made from: the base's containers
    when they still exist (stopped is fine), else the current primary's."""
    candidates = [_containers(registry, BASE)]
    if registry.primary != BASE:
        candidates.append(_containers(registry, registry.primary))
    for backend, web in candidates:
        backend_info, web_info = docker_ops.inspect(backend), docker_ops.inspect(web)
        if backend_info is not None and web_info is not None:
            return topology.spec_from_inspect(backend_info), topology.spec_from_inspect(web_info)
    raise SwitchError("neither the base installation's containers nor the primary's can be read, "
                      "so there is nothing to make the new containers like")


def _stop_grace(name: str) -> int:
    """How long a backend gets to stop: ours, or the container's own when it
    asks for longer (the state volume's copy back to the folder does)."""
    info = docker_ops.inspect(name) or {}
    own = (info.get("Config") or {}).get("StopTimeout")
    return max(STOP_TIMEOUT, int(own)) if isinstance(own, int) and own > 0 else STOP_TIMEOUT


def stop_version(registry: Registry, version: str) -> None:
    backend, web = _containers(registry, version)
    for name, grace in ((web, 15), (backend, _stop_grace(backend) if backend else STOP_TIMEOUT)):
        if name and not docker_ops.stop(name, grace):
            raise SwitchError(f"could not stop {name}")
    if version != BASE:
        # A release's containers hold nothing: its images and the state do.
        docker_ops.remove(web)
        docker_ops.remove(backend)


def start_version(registry: Registry, version: str,
                  specs: Optional[Tuple[ContainerSpec, ContainerSpec]]) -> Tuple[str, str]:
    backend, web = _containers(registry, version)
    if version == BASE:
        docker_ops.start(backend)
        docker_ops.start(web)
        return backend, web
    release = registry.release(version)
    if release is None or specs is None:
        raise SwitchError(f"the version {version} is not in the registry")
    backend_spec = topology.primary_backend_spec(specs[0], release, registry.base.host_root)
    web_spec = topology.primary_web_spec(specs[1], release)
    # Started with no restart policy: a version that crashes on start must
    # show as exited at once, not be restarted by the daemon for the whole
    # wait. keep_running() gives it one when it has answered.
    for spec in (backend_spec, web_spec):
        spec.restart = "no"
    docker_ops.create(backend_spec)
    docker_ops.start(backend_spec.name)
    docker_ops.create(web_spec)
    docker_ops.start(web_spec.name)
    return backend_spec.name, web_spec.name


def keep_running(version: str, backend: str, web: str) -> None:
    """A release that is the primary comes back after a crash or a reboot of
    the machine. The base installation keeps the policy compose gave it."""
    if version == BASE:
        return
    for name in (backend, web):
        if not docker_ops.set_restart(name, "unless-stopped"):
            log.warning("could not set a restart policy on %s", name)


def wait_healthy(backend: str, web: str, timeout: Optional[float] = None) -> Optional[str]:
    """Wait for both containers to answer. Returns what went wrong, or None."""
    timeout = START_TIMEOUT if timeout is None else timeout
    deadline = time.monotonic() + timeout
    while True:
        status, health = docker_ops.state(backend)
        if status in ("exited", "dead", "missing"):
            return f"the backend container is {status}"
        ready = status == "running" and health in ("healthy", "")
        if ready:
            probe = docker_ops.exec_in(
                backend, ["curl", "-fsS", "-o", "/dev/null", "http://localhost:8000/api/system/version"],
                timeout=20)
            if probe.returncode == 0:
                web_status, web_health = docker_ops.state(web)
                if web_status in ("exited", "dead", "missing"):
                    return f"the web container is {web_status}"
                if web_status == "running" and web_health in ("healthy", ""):
                    return None
        if time.monotonic() >= deadline:
            return f"it did not answer within {int(timeout)}s (backend {status}, health {health or 'none'})"
        time.sleep(POLL_SECONDS)


# ── the switch ───────────────────────────────────────────────────────────────

def _finish(op_id: str, state: str, error: Optional[str] = None,
            error_log: Optional[str] = None) -> None:
    def apply(r: Registry) -> None:
        if r.operation is None or r.operation.id != op_id:
            return
        r.operation.state = state  # type: ignore[assignment]
        r.operation.finished_at = now_iso()
        r.operation.error = error
        if error_log:
            r.operation.error_log = error_log[-20_000:]
    reg.mutate(apply)


def _apply_edge(*, maintenance: bool = False) -> None:
    error = edge.apply(reg.load(), maintenance=maintenance)
    if error:
        _step(f"the edge was not updated: {error}")


def execute(op_id: str) -> str:
    """Carry the pending operation through. Returns its final state."""
    registry = reg.load()
    op = registry.operation
    if op is None or op.id != op_id:
        raise SwitchError(f"no operation {op_id} in the registry")
    if op.state != "pending":
        raise SwitchError(f"the operation {op_id} is already {op.state}")
    source, target = op.source, op.target
    if target != BASE and registry.release(target) is None:
        _finish(op_id, "failed", f"the version {target} is not in the registry")
        return "failed"

    def running(r: Registry) -> None:
        if r.operation is not None:
            r.operation.state = "running"
    reg.mutate(running)

    # Read before anything stops: this is the last moment the daemon can
    # still tell us how the containers were made.
    try:
        specs = templates(registry)
    except SwitchError as exc:
        _finish(op_id, "failed", str(exc))
        return "failed"

    _step("the domain shows the switching page")
    _apply_edge(maintenance=True)

    snapshot: Optional[str] = None
    stopped = False
    try:
        release = registry.release(target) if target != BASE else None
        if release is not None and release.preview.backend_container:
            _step("stopping the target's preview")
            docker_ops.remove(release.preview.web_container)
            docker_ops.remove(release.preview.backend_container)

            def preview_down(r: Registry) -> None:
                rel = r.release(target)
                if rel is not None:
                    rel.preview.backend_container = ""
                    rel.preview.web_container = ""
                    rel.status = "stopped"
            reg.mutate(preview_down)

        _step(f"stopping {_name(registry, source)}")
        stop_version(registry, source)
        stopped = True

        snapshot = snapshot_database(op)
        _step(f"database copied aside as snapshot {snapshot}" if snapshot
              else "no database files to copy aside (not SQLite)")

        if op.database.restore_snapshot:
            _step(f"putting back the database of snapshot {op.database.restore_snapshot}")
            restore_database(op, op.database.restore_snapshot)

        _step(f"starting {_name(registry, target)}")
        backend, web = start_version(registry, target, specs)
        _step("waiting for it to answer")
        problem = wait_healthy(backend, web)
        if problem:
            raise SwitchError(f"{_name(registry, target)} did not come up: {problem}")
        keep_running(target, backend, web)
    except (SwitchError, docker_ops.DockerError, OSError) as exc:
        return _undo(op_id, registry, source, target, specs, snapshot, stopped, str(exc))

    def done(r: Registry) -> None:
        r.previous = source
        r.primary = target
        for version, status in ((target, "primary"), (source, "stopped")):
            rel = r.release(version) if version != BASE else None
            if rel is not None:
                rel.status = status  # type: ignore[assignment]
                rel.error = None
                if version == target:
                    rel.backend_container, rel.web_container = backend, web
                    rel.add_event("primary", f"made primary in place of {source}")
                else:
                    rel.backend_container = rel.web_container = ""
                    rel.add_event("replaced", f"{target} took its place")
        r.add_history(SwitchRecord(
            op_id=op_id, kind=op.kind, source=source, target=target, by=op.by, snapshot=snapshot,
            schema_before=op.database.schema_now, restored_snapshot=op.database.restore_snapshot))
        if r.operation is not None:
            r.operation.step(f"{_name(r, target)} is the primary")
    final = reg.mutate(done)
    _apply_edge()
    _finish(op_id, "done")
    prune_snapshots(final)
    return "done"


def _name(registry: Registry, version: str) -> str:
    if version == BASE:
        return "the base installation"
    release = registry.release(version)
    return f"version {release.label or version}" if release else f"version {version}"


def _undo(op_id: str, registry: Registry, source: str, target: str,
          specs: Optional[Tuple[ContainerSpec, ContainerSpec]], snapshot: Optional[str],
          stopped: bool, error: str) -> str:
    """The target is not coming up: put everything back as it was."""
    _step(f"failed: {error}")
    op = registry.operation
    assert op is not None
    backend, web = _containers(registry, target)
    error_log = docker_ops.logs(backend, 200) if docker_ops.inspect(backend) is not None else ""

    def mark(r: Registry) -> None:
        rel = r.release(target) if target != BASE else None
        if rel is not None:
            rel.status = "failed"
            rel.error = error[:2000]
            rel.backend_container = rel.web_container = ""
            rel.add_event("switch_failed", error)
    reg.mutate(mark)

    if not stopped:
        # Nothing of the running version was touched.
        _apply_edge()
        _finish(op_id, "failed", error, error_log)
        return "failed"
    try:
        _step(f"taking {_name(registry, target)} down again")
        if target == BASE:
            docker_ops.stop(web, 15)
            docker_ops.stop(backend, STOP_TIMEOUT)
        else:
            docker_ops.remove(web)
            docker_ops.remove(backend)
        if snapshot:
            _step(f"putting back the database of snapshot {snapshot}")
            restore_database(op, snapshot)
        _step(f"starting {_name(registry, source)} again")
        back_backend, back_web = start_version(registry, source, specs)
        problem = wait_healthy(back_backend, back_web)
        if problem:
            raise SwitchError(f"{_name(registry, source)} did not come back: {problem}")
        keep_running(source, back_backend, back_web)
    except (SwitchError, docker_ops.DockerError, OSError) as exc:
        _step(f"the previous version could not be restored: {exc}")
        _finish(op_id, "failed", f"{error}; and the previous version could not be restored: {exc}",
                error_log)
        return "failed"
    _step(f"{_name(registry, source)} is running again")
    _apply_edge()
    _finish(op_id, "rolled_back", error, error_log)
    return "rolled_back"


def main(argv: Optional[List[str]] = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) != 1:
        print("usage: python -m releases.switcher <operation id>", file=sys.stderr)
        return 2
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    # The hub that started us is still answering the request that did.
    time.sleep(float(os.environ.get("AGENTS_HUB_RELEASE_SWITCH_DELAY", "2")))
    try:
        state = execute(args[0])
    except SwitchError as exc:
        print(f"switch refused: {exc}", file=sys.stderr)
        return 2
    except Exception as exc:  # noqa: BLE001 - the record must say what happened
        log.exception("switch crashed")
        _finish(args[0], "failed", f"the switcher crashed: {type(exc).__name__}: {exc}")
        return 1
    print(f"switch {args[0]}: {state}")
    return 0 if state == "done" else 1


if __name__ == "__main__":
    raise SystemExit(main())


__all__ = ["SwitchError", "execute", "main", "prune_snapshots", "restore_database",
           "snapshot_database", "start_version", "stop_version", "templates", "wait_healthy"]
