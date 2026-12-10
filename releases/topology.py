"""Where the hub runs, and how a release's containers are made to match.

The base installation is what ``docker compose up`` started: a ``backend``
and a ``frontend`` container. A release that becomes primary takes their
place, so its containers are made from theirs: the same variables, mounts,
published ports, networks and network aliases, with two differences. The
image is the release's own, and the checkout that the base mounts over
``/app`` is not mounted (the code is in the image); the state directory and
the ``.env`` file inside that checkout are mounted on their own instead, at
the paths the hub already resolves them from.

A preview is the opposite: nothing of the base's. Its own network, its own
empty state on a volume, no published port, no docker socket, agents run as
processes inside it. It shares only the settings of the ``.env`` file, so
its providers answer.

The templates are read from the running containers each time (``docker
inspect``) and never stored: they carry the provider keys.
"""
from __future__ import annotations

import logging
import os
import re
import socket
from typing import Any, Dict, List, Optional, Tuple

from . import docker_ops
from .models import BaseInfo, ContainerSpec, NetworkAttachment, Operation, Release, ReleaseConfig

log = logging.getLogger(__name__)

CODE_DIR = "/app"
STATE_DIR = "/app/.agents_hub"
HOME_DIR = "/hub-home"
PREVIEW_STATE_DIR = "/data/agents_hub"

_HEX_RE = re.compile(r"^[0-9a-f]{12,64}$")


def backend_name(release_id: str) -> str:
    return f"agents-hub-rel-{release_id}-backend"


def web_name(release_id: str) -> str:
    return f"agents-hub-rel-{release_id}-web"


def preview_backend_name(release_id: str) -> str:
    return f"agents-hub-pre-{release_id}-backend"


def preview_web_name(release_id: str) -> str:
    return f"agents-hub-pre-{release_id}-web"


def preview_network(release_id: str) -> str:
    return f"agents-hub-pre-{release_id}"


def preview_volume(release_id: str) -> str:
    return f"agents-hub-pre-{release_id}-state"


def switcher_name(op_id: str) -> str:
    return f"agents-hub-switch-{op_id}"


# ── reading a container ──────────────────────────────────────────────────────

def _destination(mount: str) -> str:
    parts = mount.split(":")
    return parts[1] if len(parts) >= 2 else ""


def _source(mount: str) -> str:
    return mount.split(":", 1)[0]


def _env_dict(entries: Optional[List[str]]) -> Dict[str, str]:
    out: Dict[str, str] = {}
    for entry in entries or []:
        key, sep, value = str(entry).partition("=")
        if sep and key:
            out[key] = value
    return out


def _mounts(info: Dict[str, Any]) -> List[str]:
    """The mounts as ``docker create -v`` takes them. ``HostConfig.Binds``
    keeps what was asked for (``Mounts[].Source`` is the daemon's rewrite of
    it on Docker Desktop); compose lists named volumes under
    ``HostConfig.Mounts``. Anonymous volumes of the image are left out."""
    host = info.get("HostConfig") or {}
    out: List[str] = []
    seen = set()
    for bind in host.get("Binds") or []:
        text = str(bind)
        dest = _destination(text)
        if dest and dest not in seen:
            seen.add(dest)
            out.append(text)
    for mount in host.get("Mounts") or []:
        if not isinstance(mount, dict) or mount.get("Type") not in ("bind", "volume"):
            continue
        source, dest = str(mount.get("Source") or ""), str(mount.get("Target") or "")
        if not source or not dest or dest in seen:
            continue
        seen.add(dest)
        out.append(f"{source}:{dest}" + (":ro" if mount.get("ReadOnly") else ""))
    if out:
        return out
    for mount in info.get("Mounts") or []:
        if not isinstance(mount, dict):
            continue
        kind, dest = mount.get("Type"), str(mount.get("Destination") or "")
        source = str(mount.get("Source") or "") if kind == "bind" else str(mount.get("Name") or "")
        if kind not in ("bind", "volume") or not source or not dest or _HEX_RE.match(source):
            continue
        out.append(f"{source}:{dest}" + ("" if mount.get("RW", True) else ":ro"))
    return out


