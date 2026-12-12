"""
A project's test environment: where its checks run.

A task's own copy of the repository (tasks/branch.py) starts without
installed packages, so every worker and every reviewer had to run the
project's install commands in it before a check could start: minutes per
run, and a check that "did not start" whenever one of them skipped it. The
packages are the same from task to task, so they are installed once, into
an image, and the checks of every task run there.

**The image.** ``agents-hub-testenv:<project>-<key>`` is the agents' base
image, the repository as it is in the folder the build starts from
(everything git does not ignore), and the project's install commands
(``Project.checks.setup``) run in the repository's root. The key covers the
base image, the install commands and the content of the files that name
packages (:data:`MANIFESTS`), so the image is built again when one of them
changes, in the task that changed it, and reused otherwise. A project with
no install command has no test environment.

**A batch.** ``run_commands`` of a run on a task of such a project goes
here (:func:`start_for_agent`, tools/shell.py). The commands run in one
container of the image, which is removed when they are through. The task's
repository is mounted there read-only and its files are copied over the
installed tree first: every file of the build's own copy is removed, then
what git knows of the task's folder (tracked and new files, and ``.git``)
is put in its place. So a check sees the task's code as it is now, the
packages of the image, and nothing a command writes is kept: the place for
a command that changes the work is ``run_shell``, which still runs in the
run's own folder.

**Who runs it.** A run in an agent container has no docker to ask, so the
batch is a job the hub runs for it: the call starts it and the tool reads
it back until it is done (:func:`job_for_agent`). The hub starts nothing
by itself: a batch is an agent's ``run_commands`` call, behind the same
approval, and a build is that call's first step or a person's click on the
project's Repository tab.

**Keeping track.** Two collections: ``test_envs``, a record per project
(the image, how its build went, the end of its log), and ``test_env_jobs``,
a record per batch (the task, the run, the container, how far it is). A
container carries its task and its job as labels, is registered in the
``containers`` table like every other container of the hub, and ends by
itself when the time its commands may take is over. :func:`sweep`
(managers/run_watchdog.py) removes a container whose job is over or
stopped reporting, or whose task is done or deleted, and the images a
project no longer uses; :func:`task_closed` does the first of these the
moment a task ends.
"""
from __future__ import annotations

import hashlib
import io
import logging
import re
import subprocess
import tarfile
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from common import remote_state
from common.docstore import DocStore

log = logging.getLogger(__name__)

#: The repository of the images, and the prefix of a batch's container.
IMAGE_REPO = "agents-hub-testenv"
CONTAINER_PREFIX = "agents-hub-testenv-"
#: The ``kind`` of a batch's container in the ``containers`` table, and its
#: ``agents-hub.container-type`` label.
CONTAINER_KIND = "testenv"
LABEL_TYPE = f"agents-hub.container-type={CONTAINER_KIND}"
LABEL_TASK = "agents-hub.task-id"
LABEL_JOB = "agents-hub.testenv-job"
LABEL_PROJECT = "agents-hub.testenv-project"

#: In the image: the folder a command starts in (a run's working folder),
#: with the repository inside it under the name it has in a run's folder;
#: the list of the build's own files; and where a batch finds the task's
#: repository.
WORK_DIR = "/env/work"
SNAPSHOT = "/env/snapshot.list"
TASK_MOUNT = "/task"

DOCKERFILE = "Dockerfile.agents-hub-testenv"

#: The files whose content decides which packages an install brings.
MANIFESTS = frozenset({
    "package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml",
    "pnpm-workspace.yaml", "bun.lockb", "requirements.txt", "requirements.lock", "constraints.txt",
    "pyproject.toml", "poetry.lock", "uv.lock", "Pipfile", "Pipfile.lock", "setup.py", "setup.cfg",
    "go.mod", "go.sum", "Cargo.toml", "Cargo.lock", "Gemfile", "Gemfile.lock", "composer.json",
    "composer.lock", "pom.xml", "build.gradle", "build.gradle.kts",
})
_REQUIREMENTS = re.compile(r"^requirements[-_.\w]*\.(txt|in|lock)$")

BUILD_TIMEOUT = 1800
SYNC_TIMEOUT = 600
#: How long a record may go without a sign of life before its build or its
#: batch is taken for dead (the process running it stopped).
STALE_AFTER = 120.0
#: How many images a project keeps: the newest, and the one before it for
#: the tasks that started on it.
KEEP_IMAGES = 2
#: How many finished batches a project's record list keeps.
KEEP_JOBS = 30
LOG_TAIL = 200

_FINAL = frozenset({"done", "failed", "stopped"})
#: A task in one of these has no more checks to run.
_CLOSED = frozenset({"done"})

_envs = DocStore("test_envs")
_jobs = DocStore("test_env_jobs")
_build_locks: Dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _docker(args: List[str], *, timeout: int = 60, input_: Optional[str] = None) -> subprocess.CompletedProcess:
    return subprocess.run(["docker", *args], capture_output=True, text=True, timeout=timeout, input=input_)


