"""
Filesystem operations tools.

Provides file reading, writing, listing, and searching capabilities.
These tools are workspace-aware and respect configuration limits.
"""
from __future__ import annotations

import logging
import fnmatch
import io
import re
from pathlib import Path
from typing import Iterable, List, Dict, Any, Optional

# Centralized settings for sandbox and limits
from common.config import get_swe_config

log = logging.getLogger(__name__)


def _workspace_root(workspace: Optional[Path] = None) -> Path:
    """Get the workspace root path."""
    if workspace:
        return workspace.resolve()
    if get_swe_config().workspace_root is not None:
        return get_swe_config().workspace_root
    from common.paths import WORKSPACES_ROOT
    # Tools built without an operating path would otherwise root at the folder
    # of every workspace. Inside a run they root at the run's own workspace
    # (common/workspace_scope.py); the service's own agents, and a call made
    # outside any agent's run (the CLI), keep the whole root. A run is told
    # apart by its agent, not by the workspace the UI last had selected.
    from common.workspace_scope import current_agent, current_workspace, is_service_wide
    agent = current_agent()
    ws = current_workspace() if agent else None
    if ws and not is_service_wide(agent):
        return (WORKSPACES_ROOT / ws).resolve()
    return WORKSPACES_ROOT.resolve()


def _resolve_within_workspace(path: str, workspace: Optional[Path] = None) -> Path:
    """Resolve a user-provided path to an absolute path inside workspace.
    
    Raises ValueError if the resolved path escapes the workspace.
    """
    root = _workspace_root(workspace)
    p = Path(path)
    abs_path = (root / p).resolve() if not p.is_absolute() else p.resolve()
    try:
        abs_path.relative_to(root)
    except ValueError:
        raise ValueError(f"Path escapes workspace: {path}")
    return abs_path


def _resolve_for_write(path: str, workspace: Optional[Path] = None) -> Path:
    """``_resolve_within_workspace`` for a path about to be written, moved
    or deleted: refused inside a repository's ``.git`` folder.

    What is in there is not the project's files but git's own: its hooks and
    its config name programs, and the hub runs git in that repository as
    itself, on its host. A file tool has no reason to write there (git does),
    and one that could would let an agent choose what the hub runs.
    """
    abs_path = _resolve_within_workspace(path, workspace=workspace)
    if ".git" in abs_path.relative_to(_workspace_root(workspace)).parts:
        raise PermissionError(
            f"Path is inside a repository's .git folder, which the file tools do not write: {path}")
    return abs_path


escape_re = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


def _rel(path: Path, workspace: Optional[Path] = None) -> str:
    """Return workspace-relative posix path string for a resolved path."""
    root = _workspace_root(workspace)
    try:
        return str(path.relative_to(root).as_posix())
    except ValueError:
        return path.as_posix()


def _is_binary(sample: bytes) -> bool:
    """Heuristic: detect NUL or decoding issues in a sample of bytes."""
    if b"\x00" in sample:
        return True
    try:
        sample.decode("utf-8")
        return False
    except UnicodeDecodeError:
        return True


def _is_pdf(abs_path: Path, sample: bytes) -> bool:
    """Detect a PDF by extension or the %PDF magic header."""
    return abs_path.suffix.lower() == ".pdf" or sample[:5] == b"%PDF-"


def _extract_pdf_text(content_bytes: bytes, rel: str) -> str:
    """Extract text from a PDF's bytes into a plain-text string.

    Raises ValueError with an actionable message if pypdf is unavailable or
    the file cannot be parsed.
    """
    try:
        from pypdf import PdfReader
    except Exception as e:  # pragma: no cover - import guard
        raise ValueError(
            f"Cannot read PDF '{rel}': the 'pypdf' package is not available in this "
            f"runtime. If agents run in Docker, rebuild the agent image "
            f"(docker build -t agents-hub/base:latest --target agents .) so the "
            f"updated requirements-agents.txt is installed."
        ) from e

    try:
        reader = PdfReader(io.BytesIO(content_bytes))
    except Exception as e:
        raise ValueError(f"Failed to parse PDF: {rel} ({e})") from e

    pages = []
    has_text = False
    for i, page in enumerate(reader.pages):
        try:
            text = (page.extract_text() or "").strip()
        except Exception:  # noqa: BLE001 - a page the PDF library cannot extract counts as empty
            log.debug("pdf page text extraction failed", exc_info=True)
            text = ""
        if text:
            has_text = True
        pages.append(f"--- Page {i + 1} ---\n{text}")

    if not has_text:
        return f"[PDF {rel} contains no extractable text (it may be scanned/image-only).]"
    return "\n\n".join(pages).strip()


