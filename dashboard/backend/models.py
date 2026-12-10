"""
Pydantic models for API request/response validation.
"""
from datetime import datetime
from pydantic import BaseModel, ConfigDict, model_validator
from typing import List, Optional, Dict, Any


class TaskCreate(BaseModel):
    title: str
    description: str = ""
    workspace_name: Optional[str] = None
    workspace: Optional[str] = None
    project: Optional[str] = None
    should_decompose: bool = False
    # With should_decompose: the page's stream connection and the channel
    # (decompose:<id>) it follows the decomposer on. The client is subscribed
    # before the decomposer starts, so no early event is lost.
    client_id: Optional[str] = None
    decompose_channel: Optional[str] = None
    parent_id: Optional[str] = None
    priority: Optional[str] = None
    project_id: Optional[str] = None
    # Task IDs or keys (e.g. DEMO-12) that must complete before this task runs
    depends: Optional[List[str]] = None
    # Optional deadline, ISO 8601. Naive values are assumed UTC.
    due_at: Optional[datetime] = None
    # Stored agent version the task's runs are built from (None = live).
    agent_version: Optional[int] = None
    # Outcome rubric: {"rubric", "max_iterations", "grader", "threshold"}
    # (tasks/outcome.py). None = no outcome check.
    outcome: Optional[Dict[str, Any]] = None
    # Apply the assigned agent's default criterion when the task has none of its own.
    use_agent_outcome: Optional[bool] = None
    # Workspace files (files/service.py) the task works from, by id.
    file_ids: Optional[List[str]] = None


class TaskWorkspaceUpdate(BaseModel):
    workspace_name: Optional[str] = None
    workspace: Optional[str] = None


class TaskUpdate(BaseModel):
    title: Optional[str] = None
    description: Optional[str] = None
    status: Optional[str] = None
    priority: Optional[str] = None
    project_id: Optional[str] = None
    project: Optional[str] = None
    # Replace the task's dependency list (task IDs or keys); [] clears it
    depends: Optional[List[str]] = None
    # Optional deadline, ISO 8601. Naive values are assumed UTC. Send null to clear it.
    due_at: Optional[datetime] = None
    # Pin the task's runs to a stored agent version; null clears the pin.
    agent_version: Optional[int] = None
    # Outcome rubric (see TaskCreate); null clears it.
    outcome: Optional[Dict[str, Any]] = None
    # Apply the agent's default criterion when the task has no rubric of its own.
    use_agent_outcome: Optional[bool] = None
    # Replace the task's workspace files (ids); [] or null clears them.
    file_ids: Optional[List[str]] = None


class AgentCreateCustom(BaseModel):
    # Left empty, the id is made from ``name`` (agents/agent_ids.py).
    id: str = ""
    name: str
    description: str = ""
    domain: str = "general"
    system_prompt: Optional[str] = None
    tools: List[str] = ["read_file", "write_file", "list_files"]
    capacity: int = 1
    # Workspace the agent is created in. When set (and not 'default'), the agent
    # is owned by that workspace and only visible there until it is shared.
    workspace: Optional[str] = None
    # When set, reuse an existing definition folder instead of authoring a new
    # one. system_prompt is then ignored and write_instructions is skipped.
    definition_id: Optional[str] = None
    # Agents this one may hand the conversation to, and the history filter the
    # receiver sees by default (chat/handoff.py; see AgentHandoffsUpdate).
    handoffs: List[str] = []
    handoff_history: str = "full"
    # Inheritance (agents/inheritance.py): the parent agent this one extends,
    # optionally pinned to one of its stored versions. With ``extends`` the
    # prompt is optional (system_prompt holds only the child's own additions)
    # and every field not given is inherited; ``tools``, when given, is the
    # child's full effective list.
    extends: Optional[str] = None
    extends_version: Optional[int] = None


class AgentExtendsUpdate(BaseModel):
    """``PUT /api/agents/{id}/extends``: set, change or repin the parent;
    ``extends: null`` detaches (the effective setup becomes the agent's own)."""
    extends: Optional[str] = None
    extends_version: Optional[int] = None


