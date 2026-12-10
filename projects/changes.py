"""
What has changed in a project's files since the last commit.

A project whose files are in a git repository has more to show than the
files as they are: which of them an agent or a person changed, added or
removed, and how, line by line. This module reads that from git for the
project's Files tab (``GET /api/projects/{id}/changes`` and
``.../changes/diff``, dashboard/backend/routes/projects/files.py): the
working tree against ``HEAD``, staged or not, with the files git does not
follow yet. It is what ``git status`` and ``git diff HEAD`` say, and nothing
is written.

Where the repository is
-----------------------
The project folder itself when it is a repository (an attached directory),
else the repositories directly inside it (a clone lives in
``<project folder>/<repository name>``, workspace.project_repo_path). A
repository further up, one the workspace folder happens to sit in, is not the
project's and is never read: only a folder that holds its own ``.git`` counts.

Reading a repository an agent can write to
------------------------------------------
The repository's own configuration is not trusted to choose programs: the
file system monitor and the hooks are switched off for every call, and a diff
is made without external diff drivers or text conversion filters.
"""
from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

#: More changed files than this are cut from the list (``truncated``).
MAX_FILES = 2000
#: A diff longer than this is cut (``truncated``); the view is for reading.
MAX_DIFF_BYTES = 400_000
#: A file git does not follow is read to count its lines only up to this size.
_MAX_COUNTED_BYTES = 1_000_000
_TIMEOUT = 20
#: The tree with nothing in it: what a repository without a commit is compared to.
_EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

_GIT = ["git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
        "-c", "core.quotepath=false"]
_DIFF = ["--no-ext-diff", "--no-textconv", "--no-color"]


class ChangesError(Exception):
    """git could not be asked, or refused (a message for the person)."""


def _git(repo: Path, *args: str, ok: Tuple[int, ...] = (0,)) -> bytes:
    try:
        done = subprocess.run([*_GIT, *args], cwd=str(repo), capture_output=True,
                              timeout=_TIMEOUT, check=False)
    except FileNotFoundError as e:
        raise ChangesError("git is not installed on this hub") from e
    except subprocess.TimeoutExpired as e:
        raise ChangesError("git took too long to answer") from e
    if done.returncode not in ok:
        message = done.stderr.decode("utf-8", "replace").strip() or f"git exited with {done.returncode}"
        raise ChangesError(message.splitlines()[-1])
    return done.stdout


def _text(raw: bytes) -> str:
    return raw.decode("utf-8", "replace")


def repositories(folder: Path) -> List[Path]:
    """The repositories of a project folder: the folder itself, else the
    ones directly inside it, by name. Empty when there is none."""
    if not folder.is_dir():
        return []
    if (folder / ".git").exists():
        return [folder]
    found = []
    for child in sorted(folder.iterdir(), key=lambda p: p.name.lower()):
        if child.is_dir() and not child.name.startswith(".") and (child / ".git").exists():
            found.append(child)
    return found


def _base(repo: Path) -> str:
    """What the working tree is compared to: ``HEAD``, or the empty tree in
    a repository that has no commit yet."""
    try:
        _git(repo, "rev-parse", "--verify", "--quiet", "HEAD")
        return "HEAD"
    except ChangesError:
        return _EMPTY_TREE


def _kind(code: str) -> str:
    """One word for git's two letter status of a path."""
    if code == "??":
        return "untracked"
    if "U" in code or code in ("AA", "DD"):
        return "conflicted"
    if "R" in code:
        return "renamed"
    if "D" in code:
        return "deleted"
    if "A" in code or "C" in code:
        return "added"
    return "modified"


def _status(repo: Path, path: Optional[str] = None) -> List[Dict[str, Any]]:
    """``git status`` as a list of ``{path, status, old_path}``, the paths
    inside the repository."""
    args = ["status", "--porcelain=v1", "-z", "--untracked-files=all"]
    if path is not None:
        args += ["--", path]
    fields = _text(_git(repo, *args)).split("\0")
    entries: List[Dict[str, Any]] = []
    i = 0
    while i < len(fields):
        field = fields[i]
        i += 1
        if len(field) < 4:
            continue
        code, name = field[:2], field[3:]
        entry: Dict[str, Any] = {"path": name, "status": _kind(code), "old_path": None}
        # A rename or a copy names where it came from in the next field.
        if "R" in code or "C" in code:
            if i < len(fields):
                entry["old_path"] = fields[i]
                i += 1
        entries.append(entry)
    return entries


def _counts(repo: Path, base: str) -> Dict[str, Tuple[Optional[int], Optional[int]]]:
    """Lines added and removed for each path git follows, by its path now;
    ``(None, None)`` for a file git treats as binary."""
    raw = _text(_git(repo, "diff", base, "--numstat", "-z", "-M", *_DIFF))
    fields = raw.split("\0")
    counts: Dict[str, Tuple[Optional[int], Optional[int]]] = {}
    i = 0
    while i < len(fields):
        parts = fields[i].split("\t")
        i += 1
        if len(parts) != 3:
            continue
        added, removed, name = parts
        if not name:
            # A rename: the old and the new path follow as fields of their own.
            if i + 1 >= len(fields):
                break
            name = fields[i + 1]
            i += 2
        counts[name] = (None, None) if added == "-" else (int(added), int(removed))
    return counts


