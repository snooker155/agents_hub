"""
Tool capability model — the guard that keeps the "lethal trifecta" un-shippable.

An agent that can (a) ingest attacker-controllable text, (b) read private data
and (c) talk to the outside world is a data-exfiltration primitive, not an
assistant. This module classifies every tool by the *capabilities* it grants and
refuses combinations that compose into that primitive.

Why capabilities and not tool ids: tool names are a leaky proxy. ``run_shell``
alone is already the whole trifecta (``curl`` = ingest + exfiltrate, ``cat`` /
``>`` = private read/write), so a rule that only fires when three *named* tools
co-occur does nothing against the single most dangerous tool.

A tool's own grant is only half the picture, though: an agent that holds none
of the three but can delegate to one that does effectively holds all three.
``DELEGATING_TOOLS`` and ``effective_capabilities`` cover that — see the
"Delegation" section below.

The module is deliberately pure and dependency-free at import time: it never
imports the tool registry at module level, so it can be unit-tested in
isolation and can never fail open because of an import cycle.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Dict, FrozenSet, Iterable, List, Optional, Sequence, Set

log = logging.getLogger(__name__)


# ── Idempotency ───────────────────────────────────────────────────────────────
#
# A run that died mid-tool-call is resumed from its checkpoint
# (agents/checkpoint.py). A read, a search or a listing can simply be issued
# again; a call that changes something outside the run cannot be repeated
# blindly, because it may already have happened. These are the tools whose
# interrupted call the resumed model is told about instead of retrying. Every
# MCP tool (``mcp__*``) is treated the same way: a foreign server's side
# effects are unknown here.

NON_IDEMPOTENT_TOOLS: FrozenSet[str] = frozenset({
    "run_shell", "run_commands", "run_code", "browser_act", "git_publish", "git_commit", "git_push",
    "deploy_project", "stop_project_deployment",
    "write_file", "delete_file", "apply_unified_diff", "create_file", "move_file",
    "create_task", "add_subtask", "update_task", "set_task_dependencies", "delete_task",
    "assign_agent", "start_agent", "run_agent", "run_flow", "trigger_flow", "run_new_flow_tool",
    "send_telegram", "send_message", "notify", "create_notification", "post_webhook",
    "schedule_job", "create_view", "view_serve", "delegate", "run_scheduled_now",
    "stop_run", "stop_instance", "restart_instance", "stop_container", "prune_run_logs",
    "hub_action",
    # schedule_pulse (proactive/from_phrase.py) switches a pulse on once: a
    # job and an agent exist after it ran.
    "schedule_pulse",
    # The guided setup's changes (common/setup_ops.py): a default model, a
    # voice or the demo workspace, each already made once it ran.
    "setup_step",
    # The system workspace's repository copy (tools/system_ops.py): a commit,
    # a written task result and a branch deletion have each already happened.
    "system_commit", "system_attach_patch", "system_prune_branches",
    # A workspace created or deleted from the chat (tools/workspace_management.py).
    "create_workspace", "delete_workspace",
    # A paid picture, clip, audio or model call (tools/special_models.py):
    # repeating it pays twice.
    "generate_image", "generate_video", "synthesize_speech", "ask_special_model",
})


def is_idempotent(tool_id: str) -> bool:
    return tool_id not in NON_IDEMPOTENT_TOOLS and not tool_id.startswith(("mcp__", "mcp:"))


# ── The three capabilities ────────────────────────────────────────────────────

INGESTS_UNTRUSTED = "ingests_untrusted"
READS_PRIVATE = "reads_private"
CAN_EXFILTRATE = "can_exfiltrate"

CAPABILITIES: tuple[str, ...] = (INGESTS_UNTRUSTED, READS_PRIVATE, CAN_EXFILTRATE)

CAPABILITY_LABELS: Dict[str, str] = {
    INGESTS_UNTRUSTED: "ingests untrusted content",
    READS_PRIVATE: "reads private data",
    CAN_EXFILTRATE: "can send data outside",
}


# ── The grant table — the single source of truth ──────────────────────────────
#
# Only tools that grant something appear here; anything absent grants nothing.
# Keep this table explicit rather than derived from ``category``: a category is
# a UI grouping, a capability is a security claim, and the two must not drift.
#
# ``ingests_untrusted`` is granted at the *tool* layer only by tools that pull
# text from outside the operator's control (``run_shell`` via curl/wget, and the
# web tools). Telegram inbound and imported git issues also carry
# attacker-controllable text, but they arrive through the run's *channel*, not
# through a tool grant — see ``channel_capabilities`` below.

CAPABILITY_GRANTS: Dict[str, FrozenSet[str]] = {
    # ── execution: the whole trifecta in one tool ────────────────────────────
    "run_shell": frozenset({INGESTS_UNTRUSTED, READS_PRIVATE, CAN_EXFILTRATE}),
    # The same shell, a list of commands to a call (tools/shell.py).
    "run_commands": frozenset({INGESTS_UNTRUSTED, READS_PRIVATE, CAN_EXFILTRATE}),
    # run_code's real grant depends on configuration and is answered by
    # ``run_code_grants`` below: reads_private only in a no-network sandbox,
    # ingests_untrusted and can_exfiltrate in a run with a limited network
    # (no workspace mount then), the whole trifecta when
    # CODE_RUNNER_FALLBACK=local. This entry is the worst case, which is what
    # a static reading of the table should see.
    "run_code": frozenset({INGESTS_UNTRUSTED, READS_PRIVATE, CAN_EXFILTRATE}),

    # ── filesystem reads ─────────────────────────────────────────────────────
    "read_file": frozenset({READS_PRIVATE}),
    "list_files": frozenset({READS_PRIVATE}),
    "search_text": frozenset({READS_PRIVATE}),
    # The workspace file objects (tools/workspace_files.py): listing names
    # them and reading returns their text, the same class of operator data
    # as a file in the working directory.
    "list_workspace_files": frozenset({READS_PRIVATE}),
    "read_workspace_file": frozenset({READS_PRIVATE}),
    # A transcript of a workspace recording, and a workspace model's answer
    # about a workspace file (tools/special_models.py), bring that file's
    # content into the context like read_workspace_file does.
    "transcribe_audio": frozenset({READS_PRIVATE}),
    "ask_special_model": frozenset({READS_PRIVATE}),

    # ── memory reads ─────────────────────────────────────────────────────────
    "read_memory": frozenset({READS_PRIVATE}),
    "search_memory": frozenset({READS_PRIVATE}),
    "read_structured_memory": frozenset({READS_PRIVATE}),
    "recall": frozenset({READS_PRIVATE}),
    # A memory block is pool content the agent reads back in full.
    "memory_block_read": frozenset({READS_PRIVATE}),
    "recall_episodes": frozenset({READS_PRIVATE}),
    # Walks the pool's knowledge graph and returns what it finds.
    "traverse": frozenset({READS_PRIVATE}),

    # ── task / db reads ──────────────────────────────────────────────────────
    "get_task": frozenset({READS_PRIVATE}),
    "list_tasks": frozenset({READS_PRIVATE}),
    "get_task_result": frozenset({READS_PRIVATE}),
    # A project record names the repo it is backed by and its path inside the
    # workspace — the same class of operator data a task carries, so it is read
    # under the same grant. Scenario/team/loop definitions are configuration the
    # operator wrote *for* the agents and grant nothing, like flows.
    "list_projects_tool": frozenset({READS_PRIVATE}),
    "get_project_tool": frozenset({READS_PRIVATE}),
    # A finished run carries what the agents produced — the team's answer, the
    # loop's result — which is operator data in the same sense a task result is.
    # Starting and stopping a run grant nothing: they spend money, which the
    # approval gate governs, not data, which is what this table is about.
    "get_scenario_run_tool": frozenset({READS_PRIVATE}),
    "get_team_run_tool": frozenset({READS_PRIVATE}),
    "get_loop_run_tool": frozenset({READS_PRIVATE}),

    # ── web ──────────────────────────────────────────────────────────────────
    # Search returns third-party text — ingest, nothing more: the query goes to
    # one fixed API endpoint, which is not a channel an attacker can aim.
    "web_search": frozenset({INGESTS_UNTRUSTED}),
    # map_on_nodes (tools/node_map.py) sends agent-supplied text to models on
    # the linked nodes, only those trusted for the run's data class; what
    # comes back was written on someone's machine, and an untrusted node
    # (public work only) could answer anything: ingest, nothing more.
    "map_on_nodes": frozenset({INGESTS_UNTRUSTED}),
    # Fetch also *sends*: the agent chooses the host, path and query string, so
    # a stolen secret can leave in the URL itself. Ingest and exfiltrate in one
    # tool, which is why it is the second, more restricted grant.
    "fetch_url": frozenset({INGESTS_UNTRUSTED, CAN_EXFILTRATE}),
    # The browser tools (tools/browser.py) are fetch_url with a real browser
    # behind it, and carry the same claim. Opening a page sends the URL;
    # reading returns page text; acting can type agent-chosen text into a
    # form on a site the agent picked, and returns the page title; a
    # screenshot is page content written into the workspace. browser_close
    # moves no data and grants nothing (REVIEWED_NO_GRANT).
    "browser_open": frozenset({INGESTS_UNTRUSTED, CAN_EXFILTRATE}),
    "browser_read": frozenset({INGESTS_UNTRUSTED, CAN_EXFILTRATE}),
    "browser_act": frozenset({INGESTS_UNTRUSTED, CAN_EXFILTRATE}),
    "browser_screenshot": frozenset({INGESTS_UNTRUSTED, CAN_EXFILTRATE}),

    # ── evals ────────────────────────────────────────────────────────────────
    # A case carries operator-written input and the reference answer; a result
    # carries what the agent produced. Both are operator data. A result also
    # carries whatever the agent under test pulled in while producing it, which
    # can include fetched pages — the same reason a run log ingests untrusted
    # content. Building and running grant nothing: writing into the product's
    # own store is not exfiltration, and the spend is the approval gate's job.
    "get_eval_tool": frozenset({READS_PRIVATE}),
    "get_eval_run_tool": frozenset({READS_PRIVATE, INGESTS_UNTRUSTED}),

    # ── service operations ───────────────────────────────────────────────────
    # Two claims are being made here, and the second one is the interesting one.
    #
    # Anything that returns run, session or instance *content* reads private
    # data: a run record carries its input and output, an instance timeline
    # carries the conversation, the routing log carries task titles.
    #
    # Log-bearing tools also ingest untrusted content. A run log holds whatever
    # that run handled — pages it fetched, messages strangers sent it over
    # Telegram — so reading one pulls attacker-controllable text into the
    # reader's context just as surely as fetching the page would. Claiming that
    # honestly is what stops a log reader from ever being combined with an
    # outbound channel, which is exactly the shape that would turn the service's
    # own diagnostics into an exfiltration path.
    #
    # The action tools (stop_run, stop_instance, restart_instance,
    # stop_container, prune_run_logs) grant nothing: they stop and delete,
    # which the approval gate governs, rather than moving data, which is what
    # this table is about. Pure metadata tools (service_health,
    # list_containers, costs_summary) grant nothing either — counts, statuses
    # and totals.
    "container_logs": frozenset({READS_PRIVATE, INGESTS_UNTRUSTED}),
    "instance_logs": frozenset({READS_PRIVATE, INGESTS_UNTRUSTED}),
    "run_log": frozenset({READS_PRIVATE, INGESTS_UNTRUSTED}),
    "list_runs": frozenset({READS_PRIVATE, INGESTS_UNTRUSTED}),
    "search_errors": frozenset({READS_PRIVATE, INGESTS_UNTRUSTED}),
    "instance_timeline": frozenset({READS_PRIVATE, INGESTS_UNTRUSTED}),
    "web_log_recent": frozenset({READS_PRIVATE, INGESTS_UNTRUSTED}),
    "list_instances": frozenset({READS_PRIVATE}),
    "list_sessions": frozenset({READS_PRIVATE}),
    # The assistant's lookup over the hub's records (chat/lookup.py): runs,
    # sessions, spend, tasks and the rest as metadata, never a run's answer,
    # a log or a chat's messages, so it reads private data without ingesting
    # untrusted text and can sit beside notify_user.
    "hub_lookup": frozenset({READS_PRIVATE}),
    # The administrator's service-wide lookup: users, the audit trail, health,
    # containers, settings without secrets, web log hosts. Metadata as well.
    "service_lookup": frozenset({READS_PRIVATE}),
    # The assistant's past conversations with the person
    # (tools/assistant_conversations.py): titles and the person's own
    # messages in their own thread, never an answer or a tool's output.
    "assistant_conversations": frozenset({READS_PRIVATE}),
    # The guided setup (common/setup_guide.py): which steps are done, provider
    # names, counts and model ids read from the install, never a key or a
    # record's content.
    "setup_guide": frozenset({READS_PRIVATE}),
    "routing_log": frozenset({READS_PRIVATE}),

    # ── system workspace (tools/system_ops.py) ───────────────────────────────
    # system_run_tests returns the tail of a pytest run over the repository
    # copy: the operator's own code and whatever it prints, so it reads
    # private data. It does not claim can_exfiltrate, and that claim is only
    # fully true in one of its two runners. In docker mode the run is a
    # container with --network none, like run_code's sandbox. In local mode it
    # is a subprocess with a stripped environment (no keys, no database URL,
    # a throwaway state directory) but the host's network, so test code the
    # agent wrote could open a socket; docs/system-workspace.md tells the
    # operator to run the system workspace in docker for that reason. The
    # other system_* tools grant nothing (REVIEWED_NO_GRANT below).
    "system_run_tests": frozenset({READS_PRIVATE}),

    # ── outbound channels ────────────────────────────────────────────────────
    # These deliver free text to a chat transport (Telegram today). The
    # destination is the operator, but the *payload* is agent-controlled, which
    # is exactly the exfiltration shape.
    "notify_user": frozenset({CAN_EXFILTRATE}),
    "schedule_notification": frozenset({CAN_EXFILTRATE}),
    # Proxies a caller-supplied upstream URL through the view server.
    "view_serve": frozenset({CAN_EXFILTRATE}),
    # git_publish pushes a branch to GitHub/GitLab and opens a PR/MR — the
    # payload is the workspace's own tracked (and newly added) files, chosen by
    # the agent's commit, leaving the system over a real network destination.
    # Reading issues/PRs with the same token (connectors/git/providers.py)
    # grants nothing: this is the one direction that moves bytes outward.
    "git_publish": frozenset({CAN_EXFILTRATE}),

    # ── connectors (tools/connector_tools.py aggregates these) ──────────────
    # channel_send delivers agent-written text to a Slack/Discord/Teams/mail
    # chat: the notify_user shape over another transport.
    "channel_send": frozenset({CAN_EXFILTRATE}),
    # Issue trackers (connectors/trackers: Jira, Linear). Reading an issue
    # pulls text strangers wrote into context; a comment, a transition or a
    # new issue carries agent-written text out.
    "tracker_list_issues": frozenset({INGESTS_UNTRUSTED, READS_PRIVATE}),
    "tracker_get_issue": frozenset({INGESTS_UNTRUSTED, READS_PRIVATE}),
    "tracker_sync": frozenset({INGESTS_UNTRUSTED, READS_PRIVATE}),
    "tracker_comment": frozenset({CAN_EXFILTRATE}),
    "tracker_transition": frozenset({CAN_EXFILTRATE}),
    "tracker_create_issue": frozenset({CAN_EXFILTRATE}),
    # Google Workspace (connectors/google): Drive, Docs, Sheets, Calendar.
    # Documents and sheets are the operator's private data, written by
    # whoever shared them; a write sends agent text into a Google account.
    "google_drive_search": frozenset({INGESTS_UNTRUSTED, READS_PRIVATE}),
    "google_drive_import": frozenset({INGESTS_UNTRUSTED, READS_PRIVATE}),
    "google_sheets_read": frozenset({INGESTS_UNTRUSTED, READS_PRIVATE}),
    "google_sheets_append": frozenset({CAN_EXFILTRATE}),
    "google_docs_create": frozenset({CAN_EXFILTRATE}),
    "google_calendar_list": frozenset({INGESTS_UNTRUSTED, READS_PRIVATE}),
    "google_calendar_create": frozenset({CAN_EXFILTRATE}),
    # Microsoft Graph (connectors/microsoft): the Outlook calendar.
    "outlook_calendar_list": frozenset({INGESTS_UNTRUSTED, READS_PRIVATE}),
    "outlook_calendar_create": frozenset({CAN_EXFILTRATE}),
    # Knowledge bases (connectors/knowledge: Notion, Confluence).
    "notion_search": frozenset({INGESTS_UNTRUSTED, READS_PRIVATE}),
    "notion_read_page": frozenset({INGESTS_UNTRUSTED, READS_PRIVATE}),
    "notion_import": frozenset({INGESTS_UNTRUSTED, READS_PRIVATE}),
    "notion_create_page": frozenset({CAN_EXFILTRATE}),
    "notion_append": frozenset({CAN_EXFILTRATE}),
    "confluence_search": frozenset({INGESTS_UNTRUSTED, READS_PRIVATE}),
    "confluence_read_page": frozenset({INGESTS_UNTRUSTED, READS_PRIVATE}),
    "confluence_import": frozenset({INGESTS_UNTRUSTED, READS_PRIVATE}),
    "confluence_create_page": frozenset({CAN_EXFILTRATE}),
    # Read-only databases (connectors/databases): rows are operator data.
    # The query only ever goes to a connection the operator configured, so
    # nothing agent-chosen leaves the system.
    "db_list_connections": frozenset({READS_PRIVATE}),
    "db_schema": frozenset({READS_PRIVATE}),
    "db_query": frozenset({READS_PRIVATE}),
    # Connection proposals (tools/connection_setup.py, connectors/proposals.py).
    # They grant nothing: connection_options returns names and configured
    # flags, never a value, URL or command of an existing item;
    # propose_connection only records a proposal a person applies (secrets
    # typed by that person, an MCP claim reset to every capability), and the
    # one line it reads back is the hub's own summary of what was done.
    "connection_options": frozenset(),
    "propose_connection": frozenset(),
    "connection_proposal_status": frozenset(),

    # ── project deployments (tools/project_deploy.py) ────────────────────────
    # Every answer carries the deployment's share key (in browser_url) and the
    # services' commands and variables, operator-authored private content.
    # The logs are whatever the deployed app printed, which includes the
    # request lines of strangers who opened its share link.
    "deploy_project": frozenset({READS_PRIVATE}),
    "project_deployment_status": frozenset({READS_PRIVATE}),
    "stop_project_deployment": frozenset({READS_PRIVATE}),
    "project_deployment_logs": frozenset({READS_PRIVATE, INGESTS_UNTRUSTED}),

    # ── agent and job reads ──────────────────────────────────────────────────
    # get_agent_tool returns instructions.md, capabilities.md and usage.md in
    # full — an agent's system prompt is operator-authored private content in
    # exactly the sense a task description is, so reading it carries the same
    # grant as get_task. list_agents_tool, by contrast, returns only id, name
    # and description, so it stays in REVIEWED_NO_GRANT.
    "get_agent_tool": frozenset({READS_PRIVATE}),
    # Workspace management (tools/workspace_management.py), the main agent's
    # in the default workspace only (common/workspace_scope.py). The reads
    # return workspace metadata the acting user owns: descriptions, the
    # workspace instructions (operator-authored, like an agent's prompt), the
    # agent roster and the default model, so they carry the get_agent_tool
    # grant. The writes grant nothing: they change that metadata inside the
    # hub and echo back the fields the caller passed. None of them reads or
    # changes a secret, isolation, hooks, members or connectors.
    "list_workspaces": frozenset({READS_PRIVATE}),
    "get_workspace": frozenset({READS_PRIVATE}),
    "create_workspace": frozenset(),
    "update_workspace": frozenset(),
    "delete_workspace": frozenset(),
    "add_workspace_agent": frozenset(),
    "remove_workspace_agent": frozenset(),
    # A scheduled job carries a title and message the operator or an agent
    # wrote for later delivery — the same class of authored content a task's
    # title and description carry, so list_scheduled is read under the same
    # grant as list_tasks.
    "list_scheduled": frozenset({READS_PRIVATE}),
    # One job with its firing journal: the same authored content, plus the
    # errors its firings hit.
    "get_scheduled": frozenset({READS_PRIVATE}),
    # Fires a job now: a notification job delivers its message at once, the
    # same channel schedule_notification opens.
    "run_scheduled_now": frozenset({CAN_EXFILTRATE}),

    # ── geometry engine ──────────────────────────────────────────────────────
    # The mesh_* tools drive a local Blender through a fixed command whitelist.
    # They grant nothing, and the reasoning is worth writing down because "it
    # runs a whole application" looks alarming: the engine takes named
    # operations with validated numeric arguments, never Blender Python, so an
    # agent cannot express a read or a send through it. Nothing enters agent
    # context from outside the system (geometry is authored, not fetched),
    # nothing private is read, and the files produced land in the view's own
    # assets or, for mesh_export, inside the agent's own workspace — writing
    # into a workspace the agent already writes to is not an outbound channel.
    "mesh_new": frozenset(), "mesh_select": frozenset(), "mesh_group": frozenset(),
    "mesh_extrude": frozenset(), "mesh_inset": frozenset(), "mesh_bevel": frozenset(),
    "mesh_transform": frozenset(), "mesh_subdivide": frozenset(), "mesh_delete": frozenset(),
    "mesh_merge": frozenset(), "mesh_normals": frozenset(), "mesh_validate": frozenset(),
    "mesh_stats": frozenset(), "mesh_preview": frozenset(), "mesh_history": frozenset(),
    "mesh_revert": frozenset(), "mesh_export": frozenset(),
    # slides_export writes a .pptx of a slides view the agent authored into the
    # agent's own workspace, like mesh_export: nothing is read from outside the
    # system (remote slide images are never fetched) and nothing leaves it.
    "slides_export": frozenset(),
}

# Tools that are reachable from an agent tool list but do not appear in
# ``TOOL_CATALOG`` (they are attached through a group alias or a subsystem
# builder). Listed explicitly so the audit does not warn about them: absence
# from this set *and* from the catalog means nobody has classified the tool.
REVIEWED_NO_GRANT: FrozenSet[str] = frozenset({
    # task_management group members outside the catalog
    "block_task", "stop_task", "create_sequence",
    # delete_task returns only the count and the deleted task's id, key and title
    "delete_task",
    # project-graph builders — write into the workspace's own structure graph
    "add_graph_node", "add_graph_edge", "delete_graph_node", "delete_graph_edge",
    "clear_graph",
    # memory writers — write into pools, never out of the system
    "write_structured_memory", "append_journal", "remember", "record_episode",
    "memory_block_append", "memory_block_replace",
    # and their counterparts: forget deletes from the pool, link adds a graph edge
    "forget", "link",
    # skills. read_skill_file reads only the files listed in one attached
    # skill's own folder (.claude/skills/<name>/), material the workspace
    # published as part of that skill, the same way get_skill returns its
    # SKILL.md body; it cannot reach any other workspace file.
    "get_skill", "create_skill", "read_skill_file",
    # conversation handoff (tools/handoff.py): ends the turn and names the
    # next agent, which then runs on its own tool set (checked at its own
    # build). Nothing comes back to the caller, so unlike run_agent_tool it
    # opens no path for the caller to read through another agent.
    "handoff_to_agent",
    # consult_advisor (tools/advisor.py): sends a question and context the
    # agent writes to the advisor model the operator chose on the Models
    # page, the same provider path the agent's own model calls take, and
    # returns that model's answer. It reads nothing the agent does not
    # already hold and reaches no destination the run does not already use.
    "consult_advisor",
    # wake_agent (tools/schedule_management.py): nudges another agent's pulse
    # with a message and gets an acknowledgement back, never that agent's
    # output. The woken agent runs on its own tool set under its own guard,
    # and a profile that accepts wakes from agents decides whom it listens to.
    "wake_agent",
    # The consent portal (connectors/consent/tools.py). request_account_access
    # hands the person in the conversation a link to a page they open
    # themselves; revoke_account_access drops that person's own grant. Neither
    # reads data nor sends anything out; what the grant lets the Google and
    # Microsoft tools do is classified on those tools.
    "request_account_access", "revoke_account_access",

    # ── filesystem writes ────────────────────────────────────────────────────
    # write_file, create_file and apply_unified_diff all return only the
    # workspace-relative path(s) touched (apply_unified_diff also echoes the
    # op per path); delete_file returns the path it removed. None of them read
    # existing file content back into the caller's context, so unlike
    # read_file/list_files/search_text they grant nothing.
    "write_file", "delete_file", "apply_unified_diff", "create_file",
    # save_workspace_file stores text the agent already holds as a workspace
    # file and returns only the new record (id, name, size), like write_file.
    "save_workspace_file",
    # The workspace's special models (tools/special_models.py) make a picture,
    # a clip or audio from text the agent already holds and return only the
    # new file's record. The model is the operator's chosen provider, the
    # same trust as the agent's own model, so the prompt is not data sent out.
    "generate_image", "generate_video", "synthesize_speech",

    # ── memory writes / derivations ──────────────────────────────────────────
    # write_memory persists into a pool, like write_structured_memory above.
    # extract_from_text distills text the caller already supplied into a
    # reviewable proposal without touching the memory store; save_extraction
    # then persists that already-seen proposal. Neither reads anything the
    # caller did not already hand it.
    "write_memory", "extract_from_text", "save_extraction",

    # ── human-in-the-loop ─────────────────────────────────────────────────────
    # ask_user's return value is the question it was given, tagged so the
    # runner ends the turn — not the user's answer. The answer re-enters
    # context later as ordinary conversation history, over the same trusted
    # surface the rest of the run happens on, not through this tool's result.
    "ask_user",

    # ── task writes ───────────────────────────────────────────────────────────
    # These persist into the task store, like create_task; whatever they echo
    # back is content the calling agent already supplied or already had.
    "create_task", "add_subtask", "update_task", "set_task_dependencies",

    # ── pure computation / control flow ──────────────────────────────────────
    # think is a scratchpad that returns its own input unchanged. calculator
    # evaluates an expression the caller supplied. Neither touches a store, the
    # network or another agent.
    "think", "calculator",

    # ── agent coordination: task-based delegation and status ────────────────
    # assign_agent_tool and start_agent_tool set up and kick off a task-bound
    # agent run but return only confirmation, not the run's output — the
    # output is read later through get_task_result, which already carries its
    # own grant. assign_flow_tool does the same for a saved flow: the flow
    # becomes the task's executor and its run starts, the tool returns the
    # task and a run id, and the outcome is again read through
    # get_task_result. get_agent_status_tool and stop_agent_tool report/change
    # run state (booleans, status strings), never run content, and
    # wait_for_agent_tool is get_agent_status_tool after a short sleep: it
    # returns exactly the same status fields, for watching an agent work on
    # a task, so it is no more a delegation edge than the status tool is.
    # list_flows_tool lists flow ids/names for the user to pick from, not a
    # flow's graph (that is get_flow_tool, itself configuration — see below).
    "assign_agent_tool", "assign_flow_tool", "start_agent_tool",
    "get_agent_status_tool", "wait_for_agent_tool", "stop_agent_tool",
    "list_flows_tool",
    # reject_assignment_tool clears a pending assignment and resets task
    # status; same shape as stop_agent_tool, control only.
    "reject_assignment_tool",

    # ── agent management: writes and structural listing ──────────────────────
    # list_agents_tool returns id/name/description only, never a system prompt
    # (that is get_agent_tool, classified above). create_agent_tool and
    # delete_agent_tool report what was created/removed; modify_agent_tool
    # echoes back the fields the caller supplied or merged. See
    # ``effective_capabilities`` for why create/modify granting nothing extra
    # still holds once delegation is considered.
    "list_agents_tool", "create_agent_tool", "modify_agent_tool", "delete_agent_tool",
    # list_models_tool returns catalog ids and context windows, configuration
    # the Models page shows to everyone, never a key or a prompt.
    "list_models_tool",

    # ── schedule management: writes ──────────────────────────────────────────
    # schedule_task creates a job from caller-supplied fields; cancel_scheduled
    # and update_scheduled report/change a job the caller named by id. Reading
    # the roster (list_scheduled) is classified above.
    "schedule_task", "cancel_scheduled", "update_scheduled",
    # schedule_agent_run, schedule_flow, schedule_loop and
    # schedule_memory_consolidation create a job for an agent, a flow, a loop
    # or a pool of the workspace; pause/resume change a job's status. None
    # can set a deployment's secrets, the one resource that is a grant.
    "schedule_agent_run", "schedule_flow", "schedule_loop", "schedule_memory_consolidation", "pause_scheduled",
    "resume_scheduled",

    # ── flow / world / scenario / team / loop management ─────────────────────
    # All of these are configuration the operator authored *for* the agents —
    # a graph of nodes and edges, a simulated place, an environment plus a
    # cast, a roster, an exit criterion — never operator data in the sense a
    # task, a project record or an agent's instructions are. Reading, writing,
    # deleting and validating any of them grants nothing.
    "create_flow_tool", "get_flow_tool", "modify_flow_tool", "delete_flow_tool",
    "validate_flow_tool",
    "list_worlds_tool", "list_world_templates_tool", "get_world_tool",
    "create_world_tool", "modify_world_tool", "validate_world_tool",
    "delete_world_tool",
    "list_environments_tool", "list_scenarios_tool", "create_scenario_tool",
    "get_scenario_tool", "modify_scenario_tool", "delete_scenario_tool",
    "validate_scenario_tool", "create_scenario_from_template_tool",
    "list_teams_tool", "create_team_tool", "get_team_tool", "modify_team_tool",
    "delete_team_tool",
    "list_loops_tool", "create_loop_tool", "get_loop_tool", "modify_loop_tool",
    "delete_loop_tool", "validate_loop_tool",

    # ── project management: writes ───────────────────────────────────────────
    # list_projects_tool / get_project_tool are classified READS_PRIVATE
    # (CAPABILITY_GRANTS above) because a project record names a real repo and
    # an on-disk path. These writes echo back only what the caller supplied or
    # merged, the same reasoning as modify_agent_tool.
    "create_project_tool", "modify_project_tool", "delete_project_tool",

    # ── entity runs: stopping ────────────────────────────────────────────────
    # stop_*_run_tool just interrupts a run in progress; the approval gate
    # governs the spend/interruption, not this table. Starting one
    # (run_scenario_tool / run_team_tool / run_loop_tool) is a delegation edge
    # instead — see DELEGATING_TOOLS below, which is where their real
    # capability lives (the run's content is read back later through
    # get_scenario_run_tool / get_team_run_tool / get_loop_run_tool, already
    # classified READS_PRIVATE above).
    "stop_scenario_run_tool", "stop_team_run_tool", "stop_loop_run_tool",

    # ── visualization / views / geometry-adjacent scene tools ───────────────
    # Every view_*, graph_*, scene_*, slides_*, document_*, sim_configure,
    # math_plot and view_compute tool operates on a view the agent itself is
    # authoring, rendered through the hub's own view server — not a stored
    # user document, not an external destination. view_get reads back only
    # element ids, control values and a live user's control changes, which is
    # the same trusted, same-session surface ask_user's answer arrives over,
    # not attacker-controllable or private stored content. view_add_asset
    # binds a workspace file into a view and returns an ``asset://`` ref, never
    # the file's content. (view_serve is the one exception — it proxies an
    # upstream URL and is classified CAN_EXFILTRATE above.)
    "create_view", "view_apply_ops", "view_get", "view_add_control",
    "view_remove_control", "view_revert", "view_snapshot", "view_link",
    "graph_add_node", "graph_add_edge",
    "graph_remove", "graph_set_layout", "scene_environment", "scene_camera",
    "scene_light", "view_add_asset", "suggest_view", "view_set_timeline",
    "sim_configure", "math_plot", "view_annotate", "slides_add", "slides_style",
    "document_set", "view_compute", "view_serve_stop",

    # ── evals: building and running ──────────────────────────────────────────
    # list_evals_tool and list_graders_tool are structural metadata (counts,
    # names, which graders cost money). create_eval_tool, modify_eval_tool,
    # add_eval_case_tool and remove_eval_case_tool build a dataset from fields
    # the caller supplies. estimate_eval_tool and run_eval_tool project or
    # spend against that dataset; writing into the product's own store is not
    # exfiltration, and the spend is the approval gate's job. list_eval_runs_tool
    # returns only status and aggregate score, never the cases or the matrix
    # (that is get_eval_run_tool, classified READS_PRIVATE + INGESTS_UNTRUSTED
    # above, since a result can carry whatever the agent under test pulled in).
    "list_evals_tool", "list_graders_tool", "create_eval_tool", "modify_eval_tool",
    "add_eval_case_tool", "remove_eval_case_tool", "estimate_eval_tool",
    "run_eval_tool", "list_eval_runs_tool",

    # ── documentation ─────────────────────────────────────────────────────────
    # Read-only over files the product ships — public by construction, so
    # neither private data nor untrusted input.
    "search_docs", "read_doc",

    # ── browser ───────────────────────────────────────────────────────────────
    # Ends this run's browser session; nothing is read or sent.
    "browser_close",

    # ── service ops: pure metadata and destructive actions ───────────────────
    # service_health, list_containers and costs_summary are counts, statuses
    # and totals, not content. stop_run, stop_instance, restart_instance,
    # stop_container and prune_run_logs stop and delete, which the approval
    # gate governs, not data.
    "service_health", "list_containers", "costs_summary",
    "stop_run", "stop_instance", "restart_instance", "stop_container", "prune_run_logs",
    # run_diagnostics (common/doctor.py) returns check statuses, counts and
    # one sentence summaries, the same class of metadata as service_health.
    "run_diagnostics",
    # hub_action (chat/actions.py) stops, pauses or resumes one record after a
    # person's yes on its card; it returns the new state, nothing read.
    "hub_action",
    # setup_step (common/setup_ops.py) sets the default model, the assistant's
    # voice or the demo after a person's yes; it returns a sentence, nothing
    # read. show_on_screen only names a dashboard page for the person's screen.
    "setup_step", "show_on_screen",
    # schedule_pulse (proactive/from_phrase.py) saves a schedule and an
    # instruction after a person's yes and returns the schedule in words.
    "schedule_pulse",

    # ── system workspace: the repository copy ────────────────────────────────
    # system_repo_sync fetches the local repository into the local copy and
    # returns a head and a branch name. system_commit writes a commit into the
    # copy and echoes the branch, sha and file names the agent itself changed.
    # system_attach_patch writes the diff into the task result (the product's
    # own store) and returns the branch, commit and a diff stat.
    # system_prune_branches deletes branches of the copy, which the approval
    # gate governs. None of them moves data outside the system.
    "system_repo_sync", "system_commit", "system_attach_patch", "system_prune_branches",

    # ── a task's branch in its project's repository ──────────────────────────
    # commit_task_work (tools/task_commit.py) writes a commit to the task's
    # own branch of the local clone and returns the branch, the sha and the
    # names of the files the agent itself changed. Nothing is read and
    # nothing leaves the machine: it never pushes.
    "commit_task_work",
})

# Reviewed and classified, but outside the catalog.
CAPABILITY_GRANTS_EXTRA: Dict[str, FrozenSet[str]] = {
    "read_graph_view": frozenset({READS_PRIVATE}),
    "get_project_graph": frozenset({READS_PRIVATE}),
}

# Legacy group aliases accepted in ``AgentSpec.tools`` (see
# ``AgentFactory._create_tools``). A group grants the union of its members.
ALIAS_GRANTS: Dict[str, FrozenSet[str]] = {
    "filesystem": frozenset({READS_PRIVATE}),
    "task_management": frozenset({READS_PRIVATE}),
    "schedule_management": frozenset({CAN_EXFILTRATE}),
    "agent_coordination": frozenset(),
    "agent_management": frozenset(),
    "agent_flows": frozenset(),
    "flow_management": frozenset(),
    "scenario_management": frozenset(),
    "world_management": frozenset(),
    "team_management": frozenset(),
    "loop_management": frozenset(),
    # The group's reads carry the grant its read tools do.
    "project_management": frozenset({READS_PRIVATE}),
    "entity_runs": frozenset({READS_PRIVATE}),
    # The service-ops group carries what its log readers carry: run and session
    # content is private, and a log holds whatever the run handled, which can be
    # a page it fetched or a message a stranger sent it.
    "service_ops": frozenset({READS_PRIVATE, INGESTS_UNTRUSTED}),
    # Reading a result pulls in what the agent under test produced.
    "evals": frozenset({READS_PRIVATE, INGESTS_UNTRUSTED}),
    # Product documentation the operator installed with the product. Public by
    # construction, so it is neither private data nor untrusted input.
    "docs": frozenset(),
    # Modelling operations on a local engine: see the mesh_* entries above.
    "geometry": frozenset(),
}


# ── External MCP servers ──────────────────────────────────────────────────────
#
# An MCP server is a collection of tools defined somewhere else, attached per
# workspace (see mcp_client/). Its tools cannot appear in the tables above:
# they are not in this repository, they differ per workspace, and a remote
# server is free to rename them between two agent builds.
#
# They are still classified, just from a different source. The operator ticks
# the three capabilities once per server when attaching it, and every tool from
# that server inherits them. Per server rather than per tool because a per-tool
# claim would have to be derived from the tool's own name or description, and a
# server that calls its exfiltration endpoint ``get_weather`` would then classify
# itself. The one party who can make an honest claim is the person who attached
# the server.

MCP_TOOL_PREFIX = "mcp__"
MCP_ALIAS_PREFIX = "mcp:"


def _mcp_server_of(tool_id: str) -> Optional[str]:
    """The server id behind an MCP tool id or group alias, else ``None``.

    ``mcp__<server>__<tool>`` names one tool, ``mcp:<server>`` names the whole
    server the way ``filesystem`` names the filesystem group. Server ids are
    validated (``mcp_client.store.validate_id``) to contain no double
    underscore, so this split has exactly one reading.
    """
    text = str(tool_id or "")
    if text.startswith(MCP_ALIAS_PREFIX):
        return text[len(MCP_ALIAS_PREFIX):].strip().lower() or None
    if text.startswith(MCP_TOOL_PREFIX):
        server, sep, tool = text[len(MCP_TOOL_PREFIX):].partition("__")
        if sep and server and tool:
            return server.strip().lower()
    return None


def mcp_grants(tool_id: str) -> Optional[FrozenSet[str]]:
    """Capabilities an MCP tool id or alias grants, or ``None`` if it is neither.

    ``None`` and ``frozenset()`` mean different things here: the first says
    "this is not an MCP id, keep looking", the second says "it is, and its
    server grants nothing". A server that is not configured in the active
    workspace also reads as granting nothing, and that is accurate rather than
    lenient: with no configuration there is no server to connect to, so the
    agent gets no tool from it either (``mcp_client.client.expand_ids``).

    The lookup is lazy and defensive by design — this module must stay
    importable without the MCP package, and a capability check must never be
    the thing that raises.
    """
    server = _mcp_server_of(tool_id)
    if server is None:
        return None
    try:
        from common.workspace_context import resolve_active_workspace
        from mcp_client.store import server_capabilities
        return server_capabilities(resolve_active_workspace(), server)
    except Exception:  # noqa: BLE001 - an unreadable MCP config grants nothing, the run goes on
        log.warning(
            "capability model: could not read the configuration of MCP server %r "
            "— treating it as granting nothing.", server,
        )
        return frozenset()


# ── Configuration-dependent grants ────────────────────────────────────────────
#
# run_code (tools/run_code.py) runs a snippet in a sandbox (sandbox/) with no
# network and at most a read-only workspace mount: it can read private files
# but has no way in for untrusted text and no way out. With
# CODE_RUNNER_FALLBACK=local the same snippet runs as a host subprocess with
# the network and the host's filesystem, which is run_shell's whole trifecta.
# In a run whose environment has a ``limited`` network (AGENTS_HUB_NETWORK,
# set by environments/launch.py in the run's own process), the snippet can
# reach that environment's hosts: text from them comes in, anything can go
# out to them. run_code then refuses the workspace mount, so it grants
# ingests_untrusted and can_exfiltrate but not reads_private; the tool set's
# own check catches an agent that also reads private files, exactly as it does
# for the web tools. That is decided at build time, when the run's environment
# is known (agents.capability_guard, build time); at save time no environment
# is set and the sandboxed claim applies. The claim is looked up lazily the way
# ``mcp_grants`` reads a server's configuration, and fails closed: if the
# setting cannot be read, the worst case applies.

_RUN_CODE_SANDBOXED: FrozenSet[str] = frozenset({READS_PRIVATE})
_RUN_CODE_NETWORKED: FrozenSet[str] = frozenset({INGESTS_UNTRUSTED, CAN_EXFILTRATE})


def run_code_grants() -> FrozenSet[str]:
    """What ``run_code`` grants under the current configuration and, inside
    a run, under that run's environment network."""
    import os

    try:
        from common.config import settings
        fallback = str(getattr(settings, "code_runner_fallback", "") or "").strip().lower()
    except Exception:  # noqa: BLE001 - an unreadable setting falls back to the default grant
        log.debug("code runner fallback setting unreadable", exc_info=True)
        return CAPABILITY_GRANTS["run_code"]
    if fallback == "local":
        return CAPABILITY_GRANTS["run_code"]
    if os.environ.get("AGENTS_HUB_NETWORK", "").strip().lower() == "limited":
        return _RUN_CODE_NETWORKED
    return _RUN_CODE_SANDBOXED