def docker_ready() -> bool:
    try:
        from sandbox.docker import docker_available
        return bool(docker_available())
    except Exception:  # noqa: BLE001 - no docker reads as no test environment
        return False


# ── what a project's environment is made of ─────────────────────────────────

def setup_commands(project: Any) -> List[str]:
    checks = getattr(project, "checks", None)
    return [str(c).strip() for c in (getattr(checks, "setup", None) or []) if str(c).strip()]


def _project_of(task: Any):
    from tasks.checks import _project_of as of
    return of(task)


def _slug(project_id: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", str(project_id).lower()).strip("-")[:40].strip("-")
    return slug or "project"


def image_tag(project_id: str, key: str) -> str:
    return f"{IMAGE_REPO}:{_slug(project_id)}-{key}"


def _git(repo: Path, *args: str, timeout: int = 60) -> subprocess.CompletedProcess:
    from connectors.git import git_ops
    return subprocess.run(git_ops.hardened(["git", "-C", str(repo), *args]), capture_output=True,
                          timeout=timeout, env=git_ops.git_env())


def repo_files(repo: Path) -> List[str]:
    """What git knows of the folder: tracked files and new ones it does not
    ignore, as paths from the repository's root. A tracked file that is
    deleted in the folder is left out."""
    out = _git(repo, "ls-files", "-co", "--exclude-standard", "-z")
    if out.returncode != 0:
        raise RuntimeError((out.stderr or b"").decode("utf-8", "replace").strip() or "git ls-files failed")
    names = [n for n in out.stdout.decode("utf-8", "surrogateescape").split("\0") if n]
    return sorted({n for n in names if (repo / n).is_file() or (repo / n).is_symlink()})


def _is_manifest(path: str) -> bool:
    name = path.rsplit("/", 1)[-1]
    return name in MANIFESTS or bool(_REQUIREMENTS.match(name))


def base_image() -> Tuple[str, str]:
    """``(tag, id)`` of the image an environment is built on: the agents'
    base image, the one a run container starts from. The id is empty when
    this host does not have it."""
    from managers import container_manager as cm
    try:
        return cm.BASE_IMAGE, cm.local_image_id(cm.BASE_IMAGE) or ""
    except Exception:  # noqa: BLE001 - no daemon: no image
        return cm.BASE_IMAGE, ""


def env_key(base_id: str, setup: List[str], repo: Path, inside: str = "",
            files: Optional[List[str]] = None) -> str:
    """The key of the image this folder needs: the base image, the install
    commands, where the repository is in a run's folder, and the content of
    every file that names packages."""
    digest = hashlib.sha256()
    digest.update(f"{base_id}\0{inside}\0".encode())
    for command in setup:
        digest.update(command.encode() + b"\0")
    for name in (files if files is not None else repo_files(repo)):
        if not _is_manifest(name):
            continue
        digest.update(name.encode("utf-8", "surrogateescape") + b"\0")
        try:
            digest.update(hashlib.sha256((repo / name).read_bytes()).digest())
        except OSError:
            digest.update(b"?")
    return digest.hexdigest()[:12]


def _sh(text: str) -> str:
    import shlex
    return shlex.quote(text)


def dockerfile(base_tag: str, setup: List[str], inside: str, project_id: str, key: str) -> str:
    """The build of an environment. The repository goes where a run has it,
    ``<working folder>/<inside>``, owned by the image's own user; the list
    of its files is kept so that a batch can take them out again; then every
    install command runs in the repository's root, a layer each, so a build
    that fails says which one."""
    repo = f"{WORK_DIR}/{inside}".rstrip("/")
    lines = [
        f"FROM {base_tag}",
        "USER root",
        f"RUN mkdir -p {_sh(repo)} && chown -R agent:agent /env",
        "USER agent",
        "ENV HOME=/home/agent",
        f"COPY --chown=agent:agent . {repo}/",
        f"WORKDIR {repo}",
        f"RUN rm -f {DOCKERFILE} {DOCKERFILE}.dockerignore"
        f" && find . \\( -type f -o -type l \\) -print0 > {SNAPSHOT}",
    ]
    for command in setup:
        # The exec form, so the command reaches the shell as it was written.
        import json
        lines.append("RUN " + json.dumps(["sh", "-c", command]))
    lines += [
        f"LABEL {LABEL_PROJECT}={_sh(project_id)} agents-hub.testenv-key={key}",
        f"WORKDIR {WORK_DIR}",
    ]
    return "\n".join(lines) + "\n"


def _context_tar(repo: Path, files: List[str], dockerfile_text: str, sink: Any) -> None:
    """The build context as a tar stream: the repository's files, the
    Dockerfile, and an empty ignore file of the Dockerfile's own, which
    BuildKit reads in place of the repository's ``.dockerignore`` (written
    for the project's own image, it would leave files out of this one)."""
    with tarfile.open(fileobj=sink, mode="w|") as tar:
        for name, text in ((DOCKERFILE, dockerfile_text), (f"{DOCKERFILE}.dockerignore", "")):
            data = text.encode()
            info = tarfile.TarInfo(name)
            info.size, info.mode, info.mtime = len(data), 0o644, int(time.time())
            tar.addfile(info, io.BytesIO(data))
        for name in files:
            if name in (DOCKERFILE, f"{DOCKERFILE}.dockerignore"):
                continue
            try:
                tar.add(str(repo / name), arcname=name, recursive=False)
            except OSError:
                log.debug("test env context: %s left out", name, exc_info=True)


# ── the project's record ─────────────────────────────────────────────────────

def env_record(project_id: str) -> Dict[str, Any]:
    doc = _envs.get(str(project_id))
    return dict(doc) if isinstance(doc, dict) else {}


def _save_env(project_id: str, **fields: Any) -> Dict[str, Any]:
    with _envs.transaction():
        doc = env_record(project_id)
        doc.update(fields)
        doc["project_id"] = str(project_id)
        _envs.put(str(project_id), doc)
    return doc


def _image_exists(tag: str) -> bool:
    try:
        return _docker(["image", "inspect", "--format", "{{.Id}}", tag], timeout=20).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def _build_lock(project_id: str) -> threading.Lock:
    with _locks_guard:
        return _build_locks.setdefault(str(project_id), threading.Lock())


def ensure_image(project: Any, repo: Path, inside: str, *, rebuild: bool = False,
                 on_line: Optional[Callable[[str], None]] = None) -> Tuple[Optional[str], str]:
    """Make the image this folder's checks need exist: ``(tag, "")``, or
    ``(None, why not)``. One build of a project at a time in this process;
    the record says where it stands for every other reader."""
    project_id = str(getattr(project, "id", "") or "")
    setup = setup_commands(project)
    if not setup:
        return None, "The project names no install command, so it has no test environment."
    if not docker_ready():
        return None, "No docker daemon answers on this host."
    base_tag, base_id = base_image()
    if not base_id:
        return None, (f"The agents' base image {base_tag} is not on this host: build it on the "
                      f"Containers page first.")
    try:
        files = repo_files(repo)
    except Exception as exc:  # noqa: BLE001 - a folder git cannot read has no environment
        return None, f"The repository could not be read: {exc}"
    key = env_key(base_id, setup, repo, inside, files)
    tag = image_tag(project_id, key)
    with _build_lock(project_id):
        if not rebuild and _image_exists(tag):
            _remember_image(project_id, key, tag, setup, base_tag)
            return tag, ""
        return _build(project_id, key, tag, setup, base_tag, repo, inside, files, rebuild, on_line)


def _remember_image(project_id: str, key: str, tag: str, setup: List[str], base_tag: str,
                    built: bool = False) -> None:
    doc = env_record(project_id)
    images = [i for i in (doc.get("images") or []) if isinstance(i, dict) and i.get("image") != tag]
    known = next((i for i in (doc.get("images") or []) if isinstance(i, dict) and i.get("image") == tag), None)
    entry = {"key": key, "image": tag, "built_at": (known or {}).get("built_at") or _now(),
             "used_at": _now()}
    if built:
        entry["built_at"] = _now()
    fields: Dict[str, Any] = {"images": [entry, *images], "last_used_at": _now()}
    # A record that says "failed" or "building" for another key keeps saying
    # so; one with no build of its own to report shows the image in use.
    if built or doc.get("state") not in ("building", "failed") or doc.get("key") == key:
        fields.update(state="ready", key=key, image=tag, setup=setup, base_image=base_tag, error="")
        if built or not doc.get("built_at") or doc.get("key") != key:
            fields["built_at"] = entry["built_at"]
    _save_env(project_id, **fields)


def _build(project_id: str, key: str, tag: str, setup: List[str], base_tag: str, repo: Path,
           inside: str, files: List[str], rebuild: bool,
           on_line: Optional[Callable[[str], None]]) -> Tuple[Optional[str], str]:
    lines: List[str] = []
    started = _now()
    _save_env(project_id, state="building", key=key, image=tag, setup=setup, base_image=base_tag,
              started_at=started, heartbeat=time.time(), error="", log="")

    def note(line: str) -> None:
        lines.append(line)
        if on_line:
            on_line(line)

    stop = threading.Event()

    def beat() -> None:
        while not stop.wait(10):
            _save_env(project_id, heartbeat=time.time(), log="\n".join(lines[-LOG_TAIL:]))

    threading.Thread(target=beat, name="test-env-build-beat", daemon=True).start()
    cmd = ["docker", "build", "--tag", tag, "--file", DOCKERFILE, "--label", "agents-hub.testenv=true"]
    if rebuild:
        cmd.append("--no-cache")
    cmd.append("-")
    note("$ " + " ".join(cmd))
    error = ""
    try:
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT)

        def feed() -> None:
            try:
                _context_tar(repo, files, dockerfile(base_tag, setup, inside, project_id, key), proc.stdin)
            except Exception:  # noqa: BLE001 - docker closed its end: its own output says why
                log.debug("test env context stream ended early", exc_info=True)
            finally:
                try:
                    proc.stdin.close()
                except OSError:
                    pass

        threading.Thread(target=feed, name="test-env-context", daemon=True).start()
        deadline = time.monotonic() + BUILD_TIMEOUT
        killer = threading.Timer(BUILD_TIMEOUT, proc.kill)
        killer.daemon = True
        killer.start()
        try:
            for raw in iter(proc.stdout.readline, b""):
                note(raw.decode("utf-8", "replace").rstrip())
            code = proc.wait()
        finally:
            killer.cancel()
        if code != 0:
            timed_out = time.monotonic() >= deadline
            error = (f"The build did not finish within {BUILD_TIMEOUT // 60} minutes" if timed_out
                     else _build_error(lines))
    except FileNotFoundError:
        error = "The docker CLI is not installed on this host."
    except Exception as exc:  # noqa: BLE001 - the failure is the build's result
        error = f"The build could not run: {exc}"
    finally:
        stop.set()
    tail = "\n".join(lines[-LOG_TAIL:])
    if error:
        _save_env(project_id, state="failed", error=error[:4000], log=tail, finished_at=_now(),
                  heartbeat=time.time())
        return None, error
    _save_env(project_id, log=tail, finished_at=_now(), heartbeat=time.time())
    _remember_image(project_id, key, tag, setup, base_tag, built=True)
    _prune_images(project_id)
    return tag, ""


