from __future__ import annotations

import logging
import os
import re
import shutil
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

# Workspace root is the provided "workspace" argument (resolved) or
# current working directory if None.

# Centralized config for sandbox policies
from common.config import get_swe_config


from .filesystem import _resolve_within_workspace, _workspace_root

log = logging.getLogger(__name__)


def _atomic_write(target: Path, data: str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    # Write into a temporary file in the same directory and atomically replace
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=str(target.parent), delete=False) as tmp:
        tmp.write(data)
        tmp_path = Path(tmp.name)
    os.replace(tmp_path, target)


@dataclass
class Hunk:
    old_start: int
    old_len: int
    new_start: int
    new_len: int
    lines: List[Tuple[str, str]]  # (tag, content) where tag in {' ', '+', '-'}
    # ``@@ class Foo:`` of a ``*** Begin Patch`` hunk: a line the hunk comes
    # after, found by its text. None for a unified diff's hunk.
    anchor: Optional[str] = None
    # A ``*** Begin Patch`` hunk: one that only adds, with nothing to find it
    # by, goes to the end of the file.
    at_end: bool = False


@dataclass
class FilePatch:
    old_path: Optional[str]
    new_path: Optional[str]
    hunks: List[Hunk]

    @property
    def op(self) -> str:
        if (self.old_path is None or self.old_path == "/dev/null") and self.new_path and self.new_path != "/dev/null":
            return "add"
        if (self.new_path is None or self.new_path == "/dev/null") and self.old_path and self.old_path != "/dev/null":
            return "delete"
        return "modify"


_diff_header_re = re.compile(r"^@@ -(?P<ol>\d+)(,(?P<oc>\d+))? \+(?P<nl>\d+)(,(?P<nc>\d+))? @@")
_bare_diff_header_re = re.compile(r"^@@(?:\s.*)?$")


_patch_file_re = re.compile(r"^\*\*\* (Update|Add|Delete) File:\s*(.+?)\s*$")
_patch_move_re = re.compile(r"^\*\*\* Move to:\s*(.+?)\s*$")


def _hunk_line(ln: str) -> Optional[Tuple[str, str]]:
    """One line of a hunk as ``(tag, content)``; None for a line that is not
    content (``\\ No newline at end of file``)."""
    if not ln:
        # A context line whose leading space was dropped along with the rest.
        return (' ', '')
    if ln[0] in (' ', '+', '-'):
        return (ln[0], ln[1:])
    if ln.startswith("\\ No newline"):
        return None
    return (' ', ln)  # an unmarked line reads as context


def _parse_begin_patch(lines: List[str]) -> List[FilePatch]:
    """The ``*** Begin Patch`` format the OpenAI models write by habit:

        *** Begin Patch
        *** Update File: src/app.py
        @@ class Server:
         def start(self):
        -    self.port = 80
        +    self.port = 8080
        *** Add File: src/new.py
        +print("hi")
        *** Delete File: src/old.py
        *** End Patch

    A file section runs to the next one or to ``*** End Patch``. In an
    update, ``@@`` starts a hunk; text after it names a line the hunk comes
    after. Hunks carry no line numbers and are found by their content.
    """
    patches: List[FilePatch] = []
    i = 0
    while i < len(lines):
        m = _patch_file_re.match(lines[i])
        if not m:
            i += 1
            continue
        kind, path = m.group(1), m.group(2)
        i += 1
        moved = _patch_move_re.match(lines[i]) if i < len(lines) else None
        if moved:
            i += 1
        body: List[str] = []
        while i < len(lines) and not _patch_file_re.match(lines[i]) and not lines[i].startswith("*** End Patch"):
            if not lines[i].startswith("*** End of File") and not lines[i].startswith("```"):
                body.append(lines[i])
            i += 1
        if kind == "Delete":
            patches.append(FilePatch(old_path=path, new_path="/dev/null", hunks=[]))
            continue
        if kind == "Add":
            added = [(ln[1:] if ln.startswith("+") else ln) for ln in body]
            while added and not added[-1].strip() and not body[len(added) - 1].startswith("+"):
                added.pop()  # blank lines between this section and the next
            patches.append(FilePatch(old_path="/dev/null", new_path=path,
                                     hunks=[Hunk(0, 0, 0, 0, [('+', ln) for ln in added])]))
            continue
        hunks: List[Hunk] = []
        current: Optional[Hunk] = None
        for ln in body:
            if ln.startswith("@@"):
                anchor = ln[2:].strip()
                if anchor.endswith("@@"):
                    anchor = anchor[:-2].strip()
                # A unified header pasted into this format: its numbers are
                # not trusted, the hunk is found by its content like the rest.
                if _diff_header_re.match(ln):
                    anchor = ""
                current = Hunk(0, 0, 0, 0, [], anchor=anchor or None, at_end=True)
                hunks.append(current)
                continue
            tagged = _hunk_line(ln)
            if tagged is None:
                continue
            if current is None:
                current = Hunk(0, 0, 0, 0, [], at_end=True)
                hunks.append(current)
            current.lines.append(tagged)
        for h in hunks:
            # Blank lines after the last change are the gap before the next
            # section, not context to find in the file.
            while h.lines and h.lines[-1] == (' ', '') and any(t != ' ' for t, _ in h.lines):
                h.lines.pop()
        hunks = [h for h in hunks if h.lines or h.anchor]
        patches.append(FilePatch(old_path=path, new_path=moved.group(1) if moved else path, hunks=hunks))
    return patches