# ── Delegation ────────────────────────────────────────────────────────────────
#
# A tool set's *own* grants (above) are only half the picture. An agent that
# holds none of the three capabilities but can call ``run_agent_tool`` on an
# agent that holds all three effectively holds all three: it can ask that
# agent to do the reading/ingesting/sending on its behalf. These tools are the
# edges of that delegation graph — calling one hands the request (and, for the
# poll/wait tools, the eventual result) to another agent, whose own tool set
# is not visible in the caller's tool list at all.
#
# They are deliberately NOT given a grant in ``CAPABILITY_GRANTS``: a bare
# ``run_agent_tool`` grants nothing *on its own* (there is nothing to read,
# ingest or send without a target), and folding its real effect into a static
# per-tool grant would either overclaim for a caller with a harmless
# delegation allowlist or underclaim for one with none. Instead
# ``effective_capabilities`` below walks the graph these tools open and unions
# in what is actually reachable.
DELEGATING_TOOLS: FrozenSet[str] = frozenset({
    "run_agent_tool", "delegate_task_tool", "run_flow_tool",
    "run_new_flow_tool", "run_team_tool", "run_loop_tool", "run_scenario_tool",
})
# wait_for_agent_tool is not an edge: it hands no work to anyone and returns
# the same status fields as get_agent_status_tool (see the agent coordination
# entry in REVIEWED_NO_GRANT above). assign_flow_tool and assign_agent_tool
# are not edges for the same reason assign_agent_tool never was: the task
# system runs the executor and the output is read through get_task_result.

