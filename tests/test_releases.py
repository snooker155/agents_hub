"""Releases (releases/): versions of the hub itself, the edge that sends a
domain to one of them, and the switch that replaces the primary and puts it
back when the new one does not start.

Docker is a fake here: ``FakeDocker`` stands in for ``docker_ops.run`` and
keeps containers, images and networks in memory, so the tests see every
command the subsystem would have run and decide which containers come up.
The registry and the database files land under the per process temporary
state root tests/conftest.py sets up.
"""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path
from typing import Any, Dict, List, Optional

import pytest

from releases import docker_ops, edge, registry as reg, service, switcher, topology
from releases.models import (
    BASE, BaseInfo, ContainerSpec, DatabasePlan, NetworkAttachment, Operation, Registry, Release,
    ReleaseConfig, SwitchRecord,
)


# ── a daemon in memory ───────────────────────────────────────────────────────

def _done(cmd, code=0, out="", err=""):
    return subprocess.CompletedProcess(cmd, code, out, err)


class FakeDocker:
    def __init__(self) -> None:
        self.calls: List[List[str]] = []
        self.envs: List[Optional[Dict[str, str]]] = []
        self.containers: Dict[str, Dict[str, Any]] = {}
        self.images: Dict[str, Dict[str, Any]] = {}
        self.networks: set = set()
        #: Containers that exit as soon as they start.
        self.crash: set = set()
        self.exec_inputs: List[str] = []

    # helpers for the tests
    def add_container(self, name: str, *, image: str = "img", running: bool = True,
                      env: Optional[List[str]] = None, binds: Optional[List[str]] = None,
                      mounts: Optional[List[Dict[str, Any]]] = None,
                      ports: Optional[Dict[str, Any]] = None,
                      networks: Optional[Dict[str, Any]] = None,
                      labels: Optional[Dict[str, str]] = None, cmd: Optional[List[str]] = None,
                      group_add: Optional[List[str]] = None) -> None:
        self.containers[name] = {
            "Id": (name.encode().hex() + "0" * 64)[:64], "Name": f"/{name}", "Image": image,
            "State": {"Status": "running" if running else "exited", "Running": running,
                      "Health": {"Status": "healthy"}},
            "Config": {"Image": image, "Env": env or [], "Labels": labels or {}, "Cmd": cmd,
                       "User": "", "WorkingDir": "/app"},
            "HostConfig": {"Binds": binds or [], "Mounts": mounts or [], "PortBindings": ports or {},
                           "GroupAdd": group_add or [], "ExtraHosts": [],
                           "RestartPolicy": {"Name": "no"}},
            "NetworkSettings": {"Networks": networks or {}},
        }

    def ran(self, *words: str) -> List[List[str]]:
        return [c for c in self.calls if all(w in c for w in words)]

    def index(self, *words: str) -> int:
        for i, call in enumerate(self.calls):
            if all(w in call for w in words):
                return i
        raise AssertionError(f"no call with {words}")

    # the stand-in for docker_ops.run
    def __call__(self, cmd, *, timeout=120, input=None, env=None):  # noqa: A002
        self.calls.append(list(cmd))
        self.envs.append(env)
        args = cmd[1:]
        if cmd[0] != "docker":
            return _done(cmd, 127)
        if args[0] == "info":
            return _done(cmd, 0, "29.0.0\n")
        if args[:2] == ["image", "inspect"]:
            image = args[-1]
            if image not in self.images:
                return _done(cmd, 1, "", "No such image")
            return _done(cmd, 0, json.dumps([{"Config": self.images[image]}]))
        if args[0] == "inspect":
            name = args[-1]
            info = self.containers.get(name)
            if info is None:
                return _done(cmd, 1, "", f"No such container: {name}")
            if "--format" in args:
                health = (info["State"].get("Health") or {}).get("Status", "")
                return _done(cmd, 0, f"{info['State']['Status']}|{health}\n")
            return _done(cmd, 0, json.dumps([info]))
        if args[0] == "create":
            name = args[args.index("--name") + 1]
            rest = args[1:]
            # The image is the first word that is neither a flag nor a flag's value.
            takes_value = {"--name", "--restart", "--user", "--workdir", "--stop-timeout", "--label",
                           "-e", "-v", "-p", "--group-add", "--add-host", "--network", "--network-alias"}
            i, image, tail = 0, "", []
            while i < len(rest):
                if rest[i] in takes_value:
                    i += 2
                    continue
                image, tail = rest[i], rest[i + 1:]
                break
            self.add_container(name, image=image, running=False, cmd=tail or None)
            self.containers[name]["created_with"] = list(cmd)
            return _done(cmd, 0, "id\n")
        if args[0] == "start":
            name = args[-1]
            if name not in self.containers:
                return _done(cmd, 1, "", f"No such container: {name}")
            crashed = name in self.crash
            self.containers[name]["State"] = {
                "Status": "exited" if crashed else "running", "Running": not crashed,
                "Health": {"Status": "unhealthy" if crashed else "healthy"}}
            return _done(cmd, 0, name)
        if args[0] == "stop":
            name = args[-1]
            if name not in self.containers:
                return _done(cmd, 1, "", f"No such container: {name}")
            self.containers[name]["State"] = {"Status": "exited", "Running": False}
            return _done(cmd, 0, name)
        if args[0] == "rm":
            self.containers.pop(args[-1], None)
            return _done(cmd, 0)
        if args[0] == "exec":
            if input is not None:
                self.exec_inputs.append(input)
            return _done(cmd, 0, "Valid configuration\n")
        if args[0] == "logs":
            return _done(cmd, 0, "Traceback: boom\n")
        if args[0] == "ps":
            wanted = [a.split("=", 1)[1] for a in args if a.startswith("label=")]
            names = []
            for name, info in self.containers.items():
                labels = info["Config"]["Labels"]
                if all(("=" in w and labels.get(w.split("=", 1)[0]) == w.split("=", 1)[1])
                       or ("=" not in w and w in labels) for w in wanted):
                    names.append(name)
            return _done(cmd, 0, "\n".join(names) + "\n")
        if args[0] == "network":
            if args[1] == "inspect":
                return _done(cmd, 0 if args[-1] in self.networks else 1)
            if args[1] == "create":
                self.networks.add(args[-1])
            if args[1] == "rm":
                self.networks.discard(args[-1])
            return _done(cmd, 0)
        if args[0] == "run":
            if "hash-password" in args:
                return _done(cmd, 0, "$2a$14$hashhashhashhashhashhuabcdefghijklmnopqrstuvwxyz012345\n")
            if "--entrypoint" in args:
                return _done(cmd, 0, json.dumps({"schema_latest": 57, "version": "0.13.0"}) + "\n")
            if "--name" in args:
                name = args[args.index("--name") + 1]
                labels = dict(a.split("=", 1) for a in
                              (args[i + 1] for i, a in enumerate(args) if a == "--label"))
                self.add_container(name, image=args[-1], labels=labels)
            return _done(cmd, 0, "id\n")
        return _done(cmd, 0)


