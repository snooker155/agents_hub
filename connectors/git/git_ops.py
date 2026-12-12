"""
Token-safe git subprocess helpers.

Auth is injected per-invocation via `git -c http.extraHeader=...`, so the
token never lands in `.git/config`, the remote URL, or error output. When no
token is configured for the provider, commands run unauthenticated (public
repos keep working).

The token is the one in effect in the workspace the command works for
(connectors/git/store.py: the workspace's own, else the default's). The
helpers that authenticate take ``workspace``; without it, the running code's
workspace (a run's context var).
"""
from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Optional

from . import store
from .providers import get_provider, GitProviderError

CLONE_TIMEOUT = 300
PULL_TIMEOUT = 120
BRANCH_TIMEOUT = 15
COMMIT_TIMEOUT = 30
PUSH_TIMEOUT = 120
FETCH_TIMEOUT = 120
MERGE_TIMEOUT = 60

# Never staged by commit_all, regardless of what the caller asks to include —
# a workspace's own .gitignore is the first line of defence (git add -A never
# stages what it excludes), but an agent-initiated commit gets a second,
# independent one that does not depend on the repo having remembered to list
# its own secrets. Glob pathspec magic (":(glob)") so "**/" matches at any
# depth, not just the repo root.
DENYLIST_PATTERNS = (":(glob)**/.env", ":(glob)**/*.pem", ":(glob)**/id_rsa*")

# The tree with nothing in it: what a repository without a commit is compared to.
EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"


class GitOpsError(Exception):
    """Raised when a git command fails (message is UI-safe)."""


class MergeConflict(GitOpsError):
    """``merge`` met changes on both sides it could not put together. The
    merge was undone and nothing changed; ``files`` are the paths in conflict."""

    def __init__(self, message: str, files: list[str]):
        super().__init__(message)
        self.files = files


class NothingToCommit(GitOpsError):
    """``commit_all`` found no change to commit. Apart from the other
    failures so a publish can tell "the tree is clean" from "git broke": a
    branch committed earlier and never pushed is still worth pushing."""


def _auth_args(provider: Optional[str], workspace: Optional[str] = None) -> list[str]:
    if workspace is not None:
        from connectors.channels.store import in_workspace
        return in_workspace(workspace, _auth_args, provider)
    if provider in store.PROVIDERS and store.has_token(provider):
        try:
            header = get_provider(provider).auth_header()
            return ["-c", f"http.extraHeader={header}"]
        except GitProviderError:
            pass
    return []


# A repository in a workspace is written by agents, and git runs programs a
# repository names: the hooks in its ``.git/hooks`` (on a commit, a checkout,
# a merge, a pull, a push) and the file system monitor of its config (on a
# status). The hub runs git as itself, on its own host and outside any
# approval, so a command it runs in such a repository gets neither: the
# options below go into every one, and its environment carries no secret
# (``tools.shell.scrubbed_env``; the provider token travels in
# ``http.extraHeader``, never in a variable). A project's own hooks (a linter
# before a commit, say) therefore do not run for what the hub does.
UNTRUSTED_REPO_OPTIONS = ("-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false")


def hardened(args: list[str]) -> list[str]:
    """A git command with UNTRUSTED_REPO_OPTIONS put after ``git``."""
    if not args or args[0] != "git":
        return list(args)
    return [args[0], *UNTRUSTED_REPO_OPTIONS, *args[1:]]


def git_env(base: Optional[dict] = None) -> dict:
    """The environment of a git command the hub runs in a workspace's
    repository: the process's own (or *base*) without its secrets, and with
    no prompt for a credential, since nobody is there to answer one."""
    from tools.shell import scrubbed_env

    env = scrubbed_env(base)
    env["GIT_TERMINAL_PROMPT"] = "0"
    return env


def _run(args: list[str], *, cwd: Optional[Path] = None, timeout: int) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(
            hardened(args), cwd=str(cwd) if cwd else None,
            capture_output=True, text=True, timeout=timeout, env=git_env(),
        )
    except subprocess.TimeoutExpired as e:
        raise GitOpsError(f"git operation timed out after {timeout}s") from e


