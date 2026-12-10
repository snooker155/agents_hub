"""The Files tab of a project: the list skips hidden and dependency folders
and saved tool outputs, a file comes back with its kind (text, pdf, binary)
the way workspace files do, and the raw bytes never come back as a type the
browser would run.

Exercises the file routes of dashboard/backend/routes/projects.py and
files.service.preview_path.
"""
import asyncio
import sys
import uuid
from pathlib import Path

import pytest
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dashboard" / "backend"))

from projects.models import Project
from projects.storage import ProjectStore
from routes import projects as projects_routes


def run(coro):
    return asyncio.run(coro)


@pytest.fixture
def project():
    from workspace.storage import create_workspace_folder, project_folder_name

    ws = f"pf-{uuid.uuid4().hex[:8]}"
    ws_folder = create_workspace_folder(ws)
    proj = Project(name="Site", workspace=ws)
    ProjectStore().add(proj)
    root = ws_folder / project_folder_name(proj.name)
    root.mkdir(parents=True, exist_ok=True)
    (root / "README.md").write_text("# Site\n\nHello.", encoding="utf-8")
    (root / "src").mkdir()
    (root / "src" / "app.py").write_text("print('hi')\n", encoding="utf-8")
    (root / "index.html").write_text("<script>alert(1)</script>", encoding="utf-8")
    (root / "logo.png").write_bytes(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + b"\x00" * 32)
    (root / "node_modules" / "dep").mkdir(parents=True)
    (root / "node_modules" / "dep" / "index.js").write_text("x", encoding="utf-8")
    (root / ".git").mkdir()
    (root / ".git" / "HEAD").write_text("ref", encoding="utf-8")
    (root / ".env").write_text("SECRET=1", encoding="utf-8")
    (root / "tool-outputs" / "run-1").mkdir(parents=True)
    (root / "tool-outputs" / "run-1" / "001-web_fetch.txt").write_text("long", encoding="utf-8")
    yield proj, root
    ProjectStore().delete(proj.id)


def test_list_skips_hidden_and_dependency_folders(project):
    proj, _root = project
    listed = run(projects_routes.list_project_files(proj.id))
    assert listed == {"files": ["README.md", "index.html", "logo.png", "src/app.py"],
                      "truncated": False, "ids": {}}


def test_content_says_the_kind(project):
    proj, _root = project
    md = run(projects_routes.get_project_file_content(proj.id, "README.md"))
    assert md["kind"] == "text" and md["content"].startswith("# Site")
    assert md["mime_type"] == "text/markdown" and md["truncated"] is False
    png = run(projects_routes.get_project_file_content(proj.id, "logo.png"))
    assert png["kind"] == "binary" and png["content"] is None and png["mime_type"] == "image/png"


def test_long_text_is_cut_not_refused(project, monkeypatch):
    proj, root = project
    monkeypatch.setattr(projects_routes, "_PREVIEW_CHARS", 10)
    (root / "big.txt").write_text("x" * 50, encoding="utf-8")
    big = run(projects_routes.get_project_file_content(proj.id, "big.txt"))
    assert big["content"] == "x" * 10 and big["truncated"] is True and big["size"] == 50


def test_pdf_text_is_extracted(project, monkeypatch):
    from files import service

    proj, root = project
    (root / "spec.pdf").write_bytes(b"%PDF-1.4 fake")
    monkeypatch.setattr(service, "_pdf_text", lambda path: "page one")
    pdf = run(projects_routes.get_project_file_content(proj.id, "spec.pdf"))
    assert pdf["kind"] == "pdf" and pdf["content"] == "page one"


def test_raw_serves_active_types_as_plain_text(project):
    proj, _root = project
    html = run(projects_routes.get_project_file_raw(proj.id, "index.html"))
    assert html.media_type.startswith("text/plain")
    assert html.headers["content-security-policy"].startswith("sandbox")
    assert html.headers["x-content-type-options"] == "nosniff"
    png = run(projects_routes.get_project_file_raw(proj.id, "logo.png"))
    assert png.media_type == "image/png"


