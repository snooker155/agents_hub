"""run_shell tests: opt-in allowlist enforcement and safe cwd resolution."""
from tools import shell
from tools.shell import run_shell


def test_allowlist_disabled_by_default_runs_command():
    out = run_shell.invoke({"command": "echo hello", "timeout": 5})
    assert "exit_code: 0" in out
    assert "hello" in out


def test_allowlist_blocks_disallowed_command(monkeypatch):
    from common.config import settings
    monkeypatch.setattr(settings, "shell_allowlist_enabled", True)
    monkeypatch.setattr(settings, "allow_shell", ("echo",))

    # Disallowed command is refused *before* execution.
    out = run_shell.invoke({"command": "ls -la /", "timeout": 5})
    assert "not permitted" in out
    assert "exit_code: -1" in out

    # Allowed command still runs.
    ok = run_shell.invoke({"command": "echo hi", "timeout": 5})
    assert "exit_code: 0" in ok


def test_command_allowed_matches_basename():
    assert shell._command_allowed("/usr/bin/python script.py", ("python",)) is True
    assert shell._command_allowed("pytest -q", ("python", "pytest")) is True
    assert shell._command_allowed("rm -rf x", ("python", "pytest")) is False


def test_shell_cwd_is_never_the_repo_root():
    # Whatever the resolution outcome, it must land under the workspaces root,
    # never the application's own working directory.
    from workspace import WORKSPACES_ROOT
    from pathlib import Path
    cwd = Path(shell._resolve_shell_cwd()).resolve()
    root = Path(WORKSPACES_ROOT).resolve()
    assert cwd == root or root in cwd.parents


def test_a_command_gets_two_minutes_by_default_and_ten_when_asked(monkeypatch):
    from tools import shell

    assert shell.effective_timeout(None) == 120
    assert shell.effective_timeout(0) == 120
    assert shell.effective_timeout(45) == 45
    assert shell.effective_timeout(600) == 600
    assert shell.effective_timeout(100_000) == 600      # never past the ceiling
    assert shell.effective_timeout(-5) == 1
    monkeypatch.setenv("AGENTS_HUB_SHELL_MAX_TIMEOUT", "1800")
    assert shell.effective_timeout(100_000) == 1800
    monkeypatch.setenv("AGENTS_HUB_SHELL_MAX_TIMEOUT", "not a number")
    assert shell.effective_timeout(100_000) == 600


def test_the_limit_reaches_the_command_and_a_timeout_is_said(monkeypatch):
    import subprocess
    from tools import shell

    seen = {}

    def fake_run(command, **kwargs):
        seen["timeout"] = kwargs.get("timeout")
        raise subprocess.TimeoutExpired(command, kwargs.get("timeout"))

    monkeypatch.setattr(shell.subprocess, "run", fake_run)
    monkeypatch.setattr(shell, "_shell_in_container", lambda: False)

    out = run_shell.invoke({"command": "npm ci", "timeout": 5000})

    assert seen["timeout"] == 600
    assert "timed out after 600s" in out
    out = run_shell.invoke({"command": "pytest -q"})
    assert seen["timeout"] == 120



# ── run_commands: a list of commands in one call, one approval for the list ──

def test_a_list_of_commands_runs_each_one_and_keeps_every_result(monkeypatch):
    """Every command runs, also after one that failed, each with its own exit
    code, and the answer says how many did not exit 0."""
    from tools.shell import run_commands
    monkeypatch.setattr(shell, "_shell_in_container", lambda: False)

    out = run_commands.invoke({"commands": ["echo built", "sh -c 'echo broken >&2; exit 3'", "  ", "echo tested"]})

    assert out.startswith("3 command(s) run: 2 exited 0, 1 did not.")
    # Every exit code first, before any output: what is left of a long
    # result that is kept cut in the middle (evals/graders.py reads it).
    assert out.split("\n\n")[1] == (
        "exit 0 $ echo built\nexit 3 $ sh -c 'echo broken >&2; exit 3'\nexit 0 $ echo tested")
    first, second, third = out.split("### ")[1:]
    assert first.startswith("1. $ echo built\nexit_code: 0") and "built" in first
    assert second.startswith("2. $ sh -c 'echo broken >&2; exit 3'\nexit_code: 3") and "broken" in second
    assert third.startswith("3. $ echo tested\nexit_code: 0")


def test_a_list_that_is_empty_or_too_long_runs_nothing(monkeypatch):
    from tools.shell import MAX_BATCH_COMMANDS, run_commands
    ran = []
    monkeypatch.setattr(shell.subprocess, "run", lambda *a, **k: ran.append(a))
    monkeypatch.setattr(shell, "_shell_in_container", lambda: False)

    assert "no command given" in run_commands.invoke({"commands": ["", "  "]})
    out = run_commands.invoke({"commands": ["true"] * (MAX_BATCH_COMMANDS + 1)})
    assert "Nothing was run" in out and ran == []


def test_a_long_result_in_a_list_keeps_its_start_and_its_end(monkeypatch):
    from tools.shell import run_commands
    monkeypatch.setattr(shell, "_shell_in_container", lambda: False)

    out = run_commands.invoke({"commands": ["python3 -c \"print('x' * 30000); print('12 passed')\""]})

    assert "exit_code: 0" in out and "12 passed" in out and "characters left out" in out
    assert len(out) < 8000


def test_the_list_tool_is_gated_and_classed_like_the_shell():
    """One yes covers the list, and the list is still a shell: on the approval
    list, the whole trifecta, never repeated blindly after an interrupted run,
    and not for an agent of the system workspace."""
    from tools import approval, capabilities
    from tools.registry import get_tool_by_id

    assert "run_commands" in approval.NEEDS_APPROVAL
    assert capabilities.CAPABILITY_GRANTS["run_commands"] == capabilities.CAPABILITY_GRANTS["run_shell"]
    assert "run_commands" in capabilities.NON_IDEMPOTENT_TOOLS
    assert "run_commands" in capabilities.SYSTEM_WORKSPACE_FORBIDDEN_TOOLS
    assert get_tool_by_id("run_commands").requires_workspace is True
