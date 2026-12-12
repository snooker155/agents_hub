"""The records of the release registry. See docs/releases.md.

A *release* is one version of the hub built from a commit of the system
workspace's copy: two images (backend, web) and what the hub knows about
where they run. The *registry* holds every release, which one is primary
(``"base"`` is the installation docker compose started), the edge's
configuration, the switch in progress and the history of switches.

Nothing here imports the hub's database: the switcher (releases/switcher.py)
loads these while no hub holds the database open.
"""
from __future__ import annotations

import re
import secrets
from datetime import datetime, timezone
from typing import Any, Dict, List, Literal, Optional

from pydantic import BaseModel, Field, field_validator, model_validator

BASE = "base"

TlsMode = Literal["off", "auto", "internal"]
ReleaseStatus = Literal["building", "built", "starting", "preview", "unhealthy", "stopped",
                        "primary", "failed"]
OperationState = Literal["pending", "running", "done", "rolled_back", "failed"]

_DOMAIN_RE = re.compile(r"^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$")
_LABEL_RE = re.compile(r"^[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?$")
_EMAIL_RE = re.compile(r"^[^@\s]{1,64}@[^@\s]{1,255}$")

EVENTS_KEEP = 100
HISTORY_KEEP = 50
STEPS_KEEP = 200


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def new_id() -> str:
    return secrets.token_hex(4)


class ReleaseConfig(BaseModel):
    """What the operator sets once: the domain the hub answers at and how the
    edge listens. Previews answer at ``<label>.<domain>``."""
    enabled: bool = False
    domain: str = ""
    tls: TlsMode = "off"
    http_port: int = 80
    https_port: int = 443
    acme_email: str = ""
    #: A preview opens only by its link, the address with a token (a preview
    #: starts on an empty state, so without it anyone who finds the address
    #: is its admin).
    preview_auth: bool = True

    @field_validator("domain", mode="before")
    @classmethod
    def _domain(cls, value):
        text = str(value or "").strip().lower().rstrip(".")
        for scheme in ("https://", "http://"):
            if text.startswith(scheme):
                text = text[len(scheme):]
        text = text.split("/", 1)[0]
        if text and not _DOMAIN_RE.match(text):
            raise ValueError("domain is a host name such as hub.example.com, without a scheme, a port or a path")
        return text

    @field_validator("http_port", "https_port", mode="before")
    @classmethod
    def _port(cls, value):
        port = int(value)
        if not 1 <= port <= 65535:
            raise ValueError("a port is between 1 and 65535")
        return port

    @field_validator("acme_email", mode="before")
    @classmethod
    def _email(cls, value):
        text = str(value or "").strip()
        if text and not _EMAIL_RE.match(text):
            raise ValueError("acme_email is an e-mail address")
        return text

    def scheme(self) -> str:
        return "http" if self.tls == "off" else "https"

    def origin(self, host: str) -> str:
        """``host`` as a URL a browser opens, with the edge's port when it is
        not the scheme's own."""
        port = self.http_port if self.tls == "off" else self.https_port
        default = 80 if self.tls == "off" else 443
        return f"{self.scheme()}://{host}" + ("" if port == default else f":{port}")


class NetworkAttachment(BaseModel):
    name: str
    aliases: List[str] = Field(default_factory=list)


class ContainerSpec(BaseModel):
    """Everything ``docker create`` needs for one container, so a release's
    container can be made the way the base installation's was."""
    name: str = ""
    image: str = ""
    env: Dict[str, str] = Field(default_factory=dict)
    #: ``source:destination[:ro]``, a host path or a volume name as the source.
    mounts: List[str] = Field(default_factory=list)
    #: ``[ip:]host_port:container_port``.
    ports: List[str] = Field(default_factory=list)
    networks: List[NetworkAttachment] = Field(default_factory=list)
    group_add: List[str] = Field(default_factory=list)
    extra_hosts: List[str] = Field(default_factory=list)
    cmd: Optional[List[str]] = None
    restart: str = "no"
    user: str = ""
    working_dir: str = ""
    labels: Dict[str, str] = Field(default_factory=dict)
    stop_timeout: Optional[int] = None