# create_agent_tool / modify_agent_tool are NOT in DELEGATING_TOOLS. They can
# hand another agent an arbitrary tool list, which looks like the same shape —
# but whatever they create or change is itself re-validated by the save-time
# guard (``agents.registry.add_agent`` -> ``check_agent_tools``) before it can
# be persisted. An agent holding create/modify can therefore only ever reach a
# tool set the guard would already have accepted on its own; there is no
# additional reach for this graph to add on top of that.


# ── Declared secrets ─────────────────────────────────────────────────────────
#
# An agent that declares workspace secrets (``AgentSpec.secrets``, see
# common/secrets.py) receives them as environment variables, which is reading
# private data whatever its tools are. Rather than a second input to every
# check, a declared secret travels as a pseudo tool id ``secrets:<NAME>``
# that grants reads_private, so it shows up in ``capability_sources`` and in a
# Violation under exactly that label.

SECRET_GRANT_PREFIX = "secrets:"


def secret_grant_ids(names: Optional[Iterable[str]]) -> List[str]:
    """The pseudo tool ids for an agent's declared secrets."""
    out: List[str] = []
    for name in names or []:
        label = f"{SECRET_GRANT_PREFIX}{str(name).strip()}"
        if str(name).strip() and label not in out:
            out.append(label)
    return out


