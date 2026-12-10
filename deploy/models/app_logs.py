"""The runtime's own log, the logs of the model servers it starts, and the
reason a model did not load, read off its server's log."""
from __future__ import annotations

import json
import logging
import os
import re
from datetime import datetime, timezone
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any, Dict, List, Optional

import app_core
import app_settings
import app_speech_models
from fastapi import APIRouter, HTTPException, Query

log = logging.getLogger("models_service")
router = APIRouter()

#: One line of the runtime's log: when, how bad, who, what.
FORMAT = "%(asctime)s %(levelname)s %(name)s: %(message)s"
#: The runtime's own log file is moved aside past this size; one earlier file is kept.
RUNTIME_LOG_BYTES = 2 * 1024 * 1024
#: The most a read takes from the end of a log, whatever ``lines`` asks for.
READ_BYTES = 512 * 1024

_handler: Optional[logging.Handler] = None


# ── the runtime's own log ────────────────────────────────────────────────────

def runtime_log_path() -> Path:
    """Where the runtime's log is kept. ``MODELS_LOG_FILE`` names a file the
    runtime's output already goes to (the hub that started it sends stdout
    and stderr there); without it the runtime writes the file itself."""
    pinned = (os.environ.get("MODELS_LOG_FILE") or "").strip()
    return Path(pinned) if pinned else app_settings.MODELS_DIR / ".logs" / ".runtime.log"


def setup() -> None:
    """Log lines carry their time, and httpx does not write a line per
    request: a download's signed address is long and nobody else's to read."""
    level = os.environ.get("MODELS_LOG_LEVEL", "INFO")
    logging.basicConfig(level=level, format=FORMAT)
    # The service's own lines keep their level wherever it is loaded from.
    log.setLevel(level)
    logging.getLogger("httpx").setLevel(logging.WARNING)


def install() -> None:
    """Start writing the log file, unless ``MODELS_LOG_FILE`` says the
    output is kept already. Never fatal: a folder that cannot be written
    leaves the runtime with the output it had."""
    global _handler
    if _handler is not None or (os.environ.get("MODELS_LOG_FILE") or "").strip():
        return
    path = runtime_log_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        handler = RotatingFileHandler(path, maxBytes=RUNTIME_LOG_BYTES, backupCount=1, encoding="utf-8")
    except OSError as exc:
        log.warning("the runtime's log cannot be written to %s: %s", path, exc)
        return
    handler.setFormatter(logging.Formatter(FORMAT))
    logging.getLogger().addHandler(handler)
    # uvicorn's own loggers do not pass their lines up once it has set them up.
    if not logging.getLogger("uvicorn").propagate:
        logging.getLogger("uvicorn").addHandler(handler)
    _handler = handler


def uninstall() -> None:
    global _handler
    if _handler is None:
        return
    for name in ("", "uvicorn"):
        logging.getLogger(name).removeHandler(_handler)
    _handler.close()
    _handler = None


# ── reading ──────────────────────────────────────────────────────────────────

def _stamp(seconds: float) -> str:
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat()


def read_tail(path: Path, lines: int = 500) -> Dict[str, Any]:
    """The last ``lines`` lines of a log: ``text``, the file's
    ``size_bytes`` and ``modified_at``, and ``truncated`` when the file
    holds more than was returned. A file that is not there reads as empty."""
    try:
        stat = path.stat()
        with open(path, "rb") as fh:
            fh.seek(max(0, stat.st_size - READ_BYTES))
            data = fh.read()
    except OSError:
        return {"text": "", "size_bytes": 0, "modified_at": None, "truncated": False}
    rows = data.decode("utf-8", errors="replace").splitlines()
    cut = stat.st_size > len(data)
    if cut and rows:
        rows = rows[1:]  # the read began inside this line
    truncated = cut or len(rows) > lines
    return {"text": "\n".join(rows[-lines:]), "size_bytes": stat.st_size,
            "modified_at": _stamp(stat.st_mtime), "truncated": truncated}


def model_logs() -> List[Dict[str, Any]]:
    """Every model that has a log: the output of its server from the last
    time it was loaded, or tried."""
    out: List[Dict[str, Any]] = []
    folder = app_settings.MODELS_DIR / ".logs"
    try:
        files = sorted(folder.glob("*.log"))
    except OSError:
        return out
    for f in files:
        if f.name.startswith("."):
            continue
        name = f.name[:-len(".log")]
        try:
            stat = f.stat()
        except OSError:
            continue
        error = app_speech_models.state.load_errors.get(name)
        out.append({"name": name, "size_bytes": stat.st_size, "modified_at": _stamp(stat.st_mtime),
                    "loaded": name in app_speech_models.state.loaded, "failed": error is not None})
    return out