def _parse_unified_diff(text: str) -> List[FilePatch]:
    lines = text.splitlines()
    if any(_patch_file_re.match(ln) for ln in lines):
        return _parse_begin_patch(lines)
    i = 0
    patches: List[FilePatch] = []

    def _strip_prefix(path: str) -> str:
        # Common prefixes in git diffs: a/ and b/
        if path.startswith("a/") or path.startswith("b/"):
            return path[2:]
        return path

    while i < len(lines):
        line = lines[i]
        # Skip non-file header lines until we find --- and +++
        if line.startswith("diff ") or line.startswith("index ") or line.startswith("new file mode") or line.startswith("deleted file mode") or line.startswith("similarity index") or line.startswith("rename from") or line.startswith("rename to"):
            i += 1
            continue
        if not line.startswith("--- "):
            i += 1
            continue
        old_path_line = line
        i += 1
        if i >= len(lines) or not lines[i].startswith("+++ "):
            # Malformed; skip this block
            i += 1
            continue
        new_path_line = lines[i]
        i += 1

        old_spec = old_path_line[4:].strip()
        new_spec = new_path_line[4:].strip()

        # Specs might contain tabs with timestamps; split on tab or a space when /dev/null not used
        old_path = old_spec.split("\t")[0].strip()
        new_path = new_spec.split("\t")[0].strip()

        fp = FilePatch(old_path=old_path, new_path=new_path, hunks=[])
        # Parse hunks until next file header or end
        while i < len(lines):
            m = _diff_header_re.match(lines[i])
            bare_hunk = False
            if not m:
                if _bare_diff_header_re.match(lines[i]):
                    bare_hunk = True
                elif lines[i].startswith("*** Begin Patch") or lines[i].startswith("*** End Patch") or lines[i].startswith("```"):
                    i += 1
                    continue
                elif lines[i].startswith("--- "):
                    # Next file begins
                    break
                else:
                    i += 1
                    continue
            if not (m or bare_hunk):
                continue
            # Hunk header
            if bare_hunk:
                old_start = 0
                old_len = 0
                new_start = 0
                new_len = 0
            else:
                old_start = int(m.group("ol"))
                old_len = int(m.group("oc") or "1")
                new_start = int(m.group("nl"))
                new_len = int(m.group("nc") or "1")
            i += 1
            hunk_lines: List[Tuple[str, str]] = []
            while i < len(lines):
                if i < len(lines) and (
                    lines[i].startswith("@@ ")
                    or _bare_diff_header_re.match(lines[i])
                    or lines[i].startswith("--- ")
                    or lines[i].startswith("*** End Patch")
                    or lines[i].startswith("```")
                ):
                    break
                ln = lines[i]
                if not ln:
                    # Empty line is context (space prefix may be omitted in some diffs) - treat as context with empty content
                    tag = ' '
                    content = ''
                else:
                    tag = ln[0]
                    if tag in (' ', '+', '-'):
                        content = ln[1:]
                    else:
                        # Some markers like "\\ No newline at end of file" – ignore by tagging as context with empty content noop
                        if ln.startswith("\\ No newline"):
                            i += 1
                            continue
                        # Treat unknown as context
                        tag = ' '
                        content = ln
                hunk_lines.append((tag, content))
                i += 1
            fp.hunks.append(Hunk(old_start, old_len, new_start, new_len, hunk_lines))
            continue
        # Normalize paths (strip a/ and b/ prefixes)
        if fp.old_path and fp.old_path != "/dev/null":
            fp.old_path = _strip_prefix(fp.old_path)
        if fp.new_path and fp.new_path != "/dev/null":
            fp.new_path = _strip_prefix(fp.new_path)
        patches.append(fp)
    return patches


