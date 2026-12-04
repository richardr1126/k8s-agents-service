"""How full a thread's context is, and compacting it when the user asks."""

from typing import Any, cast

from langchain_core.messages import AIMessage, BaseMessage, HumanMessage
from langchain_core.runnables import RunnableConfig

from agents.compaction import (
    Compaction,
    CompactionError,
    choose_cut,
    compact,
    context_tokens,
    current,
    start_of,
    trigger_tokens,
)
from agents.configurable_model_graph import ConfigurableModelGraph
from core import context_window, get_model
from schema.compaction import CompactionInfo, ContextResponse
from schema.models import AllModelEnum

# A `/compact` keeps the newest turns that fit in this, and always the last one.
MANUAL_KEEP_TOKENS = 4_000


def graph_for(graph: Any, model: AllModelEnum) -> Any:
    return graph.graph_for_model(model) if isinstance(graph, ConfigurableModelGraph) else graph


def supports_compaction(graph: Any) -> bool:
    return "compactions" in getattr(graph, "channels", {}) and {"model", "tools"} <= set(
        getattr(graph, "nodes", {})
    )


def _turn_of(messages: list[BaseMessage], message_id: str) -> tuple[str | None, bool]:
    """The user message whose turn a message is in, and whether the turn had ended there."""
    end = next((i for i, m in enumerate(messages) if m.id == message_id), None)
    if end is None:
        return None, False
    turn = next((m for m in reversed(messages[: end + 1]) if isinstance(m, HumanMessage)), None)
    last = messages[end]
    return (turn.id if turn else None), isinstance(last, AIMessage) and not last.tool_calls


def _info(messages: list[BaseMessage], compaction: Compaction) -> CompactionInfo:
    turn, ended = _turn_of(messages, compaction["at"])
    return CompactionInfo(
        id=compaction["id"],
        summary=compaction["summary"],
        trigger=compaction["trigger"],
        tokens_before=compaction["tokens_before"],
        created_at=compaction["created_at"],
        turn_id=turn,
        after_turn=ended,
    )


def describe(values: Any, model: AllModelEnum, *, supported: bool) -> ContextResponse:
    """The thread's context as the next call with `model` would see it."""
    state = values if isinstance(values, dict) else {}
    messages = list(state.get("messages") or [])
    compaction = current(state)
    window = context_window(model)
    return ContextResponse(
        supported=supported,
        used_tokens=context_tokens(messages, compaction) if messages else 0,
        trigger_tokens=min(trigger_tokens(window), window),
        window_tokens=window,
        compactions=[
            _info(messages, c)
            for c in state.get("compactions") or []
            if any(m.id == c["at"] for m in messages)
        ],
    )


async def compact_thread(
    graph: Any, config: RunnableConfig, model: AllModelEnum, instructions: str
) -> ContextResponse:
    """Compacts an idle thread now. The caller holds the thread."""
    if not supports_compaction(graph):
        raise CompactionError("This chat's agent doesn't support compaction.")
    state = await graph.aget_state(config)
    if any(task.interrupts for task in state.tasks):
        raise CompactionError("Answer the assistant's question first, then compact.")
    messages = list(state.values.get("messages") or [])
    previous = current(state.values)
    cut = choose_cut(messages, start_of(messages, previous), MANUAL_KEEP_TOKENS, whole_turns=True)
    if cut is None:
        raise CompactionError("There's nothing to compact yet.")
    new = await compact(
        model=get_model(model),
        messages=messages,
        previous=previous,
        cut=cut,
        config=config,
        context_window=context_window(model),
        trigger="manual",
        instructions=instructions,
    )
    await graph.aupdate_state(
        config,
        {"compactions": [*(state.values.get("compactions") or []), new]},
        # Whichever node leaves the thread's next step as it is: none after a finished reply.
        as_node="model" if isinstance(messages[-1], AIMessage) else "tools",
    )
    values = (await graph.aget_state(config)).values
    return describe(cast(Any, values), model, supported=True)