def _build_error(lines: List[str]) -> str:
    """Why a build failed, from its output: the step that did not complete
    with the end of what it printed, else the last lines."""
    text = "\n".join(lines)
    failed = re.findall(r'process "(.*?)" did not complete successfully: exit code: (\d+)', text)
    tail = "\n".join(line for line in lines[-25:] if line.strip())
    if failed:
        command = re.sub(r"^(/bin/)?sh -c ", "", failed[-1][0])
        return f"An install command did not exit 0 (exit {failed[-1][1]}): {command}\n{tail}"
    return tail or "the build failed"


def _prune_images(project_id: str) -> None:
    """Keep a project's newest images and remove the rest. An image a
    container still uses is not removed by docker, and stays listed."""
    doc = env_record(project_id)
    images = [i for i in (doc.get("images") or []) if isinstance(i, dict) and i.get("image")]
    kept, gone = images[:KEEP_IMAGES], images[KEEP_IMAGES:]
    for entry in gone:
        try:
            if _docker(["image", "rm", str(entry["image"])], timeout=60).returncode != 0 \
                    and _image_exists(str(entry["image"])):
                kept.append(entry)
        except (OSError, subprocess.SubprocessError):
            kept.append(entry)
    if len(kept) != len(images):
        _save_env(project_id, images=kept)