class AgentCloneToWorkspace(BaseModel):
    # Target workspace the new record is bound to (owner_workspace).
    workspace: str
    # Optional explicit id for the new record; defaults to "<def_id>@<workspace>".
    new_id: Optional[str] = None


class AgentSharingUpdate(BaseModel):
    shared: bool


class AgentDescriptionUpdate(BaseModel):
    description: str


class AgentMemoryUpdate(BaseModel):
    memory_type: str
    memory_data: Any = None
    # Workspace the assignment applies to (memory is per-workspace; defaults
    # to 'default'). Outside the agent's home workspace the assignment is
    # stored as a workspace metadata override, not on the agent record.
    workspace: Optional[str] = None


class AgentSkillsConfigUpdate(BaseModel):
    skills_enabled: bool


class AgentMemoryWriteUpdate(BaseModel):
    # The Memory tab's "Write memory" switch (registry.AgentSpec.memory_write).
    enabled: bool


class AgentEpisodicConfigUpdate(BaseModel):
    # Tri-state: null = auto (off for local providers), True = on, False = off.
    episodic_write_enabled: Optional[bool] = None


class AgentPersonalMemoryUpdate(BaseModel):
    # This agent's personal memory in one workspace (memory/personal.py).
    enabled: bool


class WorkspacePersonalMemoryUpdate(BaseModel):
    # Whether personal memory exists in the workspace at all.
    enabled: bool


class WorkspaceRoleUpdate(BaseModel):
    # The agent that holds the role in the workspace (agents/roles.py);
    # empty or the role's default returns it to the default.
    agent_id: Optional[str] = None


class AgentResponseFormatUpdate(BaseModel):
    # Structured response the agent may emit: "none" | "buttons" | "telegram".
    response_format: str = "none"


class AgentClarifyGateUpdate(BaseModel):
    # When True, the agent asks clarifying questions before executing if it lacks
    # enough information, instead of proceeding on assumptions.
    clarify_gate: bool = False


class AgentSelfDelegationUpdate(BaseModel):
    # When True, the agent may target itself in run_agent_tool / assign_agent_tool.
    # Off by default because a self-run recurses the same agent.
    allow_self_delegation: bool = False


class AgentStreamingUpdate(BaseModel):
    # When True, the agent streams tokens in background runs whatever the
    # global AGENT_STREAMING flag says. False only means "follow the flag".
    streaming: bool = False


class AgentCapabilityOverrideUpdate(BaseModel):
    # When True, the capability guard reports a blocked tool combination on
    # this agent (own tools or reached by delegation) as a warning instead of
    # refusing the save. See agents/capability_guard.py.
    capability_override: bool = False


class AgentSkillCreate(BaseModel):
    workspace: str
    name: str
    description: str
    steps: List[str]
    tags: List[str] = []


# ── Skills catalog (routes/skills.py) ─────────────────────────────────────────

class SkillCreate(BaseModel):
    workspace: str
    name: str
    description: str
    # Steps, Markdown instructions (``body``), or both; at least one is required.
    steps: List[str] = []
    body: str = ""
    tags: List[str] = []
    # Empty means a catalog entry: it lives in the workspace but is not attached
    # to any agent, so nothing injects it until it is installed onto one.
    agent_id: str = ""


class SkillUpdate(BaseModel):
    name: Optional[str] = None
    description: Optional[str] = None
    steps: Optional[List[str]] = None
    body: Optional[str] = None
    tags: Optional[List[str]] = None
    # Why this edit was made; kept on the version it creates.
    note: Optional[str] = None


class SkillPin(BaseModel):
    # The version an attached skill serves to its agent; None follows the latest.
    version: Optional[int] = None


class SkillSync(BaseModel):
    # Scan this workspace's .claude/skills folders (workspace folder, project
    # repositories, project folders); only one project's when project_id is set.
    workspace: str
    project_id: Optional[str] = None


class SkillImportMarkdown(BaseModel):
    # A SKILL.md pasted or uploaded as text: frontmatter (name, description) + body.
    workspace: str
    content: str
    agent_id: str = ""


