"""The edge: one small reverse proxy in front of every version of the hub.

It is what "switching the domain" means here. The edge answers for the
hub's domain and for one subdomain per preview, and sends each to the web
container of the version it belongs to:

    hub.example.com            -> the primary version
    v-1a2b3c4.hub.example.com  -> that preview (by its link with a token)

Making a version primary, or rolling back, rewrites the first line and
reloads the edge. Nothing else about the versions' containers changes, so a
switch of the domain is one validated reload.

The edge is a Caddy container (``agents-hub-edge``) the hub starts itself
and that restarts with the daemon. Its configuration is rendered from the
registry and handed over through ``docker exec`` (validated first, then
moved into place and reloaded), so the hub needs no folder in common with
it and a hub in a container configures it the same way one on the host
does. With ``tls: auto`` Caddy obtains a certificate per host name on its
own; the DNS has to send ``<domain>`` and ``*.<domain>`` to this machine.
"""
from __future__ import annotations

import logging
import os
from typing import Dict, List, Optional

from . import docker_ops
from .models import BASE, TOKEN_RE, Registry, Release

log = logging.getLogger(__name__)

EDGE_NAME = "agents-hub-edge"
EDGE_DATA_VOLUME = "agents-hub-edge-data"
EDGE_CONFIG_VOLUME = "agents-hub-edge-config"
LABEL_EDGE = "agents-hub.edge"
LABEL_LISTEN = "agents-hub.edge-listen"
CONFIG_PATH = "/etc/caddy/Caddyfile"

#: No style block and no script: a Caddyfile reads ``{...}`` as a placeholder.
MAINTENANCE_HTML = (
    '<!doctype html><html><head><meta charset="utf-8">'
    '<meta http-equiv="refresh" content="5"><title>Agents Hub</title></head>'
    '<body style="font-family:system-ui,sans-serif;text-align:center;padding:64px;color:#555">'
    '<p style="font-size:18px;color:#222">Agents Hub is switching versions.</p>'
    '<p>This page reloads on its own.</p></body></html>'
)


#: A preview opens by its link, ``<url>/?preview_token=<token>``: the edge
#: answers the link by keeping the token in a cookie of the preview's own
#: host and sending the browser to the same page without it, and lets in
#: every request that carries the cookie. No login and no password to type,
#: and nothing of the token stays in the address bar or the history.
TOKEN_PARAM = "preview_token"
TOKEN_COOKIE = "ah_preview"
#: How long a browser that opened the link keeps the access: thirty days.
TOKEN_COOKIE_SECONDS = 30 * 24 * 3600
#: What the edge says to a request without the cookie. No braces: a
#: Caddyfile reads ``{...}`` as a placeholder.
NO_TOKEN_TEXT = ("This preview opens by its link. Copy the link on the Deploy tab of the hub "
                 "that started the preview.")


def image() -> str:
    return os.environ.get("AGENTS_HUB_EDGE_IMAGE", "").strip() or "caddy:2-alpine"


# ── what the edge routes ─────────────────────────────────────────────────────

def primary_upstream(registry: Registry) -> Optional[str]:
    """``container:port`` the hub's own domain goes to, or None when the
    primary is something the edge cannot reach by name."""
    if registry.primary == BASE:
        if registry.base.kind == "compose" and registry.base.web_container:
            return f"{registry.base.web_container}:80"
        return None
    release = registry.release(registry.primary)
    if release is None or not release.web_container:
        return None
    return f"{release.web_container}:80"


def previews(registry: Registry) -> List[Release]:
    return [r for r in registry.releases.values()
            if r.status in ("starting", "preview", "unhealthy") and r.preview.host
            and r.preview.web_container]


def _site(host: str, tls: str) -> str:
    return f"http://{host}" if tls == "off" else host


def _proxy(upstream: str) -> List[str]:
    # flush_interval -1: the chat and the run log are server-sent events.
    return [f"\treverse_proxy {upstream} {{", "\t\tflush_interval -1", "\t}"]


def _maintenance(indent: str = "\t") -> List[str]:
    return [
        f'{indent}header Content-Type "text/html; charset=utf-8"',
        f'{indent}header Retry-After "5"',
        f"{indent}respond <<HTML",
        f"{indent}{MAINTENANCE_HTML}",
        f"{indent}HTML 503",
    ]


def _refuse(indent: str = "\t") -> List[str]:
    return [f'{indent}header Content-Type "text/plain; charset=utf-8"',
            f'{indent}respond "{NO_TOKEN_TEXT}" 401']


def _behind_token(token: str, upstream: str, *, secure: bool) -> List[str]:
    """A preview's site that opens by its link: the link sets the cookie and
    goes on to the same page, the cookie lets a request through, and
    anything else is told how the preview opens. A token that is not what
    the hub makes (``TOKEN_RE``) lets nobody in: it would be written into
    the configuration as it is."""
    if not TOKEN_RE.match(token or ""):
        return _refuse()
    cookie = (f"{TOKEN_COOKIE}={token}; Path=/; Max-Age={TOKEN_COOKIE_SECONDS}; HttpOnly; SameSite=Lax"
              + ("; Secure" if secure else ""))
    return [
        f"\t@link query {TOKEN_PARAM}={token}",
        "\thandle @link {",
        f'\t\theader Set-Cookie "{cookie}"',
        "\t\tredir {path} 302",
        "\t}",
        f"\t@open header Cookie *{TOKEN_COOKIE}={token}*",
        "\thandle @open {",
        *[f"\t{line}" for line in _proxy(upstream)],
        "\t}",
        "\thandle {",
        *_refuse("\t\t"),
        "\t}",
    ]