def _ports(info: Dict[str, Any]) -> List[str]:
    out: List[str] = []
    bindings = (info.get("HostConfig") or {}).get("PortBindings") or {}
    for container_port, hosts in bindings.items():
        port, _, proto = str(container_port).partition("/")
        for binding in hosts or []:
            host_port = str((binding or {}).get("HostPort") or "")
            if not host_port:
                continue
            ip = str((binding or {}).get("HostIp") or "")
            spec = (f"{ip}:" if ip and ip not in ("0.0.0.0", "::") else "") + f"{host_port}:{port}"
            out.append(spec + (f"/{proto}" if proto and proto != "tcp" else ""))
    return out


def _networks(info: Dict[str, Any]) -> List[NetworkAttachment]:
    name = str(info.get("Name") or "").lstrip("/")
    container_id = str(info.get("Id") or "")
    out: List[NetworkAttachment] = []
    networks = (info.get("NetworkSettings") or {}).get("Networks") or {}
    for network, settings in networks.items():
        aliases: List[str] = []
        for alias in (settings or {}).get("Aliases") or []:
            alias = str(alias)
            # Docker adds the container's own id and name; a new container
            # gets its own, and must not answer to the old one's.
            if not alias or alias == name or (_HEX_RE.match(alias) and container_id.startswith(alias)):
                continue
            if alias not in aliases:
                aliases.append(alias)
        out.append(NetworkAttachment(name=str(network), aliases=aliases))
    return out


def spec_from_inspect(info: Dict[str, Any]) -> ContainerSpec:
    """A container as a spec that makes another one like it. The variables
    are the ones given at creation: what the image itself sets is left to
    the image, so a spec moved to a newer image takes that image's values."""
    config = info.get("Config") or {}
    host = info.get("HostConfig") or {}
    image_env = _env_dict(docker_ops.image_config(str(info.get("Image") or "")).get("Env"))
    env = {k: v for k, v in _env_dict(config.get("Env")).items() if image_env.get(k) != v}
    policy = host.get("RestartPolicy") or {}
    restart = str(policy.get("Name") or "no") or "no"
    if restart == "on-failure" and policy.get("MaximumRetryCount"):
        restart = f"on-failure:{int(policy['MaximumRetryCount'])}"
    cmd = config.get("Cmd")
    return ContainerSpec(
        name=str(info.get("Name") or "").lstrip("/"),
        image=str(config.get("Image") or info.get("Image") or ""),
        env=env,
        mounts=_mounts(info),
        ports=_ports(info),
        networks=_networks(info),
        group_add=[str(g) for g in host.get("GroupAdd") or []],
        extra_hosts=[str(h) for h in host.get("ExtraHosts") or []],
        cmd=[str(c) for c in cmd] if isinstance(cmd, list) and cmd else None,
        restart=restart,
        user=str(config.get("User") or ""),
        working_dir=str(config.get("WorkingDir") or ""),
        stop_timeout=int(config["StopTimeout"]) if config.get("StopTimeout") else None,
    )


# ── the base installation ────────────────────────────────────────────────────

def self_container() -> Optional[Dict[str, Any]]:
    """This process's own container, or None on a host (or when the daemon
    cannot be asked). Docker sets the hostname to the container id unless
    told otherwise, and compose does not tell it otherwise."""
    from common.hostnet import in_container
    if not in_container():
        return None
    for candidate in (os.environ.get("HOSTNAME", "").strip(), socket.gethostname()):
        if candidate:
            info = docker_ops.inspect(candidate)
            if info is not None:
                return info
    return None


