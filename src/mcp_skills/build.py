"""An MCP server's tools as one skill, so the agent runs them as command lines.

A server the user connected becomes the skill `<name>`, and each tool one or more of
its commands:

- A tool that lists its commands in `_meta.cli` (OpenReader does) gives each command
  its own workflow, `openreader docs list --search dune`, with flags from the listing.
  The command line is rebuilt and sent to the tool that runs it.
- A tool that takes a command line but lists nothing becomes `<name> <tool> <words>`,
  and the words go through as they are.
- Any other tool becomes `<name> <tool>`, with a flag for each property of its input
  schema. A value the command line can't spell (an object, say) is given as JSON.

A heredoc fills the argument a tool reads text from: `_meta.cli.input`, or a tool's
only long-text property.
"""

from __future__ import annotations

import json
import re
import shlex
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import mcp_types as types

from skills.registry import Skill, Workflow, arg_model

# Calls a tool on a server: (server id, tool name, arguments) -> its result.
CallTool = Callable[[str, str, dict[str, Any]], Awaitable[types.CallToolResult]]

_WORD = re.compile(r"[a-z][a-z0-9-]*")
_SCALARS = {"string", "integer", "number", "boolean"}
_CLI_FLAG_TYPES = {"string": "string", "integer": "integer", "number": "number"}


class ToolError(RuntimeError):
    """A tool's own error result; the message is what it said."""


@dataclass(frozen=True)
class Server:
    """A connected server, as the chat UI keeps it."""

    id: str
    name: str  # the skill's name
    label: str
    url: str


@dataclass(frozen=True)
class ServerTools:
    server: Server
    tools: list[types.Tool]
    instructions: str | None = None
    title: str | None = None
    skipped: list[str] = field(default_factory=list)


def _word(name: str) -> str:
    """A name as one command word: lowercase, with `_` and camelCase turned into `-`."""
    text = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "-", name).lower()
    return "-".join(w for w in re.split(r"[^a-z0-9]+", text) if w)


def tool_word(skill: str, tool: str) -> str | None:
    """The word for a tool under its server's skill: `openreader_docs` -> `docs`."""
    word = _word(tool)
    for sep in ("-", ""):
        if word.startswith(skill + sep) and word != skill:
            word = word[len(skill + sep) :].lstrip("-")
            break
    word = re.sub(r"^[^a-z]+", "", word)
    return word if _WORD.fullmatch(word) else None


def _dest(name: str) -> str:
    """A flag's argument name: `maxResults` and `model-speed` -> `max_results`, `model_speed`."""
    text = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", name).lower()
    text = re.sub(r"[^a-z0-9_]+", "_", text).strip("_")
    if not text or text[0].isdigit():
        text = f"arg_{text}"
    return f"{text}_" if text in {"ctx", "argv"} else text


def _plain(schema: Any) -> dict[str, Any]:
    """A property's schema without its `null` option: `{"anyOf": [X, {"type": "null"}]}` -> X."""
    if not isinstance(schema, dict):
        return {}
    for key in ("anyOf", "oneOf"):
        options = [
            o for o in schema.get(key) or [] if isinstance(o, dict) and o.get("type") != "null"
        ]
        if len(options) == 1:
            return {**{k: v for k, v in schema.items() if k != key}, **options[0]}
    return schema


def _type_of(schema: Any) -> str | None:
    schema = _plain(schema)
    kind = schema.get("type")
    if isinstance(kind, list):
        kinds = [k for k in kind if k != "null"]
        kind = kinds[0] if len(kinds) == 1 else None
    enum = schema.get("enum")
    if kind is None and isinstance(enum, list) and enum:
        # Other untyped values are given as JSON, so they keep their types.
        kind = "string" if all(isinstance(v, str) for v in enum) else None
    return kind if isinstance(kind, str) else None


