"""Project files, spec extraction from code and the task list."""
from ._common import (require_project_visible, _project_root_path, _task_to_dict,
    package, store)
import asyncio
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import List, NamedTuple, Optional, Tuple

from fastapi import Depends, APIRouter, File, Form, HTTPException, UploadFile

from tasks import service as tasks_service
from workspace import get_workspace_folder, project_folder_name, project_repo_path
import logging

log = logging.getLogger(__name__)


# Every route naming {project_id} keeps to the projects the caller can see.
router = APIRouter(prefix="/api/projects", tags=["projects"],
                   dependencies=[Depends(require_project_visible)])

# ─────────────────────────── FILES ────────────────────────────

def _skip_dir(name: str) -> bool:
    """Folders the file list never enters: hidden ones, dependencies and
    build output, the same ones the workspace's file index skips, and saved
    tool outputs (agents/tool_spill.py), which the run page links by id."""
    from agents.tool_spill import SPILL_DIR
    from files.service import INDEX_SKIP_DIRS

    return name.startswith(".") or name in INDEX_SKIP_DIRS or name == SPILL_DIR


_MAX_LISTED_FILES = 5000
#: A PDF is read whole to extract its text; anything else is cut at the
#: preview length (files.service.preview_path).
_MAX_PDF_PREVIEW_BYTES = 20 * 1024 * 1024
# Types a browser would run as this origin: served as plain text, like the
# workspace files are (routes/files.py).
_ACTIVE_TYPES = frozenset({
    "text/html", "application/xhtml+xml", "image/svg+xml", "text/xml", "application/xml",
    "text/javascript", "application/javascript", "application/x-javascript",
    "application/ecmascript", "text/ecmascript",
})


class _Place(NamedTuple):
    """A path the Files tab names, resolved: the folder it is under (the
    project folder), the file or folder itself,
    the path as the tab shows it, and the path inside the workspace, which the
    file registry (files/service.py) keys on."""
    root: Path
    target: Path
    rel: str
    in_ws: str


def _roots(project) -> Optional[List[Tuple[str, Path, str]]]:
    """The folder the Files tab shows, as a one entry list of (name in the
    tab, folder, path in the workspace): the project folder, at the top,
    whether or not it exists yet. None when the workspace is gone.

    The project's repository is inside it, in a folder named after the
    repository (workspace.project_repo_path), so it needs no entry of its
    own here; one that an older version left beside the project folder is
    moved in at startup (projects/git_service.py move_repos_into_projects)."""
    ws = get_workspace_folder(project.workspace)
    if ws is None:
        return None
    folder = project_folder_name(project.name)
    return [("", (ws / folder).resolve(), folder)]


def _locate(project, rel: str) -> _Place:
    """Where ``rel``, a path as the Files tab names it, is. ``LookupError``
    when the workspace is gone, ``ValueError`` when the path leaves the
    folder it is under."""
    roots = _roots(project)
    if roots is None:
        raise LookupError("Project folder not found")
    rel = rel.strip().strip("/")
    for name, base, in_ws_base in roots:
        if name and not (rel == name or rel.startswith(name + "/")):
            continue
        target = (base / (rel[len(name):].strip("/") if name else rel)).resolve()
        if target != base and base not in target.parents:
            raise ValueError("Path outside project folder")
        inner = "" if target == base else target.relative_to(base).as_posix()
        return _Place(base, target,
                      "/".join(p for p in (name, inner) if p),
                      "/".join(p for p in (in_ws_base, inner) if p))
    raise LookupError("Project folder not found")  # unreachable: the project folder takes the rest


def _shown_path(roots: List[Tuple[str, Path, str]], in_ws: str) -> Optional[str]:
    """The path the Files tab shows for ``in_ws``, a path in the workspace;
    None when it is not in the project folder."""
    for name, _base, in_ws_base in roots:
        if not in_ws.startswith(in_ws_base + "/"):
            continue
        inner = in_ws[len(in_ws_base) + 1:]
        return f"{name}/{inner}" if name else inner
    return None