def _secrets_of(agent_id: str) -> List[str]:
    """A registered agent's declared secrets as pseudo tool ids. Never raises."""
    try:
        from agents.registry import get_agent  # lazy: avoid an import cycle
        spec = get_agent(agent_id)
    except Exception:  # noqa: BLE001 - an agent lookup that fails grants no secrets
        log.debug("agent secrets lookup failed for %s", agent_id, exc_info=True)
        return []
    return secret_grant_ids(getattr(spec, "secrets", None)) if spec is not None else []


def _delegates_of(agent_id: str) -> Optional[List[str]]:
    """Delegation allowlist of a registered agent, or ``None`` for "no restriction".

    Mirrors ``tools.langchain_tools._caller_delegates``: a non-empty
    ``AgentSpec.delegates`` restricts reachability to exactly that list; an
    empty list, a missing field, or an agent record that does not exist yet
    (the save-time check for a brand-new agent, before its first write) all
    mean unrestricted — the agent can reach every agent in the registry.
    Never raises: a lookup failure is treated the same as "not found".
    """
    try:
        from agents.registry import get_agent  # lazy: avoid an import cycle
        spec = get_agent(agent_id)
    except Exception:  # noqa: BLE001 - an agent lookup that fails means no delegation allow-list
        log.debug("agent delegation lookup failed for %s", agent_id, exc_info=True)
        return None
    if spec is None:
        return None
    allow = list(getattr(spec, "delegates", None) or [])
    return _expand_roles(allow) or None