def _apply_by_numbers(original: str, hunks: List[Hunk]) -> Tuple[bool, str]:
    """Apply hunks at the line numbers their headers give, every context and
    removed line matching exactly. Returns (ok, new_text)."""
    orig_lines = original.splitlines(keepends=False)
    new_lines: List[str] = []
    cursor = 0  # 1-based line number in original; but we'll use 0-based index for Python lists

    for h in hunks:
        if h.old_start <= 0:
            match_lines = [content for tag, content in h.lines if tag != '+']
            if not match_lines:
                insert_at = cursor
                match_len = 0
            else:
                insert_at = -1
                for idx in range(cursor, len(orig_lines) - len(match_lines) + 1):
                    if orig_lines[idx: idx + len(match_lines)] == match_lines:
                        insert_at = idx
                        break
                if insert_at < 0:
                    return False, original
                match_len = len(match_lines)

            while cursor < insert_at:
                new_lines.append(orig_lines[cursor])
                cursor += 1

            for tag, content in h.lines:
                if tag in (' ', '+'):
                    new_lines.append(content)

            cursor = insert_at + match_len
            continue

        # Translate hunk.old_start (1-based) to index
        target_index = h.old_start - 1
        # Append unchanged lines from current cursor to hunk start
        while cursor < target_index:
            if cursor < len(orig_lines):
                new_lines.append(orig_lines[cursor])
                cursor += 1
            else:
                # Hunk expects lines beyond file end
                return False, original
        # Now we are at the expected start. Walk through hunk lines verifying removals and contexts.
        o_idx = target_index
        for tag, content in h.lines:
            if tag == ' ':
                # Context: must match in original and be copied to new
                if o_idx >= len(orig_lines) or orig_lines[o_idx] != content:
                    return False, original
                new_lines.append(content)
                o_idx += 1
                cursor = o_idx
            elif tag == '-':
                # Removal: must match in original; do not add to new
                if o_idx >= len(orig_lines) or orig_lines[o_idx] != content:
                    return False, original
                o_idx += 1
                cursor = o_idx
            elif tag == '+':
                # Addition: insert into new, original not advanced
                new_lines.append(content)
            else:
                # Unknown tag shouldn't happen
                return False, original
    # Append the rest of the original file after last hunk
    while cursor < len(orig_lines):
        new_lines.append(orig_lines[cursor])
        cursor += 1
    return True, "\n".join(new_lines) + ("\n" if (original.endswith("\n") or (new_lines and original.endswith("\n"))) else "")



_MATCHERS = (
    lambda line: line,     # as written
    str.rstrip,            # trailing whitespace apart
)


def _find_lines(lines: List[str], want: List[str], start: int) -> int:
    """Where ``want`` occurs in ``lines`` at or after ``start``: exactly, or
    failing that with trailing whitespace ignored. -1 when nowhere."""
    if not want:
        return start
    for norm in _MATCHERS:
        wanted = [norm(x) for x in want]
        have = [norm(x) for x in lines]
        for idx in range(start, len(have) - len(wanted) + 1):
            if have[idx: idx + len(wanted)] == wanted:
                return idx
    return -1


