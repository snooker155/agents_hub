"""
Shell execution tool — lets agents run commands inside their workspace and
see stdout/stderr/exit-code so they can verify their own output and iterate.
"""
from __future__ import annotations

import logging
import os
import re
import subprocess
from pathlib import Path
from typing import List, Mapping, Optional

from langchain_core.tools import tool
from pydantic import BaseModel, Field

log = logging.getLogger(__name__)


_MAX_OUTPUT = 20_000  # chars — keeps context window manageable

# How long one command may run, in seconds. The default covers a test file or
# a build step; the ceiling is for what takes minutes by nature, a dependency
# install or a whole test suite, and is what a command gets only when the
# agent asks for it. They were 30 and 120: an install of a frontend's packages
# and the hub's own test suite fit in neither.
DEFAULT_TIMEOUT = 120
MAX_TIMEOUT = 600


def max_timeout() -> int:
    """The ceiling in effect: ``AGENTS_HUB_SHELL_MAX_TIMEOUT`` (seconds, 30 to
    3600) when set to a number, else MAX_TIMEOUT."""
    raw = os.environ.get("AGENTS_HUB_SHELL_MAX_TIMEOUT", "").strip()
    try:
        return max(30, min(int(raw), 3600)) if raw else MAX_TIMEOUT
    except ValueError:
        return MAX_TIMEOUT


def effective_timeout(asked: Optional[int]) -> int:
    """The seconds a command gets: what was asked for, the default when
    nothing was, never less than one and never past the ceiling."""
    try:
        seconds = int(asked) if asked else DEFAULT_TIMEOUT
    except (TypeError, ValueError):
        seconds = DEFAULT_TIMEOUT
    return max(1, min(seconds, max_timeout()))

# Variable names ending in one of these are treated as secrets regardless of
# provider, so a new integration's key is scrubbed without needing a code change.
_SECRET_NAME_SUFFIXES = ("_API_KEY", "_SECRET", "_TOKEN", "_PASSWORD")

# Specific names that do not follow the suffix convention above but still
# hold credentials the command's own environment must never see.
_SECRET_NAMES = frozenset({
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GOOGLE_API_KEY",
    "AGENTS_HUB_API_TOKEN",
    "TELEGRAM_BOT_TOKEN",
    "LANGFUSE_SECRET_KEY",
    "LANGFUSE_PUBLIC_KEY",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_ACCESS_KEY_ID",
    "GITHUB_TOKEN",
    "GITLAB_TOKEN",
    # The hub's own database and broker. A process an agent spawns has no use
    # for either, and on Postgres the URL carries the password: a local run's
    # shell could otherwise read it with `env` and connect from the worker.
    "AGENTS_HUB_DATABASE_URL",
    "AGENTS_HUB_BROKER_URL",
    "DATABASE_URL",
    "REDIS_URL",
})

# A value that is a URL with credentials in it (scheme://user:password@host),
# whatever the variable is called: a connection string is a secret too.
_CREDENTIAL_URL = re.compile(r"^[a-z][a-z0-9+.\-]*://[^/@\s]*:[^/@\s]*@", re.IGNORECASE)


def scrubbed_env(base: Optional[Mapping[str, str]] = None) -> dict:
    """Build a subprocess environment with provider keys and other secrets removed.

    Starts from ``base`` (the current process environment when omitted) and
    drops any variable whose name ends with ``_API_KEY``, ``_SECRET``,
    ``_TOKEN`` or ``_PASSWORD``, matches a short explicit list of known
    credential names (the hub's database and broker URLs among them), or whose
    value is a URL with a password in it. Everything else passes through
    unchanged, so ordinary variables a command needs (PATH, HOME, locale, PYTHON*, VIRTUAL_ENV,
    CONDA_*, AGENT_WORKSPACE, non-secret AGENTS_HUB_* settings, and so on)
    still reach the command. This is what an agent-run shell command should
    see: it can run `env` without reading out the backend's provider keys.
    """
    source = base if base is not None else os.environ
    result: dict = {}
    for name, value in source.items():
        upper = name.upper()
        if name in _SECRET_NAMES:
            continue
        if any(upper.endswith(suffix) for suffix in _SECRET_NAME_SUFFIXES):
            continue
        if _CREDENTIAL_URL.match(value or ""):
            continue
        result[name] = value
    return result