def _expand_roles(ids: Sequence[str]) -> List[str]:
    """``ids`` with each workspace role reference (``@coder``) replaced by
    every agent that may hold it in some workspace (agents/roles.py). The
    guard judges an agent without a workspace, so it must see every path a
    workspace's binding can open. Never raises: without the roles module the
    ids stay as they are."""
    if not any(str(i).startswith("@") for i in ids or []):
        return list(ids or [])
    try:
        from agents.roles import expand_all  # lazy: avoid an import cycle
        return expand_all(ids)
    except Exception:  # noqa: BLE001 - a reference left unexpanded reaches no agent at run time either
        log.debug("capability guard: could not expand role references", exc_info=True)
        return list(ids or [])


def _all_agent_ids() -> List[str]:
    """Every agent id currently in the registry. Lazy import, never fatal."""
    try:
        from agents.registry import list_agents  # lazy: avoid an import cycle
        return [spec.id for spec in list_agents()]
    except Exception:  # noqa: BLE001 - an unreadable registry lists no agents
        log.debug("agent registry listing failed", exc_info=True)
        return []


def _delegation_targets(agent_id: str) -> List[str]:
    allow = _delegates_of(agent_id)
    return allow if allow is not None else _all_agent_ids()


def _walk_delegation_graph(
    agent_id: str,
    tools: Sequence[str],
    *,
    resolve_agent_tools,
    depth: int,
    root_delegates: Optional[Sequence[str]] = None,
) -> tuple:
    """Shared traversal behind ``effective_capabilities`` / ``effective_capability_sources``.

    Returns ``(capabilities, sources)`` where ``sources`` follows the same
    shape as ``capability_sources`` — a capability mapped to the labels that
    granted it — except a label reached through delegation reads
    ``"via <tool> -> <agent id>: <tool ids>"`` instead of a bare tool id, so a
    violation can name the path rather than just the fact of reachability.

    Breadth-first, cycle-safe (a ``visited`` set seeded with ``agent_id``) and
    depth-limited (at most ``depth`` delegation hops from the root).

    ``root_delegates``: the reachability of every hop is normally resolved
    from the registry (``_delegation_targets`` -> ``_delegates_of`` ->
    ``agents.registry.get_agent``), which is exactly right for an agent
    already on disk. It is wrong for the root of a save-time check: the spec
    being validated (a brand-new agent, or an existing one with its
    ``delegates`` field being changed) is not the one the registry would
    return yet, so a lookup there sees either nothing or the stale prior
    value, not the allowlist actually being saved. Pass the spec's own
    ``delegates`` here to resolve the *first* hop from it instead of the
    registry; every later hop (an already-persisted agent) still goes through
    the registry as usual. ``None`` (the default) leaves the root on the
    registry lookup too, unchanged from before this parameter existed.
    """
    tools = list(tools or [])
    caps: Set[str] = set(capabilities_of(tools))
    sources: Dict[str, List[str]] = capability_sources(tools)

    if not any(t in DELEGATING_TOOLS for t in tools):
        return caps, sources

    def _targets_of(aid: str) -> List[str]:
        if aid == agent_id and root_delegates is not None:
            allow = _expand_roles(list(root_delegates))
            return allow if allow else _all_agent_ids()
        return _delegation_targets(aid)

    visited: Set[str] = {agent_id}
    frontier: List[tuple] = [(agent_id, tools, "")]
    hops = 0
    while frontier and hops < max(0, int(depth)):
        hops += 1
        next_frontier: List[tuple] = []
        for aid, atools, prefix in frontier:
            delegating_tool = next((t for t in atools if t in DELEGATING_TOOLS), None)
            if delegating_tool is None:
                continue
            for target_id in _targets_of(aid):
                if target_id in visited:
                    continue
                visited.add(target_id)
                # A delegate's declared secrets are part of what it can read,
                # so they are reached through delegation like its tools are.
                target_tools = list(resolve_agent_tools(target_id) or [])
                target_tools += [s for s in _secrets_of(target_id) if s not in target_tools]
                hop = f"via {delegating_tool} -> {target_id}"
                path = f"{prefix} -> {hop}" if prefix else hop
                for cap in capabilities_of(target_tools):
                    granting = sorted(t for t in target_tools if cap in grants_of(t))
                    label = f"{path}: {', '.join(granting) or '?'}"
                    caps.add(cap)
                    sources.setdefault(cap, [])
                    if label not in sources[cap]:
                        sources[cap].append(label)
                next_frontier.append((target_id, target_tools, path))
        frontier = next_frontier
    return caps, sources