def discover_base() -> BaseInfo:
    """Look at how this hub runs. Only a hub that is the base installation
    answers the question; a release's hub keeps what the registry holds."""
    from common.hostnet import in_container
    from common.paths import PROJECT_ROOT
    if not in_container():
        return BaseInfo(kind="host", host_root=str(PROJECT_ROOT), reason_code="host",
                        reason="The hub runs as a process on the host, not from docker compose: "
                               "versions can be built and previewed, but none can be made primary.")
    info = self_container()
    if info is None:
        return BaseInfo(kind="unknown", reason_code="no_socket",
                        reason="The hub runs in a container it cannot inspect: "
                                               "mount /var/run/docker.sock and add the socket's group.")
    labels = (info.get("Config") or {}).get("Labels") or {}
    project = str(labels.get("com.docker.compose.project") or "")
    backend = str(info.get("Name") or "").lstrip("/")
    if not project:
        return BaseInfo(kind="unknown", backend_container=backend, reason_code="not_compose",
                        reason="The hub's container was not started by docker compose.")
    service = str(labels.get("com.docker.compose.service") or "")
    if service != "backend":
        # The ha profile: several API replicas and workers share the state.
        # A switch stops one backend and starts one; it does not know how to
        # replace a set of them.
        return BaseInfo(kind="unknown", backend_container=backend,
                        reason_code="ha_service", reason_params={"service": service},
                        reason=f"The hub runs as the compose service {service!r}, one of several "
                               "processes on the same data: versions are switched only on the "
                               "single backend of the default compose file.")
    web = docker_ops.find_containers({"com.docker.compose.project": project,
                                      "com.docker.compose.service": "frontend"})
    if not web:
        return BaseInfo(kind="unknown", backend_container=backend,
                        reason_code="no_frontend", reason_params={"project": project},
                        reason=f"No frontend container in the compose project {project}.")
    host_root = os.environ.get("HOST_PROJECT_ROOT", "").strip().rstrip("/")
    if not host_root:
        for mount in _mounts(info):
            if _destination(mount) == CODE_DIR:
                host_root = _source(mount)
    return BaseInfo(kind="compose", backend_container=backend, web_container=web[0],
                    host_root=host_root)


# ── a release as the primary ─────────────────────────────────────────────────

def _labels(release: Release, role: str, service: str) -> Dict[str, str]:
    return {docker_ops.LABEL_RELEASE: release.id, docker_ops.LABEL_ROLE: role,
            "agents-hub.release-service": service, "agents-hub.release-commit": release.commit[:12]}


def primary_backend_spec(template: ContainerSpec, release: Release, host_root: str) -> ContainerSpec:
    """The release's backend in the base backend's place. Works from the
    base's container and from an earlier release's just the same."""
    spec = template.model_copy(deep=True)
    spec.name = backend_name(release.id)
    spec.image = release.backend_image
    code = [m for m in spec.mounts if _destination(m) == CODE_DIR]
    spec.mounts = [m for m in spec.mounts if _destination(m) != CODE_DIR]
    host_root = (host_root or (_source(code[0]) if code else "")).rstrip("/")
    destinations = {_destination(m) for m in spec.mounts}
    if host_root:
        # What the checkout mount used to bring along: the state directory
        # (still at the path HOST_PROJECT_ROOT rebases onto) and the folder
        # that holds .env, which the settings page writes.
        if STATE_DIR not in destinations:
            spec.mounts.append(f"{host_root}/.agents_hub:{STATE_DIR}")
        if HOME_DIR not in destinations:
            spec.mounts.append(f"{host_root}:{HOME_DIR}")
        spec.env.setdefault("AGENTS_HUB_ENV_FILE", f"{HOME_DIR}/.env")
    spec.env["AGENTS_HUB_RELEASE_ID"] = release.id
    spec.env["AGENTS_HUB_RELEASE_ROLE"] = "primary"
    spec.labels = _labels(release, "primary", "backend")
    return spec


def primary_web_spec(template: ContainerSpec, release: Release) -> ContainerSpec:
    spec = template.model_copy(deep=True)
    spec.name = web_name(release.id)
    spec.image = release.web_image
    spec.labels = _labels(release, "primary", "web")
    return spec