@router.get("/logs", dependencies=app_core.auth)
async def get_logs(model: str = "", lines: int = Query(default=500, ge=1, le=5000)) -> Dict[str, Any]:
    """The end of the runtime's own log, or with ``model`` (a model's name or
    file) of that model's server; ``models`` lists the models that have one."""
    wanted = model.strip()
    if wanted:
        name = app_speech_models.model_name(app_speech_models._safe_file(wanted))
        path = app_speech_models._log_path(name)
        if not path.is_file():
            raise HTTPException(status_code=404, detail=f"{name} has no log: it has not been loaded yet")
        source = name
    else:
        path, source = runtime_log_path(), "runtime"
    return {"source": source, "path": str(path), **read_tail(path, lines), "models": model_logs()}


# ── why a model did not load ─────────────────────────────────────────────────

def _failures_file() -> Path:
    return app_settings.MODELS_DIR / ".logs" / ".load-errors.json"


def _write_failures() -> None:
    path = _failures_file()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(path.name + ".tmp")
        tmp.write_text(json.dumps(app_speech_models.state.load_errors), encoding="utf-8")
        tmp.replace(path)
    except OSError as exc:  # the page still has it until the next restart
        log.warning("could not write %s: %s", path, exc)


def load_failures() -> None:
    """What did not load before the last restart: the rows of the Models
    page keep saying why until the model loads or is deleted."""
    try:
        data = json.loads(_failures_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    app_speech_models.state.load_errors = {
        str(k): v for k, v in (data.items() if isinstance(data, dict) else ()) if isinstance(v, dict)}


def remember_failure(name: str, why: Dict[str, Any]) -> None:
    app_speech_models.state.load_errors[name] = {**why, "at": app_core._now()}
    _write_failures()


def forget_failure(name: str) -> None:
    if app_speech_models.state.load_errors.pop(name, None) is not None:
        _write_failures()


_UNKNOWN_ARCH_RE = re.compile(r"unknown model architecture: '([^']*)'")
#: mlx-lm, for a ``model_type`` this version has no code for.
_MLX_UNKNOWN_TYPE_RE = re.compile(r"Model type (\S+) not supported")
_MEMORY_RE = re.compile(r"(?i)out of memory|failed to allocate|unable to allocate|insufficient memory"
                        r"|OutOfDeviceMemory|not enough memory|cannot allocate memory")
_BAD_FILE_RE = re.compile(r"(?i)invalid magic|not a (valid )?gguf|failed to read magic"
                          r"|not within (the )?file bounds|unexpectedly reached end of file|failed to read key")
_PORT_RE = re.compile(r"(?i)address already in use|couldn't bind|could not bind")
_LLAMA_ERROR_RE = re.compile(r"error loading model: (.+)")
#: llama-server's lines: a clock, the level's letter, then the text.
_LLAMA_LEVEL_E_RE = re.compile(r"^\S+\s+E\s+(.+)$")
#: The last line of a Python traceback.
_PY_ERROR_RE = re.compile(r"^([A-Za-z_][\w.]*(?:Error|Exception|Exit|Interrupt)): (.+)$")


def failure(text: str, *, engine: str = "llama", engine_version: Optional[str] = None) -> Optional[Dict[str, Any]]:
    """Why a model server did not come up, read off its log: ``code`` (one
    the Models page has words for) and ``message``. None when the log names
    no reason."""
    runner = "llama.cpp" + (f" {engine_version}" if engine_version else "") if engine == "llama" else f"the {engine} engine"
    m = _UNKNOWN_ARCH_RE.search(text)
    if m:
        return {"code": "unknown_architecture", "architecture": m.group(1), "engine_version": engine_version,
                "engine_label": runner,
                "message": f"{runner} does not know the model architecture '{m.group(1)}'. The file is not a "
                           "model this engine runs: it was made for another engine (or is only a part of a "
                           "model), or it is newer than this build"}
    m = _MLX_UNKNOWN_TYPE_RE.search(text)
    if m:
        arch = m.group(1).rstrip(".")
        return {"code": "unknown_architecture", "architecture": arch, "engine_version": None, "engine_label": "mlx-lm",
                "message": f"mlx-lm does not know the model architecture '{arch}'. The model is newer than the "
                           "installed mlx-lm, or made for another runtime"}
    if _MEMORY_RE.search(text):
        return {"code": "out_of_memory",
                "message": "not enough memory for the model at this context length; load it with a shorter "
                           "context or fewer GPU layers, or unload another model first"}
    if _BAD_FILE_RE.search(text):
        return {"code": "bad_file",
                "message": "the file is not a whole GGUF file (a download that broke, or not a GGUF at all); "
                           "delete it and download it again"}
    if _PORT_RE.search(text):
        return {"code": "port_in_use", "message": "the model server could not take its port; try again"}
    rows = [r.strip() for r in text.splitlines() if r.strip()]
    for row in rows:
        m = _LLAMA_ERROR_RE.search(row)
        if m:
            return {"code": "load_error", "message": m.group(1).strip()}
    for row in reversed(rows):
        m = _PY_ERROR_RE.match(row)
        if m:
            return {"code": "load_error", "message": row}
    errors = [m.group(1).strip() for m in map(_LLAMA_LEVEL_E_RE.match, rows) if m]
    if errors:
        return {"code": "load_error", "message": errors[0]}
    return None