class SkillSourceAdd(BaseModel):
    # Connect a public repository of skills to a workspace (memory/skill_sources.py):
    # an https URL on github.com, gitlab.com or bitbucket.org, or owner/name.
    workspace: str
    url: str
    branch: Optional[str] = None


class SkillSharingUpdate(BaseModel):
    # Publish to (or withdraw from) the global skills catalog.
    shared: bool = False


class SkillInstall(BaseModel):
    # Copy this skill into ``workspace``; attach it to ``agent_id`` when given.
    workspace: str
    agent_id: str = ""


class AgentToolsUpdate(BaseModel):
    tools: List[str] = []


class AgentDelegatesUpdate(BaseModel):
    # Empty list = no restriction (delegate to any agent in the workspace).
    delegates: List[str] = []


class AgentHandoffsUpdate(BaseModel):
    # Agents this agent may hand the conversation to (chat/handoff.py). Empty
    # list = no handoff tool. None leaves the list as it is.
    handoffs: Optional[List[str]] = None
    # Default history filter: "full", "summary", "last_n:<N>" or "none".
    # None leaves it as it is.
    handoff_history: Optional[str] = None


class AgentReasoningUpdate(BaseModel):
    think_enabled: Optional[bool] = None  # add the think scratchpad tool
    think_mode: Optional[str] = None      # standard | deep | analytical (tool prompt)
    # Former home of the model's effort, kept so older clients still work: a
    # positive level is written to the agent's effort, off clears it.
    thinking_level: Optional[str] = None
    plan_enabled: Optional[bool] = None   # add the plan tool
    plan_format: Optional[str] = None     # structured | bullet | numbered | freeform


class AgentModelUpdate(BaseModel):
    provider: Optional[str] = None       # openai | anthropic | google | ollama | lmstudio | inherit
    model: Optional[str] = None
    api_key: Optional[str] = None        # per-agent key override; None = keep existing
    base_url: Optional[str] = None
    temperature: Optional[float] = None
    max_tokens: Optional[int] = None
    clear_temperature: bool = False       # explicitly remove temperature override
    clear_max_tokens: bool = False        # explicitly remove max_tokens override
    # Reasoning effort (providers/reasoning_profile.EFFORT_ORDER); "" or
    # "inherit" clears it. None leaves it as it is.
    effort: Optional[str] = None
    clear_api_key: bool = False           # explicitly remove api_key override


class ExecutorSpec(BaseModel):
    """What to assign a task to: an agent, a flow, a team or a loop.

    Mirrors tasks.models.Executor as a plain request body shape (``kind`` is
    left a plain str here rather than the Literal that module uses, so an
    unrecognised kind reaches tasks.assign.assign_executor_to_task's own
    validation as a 400 rather than FastAPI's generic 422).
    """
    kind: str
    id: str


class AgentAssign(BaseModel):
    # agent_id is the original, still-default shape: assign this agent.
    # executor is the newer, kind-agnostic shape (agent/flow/team/loop); when
    # given, it takes precedence and agent_id/require_approval are ignored.
    agent_id: Optional[str] = None
    params: Optional[Dict[str, Any]] = None
    require_approval: bool = False
    executor: Optional[ExecutorSpec] = None
    # What the person assigning wants done or changed: saved as a comment on
    # the task before the run starts, so the run reads it and the task's
    # history keeps it (tasks.service.add_task_comment).
    comment: Optional[str] = None


class TaskComment(BaseModel):
    # A person's comment on a task.
    text: str


class TaskAnswer(BaseModel):
    # The user's answer to a task that is paused in the awaiting_input state.
    answer: str


class DecomposeRequest(BaseModel):
    model: Optional[str] = None
    temperature: Optional[float] = None
    max_tokens: Optional[int] = None
    verbose: bool = True
    # The page's stream connection and the channel (decompose:<id>) it follows
    # the decomposer on, as on TaskCreate.
    client_id: Optional[str] = None
    channel: Optional[str] = None


class WorkspaceCreate(BaseModel):
    name: Optional[str] = None