def _shell_allowlist() -> Optional[tuple]:
    """Return the allowed command prefixes when the allowlist is enabled, else None.

    Enabling is opt-in and off by default (so existing agent shell usage is
    unchanged): a workspace can turn it on via its ``settings.shell_allowlist_enabled``,
    or it can be forced globally via ``SHELL_ALLOWLIST_ENABLED``. When on, only
    commands whose first word is in ``settings.allow_shell`` may run.
    """
    try:
        from common.config import settings
        enabled = bool(settings.shell_allowlist_enabled)
        if not enabled:
            from common.workspace_context import resolve_active_workspace
            ws = resolve_active_workspace()
            if ws:
                try:
                    from workspace import get_workspace_metadata
                    enabled = bool((get_workspace_metadata(ws).get("settings") or {}).get("shell_allowlist_enabled"))
                except Exception:  # noqa: BLE001 - unreadable workspace settings leave the allow-list off
                    log.debug("shell allow-list setting unreadable", exc_info=True)
                    enabled = False
        if enabled:
            return tuple(settings.allow_shell)
    except Exception:  # noqa: BLE001 - unreadable settings leave the allow-list off
        log.debug("_shell_allowlist: best-effort step failed", exc_info=True)
    return None


def _command_allowed(command: str, allowlist: tuple) -> bool:
    """True when the command's first token matches an allowed prefix."""
    import shlex
    try:
        first = (shlex.split(command)[0] if command.strip() else "")
    except ValueError:
        first = command.strip().split()[0] if command.strip() else ""
    # Compare on the executable's basename so '/usr/bin/python' matches 'python'.
    import os
    first_base = os.path.basename(first)
    return first in allowlist or first_base in allowlist


def _resolve_shell_cwd() -> str:
    """Resolve the directory a shell command should run in.

    Every launcher sets ``AGENT_WORKSPACE`` to the workspace *name*, not a path,
    so the old ``os.environ["AGENT_WORKSPACE"] or os.getcwd()`` either pointed at
    a bare name (invalid cwd → the command errored) or, for in-process chat runs
    with no such env var, fell back to the backend's own working directory —
    the Agents Hub repo itself. This resolves the real operating directory:

    1. Subprocess launchers (task / continuation runs) already start with cwd set
       to the exact workspace/project folder — trust it when it lies under the
       workspaces root (never the application repo).
    2. In-process runs (chat, Telegram) share the backend cwd, so derive the
       directory from the active workspace/project context vars instead.
    3. Fall back to the workspaces root — anywhere but the application's own repo.

    A run in an agent container is none of these: it starts in /app, and the
    folder it works in is the mount at /workspace (a project's folder, a
    task's own copy of the repository), which is where its file tools work
    too. The workspace's folder by name is the hub's path there, which the
    container does not have.
    """
    try:
        from common.remote_state import run_folder
        mounted = run_folder()
        if mounted:
            return mounted
    except Exception:  # noqa: BLE001 - not in a container falls through to the next candidate
        log.debug("_resolve_shell_cwd: best-effort step failed", exc_info=True)

    try:
        from workspace import WORKSPACES_ROOT
        root = Path(WORKSPACES_ROOT).resolve()
        cwd = Path.cwd().resolve()
        if cwd == root or root in cwd.parents:
            return str(cwd)
    except Exception:  # noqa: BLE001 - an unusable cwd falls through to the next candidate
        log.debug("_resolve_shell_cwd: best-effort step failed", exc_info=True)

    try:
        from common.workspace_context import resolve_active_workspace, resolve_active_project
        ws_name = resolve_active_workspace()
        if ws_name:
            from workspace import resolve_project_root, project_folder_name
            proj_folder = None
            proj_id = resolve_active_project()
            if proj_id:
                try:
                    from projects.storage import ProjectStore
                    from common.paths import PROJECTS_FILE
                    obj = ProjectStore(PROJECTS_FILE).get(str(proj_id))
                    if obj and getattr(obj, "name", None):
                        proj_folder = project_folder_name(obj.name)
                except Exception:  # noqa: BLE001 - an unreadable project record falls back to the workspace root
                    log.debug("project folder lookup failed", exc_info=True)
                    proj_folder = None
            return str(resolve_project_root(ws_name, proj_folder))
    except Exception:  # noqa: BLE001 - an unresolvable project root falls through to the workspaces root
        log.debug("_resolve_shell_cwd: best-effort step failed", exc_info=True)

    try:
        from workspace import WORKSPACES_ROOT
        Path(WORKSPACES_ROOT).mkdir(parents=True, exist_ok=True)
        return str(WORKSPACES_ROOT)
    except (ImportError, OSError):
        import os
        return os.getcwd()


