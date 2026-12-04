from typing import Any

import pytest
from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, ToolMessage
from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, StateGraph
from langgraph.prebuilt import ToolNode

import jobs
from agents.assistant.live_work import live_work
from agents.compaction import (
    SUMMARY_MESSAGE_ID,
    Compaction,
    CompactionError,
    CompactionManager,
    _kept,
    choose_cut,
    context_tokens,
    current,
    transcripts,
    trigger_tokens,
    view,
)
from agents.delegation import task_result
from agents.tool_loop import ToolLoopState, run_tool_loop_turn, send_pending_tool_calls
from jobs.store import Job, MemoryJobStore
from service import compaction as service
from service.revert import revert_thread

LIMIT = RunnableConfig(configurable={"compaction_trigger_tokens": 100})


class _Model:
    def __init__(self, *replies: Any) -> None:
        self.replies = list(replies)
        self.seen: list[Any] = []

    async def ainvoke(self, state: Any, _config: Any = None) -> AIMessage:
        self.seen.append(state)
        reply = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
        if isinstance(reply, Exception):
            raise reply
        return reply.model_copy()


def human(id: str, text: str = "question") -> HumanMessage:
    return HumanMessage(id=id, content=text)


def ai(id: str, text: str = "answer", tokens: int | None = None, calls: tuple = ()) -> AIMessage:
    usage: Any = (
        {"input_tokens": tokens, "output_tokens": 0, "total_tokens": tokens} if tokens else None
    )
    return AIMessage(
        id=id,
        content=text,
        usage_metadata=usage,
        tool_calls=[{"name": "run", "args": {"command": c}, "id": c} for c in calls],
    )


def result(id: str, text: str = "facts") -> ToolMessage:
    return ToolMessage(id=f"r-{id}", tool_call_id=id, name="run", content=text)


def made(through: str, at: str, summary: str = "the summary") -> Compaction:
    return Compaction(
        id="compaction-1",
        summary=summary,
        through=through,
        at=at,
        trigger="auto",
        tokens_before=10,
        created_at=0,
    )


def ids(messages: list[BaseMessage] | None) -> list[str | None]:
    return [m.id for m in messages or []]


LONG = [human("h1"), ai("a1"), human("h2"), ai("a2", tokens=110), human("h3")]


@pytest.mark.asyncio
async def test_compacts_to_a_summary_and_the_recent_turns() -> None:
    model = _Model(AIMessage(content="rolled summary"))
    outcome = await CompactionManager().prepare(
        summary_model=model, state={"messages": LONG}, config=LIMIT
    )
    assert outcome.compactions is not None
    [made_now] = outcome.compactions
    assert (made_now["summary"], made_now["at"], made_now["trigger"]) == (
        "rolled summary",
        "h3",
        "auto",
    )
    assert made_now["tokens_before"] >= 110
    kept = outcome.invoke_state["messages"]
    assert kept[0].id == SUMMARY_MESSAGE_ID and "rolled summary" in kept[0].content
    assert ids(kept[1:]) == ids(LONG[1 + ids(LONG).index(made_now["through"]) :])
    assert kept[-1].id == "h3"


@pytest.mark.asyncio
async def test_a_compaction_stays_in_effect_on_later_calls() -> None:
    # a2's usage counted the whole conversation; it must not compact again.
    state = {"messages": LONG, "compactions": [made("a1", "h3")]}
    roomy = RunnableConfig(configurable={"compaction_trigger_tokens": 50_000})
    outcome = await CompactionManager().prepare(
        summary_model=_Model(AIMessage(content="x")), state=state, config=roomy
    )
    assert outcome.compactions is None
    assert ids(outcome.invoke_state["messages"]) == [SUMMARY_MESSAGE_ID, "h2", "a2", "h3"]


def test_usage_from_before_a_compaction_is_not_counted() -> None:
    assert context_tokens(LONG, None) >= 110
    big = [*LONG[:3], ai("a2", tokens=900_000), human("h3")]
    assert context_tokens(big, made("a1", "h3")) < 10_000
    assert context_tokens([*big, ai("a3", tokens=777)], made("a1", "h3")) == 777


@pytest.mark.asyncio
async def test_a_second_compaction_rolls_only_the_new_messages_in() -> None:
    messages = [*LONG, ai("a3", tokens=200), human("h4", "newest")]
    model = _Model(AIMessage(content="second"))
    outcome = await CompactionManager().prepare(
        summary_model=model,
        state={"messages": messages, "compactions": [made("a1", "h2", "first summary")]},
        config=LIMIT,
    )
    assert [c["summary"] for c in outcome.compactions or []] == ["first summary", "second"]
    prompt = str(model.seen[0][1].content)
    assert "first summary" in prompt and prompt.count("[assistant]") <= 2


