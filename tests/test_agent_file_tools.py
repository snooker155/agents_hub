"""The file tools an agent looks around with (tools/filesystem.py and their
agent-facing wrappers in tools/filesystem_langchain.py) must not answer
"nothing here" for a folder that is full.

A coding agent started in a project folder whose only entry was the
repository's folder. Its first two calls, a search over
``**/*.{py,js,ts,tsx,sql,md,json}`` and ``list_files('*')``, both came back
empty: pathlib's glob has no brace alternatives, and the listing dropped
folders. It concluded the project was empty and wrote a README beside the
code. These tests pin both answers.
"""
from __future__ import annotations

import json

import pytest

from tools.filesystem import list_entries, list_files, search_text
from tools.filesystem_langchain import create_filesystem_tools


@pytest.fixture
def project(tmp_path):
    """A project folder that holds nothing but a repository's folder."""
    repo = tmp_path / "site-app"
    (repo / "src").mkdir(parents=True)
    (repo / "src" / "tasks.py").write_text("class Task:\n    kind = 'bug'\n")
    (repo / "src" / "view.tsx").write_text("export const feature = 1\n")
    (repo / "README.md").write_text("# Site\nA task tracker.\n")
    (repo / "node_modules" / "x").mkdir(parents=True)
    (repo / "node_modules" / "x" / "index.js").write_text("task\n")
    return tmp_path


def _tool(project, name):
    return next(t for t in create_filesystem_tools(workspace=str(project)) if t.name == name)


def test_braces_in_a_glob_are_alternatives(project):
    assert list_files("**/*.{py,tsx}", workspace=project) == ["site-app/src/tasks.py", "site-app/src/view.tsx"]
    assert list_files("site-app/{src/*.py,README.md}", workspace=project) == [
        "site-app/README.md", "site-app/src/tasks.py"]
    assert list_files("**/*.{md,{py,tsx}}", workspace=project) == [
        "site-app/README.md", "site-app/src/tasks.py", "site-app/src/view.tsx"]
    hits = search_text("task|feature", "**/*.{py,tsx,md}", workspace=project)
    assert {h["path"] for h in hits} == {"site-app/README.md", "site-app/src/view.tsx"}
    # Braces without a comma are plain characters, as before.
    (project / "a{b}.txt").write_text("x")
    assert list_files("a{b}.txt", workspace=project) == ["a{b}.txt"]


def test_a_glob_matches_folders_too(project):
    assert list_entries("*", workspace=project) == ([], ["site-app"])
    files, dirs = list_entries("site-app/*", workspace=project)
    assert files == ["site-app/README.md"] and dirs == ["site-app/src"]     # node_modules is ignored
    assert list_files("*", workspace=project) == []                        # files only, as before


def test_listing_one_level_shows_its_folders(project):
    out = json.loads(_tool(project, "list_files").invoke({"glob": "*", "ignore": [".git"]}))
    assert out == {"files": [], "dirs": ["site-app/"]}
    deep = json.loads(_tool(project, "list_files").invoke({"glob": "**/*"}))
    assert "dirs" not in deep and "site-app/src/tasks.py" in deep["files"]


def test_a_glob_that_matches_nothing_says_what_the_folder_holds(project):
    out = json.loads(_tool(project, "list_files").invoke({"glob": "*.rs"}))
    assert out["files"] == [] and "site-app/" in out["note"]

    found = json.loads(_tool(project, "search_text").invoke({"pattern": "Task", "file_glob": "*.py"}))
    assert found["results"] == [] and found["files_searched"] == 0
    assert "nothing was searched" in found["note"] and "site-app/" in found["note"]


def test_a_search_says_how_many_files_it_read(project):
    found = json.loads(_tool(project, "search_text").invoke(
        {"pattern": "class Task", "file_glob": "**/*.{py,js,ts,tsx,sql,md,json}"}))
    assert [r["path"] for r in found["results"]] == ["site-app/src/tasks.py"]
    assert found["files_searched"] == 3 and "note" not in found
    none = json.loads(_tool(project, "search_text").invoke({"pattern": "no such thing", "file_glob": "**/*.py"}))
    assert none == {"results": [], "files_searched": 1}


def test_an_empty_folder_is_called_empty(tmp_path):
    out = json.loads(_tool(tmp_path, "list_files").invoke({"glob": "*"}))
    assert out["files"] == [] and out["dirs"] == [] and "is empty" in out["note"]
