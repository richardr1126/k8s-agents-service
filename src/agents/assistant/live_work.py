"""What is still going on in a chat, for an assistant reading a compacted conversation.

The messages that started a background job or a sub-agent may be behind the summary.
Both are listed from where they really are, the job store and the stored conversation,
so the list can't go stale or be lost in a summary.
"""

from __future__ import annotations

from collections.abc import Sequence

from langchain_core.messages import BaseMessage
from langchain_core.runnables import RunnableConfig

import jobs
from agents.delegation import subagent_runs

_MAX_THREADS = 20
_DESCRIPTION_CHARS = 160


def _one_line(text: str) -> str:
    line = " ".join(text.split())
    return line if len(line) <= _DESCRIPTION_CHARS else f"{line[:_DESCRIPTION_CHARS]}…"


def _job_line(job: jobs.Job) -> str:
    about = job.args.get("description") or ", ".join(f"{k}={v}" for k, v in job.args.items() if v)
    by = f", started by sub-agent {job.agent}" if job.agent else ""
    return f"- `{job.id}` ({job.workflow}{by}): {_one_line(str(about))}"


async def running_jobs(config: RunnableConfig | None) -> list[jobs.Job]:
    """The chat's running jobs, oldest first; for a sub-agent, only its own."""
    configurable = (config or {}).get("configurable") or {}
    user_id, thread_id = configurable.get("user_id"), jobs.chat_thread(configurable)
    if not user_id or not thread_id:
        return []
    found = await jobs.store().running_on(str(user_id), str(thread_id))
    if configurable.get("assistant_subagent"):
        found = [j for j in found if j.agent and j.agent == configurable.get("subagent_thread")]
    return sorted(found, key=lambda j: j.created_at)


async def live_work(messages: Sequence[BaseMessage], config: RunnableConfig | None) -> str:
    """The running jobs and the sub-agents that can be continued. No progress is given, so
    the text, and with it the model's cached prompt, changes only when work starts or ends."""
    parts = []
    if found := await running_jobs(config):
        parts.append(
            "Background jobs still running (you get a <job-event> when each ends; don't start "
            "them again, and `jobs check <id>` reports on one):\n"
            + "\n".join(_job_line(job) for job in found)
        )
    latest = {r.thread_id: r for r in subagent_runs(list(messages)) if r.thread_id}
    if latest:
        shown = list(latest.values())[-_MAX_THREADS:]
        parts.append(
            "Sub-agents you can continue with `--thread` (and the same `--type`):\n"
            + "\n".join(
                f"- {r.thread_id} ({r.subagent_type}): {_one_line(r.description)}" for r in shown
            )
        )
    return "\n\n".join(parts)