def remove(project_id: str) -> Dict[str, Any]:
    """Remove a project's environment: its batches' containers, its images
    and its record."""
    stopped = [stop_job(job["id"], "The project's test environment was removed.")
               for job in jobs(project_id=project_id) if job.get("state") not in _FINAL]
    doc = env_record(project_id)
    removed = 0
    for entry in doc.get("images") or []:
        try:
            if _docker(["image", "rm", "-f", str(entry.get("image") or "")], timeout=60).returncode == 0:
                removed += 1
        except (OSError, subprocess.SubprocessError):
            log.debug("test env image removal failed", exc_info=True)
    _envs.delete(str(project_id))
    return {"images_removed": removed, "jobs_stopped": len(stopped)}


# ── where a task's checks run ────────────────────────────────────────────────

def _folder(task: Any, project: Any) -> Tuple[Optional[Path], str]:
    """``(the repository's folder, its path inside a run's working folder)``
    for a task: its own copy when it has one, else the project's."""
    from tasks import branch
    from tasks.context import repo_inside
    repo = branch.repo_of(task) or branch.project_repo(project)
    if repo is None or not (Path(repo) / ".git").exists():
        return None, ""
    return Path(repo), str(repo_inside(task) or "")


def applies(task: Any) -> bool:
    """Whether a task's ``run_commands`` goes to its project's test
    environment: the project names install commands, its repository is
    there, and docker answers."""
    try:
        project = _project_of(task)
        if project is None or not setup_commands(project) or not docker_ready():
            return False
        return _folder(task, project)[0] is not None
    except Exception:  # noqa: BLE001 - unreadable: the commands run in the run's folder as before
        log.debug("test env check failed for task %s", getattr(task, "id", None), exc_info=True)
        return False


# ── a batch ──────────────────────────────────────────────────────────────────

def job_record(job_id: str) -> Dict[str, Any]:
    doc = _jobs.get(str(job_id))
    return dict(doc) if isinstance(doc, dict) else {}


def _save_job(job_id: str, **fields: Any) -> Dict[str, Any]:
    with _jobs.transaction():
        doc = job_record(job_id)
        if not doc and "task_id" not in fields:
            return {}
        # A batch somebody stopped stays stopped, whatever its thread writes after.
        if doc.get("state") in _FINAL and fields.get("state") not in (None, doc.get("state")):
            fields = {k: v for k, v in fields.items() if k not in ("state", "error")}
        doc.update(fields)
        doc["id"] = str(job_id)
        _jobs.put(str(job_id), doc)
    return doc