def _walk(base: Path, prefix: str, files: List[str]) -> bool:
    """Add the files under ``base`` to ``files``, named ``prefix/...``:
    hidden entries and dependency or build folders left out. True when the
    list reached its limit."""
    import os

    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = sorted(d for d in dirnames if not _skip_dir(d))
        for name in sorted(filenames):
            if name.startswith("."):
                continue
            if len(files) >= _MAX_LISTED_FILES:
                return True
            rel = (Path(dirpath) / name).relative_to(base).as_posix()
            files.append(f"{prefix}/{rel}" if prefix else rel)
    return False


@router.get("/{project_id}/files")
async def list_project_files(project_id: str):
    """List the files inside the project's subfolder, its repository's among
    them: hidden entries and dependency or build folders (node_modules, venv,
    dist...) left out, at most 5000. ``truncated`` says the list was cut."""
    project = store().get(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    roots = _roots(project)
    if roots is None:
        return {"files": [], "truncated": False}
    files: List[str] = []
    truncated = False
    try:
        for name, base, _in_ws in roots:
            if base.is_dir() and _walk(base, name, files):
                truncated = True
                break
    except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
        raise HTTPException(status_code=500, detail=str(e))
    from files import service as files_service
    listed = set(files)
    ids = {}
    for in_ws, fid in files_service.folder_ids(project.workspace).items():
        shown = _shown_path(roots, in_ws)
        if shown is not None and shown in listed:
            ids[shown] = fid
    return {"files": sorted(files), "truncated": truncated, "ids": ids}


def _project_folder(project_id: str) -> Optional[Path]:
    """The project's folder, or None when its workspace is gone; 404 for no
    such project."""
    project = store().get(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    roots = _roots(project)
    return roots[0][1] if roots else None


@router.get("/{project_id}/changes")
async def list_project_changes(project_id: str):
    """The files of the project's repository that differ from its last
    commit (changed, added, deleted, renamed, not followed by git yet), with
    the lines added and removed in each: the Files tab's Changes view
    (projects/changes.py). ``repositories`` is empty for a project whose
    files are in no repository, and the tab then shows no such view."""
    from projects import changes

    folder = _project_folder(project_id)
    if folder is None:
        return {"repositories": [], "files": [], "truncated": False}
    result = await asyncio.to_thread(changes.changes, folder)
    # Which of them is the project's own repository: the one a commit or a
    # publish from the page acts on (projects/git_service.py). A folder may
    # hold other clones beside it, which are shown and left alone.
    own = None
    project = store().get(project_id)
    ws_folder = get_workspace_folder(project.workspace) if project else None
    if ws_folder is not None:
        try:
            own = (ws_folder / project_repo_path(project, ws_folder=ws_folder)).resolve()
        except (OSError, ValueError):
            own = None
    for repo in result.get("repositories") or []:
        try:
            repo["primary"] = own is not None and (folder / (repo.get("path") or "")).resolve() == own
        except (OSError, ValueError):
            repo["primary"] = False
        if repo["primary"] and repo.get("branch"):
            # Commits of the checked-out branch no remote has yet: what a
            # commit made on this machine alone left to push.
            from connectors.git import git_ops
            repo["unpublished"] = await asyncio.to_thread(git_ops.unpublished_commits, own, repo["branch"])
    return result


@router.get("/{project_id}/changes/diff")
async def get_project_file_diff(project_id: str, path: str):
    """How one file differs from the repository's last commit, as a unified
    diff; a file git does not follow yet is shown whole, as added."""
    from projects import changes

    folder = _project_folder(project_id)
    if folder is None:
        raise HTTPException(status_code=404, detail="Project folder not found")
    try:
        return await asyncio.to_thread(changes.file_diff, folder, path)
    except ValueError as e:
        raise HTTPException(status_code=403, detail=str(e))
    except LookupError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except changes.ChangesError as e:
        raise HTTPException(status_code=500, detail=str(e))


def _project_file(project_id: str, path: Optional[str], file_id: Optional[str] = None) -> _Place:
    """The file a route names in the Files tab, or an HTTP error: by
    ``file_id`` (files/service.py, what a link carries), or by ``path`` for
    old links and files the registry does not follow."""
    project = store().get(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    roots = _roots(project)
    if roots is None:
        raise HTTPException(status_code=404, detail="Project folder not found")
    rel = (path or "").strip()
    fid = (file_id or "").strip()
    if fid:
        from files import service as files_service
        in_ws = files_service.folder_path_of(fid, project.workspace) or ""
        shown = _shown_path(roots, in_ws) if in_ws else None
        if shown is None:
            raise HTTPException(status_code=404, detail="File not found")
        rel = shown
    if not rel:
        raise HTTPException(status_code=400, detail="Query parameter 'file_id' or 'path' is required")
    try:
        place = _locate(project, rel)
    except LookupError:
        raise HTTPException(status_code=404, detail="Project folder not found")
    except ValueError:
        raise HTTPException(status_code=403, detail="Path outside project folder")
    if not place.target.is_file():
        raise HTTPException(status_code=404, detail="File not found")
    return place


@router.get("/{project_id}/file-id")
async def get_project_file_id(project_id: str, path: str):
    """The file id of a project file, registering the file when nothing wrote
    it through the registry yet, so the page can put the id in its address."""
    from files import service as files_service

    place = _project_file(project_id, path)
    project = store().get(project_id)
    try:
        record = files_service.ensure_folder_record(project.workspace, place.in_ws)
    except files_service.FileError as exc:
        raise HTTPException(status_code=exc.status, detail=str(exc))
    return {"file_id": record["file_id"], "path": place.rel}


@router.get("/{project_id}/file-content")
async def get_project_file_content(project_id: str, path: Optional[str] = None, file_id: Optional[str] = None):
    """A file of the project folder for preview, read the way workspace files
    are (files.service.preview_path): ``kind`` is ``text``, ``pdf`` (its
    text extracted) or ``binary`` (``content`` null); ``mime_type`` lets the
    page render an image, a PDF or an HTML page from ``file-raw``."""
    from files.service import preview_path

    place = _project_file(project_id, path, file_id)
    target = place.target
    size = target.stat().st_size
    if target.suffix.lower() == ".pdf" and size > _MAX_PDF_PREVIEW_BYTES:
        raise HTTPException(status_code=413, detail=(
            f"PDF is too large to extract its text ({size} bytes). "
            f"Limit is {_MAX_PDF_PREVIEW_BYTES} bytes."))
    try:
        preview = await asyncio.to_thread(preview_path, target, max_chars=package()._PREVIEW_CHARS)
    except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
        raise HTTPException(status_code=500, detail=str(e))
    return {"path": place.rel, "size": size, "content": preview["text"], "kind": preview["kind"],
            "mime_type": preview["mime_type"], "truncated": preview["truncated"]}


@router.post("/{project_id}/files/upload")
async def upload_project_file(project_id: str, file: UploadFile = File(...), path: Optional[str] = Form("")):
    """Upload a file into the project's folder, optionally under ``path``, a
    folder relative to it; the way a workspace upload is
    (routes/workspaces.py), the file registered so a link can name it by id.
    Path traversal is refused."""
    from files import service as files_service

    project = store().get(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    filename = Path(file.filename or "").name
    if not filename:
        raise HTTPException(status_code=400, detail="A valid filename is required")
    rel_dir = (path or "").strip().strip("/")
    try:
        place = _locate(project, f"{rel_dir}/{filename}" if rel_dir else filename)
    except LookupError:
        raise HTTPException(status_code=404, detail="Project folder not found")
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid file path")
    dest = place.target
    try:
        dest.parent.mkdir(parents=True, exist_ok=True)
        content = await file.read()
        dest.write_bytes(content)
    except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
        raise HTTPException(status_code=500, detail=str(e))
    file_id = None
    try:
        if files_service.is_indexable(place.in_ws):
            file_id = files_service.register_path(project.workspace, place.in_ws, source="upload")["file_id"]
    except files_service.FileError:
        pass  # over a limit or under a skipped folder: the file is there, without an id
    return {"path": place.rel, "size": len(content), "file_id": file_id}


@router.delete("/{project_id}/files")
async def delete_project_file(project_id: str, path: Optional[str] = None, file_id: Optional[str] = None):
    """Delete one file of the project's folder (by ``file_id`` or ``path``)
    or one of its folders with everything in it (by ``path``), the way a
    workspace's are (routes/workspaces.py); never the project folder itself,
    nor the folder of the project's repository inside it (a file or a folder
    in the repository can go; the checkout as a whole cannot, from here).
    The registry records of what went are tombstoned, so a link to it
    answers 404."""
    import shutil
    from files import service as files_service

    rel_dir = (path or "").strip().strip("/")
    project = store().get(project_id)
    if project is not None and not (file_id or "").strip() and (path or "").strip():
        try:
            place = _locate(project, rel_dir)
        except LookupError:
            place = None
        except ValueError:
            raise HTTPException(status_code=403, detail="Path outside project folder")
        if place is not None and place.target == place.root:
            raise HTTPException(status_code=400, detail="The project folder itself cannot be deleted")
        if place is not None and place.in_ws == project_repo_path(project, ws_folder=place.root.parent) and place.target.is_dir():
            raise HTTPException(status_code=400,
                                detail="The project's repository cannot be deleted from here")
        if place is not None and place.target.is_dir():
            try:
                shutil.rmtree(place.target)
            except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
                raise HTTPException(status_code=500, detail=str(e))
            try:
                files_service.unregister_tree(project.workspace, place.in_ws)
            except files_service.FileError:
                pass  # a folder the registry never followed has no records to tombstone
            return {"deleted": True, "path": place.rel, "type": "directory"}

    place = _project_file(project_id, path, file_id)
    project = store().get(project_id)
    try:
        place.target.unlink()
    except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
        raise HTTPException(status_code=500, detail=str(e))
    try:
        files_service.unregister_path(project.workspace, place.in_ws)
    except files_service.FileError:
        pass  # a path the registry never follows has no record to tombstone
    return {"deleted": True, "path": place.rel, "type": "file"}


@router.get("/{project_id}/file-raw")
async def get_project_file_raw(project_id: str, path: Optional[str] = None, file_id: Optional[str] = None):
    """The bytes of a project file, for an image, a PDF or an HTML page shown
    in the browser. Types that would run as this origin come back as plain
    text with a sandbox policy; the page renders HTML from a blob in a
    sandboxed frame instead."""
    from urllib.parse import quote

    from fastapi.responses import FileResponse
    from files.service import guess_mime

    target = _project_file(project_id, path, file_id).target
    mime = guess_mime(target.name)
    if mime in _ACTIVE_TYPES:
        mime = "text/plain; charset=utf-8"
    ascii_name = target.name.encode("ascii", "replace").decode("ascii").replace('"', "_").replace("?", "_")
    return FileResponse(
        str(target),
        media_type=mime,
        headers={
            "Content-Disposition": f"inline; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(target.name)}",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox; default-src 'none'",
            "Cache-Control": "private, max-age=0",
        },
    )


# ─────────────────────────── SPEC FROM CODE ────────────────────────────

_EXTRACT_SCRIPT = """
import sys, json, os, importlib
sys.path.insert(0, os.getcwd())

spec = None
for mod_name in ["main", "app", "api", "server", "application", "backend"]:
    try:
        mod = importlib.import_module(mod_name)
    except Exception:
        continue
    for attr in ["app", "application", "api"]:
        obj = getattr(mod, attr, None)
        if obj is None:
            continue
        if hasattr(obj, "openapi"):
            try:
                spec = obj.openapi()
                break
            except Exception:
                pass
    if spec:
        break
    # factory pattern
    factory = getattr(mod, "create_app", None)
    if callable(factory):
        try:
            obj = factory()
            if hasattr(obj, "openapi"):
                spec = obj.openapi()
                break
        except Exception:
            pass

print(json.dumps(spec) if spec else "null")
"""


def _detect_port_from_source(root: Path) -> Optional[int]:
    """Scan source files for uvicorn/gunicorn port hints."""
    patterns = [
        re.compile(r'uvicorn\.run\([^)]*port\s*=\s*(\d+)'),
        re.compile(r'port\s*=\s*int\s*\(\s*os\.(?:getenv|environ\.get)\s*\([^)]+\)\s*\w*\s*(\d{4,5})'),
        re.compile(r'PORT\s*=\s*(\d{4,5})'),
        re.compile(r'--port[=\s]+(\d{4,5})'),
    ]
    for py_file in list(root.rglob("*.py"))[:40]:
        try:
            text = py_file.read_text(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001 - one unreadable entry must not stop the rest of the listing
            log.debug("_detect_port_from_source: falling back after a failure", exc_info=True)
            continue
        for pat in patterns:
            m = pat.search(text)
            if m:
                try:
                    return int(m.group(1))
                except ValueError:
                    pass
    return None


@router.get("/{project_id}/spec-from-code")
async def get_spec_from_code(project_id: str):
    """Extract OpenAPI spec from project source code (no running server needed)."""
    project = store().get(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")

    root = _project_root_path(project)
    if root is None:
        raise HTTPException(status_code=404, detail="Project folder not found")

    # Strategy 1: look for exported spec files
    for spec_file in ["openapi.json", "swagger.json", "api-docs.json", "api-spec.json"]:
        candidate = root / spec_file
        if candidate.is_file():
            try:
                spec = json.loads(candidate.read_text(encoding="utf-8"))
                detected_port = _detect_port_from_source(root)
                return {"spec": spec, "source": spec_file, "detected_port": detected_port}
            except Exception:  # noqa: BLE001 - best-effort step, the request goes on without it
                log.debug("get_spec_from_code: best-effort step failed", exc_info=True)

    # Strategy 2: dynamic import via subprocess
    python_exec = sys.executable
    for venv_dir in ["venv", ".venv", "env"]:
        venv_python = root / venv_dir / "bin" / "python"
        if venv_python.exists():
            python_exec = str(venv_python)
            break

    result = None
    try:
        result = await asyncio.to_thread(
            subprocess.run,
            [python_exec, "-c", _EXTRACT_SCRIPT],
            cwd=str(root),
            capture_output=True,
            text=True,
            timeout=30,
        )
        if result.returncode == 0:
            raw = result.stdout.strip()
            if raw and raw != "null":
                spec = json.loads(raw)
                detected_port = _detect_port_from_source(root)
                return {"spec": spec, "source": "dynamic_import", "detected_port": detected_port}
    except subprocess.TimeoutExpired:
        raise HTTPException(status_code=504, detail="Timed out trying to import app")
    except Exception as e:  # noqa: BLE001 - reported to the client as an HTTP error
        raise HTTPException(status_code=500, detail=str(e))

    stderr = result.stderr.strip() if result else ""
    if stderr:
        raise HTTPException(
            status_code=422,
            detail=f"Could not import app: {stderr[:400]}",
        )
    raise HTTPException(status_code=422, detail="No OpenAPI spec found in project source code")


# ─────────────────────────── TASKS ────────────────────────────

@router.get("/{project_id}/tasks")
async def get_project_tasks(project_id: str):
    project = store().get(project_id)
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    all_tasks = tasks_service.list_tasks()
    project_tasks = [t for t in all_tasks if t.project_id == project_id]
    return [_task_to_dict(t) for t in project_tasks]


