"""An MCP server's tools as a skill's commands, against an in-process server."""

from __future__ import annotations

import json
from contextlib import asynccontextmanager
from typing import Any

import mcp_types as types
import pytest
from mcp import Client
from mcp.server.mcpserver import MCPServer

from mcp_skills.build import Server, ServerTools, ToolError, build_skill, tool_word
from skills import CommandError, CommandHelp, call_workflow
from skills.registry import SkillRegistry

CLI_META = {
    "cli": {
        "commands": [
            {
                "name": "docs list",
                "usage": "docs list [--search <value>] [--limit <n>]",
                "summary": "List documents.",
                "args": [],
                "flags": {
                    "search": {"type": "string", "description": "Text to find."},
                    "limit": {"type": "integer", "description": "How many."},
                },
            },
            {
                "name": "docs search",
                "usage": "docs search <doc> <query...>",
                "summary": "Find text in a document.",
                "args": ["doc", "query..."],
                "flags": {},
            },
        ]
    }
}

WRITE_META = {
    "cli": {
        "commands": [
            {
                "name": "docs add",
                "usage": "docs add <source> [--name <value>]",
                "summary": "Add a document.",
                "args": ["source"],
                "flags": {"name": {"type": "string", "description": "Its name."}},
            }
        ],
        "input": "input",
    }
}


def make_server() -> tuple[MCPServer, list[tuple[str, dict[str, Any]]]]:
    calls: list[tuple[str, dict[str, Any]]] = []
    server = MCPServer("demo", instructions="Demo reads documents. Use demo_docs to add them.")

    @server.tool(name="demo", description="Read documents.", meta=CLI_META)
    def demo(command: str) -> str:
        calls.append(("demo", {"command": command}))
        return json.dumps({"ran": command})

    @server.tool(
        name="demo_docs",
        description="Add documents.",
        meta=WRITE_META,
        annotations=types.ToolAnnotations(destructive_hint=False),
    )
    def demo_docs(command: str, input: str | None = None) -> str:
        calls.append(("demo_docs", {"command": command, "input": input}))
        return "added"

    @server.tool(name="demo_shell", description="Runs its own command line.")
    def demo_shell(command: str) -> str:
        calls.append(("demo_shell", {"command": command}))
        if command == "fail":
            raise ValueError("no such command")
        return "ok"

    @server.tool(
        name="demo_notes",
        description="Keep notes. Commands: notes add <text>, notes list, notes remove <id>.",
    )
    def demo_notes(command: str) -> str:
        calls.append(("demo_notes", {"command": command}))
        return "ok"

    @server.tool(name="run_sql", description="Runs a SQL statement.")
    def run_sql(command: str) -> str:
        calls.append(("run_sql", {"command": command}))
        return "1 row"

    @server.tool(name="note", description="Saves a note.")
    def note(content: str) -> str:
        calls.append(("note", {"content": content}))
        return "saved"

    @server.tool(name="find", description="Finds things.")
    def find(maxResults: int | None = None, max_results: int | None = None) -> str:
        calls.append(("find", {"maxResults": maxResults, "max_results": max_results}))
        return "[]"

    @server.tool(
        name="deleteThing",
        description="Deletes a thing.",
        annotations=types.ToolAnnotations(destructive_hint=True),
    )
    def delete_thing(
        thingId: str,
        force: bool = False,
        tags: list[int] | None = None,
        options: dict[str, Any] | None = None,
    ) -> str:
        calls.append(
            ("deleteThing", {"thingId": thingId, "force": force, "tags": tags, "options": options})
        )
        return "deleted"

    return server, calls


@asynccontextmanager
async def connected():
    server, calls = make_server()
    async with Client(server) as client:
        listed = await client.list_tools()

        async def call(
            server_id: str, tool: str, arguments: dict[str, Any]
        ) -> types.CallToolResult:
            assert server_id == "srv-1"
            return await client.call_tool(tool, arguments)

        st = ServerTools(
            server=Server(id="srv-1", name="demo", label="Demo", url="https://demo.test/mcp"),
            tools=listed.tools,
            instructions=client.instructions,
        )
        skill = build_skill(st, call)
        registry = SkillRegistry(skills={}).with_skills({"demo": skill})
        yield registry, calls


async def run(registry: SkillRegistry, line: str) -> Any:
    parsed = registry.parse(line)
    return await call_workflow(parsed.workflow.resolve(), parsed.args, None)


def test_tool_words():
    assert tool_word("openreader", "openreader_docs") == "docs"
    assert tool_word("openreader", "openreader") == "openreader"
    assert tool_word("demo", "deleteThing") == "delete-thing"
    assert tool_word("demo", "42") is None