def read_file(path: str, workspace: Optional[Path] = None, config: Optional[Any] = None) -> str:
    """Read a text file from the workspace respecting config limits.

    PDF files are detected and their text content is extracted instead of
    being rejected as binary.
    """
    cfg = config or get_swe_config()
    abs_path = _resolve_within_workspace(path, workspace=workspace)
    if not abs_path.is_file():
        raise FileNotFoundError(f"File not found: {_rel(abs_path, workspace=workspace)}")

    try:
        size = abs_path.stat().st_size
    except OSError:
        size = None
    if size is not None and size > int(cfg.max_read_bytes):
        raise ValueError(f"File too large to read (>{cfg.max_read_bytes} bytes): {_rel(abs_path, workspace=workspace)}")

    content_bytes = abs_path.read_bytes()
    rel = _rel(abs_path, workspace=workspace)

    if _is_pdf(abs_path, content_bytes[:5]):
        return _extract_pdf_text(content_bytes, rel)

    if _is_binary(content_bytes[: int(cfg.binary_threshold)]):
        raise ValueError(f"Binary or non-UTF8 file: {rel}")

    return content_bytes.decode("utf-8")


def write_file(path: str, content: str, create_dirs: bool = True, workspace: Optional[Path] = None) -> str:
    """Write UTF-8 text to a file in the workspace.
    
    Returns workspace-relative path to the written file.
    """
    abs_path = _resolve_for_write(path, workspace=workspace)
    if create_dirs:
        abs_path.parent.mkdir(parents=True, exist_ok=True)
    
    tmp_path: Optional[Path] = None
    try:
        tmp_dir = abs_path.parent
        tmp_dir.mkdir(parents=True, exist_ok=True)
        import tempfile
        import os as _os
        fd, tmp_name = tempfile.mkstemp(prefix=".tmp_write_", dir=str(tmp_dir))
        _os.close(fd)
        tmp_path = Path(tmp_name)
        tmp_path.write_text(content, encoding="utf-8")
        _os.replace(tmp_path, abs_path)
    finally:
        if tmp_path is not None and tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                log.debug("write_file: best-effort step failed", exc_info=True)
    return _rel(abs_path, workspace=workspace)


def delete_file(path: str, workspace: Optional[Path] = None, config: Optional[Any] = None) -> str:
    """Delete a file from the workspace.

    Only regular files are deleted. Directories must be removed through a
    more explicit workflow, and deletion can be disabled via config.

    Returns workspace-relative path to the deleted file.
    """
    cfg = config or get_swe_config()
    if not bool(getattr(cfg, "allow_delete", False)):
        raise PermissionError("Deletion operations are disabled by configuration (allow_delete=False)")

    abs_path = _resolve_for_write(path, workspace=workspace)
    rel = _rel(abs_path, workspace=workspace)
    if not abs_path.exists():
        raise FileNotFoundError(f"File not found: {rel}")
    if not abs_path.is_file():
        raise ValueError(f"Path is not a file: {rel}")

    abs_path.unlink()
    return rel


def _is_ignored(rel_posix: str, ignore: Iterable[str]) -> bool:
    """Check whether a relative posix path should be ignored."""
    parts = rel_posix.split("/")
    ig_set = set(ignore)
    if any(p in ig_set for p in parts):
        return True
    for pat in ignore:
        if fnmatch.fnmatch(rel_posix, pat):
            return True
        if rel_posix.startswith(pat.rstrip("/") + "/"):
            return True
    return False