def _untracked_lines(path: Path) -> Tuple[Optional[int], bool]:
    """The line count of a file git does not follow, and whether it is
    binary (not counted). ``None`` for a file too large to read for this."""
    try:
        if path.stat().st_size > _MAX_COUNTED_BYTES:
            return None, False
        data = path.read_bytes()
    except OSError:
        return None, False
    if b"\0" in data[:8000]:
        return None, True
    if not data:
        return 0, False
    return data.count(b"\n") + (0 if data.endswith(b"\n") else 1), False


def _branch(repo: Path) -> str:
    try:
        return _text(_git(repo, "branch", "--show-current")).strip()
    except ChangesError:
        return ""


def _prefix(folder: Path, repo: Path) -> str:
    """The repository's path inside the project folder ('' for the folder itself)."""
    return "" if repo == folder else repo.relative_to(folder).as_posix()


def changes(folder: Path) -> Dict[str, Any]:
    """Every file of the project's repositories that differs from the last
    commit, by the path the Files tab shows.

    ``{"repositories": [{path, branch, error}], "files": [{path, repository,
    status, old_path, additions, deletions, binary}], "truncated"}``;
    ``repositories`` empty for a project with no repository. A repository git
    cannot read carries its ``error`` and adds no files.
    """
    folder = folder.resolve()
    repos: List[Dict[str, Any]] = []
    files: List[Dict[str, Any]] = []
    truncated = False
    for repo in repositories(folder):
        prefix = _prefix(folder, repo)
        shown = (lambda name, prefix=prefix: f"{prefix}/{name}" if prefix else name)
        try:
            entries = _status(repo)
            counts = _counts(repo, _base(repo)) if entries else {}
        except ChangesError as e:
            repos.append({"path": prefix, "branch": "", "error": str(e)})
            continue
        repos.append({"path": prefix, "branch": _branch(repo), "error": None})
        for entry in entries:
            if len(files) >= MAX_FILES:
                truncated = True
                break
            binary = False
            if entry["status"] == "untracked":
                added, binary = _untracked_lines(repo / entry["path"])
                removed: Optional[int] = None if added is None else 0
            else:
                added, removed = counts.get(entry["path"], (0, 0))
                binary = added is None
            files.append({
                "path": shown(entry["path"]),
                "repository": prefix,
                "status": entry["status"],
                "old_path": shown(entry["old_path"]) if entry["old_path"] else None,
                "additions": added,
                "deletions": removed,
                "binary": binary,
            })
    return {"repositories": repos, "files": files, "truncated": truncated}


def _owner(folder: Path, path: str) -> Tuple[Path, str]:
    """The repository that holds ``path`` (as the Files tab shows it) and the
    path inside it. ``LookupError`` when no repository of the project does,
    ``ValueError`` when the path leaves the project folder."""
    target = (folder / path.strip().strip("/")).resolve()
    if target != folder and folder not in target.parents:
        raise ValueError("Path outside project folder")
    for repo in repositories(folder):
        if repo == target or repo in target.parents:
            return repo, target.relative_to(repo).as_posix()
    raise LookupError("The file is not in a repository of this project")


def file_diff(folder: Path, path: str) -> Dict[str, Any]:
    """How one file differs from the last commit, as a unified diff.

    ``{path, status, old_path, diff, binary, truncated}``; ``status`` is
    ``unchanged`` with an empty diff for a file that does not differ. A file
    git does not follow yet is shown whole, as added.
    """
    folder = folder.resolve()
    repo, inner = _owner(folder, path)
    prefix = _prefix(folder, repo)
    entries = [e for e in _status(repo, inner) if e["path"] == inner]
    if not entries:
        return {"path": path, "status": "unchanged", "old_path": None,
                "diff": "", "binary": False, "truncated": False}
    entry = entries[0]
    if entry["status"] == "untracked":
        # No commit holds it: compared with nothing. git answers 1 when the
        # two differ, which they always do here.
        raw = _git(repo, "diff", "--no-index", *_DIFF, "--", "/dev/null", inner, ok=(0, 1))
    else:
        names = [inner] + ([entry["old_path"]] if entry["old_path"] else [])
        raw = _git(repo, "diff", _base(repo), "-M", *_DIFF, "--", *names)
    truncated = len(raw) > MAX_DIFF_BYTES
    text = _text(raw[:MAX_DIFF_BYTES])
    old = entry["old_path"]
    return {
        "path": path,
        "status": entry["status"],
        "old_path": (f"{prefix}/{old}" if prefix else old) if old else None,
        "diff": text,
        "binary": "\nBinary files " in f"\n{text}" or "\nGIT binary patch" in text,
        "truncated": truncated,
    }


__all__ = ["ChangesError", "MAX_DIFF_BYTES", "MAX_FILES", "changes", "file_diff", "repositories"]