@pytest.mark.asyncio
async def test_a_failed_summary_leaves_the_conversation_as_it_was() -> None:
    outcome = await CompactionManager().prepare(
        summary_model=_Model(RuntimeError("down")), state={"messages": LONG}, config=LIMIT
    )
    assert outcome.compactions is None
    assert outcome.invoke_state["messages"] == LONG


@pytest.mark.asyncio
async def test_skips_when_disabled() -> None:
    model = _Model(AIMessage(content="x"))
    state = {"messages": LONG}
    config = RunnableConfig(
        configurable={"compaction_enabled": False, "compaction_trigger_tokens": 100}
    )
    outcome = await CompactionManager().prepare(summary_model=model, state=state, config=config)
    assert outcome.invoke_state is state and not model.seen


def test_the_cut_never_parts_a_call_from_its_result() -> None:
    messages = [
        human("h1"),
        ai("a1", calls=("c1", "c2")),
        result("c1", "x" * 8000),
        result("c2", "x" * 8000),
        ai("a2", calls=("c3",)),
        result("c3", "x" * 400),
        ai("a3", calls=("c4",)),
        result("c4"),
    ]
    for keep in (0, 50, 200, 3000, 100_000):
        cut = choose_cut(messages, 0, keep)
        assert cut is None or isinstance(messages[cut], AIMessage | HumanMessage)
        if cut is not None:
            called = {
                c["id"] for m in messages[cut:] if isinstance(m, AIMessage) for c in m.tool_calls
            }
            assert all(
                m.tool_call_id in called for m in messages[cut:] if isinstance(m, ToolMessage)
            )
    assert choose_cut(messages, 0, 200) == 4


def test_a_cut_inside_a_turn_keeps_the_users_request() -> None:
    messages = [
        human("h1", "the request"),
        ai("a1", calls=("c1",)),
        result("c1"),
        ai("a2", calls=("c2",)),
        result("c2"),
    ]
    kept = view(messages, made("r-c1", "r-c2"))
    assert ids(kept) == [SUMMARY_MESSAGE_ID, "h1", "a2", "r-c2"]


def test_a_compaction_whose_messages_are_gone_is_ignored() -> None:
    assert current({"messages": LONG, "compactions": [made("gone", "h3")]}) is None


def test_manual_cut_keeps_the_last_turn() -> None:
    messages = [human("h1"), ai("a1"), human("h2", "x" * 99_999), ai("a2")]
    assert choose_cut(messages, 0, 100, whole_turns=True) == 2
    assert choose_cut(messages[:2], 0, 100, whole_turns=True) is None
    assert choose_cut(messages, 2, 100, whole_turns=True) is None


def test_transcripts_show_calls_and_notices_and_split_long_ones() -> None:
    messages = [
        human("h1", "ask"),
        ai("a1", "", calls=("web search x",)),
        result("web search x", "found it"),
        human("job-event-job-1", "job ended"),
    ]
    [text] = transcripts(messages, 10_000)
    assert "web search x" in text and "[result of run]\nfound it" in text
    assert "[system notice]\njob ended" in text
    assert len(transcripts(messages, 20)) == 4


def test_the_trigger_follows_the_window_up_to_a_ceiling() -> None:
    assert trigger_tokens(100_000) == 70_000
    assert trigger_tokens(1_000_000) == 150_000


@pytest.mark.asyncio
async def test_live_work_lists_running_jobs_and_sub_agents(monkeypatch: pytest.MonkeyPatch) -> None:
    store = MemoryJobStore()
    monkeypatch.setattr("jobs.runner._store", store)
    for job in (
        Job("job-1", "u", "t", "papers.podcast", {"topic": "k3s"}),
        Job("job-2", "u", "t", "web.read", {}, agent="research-1"),
        Job("job-3", "u", "t", "done.job", {}, status="done"),
        Job("job-4", "u", "other", "other.chat", {}),
        Job("job-5", "someone", "t", "other.user", {}),
    ):
        await store.create(job)
    assert jobs.store() is store
    config: Any = {"configurable": {"user_id": "u", "thread_id": "t"}}
    messages = [task_result("c", "run", "research", "Look at k3s", "ok", thread_id="research-1")]
    text = await live_work(messages, config)
    assert "job-1" in text and "topic=k3s" in text and "started by sub-agent research-1" in text
    assert "- research-1 (research): Look at k3s" in text
    assert not any(j in text for j in ("job-3", "job-4", "job-5"))

    mine: Any = {
        "configurable": {
            "user_id": "u",
            "thread_id": "t",
            "assistant_subagent": True,
            "subagent_thread": "research-1",
        }
    }
    text = await live_work([], mine)
    assert "job-2" in text and "job-1" not in text