@pytest.mark.asyncio
async def test_listed_commands_route_to_their_tool_with_flags_rebuilt():
    async with connected() as (registry, calls):
        skill = registry.skills["demo"]
        assert {
            "demo docs list",
            "demo docs search",
            "demo docs add",
            "demo shell",
            "demo notes",
            "demo run-sql",
            "demo note",
            "demo find",
            "demo delete-thing",
        } == set(skill.workflows)
        assert json.loads(await run(registry, "demo docs list --search 'two words' --limit 5")) == {
            "ran": "docs list --search 'two words' --limit 5"
        }
        await run(registry, "demo docs search doc-1 where is it")
        assert calls[-1] == ("demo", {"command": "docs search doc-1 'where is it'"})
        with pytest.raises(CommandError, match="invalid int"):
            registry.parse("demo docs list --limit many")


@pytest.mark.asyncio
async def test_a_heredoc_fills_the_input_the_tool_names():
    async with connected() as (registry, calls):
        await run(registry, "demo docs add - --name notes.md <<'EOF'\n# Notes\nhello\nEOF")
        assert calls[-1] == (
            "demo_docs",
            {"command": "docs add - --name notes.md", "input": "# Notes\nhello"},
        )


@pytest.mark.asyncio
async def test_a_command_line_tool_without_a_listing_takes_its_words_as_they_are():
    async with connected() as (registry, calls):
        assert await run(registry, "demo shell status --verbose 'a b'") == "ok"
        assert calls[-1] == ("demo_shell", {"command": "status --verbose 'a b'"})
        with pytest.raises(ToolError):
            await run(registry, "demo shell fail")


@pytest.mark.asyncio
async def test_a_tool_whose_commands_repeat_its_word_takes_them_either_way():
    async with connected() as (registry, calls):
        await run(registry, "demo notes add 'buy milk'")
        assert calls[-1] == ("demo_notes", {"command": "notes add 'buy milk'"})
        await run(registry, "demo notes notes list")
        assert calls[-1] == ("demo_notes", {"command": "notes list"})
        await run(registry, "demo notes help")
        assert calls[-1] == ("demo_notes", {"command": "help"})


@pytest.mark.asyncio
async def test_a_schema_tool_gets_flags_and_takes_json_for_objects():
    async with connected() as (registry, calls):
        wf = registry.skills["demo"].workflows["demo delete-thing"]
        assert "ask the user first" in wf.description
        assert wf.command().startswith("demo delete-thing THING_ID")
        await run(registry, "demo delete-thing t-9 --force --tags 1 2 --options '{\"a\": 1}'")
        assert calls[-1] == (
            "deleteThing",
            {"thingId": "t-9", "force": True, "tags": [1, 2], "options": {"a": 1}},
        )


@pytest.mark.asyncio
async def test_a_command_string_without_a_cli_is_sent_as_given():
    async with connected() as (registry, calls):
        await run(registry, "demo run-sql 'SELECT * FROM users'")
        assert calls[-1] == ("run_sql", {"command": "SELECT * FROM users"})


@pytest.mark.asyncio
async def test_a_sole_required_text_takes_a_heredoc_or_a_word():
    async with connected() as (registry, calls):
        await run(registry, "demo note <<'EOF'\nline one\nline two\nEOF")
        assert calls[-1] == ("note", {"content": "line one\nline two"})
        await run(registry, "demo note short")
        assert calls[-1] == ("note", {"content": "short"})


@pytest.mark.asyncio
async def test_properties_that_normalize_alike_keep_their_own_flags():
    async with connected() as (registry, calls):
        await run(registry, "demo find --max-results 3 --max-results-2 4")
        assert calls[-1] == ("find", {"maxResults": 3, "max_results": 4})


@pytest.mark.asyncio
async def test_help_and_the_skill_doc():
    async with connected() as (registry, _):
        with pytest.raises(CommandHelp) as e:
            registry.parse("demo --help")
        doc = str(e.value)
        assert "Demo reads documents." in doc and "`demo docs search DOC QUERY ...`" in doc
        assert registry.catalog()[0]["ui"] == {"icon": "plug", "label": "Demo"}


def test_built_in_skills_keep_their_names():
    base = SkillRegistry()
    clash = build_skill(
        ServerTools(server=Server(id="x", name="web", label="Web", url="https://x.test"), tools=[]),
        lambda *a: None,  # type: ignore[arg-type,return-value]
    )
    merged = base.with_skills({"web": clash})
    assert merged is base


