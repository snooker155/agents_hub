"""Releases: versions of the hub itself, under ``/api/system/releases``.
See docs/releases.md.

The Deploy tab of the system workspace's project is the only caller. Every
write needs an administrator (under ``AUTH_MODE=multi``), and no agent tool
reaches any of it: building a version runs its code with the hub's own
settings, and a switch replaces the running hub, so a person presses the
button. A run token cannot reach these routes at all (common/auth.py lets a
run call its relays and nothing else).

A build and a switch both answer at once (202) and are followed by polling
``GET /api/system/releases``: the build runs in a thread of this process,
the switch in a container of its own that outlives it
(releases/switcher.py).
"""
from __future__ import annotations

import logging
from typing import Optional

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

router = APIRouter(prefix="/api/system/releases", tags=["releases"])
log = logging.getLogger(__name__)


def _service():
    from releases import service
    return service


def _require_enabled() -> None:
    from common import system_workspace as sw
    if not sw.enabled():
        raise HTTPException(
            status_code=404,
            detail="The system workspace is turned off (SYSTEM_WORKSPACE=false).")


def _principal(request: Request):
    from common import identity
    return identity.request_principal(request)


def _is_admin(request: Request) -> bool:
    from common import identity
    try:
        identity.require_role(_principal(request), admin=True)
    except HTTPException:
        return False
    return True


def _require_admin(request: Request) -> None:
    from common import identity
    identity.require_role(_principal(request), admin=True)


def _by(request: Request) -> str:
    from common.auth import LOCAL_OPERATOR_ID
    principal = _principal(request)
    return principal.id if principal else LOCAL_OPERATOR_ID


def _raise(exc: Exception) -> None:
    service = _service()
    if isinstance(exc, service.ReleaseError):
        # The reason as plain text (what the page shows), the machine readable
        # code beside it in a header.
        raise HTTPException(status_code=exc.status, detail=str(exc),
                            headers={"X-Release-Error": exc.code} if exc.code else None)
    raise exc


async def _call(fn, *args, **kwargs):
    try:
        return await run_in_threadpool(fn, *args, **kwargs)
    except Exception as exc:  # noqa: BLE001 - ReleaseError becomes its status, the rest re-raises
        _raise(exc)


class ReleaseConfigIn(BaseModel):
    enabled: Optional[bool] = None
    domain: Optional[str] = None
    tls: Optional[str] = None
    http_port: Optional[int] = None
    https_port: Optional[int] = None
    acme_email: Optional[str] = None
    preview_auth: Optional[bool] = None


class ReleaseCreateIn(BaseModel):
    ref: str
    #: How the preview that follows the build opens: ``skip``, as a hub
    #: already set up (the default), or ``setup``, on the first setup.
    first_run: str = "skip"


class ReleaseStartIn(BaseModel):
    #: ``skip`` or ``setup``; without it the preview's first setup is left
    #: as its data has it.
    first_run: Optional[str] = None


class ReleaseSwitchIn(BaseModel):
    #: A version id, or ``base`` for the installation docker compose started.
    target: str
    confirm_data_loss: bool = False


@router.get("")
async def releases_status(request: Request):
    """The configuration, the versions, which one is primary, the switch in
    progress and the history. The previews' links, which carry their tokens,
    only for an administrator."""
    _require_enabled()
    return await _call(_service().describe, secrets_visible=_is_admin(request))


@router.put("/config")
async def releases_configure(body: ReleaseConfigIn, request: Request):
    """Set the domain and how the edge listens, and turn versions on or off.
    Turning them on starts the edge."""
    _require_enabled()
    _require_admin(request)
    await _call(_service().configure, body.model_dump())
    return await _call(_service().describe, secrets_visible=True)


@router.get("/refs")
async def releases_refs(request: Request):
    """The branches of the copy a version can be built from."""
    _require_enabled()
    return {"items": await _call(_service().refs)}


@router.post("", status_code=202)
async def releases_create(body: ReleaseCreateIn, request: Request):
    """Build a version from a branch or a commit of the copy and start its
    preview. Answers at once; the build goes on in the background."""
    _require_enabled()
    _require_admin(request)
    release = await _call(_service().create, body.ref, by=_by(request), first_run=body.first_run)
    from releases import registry as release_registry
    return _service().public_release(release, release_registry.load().config, secrets_visible=True)


@router.post("/{release_id}/start")
async def releases_start(release_id: str, request: Request, body: Optional[ReleaseStartIn] = None):
    """Start a built version's preview. ``first_run`` says which of the two
    it is: ``skip``, it opens as a hub already set up, or ``setup``, on the
    first setup, as a new installation does."""
    _require_enabled()
    _require_admin(request)
    await _call(_service().start_preview, release_id, (body.first_run if body else None) or None)
    return await _call(_service().describe, secrets_visible=True)


@router.post("/{release_id}/stop")
async def releases_stop(release_id: str, request: Request):
    _require_enabled()
    _require_admin(request)
    await _call(_service().stop_preview, release_id)
    return await _call(_service().describe, secrets_visible=True)


@router.delete("/{release_id}")
async def releases_remove(release_id: str, request: Request):
    _require_enabled()
    _require_admin(request)
    await _call(_service().remove, release_id)
    return await _call(_service().describe, secrets_visible=True)


@router.get("/{release_id}/logs")
async def releases_logs(release_id: str, request: Request, source: str = "build", tail: int = 200):
    """``source``: ``build``, ``backend`` or ``web``."""
    _require_enabled()
    _require_admin(request)
    return await _call(_service().logs, release_id, source, tail)


@router.get("/plan")
async def releases_plan(target: str, request: Request):
    """What making ``target`` the primary would do: whether it is allowed,
    and whether an older copy of the database would be put back."""
    _require_enabled()
    return await _call(_service().switch_plan, target)


@router.post("/switch", status_code=202)
async def releases_switch(body: ReleaseSwitchIn, request: Request):
    """Make a version (or ``base``) the primary. The same call promotes a
    new version and rolls back to an earlier one. Answers at once with the
    operation; the hub that answers is replaced a moment later."""
    _require_enabled()
    _require_admin(request)
    op = await _call(_service().request_switch, body.target, by=_by(request),
                     confirm_data_loss=body.confirm_data_loss)
    return op.model_dump(mode="json")


__all__ = ["router"]
