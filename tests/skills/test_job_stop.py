"""Stopping background jobs: from the card, by the agent, across processes, and with
the jobs a background sub-agent started."""

import asyncio
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

import jobs
from agents.assistant import background as bg
from jobs import runner
from jobs.store import Job, MemoryJobStore
from skills.jobs.workflows import stop as stop_command

pytestmark = pytest.mark.asyncio

USER = {"configurable": {"user_id": "u1", "thread_id": "t1"}}


async def settle() -> None:
    while runner._tasks:
        await asyncio.gather(*list(runner._tasks), return_exceptions=True)


@pytest.fixture(autouse=True)
def memory_store(monkeypatch: pytest.MonkeyPatch) -> MemoryJobStore:
    store = MemoryJobStore()
    monkeypatch.setattr(runner, "_store", store)
    return store


@pytest.fixture
def ended(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    told: list[str] = []
    monkeypatch.setattr(runner, "_on_end", [lambda job_id, _: told.append(job_id)])
    return told


async def forever(config: Any) -> str:
    await jobs.report_progress(config, "reading page 3")
    await asyncio.Event().wait()
    return "never"


async def test_the_user_stops_a_job_and_the_agent_hears_next_turn(ended: list[str]) -> None:
    job = await jobs.start("papers podcast", {}, USER, forever)
    await asyncio.sleep(0)
    await jobs.stop_job(job.id, "u1", by="user")
    await settle()
    stopped = await jobs.store().get(job.id)
    assert stopped and stopped.status == "stopped" and not stopped.notified
    assert ended == []  # no reply of its own; the next turn carries the notice
    [pending] = await bg.pending_events([], USER)
    text = bg.event_message(pending).content
    assert 'status="stopped"' in text and "stopped by the user" in text and "reading page 3" in text


async def test_the_agent_stops_a_job_with_a_command(ended: list[str]) -> None:
    job = await jobs.start("research deep", {}, USER, forever)
    await asyncio.sleep(0)
    assert "Stopping" in await stop_command(job.id, USER)
    await settle()
    stopped = await jobs.store().get(job.id)
    assert stopped and stopped.status == "stopped" and stopped.notified  # it asked, so it knows
    assert ended == [] and await bg.pending_events([], USER) == []
    assert "is stopped" in await stop_command(job.id, USER)
    assert "was stopped" in await bg.describe_job(job.id, USER)


async def test_only_the_owner_can_stop_a_job() -> None:
    job = await jobs.start("research deep", {}, USER, forever)
    with pytest.raises(jobs.JobError):
        await jobs.stop_job(job.id, "someone-else", by="user")
    assert "No job" in await stop_command("job-nope", USER)
    await jobs.stop_job(job.id, "u1", by="user")
    await settle()


async def test_stopping_an_ended_job_changes_nothing() -> None:
    async def quick(config: Any) -> str:
        return "done"

    job = await jobs.start("web search", {}, USER, quick)
    await settle()
    assert (await jobs.stop_job(job.id, "u1", by="user")).status == "done"
    assert "already ended" in await stop_command(job.id, USER)


async def test_another_process_stops_a_job_through_the_store() -> None:
    job = await jobs.start("papers podcast", {}, USER, forever)
    await asyncio.sleep(0)
    # Another process records the request; this one finds it at its next stop check.
    assert await jobs.store().request_stop(job.id, "user")
    assert (await jobs.store().get(job.id)).status == "running"  # type: ignore[union-attr]
    await jobs.apply_stops()
    await settle()
    assert (await jobs.store().get(job.id)).status == "stopped"  # type: ignore[union-attr]


async def test_stopping_a_background_sub_agent_stops_its_jobs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(runner.settings, "ASSISTANT_MAX_JOBS_PER_USER", 5)
    parent = await jobs.start("agent:research", {"agent": "research-1"}, USER, forever)
    child_config = {"configurable": {**USER["configurable"], "subagent_thread": "research-1"}}
    child = await jobs.start("papers podcast", {}, child_config, forever)
    other = await jobs.start("web read", {}, USER, forever)
    await asyncio.sleep(0)
    await jobs.stop_job(parent.id, "u1", by="user")
    for _ in range(20):  # `other` keeps running, so wait for the stopped two only
        await asyncio.sleep(0)
    store = jobs.store()
    p, c, o = [await store.get(j.id) for j in (parent, child, other)]
    assert p and p.status == "stopped" and not p.notified  # the user hears of the sub-agent
    assert c and c.status == "stopped" and c.notified  # its job is told with it
    assert o and o.status == "running"
    await jobs.stop_job(other.id, "u1", by="user")
    await settle()


async def test_a_stopped_job_whose_process_died_is_not_resumed(
    memory_store: MemoryJobStore,
) -> None:
    job = Job(id="job-dead", user_id="u1", thread_id="t1", workflow="papers podcast", args={})
    await memory_store.create(job)
    await memory_store.request_stop(job.id, "user")
    job.updated_at = datetime.now(UTC) - timedelta(seconds=runner.STALE_SECONDS + 5)
    assert await jobs.sweep() == []
    swept = await memory_store.get(job.id)
    assert swept and swept.status == "stopped" and not swept.notified