def jobs(*, project_id: str = "", task_id: str = "") -> List[Dict[str, Any]]:
    """The batches of a project or a task, newest first."""
    rows = [dict(j) for j in _jobs.values() if isinstance(j, dict)
            and (not project_id or str(j.get("project_id")) == str(project_id))
            and (not task_id or str(j.get("task_id")) == str(task_id))]
    return sorted(rows, key=lambda j: str(j.get("started_at") or ""), reverse=True)


def _sync_script(inside: str) -> str:
    """Put the task's files over the installed tree: the build's own copy of
    the repository goes out (the packages an install made stay: they are not
    in that list), then what git knows of the task's folder comes in, and
    its ``.git``. The mount belongs to another user, which git has to be
    told is fine."""
    repo = f"{WORK_DIR}/{inside}".rstrip("/")
    return (
        f"set -e; cd {_sh(repo)}; "
        f"xargs -0 rm -f -- < {SNAPSHOT}; rm -rf .git; "
        f"cd {TASK_MOUNT}; "
        f"git -c safe.directory='*' ls-files -co --exclude-standard -z "
        f"| tar --null --ignore-failed-read -T - -cf - 2>/dev/null | tar -xf - -C {_sh(repo)}; "
        f"cp -a {TASK_MOUNT}/.git {_sh(repo)}/.git"
    )


def _format(code: int, stdout: str, stderr: str) -> str:
    """One command's result, as ``run_shell`` writes it (tools/shell.py)."""
    from tools.shell import _MAX_OUTPUT
    parts = [f"exit_code: {code}"]
    for label, text in (("stdout", stdout or ""), ("stderr", stderr or "")):
        if len(text) > _MAX_OUTPUT:
            text = text[:_MAX_OUTPUT] + "\n...[truncated]"
        if text:
            parts.append(f"{label}:\n{text}")
    return "\n".join(parts)


def _start_container(job: Dict[str, Any], image: str, repo: Path, lifetime: int) -> Tuple[str, str]:
    """Start the batch's container: ``(name, "")`` or ``("", why not)``. It
    sleeps for as long as its commands may take and is removed when that
    ends, so it has an end of its own whatever becomes of the hub."""
    from managers import container_manager as cm
    from common.config import live_setting
    name = f"{CONTAINER_PREFIX}{job['id']}-{uuid.uuid4().hex[:6]}"
    network = cm.agent_network()
    cmd = [
        "run", "--detach", "--rm", "--name", name, "--network", network,
        "--label", cm.LABEL_MANAGED, "--label", LABEL_TYPE,
        "--label", f"agents-hub.agent-id={job.get('agent_id') or 'unknown'}",
        "--label", f"{LABEL_TASK}={job.get('task_id') or ''}",
        "--label", f"{LABEL_JOB}={job['id']}",
        "--label", f"{LABEL_PROJECT}={job.get('project_id') or ''}",
        "--memory", str(live_setting("AGENT_DOCKER_MEMORY", cm.DEFAULT_RUN_MEMORY)),
        "--cpus", str(live_setting("AGENT_DOCKER_CPUS", cm.DEFAULT_RUN_CPUS)),
        "--pids-limit", str(cm.DEFAULT_RUN_PIDS_LIMIT),
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "-e", f"{cm.RUN_NETWORK_ENV}={network}",
        *cm.mount_flags(str(repo), TASK_MOUNT, readonly=True),
    ]
    if network != "none":
        cmd += ["--add-host", "host.docker.internal:host-gateway"]
    cmd += [image, "sleep", str(int(lifetime))]
    try:
        proc = _docker(cmd, timeout=120)
    except (OSError, subprocess.SubprocessError) as exc:
        return "", f"The test environment's container did not start: {exc}"
    if proc.returncode != 0:
        return "", f"The test environment's container did not start: {(proc.stderr or '').strip()[:1500]}"
    cm.register_container(name, kind=CONTAINER_KIND, agent_id=str(job.get("agent_id") or ""),
                          run_id=str(job.get("run_id") or "") or None, image=image,
                          extra={"task_id": job.get("task_id"), "project_id": job.get("project_id"),
                                 "job_id": job["id"]})
    return name, ""


def _remove_container(name: str) -> None:
    if not name:
        return
    try:
        _docker(["rm", "-f", name], timeout=60)
    except (OSError, subprocess.SubprocessError):
        log.debug("test env container %s not removed", name, exc_info=True)
    try:
        from managers import container_manager as cm
        cm.forget_container(name)
    except Exception:  # noqa: BLE001 - bookkeeping; the watchdog's sweep drops the row
        log.debug("test env container %s not forgotten", name, exc_info=True)