@pytest.mark.parametrize("path, status", [("../../etc/passwd", 403), ("missing.txt", 404), ("", 400)])
def test_paths_outside_or_missing_are_refused(project, path, status):
    proj, _root = project
    for route in (projects_routes.get_project_file_content, projects_routes.get_project_file_raw):
        with pytest.raises(HTTPException) as exc:
            run(route(proj.id, path))
        assert exc.value.status_code == status


def test_a_project_file_is_named_by_its_id(project):
    """The address names a file by its registry id (files/service.py): the
    page asks for one, the list then carries it, and the content and raw
    routes take it; an id of a file outside the project names nothing."""
    from files import service as files_service

    proj, _root = project
    got = run(projects_routes.get_project_file_id(proj.id, "src/app.py"))
    fid = got["file_id"]
    assert got["path"] == "src/app.py"
    assert run(projects_routes.list_project_files(proj.id))["ids"] == {"src/app.py": fid}
    body = run(projects_routes.get_project_file_content(proj.id, file_id=fid))
    assert body["path"] == "src/app.py" and body["content"] == "print('hi')\n"
    raw = run(projects_routes.get_project_file_raw(proj.id, file_id=fid))
    assert Path(raw.path).name == "app.py"

    # A folder file of the workspace, not of the project.
    (_root.parent / "notes.md").write_text("n", encoding="utf-8")
    other = files_service.register_path(proj.workspace, "notes.md")
    for bad in (other["file_id"], "file_0000000000000000"):
        with pytest.raises(HTTPException) as exc:
            run(projects_routes.get_project_file_content(proj.id, file_id=bad))
        assert exc.value.status_code == 404
    with pytest.raises(HTTPException) as exc:
        run(projects_routes.get_project_file_id(proj.id, ".env"))
    assert exc.value.status_code == 400


def test_upload_puts_a_file_in_the_project_folder_and_delete_removes_it(project):
    from starlette.datastructures import UploadFile
    import io

    proj, root = project
    up = UploadFile(file=io.BytesIO(b"notes"), filename="notes.md")
    made = run(projects_routes.upload_project_file(proj.id, up, "docs"))
    assert made["path"] == "docs/notes.md" and made["size"] == 5 and made["file_id"]
    assert (root / "docs" / "notes.md").read_bytes() == b"notes"
    assert "docs/notes.md" in run(projects_routes.list_project_files(proj.id))["files"]

    # By its id, as the page names it.
    gone = run(projects_routes.delete_project_file(proj.id, file_id=made["file_id"]))
    assert gone == {"deleted": True, "path": "docs/notes.md", "type": "file"}
    assert not (root / "docs" / "notes.md").exists()
    with pytest.raises(HTTPException) as err:
        run(projects_routes.get_project_file_content(proj.id, file_id=made["file_id"]))
    assert err.value.status_code == 404


def test_upload_and_delete_keep_to_the_project_folder(project):
    from starlette.datastructures import UploadFile
    import io

    proj, root = project
    with pytest.raises(HTTPException) as err:
        run(projects_routes.upload_project_file(
            proj.id, UploadFile(file=io.BytesIO(b"x"), filename="evil.txt"), "../../outside"))
    assert err.value.status_code == 400
    with pytest.raises(HTTPException) as err:
        run(projects_routes.delete_project_file(proj.id, path="../README.md"))
    assert err.value.status_code in (403, 404)
    with pytest.raises(HTTPException) as err:
        run(projects_routes.delete_project_file("no-such-project", path="README.md"))
    assert err.value.status_code == 404


