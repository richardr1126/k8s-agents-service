"""Compaction through the HTTP endpoints: announced on the stream, shown and kept by later runs."""

import asyncio
import json
from collections.abc import AsyncIterator
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, patch

import httpx
import pytest
import pytest_asyncio
from agui_fakes import ScriptedChatModel
from langchain_core.messages import AIMessage, BaseMessage
from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, StateGraph
from langgraph.prebuilt import ToolNode

from agents.agents import DEFAULT_AGENT, Agent
from agents.assistant import follow_ups
from agents.compaction import SUMMARY_MESSAGE_ID, CompactionManager
from agents.tool_loop import ToolLoopState, run_tool_loop_turn, send_pending_tool_calls
from core import settings
from service import app, live_runs

pytestmark = pytest.mark.asyncio

SEEN: list[list[BaseMessage]] = []


def _reply(messages: list[BaseMessage]) -> AIMessage:
    if str(messages[0].content).startswith("You compact"):
        return AIMessage(content="SUMMARY")
    SEEN.append(messages)
    return AIMessage(content="answer", id=f"answer-{len(SEEN)}")


MODEL = ScriptedChatModel(responder=_reply)


def _graph() -> Any:
    async def call(state: ToolLoopState, config: RunnableConfig) -> dict:
        return await run_tool_loop_turn(
            state=state,
            config=config,
            summary_model=MODEL,
            model_runnable_with_tools=_Runnable(),
            model_runnable_without_tools=_Runnable(),
            compaction_manager=CompactionManager(),
        )

    graph = StateGraph(ToolLoopState)
    graph.add_node("model", call)
    graph.add_node("tools", ToolNode([]))
    graph.set_entry_point("model")
    graph.add_edge("tools", "model")
    graph.add_conditional_edges("model", send_pending_tool_calls, ["tools", END])
    return graph.compile(checkpointer=InMemorySaver())


class _Runnable:
    async def ainvoke(self, state: Any, config: Any = None) -> Any:
        return await MODEL.ainvoke(state["messages"], config)


@pytest_asyncio.fixture
async def client() -> AsyncIterator[httpx.AsyncClient]:
    SEEN.clear()
    agents = {DEFAULT_AGENT: Agent(description="a", graph=_graph())}
    with (
        patch.dict("agents.agents.agents", agents, clear=True),
        patch.dict("service.agui._prototypes", clear=True),
        patch.object(settings, "AVAILABLE_MODELS", {"fake"}),
        patch.object(settings, "DEFAULT_MODEL", "fake"),
        patch.object(settings, "AUTH_SECRET", None),
        patch("service.compaction.get_model", lambda _: MODEL),
        patch("service.compaction.context_window", lambda _: 100_000),
    ):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
            yield c


async def _send(
    client: httpx.AsyncClient, id: str, text: str, state: Any = None
) -> list[dict[str, Any]]:
    body = {
        "threadId": "t",
        "runId": f"run-{id}",
        "state": state or {},
        "messages": [{"id": id, "role": "user", "content": text}],
        "tools": [],
        "context": [],
        "forwardedProps": {"user_id": "u", "model": "fake"},
    }
    res = await client.post(f"/{DEFAULT_AGENT}/ag-ui", json=body)
    assert res.status_code == 200, res.text
    return [json.loads(line[6:]) for line in res.text.splitlines() if line.startswith("data: ")]


async def _compact(client: httpx.AsyncClient, **extra: Any) -> httpx.Response:
    return await client.post("/thread/compact", json={"thread_id": "t", "user_id": "u", **extra})


async def test_an_automatic_compaction_is_announced_and_listed(client: httpx.AsyncClient) -> None:
    await _send(client, "h1", "x" * 8000)
    await _send(client, "h2", "x" * 8000)
    with patch.object(settings, "AGENT_COMPACTION_MAX_TOKENS", 5_000):
        events = await _send(client, "h3", "more")
    custom = [e["value"]["status"] for e in events if e["type"] == "CUSTOM"]
    assert custom == ["started", "finished"]
    # The summary is the model's alone; the reply is all the stream shows.
    text = "".join(e["delta"] for e in events if e["type"] == "TEXT_MESSAGE_CONTENT")
    assert text == "answer"
    assert SEEN[-1][0].id == SUMMARY_MESSAGE_ID

    res = await client.post("/thread/context", json={"thread_id": "t", "user_id": "u"})
    context = res.json()
    [compaction] = context["compactions"]
    assert (compaction["turnId"], compaction["afterTurn"]) == ("h3", False)
    assert (context["supported"], context["windowTokens"], context["jobs"]) == (True, 100_000, [])