def _prepare(job: Dict[str, Any], image: str, repo: Path, inside: str, lifetime: int) -> Tuple[str, str]:
    """A container of the batch with the task's files in it."""
    name, error = _start_container(job, image, repo, lifetime)
    if error:
        return "", error
    _save_job(job["id"], container=name, heartbeat=time.time())
    try:
        proc = _docker(["exec", name, "sh", "-c", _sync_script(inside)], timeout=SYNC_TIMEOUT)
    except subprocess.TimeoutExpired:
        _remove_container(name)
        return "", f"Copying the task's files into the test environment took over {SYNC_TIMEOUT} s."
    except (OSError, subprocess.SubprocessError) as exc:
        _remove_container(name)
        return "", f"The task's files could not be copied into the test environment: {exc}"
    if proc.returncode != 0:
        _remove_container(name)
        return "", ("The task's files could not be copied into the test environment: "
                    + ((proc.stderr or proc.stdout or "").strip()[-1500:] or f"exit {proc.returncode}"))
    return name, ""


def _run_job(job_id: str) -> None:
    """Run a batch to its end: build the image when it is not there, start
    the container, run every command in it, remove it."""
    job = job_record(job_id)
    if not job:
        return
    stop = threading.Event()

    def beat() -> None:
        while not stop.wait(15):
            _save_job(job_id, heartbeat=time.time())

    threading.Thread(target=beat, name="test-env-job-beat", daemon=True).start()
    name = ""
    try:
        from uuid import UUID
        from tasks import service as ts
        task = ts.get_task(UUID(str(job["task_id"])))
        project = _project_of(task) if task is not None else None
        repo, inside = _folder(task, project) if project is not None else (None, "")
        if repo is None:
            _save_job(job_id, state="failed", finished_at=_now(),
                      error="The task's repository is not there any more.")
            return
        _save_job(job_id, state="building", heartbeat=time.time())
        image, error = ensure_image(project, repo, inside)
        if not image:
            _save_job(job_id, state="failed", code="no_image", error=error, finished_at=_now())
            return
        commands = [str(c) for c in job.get("commands") or []]
        timeout = int(job.get("timeout") or 120)
        _save_job(job_id, state="running", image=image, heartbeat=time.time())
        results: List[str] = []
        for index, command in enumerate(commands):
            if job_record(job_id).get("state") in _FINAL:
                return                      # stopped by a person or a sweep
            if not name:
                left = len(commands) - index
                name, error = _prepare(job, image, repo, inside, lifetime=timeout * left + SYNC_TIMEOUT + 60)
                if error:
                    _save_job(job_id, state="failed", code="no_container", error=error,
                              results=results, finished_at=_now())
                    return
            _save_job(job_id, current=index, heartbeat=time.time())
            try:
                proc = _docker(["exec", "--workdir", WORK_DIR, name, "sh", "-c", command], timeout=timeout)
                results.append(_format(proc.returncode, proc.stdout, proc.stderr))
            except subprocess.TimeoutExpired:
                # The command is still running in there: the container goes
                # with it, and the next command gets a new one.
                results.append(f"exit_code: -1\nerror: command timed out after {timeout}s")
                _remove_container(name)
                name = ""
            except (OSError, subprocess.SubprocessError) as exc:
                results.append(f"exit_code: -1\nerror: {exc}")
            _save_job(job_id, results=results, heartbeat=time.time())
        # The container goes before the batch is said to be done: whoever
        # reads "done" finds nothing of it still running.
        _remove_container(name)
        name = ""
        _save_job(job_id, state="done", results=results, container="", finished_at=_now())
    except Exception as exc:  # noqa: BLE001 - the failure is the batch's result, read by the tool
        log.warning("test env job %s failed", job_id, exc_info=True)
        _save_job(job_id, state="failed", error=f"The batch could not run: {exc}", finished_at=_now())
    finally:
        stop.set()
        _remove_container(name)
        _save_job(job_id, container="", heartbeat=time.time())
        _trim_jobs(str(job.get("project_id") or ""))


def _spawn(target: Callable[..., Any], *args: Any, name: str = "test-env", **kwargs: Any) -> None:
    """Run a build or a batch beside the call that asked for it."""
    threading.Thread(target=target, args=args, kwargs=kwargs, name=name, daemon=True).start()


def _trim_jobs(project_id: str) -> None:
    done = [j for j in jobs(project_id=project_id) if j.get("state") in _FINAL]
    for old in done[KEEP_JOBS:]:
        _jobs.delete(str(old.get("id")))


@remote_state.hub_call("task:task_id")
def start_for_agent(task_id: str, commands: List[str], timeout: int = 120, agent_id: str = "",
                    run_id: str = "") -> Dict[str, Any]:
    """Start a batch of a run's commands in the test environment of the
    task's project: ``{"ok": True, "job_id"}``, or ``{"ok": False, "code":
    "no_env"}`` when the task has none and the commands run where the run
    works, as before."""
    from uuid import UUID
    from tasks import service as ts
    try:
        task = ts.get_task(UUID(str(task_id)))
    except (ValueError, TypeError):
        task = None
    if task is None or not applies(task):
        return {"ok": False, "code": "no_env"}
    project = _project_of(task)
    job_id = uuid.uuid4().hex[:12]
    _save_job(job_id, task_id=str(task.id), task_key=str(getattr(task, "key", "") or ""),
              task_title=str(getattr(task, "title", "") or "")[:200],
              project_id=str(getattr(project, "id", "") or ""), agent_id=str(agent_id or ""),
              run_id=str(run_id or ""), commands=[str(c) for c in commands or []],
              timeout=int(timeout or 120), state="queued", results=[], error="",
              started_at=_now(), heartbeat=time.time())
    _spawn(_run_job, job_id, name=f"test-env-job-{job_id}")
    return {"ok": True, "job_id": job_id}