class WorkspaceAttach(BaseModel):
    """Register a directory outside the state root as a workspace, in place."""
    # Absolute path as the *backend process* sees it. In a container that is a
    # path inside the container, not on the host.
    path: str
    # Optional, and only as an assertion: an attached workspace is named after
    # the folder it points at, so a different name is rejected rather than
    # silently ignored.
    name: Optional[str] = None


class WorkspaceAgentAction(BaseModel):
    agent_id: str


class WorkspaceFlowAction(BaseModel):
    flow_id: str


class RunAgentRequest(BaseModel):
    agent: str  # pm, ba, sd, tl, be, fe, ops, qa, or 'graph'
    action: str | None = None
    description: str | None = None
    workspace: Optional[str] = None


class UserInputRequest(BaseModel):
    answers: Dict[str, str]
    workspace: str


class MemoryCreate(BaseModel):
    name: str
    description: str = ""
    type: str = "text"
    workspace: Optional[str] = None


class MemoryNoteAdd(BaseModel):
    title: str
    content: str


class MemoryNoteUpdate(BaseModel):
    title: Optional[str] = None
    content: Optional[str] = None


class MemoryStructuredSlotUpsert(BaseModel):
    data: Dict[str, Any]


class OrchestratorSettings(BaseModel):
    enabled: bool = False
    assignment_mode: str = "manual"  # "live" = auto-run on assignment, "manual" = requires approval
    followup_mode: str = "single"  # "continuous" = re-invoke orchestrator after agent finishes, "single" = one pass only
    wait_for_completion: bool = False  # True = poll until agent finishes; False = fire-and-forget (start and stop)
    execution_mode: str = "subprocess"  # "subprocess" = spawn immediately, "node" = delegate to worker node
    max_retries: int = 0  # auto-retry a failed worker run up to N times before blocking the task (0 = off)

    @model_validator(mode="after")
    def _exclusive_modes(self) -> "OrchestratorSettings":
        if self.wait_for_completion and self.followup_mode == "continuous":
            raise ValueError(
                "wait_for_completion and followup_mode=continuous are mutually exclusive: "
                "the orchestrator cannot both wait inline and trigger a follow-up continuation."
            )
        return self


class SessionCreate(BaseModel):
    title: str
    description: str = ""
    agent_id: str
    workspace: Optional[str] = None
    params: Optional[Dict[str, Any]] = None


class SessionContextCreate(BaseModel):
    """Create a new session context (process-level) and start its first agent run."""
    title: str
    description: str = ""
    agent_id: str
    workspace: Optional[str] = None
    params: Optional[Dict[str, Any]] = None


# Chat models live in the ``chat`` core package so the pipelines import without
# the backend on sys.path; re-exported here for the route layer / other backend
# consumers that do ``from models import ChatRequest``.
from chat.models import ChatHistoryMessage, ChatAttachment, ChatReference, ChatRequest  # noqa: E402,F401


class RepoConfigUpdate(BaseModel):
    type: Optional[str] = None
    url: Optional[str] = None
    branch: Optional[str] = None
    local_path: Optional[str] = None


class FrontendConfigUpdate(BaseModel):
    enabled: Optional[bool] = None
    port: Optional[int] = None
    dev_command: Optional[str] = None
    build_dir: Optional[str] = None
    url: Optional[str] = None


class BackendConfigUpdate(BaseModel):
    enabled: Optional[bool] = None
    port: Optional[int] = None
    start_command: Optional[str] = None
    swagger_path: Optional[str] = None
    base_url: Optional[str] = None


class ProjectCreate(BaseModel):
    name: str
    description: Optional[str] = None
    type: Optional[str] = "general"
    workspace: str
    tags: Optional[List[str]] = []
    repo: Optional[Dict[str, Any]] = None
    frontend: Optional[Dict[str, Any]] = None
    backend: Optional[Dict[str, Any]] = None


class ProjectAttach(BaseModel):
    """Register a directory as a project inside a workspace, without copying it."""
    workspace: str
    # Absolute path as the *backend process* sees it (in a container: a path
    # inside the container).
    path: str
    # Defaults to the directory's own name. The project folder inside the
    # workspace is always named after the directory, so the link, the project
    # name and repo.local_path agree.
    name: Optional[str] = None
    description: Optional[str] = None
    type: Optional[str] = "code"