@pytest.fixture
def docker(monkeypatch):
    fake = FakeDocker()
    monkeypatch.setattr(docker_ops, "run", fake)
    return fake


@pytest.fixture(autouse=True)
def clean_registry(monkeypatch):
    shutil.rmtree(reg.root(), ignore_errors=True)
    monkeypatch.delenv("AGENTS_HUB_RELEASE_ID", raising=False)
    monkeypatch.delenv("AGENTS_HUB_RELEASE_ROLE", raising=False)
    monkeypatch.setattr(switcher, "POLL_SECONDS", 0.01)
    monkeypatch.setattr(switcher, "START_TIMEOUT", 0.2)
    yield
    shutil.rmtree(reg.root(), ignore_errors=True)


def _compose_base(docker: FakeDocker) -> None:
    """The two containers ``docker compose up`` leaves, as docker describes them."""
    docker.images["backend-image"] = {"Env": ["PATH=/usr/bin", "PYTHONPATH=/app", "AGENTS_HUB_VERSION="]}
    docker.images["web-image"] = {"Env": ["PATH=/usr/bin", "BACKEND_SERVERS=backend:8000"]}
    docker.add_container(
        "hub-backend-1", image="backend-image",
        env=["PATH=/usr/bin", "PYTHONPATH=/app", "AGENTS_HUB_VERSION=", "OPENAI_API_KEY=sk-secret",
             "HOST_PROJECT_ROOT=/srv/hub"],
        binds=["/srv/hub:/app", "/var/run/docker.sock:/var/run/docker.sock"],
        mounts=[{"Type": "volume", "Source": "hub_models_data", "Target": "/models-data", "ReadOnly": True}],
        ports={"8000/tcp": [{"HostIp": "", "HostPort": "8000"}]},
        networks={"hub_default": {"Aliases": ["hub-backend-1", "backend"]},
                  "hub_browser_net": {"Aliases": ["backend"]}},
        labels={"com.docker.compose.project": "hub", "com.docker.compose.service": "backend"},
        cmd=["python", "-m", "uvicorn", "dashboard.backend.main:app"], group_add=["999"])
    docker.add_container(
        "hub-frontend-1", image="web-image", env=["PATH=/usr/bin", "BACKEND_SERVERS=backend:8000"],
        ports={"80/tcp": [{"HostIp": "", "HostPort": "8080"}]},
        networks={"hub_default": {"Aliases": ["hub-frontend-1", "frontend"]}},
        labels={"com.docker.compose.project": "hub", "com.docker.compose.service": "frontend"})


def _registry(*, release_status: str = "preview", schema: int = 56) -> Release:
    """A registry with versions on, the compose base as primary and one built release."""
    release = Release(id="aaaa1111", label="v-abc1234", ref="system/x", commit="abc1234" + "0" * 33,
                      status=release_status, backend_image="agents-hub/release-aaaa1111-backend:latest",
                      web_image="agents-hub/release-aaaa1111-web:latest", schema_latest=schema,
                      built_at="2026-12-08T00:00:00+00:00")

    def setup(r: Registry) -> None:
        r.config = ReleaseConfig(enabled=True, domain="hub.example.com", tls="off")
        r.base = BaseInfo(kind="compose", backend_container="hub-backend-1",
                          web_container="hub-frontend-1", host_root="/srv/hub", schema_latest=56)
        r.releases[release.id] = release
    reg.mutate(setup)
    return release


def _database(tmp_path: Path, text: str = "as the base left it") -> Path:
    db = tmp_path / "agents_hub.db"
    db.write_text(text)
    (tmp_path / "agents_hub.db-wal").write_text("wal of " + text)
    return db


def _operation(db: Path, *, source: str = BASE, target: str = "aaaa1111",
               restore: Optional[str] = None) -> Operation:
    op = Operation(source=source, target=target,
                   database=DatabasePlan(kind="sqlite", path=str(db), schema_now=56,
                                         restore_snapshot=restore))

    def claim(r: Registry) -> None:
        r.operation = op
    reg.mutate(claim)
    return op


# ── the registry and the configuration ───────────────────────────────────────

def test_registry_round_trips_and_mutate_is_atomic():
    assert reg.load().primary == BASE and not reg.exists()

    def change(r: Registry) -> None:
        r.config.domain = "hub.example.com"
        r.releases["x"] = Release(id="x", label="v-1")
    reg.mutate(change)
    loaded = reg.load()
    assert loaded.config.domain == "hub.example.com" and loaded.releases["x"].label == "v-1"
    assert not list(reg.root().glob("*.tmp"))

    def boom(r: Registry) -> None:
        r.primary = "x"
        raise RuntimeError("no")
    with pytest.raises(RuntimeError):
        reg.mutate(boom)
    assert reg.load().primary == BASE


@pytest.mark.parametrize("given, kept", [
    ("Hub.Example.com", "hub.example.com"),
    ("https://hub.example.com/", "hub.example.com"),
    ("hub.localhost", "hub.localhost"),
])
def test_domain_is_normalised(given, kept):
    assert ReleaseConfig(domain=given).domain == kept