def clone(clone_url: str, dest: Path, *, branch: Optional[str] = None, provider: Optional[str] = None,
          workspace: Optional[str] = None) -> str:
    """Clone a repo. Retries without --branch when the requested branch is missing.

    Returns combined git output. Raises GitOpsError on failure.
    """
    base = ["git", *_auth_args(provider, workspace), "clone"]
    if branch:
        result = _run([*base, "--branch", branch, clone_url, str(dest)], timeout=CLONE_TIMEOUT)
        if result.returncode == 0:
            return result.stdout + result.stderr
        # A missing branch is the common failure here (e.g. empty repo or
        # default branch mismatch) — fall through to a plain clone.
    result = _run([*base, clone_url, str(dest)], timeout=CLONE_TIMEOUT)
    if result.returncode != 0:
        raise GitOpsError(result.stderr.strip() or "git clone failed")
    return result.stdout + result.stderr


def pull(repo_dir: Path, *, provider: Optional[str] = None, workspace: Optional[str] = None) -> str:
    result = _run(["git", *_auth_args(provider, workspace), "pull"], cwd=repo_dir, timeout=PULL_TIMEOUT)
    if result.returncode != 0:
        raise GitOpsError(result.stderr.strip() or "git pull failed")
    return result.stdout + result.stderr


def remote_url(repo_dir: Path) -> Optional[str]:
    """Return the origin URL of an existing clone, or None."""
    try:
        result = _run(["git", "remote", "get-url", "origin"], cwd=repo_dir, timeout=10)
    except GitOpsError:
        return None
    if result.returncode != 0:
        return None
    return result.stdout.strip() or None


def current_branch(repo_dir: Path) -> str:
    """The branch currently checked out (empty string in a detached HEAD)."""
    result = _run(["git", "branch", "--show-current"], cwd=repo_dir, timeout=10)
    if result.returncode != 0:
        raise GitOpsError(result.stderr.strip() or "git branch --show-current failed")
    return result.stdout.strip()


def has_changes(repo_dir: Path) -> bool:
    """True when the working tree (tracked or untracked) differs from HEAD."""
    result = _run(["git", "status", "--porcelain"], cwd=repo_dir, timeout=10)
    if result.returncode != 0:
        raise GitOpsError(result.stderr.strip() or "git status failed")
    return bool(result.stdout.strip())


def create_branch(repo_dir: Path, name: str, from_ref: Optional[str] = None) -> None:
    """Check out branch *name*, creating it from *from_ref* if it does not exist yet.

    Reusing an existing local branch of that name (instead of failing) lets a
    retried publish land on the same branch after a partial failure, rather
    than piling up agent/foo, agent/foo-2, agent/foo-3 for one task.
    """
    exists = _run(
        ["git", "rev-parse", "--verify", "--quiet", f"refs/heads/{name}"],
        cwd=repo_dir, timeout=10,
    )
    if exists.returncode == 0:
        result = _run(["git", "checkout", name], cwd=repo_dir, timeout=BRANCH_TIMEOUT)
    else:
        args = ["git", "checkout", "-b", name]
        if from_ref:
            args.append(from_ref)
        result = _run(args, cwd=repo_dir, timeout=BRANCH_TIMEOUT)
    if result.returncode != 0:
        raise GitOpsError(result.stderr.strip() or f"could not switch to branch {name!r}")


def _denylisted_paths(repo_dir: Path) -> list[str]:
    """Tracked or staged paths matching DENYLIST_PATTERNS, present in the tree."""
    result = _run(
        ["git", "ls-files", "--others", "--cached", "--", *DENYLIST_PATTERNS],
        cwd=repo_dir, timeout=10,
    )
    if result.returncode != 0:
        raise GitOpsError(result.stderr.strip() or "git ls-files failed")
    return [p for p in result.stdout.splitlines() if p.strip()]