# ── a release as a preview ───────────────────────────────────────────────────

#: Set on every preview after the ``.env`` file, so nothing in that file
#: points the preview at what belongs to the primary.
def preview_env(release: Release, config: ReleaseConfig) -> Dict[str, str]:
    env = {
        "AGENTS_HUB_RELEASE_ID": release.id,
        "AGENTS_HUB_RELEASE_ROLE": "preview",
        "AGENTS_HUB_ROOT": PREVIEW_STATE_DIR,
        "AGENTS_HUB_ENV_FILE": f"{PREVIEW_STATE_DIR}/.env",
        # Its own SQLite, no shared broker or object store, no workers.
        "AGENTS_HUB_DATABASE_URL": "",
        "AGENTS_HUB_BROKER_URL": "",
        "AGENTS_HUB_BLOB_URL": "",
        "AGENTS_HUB_ROLE": "all",
        # No socket in a preview: agents run inside it, and call it back there.
        "AGENT_EXECUTION_MODE": "local",
        "AGENTS_HUB_CALLBACK_URL": "http://127.0.0.1:8000",
        "AGENTS_HUB_STATE_URL": "",
        "HOST_PROJECT_ROOT": "",
        "AGENTS_HUB_STATE_VOLUME": "",
        "AGENTS_HUB_STATE_SYNC_DIR": "",
        "PYTHONPATH": CODE_DIR,
    }
    if release.preview.url:
        env["AGENTS_HUB_PUBLIC_URL"] = release.preview.url
    return env


def preview_specs(release: Release, config: ReleaseConfig,
                  settings: Optional[Dict[str, str]] = None) -> Tuple[ContainerSpec, ContainerSpec]:
    """The two containers of a preview. ``settings`` is the hub's ``.env``
    as a dict (provider keys and the like); the preview's own variables go
    on top of it."""
    network = preview_network(release.id)
    backend = ContainerSpec(
        name=preview_backend_name(release.id), image=release.backend_image,
        env={**(settings or {}), **preview_env(release, config)},
        mounts=[f"{preview_volume(release.id)}:{PREVIEW_STATE_DIR}"],
        networks=[NetworkAttachment(name=network, aliases=["backend"])],
        extra_hosts=["host.docker.internal:host-gateway"],
        restart="unless-stopped", labels=_labels(release, "preview", "backend"),
    )
    web = ContainerSpec(
        name=preview_web_name(release.id), image=release.web_image,
        env={"BACKEND_SERVERS": "backend:8000"},
        networks=[NetworkAttachment(name=network, aliases=["web"])],
        restart="unless-stopped", labels=_labels(release, "preview", "web"),
    )
    return backend, web


# ── the switcher ─────────────────────────────────────────────────────────────

def switcher_spec(self_info: Dict[str, Any], op: Operation) -> ContainerSpec:
    """A one-off container that carries a switch through. It is this hub's
    own container again (same image, variables, mounts and socket group),
    with no port and no network: it only talks to the daemon and the state
    directory, and it outlives the hub that started it."""
    spec = spec_from_inspect(self_info)
    spec.image = str(self_info.get("Image") or spec.image)
    spec.name = switcher_name(op.id)
    spec.ports = []
    spec.networks = [NetworkAttachment(name="none")]
    spec.extra_hosts = []
    spec.restart = "no"
    spec.cmd = ["python", "-m", "releases.switcher", op.id]
    spec.working_dir = spec.working_dir or CODE_DIR
    spec.labels = {"agents-hub.release-switch": op.id}
    spec.stop_timeout = None
    return spec


__all__ = [
    "CODE_DIR", "HOME_DIR", "PREVIEW_STATE_DIR", "STATE_DIR", "backend_name", "discover_base",
    "preview_backend_name", "preview_env", "preview_network", "preview_specs", "preview_volume",
    "preview_web_name", "primary_backend_spec", "primary_web_spec", "self_container",
    "spec_from_inspect", "switcher_name", "switcher_spec", "web_name",
]