def _stale(doc: Dict[str, Any]) -> bool:
    try:
        return time.time() - float(doc.get("heartbeat") or 0) > STALE_AFTER
    except (TypeError, ValueError):
        return True


@remote_state.hub_call("task:task_id")
def job_for_agent(task_id: str, job_id: str) -> Dict[str, Any]:
    """Where a batch stands, for the tool that waits for it: its state, the
    results so far, the image and, when it failed, why. A batch whose
    process stopped reporting is failed here."""
    job = job_record(job_id)
    if not job or str(job.get("task_id")) != str(task_id):
        return {"state": "failed", "error": "No such batch.", "results": []}
    if job.get("state") not in _FINAL and _stale(job):
        job = stop_job(job_id, "The process that ran the batch stopped before it was through.",
                       state="failed")
    return {"state": job.get("state"), "results": list(job.get("results") or []),
            "error": str(job.get("error") or ""), "code": str(job.get("code") or ""),
            "image": str(job.get("image") or "")}


def stop_job(job_id: str, reason: str, *, state: str = "stopped") -> Dict[str, Any]:
    """End a batch from outside: its container is removed and its record
    says why."""
    job = job_record(job_id)
    if not job:
        return {}
    if job.get("state") not in _FINAL:
        job = _save_job(job_id, state=state, error=reason, finished_at=_now())
    _remove_container(str(job.get("container") or ""))
    return _save_job(job_id, container="")


# ── keeping track ────────────────────────────────────────────────────────────

def containers() -> List[Dict[str, str]]:
    """The test environment containers this host's daemon has, with the
    task, the job and the project each was started for."""
    fmt = ("{{.Names}}\t{{.State}}\t{{.CreatedAt}}\t{{.Image}}\t"
           f'{{{{.Label "{LABEL_TASK}"}}}}\t{{{{.Label "{LABEL_JOB}"}}}}\t{{{{.Label "{LABEL_PROJECT}"}}}}')
    try:
        out = _docker(["ps", "-a", "--filter", f"label={LABEL_TYPE}", "--format", fmt], timeout=15)
    except (OSError, subprocess.SubprocessError):
        return []
    rows = []
    for line in (out.stdout or "").splitlines():
        parts = (line.split("\t") + [""] * 7)[:7]
        if parts[0]:
            rows.append(dict(zip(("name", "state", "created", "image", "task_id", "job_id", "project_id"), parts)))
    return rows


def _task_closed(task_id: str) -> bool:
    """Whether the task has no more checks to run: it is done, or gone."""
    from uuid import UUID
    from tasks import service as ts
    try:
        task = ts.get_task(UUID(str(task_id)))
    except (ValueError, TypeError):
        return True
    return task is None or str(getattr(task.status, "value", task.status)) in _CLOSED


def task_closed(task: Any) -> int:
    """A task that is done or deleted leaves no batch behind: every one of
    its tree still going is stopped and its container removed. Returns how
    many. Never raises."""
    count = 0
    try:
        for job in jobs(task_id=str(getattr(task, "id", "") or "")):
            if job.get("state") not in _FINAL or job.get("container"):
                stop_job(str(job["id"]), "The task was closed before the batch was through.")
                count += 1
    except Exception:  # noqa: BLE001 - housekeeping; the sweep comes after
        log.debug("test env task_closed failed for %s", getattr(task, "id", None), exc_info=True)
    return count


def sweep() -> Dict[str, int]:
    """Bring what runs in line with the records. A batch that stopped
    reporting is failed; a container whose batch is over or unknown, or
    whose task is done or deleted, is removed; a build that stopped
    reporting is failed; the environment of a project that is gone, or that
    names no install command any more, is removed. Cheap when there is
    nothing: no docker call without a record or a daemon. Never raises."""
    out = {"jobs_failed": 0, "containers_removed": 0, "builds_failed": 0, "envs_removed": 0}
    try:
        live = {str(j.get("id")): j for j in _jobs.values()
                if isinstance(j, dict) and j.get("state") not in _FINAL}
        for job_id, job in live.items():
            if _stale(job):
                stop_job(job_id, "The process that ran the batch stopped before it was through.",
                         state="failed")
                out["jobs_failed"] += 1
            elif _task_closed(str(job.get("task_id") or "")):
                stop_job(job_id, "The task was closed before the batch was through.")
                out["jobs_failed"] += 1
        envs = {str(k): v for k, v in _envs.all().items() if isinstance(v, dict)}
        for project_id, doc in envs.items():
            if doc.get("state") == "building" and _stale(doc):
                _save_env(project_id, state="failed", finished_at=_now(),
                          error="The process that ran the build stopped before it was through.")
                out["builds_failed"] += 1
        if not (live or envs) or not docker_ready():
            return out
        for row in containers():
            job = job_record(row["job_id"])
            if not job or job.get("state") in _FINAL or _task_closed(row["task_id"]):
                if job and job.get("state") not in _FINAL:
                    stop_job(str(job["id"]), "The task was closed before the batch was through.")
                _remove_container(row["name"])
                out["containers_removed"] += 1
        from projects.storage import ProjectStore
        from common.paths import PROJECTS_FILE
        store = ProjectStore(PROJECTS_FILE)
        for project_id in envs:
            project = store.get(project_id)
            if project is None or not setup_commands(project):
                remove(project_id)
                out["envs_removed"] += 1
    except Exception:  # noqa: BLE001 - housekeeping; the next pass tries again
        log.debug("test env sweep failed", exc_info=True)
    return out


