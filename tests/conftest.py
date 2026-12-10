"""
Shared pytest fixtures.

Point the whole state root at a throwaway directory *before* any store module
imports, so the suite never reads or writes the real ``.agents_hub``. Each test
then gets a fresh, empty database via the autouse ``fresh_db`` fixture.

The suite runs against both database backends (docs/scaling.md):

- SQLite (default): every test gets its own file under ``tmp_path``.
- Postgres: set ``AGENTS_HUB_TEST_DATABASE_URL`` to a database the suite may
  empty, e.g. ``postgresql://ah:ah@localhost:5433/agents_hub``. Every test
  starts by truncating every table (the migration ledger excepted) in that
  one database, so it must not be shared with anything else. Tests marked
  ``sqlite_only`` (they open the SQLite file directly or test SQLite's own
  locking) are skipped.

``AGENTS_HUB_DATABASE_URL`` itself is pinned here to the test URL, or to the
empty string, so a developer's ``.env`` can never route the suite at a real
database.
"""
import logging
import os
import tempfile
import threading
from pathlib import Path
from typing import List

# Redirect the state root before common.paths is imported by anything else.
_TEST_ROOT = Path(tempfile.mkdtemp(prefix="agents_hub_tests_"))
os.environ["AGENTS_HUB_ROOT"] = str(_TEST_ROOT)

# The hub runs its own model runtime when no URL names one
# (providers/model_runtime_host.py): a process and a venv the suite must not
# make. Tests of that module turn it back on with a fake spawn.
os.environ["AGENTS_HUB_MODELS_MANAGED"] = "false"

# The suite reads its own empty .env, never the developer's: a hub switched to
# multi mode with an API token made every route test that reads a workspace
# record answer 403, and a blob URL there sent blobs to S3. Settings written
# by a test land in this file too, not in the real one.
_TEST_ENV_FILE = _TEST_ROOT / ".env"
_TEST_ENV_FILE.touch()
os.environ["AGENTS_HUB_ENV_FILE"] = str(_TEST_ENV_FILE)
os.environ["AUTH_MODE"] = "single"
os.environ["AGENTS_HUB_API_TOKEN"] = ""

TEST_DATABASE_URL = os.environ.get("AGENTS_HUB_TEST_DATABASE_URL", "").strip()
os.environ["AGENTS_HUB_DATABASE_URL"] = TEST_DATABASE_URL

# Chat turns run in this process under test (chat/routing.py): the default
# hands every turn to a service replica, a process the suite must not spawn.
# Tests of the routing itself patch ``chat.routing.enabled``.
os.environ.setdefault("AGENTS_HUB_CHAT_EXECUTION", "inprocess")

# A member's machine and Docker sampler (common/host_metrics.py) shells out to
# docker on its own thread; the suite's members do not need it. Its tests
# drive the probes directly.
os.environ["AGENTS_HUB_HOST_METRICS"] = "0"
# Nor does a carrier follow the output of a container the suite only pretends
# to start (instances/carrier.py _follow_container_start).
os.environ["AGENTS_HUB_FOLLOW_CONTAINER_START"] = "0"
# Nor sweep the daemon for left-over carrier containers: the developer's own
# stack may run on it (instances/carrier.py reap_orphan_containers).
os.environ["AGENTS_HUB_CONTAINER_SWEEP"] = "0"

# The backend's route modules import their request models as a top level
# ``models`` package (``from models import TaskCreate``), which only resolves
# with dashboard/backend on the path. Put it there before any test module is
# collected: a test file run on its own used to depend on an earlier file
# having done this, and a stray namespace package called ``models`` from
# another project installed in the same interpreter would otherwise be cached
# first and shadow it.
import sys as _sys

_BACKEND_DIR = str(Path(__file__).resolve().parents[1] / "dashboard" / "backend")
if _BACKEND_DIR not in _sys.path:
    _sys.path.insert(0, _BACKEND_DIR)

import pytest


def pytest_configure(config):
    config.addinivalue_line(
        "markers", "sqlite_only: the test opens the SQLite file directly; skipped on Postgres")
    config.addinivalue_line(
        "markers", "setup_code: the bootstrap checks the real setup code (see setup_code_accepted)")


