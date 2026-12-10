"""What ``apply_unified_diff`` (tools/patch.py) accepts.

A coding agent on an OpenAI model sent every edit as a ``*** Begin Patch``
block, the format those models write by habit, and every one came back
"No file patches found in diff": six failed edits in one task, each followed
by a detour through the shell. The tool reads that format now, places a hunk
by its content when its line numbers are wrong, and says which line it could
not find when a patch does not fit.
"""
from __future__ import annotations

import json

import pytest

from tools.filesystem_langchain import create_filesystem_tools
from tools.patch import apply_unified_diff

MODELS = """from enum import Enum


class TaskStatus(str, Enum):
    todo = "todo"
    done = "done"


class TaskPriority(str, Enum):
    low = "low"
    critical = "critical"


class Task:
    priority = None
"""


@pytest.fixture
def ws(tmp_path):
    (tmp_path / "app" / "tasks").mkdir(parents=True)
    (tmp_path / "app" / "tasks" / "models.py").write_text(MODELS)
    return tmp_path


def _models(ws) -> str:
    return (ws / "app" / "tasks" / "models.py").read_text()


# ── *** Begin Patch ──────────────────────────────────────────────────────────

def test_a_begin_patch_update_is_applied(ws):
    """The patch from the failed run, word for word in its shape: two bare
    ``@@`` hunks, the first only context."""
    out = apply_unified_diff(
        "*** Begin Patch\n"
        "*** Update File: app/tasks/models.py\n"
        "@@\n"
        " class TaskPriority(str, Enum):\n"
        "@@\n"
        "     critical = \"critical\"\n"
        "+\n"
        "+\n"
        "+class TaskType(str, Enum):\n"
        "+    bug = \"bug\"\n"
        "*** End Patch", workspace=str(ws))
    assert out == {"applied": True, "files": [{"path": "app/tasks/models.py", "op": "modify"}]}
    text = _models(ws)
    assert 'critical = "critical"\n\n\nclass TaskType(str, Enum):\n    bug = "bug"\n\n\nclass Task:' in text
    assert text.endswith("priority = None\n")


def test_an_anchor_names_the_line_a_hunk_comes_after(ws):
    apply_unified_diff(
        "*** Begin Patch\n"
        "*** Update File: app/tasks/models.py\n"
        "@@ class TaskPriority(str, Enum):\n"
        "-    low = \"low\"\n"
        "+    low = \"low\"\n"
        "+    medium = \"medium\"\n"
        "@@ class Task:\n"
        "+    kind = None\n"
        "*** End Patch", workspace=str(ws))
    text = _models(ws)
    assert 'low = "low"\n    medium = "medium"\n    critical' in text
    assert "class Task:\n    kind = None\n    priority = None\n" in text


def test_add_delete_and_move_sections(ws):
    (ws / "old.txt").write_text("gone\n")
    (ws / "a.txt").write_text("one\ntwo\n")
    out = apply_unified_diff(
        "*** Begin Patch\n"
        "*** Add File: app/tasks/kinds.py\n"
        "+KINDS = (\"bug\", \"feature\")\n"
        "+\n"
        "+DEFAULT = \"bug\"\n"
        "\n"
        "*** Delete File: old.txt\n"
        "*** Update File: a.txt\n"
        "*** Move to: b.txt\n"
        "@@\n"
        " one\n"
        "-two\n"
        "+three\n"
        "*** End of File\n"
        "*** End Patch", workspace=str(ws))
    assert {(f["path"], f["op"]) for f in out["files"]} == {
        ("app/tasks/kinds.py", "add"), ("old.txt", "delete"), ("b.txt", "modify")}
    assert (ws / "app/tasks/kinds.py").read_text() == 'KINDS = ("bug", "feature")\n\nDEFAULT = "bug"\n'
    assert not (ws / "old.txt").exists() and not (ws / "a.txt").exists()
    assert (ws / "b.txt").read_text() == "one\nthree\n"


