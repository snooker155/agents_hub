"""What the agents image holds for a coding agent to check its work with.

In docker mode an agent's commands, and the maintenance loop's test run
(common/system_workspace.py ``run_tests``), happen in that image. It is built
from the ``agents`` target of the repository's Dockerfile, read here as text:
building an image is not something a unit test does.
"""
from __future__ import annotations

from pathlib import Path

DOCKERFILE = Path(__file__).resolve().parents[1] / "Dockerfile"


def _agents_stage() -> str:
    text = DOCKERFILE.read_text()
    start = text.index("AS agents\n")
    following = text.find("\nFROM ", start)
    return text[start:following if following != -1 else len(text)]


def test_the_agents_image_has_node_and_npm():
    text = DOCKERFILE.read_text()
    stage = _agents_stage()
    assert "FROM node:22-bookworm-slim AS node" in text
    assert "COPY --from=node /usr/local/bin/node /usr/local/bin/node" in stage
    assert "/usr/local/bin/npm" in stage and "/usr/local/bin/npx" in stage


def test_the_agents_image_has_pytest_for_the_test_runs_made_in_it():
    from common import system_workspace as sw
    import inspect

    assert "pip install" in _agents_stage() and "pytest" in _agents_stage()
    # The reason it has to: the loop's docker runner is `python -m pytest` in this image.
    assert '"-m", "pytest"' in inspect.getsource(sw.run_tests)


def test_node_is_the_version_the_frontend_is_built_with():
    frontend = (DOCKERFILE.parent / "dashboard" / "frontend" / "Dockerfile").read_text()
    assert "FROM node:22-" in frontend, "the frontend moved to another Node: move the agents image with it"