def _quote(line: str, limit: int = 120) -> str:
    line = line if len(line) <= limit else line[:limit] + "..."
    return repr(line)


def _apply_by_content(original: str, hunks: List[Hunk]) -> Tuple[Optional[str], str]:
    """Apply hunks by finding their context and removed lines in the text, in
    order, whatever line numbers they carry. Returns ``(new_text, "")``, or
    ``(None, why)`` naming the hunk and the line that was not found.

    A context line is copied from the file, not from the hunk, so a match
    that ignored trailing whitespace changes nothing but what the hunk
    changes.
    """
    orig = original.splitlines(keepends=False)
    out: List[str] = []
    cursor = 0
    for number, h in enumerate(hunks, start=1):
        if h.anchor:
            wanted = h.anchor.strip()
            at = next((i for i in range(cursor, len(orig)) if orig[i].strip() == wanted), -1)
            if at < 0:
                where = "after the previous hunk" if cursor else "in the file"
                return None, f"hunk {number}: no line {_quote(wanted)} {where}"
            out.extend(orig[cursor: at + 1])
            cursor = at + 1
        match = [content for tag, content in h.lines if tag != '+']
        if not match:
            if h.at_end and not h.anchor:
                out.extend(orig[cursor:])
                cursor = len(orig)
            out.extend(content for tag, content in h.lines if tag == '+')
            continue
        at = _find_lines(orig, match, cursor)
        if at < 0:
            # Say which line is the stranger: the first one of the hunk that
            # is nowhere in what is left of the file.
            rest = {line.rstrip() for line in orig[cursor:]}
            missing = next((line for line in match if line.rstrip() not in rest), None)
            if missing is not None:
                why = f"the file has no line {_quote(missing)}"
            elif _find_lines(orig, match, 0) >= 0:
                why = "its lines come before the previous hunk's (hunks must follow the file's order)"
            else:
                why = (f"its {len(match)} context and removed lines are in the file, but not "
                       f"next to each other in this order, starting from {_quote(match[0])}")
            return None, f"hunk {number}: {why}"
        out.extend(orig[cursor:at])
        pos = at
        for tag, content in h.lines:
            if tag == '+':
                out.append(content)
            else:
                if tag == ' ':
                    out.append(orig[pos])
                pos += 1
        cursor = pos
    out.extend(orig[cursor:])
    ends_with_newline = original.endswith("\n") or (not original and bool(out))
    return "\n".join(out) + ("\n" if ends_with_newline else ""), ""


def _apply_hunks(original: str, hunks: List[Hunk]) -> Tuple[Optional[str], str]:
    """Apply hunks to a text: ``(new_text, "")`` or ``(None, why not)``.

    A unified diff whose headers carry line numbers is tried at those numbers
    first. Models miscount them more often than not, so a diff that does not
    fit there is then placed by its content, as a diff without numbers is.
    """
    if hunks and all(h.old_start > 0 for h in hunks):
        ok, text = _apply_by_numbers(original, hunks)
        if ok:
            return text, ""
    return _apply_by_content(original, hunks)


def _apply_hunks_to_text(original: str, hunks: List[Hunk]) -> Tuple[bool, str]:
    """Apply hunks to a given text. Returns (ok, new_text)."""
    text, _why = _apply_hunks(original, hunks)
    return (True, text) if text is not None else (False, original)


#: What the tool answers when a patch does not fit, after the reason.
_RETRY_HINT = ("Context lines (' ') and removed lines ('-') must be copied from the file as it is "
               "now, character for character: read the lines you are changing again and send a "
               "small hunk around them.")

_NO_PATCH_HINT = (
    "No file patches found in diff. Send either a unified diff:\n"
    "--- a/path/to/file.py\n+++ b/path/to/file.py\n@@\n context line\n-removed line\n+added line\n"
    "or a patch:\n"
    "*** Begin Patch\n*** Update File: path/to/file.py\n@@\n context line\n-removed line\n+added line\n*** End Patch\n"
    "Paths are relative to the working folder."
)