@pytest.mark.asyncio
async def test_live_work_reaches_a_compacted_model_and_its_failure_does_not_stop_the_run() -> None:
    state = {"messages": LONG, "compactions": [made("a1", "h3")]}
    roomy = RunnableConfig(configurable={"compaction_trigger_tokens": 50_000})

    async def live() -> str:
        return "Background jobs still running: job-1"

    async def broken() -> str:
        raise RuntimeError("database down")

    for source, shown in ((live, True), (broken, False)):
        outcome = await CompactionManager().prepare(
            summary_model=None, state=state, config=roomy, live=source
        )
        assert ("job-1" in outcome.invoke_state["messages"][0].content) is shown


# --- Through a real graph and checkpointer ---


def build(model: _Model) -> Any:
    async def call(state: ToolLoopState, config: RunnableConfig) -> dict:
        return await run_tool_loop_turn(
            state=state,
            config=config,
            summary_model=_Model(AIMessage(content="auto summary")),
            model_runnable_with_tools=model,
            model_runnable_without_tools=model,
            compaction_manager=CompactionManager(),
        )

    graph = StateGraph(ToolLoopState)
    graph.add_node("model", call)
    graph.add_node("tools", ToolNode([]))
    graph.set_entry_point("model")
    graph.add_edge("tools", "model")
    graph.add_conditional_edges("model", send_pending_tool_calls, ["tools", END])
    return graph.compile(checkpointer=InMemorySaver())


@pytest.mark.asyncio
async def test_manual_compaction_holds_for_later_turns_and_undo_drops_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    model = _Model(AIMessage(content="answer"))
    graph = build(model)
    config: RunnableConfig = {"configurable": {"thread_id": "t"}}
    summary = _Model(AIMessage(content="manual summary"))
    monkeypatch.setattr(service, "get_model", lambda _: summary)
    monkeypatch.setattr(service, "context_window", lambda _: 100_000)

    await graph.ainvoke({"messages": [human("h1")]}, config)
    with pytest.raises(CompactionError, match="nothing to compact"):
        await service.compact_thread(graph, config, "m", "")  # type: ignore[arg-type]
    for i in ("h2", "h3"):
        await graph.ainvoke({"messages": [human(i, "x" * 20_000)]}, config)

    context = await service.compact_thread(graph, config, "m", "the numbers")  # type: ignore[arg-type]
    assert "the numbers" in str(summary.seen[0][1].content)
    [shown] = context.compactions
    assert (shown.turn_id, shown.after_turn, shown.trigger) == ("h3", True, "manual")
    state = await graph.aget_state(config)
    assert not state.next and len(state.values["messages"]) == 6  # the chat keeps them all

    await graph.ainvoke({"messages": [human("h4")]}, config)
    read = model.seen[-1]["messages"]
    assert read[0].id == SUMMARY_MESSAGE_ID and "manual summary" in read[0].content
    assert [m.id for m in read if isinstance(m, HumanMessage)][1:] == ["h3", "h4"]

    # Undoing the message after the compaction keeps it; undoing one it covers drops it.
    await revert_thread(graph, "t", "h4")
    assert current((await graph.aget_state(config)).values) is not None
    await revert_thread(graph, "t", "h2")
    assert current((await graph.aget_state(config)).values) is None


@pytest.mark.asyncio
async def test_low_step_finalize_without_tools_uses_no_tools_runnable() -> None:
    model = _Model(AIMessage(content="final direct answer"))
    state = {"messages": [human("h1")], "remaining_steps": 1}
    args: dict[str, Any] = dict(
        state=state,
        invoke_state={"messages": [human("h1")]},
        response=ai("a1", "", calls=("x",)),
        model_runnable_without_tools=model,
    )
    final = await CompactionManager().resolve_low_step_tool_call(
        **args, config=RunnableConfig(configurable={"min_remaining_steps_for_tool_calls": 5})
    )
    assert final.content == "final direct answer"
    assert "Do not call tools" in model.seen[0]["messages"][-1].content
    kept = await CompactionManager().resolve_low_step_tool_call(
        **args, config=RunnableConfig(configurable={"low_step_guard_enabled": False})
    )
    assert kept is args["response"]


def test_a_job_notice_stays_with_the_request_it_arrived_with() -> None:
    request = HumanMessage(id="h2", content="x" * 4_000)
    notice = HumanMessage(id="job-event-1", content="job done")
    step = AIMessage(id="a2", content="", tool_calls=[{"name": "t", "args": {}, "id": "c"}])
    messages = [
        HumanMessage(id="h1", content="x" * 4_000),
        AIMessage(id="a1", content="ok"),
        request,
        notice,
    ]
    assert choose_cut(messages, 0, 100) == 2
    messages += [step, ToolMessage(id="t", content="r", tool_call_id="c")]
    assert _kept(messages, 4)[:2] == [request, notice]


def test_a_message_longer_than_a_part_is_clipped() -> None:
    [part] = transcripts([HumanMessage(content="x" * 20_000)], 8_000)
    assert len(part) < 8_100