def status(project: Any) -> Dict[str, Any]:
    """What a person reads of a project's test environment: whether it has
    one, the image and how its build went, the batches going and the last
    ones that ended, and the containers the daemon has for it."""
    project_id = str(getattr(project, "id", "") or "")
    setup = setup_commands(project)
    doc = env_record(project_id)
    state = str(doc.get("state") or "") or "none"
    if state == "building" and _stale(doc):
        state = "failed"
        doc["error"] = "The process that ran the build stopped before it was through."
    docker = docker_ready()
    image = str(doc.get("image") or "")
    if state == "ready" and docker and image and not _image_exists(image):
        state = "none"                     # removed behind the hub's back
    rows = jobs(project_id=project_id)
    here = [c for c in containers() if c["project_id"] == project_id] if docker else []
    return {
        "has_setup": bool(setup), "docker": docker, "state": state,
        "image": image if state != "none" else "", "key": str(doc.get("key") or ""),
        "base_image": str(doc.get("base_image") or ""), "error": str(doc.get("error") or ""),
        "log": str(doc.get("log") or ""), "started_at": doc.get("started_at"),
        "built_at": doc.get("built_at"), "last_used_at": doc.get("last_used_at"),
        "images": [i for i in (doc.get("images") or []) if isinstance(i, dict)],
        "jobs": [{k: j.get(k) for k in ("id", "task_id", "task_key", "task_title", "agent_id", "run_id",
                                        "state", "error", "container", "started_at", "finished_at")}
                 | {"commands": len(j.get("commands") or []), "done": len(j.get("results") or [])}
                 for j in rows[:10]],
        "containers": here,
    }


def build_for_project(project: Any, *, rebuild: bool = False) -> Tuple[bool, str]:
    """A person's build, from the project's own copy of the repository:
    ``(started, why not)``. The build runs in a thread; :func:`status` says
    where it stands."""
    from tasks import branch
    project_id = str(getattr(project, "id", "") or "")
    if not setup_commands(project):
        return False, "The project names no install command, so there is nothing to build."
    if not docker_ready():
        return False, "No docker daemon answers on this host."
    repo = branch.project_repo(project)
    if repo is None or not (Path(repo) / ".git").exists():
        return False, "The project's repository is not there."
    doc = env_record(project_id)
    if doc.get("state") == "building" and not _stale(doc):
        return True, ""
    from workspace import project_folder_name
    inside = ""
    try:
        folder = Path(repo).resolve()
        from workspace import resolve_project_root
        root = Path(resolve_project_root(str(getattr(project, "workspace", "") or ""),
                                         project_folder_name(project.name))).resolve()
        inside = str(folder.relative_to(root)) if folder != root else ""
    except Exception:  # noqa: BLE001 - a repository that is the project folder itself
        inside = ""
    _save_env(project_id, state="building", started_at=_now(), heartbeat=time.time(), error="", log="")
    _spawn(ensure_image, project, Path(repo), "" if inside == "." else inside, rebuild=rebuild,
           name=f"test-env-build-{_slug(project_id)}")
    return True, ""


# ── what a run's instruction says of it ──────────────────────────────────────

def instruction_note(task: Any) -> str:
    """The lines a run's instruction adds to the project's checks when its
    ``run_commands`` goes to the test environment. Empty otherwise."""
    if not applies(task):
        return ""
    return ("The project has a test environment: an image that already holds what the install "
            "commands install. Your `run_commands` calls run there, on a copy of the repository as "
            "it is in your working folder at that moment, so do NOT run the install commands "
            "yourself, and expect nothing a command of `run_commands` writes to be kept. A command "
            "that has to change your files (a formatter, a code generator) goes through `run_shell`, "
            "which runs in your working folder, without those packages.")


__all__ = [
    "applies", "build_for_project", "containers", "ensure_image", "env_key", "env_record",
    "image_tag", "instruction_note", "job_for_agent", "job_record", "jobs", "remove",
    "setup_commands", "start_for_agent", "status", "stop_job", "sweep", "task_closed",
]