class BaseInfo(BaseModel):
    """The installation docker compose started: the two containers a switch
    stops and starts, and which a release's containers are made like. Their
    specs are read from docker each time and not kept here (they carry the
    provider keys)."""
    #: ``compose``: the hub runs in a compose project and can be switched.
    #: ``host``: the hub is a process on the host; releases build and preview
    #: but nothing can be made primary. ``unknown``: a container we cannot read.
    kind: Literal["compose", "host", "unknown"] = "unknown"
    reason: str = ""
    #: Why it cannot be switched, as a word the page has a sentence for in
    #: its own language (``reason`` is that sentence in English): ``host``,
    #: ``no_socket``, ``not_compose``, ``ha_service``, ``no_frontend``.
    #: ``reason_params`` are the names such a sentence holds.
    reason_code: str = ""
    reason_params: Dict[str, str] = Field(default_factory=dict)
    backend_container: str = ""
    web_container: str = ""
    #: The checkout on the host that is mounted at /app (HOST_PROJECT_ROOT).
    host_root: str = ""
    version: str = ""
    git_sha: str = ""
    schema_latest: Optional[int] = None
    discovered_at: str = Field(default_factory=now_iso)


#: What a preview's token is made of (``secrets.token_urlsafe``): it goes
#: into a link's query, a cookie and the edge's configuration as it is.
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{8,200}$")


class Preview(BaseModel):
    host: str = ""
    url: str = ""
    #: The secret of the preview's link (releases/edge.py): whoever opens
    #: ``<url>/?preview_token=<token>`` once is let in from that browser.
    token: str = ""
    network: str = ""
    volume: str = ""
    backend_container: str = ""
    web_container: str = ""
    started_at: Optional[str] = None
    #: How the preview was last started (releases/service.py, "the first
    #: setup of a preview"): ``skip``, it opens as a hub already set up;
    #: ``setup``, it opens on the first setup, as a new installation does;
    #: empty, the start left its first setup as it was.
    first_run: str = ""
    #: What became of that: empty while the preview is asked, then ``done``
    #: (set as asked), ``kept`` (it already was so) or ``failed``, with the
    #: reason in ``first_run_note``.
    first_run_result: str = ""
    first_run_note: str = ""

    @model_validator(mode="before")
    @classmethod
    def _password_is_the_token(cls, data):
        """A preview recorded when the edge asked for a login and a password:
        that password, random as a token is, becomes its token."""
        if isinstance(data, dict) and not data.get("token") and data.get("password"):
            data = {**data, "token": data["password"]}
        return data


class ReleaseEvent(BaseModel):
    at: str = Field(default_factory=now_iso)
    kind: str
    detail: str = ""


class Release(BaseModel):
    id: str = Field(default_factory=new_id)
    #: The DNS label of the preview: ``<label>.<domain>``.
    label: str = ""
    ref: str = ""
    commit: str = ""
    subject: str = ""
    status: ReleaseStatus = "building"
    backend_image: str = ""
    web_image: str = ""
    #: The newest schema migration this build knows (decides what a rollback
    #: has to do with the database).
    schema_latest: Optional[int] = None
    version: str = ""
    #: Whether this build contains the release subsystem itself. One that
    #: does not could be made primary but could not switch back from its own
    #: page, so the hub does not offer it.
    manageable: Optional[bool] = None
    preview: Preview = Field(default_factory=Preview)
    #: Names of the containers while this release is the primary.
    backend_container: str = ""
    web_container: str = ""
    error: Optional[str] = None
    created_by: Optional[str] = None
    created_at: str = Field(default_factory=now_iso)
    updated_at: str = Field(default_factory=now_iso)
    built_at: Optional[str] = None
    events: List[ReleaseEvent] = Field(default_factory=list)

    @field_validator("label", mode="before")
    @classmethod
    def _label(cls, value):
        text = str(value or "").strip().lower()
        if text and not _LABEL_RE.match(text):
            raise ValueError("a label is lowercase letters, digits and hyphens (a DNS label)")
        return text

    def add_event(self, kind: str, detail: str = "") -> None:
        self.events.append(ReleaseEvent(kind=kind, detail=detail[:2000]))
        if len(self.events) > EVENTS_KEEP:
            del self.events[: len(self.events) - EVENTS_KEEP]
        self.updated_at = now_iso()

    @property
    def built(self) -> bool:
        return bool(self.backend_image and self.web_image and self.built_at)