class ProjectUpdate(BaseModel):
    name: Optional[str] = None
    description: Optional[str] = None
    status: Optional[str] = None
    type: Optional[str] = None
    tags: Optional[List[str]] = None
    repo: Optional[Dict[str, Any]] = None
    frontend: Optional[Dict[str, Any]] = None
    backend: Optional[Dict[str, Any]] = None
    # {"setup": [...], "commands": [...]}: the project's own install and
    # check commands (projects/models.py ChecksConfig); replaces both lists.
    checks: Optional[Dict[str, Any]] = None
    # Whether a task's work is committed on a branch of its own (tasks/branch.py).
    task_branches: Optional[bool] = None


class ProjectImportFromRepo(BaseModel):
    provider: str                      # "github" | "gitlab"
    remote_id: str                     # "owner/repo" / GitLab path_with_namespace
    workspace: str
    name: Optional[str] = None         # defaults to the repo name
    branch: Optional[str] = None       # defaults to the repo default branch
    import_issues: bool = True


class ProjectConnectRepo(BaseModel):
    provider: str
    remote_id: str
    branch: Optional[str] = None
    import_issues: bool = True


class ProjectApiRequest(BaseModel):
    method: str = "GET"
    path: str = "/"
    headers: Optional[Dict[str, str]] = None
    body: Optional[Any] = None
    base_url: Optional[str] = None


class ProjectGraphSave(BaseModel):
    """Hand-edited project structure graph (React-Flow nodes/edges)."""
    nodes: List[Dict[str, Any]] = []
    edges: List[Dict[str, Any]] = []


class ProjectGraphChat(BaseModel):
    """One interactive build message for a project graph view."""
    message: str


class ProjectTasksChat(BaseModel):
    """One planner-chat turn. Empty message = the default 'generate from graphs'."""
    message: Optional[str] = None


# ── Response models ────────────────────────────────────────────────────────
#
# These document the shape of the big list/detail endpoints for the OpenAPI
# schema without narrowing what the routes are actually free to return: every
# one of them carries ``extra="allow"``, so a field the frontend reads that
# isn't declared here still passes through untouched rather than being
# dropped by response-model filtering. Only the fields the frontend (see
# dashboard/frontend/src/api/index.js and the pages that consume it) actually
# reads are declared as real fields.


class AgentListItem(BaseModel):
    """One row of ``GET /api/agents`` — see ``AgentSpec.to_dict()``."""
    model_config = ConfigDict(extra="allow")

    id: str
    name: str = ""
    type: Optional[str] = None
    description: str = ""
    domain: str = ""
    tools: List[str] = []
    capacity: int = 1
    memory_type: Optional[str] = None
    system: bool = False
    shared: bool = False
    owner_workspace: Optional[str] = None
    definition_id: Optional[str] = None
    skills_enabled: bool = True
    # A remote (agent-hub HTTP contract) agent's connection config — absent for
    # an in-process one.
    remote: Optional[Dict[str, Any]] = None
    # Annotated onto every row by the route (not part of AgentSpec.to_dict()).
    has_running_node: bool = False
    is_default_chat_agent: bool = False
    # Inheritance (agents/inheritance.py): the parent, its pinned version,
    # and how many agents extend this one.
    extends: Optional[str] = None
    extends_version: Optional[int] = None
    children_count: int = 0


class AgentDetail(AgentListItem):
    """``GET /api/agents/{id}`` — an ``AgentListItem`` plus its execution config."""
    model_config = ConfigDict(extra="allow")

    provider: Optional[str] = None
    model: Optional[str] = None
    base_url: Optional[str] = None
    temperature: Optional[float] = None
    max_tokens: Optional[int] = None
    reasoning: Optional[Dict[str, Any]] = None
    response_format: Optional[str] = None
    clarify_gate: Optional[bool] = None
    allow_self_delegation: Optional[bool] = None
    delegates: Optional[List[str]] = None
    handoffs: Optional[List[str]] = None
    handoff_history: Optional[str] = None
    episodic_write_enabled: Optional[bool] = None
    # Ids of the agents that extend this one (detail only).
    children: List[str] = []