@pytest.mark.parametrize("bad", ["hub example.com", "hub_example.com", "-hub.example.com", "a" * 300])
def test_domain_is_refused(bad):
    with pytest.raises(ValueError):
        ReleaseConfig(domain=bad)


def test_origin_carries_the_port_only_when_it_is_not_the_default():
    assert ReleaseConfig(domain="h.io", tls="off").origin("h.io") == "http://h.io"
    assert ReleaseConfig(domain="h.io", tls="off", http_port=8088).origin("v.h.io") == "http://v.h.io:8088"
    assert ReleaseConfig(domain="h.io", tls="auto").origin("h.io") == "https://h.io"
    assert ReleaseConfig(domain="h.io", tls="auto", https_port=8443).origin("h.io") == "https://h.io:8443"


def test_configure_needs_a_domain_before_it_turns_on(docker):
    with pytest.raises(service.ReleaseError) as exc:
        service.configure({"enabled": True})
    assert exc.value.status == 422
    registry = service.configure({"enabled": True, "domain": "hub.example.com", "http_port": 8088})
    assert registry.config.enabled and registry.config.http_port == 8088
    assert registry.base.kind == "host"  # the tests run on the host
    # Turning versions on starts the edge and hands it a configuration.
    assert docker.ran("run", "--name", edge.EDGE_NAME)
    assert "8088:80" in docker.ran("run", "--name", edge.EDGE_NAME)[0]
    assert docker.exec_inputs and "auto_https off" in docker.exec_inputs[-1]


# ── reading a container, and making one like it ──────────────────────────────

def test_spec_from_inspect_keeps_what_was_given_and_drops_what_the_image_sets(docker):
    _compose_base(docker)
    spec = topology.spec_from_inspect(docker.containers["hub-backend-1"])
    assert spec.env == {"OPENAI_API_KEY": "sk-secret", "HOST_PROJECT_ROOT": "/srv/hub"}
    assert spec.mounts == ["/srv/hub:/app", "/var/run/docker.sock:/var/run/docker.sock",
                           "hub_models_data:/models-data:ro"]
    assert spec.ports == ["8000:8000"]
    # The container's own name is not an alias a new container should answer to.
    assert [(n.name, n.aliases) for n in spec.networks] == [
        ("hub_default", ["backend"]), ("hub_browser_net", ["backend"])]
    assert spec.group_add == ["999"] and spec.cmd[:3] == ["python", "-m", "uvicorn"]


def test_primary_backend_takes_the_state_and_the_env_file_but_not_the_checkout(docker):
    _compose_base(docker)
    release = Release(id="aaaa1111", backend_image="rel-backend", web_image="rel-web")
    template = topology.spec_from_inspect(docker.containers["hub-backend-1"])
    spec = topology.primary_backend_spec(template, release, "/srv/hub")
    assert spec.name == "agents-hub-rel-aaaa1111-backend" and spec.image == "rel-backend"
    assert "/srv/hub:/app" not in spec.mounts
    assert "/srv/hub/.agents_hub:/app/.agents_hub" in spec.mounts
    assert "/srv/hub:/hub-home" in spec.mounts
    assert "/var/run/docker.sock:/var/run/docker.sock" in spec.mounts
    assert spec.env["AGENTS_HUB_ENV_FILE"] == "/hub-home/.env"
    assert spec.env["AGENTS_HUB_RELEASE_ROLE"] == "primary"
    assert spec.env["OPENAI_API_KEY"] == "sk-secret"
    assert spec.ports == ["8000:8000"]
    assert spec.networks[0].aliases == ["backend"]
    # Made from an earlier release's container, the result is the same.
    again = topology.primary_backend_spec(spec, Release(id="bbbb2222", backend_image="b"), "/srv/hub")
    assert sorted(again.mounts) == sorted(spec.mounts)
    assert again.env["AGENTS_HUB_RELEASE_ID"] == "bbbb2222"


def test_preview_shares_the_settings_and_nothing_else():
    release = Release(id="aaaa1111", label="v-abc1234", backend_image="rel-backend", web_image="rel-web")
    release.preview.url = "https://v-abc1234.hub.example.com"
    config = ReleaseConfig(enabled=True, domain="hub.example.com", tls="auto")
    settings = {"OPENAI_API_KEY": "sk-secret", "AGENTS_HUB_DATABASE_URL": "postgresql://prod/db",
                "AGENT_EXECUTION_MODE": "docker", "HOST_PROJECT_ROOT": "/srv/hub"}
    backend, web = topology.preview_specs(release, config, settings)
    assert backend.env["OPENAI_API_KEY"] == "sk-secret"
    # Whatever the settings file says, a preview never reaches the primary's
    # database, never starts agent containers and never thinks it is the base.
    assert backend.env["AGENTS_HUB_DATABASE_URL"] == ""
    assert backend.env["AGENT_EXECUTION_MODE"] == "local"
    assert backend.env["HOST_PROJECT_ROOT"] == ""
    assert backend.env["AGENTS_HUB_PUBLIC_URL"] == "https://v-abc1234.hub.example.com"
    assert backend.mounts == ["agents-hub-pre-aaaa1111-state:/data/agents_hub"]
    assert not any("docker.sock" in m for m in backend.mounts)
    assert backend.ports == [] and web.ports == []
    assert backend.networks[0].name == web.networks[0].name == "agents-hub-pre-aaaa1111"


def test_values_travel_in_the_client_environment_not_on_the_command_line(docker):
    spec = ContainerSpec(name="c", image="img", env={"OPENAI_API_KEY": "sk-secret", "PATH": "/x"},
                         networks=[NetworkAttachment(name="n1", aliases=["a"]),
                                   NetworkAttachment(name="n2", aliases=["b"])])
    docker_ops.create(spec)
    created = docker.ran("create", "--name", "c")[0]
    assert "sk-secret" not in " ".join(created)
    assert "OPENAI_API_KEY" in created and "PATH=/x" in created
    assert docker.envs[docker.calls.index(created)] == {"OPENAI_API_KEY": "sk-secret"}
    # The first network at creation, the rest connected before the start.
    assert created[created.index("--network") + 1] == "n1"
    assert docker.ran("network", "connect", "--alias", "b", "n2", "c")


