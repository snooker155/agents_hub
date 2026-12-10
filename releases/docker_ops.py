"""The docker calls of the release subsystem, in one place.

Thin wrappers over the docker CLI: the hub image carries the client and the
compose file mounts the socket, the same way managers/container_manager.py
and deployments/runner.py reach the daemon. Every call goes through
:func:`run`, which the tests replace with a recorder.

Nothing here raises for a failing docker command unless the caller asks:
a result object comes back and the caller decides what a failure means.
"""
from __future__ import annotations

import json
import logging
import os
import subprocess
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .models import ContainerSpec

log = logging.getLogger(__name__)

QUERY_TIMEOUT = 30
LABEL_RELEASE = "agents-hub.release"
LABEL_ROLE = "agents-hub.release-role"


#: Variables the docker client itself reads. A container that wants one of
#: these gets it spelled out, so the client's own copy stays what it was.
_CLIENT_VARS = frozenset({"PATH", "HOME", "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT",
                          "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "DOCKER_API_VERSION"})


class DockerError(RuntimeError):
    pass


def run(cmd: List[str], *, timeout: int = 120, input: Optional[str] = None,  # noqa: A002
        env: Optional[Dict[str, str]] = None) -> subprocess.CompletedProcess:
    """Run one command. A missing docker CLI or a timeout comes back as a
    failed result (exit code 127 or 124), never an exception. ``env`` is
    added to this process's environment for the command."""
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, input=input,
                              env={**os.environ, **env} if env else None)
    except FileNotFoundError:
        return subprocess.CompletedProcess(cmd, 127, "", "the docker CLI is not installed here")
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(cmd, 124, "", f"timed out after {timeout}s")


def _err(result: subprocess.CompletedProcess, fallback: str) -> str:
    text = (result.stderr or result.stdout or "").strip()
    return "\n".join(text.splitlines()[-20:]) or fallback


def check(result: subprocess.CompletedProcess, what: str) -> subprocess.CompletedProcess:
    if result.returncode != 0:
        raise DockerError(f"{what}: {_err(result, 'docker failed')}")
    return result


def available() -> Tuple[bool, str]:
    result = run(["docker", "info", "--format", "{{.ServerVersion}}"], timeout=QUERY_TIMEOUT)
    if result.returncode != 0:
        return False, _err(result, "the docker daemon does not answer")
    return True, ""


# ── reading ──────────────────────────────────────────────────────────────────

def inspect(name: str) -> Optional[Dict[str, Any]]:
    """``docker inspect`` of a container, or None when it does not exist."""
    if not name:
        return None
    result = run(["docker", "inspect", "--type", "container", name], timeout=QUERY_TIMEOUT)
    if result.returncode != 0:
        return None
    try:
        rows = json.loads(result.stdout or "[]")
    except ValueError:
        return None
    return rows[0] if rows and isinstance(rows[0], dict) else None


def image_config(image: str) -> Dict[str, Any]:
    """The ``Config`` of an image (its own Env, Cmd, ...), or {}."""
    result = run(["docker", "image", "inspect", image], timeout=QUERY_TIMEOUT)
    if result.returncode != 0:
        return {}
    try:
        rows = json.loads(result.stdout or "[]")
    except ValueError:
        return {}
    config = rows[0].get("Config") if rows and isinstance(rows[0], dict) else None
    return config if isinstance(config, dict) else {}


def image_exists(image: str) -> bool:
    if not image:
        return False
    return run(["docker", "image", "inspect", "--format", "{{.Id}}", image],
               timeout=QUERY_TIMEOUT).returncode == 0


def state(name: str) -> Tuple[str, str]:
    """``(status, health)`` of a container: status is docker's (``running``,
    ``exited``, ...) or ``missing``; health is ``healthy``, ``unhealthy``,
    ``starting`` or "" for an image without a health check."""
    result = run(["docker", "inspect", "--type", "container", "--format",
                  "{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}", name],
                 timeout=QUERY_TIMEOUT)
    if result.returncode != 0:
        return "missing", ""
    status, _, health = (result.stdout or "").strip().partition("|")
    return status or "missing", health


def find_containers(labels: Dict[str, str]) -> List[str]:
    cmd = ["docker", "ps", "-a", "--format", "{{.Names}}"]
    for key, value in labels.items():
        cmd += ["--filter", f"label={key}={value}"]
    result = run(cmd, timeout=QUERY_TIMEOUT)
    if result.returncode != 0:
        return []
    return [line.strip() for line in (result.stdout or "").splitlines() if line.strip()]


def logs(name: str, tail: int = 200) -> str:
    result = run(["docker", "logs", "--tail", str(int(tail)), name], timeout=QUERY_TIMEOUT)
    return (result.stdout or "") + (result.stderr or "")


# ── containers ───────────────────────────────────────────────────────────────

def create_args(spec: ContainerSpec) -> List[str]:
    """The ``docker create`` line for a spec. The first network is given at
    creation (with its aliases); :func:`create` connects the others before
    the container starts."""
    cmd = ["docker", "create", "--name", spec.name]
    if spec.restart and spec.restart != "no":
        cmd += ["--restart", spec.restart]
    if spec.user:
        cmd += ["--user", spec.user]
    if spec.working_dir:
        cmd += ["--workdir", spec.working_dir]
    if spec.stop_timeout:
        cmd += ["--stop-timeout", str(int(spec.stop_timeout))]
    for key, value in sorted(spec.labels.items()):
        cmd += ["--label", f"{key}={value}"]
    for key, value in spec.env.items():
        # By name: the value travels in the docker client's own environment
        # (see create), so a provider key never shows on a command line.
        cmd += ["-e", f"{key}={value}" if key in _CLIENT_VARS else key]
    for mount in spec.mounts:
        cmd += ["-v", mount]
    for port in spec.ports:
        cmd += ["-p", port]
    for group in spec.group_add:
        cmd += ["--group-add", str(group)]
    for host in spec.extra_hosts:
        cmd += ["--add-host", host]
    if spec.networks:
        first = spec.networks[0]
        cmd += ["--network", first.name]
        for alias in first.aliases:
            cmd += ["--network-alias", alias]
    cmd.append(spec.image)
    if spec.cmd:
        cmd += list(spec.cmd)
    return cmd


def create(spec: ContainerSpec) -> None:
    """Make the container (replacing one of the same name) and join it to
    every network of the spec. It is left created, not started."""
    remove(spec.name)
    passed = {k: v for k, v in spec.env.items() if k not in _CLIENT_VARS}
    check(run(create_args(spec), timeout=120, env=passed), f"could not create {spec.name}")
    for attachment in spec.networks[1:]:
        connect(attachment.name, spec.name, attachment.aliases)


def start(name: str) -> None:
    check(run(["docker", "start", name], timeout=120), f"could not start {name}")


def stop(name: str, timeout: int = 30) -> bool:
    """Stop a container; True when it is stopped or was never there."""
    result = run(["docker", "stop", "--time", str(int(timeout)), name], timeout=timeout + 60)
    if result.returncode == 0:
        return True
    return "No such container" in (result.stderr or "")


def remove(name: str) -> None:
    run(["docker", "rm", "-f", name], timeout=120)


def set_restart(name: str, policy: str) -> bool:
    """Change a container's restart policy in place."""
    return run(["docker", "update", "--restart", policy, name], timeout=60).returncode == 0


def exec_in(name: str, cmd: List[str], *, input: Optional[str] = None,  # noqa: A002
            timeout: int = 60) -> subprocess.CompletedProcess:
    base = ["docker", "exec"] + (["-i"] if input is not None else []) + [name]
    return run(base + cmd, timeout=timeout, input=input)


# ── networks and volumes ─────────────────────────────────────────────────────

def network_ensure(name: str) -> None:
    result = run(["docker", "network", "inspect", "--format", "{{.Name}}", name], timeout=QUERY_TIMEOUT)
    if result.returncode != 0:
        check(run(["docker", "network", "create", "--driver", "bridge", name], timeout=60),
              f"could not create the network {name}")


def connect(network: str, container: str, aliases: Optional[List[str]] = None) -> bool:
    cmd = ["docker", "network", "connect"]
    for alias in aliases or []:
        cmd += ["--alias", alias]
    result = run(cmd + [network, container], timeout=60)
    if result.returncode == 0:
        return True
    return "already exists" in (result.stderr or "")


def network_remove(name: str) -> None:
    run(["docker", "network", "rm", name], timeout=60)


def volume_remove(name: str) -> None:
    run(["docker", "volume", "rm", "-f", name], timeout=60)


def image_remove(image: str) -> None:
    run(["docker", "rmi", image], timeout=120)


# ── building ─────────────────────────────────────────────────────────────────

def build_from_git(repo: Path, treeish: str, *, tag: str, target: str,
                   build_args: Optional[Dict[str, str]] = None, log_file: Optional[Path] = None,
                   timeout: int = 1800) -> Optional[str]:
    """Build an image from a tree of a git repository, without a checkout:
    ``git archive <treeish> | docker build -``. The context is exactly what
    git tracks at that commit, and it reaches the daemon over the socket, so
    it works the same for a hub on the host and one in a container. Returns
    an error string, or None."""
    build = ["docker", "build", "--tag", tag, "--target", target]
    for key, value in (build_args or {}).items():
        build += ["--build-arg", f"{key}={value}"]
    build.append("-")
    archive = ["git", "-C", str(repo), "archive", "--format=tar", treeish]
    sink = None
    try:
        if log_file is not None:
            log_file.parent.mkdir(parents=True, exist_ok=True)
            sink = open(log_file, "ab")  # noqa: SIM115 - handed to the children, closed below
            sink.write(f"\n=== {' '.join(archive)} | {' '.join(build)}\n".encode("utf-8"))
            sink.flush()
        out = sink if sink is not None else subprocess.DEVNULL
        # The copy is written by agents: git runs there with no hook, no file
        # system monitor and none of the hub's secrets (git_ops.hardened).
        from connectors.git import git_ops
        git = subprocess.Popen(git_ops.hardened(archive), stdout=subprocess.PIPE, stderr=out,
                               env=git_ops.git_env())
        try:
            docker = subprocess.Popen(build, stdin=git.stdout, stdout=out, stderr=subprocess.STDOUT)
        except FileNotFoundError:
            git.kill()
            return "the docker CLI is not installed here"
        if git.stdout is not None:
            git.stdout.close()  # so docker sees EOF when git exits
        try:
            code = docker.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            docker.kill()
            git.kill()
            return f"the build timed out after {timeout}s"
        git_code = git.wait(timeout=30)
    except FileNotFoundError:
        return "git is not installed here"
    except OSError as exc:
        return f"could not start the build: {exc}"
    finally:
        if sink is not None:
            sink.close()
    if git_code != 0:
        return f"git archive {treeish} failed (exit {git_code})"
    if code != 0:
        tail = ""
        if log_file is not None:
            from .registry import read_tail
            tail = read_tail(log_file, 30)
        return f"docker build failed (exit {code})" + (f":\n{tail}" if tail else "")
    return None


__all__ = [
    "DockerError", "LABEL_RELEASE", "LABEL_ROLE", "available", "build_from_git", "check", "connect",
    "create", "create_args", "exec_in", "find_containers", "image_config", "image_exists",
    "image_remove", "inspect", "logs", "network_ensure", "network_remove", "remove", "run", "set_restart",
    "start", "state", "stop", "volume_remove",
]