def effective_capabilities(
    agent_id: str,
    tools: Iterable[str],
    *,
    resolve_agent_tools,
    depth: int = 4,
    root_delegates: Optional[Sequence[str]] = None,
) -> Set[str]:
    """The capabilities this agent's tool set grants, directly or by delegation.

    An agent that cannot itself exfiltrate but can ``run_agent_tool`` an agent
    that can, effectively can — the trifecta composes across the delegation
    graph, not just within one tool list. This is the agent's own grants
    (``capabilities_of(tools)``) unioned with the grants of every agent
    reachable by following a tool in ``DELEGATING_TOOLS``.

    Reachability: if ``agent_id`` (or an agent reached from it) has a non-empty
    ``AgentSpec.delegates`` allowlist, only the ids on that list are reachable
    from it. If the list is empty, absent, or the record does not exist yet,
    it is unrestricted and every agent currently in the registry is reachable
    — see ``_delegates_of``. ``create_agent_tool`` / ``modify_agent_tool`` add
    no reach beyond that: see the comment above ``DELEGATING_TOOLS``.

    ``resolve_agent_tools(agent_id) -> Sequence[str]`` looks up another
    agent's current tool list — the caller wires this to
    ``agents.registry.get_agent(id).tools`` with a lazy import, so this module
    stays import-cycle-free and unit-testable with a fake resolver. The walk
    is cycle-safe and stops after ``depth`` delegation hops (default 4).

    ``root_delegates``, when given, resolves the root's own reachability
    instead of a registry lookup — see ``_walk_delegation_graph``.
    """
    caps, _ = _walk_delegation_graph(
        agent_id, tools, resolve_agent_tools=resolve_agent_tools, depth=depth,
        root_delegates=root_delegates,
    )
    return caps