# ── the edge ─────────────────────────────────────────────────────────────────

def test_edge_sends_the_domain_to_the_primary_and_a_subdomain_to_each_preview():
    registry = Registry(config=ReleaseConfig(enabled=True, domain="hub.example.com", tls="auto",
                                             acme_email="ops@example.com"),
                        base=BaseInfo(kind="compose", web_container="hub-frontend-1"))
    release = Release(id="aaaa1111", label="v-abc1234", status="preview")
    release.preview.host = "v-abc1234.hub.example.com"
    release.preview.web_container = "agents-hub-pre-aaaa1111-web"
    release.preview.password_hash = "$2a$14$hash"
    registry.releases[release.id] = release

    text = edge.render(registry)
    assert "email ops@example.com" in text and "auto_https off" not in text
    root, preview = text.split("v-abc1234.hub.example.com {")
    assert "hub.example.com {" in root and "reverse_proxy hub-frontend-1:80" in root
    assert "flush_interval -1" in root
    assert "basic_auth" in preview and "preview $2a$14$hash" in preview
    assert "reverse_proxy agents-hub-pre-aaaa1111-web:80" in preview

    # The release becomes primary: the domain moves, its subdomain is gone.
    release.status, release.web_container = "primary", "agents-hub-rel-aaaa1111-web"
    registry.primary = release.id
    text = edge.render(registry)
    assert "reverse_proxy agents-hub-rel-aaaa1111-web:80" in text
    assert "hub-frontend-1" not in text and "v-abc1234.hub.example.com" not in text

    # During a switch the domain answers with the page that reloads itself.
    text = edge.render(registry, maintenance=True)
    assert "reverse_proxy" not in text and "switching versions" in text and "HTML 503" in text


def test_edge_without_tls_and_without_preview_passwords():
    registry = Registry(config=ReleaseConfig(enabled=True, domain="hub.localhost", tls="off",
                                             preview_auth=False),
                        base=BaseInfo(kind="host"))
    release = Release(id="aaaa1111", label="v-1", status="starting")
    release.preview.host, release.preview.web_container = "v-1.hub.localhost", "pre-web"
    release.preview.password_hash = "$2a$14$hash"
    registry.releases[release.id] = release
    text = edge.render(registry)
    assert "auto_https off" in text and "http://v-1.hub.localhost {" in text
    assert "basic_auth" not in text
    # A hub on the host has no web container the edge can name: no site for the domain.
    assert "http://hub.localhost {" not in text


def test_edge_keeps_the_old_configuration_when_the_new_one_does_not_validate(docker, monkeypatch):
    registry = Registry(config=ReleaseConfig(enabled=True, domain="hub.example.com"),
                        base=BaseInfo(kind="compose", web_container="hub-frontend-1"))
    real = docker.__call__

    def refusing(cmd, **kwargs):
        if "validate" in cmd:
            real(cmd, **kwargs)
            return _done(cmd, 1, "", "adapting config: unrecognized directive")
        return real(cmd, **kwargs)
    monkeypatch.setattr(docker_ops, "run", refusing)
    error = edge.apply(registry)
    assert error and "refused" in error
    assert not docker.ran("exec", "sh") or not any("caddy reload" in " ".join(c) for c in docker.calls)


# ── building and previewing ──────────────────────────────────────────────────

def test_start_preview_runs_two_containers_behind_a_password(docker, monkeypatch):
    monkeypatch.setattr(service, "_settings_for_preview", lambda: {"OPENAI_API_KEY": "sk-secret"})
    release = _registry(release_status="built")
    for image in (release.backend_image, release.web_image):
        docker.images[image] = {"Env": []}
    started = service.start_preview(release.id)
    assert started.status == "starting"
    assert started.preview.host == "v-abc1234.hub.example.com"
    assert started.preview.url == "http://v-abc1234.hub.example.com"
    assert started.preview.password and started.preview.password_hash.startswith("$2a$")
    assert docker.containers["agents-hub-pre-aaaa1111-backend"]["State"]["Running"]
    assert docker.containers["agents-hub-pre-aaaa1111-web"]["State"]["Running"]
    assert "agents-hub-pre-aaaa1111" in docker.networks
    # The edge joined the preview's network and got a site for its subdomain.
    assert docker.ran("network", "connect", "agents-hub-pre-aaaa1111", edge.EDGE_NAME)
    assert "http://v-abc1234.hub.example.com {" in docker.exec_inputs[-1]
    assert "sk-secret" not in " ".join(" ".join(c) for c in docker.calls)

    assert service.refresh().release(release.id).status == "preview"
    described = service.describe(secrets_visible=False)
    assert described["releases"][0]["preview"]["password"] == ""
    assert "password_hash" not in described["releases"][0]["preview"]
    assert service.describe(secrets_visible=True)["releases"][0]["preview"]["password"]

    stopped = service.stop_preview(release.id)
    assert stopped.status == "stopped"
    assert "agents-hub-pre-aaaa1111-backend" not in docker.containers
    assert "v-abc1234.hub.example.com" not in docker.exec_inputs[-1]


def test_a_preview_whose_container_exited_is_shown_as_not_responding(docker):
    release = _registry(release_status="built")
    for image in (release.backend_image, release.web_image):
        docker.images[image] = {"Env": []}
    docker.crash.add("agents-hub-pre-aaaa1111-backend")
    service.start_preview(release.id)
    assert service.refresh().release(release.id).status == "unhealthy"


def test_remove_takes_the_preview_its_state_and_its_images_away(docker):
    release = _registry(release_status="built")
    for image in (release.backend_image, release.web_image):
        docker.images[image] = {"Env": []}
    service.start_preview(release.id)
    service.remove(release.id)
    assert reg.load().releases == {}
    assert docker.ran("volume", "rm", "-f", "agents-hub-pre-aaaa1111-state")
    assert docker.ran("rmi", release.backend_image) and docker.ran("rmi", release.web_image)
    assert "agents-hub-pre-aaaa1111" not in docker.networks


