"""The limit on reviews of one task in a row (tasks/review.py).

The hub starts no review by itself, so the limit is counted where the
reviewer is assigned to a task, by an orchestrator or a person
(``count_start`` from ``tasks.assign.assign_agent_to_task``). A passed
review ends the count, and so does a person assigning the task.
"""
from types import SimpleNamespace

import pytest

from managers import run_manager as rm
from tasks import review
from tasks import service as ts
from tasks.models import TaskStatus


@pytest.fixture
def reviewer_available(monkeypatch):
    """Make the registry resolve the agents these tests assign, without
    depending on the bootstrap seed being loaded in the test's state root."""
    import agents.registry as registry
    monkeypatch.setattr(registry, "get_agent", lambda agent_id: SimpleNamespace(id=agent_id))


def test_count_start_counts_each_review():
    t = ts.create_task("work", status=TaskStatus.resolved)

    assert review.count_start(ts.get_task(t.id)) is None
    assert review.count_start(ts.get_task(t.id)) is None

    assert ts.get_task(t.id).review_cycles == 2


def test_the_limit_refuses_one_more_review():
    t = ts.create_task("work", status=TaskStatus.resolved)
    ts.update_task(t.id, review_cycles=review.MAX_REVIEW_CYCLES)

    refusal = review.count_start(ts.get_task(t.id))

    assert refusal and str(review.MAX_REVIEW_CYCLES) in refusal
    assert ts.get_task(t.id).review_cycles == review.MAX_REVIEW_CYCLES


def test_assigning_the_reviewer_counts_and_stops_at_the_limit(reviewer_available, no_launch):
    from tasks.assign import AssignError, assign_agent_to_task
    from tasks.serialize import task_to_dict
    t = ts.create_task("work", status=TaskStatus.resolved)

    for expected in range(1, review.MAX_REVIEW_CYCLES + 1):
        assign_agent_to_task(t.id, "code_reviewer", None, task_to_dict=task_to_dict)
        assert ts.get_task(t.id).review_cycles == expected
        assert ts.get_task(t.id).status == TaskStatus.reviewing
        ts.update_task(t.id, status=TaskStatus.resolved)

    with pytest.raises(AssignError) as refused:
        assign_agent_to_task(t.id, "code_reviewer", None, task_to_dict=task_to_dict)
    assert refused.value.status == 409 and "Review cycle limit" in refused.value.detail
    assert len(no_launch) == review.MAX_REVIEW_CYCLES
    # The task is blocked for a person, as it was when the hub started reviews itself.
    blocked = ts.get_task(t.id)
    assert blocked.status == TaskStatus.blocked and str(review.MAX_REVIEW_CYCLES) in blocked.blocked_reason


def test_assigning_a_worker_does_not_count(reviewer_available, no_launch):
    from tasks.assign import assign_agent_to_task
    from tasks.serialize import task_to_dict
    t = ts.create_task("work")
    assign_agent_to_task(t.id, "swe_agent", None, task_to_dict=task_to_dict)
    assert ts.get_task(t.id).review_cycles == 0


def test_a_passed_review_ends_the_count(no_launch):
    t = ts.create_task("work", status=TaskStatus.reviewing)
    ts.update_task(t.id, review_cycles=2)
    rid = rm.new_unique_run_id()
    rm.open_run(rid, "code_reviewer", task_id=str(t.id), status="running", link_to_session=False)
    ts.assign_agent(t.id, "code_reviewer", None, run_id=rid)
    ts.update_task(t.id, status=TaskStatus.reviewed)
    rm.close_run(rid, status="completed", exit_code=0)
    rm.finalize_task_from_run(rid, "completed", 0)

    assert ts.get_task(t.id).review_cycles == 0 and ts.get_task(t.id).status == TaskStatus.reviewed


def test_a_failed_review_starts_nobody_and_keeps_the_count(no_launch):
    t = ts.create_task("work", status=TaskStatus.reviewing)
    ts.update_task(t.id, review_cycles=1)
    rid = rm.new_unique_run_id()
    rm.open_run(rid, "code_reviewer", task_id=str(t.id), status="running", link_to_session=False)
    ts.assign_agent(t.id, "code_reviewer", None, run_id=rid)
    ts.block_task(t.id, reason="a.py: wrong")
    rm.close_run(rid, status="completed", exit_code=0)
    rm.finalize_task_from_run(rid, "completed", 0)

    after = ts.get_task(t.id)
    assert after.status == TaskStatus.blocked and after.review_cycles == 1 and no_launch == []


def test_a_person_assigning_the_task_starts_the_count_over():
    from tasks.assign import person_takes_over
    t = ts.create_task("work")
    ts.update_task(t.id, review_cycles=review.MAX_REVIEW_CYCLES)
    person_takes_over(t.id)
    assert ts.get_task(t.id).review_cycles == 0