def pytest_collection_modifyitems(config, items):
    if not TEST_DATABASE_URL:
        return
    skip = pytest.mark.skip(reason="SQLite-specific; the suite is running on Postgres")
    for item in items:
        if "sqlite_only" in item.keywords:
            item.add_marker(skip)


# The Postgres tables the suite empties before every test, listed once: the
# schema is built by the migrations on the first test's startup sequence and
# never changes afterwards, so asking information_schema again for each of the
# thousands of tests is pure overhead. Empty until the tables exist (the very
# first test on a new database finds none), and rebuilt once if a reset fails
# because the list went stale (a test that dropped or created a table itself).
_PG_TABLES: List[str] = []


def _pg_table_names(conn) -> List[str]:
    rows = conn.execute(
        "SELECT table_name FROM information_schema.tables "
        "WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'"
    ).fetchall()
    return [str(r[0]) for r in rows if str(r[0]) != "schema_migrations"]


def _pg_reset_sql(tables: List[str]) -> str:
    """One round trip that empties every table and rewinds the sequences that
    were used. DELETE rather than TRUNCATE: nearly every table is empty before
    nearly every test, and a DELETE on an empty table costs nothing, whereas
    TRUNCATE takes an exclusive lock and allocates new storage for the table
    and each of its indexes, and then waits for the disk at commit; on seventy
    tables that was most of the Postgres run. setval(seq, 1, false) is what
    RESTART IDENTITY did, applied only to sequences that ever advanced
    (last_value is null until the first nextval). Sent as one multi-statement
    string, which Postgres runs as a single implicit transaction."""
    statements = [f"DELETE FROM {name}" for name in tables]
    statements.append(
        "SELECT setval(format('%I.%I', schemaname, sequencename)::regclass, 1, false) "
        "FROM pg_sequences WHERE schemaname = current_schema() AND last_value IS NOT NULL"
    )
    return "; ".join(statements)


def _fresh_database(db, path: Path) -> None:
    """Point the process at an empty database: a new file on SQLite, the one
    shared database emptied on Postgres. Resets the per-thread connections and
    the schema-ready flag either way, so the next ``get_conn()`` runs the
    startup sequence (migrations, legacy JSON import) again."""
    global _PG_TABLES
    db.DB_FILE = path
    db._local = threading.local()
    db._schema_ready = False
    if db.is_postgres():
        # A bare connection, not get_conn(): the startup sequence (migrations
        # and the legacy JSON import) must run only once the tables are empty
        # again, from the first get_conn() the test itself makes.
        conn = db._connect()
        if not _PG_TABLES:
            _PG_TABLES = _pg_table_names(conn)
        if _PG_TABLES:
            try:
                conn.execute(_pg_reset_sql(_PG_TABLES))
            except Exception:  # noqa: BLE001 - the cached table list went stale; rebuild it once
                _PG_TABLES = _pg_table_names(conn)
                if _PG_TABLES:
                    conn.execute(_pg_reset_sql(_PG_TABLES))
        db._local = threading.local()
        db._schema_ready = False


# Settings the developer's own .env may carry that the suite must not
# inherit: dashboard/backend/main.py exports the file into os.environ on
# import (load_dotenv), and common.config.live_setting reads the file first
# and the environment second, so without this a guard test would see the
# operator's "warn" instead of the default "block". The container
# requirement is pinned to its shipped default too, off: the shipped exceptions
# (the SWE agent's run_shell, the orchestrator's delegation) are built on the
# hub in tests, where a requirement that is on would refuse them. A test of
# the strict mode switches the setting on itself.
_PINNED_ENV = {
    "CAPABILITY_GUARD": ("capability_guard", "block"),
    "CAPABILITY_OVERRIDE_REQUIRES_CONTAINER": ("capability_override_requires_container", False),
    # A developer's AGENT_EXECUTION_MODE=docker built ``settings.agent_mode``
    # at import: every launch in the suite went to docker.
    "AGENT_EXECUTION_MODE": ("agent_mode", "local"),
    # A developer's own browser service would answer the "not configured" tests.
    "AGENTS_HUB_BROWSER_URL": ("browser_url", ""),
    "AGENTS_HUB_BROWSER_TOKEN": ("browser_token", ""),
}

