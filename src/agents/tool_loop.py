"""Shared state and execution helpers for tool-loop style agents."""

from collections.abc import Callable
from typing import Any, Literal, cast

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage, SystemMessage
from langchain_core.runnables import RunnableConfig, RunnableLambda, RunnableSerializable
from langchain_core.tools import BaseTool
from langgraph.graph import END, MessagesState
from langgraph.managed import RemainingSteps
from langgraph.types import Send

from agents.compaction import Compaction, CompactionManager, Live
from service.utils import normalize_messages_for_replay


class ToolLoopState(MessagesState, total=False):
    """Base state for agents that iterate over model -> tools -> model loops."""

    remaining_steps: RemainingSteps
    compactions: list[Compaction]


def wrap_tool_loop_model(
    model: BaseChatModel,
    *,
    tools: list[BaseTool],
    prompt: str,
    bind_tools: bool = True,
    normalize_replay_messages: bool = False,
    prepare_messages: Callable[[list[BaseMessage]], list[BaseMessage]] | None = None,
) -> RunnableSerializable[ToolLoopState, AIMessage]:
    """Build a model runnable with a dynamic system prompt and optional tool binding.

    `prepare_messages` rewrites what the model sees without touching stored state.
    """
    model_runnable = model.bind_tools(tools) if bind_tools else model

    def model_input(state: ToolLoopState) -> list[BaseMessage]:
        messages = list(state["messages"])
        if normalize_replay_messages:
            messages = normalize_messages_for_replay(messages)
        if prepare_messages:
            messages = prepare_messages(messages)
        return [SystemMessage(content=prompt), *messages]

    preprocessor = RunnableLambda(model_input, name="StateModifier")
    return preprocessor | model_runnable  # type: ignore[return-value]


async def run_tool_loop_turn(
    *,
    state: ToolLoopState,
    config: RunnableConfig,
    summary_model: Any,
    model_runnable_with_tools: Any,
    model_runnable_without_tools: Any,
    compaction_manager: CompactionManager,
    context_window: int | None = None,
    live: Live | None = None,
) -> dict[str, Any]:
    """Run one model turn with compaction + low-step tool-call policy.

    `live` describes work still going on, for a model that reads a compacted conversation.
    """
    outcome = await compaction_manager.prepare(
        summary_model=summary_model,
        state=cast(dict[str, Any], state),
        config=config,
        context_window=context_window,
        live=live,
    )
    invoke_state = cast(ToolLoopState, outcome.invoke_state)
    response = cast(AIMessage, await model_runnable_with_tools.ainvoke(invoke_state, config))
    response = await compaction_manager.resolve_low_step_tool_call(
        state=cast(dict[str, Any], state),
        invoke_state=cast(dict[str, Any], invoke_state),
        response=response,
        config=config,
        model_runnable_without_tools=model_runnable_without_tools,
    )
    update: dict[str, Any] = {"messages": [response]}
    if outcome.compactions is not None:
        update["compactions"] = outcome.compactions
    return update


def pending_tool_calls(state: ToolLoopState) -> Literal["tools", "done"]:
    """Route to tools only when the last AI message contains structured tool calls."""
    last_message = state["messages"][-1]
    if not isinstance(last_message, AIMessage):
        raise TypeError(f"Expected AIMessage, got {type(last_message)}")
    return "tools" if last_message.tool_calls else "done"


def send_pending_tool_calls(state: ToolLoopState) -> list[Send] | str:
    """Fan out each tool call of the last AI message to its own "tools" task."""
    last_message = state["messages"][-1]
    if not isinstance(last_message, AIMessage):
        raise TypeError(f"Expected AIMessage, got {type(last_message)}")
    if not last_message.tool_calls:
        return END
    return [Send("tools", [tool_call]) for tool_call in last_message.tool_calls]