def commit_all(
    repo_dir: Path, message: str, *, author: Optional[str] = None,
    paths: Optional[list[str]] = None,
) -> Optional[str]:
    """Stage tracked and untracked changes (minus the denylist) and commit.

    ``paths`` restricts what ``git add`` touches (default: the whole tree, "."),
    but the denylist check always runs over the resulting index regardless —
    a caller cannot ask past it by naming a narrower path. Returns the new
    commit sha, or raises GitOpsError when there is nothing to commit, so a
    caller cannot mistake "no-op" for "published".
    """
    targets = list(paths) if paths else ["."]
    add_result = _run(["git", "add", "-A", "--", *targets], cwd=repo_dir, timeout=COMMIT_TIMEOUT)
    if add_result.returncode != 0:
        raise GitOpsError(add_result.stderr.strip() or "git add failed")

    denylisted = _denylisted_paths(repo_dir)
    if denylisted:
        reset_result = _run(["git", "reset", "--", *denylisted], cwd=repo_dir, timeout=COMMIT_TIMEOUT)
        if reset_result.returncode != 0:
            raise GitOpsError(reset_result.stderr.strip() or "git reset (denylist) failed")

    staged = _run(["git", "diff", "--cached", "--name-only"], cwd=repo_dir, timeout=10)
    if staged.returncode != 0:
        raise GitOpsError(staged.stderr.strip() or "git diff --cached failed")
    if not staged.stdout.strip():
        raise NothingToCommit("nothing to commit — the working tree matches HEAD (after removing denylisted files)")

    return _commit(repo_dir, message, author=author)


def _commit(repo_dir: Path, message: str, *, author: Optional[str] = None,
            only: Optional[list[str]] = None) -> Optional[str]:
    """``git commit`` and the sha it made. ``only`` names the files the
    commit takes (pathspecs, ``git commit --only``); without it, the index."""
    commit_args = ["git", "commit", "-m", message]
    if author:
        commit_args.extend(["--author", author])
    if only:
        commit_args.extend(["--only", "--", *only])
    commit_result = _run(commit_args, cwd=repo_dir, timeout=COMMIT_TIMEOUT)
    if commit_result.returncode != 0:
        raise GitOpsError(commit_result.stderr.strip() or "git commit failed")

    sha_result = _run(["git", "rev-parse", "HEAD"], cwd=repo_dir, timeout=10)
    if sha_result.returncode != 0:
        raise GitOpsError(sha_result.stderr.strip() or "git rev-parse HEAD failed")
    return sha_result.stdout.strip() or None


def _literal(path: str) -> str:
    """A pathspec that names exactly *path*: no glob, no pathspec magic, so
    ``[id].tsx`` or ``:x`` is that file and nothing else."""
    return f":(literal){path}"