def test_delete_takes_a_folder_with_its_files_but_never_the_project_folder(project):
    from starlette.datastructures import UploadFile
    import io

    proj, root = project
    made = run(projects_routes.upload_project_file(
        proj.id, UploadFile(file=io.BytesIO(b"a"), filename="a.md"), "docs/deep"))
    gone = run(projects_routes.delete_project_file(proj.id, path="docs"))
    assert gone == {"deleted": True, "path": "docs", "type": "directory"}
    assert not (root / "docs").exists()
    # What was in it is gone from the registry too.
    with pytest.raises(HTTPException) as err:
        run(projects_routes.get_project_file_content(proj.id, file_id=made["file_id"]))
    assert err.value.status_code == 404
    with pytest.raises(HTTPException) as err:
        run(projects_routes.delete_project_file(proj.id, path="."))
    assert err.value.status_code == 400
    with pytest.raises(HTTPException) as err:
        run(projects_routes.delete_project_file(proj.id, path="../.."))
    assert err.value.status_code == 403
    assert (root / "README.md").exists()


def test_the_repository_is_a_folder_of_the_project_named_after_it(project):
    """A project's repository is inside the project folder, in a folder named
    after the repository (workspace.project_repo_path). So the Files tab
    needs nothing special for it: its files are listed with the project's,
    read, named by id, uploaded into and deleted from like any other. Only
    the checkout as a whole cannot be deleted from here."""
    from starlette.datastructures import UploadFile
    import io

    proj, root = project
    repo = root / "site-app"
    (repo / "src").mkdir(parents=True)
    (repo / "README.md").write_text("# Repo", encoding="utf-8")
    (repo / "src" / "lib.py").write_text("x = 1\n", encoding="utf-8")
    (repo / ".git").mkdir()
    (repo / ".git" / "HEAD").write_text("ref", encoding="utf-8")
    ProjectStore().update(proj.id, repo={"url": "https://github.com/acme/site-app.git"})
    from workspace import project_repo_path
    assert project_repo_path(ProjectStore().get(proj.id)) == "Site/site-app"

    listed = run(projects_routes.list_project_files(proj.id))["files"]
    assert listed == ["README.md", "index.html", "logo.png", "site-app/README.md",
                      "site-app/src/lib.py", "src/app.py"]

    body = run(projects_routes.get_project_file_content(proj.id, "site-app/src/lib.py"))
    assert body["path"] == "site-app/src/lib.py" and body["content"] == "x = 1\n"
    got = run(projects_routes.get_project_file_id(proj.id, "site-app/src/lib.py"))
    assert run(projects_routes.list_project_files(proj.id))["ids"] == {"site-app/src/lib.py": got["file_id"]}

    made = run(projects_routes.upload_project_file(
        proj.id, UploadFile(file=io.BytesIO(b"n"), filename="n.md"), "site-app/docs"))
    assert made["path"] == "site-app/docs/n.md" and (repo / "docs" / "n.md").read_bytes() == b"n"
    gone = run(projects_routes.delete_project_file(proj.id, path="site-app/docs"))
    assert gone == {"deleted": True, "path": "site-app/docs", "type": "directory"}
    assert not (repo / "docs").exists()

    with pytest.raises(HTTPException) as err:
        run(projects_routes.delete_project_file(proj.id, path="site-app"))
    assert err.value.status_code == 400 and repo.is_dir()


def test_a_folder_beside_the_project_folder_is_not_part_of_it(project):
    """Nothing outside the project folder is shown or reachable, whatever the
    project records as its repository."""
    proj, root = project
    outside = root.parent / "repo"
    outside.mkdir()
    (outside / "secret.md").write_text("s", encoding="utf-8")
    ProjectStore().update(proj.id, repo={"local_path": "repo"})
    assert "repo/secret.md" not in run(projects_routes.list_project_files(proj.id))["files"]
    with pytest.raises(HTTPException) as err:
        run(projects_routes.get_project_file_content(proj.id, "repo/secret.md"))
    assert err.value.status_code == 404
    with pytest.raises(HTTPException) as err:
        run(projects_routes.get_project_file_content(proj.id, "repo/../../outside.txt"))
    assert err.value.status_code == 403