def _shell_in_container() -> bool:
    """True when a command must run in a container rather than here: the
    execution mode is docker (common.config.agent_execution_mode for the
    active workspace, as every launcher resolves it) and this process
    is not already an agent container. A chat turn runs on the hub whatever
    the mode says, so without this its commands would reach the host."""
    if os.environ.get("AGENTS_HUB_RUN_NETWORK"):
        return False  # inside an agent container already: the container is the fence
    from common.config import agent_execution_mode
    ws = None
    try:
        from common.workspace_context import resolve_active_workspace
        ws = resolve_active_workspace()
    except Exception:  # noqa: BLE001 - no active workspace leaves the global mode
        log.debug("active workspace unresolved", exc_info=True)
    return agent_execution_mode(ws) == "docker"


def _run_in_container(command: str, workspace: str, timeout: int) -> subprocess.CompletedProcess:
    """Run ``command`` in a throwaway container with ``workspace`` at
    /workspace (managers.container_manager.build_shell_command). Raises
    ``subprocess.TimeoutExpired`` like a plain run, after removing the
    container, since killing the docker CLI leaves it running."""
    import uuid
    from common.agent_context import current_agent_id
    from managers import container_manager as cm
    agent_id = current_agent_id.get() or ""
    name = f"agents-hub-shell-{uuid.uuid4().hex[:12]}"
    argv = cm.build_shell_command(
        container_name=name, agent_id=agent_id, image=cm.image_tag_for_agent(agent_id),
        network=cm.agent_network(), workspace=workspace, command=command,
    )
    try:
        return subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        subprocess.run(["docker", "rm", "-f", name], capture_output=True, timeout=30)
        raise


class RunShellInput(BaseModel):
    command: str = Field(..., description="Shell command to run inside the workspace")
    timeout: Optional[int] = Field(
        DEFAULT_TIMEOUT,
        description=(
            f"Timeout in seconds (default {DEFAULT_TIMEOUT}, max {MAX_TIMEOUT}). Ask for more than "
            "the default only for what takes minutes: installing dependencies, a whole test suite"
        ),
    )


@tool("run_shell", args_schema=RunShellInput)
def run_shell(command: str, timeout: Optional[int] = DEFAULT_TIMEOUT) -> str:
    """Run a shell command inside the agent workspace and return its output.

    Use this to verify your work:
    - Run tests: 'pytest tests/ -v'
    - Check syntax: 'python -m py_compile myfile.py'
    - Install deps: 'pip install -r requirements.txt'
    - Run linters: 'flake8 src/'
    - Execute scripts: 'python main.py'

    Returns stdout, stderr, and exit code so you can detect failures and fix them.
    Always check the exit_code: 0 = success, non-zero = failure. A command that
    ran out of time answers "command timed out": it did not finish, and it
    verified nothing. Run it again with a longer `timeout` or narrow it.
    """
    allowlist = _shell_allowlist()
    if allowlist is not None and not _command_allowed(command, allowlist):
        return (
            f"exit_code: -1\nerror: command not permitted by the shell allowlist. "
            f"Allowed commands: {', '.join(allowlist)}"
        )

    workspace = _resolve_shell_cwd()
    timeout = effective_timeout(timeout)

    # An isolated workspace (common/isolation.py): the command runs in a
    # throwaway container with no network and only this folder mounted, never
    # on the hub's host.
    from common import isolation
    if isolation.current_isolated():
        result = isolation.run_shell_sandboxed(command, workspace, timeout=timeout)
        stdout = result.get("stdout") or ""
        stderr = result.get("stderr") or ""
        if len(stdout) > _MAX_OUTPUT:
            stdout = stdout[:_MAX_OUTPUT] + "\n...[truncated]"
        if len(stderr) > _MAX_OUTPUT:
            stderr = stderr[:_MAX_OUTPUT] + "\n...[truncated]"
        parts = [f"exit_code: {result.get('exit_code')}"]
        if result.get("error"):
            parts.append(f"error: {result['error']}")
        if stdout:
            parts.append(f"stdout:\n{stdout}")
        if stderr:
            parts.append(f"stderr:\n{stderr}")
        parts.append("sandbox: isolated workspace, no network")
        return "\n".join(parts)

    in_container = _shell_in_container()
    if in_container:
        from sandbox.docker import docker_available
        if not docker_available():
            # Refused, not run on the host: the execution mode promised a container.
            return ("exit_code: -1\nerror: the execution mode is docker but no docker daemon "
                    "answers on this host, so the command was not run.")

    try:
        if in_container:
            proc = _run_in_container(command, workspace, timeout)
            if proc.returncode == 125:
                # docker itself failed (no image, bad network), not the command.
                return (f"exit_code: -1\nerror: the command's container did not start: "
                        f"{(proc.stderr or '').strip()[:2000]} Build the base image on the "
                        f"Containers page if it is missing.")
        else:
            proc = subprocess.run(
                command,
                shell=True,
                cwd=workspace,
                capture_output=True,
                text=True,
                timeout=timeout,
                env=scrubbed_env(),
            )
        stdout = proc.stdout or ""
        stderr = proc.stderr or ""

        # Truncate if too long
        if len(stdout) > _MAX_OUTPUT:
            stdout = stdout[:_MAX_OUTPUT] + "\n...[truncated]"
        if len(stderr) > _MAX_OUTPUT:
            stderr = stderr[:_MAX_OUTPUT] + "\n...[truncated]"

        parts = [f"exit_code: {proc.returncode}"]
        if stdout:
            parts.append(f"stdout:\n{stdout}")
        if stderr:
            parts.append(f"stderr:\n{stderr}")

        return "\n".join(parts)

    except subprocess.TimeoutExpired:
        return f"exit_code: -1\nerror: command timed out after {timeout}s"
    except Exception as exc:  # noqa: BLE001 - the error goes back to the caller as a message
        return f"exit_code: -1\nerror: {exc}"