def _text(result: types.CallToolResult) -> str:
    parts: list[str] = []
    for item in result.content:
        if isinstance(item, types.TextContent):
            parts.append(item.text)
        elif isinstance(item, types.ResourceLink):
            parts.append(f"[resource {item.uri}]")
        elif isinstance(item, types.EmbeddedResource):
            res = item.resource
            parts.append(getattr(res, "text", None) or f"[resource {res.uri}]")
        else:
            parts.append(f"[{getattr(item, 'type', 'content')}]")
    if not parts and result.structured_content is not None:
        parts.append(json.dumps(result.structured_content, ensure_ascii=False))
    return "\n".join(parts) or "(no output)"


def _caller(
    call: CallTool,
    server: Server,
    tool: str,
    to_arguments: Callable[[dict[str, Any]], dict[str, Any]],
) -> Callable[..., Any]:
    async def run(ctx: Any = None, **args: Any) -> str:
        result = await call(server.id, tool, to_arguments(args))
        text = _text(result)
        if result.is_error:
            raise ToolError(text)
        return text

    return run


_CLI_WORDS = re.compile(r"\bhelp\b|command[- ]line|subcommands?\b|\bcommands:", re.IGNORECASE)


def _cli_meta(tool: types.Tool) -> dict[str, Any]:
    """A tool's `_meta.cli`, or nothing when it isn't an object."""
    meta = (tool.meta or {}).get("cli")
    return meta if isinstance(meta, dict) else {}


def _cli_tool(tool: types.Tool) -> tuple[bool, str | None]:
    """Whether a tool reads a command line, and the property that takes its text."""
    schema = tool.input_schema or {}
    props = schema.get("properties") or {}
    command = props.get("command")
    if not isinstance(command, dict) or _type_of(command) != "string":
        return False, None
    if "command" not in (schema.get("required") or []):
        return False, None
    others = {n: p for n, p in props.items() if n != "command"}
    if any(not isinstance(p, dict) or _type_of(p) != "string" for p in others.values()):
        return False, None
    if any(n in (schema.get("required") or []) for n in others):
        return False, None
    # A `command` string alone could be SQL or a shell line; a CLI says how to list its commands.
    said = f"{tool.description or ''} {command.get('description') or ''}"
    if not _cli_meta(tool) and not _CLI_WORDS.search(said):
        return False, None
    meta_input = _cli_meta(tool).get("input")
    if isinstance(meta_input, str) and meta_input in others:
        return True, meta_input
    return True, next(iter(others)) if len(others) == 1 else None


def _note(tool: types.Tool) -> str:
    hints = tool.annotations
    if hints and hints.destructive_hint and not hints.read_only_hint:
        return " It changes or deletes things that can't be undone: ask the user first."
    return ""


def _workflow(
    skill: str,
    wf_id: str,
    description: str,
    args: dict[str, dict[str, Any]],
    fn: Callable[..., Any],
    *,
    passthrough: bool = False,
) -> Workflow:
    return Workflow(
        id=wf_id,
        skill=skill,
        description=" ".join(description.split()),
        impl=f"mcp:{wf_id}",
        background="optional",
        args=args,
        model=arg_model(wf_id, {} if passthrough else args, Path("mcp") / skill),
        call=fn,
        passthrough=passthrough,
    )


def _first_line(text: str | None, limit: int = 300) -> str:
    text = " ".join((text or "").split())
    cut = text.split(". ")[0]
    cut = cut if cut.endswith(".") else cut + "."
    return cut if len(cut) <= limit else cut[: limit - 1] + "…"


