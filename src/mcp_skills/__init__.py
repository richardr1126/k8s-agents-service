"""The MCP servers a user connected in the chat UI, as skills for their runs.

The UI owns each connection: the user adds a server's URL in settings and approves it
over OAuth, and the UI keeps the tokens. The backend asks the UI for the user's
servers with fresh access tokens (`/api/internal/mcp/servers`, authenticated with
AUTH_SECRET), lists each server's tools, and builds a skill per server
(`mcp_skills.build`).

`refresh(user_id)` loads them when a run starts, and `loaded(user_id)` is what
`skills.get_registry(config)` merges in. The server list is asked for on each
refresh, a cheap call, so a server connected or removed in settings shows up on the
next message; the tool listings are reused for a while unless the servers changed.
"""

from __future__ import annotations

import asyncio
import logging
import time
from contextlib import AsyncExitStack
from dataclasses import dataclass
from typing import Any

import httpx
import mcp_types as types
from mcp import Client
from mcp.client.streamable_http import streamable_http_client

from core import settings
from mcp_skills.build import Server, ServerTools, ToolError, build_skill
from mcp_skills.transport import http_client
from skills.registry import Skill

__all__ = ["ToolError", "loaded", "refresh", "call_tool", "forget"]

logger = logging.getLogger(__name__)

SERVERS_PATH = "/api/internal/mcp/servers"
SKILLS_TTL = 120.0  # how long a user's tool listings are reused
FAILED_TTL = 30.0  # how long to wait before asking a failing UI again
TOKEN_MARGIN = 60.0  # a token this close to expiry is fetched again
CONNECT_TIMEOUT = 15.0
LIST_TIMEOUT = 25.0  # a server that takes longer to list its tools is left out this time


@dataclass(frozen=True)
class _Access:
    server: Server
    token: str | None
    expires_at: float


@dataclass
class _Entry:
    skills: dict[str, Skill]
    until: float
    servers: frozenset[Server] = frozenset()
    failed: bool = False


_access: dict[str, tuple[float, dict[str, _Access]]] = {}
_skills: dict[str, _Entry] = {}
_locks: dict[str, asyncio.Lock] = {}


def _lock(user_id: str) -> asyncio.Lock:
    return _locks.setdefault(user_id, asyncio.Lock())


def forget(user_id: str | None = None) -> None:
    """Drops what is cached, for one user or everyone."""
    for cache in (_access, _skills):
        if user_id is None:
            cache.clear()
        else:
            cache.pop(user_id, None)


async def fetch_servers(user_id: str) -> list[tuple[Server, str | None, float]]:
    """The user's connected servers with access tokens, from the UI: (server, token, expires at).

    A server that needs no sign-in has no token."""
    headers = {}
    if settings.AUTH_SECRET:
        headers["Authorization"] = f"Bearer {settings.AUTH_SECRET.get_secret_value()}"
    async with httpx.AsyncClient(base_url=settings.UI_URL, timeout=20) as client:
        res = await client.post(SERVERS_PATH, json={"user_id": user_id}, headers=headers)
    res.raise_for_status()
    out = []
    for row in res.json().get("servers") or []:
        if not row.get("connected"):
            continue  # needs connecting again; the settings page says so
        server = Server(
            id=str(row["id"]),
            name=str(row["name"]),
            label=str(row.get("label") or row["name"]),
            url=str(row["url"]),
        )
        token = row.get("accessToken")
        expires = float(row.get("expiresAt") or 0) / 1000 or time.time() + SKILLS_TTL
        out.append((server, str(token) if token else None, expires))
    return out


async def _servers(user_id: str, *, fresh: bool = False) -> dict[str, _Access]:
    now = time.time()
    cached = _access.get(user_id)
    if (
        cached
        and not fresh
        and now < cached[0]
        and all(a.expires_at - TOKEN_MARGIN > now for a in cached[1].values())
    ):
        return cached[1]
    rows = await fetch_servers(user_id)
    found = {server.id: _Access(server, token, expires) for server, token, expires in rows}
    _access[user_id] = (now + SKILLS_TTL, found)
    return found