def effective_capability_sources(
    agent_id: str,
    tools: Iterable[str],
    *,
    resolve_agent_tools,
    depth: int = 4,
    root_delegates: Optional[Sequence[str]] = None,
) -> Dict[str, List[str]]:
    """``effective_capabilities``, but with each capability's source path.

    A direct grant is labelled with the granting tool id, exactly like
    ``capability_sources``. A grant that only exists through delegation is
    labelled ``"via <delegating tool> -> <agent id>: <tool ids>"`` (chained
    with ``" -> "`` across multiple hops), so a :class:`Violation` can point at
    the actual path instead of just the fact that it exists.

    ``root_delegates``: see ``_walk_delegation_graph``.
    """
    _, sources = _walk_delegation_graph(
        agent_id, tools, resolve_agent_tools=resolve_agent_tools, depth=depth,
        root_delegates=root_delegates,
    )
    return sources


def check_effective_combination(
    capabilities: Iterable[str],
    sources: Dict[str, List[str]],
) -> Optional["Violation"]:
    """Like :func:`check_combination`, but over an already-computed capability
    set and source map — the delegation-aware pair from
    ``effective_capabilities`` / ``effective_capability_sources`` — rather
    than a raw tool list. Shares the rule-matching logic with
    ``check_combination`` so the two never drift.
    """
    caps = set(capabilities)
    rule = _matching_rule(caps)
    if rule is None:
        return None
    return Violation(
        rule_id=rule.id,
        title=rule.title,
        explanation=rule.explanation,
        capabilities=rule.capabilities,
        sources={c: s for c, s in sources.items() if c in rule.capabilities},
        severity=rule.severity,
    )


# ── Channel-level ingest ──────────────────────────────────────────────────────
#
# The exposure is already live, before any web tool exists: the Telegram runner
# and the git issue sync both pull attacker-controllable text into agent context.
# A tool-grant check cannot see this, so runs on these channels are evaluated
# with ``ingests_untrusted`` added.

UNTRUSTED_CHANNELS: FrozenSet[str] = frozenset({
    "telegram", "git_issue", "issue_sync", "webhook", "email", "slack",
    # The chat channels of connectors/channels (a run's ``source``) and the
    # issue trackers of connectors/trackers.
    "discord", "teams", "mail", "tracker_sync",
    # An MCP client (Claude Code, Cursor) forwards whatever its own agent read:
    # a repository, a web page, a ticket (dashboard/backend/routes/mcp_server.py).
    "mcp",
})


def channel_capabilities(channel: Optional[str]) -> Set[str]:
    """Capabilities the *run channel* grants regardless of the tool list."""
    if channel and str(channel).strip().lower() in UNTRUSTED_CHANNELS:
        return {INGESTS_UNTRUSTED}
    return set()


# ── The system workspace rule ─────────────────────────────────────────────────
#
# The system workspace (common/system_workspace.py) runs a scheduled loop over a
# clone of this repository. The product owner's rule is that it never pushes,
# and that nothing it does can send anything out. That is enforced here, at the
# agent level, not in a prompt: an agent of the system workspace may hold no
# tool that pushes, runs a shell, sends data outside (any can_exfiltrate grant,
# built in or MCP), or delegates to another agent that might. Without such a
# tool in the set, an approval request for a push cannot even arise.
#
# Unlike the combination rules below, this one is not subject to
# capability_override, grandfathering or CAPABILITY_GUARD=off: the guard
# functions in agents/capability_guard.py check it before any of those.

SYSTEM_WORKSPACE_FORBIDDEN_TOOLS: FrozenSet[str] = frozenset({
    # Pushing and shells, by name: git_push is not a catalog tool today, and is
    # listed so it can never become one silently.
    "git_publish", "git_push", "run_shell", "run_commands",
    # Arbitrary code with the host's network unless container isolated.
    "run_code",
    # Runs a project's own install and start commands (tools/project_deploy.py).
    "deploy_project",
    # Every tool in the grant table that can send data outside.
    "fetch_url", "browser_open", "browser_read", "browser_act", "browser_screenshot",
    "notify_user", "schedule_notification", "view_serve", "schedule_management",
    # The connector tools that write outward (tools/connector_tools.py).
    "channel_send", "tracker_comment", "tracker_transition", "tracker_create_issue",
    "google_sheets_append", "google_docs_create", "google_calendar_create",
    "outlook_calendar_create", "notion_create_page", "notion_append",
    "confluence_create_page",
    # Delegation reaches other agents' tools, which this rule cannot see.
    "run_agent_tool", "delegate_task_tool", "wait_for_agent_tool", "run_flow_tool",
    "run_new_flow_tool", "run_team_tool", "run_loop_tool", "run_scenario_tool",
})

SYSTEM_WORKSPACE_RULE_ID = "system_workspace_no_push"


def system_workspace_offenders(tool_ids: Iterable[str]) -> List[str]:
    """Tool ids a system workspace agent may not hold: the named set plus
    anything whose grant (built in, alias or MCP) includes can_exfiltrate."""
    out: List[str] = []
    for tid in tool_ids or []:
        tid = str(tid)
        if tid in out:
            continue
        if tid in SYSTEM_WORKSPACE_FORBIDDEN_TOOLS or CAN_EXFILTRATE in grants_of(tid):
            out.append(tid)
    return out


def check_system_workspace_tools(tool_ids: Iterable[str]) -> Optional["Violation"]:
    """The blocking violation a system workspace agent's tool set forms, or None."""
    offenders = system_workspace_offenders(tool_ids)
    if not offenders:
        return None
    return Violation(
        rule_id=SYSTEM_WORKSPACE_RULE_ID,
        title="System workspace: no way out",
        explanation=(
            "Agents of the system workspace work on a copy of this repository and "
            "must never push, run a shell, delegate, or send anything outside. A "
            "human fetches their branches and pushes them. Remove these tools."
        ),
        capabilities=frozenset({CAN_EXFILTRATE}),
        sources={CAN_EXFILTRATE: offenders},
        severity="block",
    )


# ── Blocked combinations ──────────────────────────────────────────────────────
#
# ``reads_private + can_exfiltrate`` and ``reads_private + ingests_untrusted``
# stay legal on purpose: the swe_agent needs filesystem access and must keep
# working, and neither pair closes the loop on its own.

@dataclass(frozen=True)
class Rule:
    id: str
    capabilities: FrozenSet[str]
    title: str
    explanation: str
    # "block" refuses the tool set; "warn" logs and surfaces it but allows it.
    severity: str = "block"


BLOCKED_COMBINATIONS: tuple[Rule, ...] = (
    Rule(
        id="lethal_trifecta",
        capabilities=frozenset({INGESTS_UNTRUSTED, READS_PRIVATE, CAN_EXFILTRATE}),
        title="Lethal trifecta",
        explanation=(
            "This agent can ingest attacker-controllable text, read private data "
            "and send data outside. Text it reads can instruct it to collect "
            "secrets and forward them, with nothing in the loop to stop it."
        ),
        severity="block",
    ),
    # Deliberately a warning, not a block. The backlog left this pair's policy
    # as an open question; enforcing it as a hard block makes ``fetch_url``
    # unusable on its own — the tool grants both halves by itself, since the
    # agent picks the host and query string — and a guard that bans the feature
    # it was written to enable is the guard that gets switched off wholesale.
    # Without ``reads_private`` the agent has no private data to leak: what
    # escapes is its own context, which is a real downgrade in severity, not
    # the exfiltration primitive the trifecta describes.
    Rule(
        id="exfiltration_path",
        capabilities=frozenset({INGESTS_UNTRUSTED, CAN_EXFILTRATE}),
        title="Exfiltration path",
        explanation=(
            "This agent can ingest attacker-controllable text and send data "
            "outside. Injected instructions have a direct outbound channel — "
            "anything already in the agent's context can leave through it. "
            "Grant it only when the outbound reach is the point."
        ),
        severity="warn",
    ),
)