# Keys a guard resolves live (common.config.agent_execution_mode and
# capability_guard._container_isolated) with the ``settings`` field as the
# fallback. Hidden from ``read_dot_env`` so a test that monkeypatches
# ``settings.agent_mode`` or ``settings.agent_docker_network`` is answered by
# its patch, not by the developer's AGENT_EXECUTION_MODE=docker, and dropped
# from os.environ even when the shell exported them before the session. The
# web domain policy is read the same way (tools/web.py _live_list): a
# developer's WEB_DENY_DOMAINS="[]" would answer over a patched deny list.
_SETTINGS_BACKED_ENV = frozenset({"AGENT_EXECUTION_MODE", "AGENT_DOCKER_NETWORK",
                                  "WEB_DENY_DOMAINS", "WEB_ALLOW_DOMAINS",
                                  "WEB_DOMAIN_POLICY_ENABLED"})


# The environment as the session started, before any test imported
# dashboard/backend/main.py and its load_dotenv exported the developer's .env
# into os.environ. Keys the file adds on top of this are removed again before
# every test, so a live setting (common.config.live_setting) never answers
# from the operator's file in a test that monkeypatched ``settings``.
_BASE_ENV_KEYS = frozenset(os.environ)

# The export itself is switched off for the session. The fixture below drops
# what it added before each test, but the test whose client fixture imports
# dashboard/backend/main.py first runs that import after its own fixtures,
# so the file's values were live for that one test (a developer's
# WEB_DENY_DOMAINS="[]" let a denied host through). Nothing in the suite
# needs the export; CI has no .env.
import dotenv as _dotenv  # noqa: E402
_dotenv.load_dotenv = lambda *args, **kwargs: False


def _dot_env_keys() -> set:
    try:
        from common.dotenv import read_env
        return set(read_env())
    except Exception:  # noqa: BLE001 - no readable .env, nothing to strip
        return set()


@pytest.fixture(autouse=True)
def cli_selection_isolated(tmp_path, monkeypatch):
    """The CLI's selection (``cli.main._state_file``, under XDG_CONFIG_HOME)
    is the developer's own: a workspace chosen with ``ah workspace use`` must
    not scope ``ah flow list`` and the like in a test. Every test gets an
    empty config home and no selection from the environment, and the cached
    cwd detection is dropped so it is recomputed from the test's own state."""
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "xdg-config"))
    for var in ("AGENTS_HUB_WORKSPACE", "AGENTS_HUB_PROJECT", "AGENTS_HUB_AUTO_WORKSPACE"):
        monkeypatch.delenv(var, raising=False)
    cli = _sys.modules.get("cli.main")
    if cli is not None:
        monkeypatch.setattr(cli, "_detected", None, raising=False)


@pytest.fixture(autouse=True)
def guard_defaults(monkeypatch):
    """Keep the developer's .env out of the tests: every key the file exports
    into os.environ (load_dotenv on the backend import) is dropped again, the
    capability guard and execution mode keys are dropped from what
    ``read_dot_env`` returns, and the guard's ``settings`` fields (built from
    the same file at import) are reset to their defaults. A test that wants another mode sets it on
    ``settings`` or patches ``common.config.read_dot_env`` itself, as before."""
    import common.config as _cfg
    for key in _dot_env_keys() - _BASE_ENV_KEYS:
        monkeypatch.delenv(key, raising=False)
    # The setup wizard (cli/onboard) writes its plan's database URL straight
    # into os.environ, so a test of it left "" behind: on Postgres every later
    # connection a new thread or a subprocess opened went to SQLite.
    monkeypatch.setenv("AGENTS_HUB_DATABASE_URL", TEST_DATABASE_URL)
    real = _cfg.read_dot_env
    for key, (field, default) in _PINNED_ENV.items():
        monkeypatch.delenv(key, raising=False)
        monkeypatch.setattr(_cfg.settings, field, default, raising=False)
    hidden = _SETTINGS_BACKED_ENV | set(_PINNED_ENV)
    for key in _SETTINGS_BACKED_ENV:
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr(_cfg, "read_dot_env", lambda: {k: v for k, v in real().items() if k not in hidden})
    # memory/rag_query.py reads the .env file through its own parser, not
    # through os.environ or common.config, so stripping the keys above does
    # not reach it: a developer's RAG_VECTOR_DB=chroma made every recall in
    # the suite import torch, fetch the embedding model and query the real
    # chroma_db (15 s per test). Its _read_env looks at os.environ first, so
    # a pinned "none" wins over the file; a test that wants RAG on sets both
    # variables itself, as the RAG tests already do.
    monkeypatch.setenv("RAG_VECTOR_DB", "none")
    monkeypatch.setenv("RAG_EMBEDDING_PROVIDER", "none")