async def _open(stack: AsyncExitStack, access: _Access) -> Client:
    headers = {"Authorization": f"Bearer {access.token}"} if access.token else None
    http = http_client(headers)
    await stack.enter_async_context(http)
    transport = streamable_http_client(access.server.url, http_client=http)
    return await stack.enter_async_context(Client(transport))


async def _list(access: _Access) -> ServerTools:
    # The transport's task group must open and close in one task, so timeouts stay in it.
    async with asyncio.timeout(LIST_TIMEOUT), AsyncExitStack() as stack:
        client = await _open(stack, access)
        tools: list[types.Tool] = []
        cursor: str | None = None
        while True:
            page = await client.list_tools(cursor=cursor)
            tools += page.tools
            cursor = page.next_cursor
            if not cursor:
                break
        info = client.server_info
        return ServerTools(
            server=access.server,
            tools=tools,
            instructions=client.instructions,
            title=(info.title or info.name) if info else None,
        )


async def call_tool(
    user_id: str, server_id: str, tool: str, arguments: dict[str, Any]
) -> types.CallToolResult:
    """Calls one tool on one of the user's servers, with a fresh token."""
    servers = await _servers(user_id)
    access = servers.get(server_id)
    if access is None:
        servers = await _servers(user_id, fresh=True)
        access = servers.get(server_id)
    if access is None:
        raise ToolError(
            "That MCP server isn't connected any more; the user can reconnect it in settings."
        )
    async with AsyncExitStack() as stack:
        async with asyncio.timeout(CONNECT_TIMEOUT):
            client = await _open(stack, access)
        return await client.call_tool(tool, arguments)


def loaded(user_id: str) -> dict[str, Skill]:
    """The skills for the user's servers that this process has loaded."""
    entry = _skills.get(user_id)
    return entry.skills if entry else {}


async def refresh(user_id: str | None) -> dict[str, Skill]:
    """Loads the user's servers as skills, listing their tools again only when the
    servers changed or the listings are old.

    A server that can't be reached is left out; a UI that can't be reached leaves the
    user with the skills loaded last, and isn't asked again for a little while."""
    if not user_id or not settings.MCP_ENABLED:
        return {}
    async with _lock(user_id):
        entry = _skills.get(user_id)
        if entry and entry.failed and time.time() < entry.until:
            return entry.skills
        try:
            servers = await _servers(user_id, fresh=True)
        except Exception as e:  # a run goes ahead with the built-in skills
            logger.warning("Couldn't load MCP servers for a user: %s", e)
            kept = entry.skills if entry else {}
            _skills[user_id] = _Entry(kept, time.time() + FAILED_TTL, failed=True)
            return kept
        found = frozenset(a.server for a in servers.values())
        if entry and not entry.failed and entry.servers == found and time.time() < entry.until:
            return entry.skills
        listed = await asyncio.gather(*(_list(a) for a in servers.values()), return_exceptions=True)
        skills: dict[str, Skill] = {}
        for access, result in zip(servers.values(), listed, strict=True):
            if isinstance(result, BaseException):
                logger.warning("MCP server %s didn't list its tools: %s", access.server.url, result)
                continue

            async def call(
                server_id: str, tool: str, arguments: dict[str, Any], _user: str = user_id
            ) -> types.CallToolResult:
                return await call_tool(_user, server_id, tool, arguments)

            try:
                skill = build_skill(result, call)
            except Exception:  # one odd listing doesn't cost the user their other servers
                logger.exception("MCP server %s has tools that can't be read", access.server.url)
                continue
            skills[skill.name] = skill
        _skills[user_id] = _Entry(skills, time.time() + SKILLS_TTL, found)
        return skills