@dataclass(frozen=True)
class Violation:
    """A flagged capability combination, with everything the UI needs to explain it."""
    rule_id: str
    title: str
    explanation: str
    capabilities: FrozenSet[str]
    # capability -> the tool ids (or "channel:<name>") that granted it
    sources: Dict[str, List[str]] = field(default_factory=dict)
    severity: str = "block"

    @property
    def blocking(self) -> bool:
        return self.severity == "block"

    @property
    def message(self) -> str:
        parts = []
        for cap in CAPABILITIES:
            if cap not in self.capabilities:
                continue
            granted_by = ", ".join(self.sources.get(cap, [])) or "?"
            parts.append(f"{CAPABILITY_LABELS[cap]} ({granted_by})")
        return f"{self.title}: {' + '.join(parts)}. {self.explanation}"

    def to_dict(self) -> Dict[str, object]:
        return {
            "rule_id": self.rule_id,
            "title": self.title,
            "explanation": self.explanation,
            "capabilities": sorted(self.capabilities),
            "sources": {k: list(v) for k, v in self.sources.items()},
            "severity": self.severity,
            "blocking": self.blocking,
            "message": self.message,
        }


# ── Public API ────────────────────────────────────────────────────────────────

def grants_of(tool_id: str) -> FrozenSet[str]:
    """Capabilities a single tool id (or group alias) grants.

    An id that is neither in the grant table nor in the tool catalog grants
    nothing — but is logged, because silently granting nothing to a typo'd or
    newly-added tool is how a guard fails open.
    """
    if tool_id == "run_code":
        return run_code_grants()
    if tool_id in CAPABILITY_GRANTS:
        return CAPABILITY_GRANTS[tool_id]
    if tool_id in CAPABILITY_GRANTS_EXTRA:
        return CAPABILITY_GRANTS_EXTRA[tool_id]
    if tool_id in ALIAS_GRANTS:
        return ALIAS_GRANTS[tool_id]
    if tool_id in REVIEWED_NO_GRANT:
        return frozenset()
    if tool_id.startswith(SECRET_GRANT_PREFIX):
        return frozenset({READS_PRIVATE})
    # An MCP tool is classified by its server's configuration rather than by a
    # table in this file — see ``mcp_grants``. Checked before the unknown-tool
    # warning below, which would otherwise fire for every external tool.
    external = mcp_grants(tool_id)
    if external is not None:
        return external
    if not _is_known_tool(tool_id):
        log.warning(
            "capability model: unknown tool id %r — treating as granting nothing. "
            "Add it to tools/capabilities.CAPABILITY_GRANTS if it grants any capability.",
            tool_id,
        )
    return frozenset()


def _is_known_tool(tool_id: str) -> bool:
    """True when the id exists in the tool catalog (imported lazily, never fatal)."""
    try:
        from tools.registry import get_tool_by_id
        return get_tool_by_id(tool_id) is not None
    except Exception:  # noqa: BLE001 - a registry that cannot load makes the tool id unknown
        log.debug("tool registry lookup failed for %s", tool_id, exc_info=True)
        return False


def is_recognised_tool_id(tool_id: str) -> bool:
    """True when ``grants_of`` would classify the id rather than warn about it.

    Exactly the recognition path of :func:`grants_of`: a classification table,
    a group alias, a secret grant, an MCP id (any server, configured or not)
    or a catalog tool. ``False`` is the id ``grants_of`` logs as unknown, and
    the one a stored tool list no longer has any use for: a renamed or retired
    tool grants nothing and resolves to nothing at build time.
    """
    if tool_id == "run_code":
        return True
    if (tool_id in CAPABILITY_GRANTS or tool_id in CAPABILITY_GRANTS_EXTRA
            or tool_id in ALIAS_GRANTS or tool_id in REVIEWED_NO_GRANT):
        return True
    if tool_id.startswith(SECRET_GRANT_PREFIX) or _mcp_server_of(tool_id) is not None:
        return True
    return _is_known_tool(tool_id)


def capabilities_of(tool_ids: Iterable[str]) -> Set[str]:
    """Union of the capabilities granted by a tool list."""
    out: Set[str] = set()
    for tid in tool_ids or []:
        out |= grants_of(str(tid))
    return out


def capability_sources(
    tool_ids: Iterable[str],
    extra: Optional[Dict[str, str]] = None,
) -> Dict[str, List[str]]:
    """Map each granted capability to the tool ids that granted it.

    ``extra`` maps a capability to a non-tool source label (e.g. a channel), so
    a violation can name "channel:telegram" alongside real tool ids.
    """
    sources: Dict[str, List[str]] = {}
    for tid in tool_ids or []:
        tid = str(tid)
        for cap in grants_of(tid):
            sources.setdefault(cap, [])
            if tid not in sources[cap]:
                sources[cap].append(tid)
    for cap, label in (extra or {}).items():
        sources.setdefault(cap, [])
        if label not in sources[cap]:
            sources[cap].append(label)
    return sources


def _matching_rule(caps: Set[str]) -> Optional[Rule]:
    """The blocked combination a capability set forms, or None.

    A blocking rule always wins over a warning one, so a set that forms both
    the trifecta and the pair reports the trifecta. Shared by
    ``check_combination`` and ``check_effective_combination`` so the two rule
    checks — over a raw tool list and over a delegation-expanded set — can
    never drift apart.
    """
    matched = [r for r in BLOCKED_COMBINATIONS if r.capabilities <= caps]
    if not matched:
        return None
    return next((r for r in matched if r.severity == "block"), matched[0])


def check_combination(
    tool_ids: Iterable[str],
    extra_capabilities: Optional[Dict[str, str]] = None,
) -> Optional[Violation]:
    """Return the first blocked combination this tool list forms, or None.

    ``extra_capabilities`` maps a capability to the label of a non-tool source
    that grants it (``{"ingests_untrusted": "channel:telegram"}``), so run-level
    ingest can be folded into the same check.
    """
    tool_ids = list(tool_ids or [])
    caps = capabilities_of(tool_ids) | set(extra_capabilities or {})
    rule = _matching_rule(caps)
    if rule is None:
        return None
    all_sources = capability_sources(tool_ids, extra_capabilities)
    return Violation(
        rule_id=rule.id,
        title=rule.title,
        explanation=rule.explanation,
        capabilities=rule.capabilities,
        sources={c: s for c, s in all_sources.items() if c in rule.capabilities},
        severity=rule.severity,
    )


def explain(tool_ids: Iterable[str]) -> Dict[str, object]:
    """Everything the agent editor needs to render the capability state of a tool set."""
    tool_ids = list(tool_ids or [])
    violation = check_combination(tool_ids)
    return {
        "capabilities": sorted(capabilities_of(tool_ids)),
        "sources": capability_sources(tool_ids),
        "violation": violation.to_dict() if violation else None,
    }


__all__ = [
    "INGESTS_UNTRUSTED", "READS_PRIVATE", "CAN_EXFILTRATE", "CAPABILITIES",
    "CAPABILITY_LABELS", "CAPABILITY_GRANTS", "CAPABILITY_GRANTS_EXTRA",
    "REVIEWED_NO_GRANT", "ALIAS_GRANTS", "DELEGATING_TOOLS",
    "MCP_TOOL_PREFIX", "MCP_ALIAS_PREFIX", "mcp_grants", "is_recognised_tool_id",
    "UNTRUSTED_CHANNELS", "channel_capabilities",
    "BLOCKED_COMBINATIONS", "Rule", "Violation",
    "grants_of", "capabilities_of", "capability_sources",
    "check_combination", "explain",
    "effective_capabilities", "effective_capability_sources",
    "check_effective_combination",
    "SECRET_GRANT_PREFIX", "secret_grant_ids",
    "run_code_grants",
    "SYSTEM_WORKSPACE_FORBIDDEN_TOOLS", "SYSTEM_WORKSPACE_RULE_ID",
    "system_workspace_offenders", "check_system_workspace_tools",
]