def commit_paths(
    repo_dir: Path, message: str, paths: list[str], *, author: Optional[str] = None,
) -> Optional[str]:
    """Commit the changes of the named files alone; every other change stays
    in the working tree (and in the index, when it was staged), uncommitted.

    ``paths`` are files inside the repository, relative to its root, as
    ``git status`` names them: a changed, deleted or untracked file. A rename
    is two of them, where the file was and where it is now. A folder takes
    what is under it. The denylist and the repository's own .gitignore hold
    here as in ``commit_all``: such a file is left out even when named.
    Raises NothingToCommit when no path is given or none of them differs
    from HEAD.
    """
    wanted: list[str] = []
    for raw in paths or []:
        path = str(raw or "").strip()
        if not path:
            continue
        if "\0" in path or path.startswith("/") or ".." in Path(path).parts:
            raise GitOpsError(f"not a path inside the repository: {path!r}")
        if path not in wanted:
            wanted.append(path)
    if not wanted:
        raise NothingToCommit("nothing to commit — no file was chosen")

    specs = [_literal(p) for p in wanted]
    # The denylist as exclusions beside the chosen paths (":(glob)x" →
    # ":(exclude,glob)x"), so a named secret, or one under a named folder,
    # is neither staged nor listed below.
    denied = [f":(exclude,{pattern[2:]}" for pattern in DENYLIST_PATTERNS]

    # git commits a path it follows straight from the working tree; a file
    # it does not follow yet has to be staged first.
    new = _run(["git", "ls-files", "--others", "--exclude-standard", "-z", "--", *specs, *denied],
               cwd=repo_dir, timeout=10)
    if new.returncode != 0:
        raise GitOpsError(new.stderr.strip() or "git ls-files failed")
    untracked = [name for name in new.stdout.split("\0") if name]
    if untracked:
        add_result = _run(["git", "add", "--", *map(_literal, untracked)], cwd=repo_dir, timeout=COMMIT_TIMEOUT)
        if add_result.returncode != 0:
            raise GitOpsError(add_result.stderr.strip() or "git add failed")

    # Which of the chosen files differ from HEAD, staged or not. Renames are
    # not paired up, so a file moved away is listed as deleted and goes into
    # the commit beside its new place.
    has_head = _run(["git", "rev-parse", "--verify", "--quiet", "HEAD"], cwd=repo_dir, timeout=10)
    base = "HEAD" if has_head.returncode == 0 else EMPTY_TREE
    changed = _run(["git", "diff", base, "--name-only", "--no-renames", "-z", "--", *specs, *denied],
                   cwd=repo_dir, timeout=10)
    if changed.returncode != 0:
        raise GitOpsError(changed.stderr.strip() or "git diff failed")
    files = [name for name in changed.stdout.split("\0") if name]
    if not files:
        raise NothingToCommit("nothing to commit — the chosen files match HEAD (after removing denylisted files)")

    return _commit(repo_dir, message, author=author, only=[_literal(name) for name in files])


def head_sha(repo_dir: Path) -> Optional[str]:
    """The commit the working tree is on."""
    result = _run(["git", "rev-parse", "HEAD"], cwd=repo_dir, timeout=10)
    if result.returncode != 0:
        raise GitOpsError(result.stderr.strip() or "git rev-parse HEAD failed")
    return result.stdout.strip() or None


def unpublished_commits(repo_dir: Path, branch: str) -> int:
    """How many commits of local branch *branch* no remote branch has yet: the
    ones a commit made on this machine alone left waiting for a push. 0 when
    the branch does not exist."""
    result = _run(
        ["git", "rev-list", "--count", f"refs/heads/{branch}", "--not", "--remotes"],
        cwd=repo_dir, timeout=10,
    )
    if result.returncode != 0:
        return 0
    try:
        return int(result.stdout.strip() or 0)
    except ValueError:
        return 0