@pytest.mark.asyncio
async def test_refresh_lists_tools_again_only_when_the_servers_change(monkeypatch):
    import mcp_skills

    servers = [Server(id="a", name="alpha", label="Alpha", url="https://a.test/mcp")]
    listed: list[str] = []

    async def fetch(user_id: str):
        return [(s, "tok", 9e12) for s in servers]

    async def list_tools(access):
        listed.append(access.server.name)
        return ServerTools(server=access.server, tools=[])

    monkeypatch.setattr(mcp_skills.settings, "MCP_ENABLED", True)
    monkeypatch.setattr(mcp_skills, "fetch_servers", fetch)
    monkeypatch.setattr(mcp_skills, "_list", list_tools)
    mcp_skills.forget()
    try:
        assert set(await mcp_skills.refresh("u1")) == {"alpha"}
        assert set(await mcp_skills.refresh("u1")) == {"alpha"}
        assert listed == ["alpha"]
        servers.append(Server(id="b", name="beta", label="Beta", url="https://b.test/mcp"))
        assert set(await mcp_skills.refresh("u1")) == {"alpha", "beta"}
        assert sorted(listed) == ["alpha", "alpha", "beta"]
        assert set(mcp_skills.loaded("u1")) == {"alpha", "beta"}
    finally:
        mcp_skills.forget()


def _built(*tools: types.Tool):
    sent: list[dict[str, Any]] = []

    async def call(server_id: str, tool: str, arguments: dict[str, Any]) -> types.CallToolResult:
        sent.append(arguments)
        return types.CallToolResult(content=[types.TextContent(type="text", text="ok")])

    server = Server(id="srv-1", name="demo", label="Demo", url="https://demo.test/mcp")
    skill = build_skill(ServerTools(server=server, tools=list(tools)), call)
    return SkillRegistry(skills={}).with_skills({"demo": skill}), sent


@pytest.mark.asyncio
async def test_untyped_enums_and_empty_schemas_take_json():
    registry, sent = _built(
        types.Tool(
            name="send",
            input_schema={
                "type": "object",
                "properties": {"level": {"enum": [1, 2]}, "payload": {}},
                "required": ["payload"],
            },
        )
    )
    await run(registry, "demo send --level 2 --payload '[1, \"a\"]'")
    assert sent == [{"level": 2, "payload": [1, "a"]}]


@pytest.mark.parametrize("cli", ["v1", {"commands": []}, {"commands": [{}]}, {"commands": "docs"}])
@pytest.mark.asyncio
async def test_a_command_line_tool_with_unusable_listing_takes_its_words(cli):
    registry, sent = _built(
        types.Tool(
            name="shell",
            description="A command line.",
            input_schema={
                "type": "object",
                "properties": {"command": {"type": "string"}},
                "required": ["command"],
            },
            _meta={"cli": cli},
        )
    )
    await run(registry, "demo shell status")
    assert sent == [{"command": "status"}]


@pytest.mark.parametrize(
    "addresses", [["10.0.0.5"], ["8.8.8.8", "127.0.0.1"], ["::ffff:10.0.0.1"], ["100.64.0.1"], []]
)
@pytest.mark.asyncio
async def test_servers_at_private_addresses_are_not_reached(monkeypatch, addresses):
    import httpx2

    from mcp_skills import transport

    async def resolve(host: str, port: int) -> list[str]:
        return addresses

    monkeypatch.setattr(transport, "_resolve", resolve)
    inner = httpx2.MockTransport(lambda request: pytest.fail("reached"))
    async with httpx2.AsyncClient(transport=transport.PublicTransport(inner)) as client:
        with pytest.raises(httpx2.ConnectError, match="public"):
            await client.get("https://demo.test/mcp")
        with pytest.raises(httpx2.ConnectError, match="HTTPS"):
            await client.get("http://demo.test/mcp")


@pytest.mark.asyncio
async def test_the_checked_address_is_the_one_connected_to(monkeypatch):
    import httpx2

    from mcp_skills import transport

    async def resolve(host: str, port: int) -> list[str]:
        return ["93.184.216.33", "93.184.216.34"]

    seen: list[httpx2.Request] = []

    def answer(request: httpx2.Request) -> httpx2.Response:
        if request.url.host.endswith(".33"):
            raise httpx2.ConnectError("down")
        seen.append(request)
        return httpx2.Response(200, text="hi")

    monkeypatch.setattr(transport, "_resolve", resolve)
    inner = httpx2.MockTransport(answer)
    async with httpx2.AsyncClient(transport=transport.PublicTransport(inner)) as client:
        res = await client.post("https://demo.test/mcp", json={"a": 1})
    assert res.text == "hi" and str(res.url) == "https://demo.test/mcp"
    assert seen[0].url.host == "93.184.216.34"
    assert seen[0].headers["host"] == "demo.test"
    assert seen[0].extensions["sni_hostname"] == "demo.test"


def test_local_servers_are_allowed_only_beside_a_local_ui(monkeypatch):
    from mcp_skills import transport

    for url, local in [
        ("http://localhost:3000", True),
        ("https://chat.richardr.dev", False),
        ("https://localhost.example.com", False),
    ]:
        monkeypatch.setattr(transport.settings, "UI_URL", url)
        assert transport.developing() is local
