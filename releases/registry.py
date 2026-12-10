"""The release registry on disk: ``<state>/releases/registry.json``.

A file under the state directory and not a database collection, for two
reasons. A rollback over a schema change puts an older database back, and
the registry (which version is primary, which snapshots exist) must not go
back with it. And the switcher (releases/switcher.py) reads and writes it
while no hub is running at all.

Every write goes through :func:`mutate`: an exclusive lock on a sidecar
file, a fresh read, the change, an atomic replace. The hub and the switcher
are two processes, so the lock is ``flock`` and not a thread lock.
"""
from __future__ import annotations

import json
import logging
import os
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Iterator, Optional

from common.paths import AGENTS_HUB_ROOT

from .models import Registry, now_iso

log = logging.getLogger(__name__)

_thread_lock = threading.RLock()


def root() -> Path:
    """``<state>/releases``: the registry, the build logs and the snapshots."""
    return Path(AGENTS_HUB_ROOT) / "releases"


def path() -> Path:
    return root() / "registry.json"


def snapshots_dir() -> Path:
    return root() / "snapshots"


def logs_dir() -> Path:
    return root() / "logs"


@contextmanager
def _locked() -> Iterator[None]:
    root().mkdir(parents=True, exist_ok=True)
    with _thread_lock:
        handle = open(root() / ".registry.lock", "a+")  # noqa: SIM115 - held for the block
        try:
            try:
                import fcntl
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
            except (ImportError, OSError):
                # No flock here (Windows, an odd filesystem): the thread lock
                # still serialises this process, which is the common case.
                log.debug("no file lock for the release registry", exc_info=True)
            yield
        finally:
            handle.close()


def _read() -> Registry:
    try:
        raw = json.loads(path().read_text(encoding="utf-8"))
    except FileNotFoundError:
        return Registry()
    except (OSError, ValueError):
        log.warning("the release registry at %s is unreadable; starting from an empty one", path(),
                    exc_info=True)
        return Registry()
    try:
        return Registry.model_validate(raw)
    except Exception:  # noqa: BLE001 - a registry from a newer build: keep going with what parses
        log.warning("the release registry at %s does not validate", path(), exc_info=True)
        return Registry()


def _write(registry: Registry) -> None:
    registry.updated_at = now_iso()
    target = path()
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(registry.to_dict(), indent=1, ensure_ascii=False), encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)  # it holds the previews' passwords
    except OSError:
        log.debug("could not restrict the registry's mode", exc_info=True)
    os.replace(tmp, target)


def load() -> Registry:
    with _locked():
        return _read()


def mutate(fn: Callable[[Registry], Any]) -> Registry:
    """Read, apply ``fn`` and write under the lock. ``fn`` changes the
    registry in place; what it returns is ignored."""
    with _locked():
        registry = _read()
        fn(registry)
        _write(registry)
        return registry


def exists() -> bool:
    return path().is_file()


def build_log_path(release_id: str) -> Path:
    return logs_dir() / f"{release_id}.build.log"


def read_tail(file: Path, lines: int = 200, max_chars: int = 200_000) -> str:
    try:
        data = file.read_bytes()
    except OSError:
        return ""
    text = data[-max_chars:].decode("utf-8", errors="replace")
    return "\n".join(text.splitlines()[-max(1, int(lines)):])


def release_id_env() -> Optional[str]:
    """The release this process runs as (set on a release's containers), or
    None for the base installation."""
    value = os.environ.get("AGENTS_HUB_RELEASE_ID", "").strip()
    return value or None


def release_role_env() -> str:
    """``preview``, ``primary`` or "" (the base installation)."""
    return os.environ.get("AGENTS_HUB_RELEASE_ROLE", "").strip().lower()


__all__ = ["build_log_path", "exists", "load", "logs_dir", "mutate", "path", "read_tail",
           "release_id_env", "release_role_env", "root", "snapshots_dir"]