#: How many commands one ``run_commands`` call takes, and how much of one
#: command's result it keeps: the start, where the exit code is, and the end,
#: where a test runner or a build prints its verdict.
MAX_BATCH_COMMANDS = 12
_BATCH_OUTPUT = 6_000
#: The line that opens one command's result in a ``run_commands`` answer
#: (``### 2. $ npm test``); evals/graders.py reads the answer back by it.
BATCH_HEADER = re.compile(r"^### \d+\. \$ (.*)$", re.M)
#: A line of the list a ``run_commands`` result opens with: every command's
#: exit code, before any output. A long result is cut in the middle where it
#: is kept (agents/tool_spill.py), and this list is what still says how each
#: command ended (evals/graders.py reads it).
BATCH_INDEX = re.compile(r"^exit (-?\d+) \$ (.*)$", re.M)
_EXIT_CODE = re.compile(r"\Aexit_code:\s*(-?\d+)")


class RunCommandsInput(BaseModel):
    commands: List[str] = Field(
        ...,
        description=(
            f"The shell commands to run, in order (at most {MAX_BATCH_COMMANDS}). Each one starts "
            "in the workspace folder: a `cd` in one command does not carry to the next, so write "
            "`cd app && npm test` as one command"
        ),
    )
    timeout: Optional[int] = Field(
        DEFAULT_TIMEOUT,
        description=f"Timeout in seconds for each command (default {DEFAULT_TIMEOUT}, max {MAX_TIMEOUT})",
    )


def _clip_result(text: str) -> str:
    if len(text) <= _BATCH_OUTPUT:
        return text
    head, tail = _BATCH_OUTPUT // 3, _BATCH_OUTPUT * 2 // 3
    return f"{text[:head]}\n...[{len(text) - _BATCH_OUTPUT} characters left out]...\n{text[-tail:]}"


#: How often the tool asks how a batch in a test environment is doing.
_ENV_POLL_SECONDS = 2.0
#: How many of those questions in a row may go unanswered before it gives up.
_ENV_POLL_MISSES = 30