def test_the_primary_cannot_be_removed(docker):
    release = _registry(release_status="primary")
    reg.mutate(lambda r: setattr(r, "primary", release.id))
    with pytest.raises(service.ReleaseError) as exc:
        service.remove(release.id)
    assert exc.value.status == 409


def test_a_preview_hub_manages_nothing(monkeypatch):
    monkeypatch.setenv("AGENTS_HUB_RELEASE_ROLE", "preview")
    assert service.describe()["role"] == "preview"
    with pytest.raises(service.ReleaseError) as exc:
        service.configure({"enabled": True, "domain": "hub.example.com"})
    assert exc.value.code == "preview"
    assert service.switch_plan("base")["allowed"] is False


# ── the plan of a switch ─────────────────────────────────────────────────────

def _images(docker: FakeDocker, release: Release) -> None:
    for image in (release.backend_image, release.web_image):
        docker.images[image] = {"Env": []}


def test_plan_refuses_a_hub_that_does_not_run_from_compose(docker, monkeypatch):
    release = _registry()
    _images(docker, release)
    reg.mutate(lambda r: setattr(r, "base", BaseInfo(kind="host", reason="on the host")))
    plan = service.switch_plan(release.id)
    assert plan["allowed"] is False and plan["code"] == "topology" and plan["reason"] == "on the host"


def test_plan_same_schema_is_a_plain_switch(docker, monkeypatch):
    release = _registry(schema=56)
    _images(docker, release)
    monkeypatch.setattr(service, "database_now",
                        lambda: {"kind": "sqlite", "path": "/x/agents_hub.db", "schema_now": 56})
    plan = service.switch_plan(release.id)
    assert plan["allowed"] and plan["kind"] == "promote"
    assert not plan["data_loss"] and plan["restore_snapshot"] is None


def test_plan_back_over_a_schema_change_needs_the_snapshot_that_version_left(docker, monkeypatch):
    release = _registry(schema=57)
    _images(docker, release)
    # The release is primary and has migrated the database to 57; the base knows 56.
    monkeypatch.setattr(service, "database_now",
                        lambda: {"kind": "sqlite", "path": "/x/agents_hub.db", "schema_now": 57})

    def promoted(r: Registry) -> None:
        r.primary, r.previous = release.id, BASE
        r.add_history(SwitchRecord(op_id="op1", source=BASE, target=release.id, snapshot="op1",
                                   at="2026-12-08T01:00:00+00:00"))
    reg.mutate(promoted)

    plan = service.switch_plan(BASE)
    assert plan["allowed"] is False and plan["code"] == "no_snapshot"  # the folder is not there

    (reg.snapshots_dir() / "op1").mkdir(parents=True)
    plan = service.switch_plan(BASE)
    assert plan["allowed"] and plan["kind"] == "rollback"
    assert plan["data_loss"] and plan["restore_snapshot"] == "op1"
    assert plan["snapshot_at"] == "2026-12-08T01:00:00+00:00"

    monkeypatch.setattr(service, "refresh_base", lambda r: None)
    with pytest.raises(service.ReleaseError) as exc:
        service.request_switch(BASE)
    assert exc.value.code == "confirm_data_loss"


def test_plan_refuses_a_version_that_could_not_switch_back(docker, monkeypatch):
    release = _registry()
    _images(docker, release)
    reg.mutate(lambda r: setattr(r.releases[release.id], "manageable", False))
    plan = service.switch_plan(release.id)
    assert plan["allowed"] is False and plan["code"] == "not_manageable"


def test_plan_on_postgres_never_goes_back_over_a_schema_change(docker, monkeypatch):
    release = _registry(schema=57)
    _images(docker, release)
    reg.mutate(lambda r: setattr(r, "primary", release.id))
    monkeypatch.setattr(service, "database_now",
                        lambda: {"kind": "postgres", "path": "", "schema_now": 57})
    plan = service.switch_plan(BASE)
    assert plan["allowed"] is False and plan["code"] == "postgres_downgrade"


def test_request_switch_starts_the_switcher_as_this_hub_again(docker, monkeypatch):
    _compose_base(docker)
    release = _registry(schema=56)
    _images(docker, release)
    monkeypatch.setattr(service, "database_now",
                        lambda: {"kind": "sqlite", "path": "/x/agents_hub.db", "schema_now": 56})
    monkeypatch.setattr(service, "refresh_base", lambda r: None)
    monkeypatch.setattr(topology, "self_container", lambda: docker.containers["hub-backend-1"])
    op = service.request_switch(release.id, by="anna")
    assert op.kind == "promote" and op.source == BASE and op.target == release.id
    assert reg.load().operation.id == op.id
    created = docker.ran("create", "--name", f"agents-hub-switch-{op.id}")[0]
    assert created[-4:] == ["python", "-m", "releases.switcher", op.id]
    # Its own mounts and socket group, but no port and no network.
    assert "/srv/hub:/app" in created and "/var/run/docker.sock:/var/run/docker.sock" in created
    assert "-p" not in created and created[created.index("--network") + 1] == "none"
    assert "sk-secret" not in " ".join(created)
    assert docker.containers[f"agents-hub-switch-{op.id}"]["State"]["Running"]

    with pytest.raises(service.ReleaseError) as exc:
        service.request_switch(release.id)
    assert exc.value.code == "busy"


# ── the switch ───────────────────────────────────────────────────────────────