class OperationStep(BaseModel):
    at: str = Field(default_factory=now_iso)
    text: str


class DatabasePlan(BaseModel):
    """What the switcher does with the database, decided by the hub that
    asked for the switch (it is the one that can read the schema ledger)."""
    #: ``sqlite``: the files are copied while nothing runs. Anything else: the
    #: switcher leaves the database alone.
    kind: str = "sqlite"
    path: str = ""
    schema_now: Optional[int] = None
    #: A snapshot directory (under releases/snapshots) to put back before the
    #: target starts: set when the target's build is older than the schema.
    restore_snapshot: Optional[str] = None


class Operation(BaseModel):
    id: str = Field(default_factory=new_id)
    kind: Literal["promote", "rollback"] = "promote"
    source: str = BASE
    target: str = BASE
    state: OperationState = "pending"
    by: Optional[str] = None
    started_at: str = Field(default_factory=now_iso)
    finished_at: Optional[str] = None
    database: DatabasePlan = Field(default_factory=DatabasePlan)
    steps: List[OperationStep] = Field(default_factory=list)
    error: Optional[str] = None
    #: The tail of the target's log when it did not come up.
    error_log: Optional[str] = None
    switcher_container: str = ""

    def step(self, text: str) -> None:
        self.steps.append(OperationStep(text=text[:1000]))
        if len(self.steps) > STEPS_KEEP:
            del self.steps[: len(self.steps) - STEPS_KEEP]

    @property
    def active(self) -> bool:
        return self.state in ("pending", "running")


class SwitchRecord(BaseModel):
    """One finished switch. ``snapshot`` is the database as ``source`` left
    it, which is what a later rollback to ``source`` puts back when the
    schema has moved on since."""
    op_id: str
    kind: str = "promote"
    source: str
    target: str
    at: str = Field(default_factory=now_iso)
    by: Optional[str] = None
    snapshot: Optional[str] = None
    schema_before: Optional[int] = None
    restored_snapshot: Optional[str] = None


class Registry(BaseModel):
    version: int = 1
    config: ReleaseConfig = Field(default_factory=ReleaseConfig)
    base: BaseInfo = Field(default_factory=BaseInfo)
    releases: Dict[str, Release] = Field(default_factory=dict)
    #: ``"base"`` or a release id.
    primary: str = BASE
    previous: Optional[str] = None
    operation: Optional[Operation] = None
    history: List[SwitchRecord] = Field(default_factory=list)
    updated_at: str = Field(default_factory=now_iso)

    def release(self, release_id: str) -> Optional[Release]:
        return self.releases.get(str(release_id))

    def add_history(self, record: SwitchRecord) -> None:
        self.history.append(record)
        if len(self.history) > HISTORY_KEEP:
            del self.history[: len(self.history) - HISTORY_KEEP]

    def snapshot_left_by(self, version: str) -> Optional[SwitchRecord]:
        """The newest switch away from ``version`` that kept a snapshot: the
        database as that version last wrote it."""
        for record in reversed(self.history):
            if record.source == version and record.snapshot:
                return record
        return None

    def to_dict(self) -> Dict[str, Any]:
        return self.model_dump(mode="json")


__all__ = [
    "BASE", "BaseInfo", "ContainerSpec", "DatabasePlan", "NetworkAttachment", "Operation",
    "OperationStep", "Preview", "Registry", "Release", "ReleaseConfig", "ReleaseEvent",
    "SwitchRecord", "new_id", "now_iso",
]