def render(registry: Registry, *, maintenance: bool = False) -> str:
    """The Caddyfile for the registry as it stands. ``maintenance`` answers
    the hub's own domain with a page that reloads itself, for the minute a
    switch has both versions stopped."""
    config = registry.config
    lines: List[str] = ["{"]
    if config.tls == "off":
        lines.append("\tauto_https off")
    elif config.tls == "auto" and config.acme_email:
        lines.append(f"\temail {config.acme_email}")
    lines += ["}", ""]

    tls_line = ["\ttls internal"] if config.tls == "internal" else []
    upstream = primary_upstream(registry)
    if config.domain and (upstream or maintenance):
        lines.append(f"{_site(config.domain, config.tls)} {{")
        lines += tls_line
        if maintenance or not upstream:
            lines += _maintenance()
        else:
            lines += _proxy(upstream)
            # The primary restarting (or a switch that has just begun) is a
            # 502 from the proxy: show the same page instead of a bare error.
            lines += ["\thandle_errors 502 503 504 {"] + _maintenance("\t\t") + ["\t}"]
        lines += ["}", ""]

    for release in sorted(previews(registry), key=lambda r: r.created_at):
        lines.append(f"{_site(release.preview.host, config.tls)} {{")
        lines += tls_line
        upstream_of_preview = f"{release.preview.web_container}:80"
        if config.preview_auth:
            lines += _behind_token(release.preview.token, upstream_of_preview, secure=config.tls != "off")
        else:
            lines += _proxy(upstream_of_preview)
        lines += ["}", ""]
    return "\n".join(lines)


# ── the container ────────────────────────────────────────────────────────────

def _listen(registry: Registry) -> str:
    config = registry.config
    return f"{config.tls}:{config.http_port}:{config.https_port}"


def ensure(registry: Registry) -> None:
    """Make the edge container exist and run, listening where the
    configuration says. Recreated when the ports or the TLS mode changed;
    its certificates and its last configuration are on volumes and stay."""
    config = registry.config
    want = _listen(registry)
    info = docker_ops.inspect(EDGE_NAME)
    if info is not None:
        labels = (info.get("Config") or {}).get("Labels") or {}
        running = bool((info.get("State") or {}).get("Running"))
        if labels.get(LABEL_LISTEN) == want:
            if not running:
                docker_ops.start(EDGE_NAME)
            return
        docker_ops.remove(EDGE_NAME)
    cmd = ["docker", "run", "--detach", "--name", EDGE_NAME, "--restart", "unless-stopped",
           "--label", f"{LABEL_EDGE}=true", "--label", f"{LABEL_LISTEN}={want}",
           "-p", f"{config.http_port}:80",
           "-v", f"{EDGE_DATA_VOLUME}:/data", "-v", f"{EDGE_CONFIG_VOLUME}:/etc/caddy",
           "--add-host", "host.docker.internal:host-gateway"]
    if config.tls != "off":
        cmd += ["-p", f"{config.https_port}:443", "-p", f"{config.https_port}:443/udp"]
    cmd.append(image())
    docker_ops.check(docker_ops.run(cmd, timeout=300), "could not start the edge")


def _upstream_networks(registry: Registry) -> List[str]:
    """Every network the edge has to be on to reach what it routes to."""
    wanted: List[str] = []
    upstream = primary_upstream(registry)
    if upstream:
        info = docker_ops.inspect(upstream.rsplit(":", 1)[0])
        networks = ((info or {}).get("NetworkSettings") or {}).get("Networks") or {}
        wanted += [str(name) for name in networks if name not in ("none", "host")][:1]
    for release in previews(registry):
        if release.preview.network:
            wanted.append(release.preview.network)
    return list(dict.fromkeys(wanted))


def apply(registry: Registry, *, maintenance: bool = False) -> Optional[str]:
    """Bring the edge in line with the registry. Returns an error string, or
    None; the configuration in force is left alone when the new one does not
    validate."""
    if not registry.config.enabled or not registry.config.domain:
        return None
    try:
        ensure(registry)
    except docker_ops.DockerError as exc:
        return str(exc)
    for network in _upstream_networks(registry):
        if not docker_ops.connect(network, EDGE_NAME):
            log.warning("the edge could not join the network %s", network)
    text = render(registry, maintenance=maintenance)
    staged = f"{CONFIG_PATH}.next"
    written = docker_ops.exec_in(EDGE_NAME, ["sh", "-c", f"cat > {staged}"], input=text)
    if written.returncode != 0:
        return f"could not hand the configuration to the edge: {(written.stderr or '').strip()[-400:]}"
    valid = docker_ops.exec_in(EDGE_NAME, ["caddy", "validate", "--config", staged, "--adapter", "caddyfile"])
    if valid.returncode != 0:
        return f"the edge refused the configuration: {(valid.stderr or valid.stdout or '').strip()[-600:]}"
    loaded = docker_ops.exec_in(
        EDGE_NAME, ["sh", "-c", f"mv {staged} {CONFIG_PATH} && caddy reload --config {CONFIG_PATH} --adapter caddyfile"])
    if loaded.returncode != 0:
        return f"the edge did not reload: {(loaded.stderr or loaded.stdout or '').strip()[-600:]}"
    return None


def leave(network: str) -> None:
    """Take the edge off a preview's network, so the network can be removed."""
    docker_ops.run(["docker", "network", "disconnect", "--force", network, EDGE_NAME], timeout=60)


def status() -> Dict[str, object]:
    container_state, _ = docker_ops.state(EDGE_NAME)
    return {"container": EDGE_NAME, "state": container_state, "image": image()}


__all__ = ["EDGE_NAME", "TOKEN_COOKIE", "TOKEN_PARAM", "apply", "ensure", "image", "leave", "previews",
           "primary_upstream", "render", "status"]