def test_switch_makes_the_release_primary(docker, tmp_path):
    _compose_base(docker)
    release = _registry()
    db = _database(tmp_path)
    op = _operation(db)

    assert switcher.execute(op.id) == "done"

    registry = reg.load()
    assert registry.primary == release.id and registry.previous == BASE
    assert registry.operation.state == "done"
    promoted = registry.release(release.id)
    assert promoted.status == "primary"
    assert promoted.backend_container == "agents-hub-rel-aaaa1111-backend"
    # The base is stopped, not removed: rolling back starts it again.
    assert docker.containers["hub-backend-1"]["State"]["Status"] == "exited"
    assert docker.containers["hub-frontend-1"]["State"]["Status"] == "exited"
    assert docker.containers["agents-hub-rel-aaaa1111-backend"]["State"]["Running"]
    assert docker.containers["agents-hub-rel-aaaa1111-web"]["State"]["Running"]
    # One version on the state at a time: the base stops before the release starts.
    assert docker.index("stop", "hub-backend-1") < docker.index("start", "agents-hub-rel-aaaa1111-backend")
    # The release's backend is the base's with the image swapped.
    created = docker.containers["agents-hub-rel-aaaa1111-backend"]["created_with"]
    assert release.backend_image in created and "8000:8000" in created
    assert "/srv/hub/.agents_hub:/app/.agents_hub" in created and "/srv/hub:/app" not in created
    # No restart policy while it is on trial, one once it has answered.
    assert "--restart" not in created
    assert docker.index("update", "--restart", "unless-stopped", "agents-hub-rel-aaaa1111-backend") > \
        docker.index("start", "agents-hub-rel-aaaa1111-backend")
    # The database as the base left it is kept, and the history points at it.
    record = registry.history[-1]
    assert (record.source, record.target, record.snapshot) == (BASE, release.id, op.id)
    assert (reg.snapshots_dir() / op.id / "agents_hub.db").read_text() == "as the base left it"
    assert (reg.snapshots_dir() / op.id / "agents_hub.db-wal").exists()
    # The domain showed the switching page first and the release's web last.
    assert "switching versions" in docker.exec_inputs[0]
    assert "reverse_proxy agents-hub-rel-aaaa1111-web:80" in docker.exec_inputs[-1]


def test_a_release_that_does_not_start_never_becomes_primary(docker, tmp_path):
    _compose_base(docker)
    release = _registry()
    db = _database(tmp_path)
    op = _operation(db)
    docker.crash.add("agents-hub-rel-aaaa1111-backend")

    assert switcher.execute(op.id) == "rolled_back"

    registry = reg.load()
    assert registry.primary == BASE and registry.history == []
    assert registry.operation.state == "rolled_back"
    assert "did not come up" in registry.operation.error
    assert "Traceback: boom" in registry.operation.error_log
    failed = registry.release(release.id)
    assert failed.status == "failed" and "did not come up" in failed.error
    # Its containers are gone and the base runs again, on the database it left.
    assert "agents-hub-rel-aaaa1111-backend" not in docker.containers
    assert docker.containers["hub-backend-1"]["State"]["Running"]
    assert docker.containers["hub-frontend-1"]["State"]["Running"]
    assert db.read_text() == "as the base left it"
    assert "reverse_proxy hub-frontend-1:80" in docker.exec_inputs[-1]


def test_a_failed_start_puts_back_the_database_the_release_changed(docker, tmp_path, monkeypatch):
    _compose_base(docker)
    _registry()
    db = _database(tmp_path)
    op = _operation(db)
    real_start = switcher.start_version

    def migrate_then_crash(registry, version, specs):
        if version != BASE:
            db.write_text("migrated by the release")
            db.with_name("agents_hub.db-shm").write_text("its shared memory")
            raise docker_ops.DockerError("could not start")
        return real_start(registry, version, specs)
    monkeypatch.setattr(switcher, "start_version", migrate_then_crash)

    assert switcher.execute(op.id) == "rolled_back"
    assert db.read_text() == "as the base left it"
    assert db.with_name("agents_hub.db-wal").read_text() == "wal of as the base left it"
    # A journal file that was not in the snapshot does not stay beside it.
    assert not db.with_name("agents_hub.db-shm").exists()


def test_rollback_to_the_base_restores_the_snapshot_the_plan_names(docker, tmp_path):
    _compose_base(docker)
    release = _registry(release_status="primary", schema=57)
    # The release is primary: the base's containers are stopped, its own run.
    for name in ("hub-backend-1", "hub-frontend-1"):
        docker.containers[name]["State"] = {"Status": "exited", "Running": False}
    docker.add_container("agents-hub-rel-aaaa1111-backend", image=release.backend_image)
    docker.add_container("agents-hub-rel-aaaa1111-web", image=release.web_image)
    snapshot = reg.snapshots_dir() / "op1"
    snapshot.mkdir(parents=True)
    (snapshot / "agents_hub.db").write_text("as the base left it")

    def promoted(r: Registry) -> None:
        r.primary, r.previous = release.id, BASE
        r.add_history(SwitchRecord(op_id="op1", source=BASE, target=release.id, snapshot="op1"))
    reg.mutate(promoted)
    db = _database(tmp_path, "migrated to 57 by the release")
    op = _operation(db, source=release.id, target=BASE, restore="op1")

    assert switcher.execute(op.id) == "done"

    registry = reg.load()
    assert registry.primary == BASE and registry.previous == release.id
    assert registry.release(release.id).status == "stopped"
    assert db.read_text() == "as the base left it"
    assert not db.with_name("agents_hub.db-wal").exists()
    # What the release had written is kept as this switch's own snapshot.
    assert (reg.snapshots_dir() / op.id / "agents_hub.db").read_text() == "migrated to 57 by the release"
    assert docker.containers["hub-backend-1"]["State"]["Running"]
    assert "agents-hub-rel-aaaa1111-backend" not in docker.containers
    assert "reverse_proxy hub-frontend-1:80" in docker.exec_inputs[-1]


def test_switch_from_one_release_to_another_uses_the_base_as_the_template(docker, tmp_path):
    _compose_base(docker)
    first = _registry(release_status="primary")
    for name in ("hub-backend-1", "hub-frontend-1"):
        docker.containers[name]["State"] = {"Status": "exited", "Running": False}
    docker.add_container("agents-hub-rel-aaaa1111-backend", image=first.backend_image)
    docker.add_container("agents-hub-rel-aaaa1111-web", image=first.web_image)
    second = Release(id="bbbb2222", label="v-def5678", status="stopped", backend_image="b2", web_image="w2",
                     schema_latest=56, built_at="2026-12-08T02:00:00+00:00")

    def setup(r: Registry) -> None:
        r.primary = first.id
        r.releases[second.id] = second
    reg.mutate(setup)
    op = _operation(_database(tmp_path), source=first.id, target=second.id)

    assert switcher.execute(op.id) == "done"
    registry = reg.load()
    assert registry.primary == second.id and registry.previous == first.id
    assert "agents-hub-rel-aaaa1111-backend" not in docker.containers
    created = docker.containers["agents-hub-rel-bbbb2222-backend"]["created_with"]
    assert "b2" in created and "/srv/hub/.agents_hub:/app/.agents_hub" in created