def _expand_braces(glob: str) -> List[str]:
    """``**/*.{py,md}`` -> ``**/*.py``, ``**/*.md``.

    pathlib's glob has no brace alternatives: it reads the braces as plain
    characters, so such a glob used to match nothing and a search over it
    answered "no results" for a tree full of them. Only braces that hold a
    comma are alternatives; the innermost group is expanded first.
    """
    m = re.search(r"\{([^{}]*,[^{}]*)\}", glob)
    if not m:
        return [glob]
    out: List[str] = []
    for alt in m.group(1).split(","):
        for g in _expand_braces(glob[:m.start()] + alt + glob[m.end():]):
            if g not in out:
                out.append(g)
    return out


def list_entries(glob: str = "**/*", ignore: Iterable[str] | None = None, workspace: Optional[Path] = None,
                 config: Optional[Any] = None) -> tuple[List[str], List[str]]:
    """What a glob matches in the workspace, ignored paths left out, as
    ``(files, folders)``: workspace-relative posix paths, sorted."""
    cfg = config or get_swe_config()
    if ignore is None:
        ignore = cfg.ignore_globs

    root = _workspace_root(workspace)

    try:
        gpath = Path(glob)
        if gpath.is_absolute():
            try:
                glob_rel = str(gpath.resolve().relative_to(root).as_posix())
            except (ValueError, OSError):
                return [], []
        else:
            glob_rel = glob
    except (ValueError, OSError):
        glob_rel = glob

    files: set[str] = set()
    dirs: set[str] = set()
    for one in _expand_braces(glob_rel):
        for p in root.glob(one):
            try:
                rp = _rel(p.resolve(), workspace=workspace)
            except (OSError, ValueError, RuntimeError):
                continue
            if rp in ("", ".") or _is_ignored(rp, ignore):
                continue
            if p.is_file():
                files.add(rp)
            elif p.is_dir():
                dirs.add(rp)
    return sorted(files), sorted(dirs)


def list_files(glob: str = "**/*", ignore: Iterable[str] | None = None, workspace: Optional[Path] = None, config: Optional[Any] = None) -> List[str]:
    """List files in the workspace matching a glob, excluding ignored paths.
    Files only: :func:`list_entries` also gives the folders the glob matches."""
    return list_entries(glob, ignore=ignore, workspace=workspace, config=config)[0]


def search_in_files(pattern: str, files: Iterable[str], workspace: Optional[Path] = None,
                    config: Optional[Any] = None) -> List[Dict[str, Any]]:
    """Search for a regex pattern in the given files (workspace-relative
    paths). Files that are too large, binary or not UTF-8 are skipped."""
    cfg = config or get_swe_config()
    regex = re.compile(pattern)
    results: List[Dict[str, Any]] = []
    for rel in files:
        abs_path = _resolve_within_workspace(rel, workspace=workspace)
        try:
            st = abs_path.stat()
            if st.st_size > int(cfg.max_read_bytes):
                continue
        except OSError:
            log.debug("search_text: best-effort step failed", exc_info=True)
        try:
            sample = abs_path.read_bytes()[: int(cfg.binary_threshold)]
        except OSError:
            continue
        if _is_binary(sample):
            continue
        try:
            with io.open(abs_path, "r", encoding="utf-8", errors="strict") as fh:
                for idx, line in enumerate(fh, start=1):
                    if regex.search(line):
                        results.append({
                            "path": rel,
                            "line": idx,
                            "match": line.rstrip("\n\r"),
                        })
        except UnicodeDecodeError:
            continue
    return results


def search_text(pattern: str, file_glob: str, workspace: Optional[Path] = None, config: Optional[Any] = None) -> List[Dict[str, Any]]:
    """Search for a regex pattern across files matched by file_glob."""
    cfg = config or get_swe_config()
    return search_in_files(pattern, list_files(file_glob, workspace=workspace, config=cfg),
                           workspace=workspace, config=cfg)


__all__ = [
    "read_file",
    "write_file",
    "delete_file",
    "list_entries",
    "list_files",
    "search_in_files",
    "search_text",
]