def _cli_commands(
    st: ServerTools, tool: types.Tool, input_prop: str | None, call: CallTool, taken: set[str]
) -> list[Workflow]:
    """Workflows for each command a tool lists in `_meta.cli.commands`."""
    skill = st.server.name
    listed = _cli_meta(tool).get("commands")
    out: list[Workflow] = []
    for entry in listed if isinstance(listed, list) else []:
        if not isinstance(entry, dict):
            continue
        words = str(entry.get("name") or "").split()
        if not words or not all(_WORD.fullmatch(w) for w in words):
            continue
        wf_id = " ".join([skill, *words])
        if wf_id in taken:
            continue
        args: dict[str, dict[str, Any]] = {}
        names: dict[str, str] = {}
        positionals: list[str] = []
        raw_args: list[Any] = entry["args"] if isinstance(entry.get("args"), list) else []
        for i, raw in enumerate(raw_args):
            rest = str(raw).endswith("...")
            name = str(raw).removesuffix("...")
            dest = _dest(name)
            spec: dict[str, Any] = {"type": "string", "required": True, "positional": True}
            if rest and i == len(raw_args) - 1:
                spec["positional"] = "rest"
            args[dest] = spec
            positionals.append(dest)
        flags: dict[str, Any] = entry["flags"] if isinstance(entry.get("flags"), dict) else {}
        for name, flag in flags.items():
            dest = _dest(str(name))
            if dest in args or not isinstance(flag, dict):
                continue
            args[dest] = {
                "type": _CLI_FLAG_TYPES.get(str(flag.get("type")), "string"),
                "description": str(flag.get("description") or ""),
            }
            names[dest] = str(name)
        if input_prop:
            dest = "text" if "text" not in args else "input_text"
            args[dest] = {"type": "string", "input": True, "description": "Text the command reads."}
            names[dest] = ""

        def to_arguments(
            values: dict[str, Any],
            words: list[str] = words,
            positionals: list[str] = positionals,
            names: dict[str, str] = names,
        ) -> dict[str, Any]:
            line = [*words]
            for dest in positionals:
                line.append(str(values[dest]))
            text = None
            for dest, original in names.items():
                value = values.get(dest)
                if value is None:
                    continue
                if not original:
                    text = value
                else:
                    line += [f"--{original}", str(value)]
            out_args: dict[str, Any] = {"command": shlex.join(line)}
            if text is not None and input_prop:
                out_args[input_prop] = text
            return out_args

        summary = str(entry.get("summary") or tool.description or "")
        fn = _caller(call, st.server, tool.name, to_arguments)
        out.append(_workflow(skill, wf_id, summary + _note(tool), args, fn))
        taken.add(wf_id)
    return out


def _leading_word(tool: types.Tool, word: str) -> str | None:
    """`word` when the tool's commands, as its description lists them, start with it
    (`docs add ...`, `docs rename ...`), so the agent needn't write it twice."""
    verbs = set(
        re.findall(rf"(?:^|[\s:`\"']){re.escape(word)} ([a-z][a-z-]*)", tool.description or "")
    )
    return word if len(verbs) >= 2 else None


def _passthrough(
    st: ServerTools, tool: types.Tool, word: str, input_prop: str | None, call: CallTool
) -> Workflow:
    skill = st.server.name
    wf_id = skill if word == skill else f"{skill} {word}"
    args: dict[str, dict[str, Any]] = {
        "command": {
            "type": "string",
            "required": True,
            "positional": "rest",
            "description": "The tool's own command line; `help` lists its commands.",
        }
    }
    if input_prop:
        args[input_prop] = {
            "type": "string",
            "input": True,
            "description": "Text the command reads.",
        }

    lead = _leading_word(tool, word) if word != skill else None

    def to_arguments(values: dict[str, Any]) -> dict[str, Any]:
        argv = list(values["argv"])
        # `openreader docs add` for a tool whose own commands are `docs add ...`.
        if lead and argv[0] not in (lead, "help", "--help", "-h"):
            argv.insert(0, lead)
        out: dict[str, Any] = {"command": shlex.join(argv)}
        if input_prop and values.get(input_prop) is not None:
            out[input_prop] = values[input_prop]
        return out

    fn = _caller(call, st.server, tool.name, to_arguments)
    description = (tool.description or tool.title or tool.name) + _note(tool)
    return _workflow(skill, wf_id, description, args, fn, passthrough=True)