def test_switch_refuses_an_operation_that_is_not_pending(docker, tmp_path):
    _compose_base(docker)
    _registry()
    op = _operation(_database(tmp_path))
    reg.mutate(lambda r: setattr(r.operation, "state", "done"))
    with pytest.raises(switcher.SwitchError):
        switcher.execute(op.id)
    with pytest.raises(switcher.SwitchError):
        switcher.execute("nope")
    assert not docker.ran("stop", "hub-backend-1")


def test_old_snapshots_are_pruned_but_the_ones_history_names_stay():
    registry = Registry()
    for i in range(switcher.SNAPSHOTS_KEEP + 3):
        (reg.snapshots_dir() / f"op{i}").mkdir(parents=True)
        registry.add_history(SwitchRecord(op_id=f"op{i}", source=BASE, target="x", snapshot=f"op{i}"))
    (reg.snapshots_dir() / "orphan").mkdir()
    removed = switcher.prune_snapshots(registry)
    assert sorted(removed) == ["op0", "op1", "op2", "orphan"]
    assert (reg.snapshots_dir() / f"op{switcher.SNAPSHOTS_KEEP + 2}").is_dir()


# ── at the hub's start ───────────────────────────────────────────────────────

def test_startup_marks_what_a_restart_cut_short(docker):
    release = _registry(release_status="building")
    op = Operation(source=BASE, target=release.id, state="running", switcher_container="gone")
    reg.mutate(lambda r: setattr(r, "operation", op))
    changed = service.on_startup()
    registry = reg.load()
    assert registry.release(release.id).status == "failed"
    assert registry.operation.state == "failed" and changed["operation_failed"] == op.id


def test_startup_follows_a_base_that_was_started_by_hand(docker):
    release = _registry(release_status="primary")
    reg.mutate(lambda r: setattr(r, "primary", release.id))
    changed = service.on_startup()  # we are the base, and the release's backend is not running
    registry = reg.load()
    assert changed["adopted_base_over"] == release.id
    assert registry.primary == BASE and registry.previous == release.id
    assert registry.release(release.id).status == "stopped"


def test_startup_leaves_a_running_release_as_the_primary(docker):
    release = _registry(release_status="primary")
    reg.mutate(lambda r: setattr(r, "primary", release.id))
    docker.add_container("agents-hub-rel-aaaa1111-backend")
    assert "adopted_base_over" not in service.on_startup()
    assert reg.load().primary == release.id


# ── what is not offered ──────────────────────────────────────────────────────

def test_the_ha_profile_is_not_switched(docker, monkeypatch):
    """Several API replicas and workers share the state there; a switch that
    stops one backend and starts one would leave the others running."""
    from common import hostnet
    monkeypatch.setattr(hostnet, "in_container", lambda: True)
    docker.add_container("hub-backend-api-1", labels={"com.docker.compose.project": "hub",
                                                      "com.docker.compose.service": "backend-api"})
    docker.add_container("hub-frontend-1", labels={"com.docker.compose.project": "hub",
                                                   "com.docker.compose.service": "frontend"})
    monkeypatch.setattr(topology, "self_container", lambda: docker.containers["hub-backend-api-1"])
    base = topology.discover_base()
    assert base.kind == "unknown" and "backend-api" in base.reason

    docker.containers["hub-backend-api-1"]["Config"]["Labels"]["com.docker.compose.service"] = "backend"
    monkeypatch.setenv("HOST_PROJECT_ROOT", "/srv/hub")
    base = topology.discover_base()
    assert (base.kind, base.web_container, base.host_root) == ("compose", "hub-frontend-1", "/srv/hub")


def test_the_hubs_own_copy_is_not_deployed_as_an_app():
    """Its compose file is the hub's: bringing it up as an app would start a
    second hub on the same ports. It is built as a version instead."""
    from common.system_workspace import PROJECT_ID
    from deployments import service as deployments
    from deployments.models import DeployService, ProjectDeployment
    dep = ProjectDeployment(project_id=PROJECT_ID, workspace="system", mode="compose",
                            services=[DeployService(name="backend", port=8000)])
    with pytest.raises(deployments.DeploymentError) as exc:
        deployments.deploy(dep)
    assert exc.value.status == 409 and "version of the hub" in str(exc.value)
    assert not deployments.is_hub_copy("proj-1")


def test_a_backend_that_asks_for_longer_gets_longer_to_stop(docker, monkeypatch):
    _compose_base(docker)
    _registry()
    assert switcher._stop_grace("hub-backend-1") == switcher.STOP_TIMEOUT
    docker.containers["hub-backend-1"]["Config"]["StopTimeout"] = 180
    assert switcher._stop_grace("hub-backend-1") == 180
    switcher.stop_version(reg.load(), BASE)
    assert docker.ran("stop", "--time", "180", "hub-backend-1")


def test_the_registry_file_is_private():
    reg.mutate(lambda r: None)
    assert (reg.path().stat().st_mode & 0o777) == 0o600


# ── the copy's branches ──────────────────────────────────────────────────────

def _git(cwd: Path, *args: str) -> str:
    import os
    env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
           "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
    return subprocess.run(["git", *args], cwd=str(cwd), check=True, capture_output=True, text=True,
                          env=env).stdout.strip()


@pytest.fixture
def copy(tmp_path, monkeypatch):
    """A small repository standing in for the system workspace's copy."""
    repo = tmp_path / "copy"
    repo.mkdir()
    _git(repo, "init", "-q", "-b", "main")
    (repo / "README.md").write_text("hello\n")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "-m", "first")
    _git(repo, "branch", "system/2026-12-08-fix")
    monkeypatch.setattr(service, "_copy_dir", lambda: repo)
    return repo