def test_an_addition_with_nothing_to_find_it_by_goes_to_the_end(ws):
    apply_unified_diff(
        "*** Begin Patch\n*** Update File: app/tasks/models.py\n+\n+LAST = 1\n*** End Patch",
        workspace=str(ws))
    assert _models(ws).endswith("    priority = None\n\nLAST = 1\n")


# ── placing a hunk ───────────────────────────────────────────────────────────

def test_wrong_line_numbers_do_not_stop_a_hunk_that_fits_by_content(ws):
    apply_unified_diff(
        "--- a/app/tasks/models.py\n+++ b/app/tasks/models.py\n"
        "@@ -40,3 +40,4 @@\n"
        " class TaskStatus(str, Enum):\n"
        "     todo = \"todo\"\n"
        "+    ready = \"ready\"\n"
        "     done = \"done\"\n", workspace=str(ws))
    assert 'todo = "todo"\n    ready = "ready"\n    done = "done"' in _models(ws)


def test_right_line_numbers_still_decide_between_two_places(tmp_path):
    (tmp_path / "f.txt").write_text("a\nx\nb\na\nx\nc\n")
    apply_unified_diff("--- a/f.txt\n+++ b/f.txt\n@@ -4,2 +4,2 @@\n a\n-x\n+y\n", workspace=str(tmp_path))
    assert (tmp_path / "f.txt").read_text() == "a\nx\nb\na\ny\nc\n"


def test_trailing_whitespace_in_the_context_is_not_a_mismatch(tmp_path):
    (tmp_path / "f.py").write_text("def f():   \n    return 1\n")
    apply_unified_diff("--- a/f.py\n+++ b/f.py\n@@\n def f():\n-    return 1\n+    return 2\n",
                       workspace=str(tmp_path))
    # The context line stays as the file had it; only the changed line changes.
    assert (tmp_path / "f.py").read_text() == "def f():   \n    return 2\n"


# ── a patch that does not fit ────────────────────────────────────────────────

def test_a_patch_that_does_not_fit_names_the_line_and_writes_nothing(ws):
    (ws / "other.txt").write_text("keep\n")
    with pytest.raises(ValueError) as err:
        apply_unified_diff(
            "*** Begin Patch\n"
            "*** Update File: other.txt\n@@\n-keep\n+changed\n"
            "*** Update File: app/tasks/models.py\n@@\n class TaskKind(str, Enum):\n+    x = 1\n"
            "*** End Patch", workspace=str(ws))
    message = str(err.value)
    assert "app/tasks/models.py" in message and "hunk 1" in message
    assert "class TaskKind(str, Enum):" in message and "copied from the file" in message
    assert (ws / "other.txt").read_text() == "keep\n" and _models(ws) == MODELS


def test_a_patch_that_changes_nothing_is_refused(ws):
    with pytest.raises(ValueError, match="changes nothing"):
        apply_unified_diff(
            "*** Begin Patch\n*** Update File: app/tasks/models.py\n@@\n class TaskStatus(str, Enum):\n"
            "@@\n     todo = \"todo\"\n*** End Patch", workspace=str(ws))


def test_text_that_is_no_patch_is_answered_with_the_formats(ws):
    tool = next(t for t in create_filesystem_tools(workspace=str(ws)) if t.name == "apply_unified_diff")
    out = json.loads(tool.invoke({"diff_text": "please add a TaskType enum"}))
    assert out["ok"] is False
    assert "*** Update File:" in out["error"] and "--- a/" in out["error"]


def test_the_tool_applies_a_begin_patch_block(ws):
    tool = next(t for t in create_filesystem_tools(workspace=str(ws)) if t.name == "apply_unified_diff")
    out = json.loads(tool.invoke({"diff_text": (
        "*** Begin Patch\n*** Update File: app/tasks/models.py\n@@\n class Task:\n"
        "-    priority = None\n+    priority = \"low\"\n*** End Patch")}))
    assert out == {"applied": True, "files": [{"path": "app/tasks/models.py", "op": "modify"}]}
    assert _models(ws).endswith('class Task:\n    priority = "low"\n')