def _schema_tool(st: ServerTools, tool: types.Tool, word: str, call: CallTool) -> Workflow:
    skill = st.server.name
    wf_id = skill if word == skill else f"{skill} {word}"
    schema = tool.input_schema or {}
    required = set(schema.get("required") or [])
    args: dict[str, dict[str, Any]] = {}
    names: dict[str, tuple[str, str]] = {}  # dest -> (property, how to send it)
    texts: list[str] = []
    for prop, raw in (schema.get("properties") or {}).items():
        if raw is False:  # a schema nothing satisfies
            continue
        spec = _plain(raw)  # empty when any value will do
        dest = _dest(str(prop))
        n = 2
        while dest in args:  # `maxResults` and `max_results` both: `--max-results-2`
            dest, n = f"{_dest(str(prop))}_{n}", n + 1
        kind = _type_of(spec)
        desc = str(spec.get("description") or "")
        arg: dict[str, Any]
        if kind in _SCALARS:
            arg = {"type": kind, "description": desc}
            if isinstance(spec.get("enum"), list) and spec["enum"] and kind == "string":
                arg["enum"] = [str(v) for v in spec["enum"]]
            how = kind
        elif kind == "array" and _type_of(spec.get("items") or {}) in _SCALARS:
            arg = {"type": "array", "description": desc}
            how = f"array:{_type_of(spec['items'])}"
        else:
            arg = {"type": "string", "description": f"{desc} (as JSON)".strip()}
            how = "json"
        if prop in required:
            arg["required"] = True
        args[dest] = arg
        names[dest] = (str(prop), how)
        if how == "string" and "enum" not in arg:
            texts.append(dest)
    # The first required text becomes a positional word, and a lone text a heredoc.
    first = next((d for d in texts if args[d].get("required")), None)
    if first:
        args[first]["positional"] = True
    if len(texts) == 1 and len(args) <= 3:
        args[texts[0]]["input"] = True

    def to_arguments(values: dict[str, Any]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for dest, (prop, how) in names.items():
            value = values.get(dest)
            if value is None:
                continue
            if how == "json":
                try:
                    value = json.loads(value)
                except ValueError as e:
                    raise ValueError(f"--{dest.replace('_', '-')} must be JSON: {e}") from e
            elif how in ("array:integer", "array:number"):
                cast = int if how == "array:integer" else float
                value = [cast(v) for v in value]
            elif how == "array:boolean":
                value = [str(v).lower() in ("1", "true", "yes") for v in value]
            out[prop] = value
        return out

    fn = _caller(call, st.server, tool.name, to_arguments)
    description = (tool.description or tool.title or tool.name) + _note(tool)
    return _workflow(skill, wf_id, description, args, fn)


def build_skill(st: ServerTools, call: CallTool) -> Skill:
    """The skill for one server, with a workflow for each of its commands."""
    skill = st.server.name
    workflows: dict[str, Workflow] = {}
    taken: set[str] = set()
    for tool in st.tools:
        is_cli, input_prop = _cli_tool(tool)
        commands = _cli_meta(tool).get("commands")
        if is_cli and isinstance(commands, list) and commands:
            for wf in _cli_commands(st, tool, input_prop, call, taken):
                workflows[wf.id] = wf
            continue
        word = tool_word(skill, tool.name) or skill
        wf_id = skill if word == skill else f"{skill} {word}"
        if wf_id in taken:
            st.skipped.append(tool.name)
            continue
        wf = (
            _passthrough(st, tool, word, input_prop, call)
            if is_cli
            else _schema_tool(st, tool, word, call)
        )
        workflows[wf.id] = wf
        taken.add(wf.id)
    label = st.server.label or st.title or skill
    body = [
        f"Commands from {label}, an MCP server the user connected at {st.server.url}.",
        "Its own instructions follow. Where they name a tool, run the command after the"
        f" skill's name instead: `{skill} <command>`.",
    ]
    if st.instructions:
        body += ["", st.instructions.strip()]
    if st.skipped:
        body += ["", "Not available here: " + ", ".join(f"`{t}`" for t in st.skipped) + "."]
    description = f"{label}: " + (
        _first_line(st.instructions)
        if st.instructions
        else f"tools from the MCP server at {st.server.url}."
    )
    return Skill(
        name=skill,
        description=description,
        body="\n".join(body),
        workflows=workflows,
        path=Path("mcp") / skill / "SKILL.md",
        ui={"icon": "plug", "label": label},
    )