def test_refs_lists_the_branches_of_the_copy(copy):
    rows = service.refs()
    assert {r["ref"] for r in rows} == {"main", "system/2026-12-08-fix"}
    system = next(r for r in rows if r["ref"].startswith("system/"))
    assert system["system"] and system["subject"] == "first" and len(system["commit"]) == 40


def test_create_registers_a_version_and_builds_it_in_the_background(copy, docker, monkeypatch):
    built = []
    monkeypatch.setattr(service, "build", lambda release_id, repo: built.append((release_id, repo)))
    release = service.create("system/2026-12-08-fix", by="anna")
    assert release.status == "building" and release.label == f"v-{release.commit[:7]}"
    assert release.backend_image == f"agents-hub/release-{release.id}-backend:latest"
    for _ in range(100):
        if built:
            break
        import time
        time.sleep(0.01)
    assert built == [(release.id, copy)]
    with pytest.raises(service.ReleaseError) as exc:
        service.create("main")  # the same commit
    assert exc.value.code == "exists"
    for bad in ("--upload-pack=x", "no such branch", "nope"):
        with pytest.raises(service.ReleaseError):
            service.create(bad)


def test_build_makes_both_images_from_the_commit_and_reads_the_schema(copy, docker, monkeypatch):
    calls = []

    def fake_build(repo, treeish, *, tag, target, build_args=None, log_file=None, timeout=0):
        calls.append((treeish, tag, target, dict(build_args or {})))
        return None
    monkeypatch.setattr(docker_ops, "build_from_git", fake_build)
    monkeypatch.setattr(service, "create", service.create)
    commit = _git(copy, "rev-parse", "HEAD")
    release = Release(id="aaaa1111", label="v-1", commit=commit, backend_image="b", web_image="w")
    reg.mutate(lambda r: r.releases.update({release.id: release}))
    built = service.build(release.id, copy)
    assert built.status == "built" and built.schema_latest == 57 and built.version == "0.13.0"
    assert calls[0][:3] == (commit, "b", "backend") and calls[0][3]["AGENTS_HUB_GIT_SHA"] == commit
    assert calls[1][:3] == (f"{commit}:dashboard/frontend", "w", "nginx")


def test_a_failed_build_is_kept_with_its_error(copy, docker, monkeypatch):
    monkeypatch.setattr(docker_ops, "build_from_git", lambda *a, **k: "docker build failed (exit 1)")
    release = Release(id="aaaa1111", label="v-1", commit="c" * 40, backend_image="b", web_image="w")
    reg.mutate(lambda r: r.releases.update({release.id: release}))
    failed = service.build(release.id, copy)
    assert failed.status == "failed" and "exit 1" in failed.error and not failed.built


# ── the routes ───────────────────────────────────────────────────────────────

@pytest.fixture
def client():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from routes.releases import router
    app = FastAPI()
    app.include_router(router)
    return TestClient(app)


def test_routes(client, docker, copy, monkeypatch):
    status = client.get("/api/system/releases").json()
    assert status["role"] == "controller" and status["enabled"] is False and status["releases"] == []
    assert status["can_switch"] is False

    assert client.put("/api/system/releases/config", json={"enabled": True}).status_code == 422
    configured = client.put("/api/system/releases/config",
                            json={"enabled": True, "domain": "hub.example.com", "tls": "off"}).json()
    assert configured["enabled"] and configured["primary_url"] == "http://hub.example.com"
    assert "docker compose" in configured["switch_blocked"]
    # The sentence is English; the page says it in its own language by this word.
    assert configured["switch_blocked_code"] == "host" and configured["switch_blocked_params"] == {}
    assert status["switch_blocked_code"] == "off"

    assert {r["ref"] for r in client.get("/api/system/releases/refs").json()["items"]} == {
        "main", "system/2026-12-08-fix"}

    monkeypatch.setattr(service, "build", lambda release_id, repo: None)
    created = client.post("/api/system/releases", json={"ref": "main"})
    assert created.status_code == 202 and created.json()["status"] == "building"
    release_id = created.json()["id"]
    assert "password_hash" not in created.json()["preview"]

    plan = client.get("/api/system/releases/plan", params={"target": release_id}).json()
    assert plan["allowed"] is False and plan["code"] == "topology"
    switched = client.post("/api/system/releases/switch", json={"target": release_id})
    assert switched.status_code == 409 and switched.headers["x-release-error"] == "topology"
    assert "docker compose" in switched.json()["detail"]

    assert client.get(f"/api/system/releases/{release_id}/logs").json()["source"] == "build"
    assert client.get("/api/system/releases/nope/logs").status_code == 404


def test_routes_404_when_the_system_workspace_is_off(client, monkeypatch):
    from common import system_workspace as sw
    monkeypatch.setattr(sw, "enabled", lambda: False)
    assert client.get("/api/system/releases").status_code == 404
    assert client.post("/api/system/releases/switch", json={"target": "base"}).status_code == 404


def test_the_reason_a_hub_cannot_be_switched_has_a_word_for_the_page(monkeypatch):
    from releases import service, topology
    from releases.models import BaseInfo

    assert topology.discover_base().reason_code == "host"     # the tests run on the host

    def described(base):
        reg.mutate(lambda r: (setattr(r.config, "enabled", True), setattr(r.config, "domain", "hub.example.com"),
                              setattr(r, "base", base)))
        d = service.describe(refresh_status=False)
        return d["switch_blocked_code"], d["switch_blocked_params"], d["switch_blocked"]

    code, params, text = described(BaseInfo(kind="unknown", reason_code="ha_service",
                                            reason_params={"service": "backend-api"},
                                            reason="The hub runs as the compose service 'backend-api'."))
    assert (code, params) == ("ha_service", {"service": "backend-api"}) and "backend-api" in text
    # A registry written before the words existed: the kind says it for a hub on the host,
    # and a reason nobody has a word for goes to the page as the sentence alone.
    assert described(BaseInfo(kind="host", reason="on the host"))[0] == "host"
    assert described(BaseInfo(kind="unknown", reason="Something new."))[:1] == ("",)
    assert described(BaseInfo(kind="compose"))[0] == ""