@pytest.fixture(autouse=True)
def provider_env_isolated(tmp_path, monkeypatch):
    """Keep the developer's model keys out of the tests, and a key a test
    saves out of the next one: common/provider_env.py reads a file of the
    test's own, and the provider variables and ``settings`` fields it copies
    into the process are put back afterwards."""
    from common import provider_env
    from common.config import settings
    monkeypatch.setattr(provider_env, "ENV_FILE", tmp_path / "provider.env")
    for field in provider_env._SETTINGS_FIELD.values():
        if hasattr(settings, field):
            monkeypatch.setattr(settings, field, getattr(settings, field), raising=False)
    saved = {key: os.environ.get(key) for key in provider_env.PROVIDER_ENV_KEYS}
    # The developer's own model keys reach nothing: a key alone now turns
    # web_search on (tools/web.py effective_search_provider), and a test
    # must never make a live call on it. A test that needs a key saves one.
    for key in ("OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_API_KEY"):
        monkeypatch.delenv(key, raising=False)
        field = provider_env._SETTINGS_FIELD.get(key)
        if field and hasattr(settings, field):
            monkeypatch.setattr(settings, field, None)
    yield
    for key, value in saved.items():
        if value is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = value


@pytest.fixture(autouse=True)
def browser_service_isolated(tmp_path, monkeypatch):
    """Keep the developer's browser service out of the tests: its pid file
    lives under the real ``.agents_hub``, and while that service runs, every
    status probe in the suite found it alive and answered for it."""
    from common import browser_service
    monkeypatch.setattr(browser_service, "STATE_FILE", tmp_path / "browser_service.json")
    monkeypatch.setattr(browser_service, "LOG_FILE", tmp_path / "browser_service.log")


@pytest.fixture(autouse=True)
def fresh_db(tmp_path, monkeypatch):
    """Give every test an isolated, empty database.

    Points ``common.db.DB_FILE`` at a per-test file (SQLite) or empties the
    shared test database (Postgres), and resets the module's per-thread
    connection cache and schema-ready flag so the schema is rebuilt (and the
    empty-dir migration no-ops) against the fresh database.
    """
    import common.db as db

    monkeypatch.setattr(db, "DB_FILE", tmp_path / "test.db")
    _fresh_database(db, tmp_path / "test.db")

    # Neutralise change notifications: with no running event loop, notify_change
    # would otherwise spawn HTTP-relay timers. Patching the relay covers every
    # caller regardless of how it imported notify_change.
    import common.session_broker as sb
    monkeypatch.setattr(sb, "_relay_notify", lambda *a, **k: None)
    monkeypatch.setattr(sb, "_relay_publish", lambda *a, **k: None)

    # Personal workspaces this process made sure of live in the database
    # just emptied (their membership rows), so forget them too.
    from common import personal_workspace
    personal_workspace.forget_cache()

    yield

    # A heartbeat thread a test left behind (a run killed mid-flight) would
    # touch the database of a later test and, worse, run the schema setup on
    # its own connection and mark the schema ready for a file that has none.
    # Stop every one before the next test gets a fresh database.
    try:
        from runtime.entity_heartbeat import EntityHeartbeat
        for thread in threading.enumerate():
            if isinstance(thread, EntityHeartbeat):
                thread.stop()
    except Exception:  # noqa: BLE001 - a teardown guard, never a failure of its own
        logging.getLogger(__name__).debug("heartbeat teardown failed", exc_info=True)
    # The same for the outbox drainer (notify/outbound.py): once a test starts
    # it, it polls the database for the rest of the session.
    # Only a live one: shutdown() joins the queue, which nothing would drain.
    outbound = _sys.modules.get("notify.outbound")
    worker = getattr(outbound, "_worker", None) if outbound is not None else None
    if worker is not None and worker.is_alive():
        outbound.shutdown()  # never raises

    db._schema_ready = False
    db._local = threading.local()