def _test_env_batch(commands: List[str], timeout: int) -> Optional[tuple]:
    """Run ``commands`` in the test environment of the task's project
    (tasks/test_env.py): ``(results, note)``, each result as ``run_shell``
    writes one, or None when the run has no task, its project has no test
    environment, or the environment could not be used at all, in which case
    ``note`` of ``(None, note)`` says why and the commands run where the run
    works.

    The batch is a job the hub runs (a run in a container has no docker):
    this starts it and reads it back until it is over."""
    import time
    from common.agent_context import current_agent_id, current_task_id
    task_id = str(current_task_id.get() or os.environ.get("AGENT_TASK_ID") or "")
    if not task_id:
        return None
    try:
        from tasks import test_env
        started = test_env.start_for_agent(
            task_id, list(commands), timeout, agent_id=str(current_agent_id.get() or ""),
            run_id=str(os.environ.get("AGENT_RUN_ID") or ""))
    except Exception:  # noqa: BLE001 - no test environment to ask: the commands run here
        log.debug("test environment unavailable", exc_info=True)
        return None
    if not isinstance(started, dict) or not started.get("ok"):
        return None
    job_id = str(started.get("job_id") or "")
    deadline = time.monotonic() + test_env.BUILD_TIMEOUT + test_env.SYNC_TIMEOUT + timeout * len(commands) + 120
    state: dict = {"state": "queued", "results": []}
    misses = 0
    while time.monotonic() < deadline:
        time.sleep(_ENV_POLL_SECONDS)
        try:
            state = test_env.job_for_agent(task_id, job_id) or {}
            misses = 0
        except Exception:  # noqa: BLE001 - one question lost; the batch goes on
            misses += 1
            if misses >= _ENV_POLL_MISSES:
                state = {**state, "state": "failed", "error": "the hub stopped answering about the batch"}
                break
            continue
        if state.get("state") in ("done", "failed", "stopped"):
            break
    else:
        state = {**state, "state": "failed", "error": "the batch did not end in time"}
    results = [str(r) for r in state.get("results") or []][:len(commands)]
    error = str(state.get("error") or "")
    image = str(state.get("image") or "")
    if state.get("state") != "done" and not results and state.get("code") in ("no_image", "no_container"):
        return None, ("The project's test environment could not be used: " + (error or "no reason given")
                      + "\nThe commands ran in your working folder instead, where the project's "
                        "packages may be missing.")
    while len(results) < len(commands):
        results.append("exit_code: -1\nerror: not run: " + (error or "the batch ended early"))
    return results, ("Run in the project's test environment" + (f" (image {image})" if image else "")
                     + ": its packages are installed there, and the commands ran on a copy of the "
                       "repository as it is in your working folder, so nothing they wrote is kept.")


@tool("run_commands", args_schema=RunCommandsInput)
def run_commands(commands: List[str], timeout: Optional[int] = DEFAULT_TIMEOUT) -> str:
    """Run a list of shell commands in the agent workspace, one after another, and return every result.

    The whole list is one call, so where a command needs a person's approval the
    person reads the list and answers once, for all of it. Decide every command
    you need first (the build, the tests, the linter) and send them together:
    a second call is a second approval.

    Every command runs, also after one that failed, the way the checks of a CI
    run do, and each has its own exit code: 0 = success, anything else = failure.
    A command that timed out or was not found verified nothing.

    In a task of a project with a test environment the commands run there: on
    a copy of your working folder's repository, with the project's packages
    installed. The result says so. Nothing a command writes there is kept.
    """
    wanted = [str(c).strip() for c in (commands or []) if str(c or "").strip()]
    if not wanted:
        return "exit_code: -1\nerror: no command given"
    if len(wanted) > MAX_BATCH_COMMANDS:
        return (f"exit_code: -1\nerror: {len(wanted)} commands in one call, the limit is "
                f"{MAX_BATCH_COMMANDS}. Nothing was run: send the ones the check needs.")
    results, note = None, ""
    from common import isolation
    # An allowlist or an isolated workspace keeps its own fence: run_shell's.
    if _shell_allowlist() is None and not isolation.current_isolated():
        in_env = _test_env_batch(wanted, effective_timeout(timeout))
        if in_env is not None:
            results, note = in_env
    if results is None:
        results = [run_shell.func(command, timeout) for command in wanted]
    failed = sum(1 for r in results if not r.startswith("exit_code: 0"))
    summary = f"{len(wanted)} command(s) run: {len(wanted) - failed} exited 0, {failed} did not."
    if note:
        summary += "\n" + note

    def code(result: str) -> str:
        m = _EXIT_CODE.match(result)
        return m.group(1) if m else "-1"

    index = "\n".join(f"exit {code(result)} $ {command}" for command, result in zip(wanted, results))
    return "\n\n".join([summary, index, *(
        f"### {i}. $ {command}\n{_clip_result(result)}"
        for i, (command, result) in enumerate(zip(wanted, results), 1))])