def remote_default_branch(repo_dir: Path) -> Optional[str]:
    """The remote's default branch as this clone recorded it
    (``refs/remotes/origin/HEAD``), with no call to the remote. None when the
    clone has no such record (a repository made by ``git init``, say)."""
    result = _run(
        ["git", "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
        cwd=repo_dir, timeout=10,
    )
    name = result.stdout.strip() if result.returncode == 0 else ""
    return name.split("/", 1)[1] if "/" in name else (name or None)


def push(repo_dir: Path, branch: str, *, provider: Optional[str] = None, set_upstream: bool = True,
         workspace: Optional[str] = None) -> str:
    """Push *branch* to origin. Never forces — a rejected push surfaces as GitOpsError.

    Auth is the same per-invocation ``http.extraHeader`` injection clone/pull
    use, so no token ever lands in the remote URL, `.git/config`, or a subprocess
    environment variable.
    """
    args = ["git", *_auth_args(provider, workspace), "push"]
    if set_upstream:
        args.append("-u")
    args.extend(["origin", branch])
    result = _run(args, cwd=repo_dir, timeout=PUSH_TIMEOUT)
    if result.returncode != 0:
        raise GitOpsError(result.stderr.strip() or "git push failed")
    return result.stdout + result.stderr


# ── branches: list, switch, merge, fetch ────────────────────────────────────

def _ref_exists(repo_dir: Path, ref: str) -> bool:
    return _run(["git", "rev-parse", "--verify", "--quiet", ref], cwd=repo_dir, timeout=10).returncode == 0


def list_branches(repo_dir: Path) -> list[dict]:
    """The repository's branches, its own first and then the ones it knows
    of its remotes (as the last fetch left them), each list newest first.

    ``{"name", "remote", "sha", "date", "subject", "upstream"}``: a remote
    branch is named with its remote (``origin/main``); ``upstream`` is the
    remote branch a local one follows, ``""`` when it follows none.
    """
    sep = "%1f"     # for-each-ref writes a byte as %xx (git log would want %x1f)
    fmt = sep.join(["%(refname)", "%(objectname:short)", "%(committerdate:iso-strict)",
                    "%(subject)", "%(upstream:short)"])
    result = _run(["git", "for-each-ref", "--sort=-committerdate", f"--format={fmt}",
                   "refs/heads", "refs/remotes"], cwd=repo_dir, timeout=15)
    if result.returncode != 0:
        raise GitOpsError(result.stderr.strip() or "git for-each-ref failed")
    local: list[dict] = []
    remote: list[dict] = []
    for line in result.stdout.splitlines():
        parts = line.split("\x1f")
        if len(parts) != 5:
            continue
        ref, sha, date, subject, upstream = parts
        if ref.startswith("refs/heads/"):
            local.append({"name": ref[len("refs/heads/"):], "remote": False, "sha": sha,
                          "date": date, "subject": subject, "upstream": upstream})
        elif ref.startswith("refs/remotes/") and not ref.endswith("/HEAD"):
            remote.append({"name": ref[len("refs/remotes/"):], "remote": True, "sha": sha,
                           "date": date, "subject": subject, "upstream": ""})
    return local + remote


def checkout(repo_dir: Path, branch: str) -> str:
    """Check out *branch* and return the name of the branch now checked out.

    A branch of the repository's own is switched to. A remote branch
    (``origin/feature``) is switched to as the local branch of that name,
    made to follow it when there is none yet. Changes in the working tree
    come along; when the switch would overwrite one of them git refuses and
    nothing changes.
    """
    name = (branch or "").strip()
    if not name:
        raise GitOpsError("no branch was named")
    if _ref_exists(repo_dir, f"refs/heads/{name}"):
        args = ["git", "checkout", name]
        target = name
    elif _ref_exists(repo_dir, f"refs/remotes/{name}") and "/" in name:
        target = name.split("/", 1)[1]
        if _ref_exists(repo_dir, f"refs/heads/{target}"):
            args = ["git", "checkout", target]
        else:
            args = ["git", "checkout", "--track", name]
    else:
        raise GitOpsError(f"no branch named {name!r} in this repository")
    result = _run(args, cwd=repo_dir, timeout=BRANCH_TIMEOUT)
    if result.returncode != 0:
        raise GitOpsError(result.stderr.strip() or f"could not switch to branch {target!r}")
    return target


def merge(repo_dir: Path, branch: str) -> dict:
    """Merge *branch* (the repository's own, or a remote one such as
    ``origin/main``) into the branch checked out.

    Refused while a file git follows is changed and not committed: a merge
    that has to be undone could not put those changes back for certain. A
    merge that conflicts is undone (``git merge --abort``) and raises
    MergeConflict with the files; nothing is left half merged.

    Returns ``{"into", "merged", "commit", "updated", "fast_forward"}``;
    ``updated`` is False when the branch already held everything.
    """
    name = (branch or "").strip()
    if not name:
        raise GitOpsError("no branch was named")
    if not (_ref_exists(repo_dir, f"refs/heads/{name}") or _ref_exists(repo_dir, f"refs/remotes/{name}")):
        raise GitOpsError(f"no branch named {name!r} in this repository")
    into = current_branch(repo_dir)
    if not into:
        raise GitOpsError("no branch is checked out (detached HEAD): switch to a branch first")
    if name == into:
        raise GitOpsError(f"{name!r} is the branch checked out: there is nothing to merge it into")
    dirty = _run(["git", "status", "--porcelain", "--untracked-files=no"], cwd=repo_dir, timeout=10)
    if dirty.returncode != 0:
        raise GitOpsError(dirty.stderr.strip() or "git status failed")
    if dirty.stdout.strip():
        raise GitOpsError("there are changes that are not committed: commit them first, then merge")

    before = head_sha(repo_dir)
    result = _run(["git", "merge", "--no-edit", name], cwd=repo_dir, timeout=MERGE_TIMEOUT)
    if result.returncode != 0:
        unmerged = _run(["git", "diff", "--name-only", "--diff-filter=U", "-z"], cwd=repo_dir, timeout=10)
        files = [f for f in unmerged.stdout.split("\0") if f] if unmerged.returncode == 0 else []
        # No merge was started when git refused outright; then this is a no-op.
        _run(["git", "merge", "--abort"], cwd=repo_dir, timeout=MERGE_TIMEOUT)
        if files:
            raise MergeConflict(
                f"{name} does not merge into {into} by itself: both branches changed "
                f"{', '.join(files)}. The merge was undone and nothing changed.", files)
        raise GitOpsError(result.stderr.strip() or result.stdout.strip() or "git merge failed")
    after = head_sha(repo_dir)
    parents = _run(["git", "rev-list", "--parents", "-n", "1", "HEAD"], cwd=repo_dir, timeout=10)
    merge_commit = parents.returncode == 0 and len(parents.stdout.split()) > 2
    return {"into": into, "merged": name, "commit": after, "updated": after != before,
            "fast_forward": after != before and not merge_commit}


def fetch(repo_dir: Path, *, provider: Optional[str] = None, workspace: Optional[str] = None) -> str:
    """Bring the remote's branches up to date in this clone (``git fetch
    origin --prune``): no branch of the repository's own and no file changes."""
    result = _run(["git", *_auth_args(provider, workspace), "fetch", "origin", "--prune"],
                  cwd=repo_dir, timeout=FETCH_TIMEOUT)
    if result.returncode != 0:
        raise GitOpsError(result.stderr.strip() or "git fetch failed")
    return result.stdout + result.stderr


def fast_forward(repo_dir: Path, branch: str) -> bool:
    """Move local *branch* up to ``origin/<branch>`` as the last fetch left
    it, when that is a fast forward and the branch is not the one checked
    out (the working tree is never touched). True when the branch moved."""
    if not branch or current_branch(repo_dir) == branch:
        return False
    local, remote = f"refs/heads/{branch}", f"refs/remotes/origin/{branch}"
    if not (_ref_exists(repo_dir, local) and _ref_exists(repo_dir, remote)):
        return False
    before = _run(["git", "rev-parse", local], cwd=repo_dir, timeout=10).stdout.strip()
    # Without a leading "+", git moves the branch only when it is a fast forward.
    moved = _run(["git", "fetch", ".", f"{remote}:{local}"], cwd=repo_dir, timeout=BRANCH_TIMEOUT)
    after = _run(["git", "rev-parse", local], cwd=repo_dir, timeout=10).stdout.strip()
    return moved.returncode == 0 and after != before


# ── a task's own copy of the repository (tasks/branch.py) ───────────────────

# Folders of installed packages and caches: never part of a commit an agent
# makes for a task, also in a repository whose .gitignore forgot them. An
# agent that ran `npm ci` to get its checks going has not written 40,000
# files of the project.
WORK_SKIP_DIRS = ("node_modules", ".venv", "venv", "__pycache__", ".pytest_cache",
                  ".mypy_cache", ".ruff_cache")

_WORK_EXCLUDES = tuple(f":(exclude,glob)**/{name}/**" for name in WORK_SKIP_DIRS) + tuple(
    f":(exclude,{pattern[2:]}" for pattern in DENYLIST_PATTERNS)

# A commit needs somebody's name. The machine's own git identity is used
# when it has one; a hub in a container usually has none.
FALLBACK_IDENTITY = ("Agents Hub", "agents-hub@localhost")


def branch_exists(repo_dir: Path, name: str) -> bool:
    """Whether the repository has a branch of its own named *name*."""
    return bool(name) and _ref_exists(repo_dir, f"refs/heads/{name}")


def branch_sha(repo_dir: Path, name: str) -> str:
    """The commit branch *name* of the repository is on, ``""`` when it has
    no such branch."""
    if not branch_exists(repo_dir, name):
        return ""
    return _run(["git", "rev-parse", f"refs/heads/{name}"], cwd=repo_dir, timeout=10).stdout.strip()


def new_branch(repo_dir: Path, name: str) -> None:
    """Make branch *name* at the commit checked out and switch to it. The
    working tree is not touched, so what is changed in it comes along."""
    result = _run(["git", "checkout", "-b", name], cwd=repo_dir, timeout=BRANCH_TIMEOUT)
    if result.returncode != 0:
        raise GitOpsError(result.stderr.strip() or f"could not make branch {name!r}")


def clone_local(source: Path, dest: Path, *, branch: Optional[str] = None) -> None:
    """A copy of the repository *source* in the new folder *dest*, with a
    ``.git`` of its own (``git clone --local``: the history is shared on
    disk where the file system allows, nothing is fetched from a network).
    *branch* is the branch of *source* to check out; its current one
    otherwise. The copy takes the committed state: what is changed and not
    committed in *source* stays there. The author of *source*'s commits, when
    it names one, is the copy's too."""
    args = ["git", "clone", "--quiet", "--local", "--no-tags"]
    if branch:
        args += ["--branch", branch]
    result = _run([*args, "--", str(source), str(dest)], timeout=CLONE_TIMEOUT)
    if result.returncode != 0:
        raise GitOpsError(result.stderr.strip() or "git clone failed")
    for key in ("user.name", "user.email"):
        value = _run(["git", "config", "--local", key], cwd=source, timeout=10).stdout.strip()
        if value:
            _run(["git", "config", "--local", key, value], cwd=dest, timeout=10)


def take_branch(repo_dir: Path, source: Path, name: str) -> None:
    """Bring branch *name* of the repository *source* (another folder of this
    machine) into *repo_dir* under the same name: its commits, and the
    branch moved up to them. Refused by git when that would not be a fast
    forward.

    The working tree of *repo_dir* is not touched, with one exception: when
    *repo_dir* has this very branch checked out. Git moves no branch under a
    checkout, so the new commits would stay out of the repository while
    somebody looks at the branch there. The checkout is then moved forward
    with the branch (``merge --ff-only``), which git refuses when a file the
    new commits change was edited there; that edit is left as it is."""
    ref = f"refs/heads/{name}"
    if current_branch(repo_dir) == name:
        result = _run(["git", "fetch", "--quiet", "--no-tags", str(source), ref],
                      cwd=repo_dir, timeout=FETCH_TIMEOUT)
        if result.returncode != 0:
            raise GitOpsError(result.stderr.strip() or f"could not take branch {name!r}")
        result = _run(["git", "merge", "--ff-only", "--quiet", "FETCH_HEAD"], cwd=repo_dir, timeout=FETCH_TIMEOUT)
        if result.returncode != 0:
            raise GitOpsError(
                f"the branch {name!r} is checked out in the project's repository and could not be moved "
                f"forward there: {(result.stderr or result.stdout).strip() or 'git refused'}")
        return
    result = _run(["git", "fetch", "--quiet", "--no-tags", str(source), f"{ref}:{ref}"],
                  cwd=repo_dir, timeout=FETCH_TIMEOUT)
    if result.returncode != 0:
        raise GitOpsError(result.stderr.strip() or f"could not take branch {name!r}")


def work_paths(repo_dir: Path) -> list[str]:
    """The files that differ from the last commit, as paths from the
    repository's root: changed, deleted and new ones, each new file by its
    own path. Ignored files, the denylist and WORK_SKIP_DIRS are left out."""
    result = _run(["git", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all",
                   "--", ".", *_WORK_EXCLUDES], cwd=repo_dir, timeout=30)
    if result.returncode != 0:
        raise GitOpsError(result.stderr.strip() or "git status failed")
    return [entry[3:] for entry in result.stdout.split("\0") if len(entry) > 3]


def _identity_args(repo_dir: Path) -> list[str]:
    name = _run(["git", "config", "user.name"], cwd=repo_dir, timeout=10).stdout.strip()
    email = _run(["git", "config", "user.email"], cwd=repo_dir, timeout=10).stdout.strip()
    if name and email:
        return []
    return ["-c", f"user.name={name or FALLBACK_IDENTITY[0]}",
            "-c", f"user.email={email or FALLBACK_IDENTITY[1]}"]


def commit_work(repo_dir: Path, message: str) -> tuple[str, list[str]]:
    """Commit every change of the working tree on the branch checked out,
    and return ``(sha, files)``: the commit and the paths it took.

    Left out, and left as they are in the working tree: the denylist, the
    folders of WORK_SKIP_DIRS and what .gitignore excludes. Raises
    NothingToCommit when that leaves nothing.
    """
    add = _run(["git", "add", "-A", "--", ".", *_WORK_EXCLUDES], cwd=repo_dir, timeout=COMMIT_TIMEOUT)
    if add.returncode != 0:
        raise GitOpsError(add.stderr.strip() or "git add failed")
    held = _denylisted_paths(repo_dir)
    if held:
        # Out of the index again, the file itself untouched. A repository
        # without a commit has no HEAD to reset to.
        specs = [_literal(p) for p in held]
        args = ["git", "reset", "-q", "--", *specs] if _ref_exists(repo_dir, "HEAD") else \
            ["git", "rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", *specs]
        result = _run(args, cwd=repo_dir, timeout=COMMIT_TIMEOUT)
        if result.returncode != 0:
            raise GitOpsError(result.stderr.strip() or "git reset failed")
    staged = _run(["git", "diff", "--cached", "--name-only", "--no-renames", "-z"], cwd=repo_dir, timeout=30)
    if staged.returncode != 0:
        raise GitOpsError(staged.stderr.strip() or "git diff --cached failed")
    files = [name for name in staged.stdout.split("\0") if name]
    if not files:
        raise NothingToCommit("nothing to commit — the working tree matches the last commit")
    result = _run(["git", *_identity_args(repo_dir), "commit", "-q", "-m", message],
                  cwd=repo_dir, timeout=COMMIT_TIMEOUT)
    if result.returncode != 0:
        raise GitOpsError(result.stderr.strip() or "git commit failed")
    return head_sha(repo_dir) or "", files


def diff_since(repo_dir: Path, base: str, *, limit: int = 14000) -> str:
    """The diff of what is checked out against commit *base* (the commits
    made since, not the uncommitted changes), a ``--stat`` first, cut in the
    middle to *limit* characters. Empty when *base* is not a commit here or
    nothing changed."""
    if not base or not _ref_exists(repo_dir, f"{base}^{{commit}}"):
        return ""
    stat = _run(["git", "diff", "--stat", "--no-renames", f"{base}..HEAD"], cwd=repo_dir, timeout=30)
    body = _run(["git", "diff", "--no-renames", "--no-color", "--no-ext-diff", f"{base}..HEAD"],
                cwd=repo_dir, timeout=30)
    if stat.returncode != 0 or body.returncode != 0 or not body.stdout.strip():
        return ""
    text = stat.stdout.rstrip() + "\n\n" + body.stdout.rstrip()
    if len(text) <= limit:
        return text
    head, tail = limit * 2 // 3, limit // 3
    return text[:head] + f"\n\n[... {len(text) - limit} characters of the diff not shown ...]\n\n" + text[-tail:]
