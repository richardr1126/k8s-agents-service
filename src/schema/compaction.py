"""A thread's context: how full it is and where it was compacted."""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

_CAMEL = ConfigDict(alias_generator=to_camel, populate_by_name=True)


class ContextInput(BaseModel):
    thread_id: str
    user_id: str
    agent_id: str | None = None
    model: str | None = None


class CompactInput(ContextInput):
    instructions: str = Field(default="", max_length=1000)


class CompactionInfo(BaseModel):
    model_config = _CAMEL

    id: str
    summary: str
    trigger: Literal["auto", "manual"]
    tokens_before: int
    created_at: float
    turn_id: str | None = Field(description="The user message whose turn it was made in")
    after_turn: bool = Field(description="Made once that turn's reply had ended")


class RunningJob(BaseModel):
    model_config = _CAMEL

    id: str
    workflow: str
    progress: str
    agent: str | None = None


class ContextResponse(BaseModel):
    model_config = _CAMEL

    supported: bool
    used_tokens: int
    trigger_tokens: int
    window_tokens: int
    compactions: list[CompactionInfo]
    jobs: list[RunningJob] = Field(default_factory=list)