@pytest.fixture
def reopen_db(monkeypatch):
    """A callable that points the process at another empty database (a new
    file on SQLite, the truncated shared one on Postgres) and forces the next
    ``get_conn()`` through the startup sequence, for tests of that sequence."""
    import common.db as db

    def _reopen(path: Path) -> None:
        _fresh_database(db, path)

    return _reopen


@pytest.fixture
def no_launch(monkeypatch):
    """Stub agent_launcher.start_run so container/promotion logic never spawns a
    real subprocess. Returns the list of (task_id, agent_id) launch calls made."""
    calls = []

    def _fake_start_run(task_id, agent_id, params=None, run_id=None):
        calls.append((str(task_id), agent_id))
        return (run_id or "fake-run-id", "fake-session-id")

    import agents.agent_launcher as launcher
    monkeypatch.setattr(launcher, "start_run", _fake_start_run)
    return calls


@pytest.fixture(autouse=True)
def setup_code_accepted(request, monkeypatch):
    """Tests make their first administrator in one call, without the setup
    code (common/identity.py bootstrap_code); the ones about the code itself
    are marked setup_code and get the real check."""
    if request.node.get_closest_marker("setup_code"):
        return
    from common import identity
    monkeypatch.setattr(identity, "check_bootstrap_code", lambda code: True)


@pytest.fixture(autouse=True)
def _no_notification_relay(monkeypatch):
    """A notification made outside the backend process is relayed to the hub
    over HTTP (plans/service.py ``_publish_notification``), and the hub it
    finds is the developer's own on ``localhost:8000``: every notification a
    test made popped up as a toast in their open dashboard ("A task needs
    your approval", for a task that exists in no hub). The in-process publish
    stays; the relay does not leave the suite."""
    from plans import service as plan_service
    real = plan_service._publish_notification

    def _in_process_only(notification):
        from common.session_broker import broker
        loop = getattr(broker, "_loop", None)
        if loop is not None and loop.is_running():
            real(notification)

    monkeypatch.setattr(plan_service, "_publish_notification", _in_process_only)


@pytest.fixture(autouse=True)
def _reset_workspace_context():
    """Every test starts outside any workspace. A run started in process sets
    the workspace on a context var its tools scope by
    (common/workspace_scope.py); a test that left it set would put the next
    test "in" that workspace.

    The same goes for the environment: runtime/agent_run.py, flow_run.py and
    instance_run.py are subprocess entry points that export the run's identity
    into os.environ, and a test that calls their main() in process would leave
    AGENT_WORKSPACE behind for every later test on that worker."""
    from common.workspace_context import _project_ctx, _workspace_ctx
    ws_token, project_token = _workspace_ctx.set(None), _project_ctx.set(None)
    saved_env = {key: os.environ.pop(key, None) for key in _RUN_IDENTITY_ENV}
    yield
    _workspace_ctx.reset(ws_token)
    _project_ctx.reset(project_token)
    for key, value in saved_env.items():
        if value is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = value


# What a runtime entry point exports about the run it is (see above).
_RUN_IDENTITY_ENV = ("AGENT_WORKSPACE", "AGENT_RUN_ID", "AGENT_INSTANCE_ID", "AGENT_LOG_FILE",
                     "AGENTS_HUB_ROLE")