async def test_a_manual_compaction_holds_whatever_state_the_client_echoes(
    client: httpx.AsyncClient,
) -> None:
    await _send(client, "h1", "x" * 20_000)
    await _send(client, "h2", "x" * 20_000)
    res = await _compact(client, instructions="keep x", model="retired")
    assert res.status_code == 200, res.text
    assert res.json()["compactions"][0]["trigger"] == "manual"

    await _send(client, "h3", "more", state={"compactions": [], "messages": []})
    assert SEEN[-1][0].id == SUMMARY_MESSAGE_ID
    history = (await client.post("/history", json={"thread_id": "t"})).json()["messages"]
    assert [m["id"] for m in history if m["role"] == "user"] == ["h1", "h2", "h3"]


async def test_compacting_refuses_what_it_cannot_do(client: httpx.AsyncClient) -> None:
    assert (await _compact(client)).status_code == 422
    assert (await _compact(client, agent_id="nope")).status_code == 404
    with patch.object(live_runs, "running", lambda _: True):
        assert (await _compact(client)).status_code == 409
    async with follow_ups.thread_compaction("t"):
        assert (await _compact(client)).status_code == 409
        revert = {"thread_id": "t", "message_id": "h1"}
        assert (await client.post("/thread/revert", json=revert)).status_code == 409
        res = await client.request("DELETE", "/thread", json={"thread_id": "t"})
        assert res.status_code == 409
    assert not follow_ups.compacting("t")


async def test_a_summary_that_fails_changes_nothing(client: httpx.AsyncClient) -> None:
    await _send(client, "h1", "x" * 20_000)
    await _send(client, "h2", "x" * 20_000)

    def broken(_: Any) -> Any:
        raise RuntimeError("provider down")

    with patch("service.compaction.get_model", broken):
        assert (await _compact(client)).status_code == 502
    res = await client.post("/thread/context", json={"thread_id": "t", "user_id": "u"})
    assert res.json()["compactions"] == []


async def _answered() -> None:
    """Waits for the thread's follow-up to finish."""
    for _ in range(100):
        if not follow_ups.busy("t"):
            return
        await asyncio.sleep(0.01)
    raise AssertionError("the follow-up never finished")


async def test_a_job_that_ends_while_compacting_is_answered_from_the_summary(
    client: httpx.AsyncClient,
) -> None:
    await _send(client, "h1", "x" * 20_000)
    await _send(client, "h2", "x" * 20_000)
    ended = [SimpleNamespace(id="job-1")]

    async def unnotified(*_: Any) -> list[SimpleNamespace]:
        return ended if len(SEEN) < 3 else []

    store = SimpleNamespace(unnotified=unnotified, running_on=AsyncMock(return_value=[]))
    configurable = {"user_id": "u", "thread_id": "t", "model": "fake"}

    def summarizing(_: Any) -> Any:
        # The job ends while the summary is being written.
        follow_ups.schedule("u", "t", configurable)
        return MODEL

    with (
        patch("jobs.store", lambda: store),
        patch("agents.assistant.subagent_jobs.deliver", AsyncMock(return_value=False)),
    ):
        with patch("service.compaction.get_model", summarizing):
            assert (await _compact(client)).status_code == 200
        await _answered()

    assert len(SEEN) == 3
    assert SEEN[-1][0].id == SUMMARY_MESSAGE_ID
    history = (await client.post("/history", json={"thread_id": "t"})).json()["messages"]
    assert history[-1]["id"] == "answer-3"


@pytest.mark.parametrize("failed", [False, True])
async def test_compacting_leaves_the_next_step_as_it_was(
    client: httpx.AsyncClient, failed: bool
) -> None:
    from agents import get_agent

    graph: Any = get_agent(DEFAULT_AGENT)
    config = {"configurable": {"thread_id": "t", "user_id": "u"}}
    await _send(client, "h1", "x" * 20_000)
    await _send(client, "h2", "x" * 20_000)
    if failed:
        with patch.object(_Runnable, "ainvoke", AsyncMock(side_effect=RuntimeError("down"))):
            await _send(client, "h3", "more")
    before = (await graph.aget_state(config)).next
    assert bool(before) is failed
    assert (await _compact(client)).status_code == 200
    assert (await graph.aget_state(config)).next == before