def apply_unified_diff(diff_text: str, workspace: Optional[str] = None, config: Optional[Any] = None) -> Dict[str, object]:
    """Apply a unified diff, or a ``*** Begin Patch`` patch, to files under
    the workspace.

    Performs a dry-run to verify applicability before making any changes.
    All writes are atomic; original files are backed up during the operation
    and restored if any part fails.

    Args:
        diff_text: Unified diff text (as produced by git diff -U, etc.).
        workspace: Path to workspace root.
        config: Optional configuration override.

    Returns:
        Result dict with keys:
        - applied: bool
        - files: list of dicts per file with {path, op}
    """
    ws_path = Path(workspace).resolve() if workspace else None
    root = _workspace_root(ws_path)
    patches = _parse_unified_diff(diff_text)
    if not patches:
        raise ValueError(_NO_PATCH_HINT)

    plan: Dict[Path, Optional[str]] = {}
    file_ops: List[Dict[str, str]] = []

    cfg = config or get_swe_config()

    # Dry-run: build plan
    for fp in patches:
        op = fp.op
        if op == "add":
            target_rel = fp.new_path if fp.new_path and fp.new_path != "/dev/null" else fp.old_path
            if not target_rel:
                raise ValueError("Invalid add patch without target path")
            if not fp.hunks:
                raise ValueError(f"Add patch contains no hunks: {target_rel}")
            target = _resolve_within_workspace(target_rel, workspace=ws_path)
            new_text, why = _apply_hunks("", fp.hunks)
            if new_text is None:
                raise ValueError(f"Patch does not apply cleanly to new file: {target_rel} ({why})")
            # If file exists and content already equals new_text, it's idempotent; allow
            if target.exists():
                try:
                    existing = target.read_text(encoding="utf-8")
                except UnicodeDecodeError:
                    raise ValueError(f"Target is not a text file: {target_rel}")
                if existing.rstrip("\n") != new_text.rstrip("\n"):
                    # Conflict
                    raise ValueError(
                        f"Add would overwrite existing different file: {target_rel}. The file is "
                        "already there: change it with an update of that file, or replace it "
                        "whole with write_file.")
            plan[target] = new_text
            file_ops.append({"path": str(target.relative_to(root).as_posix()), "op": op})
        elif op == "delete":
            if not bool(cfg.allow_delete):
                raise PermissionError("Deletion operations are disabled by configuration (allow_delete=False)")
            target_rel = fp.old_path if fp.old_path and fp.old_path != "/dev/null" else fp.new_path
            if not target_rel:
                raise ValueError("Invalid delete patch without path")
            target = _resolve_within_workspace(target_rel, workspace=ws_path)
            if not target.exists():
                # Nothing to delete; treat as already applied
                plan[target] = None
            else:
                try:
                    current = target.read_text(encoding="utf-8")
                except UnicodeDecodeError:
                    raise ValueError(f"Target is not a text file: {target_rel}")
                ok, new_text = _apply_hunks_to_text(current, fp.hunks)
                if not ok:
                    # Some delete diffs may not include hunks; if so, permit deletion of existing file
                    if fp.hunks:
                        raise ValueError(f"Patch does not apply cleanly for delete: {target_rel}")
                plan[target] = None
            file_ops.append({"path": str(target.relative_to(root).as_posix()), "op": op})
        else:  # modify
            if not fp.old_path and not fp.new_path:
                raise ValueError("Invalid modify patch without paths")
            if not fp.hunks:
                raise ValueError(f"Modify patch contains no hunks: {fp.new_path or fp.old_path}. "
                                 "A hunk starts with a line '@@' and holds context (' '), removed "
                                 "('-') and added ('+') lines.")
            # Prefer new_path for target, fallback to old_path
            target_rel = fp.new_path if (fp.new_path and fp.new_path != "/dev/null") else fp.old_path
            target = _resolve_within_workspace(target_rel, workspace=ws_path)
            # A rename (``*** Move to:``, a git rename): the text comes from
            # the old path, which goes once the new one is written.
            source_rel, source = target_rel, target
            if fp.old_path and fp.old_path != "/dev/null" and fp.old_path != target_rel:
                moved_from = _resolve_within_workspace(fp.old_path, workspace=ws_path)
                if moved_from.exists() and not target.exists():
                    source_rel, source = fp.old_path, moved_from
            if not source.exists():
                raise FileNotFoundError(
                    f"File to modify not found: {target_rel}. Paths are relative to the working "
                    "folder; list_files shows what is there.")
            try:
                current = source.read_text(encoding="utf-8")
            except UnicodeDecodeError:
                raise ValueError(f"Target is not a text file: {source_rel}")
            new_text, why = _apply_hunks(current, fp.hunks)
            if new_text is None:
                raise ValueError(f"Patch does not apply cleanly: {target_rel}: {why}. {_RETRY_HINT}")
            if new_text == current and source is target:
                raise ValueError(
                    f"The patch changes nothing in {target_rel}: it has no added ('+') or removed "
                    "('-') line that differs from the file.")
            plan[target] = new_text
            if source is not target:
                if not bool(cfg.allow_delete):
                    raise PermissionError("Deletion operations are disabled by configuration (allow_delete=False)")
                plan[source] = None
            file_ops.append({"path": str(target.relative_to(root).as_posix()), "op": op})

    # Apply with backup and atomic writes
    backup_root = root / ".patch_backups"
    backup_dir = backup_root / next(tempfile._get_candidate_names())  # noqa: SLF001
    try:
        to_restore: List[Tuple[Path, Optional[Path]]] = []  # (original_path, backup_path or None if didn't exist)
        backup_dir.mkdir(parents=True, exist_ok=True)
        # Create backups
        for path, new_content in plan.items():
            rel = path.relative_to(root)
            backup_path = backup_dir / rel
            backup_path.parent.mkdir(parents=True, exist_ok=True)
            if path.exists():
                shutil.copy2(path, backup_path)
                to_restore.append((path, backup_path))
            else:
                # Mark as newly created (no backup)
                to_restore.append((path, None))
        # Apply changes
        for path, new_content in plan.items():
            if new_content is None:
                # delete
                if path.exists():
                    path.unlink()
                # Also try to clean empty parent dirs up to workspace root
                parent = path.parent
                while parent != root and parent.exists() and not any(parent.iterdir()):
                    try:
                        parent.rmdir()
                    except OSError:
                        break
                    parent = parent.parent
            else:
                _atomic_write(path, new_content)
        # Success: remove backups
        if backup_dir.exists():
            shutil.rmtree(backup_dir, ignore_errors=True)
        return {"applied": True, "files": file_ops}
    except Exception:
        # Rollback
        for orig, bak in reversed(to_restore):
            try:
                if bak and bak.exists():
                    orig.parent.mkdir(parents=True, exist_ok=True)
                    shutil.move(str(bak), str(orig))
                else:
                    # Newly created file we attempted to write/delete -> ensure it's gone
                    if orig.exists():
                        try:
                            orig.unlink()
                        except OSError:
                            log.debug("apply_unified_diff: best-effort step failed", exc_info=True)
            except Exception:  # noqa: BLE001 - one file that cannot be restored must not stop the rest of the rollback
                log.debug("apply_unified_diff: best-effort step failed", exc_info=True)
        # Keep backup dir for inspection if rollback partially failed
        raise


def create_file(path: str, content: str, workspace: Optional[str] = None) -> str:
    """Create a new file with content under workspace using atomic write.

    If file already exists, it will be overwritten atomically.

    Returns workspace-relative POSIX path of the created file.
    """
    ws_path = Path(workspace).resolve() if workspace else None
    root = _workspace_root(ws_path)
    target = _resolve_within_workspace(path, workspace=ws_path)
    _atomic_write(target, content)
    return target.relative_to(root).as_posix()