class AgentPage(BaseModel):
    """``GET /api/agents`` with ``limit``/``offset``."""
    model_config = ConfigDict(extra="allow")

    items: List[AgentListItem]
    total: int
    limit: Optional[int] = None
    offset: Optional[int] = None


class TaskListItem(BaseModel):
    """One row of ``GET /api/tasks`` — see ``tasks.serialize.task_to_dict``."""
    model_config = ConfigDict(extra="allow")

    id: str
    key: Optional[str] = None
    title: str
    description: str = ""
    status: str
    priority: Optional[str] = None
    workspace: Optional[str] = None
    project: Optional[str] = None
    project_id: Optional[str] = None
    parent_id: Optional[str] = None
    depends: List[str] = []
    created_by: Optional[str] = None
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None
    due_at: Optional[datetime] = None
    blocked_reason: Optional[str] = None
    should_decompose: bool = False
    executor: Optional[Dict[str, Any]] = None
    assigned_agent_type: Optional[str] = None
    assigned_agent_params: Optional[Dict[str, Any]] = None
    assigned_agent_run_id: Optional[str] = None
    session_id: Optional[str] = None
    external_source: Optional[Dict[str, Any]] = None
    pending_question: Optional[Dict[str, Any]] = None
    pending_approval: Optional[Dict[str, Any]] = None
    agent_state: str = "none"
    overdue: bool = False


class TaskDetail(TaskListItem):
    """``GET /api/tasks/{id}`` — a ``TaskListItem`` plus its subtasks."""
    model_config = ConfigDict(extra="allow")

    subtasks: List[TaskListItem] = []


class TaskPage(BaseModel):
    """``GET /api/tasks`` with ``limit``/``offset``."""
    model_config = ConfigDict(extra="allow")

    items: List[TaskListItem]
    total: int
    limit: Optional[int] = None
    offset: Optional[int] = None


class FlowListItem(BaseModel):
    """One row of ``GET /api/flows`` — a combined flow dict (logic + visual)."""
    model_config = ConfigDict(extra="allow")

    id: str
    name: str = ""
    description: str = ""
    workspace: Optional[str] = None
    task_id: Optional[str] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None
    entry_point: Optional[str] = None
    nodes: List[Dict[str, Any]] = []
    edges: List[Dict[str, Any]] = []


class FlowDetail(FlowListItem):
    """``GET /api/flows/{id}`` — same shape as a list row, one flow's worth."""
    model_config = ConfigDict(extra="allow")


class FlowPage(BaseModel):
    """``GET /api/flows`` with ``limit``/``offset``."""
    model_config = ConfigDict(extra="allow")

    items: List[FlowListItem]
    total: int
    limit: Optional[int] = None
    offset: Optional[int] = None


class SessionListItem(BaseModel):
    """One row of ``GET /api/sessions`` — see ``routes.sessions._enrich_context``."""
    model_config = ConfigDict(extra="allow")

    session_id: str
    title: Optional[str] = None
    description: str = ""
    workspace: Optional[str] = None
    agent_id: Optional[str] = None
    is_flow: bool = False
    status: str = "pending"
    created_at: Optional[str] = None
    finished_at: Optional[str] = None
    agents: List[str] = []
    message_count: int = 0
    event_count: int = 0


class SessionPage(BaseModel):
    """``GET /api/sessions`` — always the paginated shape."""
    model_config = ConfigDict(extra="allow")

    items: List[SessionListItem]
    total: int
    limit: int
    offset: int


class WorkspaceListItem(BaseModel):
    """One row of ``GET /api/workspaces``."""
    model_config = ConfigDict(extra="allow")

    name: str
    path: str
    tasks_count: int = 0
    # The agents the Agents page lists in this workspace, and its projects
    # (every name; the list page shows the first few).
    agents_count: int = 0
    projects: List[str] = []
    projects_count: int = 0
    attached: bool = False
    target: Optional[str] = None
