from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum
from typing import List, Optional
from uuid import uuid4
from pydantic import BaseModel, Field, field_validator

#: How many commands each list of a project's checks holds: the two together
#: fit the one call a reviewer runs them in (tools.shell.MAX_BATCH_COMMANDS).
MAX_CHECK_COMMANDS = 6


class ProjectType(str, Enum):
    general = "general"
    code = "code"
    research = "research"
    documentation = "documentation"


class ProjectStatus(str, Enum):
    active = "active"
    archived = "archived"
    completed = "completed"


class RepoType(str, Enum):
    github = "github"
    gitlab = "gitlab"
    bitbucket = "bitbucket"
    gitea = "gitea"
    local = "local"
    none = "none"


class RepoConfig(BaseModel):
    type: RepoType = RepoType.none
    url: Optional[str] = None          # Remote git URL
    branch: Optional[str] = "main"
    local_path: Optional[str] = None   # Path within workspace (relative)
    remote_id: Optional[str] = None    # Provider repo id ("owner/repo" / path_with_namespace)


class TrackerConfig(BaseModel):
    """A project's link to an issue tracker (connectors/trackers: Jira, Linear).

    ``provider`` is "none" until the Projects page connects one; ``remote_id``
    is the Jira project key or the Linear team key — whichever ``provider``
    names — and ``url`` is an optional display link to the project/team on
    the tracker's own site.
    """
    provider: str = "none"  # none|jira|linear
    remote_id: Optional[str] = None
    url: Optional[str] = None


class FrontendConfig(BaseModel):
    enabled: bool = False
    port: Optional[int] = None         # Port where frontend runs
    dev_command: Optional[str] = None  # e.g. "npm run dev"
    build_dir: Optional[str] = None    # e.g. "dist" or "build"
    url: Optional[str] = None          # Override URL for preview


class BackendConfig(BaseModel):
    enabled: bool = False
    port: Optional[int] = None         # Port where backend runs
    start_command: Optional[str] = None
    swagger_path: Optional[str] = "/docs"  # Path to swagger UI
    base_url: Optional[str] = None     # Override base URL


class ChecksConfig(BaseModel):
    """The commands that say whether the project's code is sound, written by
    a person on the project's Repository tab. Each is one shell command that
    starts in the repository's root. ``setup`` installs what the checks need
    (``npm ci``); ``commands`` are the checks themselves (the build, the
    tests, the linter), each of which has to exit 0. An agent working on a
    task of the project reads both, and a review of its work passes only
    when every check exited 0 in the reviewer's own run
    (managers/runs/task_finalize.py)."""
    setup: List[str] = Field(default_factory=list)
    commands: List[str] = Field(default_factory=list)

    @field_validator("setup", "commands", mode="before")
    @classmethod
    def _lines(cls, v):
        if v is None:
            return []
        if isinstance(v, str):
            v = v.splitlines()
        if not isinstance(v, (list, tuple)):
            raise ValueError("a list of commands, or text with one command a line")
        return [str(c).strip() for c in v if str(c or "").strip()][:MAX_CHECK_COMMANDS]


class Project(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid4()))
    name: str
    description: Optional[str] = None
    status: ProjectStatus = ProjectStatus.active
    type: ProjectType = ProjectType.general

    workspace: str                      # Must belong to a workspace

    repo: RepoConfig = Field(default_factory=RepoConfig)
    frontend: FrontendConfig = Field(default_factory=FrontendConfig)
    backend: BackendConfig = Field(default_factory=BackendConfig)
    tracker: TrackerConfig = Field(default_factory=TrackerConfig)
    checks: ChecksConfig = Field(default_factory=ChecksConfig)
    # A task that changes the repository gets a branch of its own and its
    # work is committed there (tasks/branch.py). Off: the work stays
    # uncommitted in the working tree, on the branch checked out.
    task_branches: bool = True

    tags: List[str] = Field(default_factory=list)

    created_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    updated_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))

    def touch(self) -> None:
        try:
            object.__setattr__(self, "updated_at", datetime.now(timezone.utc))
        except (AttributeError, TypeError, ValueError):
            setattr(self, "updated_at", datetime.now(timezone.utc))
